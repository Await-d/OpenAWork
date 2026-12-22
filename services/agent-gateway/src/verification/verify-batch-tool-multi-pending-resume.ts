import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendSessionMessageV2, listSessionMessagesV2 } from '../message/message-v2-adapter.js';
import {
  closeDb,
  connectDb,
  migrate,
  sqliteAll,
  sqliteGet,
  sqliteRun,
  WORKSPACE_ROOT,
} from '../infra/db.js';
import { parseApprovedPermissionResumePayload } from '../permission/permission-contract.js';
import { executeToolCalls } from '../routes/stream.js';
import {
  resumeApprovedPermissionRequest,
  resumeRejectedPermissionRequest,
} from '../routes/stream-runtime.js';
import {
  assert,
  createChatCompletionsStream,
  readFetchBody,
  withMockFetch,
  withTempEnv,
} from './task-verification-helpers.js';

/**
 * 验收：同一个 `batch` 里多个子调用各自产生 pending 权限时，批准续跑只执行一次。
 *
 * 修复的缺陷：子调用的 toolCallId 形如 `<父调用 id>:<index>`。第二条 pending 的
 * 载荷会把子调用与父调用一起塞进 blockedToolCalls，续跑时子调用被当成顶层调用
 * 单独执行；两条审批背靠背提交时，两次续跑还会并发重放同一批 blocked calls，
 * 导致子调用执行两次或遗留一条幽灵 pending。这里同时覆盖：
 *   - serial：先批准第一条并等待续跑（此时第二条仍 pending，尾部应交接给第二条）；
 *   - concurrent：两条先同时置为 approved，再背靠背触发两次续跑（按会话串行队列）；
 *   - reject-child：拒绝只带子调用锚点（`call-batch:1`）的 pending 时，拒绝结果必须
 *     回落到顶层 `call-batch`，不能写出孤立的 `call-batch:1` tool part。
 */

const CLIENT_REQUEST_ID = 'batch-tool-multi-pending-req-1';
const BATCH_TOOL_CALL_ID = 'call-batch';

type ScenarioMode = 'serial' | 'concurrent' | 'reject-child';

interface UpstreamCounter {
  calls: number;
}

interface PendingRow {
  id: string;
  tool_name: string;
  request_payload_json: string | null;
}

function configureOpenAIProvider(userId: string): void {
  const now = new Date().toISOString();
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'providers', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [
      userId,
      JSON.stringify([
        {
          id: 'openai',
          type: 'openai',
          name: 'OpenAI',
          enabled: true,
          baseUrl: 'https://unit-test.invalid/v1',
          apiKey: 'test-key',
          upstreamProtocol: 'chat_completions',
          defaultModels: [{ id: 'gpt-4o', label: 'GPT-4o', enabled: true }],
          createdAt: now,
          updatedAt: now,
        },
      ]),
    ],
  );
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'active_selection', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [
      userId,
      JSON.stringify({
        chat: { providerId: 'openai', modelId: 'gpt-4o' },
        fast: { providerId: 'openai', modelId: 'gpt-4o' },
      }),
    ],
  );
}

function readPendingRows(sessionId: string): PendingRow[] {
  return sqliteAll<PendingRow>(
    `SELECT id, tool_name, request_payload_json
     FROM permission_requests
     WHERE session_id = ? AND status = 'pending'
     ORDER BY created_at ASC, id ASC`,
    [sessionId],
  );
}

function approveRow(row: PendingRow): void {
  sqliteRun(
    `UPDATE permission_requests
     SET status = 'approved', decision = 'once', updated_at = datetime('now')
     WHERE id = ? AND status = 'pending'`,
    [row.id],
  );
}

function readLogLines(logPath: string): string[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

async function runScenario(mode: ScenarioMode, counter: UpstreamCounter): Promise<void> {
  const logPath = join(WORKSPACE_ROOT, `verify-batch-tool-multi-pending-${mode}.log`);
  rmSync(logPath, { force: true });
  counter.calls = 0;

  try {
    const userId = randomUUID();
    const sessionId = randomUUID();
    sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
      userId,
      `batch-tool-multi-${mode}-${userId}@openawork.local`,
      'hash',
    ]);
    configureOpenAIProvider(userId);
    sqliteRun(
      `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status)
       VALUES (?, ?, '[]', ?, 'running')`,
      [sessionId, userId, JSON.stringify({ workingDirectory: WORKSPACE_ROOT })],
    );

    const requestData = {
      clientRequestId: CLIENT_REQUEST_ID,
      message: '批量运行两条命令',
      model: 'gpt-4o',
      maxTokens: 512,
      temperature: 1,
      webSearchEnabled: false,
      workingDirectory: WORKSPACE_ROOT,
    };
    appendSessionMessageV2({
      sessionId,
      userId,
      role: 'user',
      clientRequestId: CLIENT_REQUEST_ID,
      content: [{ type: 'text', text: requestData.message }],
    });

    const quotedLogPath = JSON.stringify(logPath);
    const batchInput = {
      tool_calls: [
        { tool: 'bash', parameters: { command: `echo run1 >> ${quotedLogPath}` } },
        { tool: 'bash', parameters: { command: `echo run2 >> ${quotedLogPath}` } },
      ],
    };
    appendSessionMessageV2({
      sessionId,
      userId,
      role: 'assistant',
      clientRequestId: `${CLIENT_REQUEST_ID}:assistant:1`,
      content: [
        {
          type: 'tool_call',
          toolCallId: BATCH_TOOL_CALL_ID,
          toolName: 'batch',
          input: batchInput,
        },
      ],
    });

    const pauseResult = await executeToolCalls({
      clientRequestId: CLIENT_REQUEST_ID,
      executionContext: {
        clientRequestId: CLIENT_REQUEST_ID,
        nextRound: 2,
        requestData,
        userId,
      },
      enabledToolNames: new Set(['batch', 'bash']),
      eventSequence: { value: 1 },
      runId: randomUUID(),
      signal: new AbortController().signal,
      sessionContext: {
        metadataJson: JSON.stringify({ workingDirectory: WORKSPACE_ROOT }),
      },
      sessionId,
      state: {
        toolCalls: new Map([
          [BATCH_TOOL_CALL_ID, { toolName: 'batch', inputText: JSON.stringify(batchInput) }],
        ]),
      },
      turnFileDiffs: new Map(),
      userId,
      writeChunk: () => undefined,
      workspaceRoot: WORKSPACE_ROOT,
    });

    assert(pauseResult.hasPendingPermission === true, `[${mode}] batch 应暂停等待审批`);
    assert(
      JSON.stringify(pauseResult.pendingToolCallIds) === JSON.stringify([BATCH_TOOL_CALL_ID]),
      `[${mode}] 顶层只应阻塞 batch 调用，实际 ${JSON.stringify(pauseResult.pendingToolCallIds)}`,
    );

    const pendingRows = readPendingRows(sessionId);
    assert(
      pendingRows.length === 2,
      `[${mode}] 两个 bash 子调用应各自产生一条 pending，实际 ${pendingRows.length} 条`,
    );
    const firstRow = pendingRows[0]!;
    const secondRow = pendingRows[1]!;
    const firstPayload = parseApprovedPermissionResumePayload(firstRow.request_payload_json);
    const secondPayload = parseApprovedPermissionResumePayload(secondRow.request_payload_json);
    assert(firstPayload && secondPayload, `[${mode}] pending 载荷应可解析`);

    if (mode === 'serial') {
      approveRow(firstRow);
      await resumeApprovedPermissionRequest({
        payload: { ...firstPayload, toolName: firstRow.tool_name },
        sessionId,
        userId,
      });

      assert(counter.calls === 0, `[${mode}] 第一条批准后仍有 pending，不应调用上游模型`);
      assert(readLogLines(logPath).length === 0, `[${mode}] 第一条批准后不应提前执行子调用`);

      const refreshedSecond = sqliteGet<{ request_payload_json: string | null }>(
        `SELECT request_payload_json FROM permission_requests WHERE id = ?`,
        [secondRow.id],
      );
      const refreshedPayload = parseApprovedPermissionResumePayload(
        refreshedSecond?.request_payload_json ?? null,
      );
      assert(refreshedPayload, `[${mode}] 第二条 pending 载荷应可重新读取`);
      const deferredIds = (refreshedPayload.blockedToolCalls ?? []).map((call) => call.toolCallId);
      assert(
        JSON.stringify(deferredIds) === JSON.stringify([BATCH_TOOL_CALL_ID]),
        `[${mode}] 尾部交接后只应保留顶层 batch 调用（不得混入子调用），实际 ${JSON.stringify(
          deferredIds,
        )}`,
      );
      assert(
        refreshedPayload.toolCallId === BATCH_TOOL_CALL_ID,
        `[${mode}] 尾部交接后锚点应回落到顶层 batch，实际 ${refreshedPayload.toolCallId}`,
      );

      approveRow(secondRow);
      await resumeApprovedPermissionRequest({
        payload: { ...refreshedPayload, toolName: secondRow.tool_name },
        sessionId,
        userId,
      });
    } else if (mode === 'concurrent') {
      approveRow(firstRow);
      approveRow(secondRow);
      await Promise.all([
        resumeApprovedPermissionRequest({
          payload: { ...firstPayload, toolName: firstRow.tool_name },
          sessionId,
          userId,
        }),
        resumeApprovedPermissionRequest({
          payload: { ...secondPayload, toolName: secondRow.tool_name },
          sessionId,
          userId,
        }),
      ]);
    } else {
      // reject-child：模拟用户拒绝只带子调用锚点（`call-batch:1`）的 pending。
      // 路由层拒绝会级联把同会话其它 pending 一并置为 rejected，这里直接复现终态。
      sqliteRun(
        `UPDATE permission_requests
         SET status = 'rejected', decision = 'reject', updated_at = datetime('now')
         WHERE session_id = ? AND status = 'pending'`,
        [sessionId],
      );
      await resumeRejectedPermissionRequest({
        payload: { ...secondPayload, toolName: secondRow.tool_name },
        sessionId,
        userId,
      });

      assert(
        counter.calls === 1,
        `[${mode}] 拒绝后应续跑一轮模型，实际上游调用 ${counter.calls} 次`,
      );
      assert(readLogLines(logPath).length === 0, `[${mode}] 拒绝后不应执行被阻塞的子调用`);
      const parts = listSessionMessagesV2({ sessionId, userId }).flatMap(
        (message) => message.content,
      );
      assert(
        parts.some(
          (part) =>
            part.type === 'tool_result' &&
            part.toolCallId === BATCH_TOOL_CALL_ID &&
            part.isError === true,
        ),
        `[${mode}] 拒绝结果应落在顶层 batch 调用上`,
      );
      assert(
        !parts.some((part) => (part as { toolCallId?: string }).toolCallId === 'call-batch:1'),
        `[${mode}] 不应写出孤立的子调用 call-batch:1 tool part`,
      );
      const remainingPendingAfterReject = readPendingRows(sessionId);
      assert(
        remainingPendingAfterReject.length === 0,
        `[${mode}] 拒绝后不应遗留 pending 权限请求，实际 ${remainingPendingAfterReject.length} 条`,
      );
      return;
    }

    const lines = readLogLines(logPath);
    assert(
      lines.length === 2 && lines.filter((line) => line === 'run1').length === 1,
      `[${mode}] run1 应恰好执行一次，实际 ${JSON.stringify(lines)}`,
    );
    assert(
      lines.filter((line) => line === 'run2').length === 1,
      `[${mode}] run2 应恰好执行一次，实际 ${JSON.stringify(lines)}`,
    );
    const totalUpstreamCalls: number = counter.calls;
    assert(
      totalUpstreamCalls === 1,
      `[${mode}] 整批续跑只应调用上游一次，实际 ${totalUpstreamCalls}`,
    );
    const remainingPending = readPendingRows(sessionId);
    assert(
      remainingPending.length === 0,
      `[${mode}] 续跑后不应遗留 pending 权限请求，实际 ${remainingPending.length} 条`,
    );
    const unconsumedOnce = sqliteAll<{ id: string }>(
      `SELECT id FROM permission_requests
       WHERE session_id = ? AND status = 'approved' AND decision = 'once'`,
      [sessionId],
    );
    assert(
      unconsumedOnce.length === 0,
      `[${mode}] once 审批应全部消费，实际仍有 ${unconsumedOnce.length} 条`,
    );
  } finally {
    rmSync(logPath, { force: true });
  }
}

async function main(): Promise<void> {
  await withTempEnv(
    {
      DATABASE_URL: ':memory:',
      AI_API_KEY: 'test-key',
      AI_API_BASE_URL: 'https://unit-test.invalid/v1',
      OPENAWORK_DISABLE_MCP_FLAT_TOOLS: '1',
    },
    async () => {
      const counter: UpstreamCounter = { calls: 0 };
      await withMockFetch(
        async (url, init) => {
          counter.calls += 1;
          await readFetchBody(url, init);
          return createChatCompletionsStream('已收到整批工具结果。');
        },
        async () => {
          await connectDb();
          await migrate();

          const permissionsPath = join(WORKSPACE_ROOT, '.openawork.permissions.json');
          const hadPermissionsFile = existsSync(permissionsPath);
          const permissionsBackup = hadPermissionsFile
            ? readFileSync(permissionsPath, 'utf8')
            : null;
          try {
            writeFileSync(
              permissionsPath,
              JSON.stringify({ rules: [{ permission: 'bash', pattern: '*', action: 'ask' }] }),
            );

            await runScenario('serial', counter);
            await runScenario('concurrent', counter);
            await runScenario('reject-child', counter);

            console.log('verify-batch-tool-multi-pending-resume: ok');
          } finally {
            if (hadPermissionsFile && permissionsBackup !== null) {
              writeFileSync(permissionsPath, permissionsBackup);
            } else {
              rmSync(permissionsPath, { force: true });
            }
            await closeDb();
          }
        },
      );
    },
  );
}

void main().catch((error) => {
  console.error('verify-batch-tool-multi-pending-resume: failed');
  console.error(error);
  process.exitCode = 1;
});
