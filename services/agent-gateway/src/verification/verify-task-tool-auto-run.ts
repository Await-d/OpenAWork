import { randomUUID } from 'node:crypto';
import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import { closeDb, connectDb, migrate, sqliteGet, sqliteRun, WORKSPACE_ROOT } from '../infra/db.js';
import {
  appendSessionMessageV2,
  listSessionMessagesV2 as listSessionMessages,
} from '../message/message-v2-adapter.js';
import { subscribeSessionRunEvents } from '../session/session-run-events.js';
import { reconcileSessionRuntime } from '../session/session-runtime-reconciler.js';
import { isTaskToolName } from '../task/task-tools.js';
import { createDefaultSandbox } from '../tools/tool-sandbox.js';
import {
  assert,
  extractStructuredToolResultOutput,
  extractToolResultPart,
  isSessionTitleGenerationRequest,
  isTaskToolOutput,
  readSingleTextMessage,
  createProtocolAwareStream,
  createDelayedChatCompletionsStream,
  readFetchBody,
  readFetchSignal,
  readLastUserMessage,
  waitFor,
  withMockFetch,
  withTempEnv,
} from './task-verification-helpers.js';

/** 档位 → 思考预算基准值（与 `extractUpstreamReasoningEffort` 的映射同源）。 */
const THINKING_BUDGET_BY_LEVEL = {
  minimal: 1_024,
  low: 4_096,
  medium: 8_192,
  high: 16_000,
  xhigh: 31_999,
} as const;

/** Anthropic 协议允许的最小思考预算（`MIN_THINKING_BUDGET`）。 */
const MIN_THINKING_BUDGET = 1_024;

interface UpstreamThinkingRequest {
  max_tokens?: number;
  thinking?: { type?: string; budget_tokens?: number };
  output_config?: { effort?: string };
}

function assertThinkingLevel(
  body: UpstreamThinkingRequest,
  level: keyof typeof THINKING_BUDGET_BY_LEVEL,
  message: string,
): void {
  if (body.thinking?.type === 'adaptive') {
    const effort = body.output_config?.effort;
    assert(effort === level, `${message}（期望 effort ${level}，实际 ${String(effort)}）`);
    return;
  }

  // 旧的手动预算形态会受输出上限钳制。上限较小时，不同档位可能对应同一预算。
  const maxTokens = body.max_tokens;
  const budget = THINKING_BUDGET_BY_LEVEL[level];
  const expectedBudget =
    typeof maxTokens !== 'number' || budget <= maxTokens / 2
      ? budget
      : Math.max(MIN_THINKING_BUDGET, Math.floor(maxTokens / 2));
  const actualBudget = body.thinking?.budget_tokens;
  assert(
    body.thinking?.type === 'enabled' && actualBudget === expectedBudget,
    `${message}（期望 enabled 预算 ${expectedBudget}，实际 ${String(body.thinking?.type)} / ${String(actualBudget)}）`,
  );
}

const FIRST_SYNC_PROMPT = '同一父轮：请返回第一份结论';
const RESUMED_SYNC_PROMPT = '同一父轮：请继续任务并结束';
const FIRST_SYNC_RESULT = '首次同步委派的正文。';

function readSyncPrompt(body: string): string {
  // 夹具的委派提示词只有一行。网关可能在后续段落追加回复语言提示。
  return readLastUserMessage(body).split('\n', 1)[0] ?? '';
}

async function verifySameRoundSynchronousResume(input: {
  fetchCalls: string[];
  parentSessionId: string;
  sandbox: ReturnType<typeof createDefaultSandbox>;
  userId: string;
}): Promise<void> {
  const { fetchCalls, parentSessionId, sandbox, userId } = input;
  const firstToolCallId = 'same-round-subagent-first';
  const resumedToolCallId = 'same-round-subagent-resume';
  const clientRequestId = 'parent-req-same-round';
  const executionContext = {
    clientRequestId,
    nextRound: 2,
    requestData: {
      clientRequestId,
      message: '请在同一轮继续子代理任务',
      model: 'o3',
      maxTokens: 512,
      upstreamRetryMaxRetries: 1,
      webSearchEnabled: false,
    },
  };
  const execute = async (toolCallId: string, prompt: string, taskId?: string) => {
    const result = await sandbox.execute(
      {
        toolCallId,
        toolName: 'subagent',
        rawInput: {
          description: '同一父轮内同步委派',
          prompt,
          subagent_type: 'explore',
          load_skills: [],
          run_in_background: false,
          ...(taskId ? { task_id: taskId } : {}),
        },
      },
      new AbortController().signal,
      parentSessionId,
      executionContext,
    );
    assert(
      !result.isError,
      `同步委派 ${toolCallId} 应成功，实际为 ${JSON.stringify(result.output)}`,
    );
    assert(result.output && typeof result.output === 'object', '同步委派应返回结构化结果');
    const output = result.output as Record<string, unknown>;
    assert(output['status'] === 'done', `同步委派 ${toolCallId} 应返回已完成结果`);
    return output;
  };

  const fetchStart = fetchCalls.length;
  const first = await execute(firstToolCallId, FIRST_SYNC_PROMPT);
  const taskId = first['taskId'];
  const childSessionId = first['sessionId'];
  assert(
    typeof taskId === 'string' && typeof childSessionId === 'string',
    '首次委派应返回任务和子会话 ID',
  );
  const listChildNotices = () =>
    listSessionMessages({ sessionId: parentSessionId, userId }).filter(
      (message) => message.role === 'synthetic' && message.metadata?.['childID'] === childSessionId,
    );
  const initialNotices = listChildNotices();
  const resumed = await execute(resumedToolCallId, RESUMED_SYNC_PROMPT, taskId);
  const prompts = fetchCalls.slice(fetchStart).map(readSyncPrompt);
  assert(
    prompts.length === 2 && prompts[0] === FIRST_SYNC_PROMPT && prompts[1] === RESUMED_SYNC_PROMPT,
    `同一父轮的两次同步委派应分别运行自己的 prompt，实际为 ${JSON.stringify(prompts)}`,
  );
  assert(
    resumed['taskId'] === taskId && resumed['sessionId'] === childSessionId,
    '续跑应复用任务及子会话',
  );
  assert(
    first['result'] === FIRST_SYNC_RESULT,
    `首次同步委派应完整返回正文，实际为 ${JSON.stringify(first['result'])}`,
  );
  assert(
    typeof first['message'] === 'string' && first['message'].includes(FIRST_SYNC_RESULT),
    '首次同步委派给父代理的结果应包含正文',
  );
  assert(
    resumed['result'] === '',
    `空正文终态应返回空 result，实际为 ${JSON.stringify(resumed['result'])}`,
  );
  assert(
    typeof resumed['message'] === 'string' && !resumed['message'].includes(FIRST_SYNC_RESULT),
    '续跑的模型可见结果不得带入首次委派的正文',
  );

  const initialNotice = initialNotices[0];
  assert(initialNotices.length === 1 && initialNotice, '首次同步委派应落库一条完成通知');
  assert(readSingleTextMessage(initialNotice).includes(FIRST_SYNC_RESULT), '首次通知应保存正文');
  const notices = listChildNotices();
  const firstNotice = notices.find((notice) => notice.id === initialNotice.id);
  const resumedNotice = notices.find((notice) => notice.id !== initialNotice.id);
  assert(notices.length === 2 && firstNotice && resumedNotice, '两次委派应各有一条完成通知');
  assert(
    readSingleTextMessage(firstNotice).includes(FIRST_SYNC_RESULT),
    '续跑后首次通知应保留正文',
  );
  assert(
    firstNotice.metadata?.['sourceToolCallId'] === firstToolCallId &&
      firstNotice.metadata?.['source'] === 'subagent' &&
      firstNotice.metadata?.['state'] === 'done',
    '首次通知应关联首次工具调用，并标记完成',
  );
  assert(
    resumedNotice.metadata?.['sourceToolCallId'] === resumedToolCallId &&
      resumedNotice.metadata?.['source'] === 'subagent' &&
      resumedNotice.metadata?.['state'] === 'done',
    '续跑通知应关联复用子会话及本次工具调用，并标记完成',
  );
  assert(
    !readSingleTextMessage(resumedNotice).includes(FIRST_SYNC_RESULT),
    '续跑通知不得带入首次正文',
  );
}

async function main(): Promise<void> {
  const fetchCalls: string[] = [];
  await withTempEnv(
    {
      DATABASE_URL: ':memory:',
      AI_API_KEY: 'test-key',
      AI_API_BASE_URL: 'https://unit-test.invalid/v1',
      OPENAWORK_DISABLE_MCP_FLAT_TOOLS: '1',
    },
    async () => {
      await withMockFetch(
        async (_url, init) => {
          const body = await readFetchBody(_url, init);
          // 标题/图标生成是子会话首条用户消息触发的 fire-and-forget 旁路请求
          //（`stream-session-title.ts` 对 task 子代理的例外），不属于子代理运行契约；
          // 排除它以保持下方 fetchCalls 下标 / 计数断言的语义稳定。
          if (!isSessionTitleGenerationRequest(body)) {
            fetchCalls.push(body);
            const prompt = readSyncPrompt(body);
            if (prompt === FIRST_SYNC_PROMPT) {
              return createProtocolAwareStream(_url, FIRST_SYNC_RESULT);
            }
            if (prompt === RESUMED_SYNC_PROMPT) {
              return createProtocolAwareStream(_url, '');
            }
          }
          return createProtocolAwareStream(_url, '子代理已经执行完成。');
        },
        async () => {
          await connectDb();
          await migrate();

          try {
            const userId = randomUUID();
            const parentSessionId = randomUUID();
            const email = `subagent-${userId}@openawork.local`;
            sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
              userId,
              email,
              'hash',
            ]);
            sqliteRun(
              // 父会话标记为 `paused`：本脚本的断言是**子侧**且基于 fetchCalls 下标，
              // 而单通道交付（T-25）会在父会话空闲时**同步唤醒**并插入一次父侧上游请求，
              // 从而打乱下标。这里让唤醒按设计「延后」（父会话非空闲）以隔离两侧关注点；
              // 唤醒本身由 `verify-task-job-wake.ts` 专门验收。
              // yolo 档位：本脚本关注交付/回流契约，委派免审批（权限门控由
              // verify-task-tool-permission-gate.ts 专门验收）。
              `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', '{"permissionMode":"yolo"}', 'paused')`,
              [parentSessionId, userId],
            );
            const sandbox = createDefaultSandbox();
            const events: Array<{
              clientRequestId?: string;
              toolCallId?: string;
              toolName?: string;
              type: string;
              status?: string;
              sessionId?: string;
              taskId?: string;
            }> = [];
            const unsubscribe = subscribeSessionRunEvents(parentSessionId, (event) => {
              events.push(event);
            });

            try {
              const result = await sandbox.execute(
                {
                  toolCallId: 'task-call-1',
                  toolName: 'task',
                  rawInput: {
                    description: '让子代理写出结论',
                    prompt: '请给出最终结论',
                    subagent_type: 'explore',
                    load_skills: [],
                    run_in_background: true,
                  },
                },
                new AbortController().signal,
                parentSessionId,
                {
                  clientRequestId: 'parent-req-1',
                  nextRound: 2,
                  requestData: {
                    clientRequestId: 'parent-req-1',
                    message: '请委派一个子代理',
                    model: 'o3',
                    maxTokens: 512,
                    temperature: 1,
                    upstreamRetryMaxRetries: 1,
                    webSearchEnabled: false,
                  },
                },
              );

              assert(result.isError === false, 'task tool should succeed');
              assert(
                result.pendingPermissionRequestId === undefined,
                'task tool should not emit pendingPermissionRequestId when subagents are allowed by default',
              );
              assert(isTaskToolOutput(result.output), 'task tool should return structured output');
              assert(result.output.status === 'running', 'task tool should report running output');
              assert(
                result.output.assignedAgent === 'explore',
                'task tool output should expose the delegated agent id',
              );
              assert(
                typeof result.output.message === 'string' &&
                  result.output.message.includes('后台任务已成功启动。'),
                'task tool output should expose a human-friendly launch message',
              );

              const output = result.output;
              const parentTaskResultClientRequestId = 'parent-req-1:tool:task-call-1';
              const taskManager = new AgentTaskManagerImpl();
              const permissionRequestCount =
                sqliteGet<{ count: number }>(
                  `SELECT COUNT(1) AS count
                   FROM permission_requests
                   WHERE session_id = ? AND tool_name = 'task'`,
                  [parentSessionId],
                )?.count ?? 0;
              assert(
                permissionRequestCount === 0,
                'task tool should not create permission_requests when subagents are allowed by default',
              );

              await waitFor(async () => {
                const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
                return graph.tasks[output.taskId]?.status === 'completed';
              }, 'delegated child task should complete automatically');

              const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
              const task = graph.tasks[output.taskId];
              assert(task?.status === 'completed', 'parent task should be marked completed');
              assert(
                typeof task?.result === 'string',
                'parent task should store a delegated child summary',
              );

              const childMessages = listSessionMessages({ sessionId: output.sessionId, userId });
              assert(
                childMessages.length === 2,
                'child session should contain user and assistant messages',
              );
              assert(
                childMessages[0]?.role === 'user',
                'child session first message should be user prompt',
              );
              assert(
                childMessages[1]?.role === 'assistant',
                'child session second message should be assistant result',
              );
              assert(
                Array.isArray(childMessages[0]?.content) &&
                  childMessages[0].content.some(
                    (part) => part.type === 'text' && part.text === '请给出最终结论',
                  ),
                'child session should persist delegated prompt',
              );
              assert(
                Array.isArray(childMessages[1]?.content),
                'child session should persist a delegated assistant output message',
              );
              const initialChildMetadata = sqliteGet<{ metadata_json: string }>(
                'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
                [output.sessionId, userId],
              );
              const parsedInitialChildMetadata = initialChildMetadata
                ? (JSON.parse(initialChildMetadata.metadata_json) as Record<string, unknown>)
                : null;
              assert(
                parsedInitialChildMetadata?.['upstreamRetryMaxRetries'] === 1,
                'child session should inherit the parent upstream retry snapshot',
              );

              const backgroundOutputResult = await sandbox.execute(
                {
                  toolCallId: 'background-output-1',
                  toolName: 'background_output',
                  rawInput: { task_id: output.taskId },
                },
                new AbortController().signal,
                parentSessionId,
              );
              assert(backgroundOutputResult.isError === false, 'background_output should succeed');
              assert(
                typeof backgroundOutputResult.output === 'string' &&
                  backgroundOutputResult.output.includes('任务结果'),
                'background_output should return a human-friendly result string by default',
              );
              assert(
                typeof backgroundOutputResult.output === 'string' &&
                  backgroundOutputResult.output.includes('子代理已经执行完成'),
                'background_output default should surface the child final summary',
              );
              assert(
                typeof backgroundOutputResult.output === 'string' &&
                  backgroundOutputResult.output.length < 5_000,
                'background_output default should stay a bounded summary (no full transcript dump)',
              );

              const backgroundOutputFullSessionResult = await sandbox.execute(
                {
                  toolCallId: 'background-output-2',
                  toolName: 'background_output',
                  rawInput: { task_id: output.taskId, full_session: true },
                },
                new AbortController().signal,
                parentSessionId,
              );
              assert(
                backgroundOutputFullSessionResult.isError === false,
                'background_output with full_session should succeed',
              );
              const backgroundTaskOutput =
                backgroundOutputFullSessionResult.output &&
                typeof backgroundOutputFullSessionResult.output === 'object'
                  ? (backgroundOutputFullSessionResult.output as Record<string, unknown>)
                  : null;
              assert(
                typeof backgroundTaskOutput?.['result'] === 'string',
                'background_output should expose delegated child summary',
              );
              assert(
                typeof backgroundTaskOutput?.['message'] === 'string' &&
                  String(backgroundTaskOutput['message']).includes('任务结果'),
                'background_output full_session should preserve the formatted message',
              );
              assert(
                backgroundTaskOutput?.['status'] === 'done',
                'background_output full_session should report done',
              );
              const upstreamBody = JSON.parse(fetchCalls[0] ?? '{}') as UpstreamThinkingRequest & {
                tools?: Array<{ name?: string; function?: { name?: string } }>;
              };
              assertThinkingLevel(
                upstreamBody,
                'medium',
                'delegated child session should always carry a valid default thinking level',
              );
              const visibleToolNames = (upstreamBody.tools ?? [])
                .map((tool) => tool.name ?? tool.function?.name)
                .filter((name): name is string => typeof name === 'string');
              assert(visibleToolNames.length > 0, 'delegated child session should expose tools');
              assert(
                !visibleToolNames.some((name) => isTaskToolName(name) || name === 'Agent'),
                'delegated child session should not expose subagent tools by default',
              );
              assert(
                !visibleToolNames.some((name) => name === 'question' || name === 'AskUserQuestion'),
                'delegated child session should not expose question tools by default',
              );

              const parentMessages = listSessionMessages({ sessionId: parentSessionId, userId });
              const parentTaskResult = parentMessages.find((message) => message.role === 'tool');
              // 完成提示现由**合成通知**承载（T-27 已移除 assistant_event 卡片生产者）。
              const parentNotice = parentMessages.find((message) => message.role === 'synthetic');
              assert(
                parentTaskResult?.role === 'tool',
                'parent session should persist the delegated tool result',
              );
              const parentTaskResultPart = extractToolResultPart(parentTaskResult);
              assert(
                parentTaskResultPart &&
                  typeof parentTaskResultPart === 'object' &&
                  parentTaskResultPart['type'] === 'tool_result',
                'parent session should store a task tool_result entry',
              );
              assert(
                parentTaskResult?.clientRequestId === parentTaskResultClientRequestId,
                'parent session tool_result should preserve the derived task tool clientRequestId',
              );
              const parentTaskOutput = extractStructuredToolResultOutput(parentTaskResultPart);
              assert(
                parentTaskOutput?.['status'] === 'done',
                'parent session tool_result should be replaced with the terminal task status',
              );
              assert(
                typeof parentTaskOutput?.['result'] === 'string',
                'parent session tool_result should expose the delegated child summary',
              );
              assert(
                typeof parentTaskOutput?.['message'] === 'string' &&
                  String(parentTaskOutput['message']).includes(
                    `<subagent sessionID="${output.sessionId}" state="completed">`,
                  ) &&
                  String(parentTaskOutput['message']).includes(`task_id: ${output.sessionId}`),
                'parent session tool_result should expose opencode-style subagent result semantics',
              );
              const parentNoticeText = readSingleTextMessage(
                parentNotice as { content: Array<{ type: string; text?: string }> },
              );
              assert(
                parentNotice !== undefined,
                'parent session should receive a synthetic subagent notice when the child task completes',
              );
              assert(
                parentNoticeText.length > 0,
                'parent completion notice should include the delegated child summary',
              );
              assert(
                parentNotice?.metadata?.['state'] === 'done',
                'parent completion notice metadata should mark done state',
              );
              assert(
                parentNotice?.metadata?.['childID'] === output.sessionId,
                'parent completion notice should point back to the child session id',
              );
              assert(
                events.some(
                  (event) =>
                    event.type === 'tool_result' &&
                    event.toolCallId === 'task-call-1' &&
                    event.toolName === 'task' &&
                    event.clientRequestId === parentTaskResultClientRequestId,
                ),
                'parent session should publish a task tool_result run event with the same trace key',
              );
              const persistedToolResultRequestId =
                sqliteGet<{ client_request_id: string | null }>(
                  `SELECT client_request_id
                   FROM session_run_events
                   WHERE session_id = ? AND event_type = 'tool_result' AND client_request_id = ?
                   ORDER BY id DESC
                   LIMIT 1`,
                  [parentSessionId, parentTaskResultClientRequestId],
                )?.client_request_id ?? null;
              assert(
                persistedToolResultRequestId === parentTaskResultClientRequestId,
                'parent task tool_result should persist the same request-scoped key into session_run_events',
              );

              const resumedResult = await sandbox.execute(
                {
                  toolCallId: 'task-call-2',
                  toolName: 'task',
                  rawInput: {
                    description: '让子代理写出结论',
                    prompt: '请基于刚才的结果继续补充第二段结论',
                    subagent_type: 'explore',
                    load_skills: [],
                    run_in_background: true,
                    task_id: output.taskId,
                  },
                },
                new AbortController().signal,
                parentSessionId,
                {
                  clientRequestId: 'parent-req-2',
                  nextRound: 2,
                  requestData: {
                    clientRequestId: 'parent-req-2',
                    message: '请继续同一个子代理会话',
                    model: 'gpt-4o',
                    maxTokens: 512,
                    temperature: 1,
                    upstreamRetryMaxRetries: 2,
                    webSearchEnabled: false,
                  },
                },
              );

              assert(resumedResult.isError === false, 'task resume should succeed');
              assert(
                isTaskToolOutput(resumedResult.output),
                'task resume should return structured output',
              );
              assert(
                resumedResult.output.taskId === output.taskId,
                'task resume should reuse the existing task id',
              );
              assert(
                resumedResult.output.sessionId === output.sessionId,
                'task resume should reuse the existing child session id',
              );

              await waitFor(async () => {
                const resumedGraph = await taskManager.loadOrCreate(
                  WORKSPACE_ROOT,
                  parentSessionId,
                );
                const resumedTask = resumedGraph.tasks[output.taskId];
                return (
                  resumedTask?.updatedAt !== task.updatedAt && resumedTask?.status === 'completed'
                );
              }, 'resumed delegated child task should complete again');

              const resumedChildMessages = listSessionMessages({
                sessionId: output.sessionId,
                userId,
              });
              assert(
                resumedChildMessages.length === 4,
                'resumed child session should append a new user/assistant exchange',
              );
              assert(
                Array.isArray(resumedChildMessages[2]?.content) &&
                  resumedChildMessages[2].content.some(
                    (part) =>
                      part.type === 'text' && part.text === '请基于刚才的结果继续补充第二段结论',
                  ),
                'task resume should persist the new delegated prompt into the same child session',
              );
              assert(
                Array.isArray(resumedChildMessages[3]?.content),
                'task resume should persist the follow-up assistant output into the same child session',
              );
              const resumedChildMetadata = sqliteGet<{ metadata_json: string }>(
                'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
                [output.sessionId, userId],
              );
              const parsedResumedChildMetadata = resumedChildMetadata
                ? (JSON.parse(resumedChildMetadata.metadata_json) as Record<string, unknown>)
                : null;
              assert(
                parsedResumedChildMetadata?.['upstreamRetryMaxRetries'] === 2,
                'resumed child session should refresh to the latest parent retry snapshot',
              );
              assert(
                fetchCalls.length === 2,
                'task resume should issue a second child upstream request',
              );

              // ── 单通道交付契约（T-25）──────────────────────────────────
              // 父会话必须收到一条 synthetic 通知，且**不得**被伪造出用户轮。
              const parentMessagesAfterDelivery = listSessionMessages({
                sessionId: parentSessionId,
                userId,
              });
              assert(
                parentMessagesAfterDelivery.some((message) => message.role === 'synthetic'),
                'parent session should receive a synthetic subagent notice (single-channel delivery)',
              );
              assert(
                !parentMessagesAfterDelivery.some((message) => message.role === 'user'),
                'single-channel delivery must not fabricate a user message in the parent session',
              );

              assert(
                events.some(
                  (event) => event.type === 'session_child' && event.sessionId === output.sessionId,
                ),
                'parent session should emit session_child event',
              );
              assert(
                events.some(
                  (event) =>
                    event.type === 'task_update' &&
                    event.taskId === output.taskId &&
                    event.status === 'in_progress',
                ),
                'parent session should emit in_progress task update',
              );
              assert(
                events.some(
                  (event) =>
                    event.type === 'task_update' &&
                    event.taskId === output.taskId &&
                    event.status === 'done',
                ),
                'parent session should emit done task update',
              );

              // full_session 的单条超长消息也有硬上限（约 20k 字符），
              // 防止“至少保留最新一条”让超大消息绕过总预算。
              // 放在 resume 断言之后：它会额外追加一条子会话消息，不能扰动
              // 上方基于消息下标 / 数量的断言。
              appendSessionMessageV2({
                sessionId: output.sessionId,
                userId,
                role: 'assistant',
                content: [{ type: 'text', text: `超长正文:${'z'.repeat(60_000)}` }],
                clientRequestId: `${parentSessionId}:oversized-child-message`,
                status: 'final',
              });
              const oversizedFullSessionResult = await sandbox.execute(
                {
                  toolCallId: 'background-output-oversized',
                  toolName: 'background_output',
                  rawInput: { task_id: output.taskId, full_session: true },
                },
                new AbortController().signal,
                parentSessionId,
              );
              assert(
                oversizedFullSessionResult.isError === false,
                'background_output with an oversized child message should succeed',
              );
              const oversizedOutput =
                oversizedFullSessionResult.output &&
                typeof oversizedFullSessionResult.output === 'object'
                  ? (oversizedFullSessionResult.output as {
                      messages?: Array<{ content?: Array<{ text?: string }> }>;
                    })
                  : null;
              const oversizedText = (oversizedOutput?.messages ?? [])
                .flatMap((message) => message.content ?? [])
                .map((part) => part.text ?? '')
                .join('\n');
              assert(
                oversizedText.includes('[消息文本已截断'),
                'background_output full_session should cap oversized message text',
              );
              assert(
                oversizedText.length < 60_000,
                'background_output full_session should not return the oversized message verbatim',
              );

              const preservedResult = await sandbox.execute(
                {
                  toolCallId: 'task-call-3',
                  toolName: 'task',
                  rawInput: {
                    description: '让子代理自动确定思考档位',
                    prompt: '请给出自动定档后的最终结论',
                    subagent_type: 'explore',
                    load_skills: [],
                    run_in_background: true,
                  },
                },
                new AbortController().signal,
                parentSessionId,
                {
                  clientRequestId: 'parent-req-explicit',
                  nextRound: 2,
                  requestData: {
                    clientRequestId: 'parent-req-explicit',
                    message: '请再委派一个子代理',
                    model: 'o3',
                    maxTokens: 512,
                    reasoningEffort: 'low',
                    temperature: 1,
                    thinkingEnabled: true,
                    upstreamRetryMaxRetries: 1,
                    webSearchEnabled: false,
                  },
                },
              );
              assert(
                preservedResult.isError === false,
                'explicit-thinking task tool run should succeed',
              );
              if (!isTaskToolOutput(preservedResult.output)) {
                throw new Error('explicit-thinking task tool run should return structured output');
              }
              const preservedOutput = preservedResult.output;
              await waitFor(async () => {
                const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
                return graph.tasks[preservedOutput.taskId]?.status === 'completed';
              }, 'delegated child task with explicit thinking should complete automatically');

              const preservedUpstreamBody = JSON.parse(fetchCalls[2] ?? '{}');
              assertThinkingLevel(
                preservedUpstreamBody,
                'medium',
                'delegated child session should derive its thinking level independently of the parent',
              );

              const disabledThinkingResult = await sandbox.execute(
                {
                  toolCallId: 'task-call-4',
                  toolName: 'task',
                  rawInput: {
                    description: '让子代理在父会话关闭思考时仍有思考档位',
                    prompt: '请给出父会话关闭思考下的最终结论',
                    subagent_type: 'explore',
                    load_skills: [],
                    run_in_background: true,
                  },
                },
                new AbortController().signal,
                parentSessionId,
                {
                  clientRequestId: 'parent-req-disabled-thinking',
                  nextRound: 3,
                  requestData: {
                    clientRequestId: 'parent-req-disabled-thinking',
                    message: '父会话模型不支持思考',
                    model: 'gpt-4o',
                    thinkingEnabled: false,
                    upstreamRetryMaxRetries: 1,
                    webSearchEnabled: false,
                  },
                },
              );
              assert(
                disabledThinkingResult.isError === false,
                'disabled-thinking parent task tool run should succeed',
              );
              if (!isTaskToolOutput(disabledThinkingResult.output)) {
                throw new Error('disabled-thinking task tool run should return structured output');
              }
              const disabledThinkingOutput = disabledThinkingResult.output;
              await waitFor(async () => {
                const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
                return graph.tasks[disabledThinkingOutput.taskId]?.status === 'completed';
              }, 'delegated child task should complete when the parent disabled thinking');
              assertThinkingLevel(
                JSON.parse(fetchCalls[3] ?? '{}'),
                'medium',
                'delegated child session should still carry a valid thinking level when the parent disabled thinking',
              );

              const categoryResult = await sandbox.execute(
                {
                  toolCallId: 'task-call-5',
                  toolName: 'task',
                  rawInput: {
                    description: '让子代理按 deep 强度自动定档',
                    prompt: '请给出高强度任务的最终结论',
                    category: 'deep',
                    load_skills: [],
                    run_in_background: true,
                  },
                },
                new AbortController().signal,
                parentSessionId,
              );
              assert(categoryResult.isError === false, 'category task tool run should succeed');
              if (!isTaskToolOutput(categoryResult.output)) {
                throw new Error('category task tool run should return structured output');
              }
              const categoryOutput = categoryResult.output;
              await waitFor(async () => {
                const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
                return graph.tasks[categoryOutput.taskId]?.status === 'completed';
              }, 'delegated child task should complete for a category run');
              assertThinkingLevel(
                JSON.parse(fetchCalls[4] ?? '{}'),
                'high',
                'delegated child session should derive its thinking level from the task category intensity',
              );

              const unmatchedCategoryResult = await sandbox.execute(
                {
                  toolCallId: 'task-call-6',
                  toolName: 'task',
                  rawInput: {
                    description: '让子代理在未匹配分类时仍有默认档位',
                    prompt: '请给出未匹配分类下的最终结论',
                    category: 'not-a-known-category',
                    load_skills: [],
                    run_in_background: true,
                  },
                },
                new AbortController().signal,
                parentSessionId,
              );
              assert(
                unmatchedCategoryResult.isError === false,
                'unmatched-category task tool run should succeed',
              );
              if (!isTaskToolOutput(unmatchedCategoryResult.output)) {
                throw new Error('unmatched-category task tool run should return structured output');
              }
              const unmatchedCategoryOutput = unmatchedCategoryResult.output;
              await waitFor(async () => {
                const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
                return graph.tasks[unmatchedCategoryOutput.taskId]?.status === 'completed';
              }, 'delegated child task should complete for an unmatched category');
              assertThinkingLevel(
                JSON.parse(fetchCalls[5] ?? '{}'),
                'medium',
                'delegated child session should fall back to a default thinking level for an unmatched category',
              );

              await verifySameRoundSynchronousResume({
                fetchCalls,
                parentSessionId,
                sandbox,
                userId,
              });

              console.log('verify-task-tool-auto-run: ok');
            } finally {
              unsubscribe();
            }
          } finally {
            await closeDb();
          }
        },
      );
    },
  );

  await withTempEnv(
    {
      DATABASE_URL: ':memory:',
      AI_API_KEY: 'test-key',
      AI_API_BASE_URL: 'https://unit-test.invalid/v1',
    },
    async () => {
      await connectDb();
      await migrate();

      try {
        const userId = randomUUID();
        const parentSessionId = randomUUID();
        const childSessionId = randomUUID();
        const email = `subagent-permission-timeout-${userId}@openawork.local`;
        sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
          userId,
          email,
          'hash',
        ]);
        sqliteRun(
          // 父会话非空闲 → 单通道交付（T-25）的唤醒按设计「延后」，避免父侧上游请求
          // 打乱本场景基于计数的断言；唤醒本身由 verify-task-job-wake.ts 专门验收。
          `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', '{}', 'paused')`,
          [parentSessionId, userId],
        );
        sqliteRun(
          `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', ?, 'paused')`,
          [
            childSessionId,
            userId,
            JSON.stringify({
              createdByTool: 'task',
              parentSessionId,
              subagentType: 'explore',
            }),
          ],
        );

        const taskManager = new AgentTaskManagerImpl();
        const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
        const task = taskManager.addTask(graph, {
          title: '等待权限的子代理',
          description: '等待权限批准',
          status: 'running',
          blockedBy: [],
          sessionId: childSessionId,
          assignedAgent: 'explore',
          priority: 'medium',
          tags: ['task-tool'],
        });
        await taskManager.save(graph);

        sqliteRun(
          `INSERT INTO permission_requests
            (id, session_id, tool_name, scope, reason, risk_level, request_payload_json, expires_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [
            'perm-timeout-1',
            childSessionId,
            'write',
            '/tmp/demo.txt',
            '需要写文件',
            'medium',
            JSON.stringify({ clientRequestId: 'permission-timeout-req-1' }),
            Date.now() - 1_000,
          ],
        );

        const reconciliation = await reconcileSessionRuntime({ sessionId: childSessionId, userId });
        assert(
          reconciliation.status === 'paused',
          '权限等待中的 child session 应继续保持 paused，不应自动超时',
        );

        const refreshedGraph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
        const refreshedTask = refreshedGraph.tasks[task.id];
        assert(refreshedTask?.status === 'running', '权限等待中的 child task 不应被自动终止');
        assert(
          refreshedTask?.errorMessage === undefined,
          '权限等待中的 child task 不应写入超时错误',
        );

        const childMetadata = sqliteGet<{ metadata_json: string }>(
          'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
          [childSessionId, userId],
        );
        const parsedChildMetadata = childMetadata
          ? (JSON.parse(childMetadata.metadata_json) as Record<string, unknown>)
          : null;
        assert(
          parsedChildMetadata?.['terminalReason'] === undefined,
          '权限等待中的 child session 不应记录 terminalReason=timeout',
        );
        assert(
          parsedChildMetadata?.['timeoutSource'] === undefined,
          '权限等待中不应写入 timeoutSource',
        );

        const permissionStatus = sqliteGet<{ status: string; decision: string | null }>(
          'SELECT status, decision FROM permission_requests WHERE id = ? LIMIT 1',
          ['perm-timeout-1'],
        );
        assert(
          permissionStatus?.status === 'pending',
          '过期时间字段不应再自动把 permission request 收敛为 rejected',
        );
        assert(
          permissionStatus?.decision === null,
          '未处理的 permission request 不应自动写 decision',
        );
      } finally {
        await closeDb();
      }
    },
  );

  const startupActivityFetchCalls: string[] = [];
  await withTempEnv(
    {
      DATABASE_URL: ':memory:',
      AI_API_KEY: 'test-key',
      AI_API_BASE_URL: 'https://unit-test.invalid/v1',
      OPENAWORK_TASK_CHILD_FIRST_RESPONSE_TIMEOUT_MS: '50',
      OPENAWORK_DISABLE_MCP_FLAT_TOOLS: '1',
    },
    async () => {
      await withMockFetch(
        async (_url, init) => {
          const body = await readFetchBody(_url, init);
          // 同上：排除标题/图标生成旁路请求，保持「只发起一次 upstream 请求」的计数语义。
          if (!isSessionTitleGenerationRequest(body)) {
            startupActivityFetchCalls.push(body);
          }
          return createDelayedChatCompletionsStream({
            delayMs: 80,
            request: _url,
            signal: readFetchSignal(_url, init),
            text: '子代理启动后的最终结论。',
          });
        },
        async () => {
          await connectDb();
          await migrate();

          try {
            const userId = randomUUID();
            const parentSessionId = randomUUID();
            const email = `subagent-startup-activity-${userId}@openawork.local`;
            sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
              userId,
              email,
              'hash',
            ]);
            sqliteRun(
              // 父会话非空闲 → 单通道交付（T-25）的唤醒按设计「延后」，避免父侧上游请求
              // 打乱本场景基于计数的断言；唤醒本身由 verify-task-job-wake.ts 专门验收。
              // yolo 档位：本脚本关注交付/回流契约，委派免审批（权限门控由
              // verify-task-tool-permission-gate.ts 专门验收）。
              `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', '{"permissionMode":"yolo"}', 'paused')`,
              [parentSessionId, userId],
            );

            const sandbox = createDefaultSandbox();
            const taskManager = new AgentTaskManagerImpl();
            const result = await sandbox.execute(
              {
                toolCallId: 'task-startup-activity-call-1',
                toolName: 'task',
                rawInput: {
                  description: '让子代理启动后延迟返回最终结论',
                  prompt: '请在短暂准备后给出最终结论',
                  subagent_type: 'explore',
                  load_skills: [],
                  run_in_background: true,
                },
              },
              new AbortController().signal,
              parentSessionId,
              {
                clientRequestId: 'parent-startup-activity-req-1',
                nextRound: 2,
                requestData: {
                  clientRequestId: 'parent-startup-activity-req-1',
                  message: '请委派一个启动后会稍晚才输出结论的子代理',
                  model: 'gpt-4o',
                  maxTokens: 512,
                  temperature: 1,
                  upstreamRetryMaxRetries: 1,
                  webSearchEnabled: false,
                },
              },
            );

            assert(result.isError === false, '子代理启动活动场景的 task 启动应成功');
            assert(isTaskToolOutput(result.output), '子代理启动活动场景仍应返回结构化 task 输出');

            const output = result.output;

            await waitFor(async () => {
              const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
              return graph.tasks[output.taskId]?.status === 'completed';
            }, '子代理启动后不应再因延迟首包而误触发首响应超时');

            const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
            const task = graph.tasks[output.taskId];
            assert(task?.status === 'completed', '子代理启动活动后父任务最终应完成');
            assert(typeof task?.result === 'string', '子代理启动活动后应产生可见任务结果');

            const childMetadata = sqliteGet<{ metadata_json: string }>(
              'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
              [output.sessionId, userId],
            );
            const parsedChildMetadata = childMetadata
              ? (JSON.parse(childMetadata.metadata_json) as Record<string, unknown>)
              : null;
            assert(
              parsedChildMetadata?.['terminalReason'] !== 'timeout',
              '子代理启动活动后 child session 不应留下 timeout 终结原因',
            );

            const parentMessages = listSessionMessages({ sessionId: parentSessionId, userId });
            const parentTaskResult = parentMessages.find((message) => message.role === 'tool');
            const parentTaskResultPart = extractToolResultPart(parentTaskResult);
            const parentTaskOutput = extractStructuredToolResultOutput(parentTaskResultPart);
            assert(parentTaskOutput?.['status'] === 'done', '父会话 tool_result 应反映成功终态');
            assert(
              parentTaskOutput?.['reason'] === undefined,
              '子代理启动活动场景成功后父会话 tool_result 不应残留 timeout reason',
            );
            assert(
              parentTaskOutput?.['timeoutSource'] === undefined,
              '非 timeout 的成功场景不应暴露 timeoutSource',
            );
            assert(
              startupActivityFetchCalls.length === 1,
              '子代理启动活动应阻止首响应超时重试，最终只发起一次 upstream 请求',
            );
          } finally {
            await closeDb();
          }
        },
      );
    },
  );

  await withTempEnv(
    {
      DATABASE_URL: ':memory:',
      AI_API_KEY: 'test-key',
      AI_API_BASE_URL: 'https://unit-test.invalid/v1',
    },
    async () => {
      await connectDb();
      await migrate();

      try {
        const userId = randomUUID();
        const parentSessionId = randomUUID();
        const childSessionId = randomUUID();
        const email = `subagent-timeout-reconcile-${userId}@openawork.local`;
        sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
          userId,
          email,
          'hash',
        ]);
        sqliteRun(
          // 父会话非空闲 → 单通道交付（T-25）的唤醒按设计「延后」，避免父侧上游请求
          // 打乱本场景基于计数的断言；唤醒本身由 verify-task-job-wake.ts 专门验收。
          `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', '{}', 'paused')`,
          [parentSessionId, userId],
        );
        sqliteRun(
          `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', ?, 'running')`,
          [
            childSessionId,
            userId,
            JSON.stringify({
              createdByTool: 'task',
              parentSessionId,
              subagentType: 'explore',
            }),
          ],
        );
        // 运行时对账有 60s「刚派发」宽限期（`SESSION_DISPATCH_GRACE_SECONDS`）：
        // 刚插入的行 `updated_at` 就是现在，会被宽限期跳过而不判残留。这里把
        // 过期 child session 的 `updated_at` 拨到宽限期之外，模拟真正的僵尸残留。
        sqliteRun(`UPDATE sessions SET updated_at = datetime('now', '-5 minutes') WHERE id = ?`, [
          childSessionId,
        ]);

        const taskManager = new AgentTaskManagerImpl();
        const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
        const task = taskManager.addTask(graph, {
          title: '重启后待补偿的子代理',
          description: '等待 stale runtime reconcile',
          status: 'running',
          blockedBy: [],
          sessionId: childSessionId,
          assignedAgent: 'explore',
          priority: 'medium',
          tags: ['task-tool'],
        });
        await taskManager.save(graph);

        const reconciliation = await reconcileSessionRuntime({ sessionId: childSessionId, userId });
        assert(reconciliation.wasReset === true, '过期 child session 的 reconcile 应判定为 reset');
        assert(reconciliation.status === 'idle', '过期 child session 的 session 状态应收敛为 idle');

        const refreshedGraph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
        const refreshedTask = refreshedGraph.tasks[task.id];
        assert(
          refreshedTask?.status === 'failed',
          '无活跃 runtime thread 的 child task 仍会被收敛为失败，但不应按 deadline 超时处理',
        );

        const childMetadata = sqliteGet<{ metadata_json: string }>(
          'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
          [childSessionId, userId],
        );
        const parsedChildMetadata = childMetadata
          ? (JSON.parse(childMetadata.metadata_json) as Record<string, unknown>)
          : null;
        assert(
          parsedChildMetadata?.['terminalReason'] === undefined,
          '取消总 deadline 语义后，reconcile 不应再把 child session 标成 timeout',
        );
        assert(
          parsedChildMetadata?.['timeoutSource'] === undefined,
          '取消总 deadline 语义后，reconcile 不应写入 timeoutSource=deadline',
        );
      } finally {
        await closeDb();
      }
    },
  );

  await withTempEnv(
    {
      DATABASE_URL: ':memory:',
      AI_API_KEY: 'test-key',
      AI_API_BASE_URL: 'https://unit-test.invalid/v1',
    },
    async () => {
      await connectDb();
      await migrate();

      try {
        const userId = randomUUID();
        const parentSessionId = randomUUID();
        const childSessionId = randomUUID();
        const email = `subagent-question-timeout-${userId}@openawork.local`;
        sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
          userId,
          email,
          'hash',
        ]);
        sqliteRun(
          // 父会话非空闲 → 单通道交付（T-25）的唤醒按设计「延后」，避免父侧上游请求
          // 打乱本场景基于计数的断言；唤醒本身由 verify-task-job-wake.ts 专门验收。
          `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', '{}', 'paused')`,
          [parentSessionId, userId],
        );
        sqliteRun(
          `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', ?, 'paused')`,
          [
            childSessionId,
            userId,
            JSON.stringify({
              createdByTool: 'task',
              parentSessionId,
              subagentType: 'explore',
            }),
          ],
        );

        const taskManager = new AgentTaskManagerImpl();
        const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
        const task = taskManager.addTask(graph, {
          title: '等待问题回答的子代理',
          description: '等待用户回答问题',
          status: 'running',
          blockedBy: [],
          sessionId: childSessionId,
          assignedAgent: 'explore',
          priority: 'medium',
          tags: ['task-tool'],
        });
        await taskManager.save(graph);

        sqliteRun(
          `INSERT INTO question_requests
            (id, session_id, user_id, tool_name, title, questions_json, request_payload_json, expires_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [
            'question-timeout-1',
            childSessionId,
            userId,
            'question',
            '需要用户补充信息',
            JSON.stringify([{ question: '请确认目标环境？' }]),
            JSON.stringify({ clientRequestId: 'question-timeout-req-1' }),
            Date.now() - 1_000,
          ],
        );

        const reconciliation = await reconcileSessionRuntime({ sessionId: childSessionId, userId });
        assert(
          reconciliation.status === 'paused',
          '问题等待中的 child session 应继续保持 paused，不应自动超时',
        );

        const refreshedGraph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
        const refreshedTask = refreshedGraph.tasks[task.id];
        assert(refreshedTask?.status === 'running', '问题等待中的 child task 不应被自动终止');
        assert(
          refreshedTask?.errorMessage === undefined,
          '问题等待中的 child task 不应写入超时错误',
        );

        const childMetadata = sqliteGet<{ metadata_json: string }>(
          'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
          [childSessionId, userId],
        );
        const parsedChildMetadata = childMetadata
          ? (JSON.parse(childMetadata.metadata_json) as Record<string, unknown>)
          : null;
        assert(
          parsedChildMetadata?.['terminalReason'] === undefined,
          '问题等待中的 child session 不应记录 terminalReason=timeout',
        );
        assert(
          parsedChildMetadata?.['timeoutSource'] === undefined,
          '问题等待中不应写入 timeoutSource',
        );

        const questionStatus = sqliteGet<{ status: string }>(
          'SELECT status FROM question_requests WHERE id = ? LIMIT 1',
          ['question-timeout-1'],
        );
        assert(
          questionStatus?.status === 'pending',
          '未处理的 question request 应继续保持 pending',
        );
      } finally {
        await closeDb();
      }
    },
  );
}

void main().catch((error) => {
  console.error('verify-task-tool-auto-run: failed');
  console.error(error);
  process.exitCode = 1;
});
