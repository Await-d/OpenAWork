import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  appendSessionMessageV2,
  listSessionMessagesV2 as listSessionMessages,
} from '../message/message-v2-adapter.js';
import { closeDb, connectDb, migrate, sqliteGet, sqliteRun, WORKSPACE_ROOT } from '../infra/db.js';
import { executeToolCalls } from '../routes/stream.js';
import { resumeApprovedPermissionRequest } from '../routes/stream-runtime.js';
import {
  assert,
  createChatCompletionsStream,
  readFetchBody,
  waitFor,
  withMockFetch,
  withTempEnv,
} from './task-verification-helpers.js';

/**
 * 验收：`batch` 续跑**不再重复执行**上一次已跑完的子调用。
 *
 * 修复的缺陷（P0-1）：审批暂停时顶层 `batch` 的 `tool_result` 带着
 * `pendingPermissionRequestId`，`replayBlockedToolCalls` 的 `completed` 集合
 * 会把它排除 → 整批重放。批里已经成功的 `write` / `edit` 会被执行第二遍。
 *
 * 怎么让"重复执行"可观测 —— **一次性探针**：
 *   1. batch = `[write(PROBE, 'v1'), bash(pwd)]`；`write` 走 allow，`bash` 走 ask；
 *   2. 首轮：write 落盘 v1，bash 挂起 → 整批 pending；
 *   3. **外部**把 PROBE 改写成 v2（模拟"这之后别的东西改过它"）；
 *   4. 批准续跑；
 *   5. 断言 PROBE 仍是 v2。
 *
 * 为什么这个探针是判定的关键：`write` 是**幂等**的（重复写同样的内容看不出差别），
 * 所以直接比较内容永远无法证明它被跑了两次。外部改写把"是否又执行了一遍"
 * 变成一个**不可逆的观测点**：只要 write 再跑一次，内容必然退回 v1。
 *
 * 与 `verify-batch-permission-collect` 的分工：那个脚本锁的是"挂起的兄弟按
 * tool_use 顺序续跑"，本脚本锁的是"已完成的兄弟不得重跑"。两者合起来才是
 * 完整的续跑语义。
 */

const CLIENT_REQUEST_ID = 'batch-subcall-resume-req-1';
const PROBE_FILE_NAME = 'verify-batch-subcall-resume-probe.txt';
const V1_CONTENT = 'v1-written-by-batch\n';
const V2_CONTENT = 'v2-written-externally-after-pause\n';
const BATCH_TOOL_CALL_ID = 'call-batch';

/**
 * 会话转录里的 `tool_result` 视图。
 *
 * 为什么需要局部类型：`listSessionMessagesV2` 的 `content` 是 `MessageContent`
 * 联合（text / tool_call / tool_result …）。`filter(p => p.type === 'tool_result')`
 * **不会**窄化元素类型（不带谓词时 `Array.filter` 保留原元素类型），直接读
 * `output` / `pendingPermissionRequestId` 会报「属性不存在于 TextContent」。
 * 这里用一次显式谓词把窄化收口，三处读取共用。
 */
interface ToolResultPartView {
  type: 'tool_result';
  toolCallId: string;
  output?: unknown;
  isError?: boolean;
  pendingPermissionRequestId?: string;
}

function isToolResultPart(part: unknown): part is ToolResultPartView {
  return (
    typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'tool_result'
  );
}

/**
 * 读取顶层 batch 调用落库的全部 `tool_result`（暂停态 / 续跑后各一条）。
 *
 * 用 for 循环而不是 `.filter(isToolResultPart)`：`Array.filter` 的类型谓词重载
 * 要求谓词参数就是数组元素类型（`MessageContent`），而 `unknown` 更宽泛会让
 * 重载不生效 —— 窄化随后失效，`part.toolCallId` 又会报「不存在于 TextContent」。
 * 写成普通 if 调用后 TS 按谓词正常窄化。
 */
function listBatchToolResults(sessionId: string, userId: string): ToolResultPartView[] {
  const collected: ToolResultPartView[] = [];
  for (const message of listSessionMessages({ sessionId, userId })) {
    for (const part of message.content ?? []) {
      if (!isToolResultPart(part)) continue;
      if (part.toolCallId !== BATCH_TOOL_CALL_ID) continue;
      collected.push(part);
    }
  }
  return collected;
}

/** 从顶层 batch 结果里取 `results[]`。 */
function readSubCalls(
  output: unknown,
): Array<{ tool?: string; status?: string; identity?: string }> {
  if (!output || typeof output !== 'object') return [];
  const results = (output as { results?: unknown }).results;
  return Array.isArray(results)
    ? (results as Array<{ tool?: string; status?: string; identity?: string }>)
    : [];
}

function configureOpenAIProvider(userId: string): void {
  const now = new Date().toISOString();
  const providerConfig = [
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
  ];
  const activeSelection = {
    chat: { providerId: 'openai', modelId: 'gpt-4o' },
    fast: { providerId: 'openai', modelId: 'gpt-4o' },
  };

  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'providers', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [userId, JSON.stringify(providerConfig)],
  );
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'active_selection', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [userId, JSON.stringify(activeSelection)],
  );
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
      await withMockFetch(
        async (url, init) => {
          await readFetchBody(url, init);
          return createChatCompletionsStream('已收到整批工具结果。');
        },
        async () => {
          await connectDb();
          await migrate();

          const probePath = join(WORKSPACE_ROOT, PROBE_FILE_NAME);
          const permissionsPath = join(WORKSPACE_ROOT, '.openawork.permissions.json');
          let permissionsBackup: string | null = null;
          let hadPermissionsFile = false;

          try {
            hadPermissionsFile = existsSync(permissionsPath);
            if (hadPermissionsFile) {
              permissionsBackup = readFileSync(permissionsPath, 'utf8');
            }
            writeFileSync(
              permissionsPath,
              JSON.stringify({
                rules: [
                  { permission: 'write', pattern: '*', action: 'allow' },
                  { permission: 'bash', pattern: '*', action: 'ask' },
                ],
              }),
            );
            rmSync(probePath, { force: true });

            const userId = randomUUID();
            const sessionId = randomUUID();
            sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
              userId,
              `batch-subcall-${userId}@openawork.local`,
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
              message: '写一个文件，再运行 pwd',
              model: 'gpt-4o',
              maxTokens: 512,
              temperature: 1,
              webSearchEnabled: false,
              workingDirectory: WORKSPACE_ROOT,
            };

            const batchInput = {
              tool_calls: [
                { tool: 'write', parameters: { filePath: probePath, content: V1_CONTENT } },
                { tool: 'bash', parameters: { command: 'pwd' } },
              ],
            };

            appendSessionMessageV2({
              sessionId,
              userId,
              role: 'user',
              clientRequestId: CLIENT_REQUEST_ID,
              content: [{ type: 'text', text: requestData.message }],
            });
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

            // ── 首轮：write 成功落盘，bash 挂起审批 ──────────────────────────
            const pauseResult = await executeToolCalls({
              clientRequestId: CLIENT_REQUEST_ID,
              executionContext: {
                clientRequestId: CLIENT_REQUEST_ID,
                nextRound: 2,
                requestData,
                userId,
              },
              enabledToolNames: new Set(['batch', 'write', 'bash']),
              eventSequence: { value: 1 },
              runId: randomUUID(),
              signal: new AbortController().signal,
              sessionContext: {
                metadataJson: JSON.stringify({ workingDirectory: WORKSPACE_ROOT }),
              },
              sessionId,
              state: {
                toolCalls: new Map<string, { toolName: string; inputText: string }>([
                  [
                    BATCH_TOOL_CALL_ID,
                    { toolName: 'batch', inputText: JSON.stringify(batchInput) },
                  ],
                ]),
              },
              turnFileDiffs: new Map(),
              userId,
              writeChunk: () => undefined,
              workspaceRoot: WORKSPACE_ROOT,
            });

            assert(
              pauseResult.hasPendingPermission === true,
              'batch 应因 bash 子调用需要审批而暂停',
            );
            assert(existsSync(probePath), 'batch 内走 allow 的 write 子调用必须在暂停前就已落盘');
            assert(
              readFileSync(probePath, 'utf8') === V1_CONTENT,
              `首轮 write 子调用应写入 v1，实际 ${JSON.stringify(readFileSync(probePath, 'utf8'))}`,
            );

            // 落盘的顶层 tool_result 必须已经带上「已完成」的子调用记录，
            // 否则续跑时无从取回（这正是修复的数据前提）。
            const pausedResults = listBatchToolResults(sessionId, userId);
            assert(
              pausedResults.length === 1,
              `暂停时应恰好落库 1 条顶层 batch tool_result，实际 ${pausedResults.length} 条`,
            );
            const pausedSubCalls = readSubCalls(pausedResults[0]?.output);
            assert(
              pausedSubCalls.length === 2,
              `顶层 batch 结果应含 2 条子调用，实际 ${pausedSubCalls.length} 条`,
            );
            assert(
              pausedSubCalls[0]?.tool === 'write' && pausedSubCalls[0]?.status === 'completed',
              `首条子调用应是已完成的 write，实际 ${JSON.stringify(pausedSubCalls[0])}`,
            );
            assert(
              typeof pausedSubCalls[0]?.identity === 'string' &&
                (pausedSubCalls[0]?.identity ?? '').length > 0,
              '已完成的子调用必须带 identity 指纹（续跑记忆的键）',
            );
            assert(
              pausedSubCalls[1]?.tool === 'bash' && pausedSubCalls[1]?.status === 'pending',
              `第二条子调用应是待审批的 bash，实际 ${JSON.stringify(pausedSubCalls[1])}`,
            );

            // ── 关键一步：外部改写探针，让「重复执行」变成不可逆的观测点 ──
            writeFileSync(probePath, V2_CONTENT);

            await waitFor(() => {
              const row = sqliteGet<{ id: string }>(
                `SELECT id FROM permission_requests
                 WHERE session_id = ? AND status = 'pending' LIMIT 1`,
                [sessionId],
              );
              return typeof row?.id === 'string';
            }, '待审批的 permission_requests 行应已落库');

            const pendingRow = sqliteGet<{ id: string; request_payload_json: string | null }>(
              `SELECT id, request_payload_json FROM permission_requests
               WHERE session_id = ? AND status = 'pending' LIMIT 1`,
              [sessionId],
            );
            assert(pendingRow?.id, '待审批的 permission_requests 行应存在');

            const payload = JSON.parse(pendingRow.request_payload_json ?? '{}') as {
              blockedToolCalls?: Array<{
                toolCallId: string;
                toolName: string;
                rawInput: Record<string, unknown>;
              }>;
            };
            const blockedCalls = payload.blockedToolCalls ?? [];
            assert(
              blockedCalls.some((call) => call.toolCallId === BATCH_TOOL_CALL_ID),
              '挂起载荷必须包含顶层 batch 调用（续跑要从它取回已完成子调用）',
            );

            sqliteRun(
              `UPDATE permission_requests
               SET status = 'approved', decision = 'once', updated_at = datetime('now')
               WHERE id = ?`,
              [pendingRow.id],
            );

            // ── 批准并续跑 ────────────────────────────────────────────────
            await resumeApprovedPermissionRequest({
              payload: {
                clientRequestId: CLIENT_REQUEST_ID,
                nextRound: 2,
                requestData,
                toolCallId: blockedCalls[0]?.toolCallId ?? BATCH_TOOL_CALL_ID,
                toolName: blockedCalls[0]?.toolName ?? 'batch',
                rawInput: blockedCalls[0]?.rawInput ?? batchInput,
                blockedToolCalls: blockedCalls,
              },
              sessionId,
              userId,
            });

            // 续跑收尾后，顶层 batch 的 tool_result 必须被重写为「整批完成」。
            await waitFor(() => {
              const rows = listBatchToolResults(sessionId, userId);
              if (rows.length === 0) return false;
              return rows.every((part) => !part.pendingPermissionRequestId);
            }, '续跑后顶层 batch 结果不应再挂着 pendingPermissionRequestId');

            // ── 判定：已完成的 write 不得重跑 ──────────────────────────────
            const finalContent = readFileSync(probePath, 'utf8');
            assert(
              finalContent === V2_CONTENT,
              `续跑不得重复执行已完成的 write 子调用：探针应保持外部改写后的内容，实际 ${JSON.stringify(finalContent)}`,
            );

            // 反向确认：续跑**确实**执行了挂起的 bash（否则"没重跑"可能只是整段没跑）。
            const resumedRows = listBatchToolResults(sessionId, userId);
            const resumedSubCalls = readSubCalls(resumedRows.at(-1)?.output);
            assert(
              resumedSubCalls.length === 2,
              `续跑后应仍为 2 条子调用（已完成的复用 + 挂起的补跑），实际 ${resumedSubCalls.length} 条`,
            );
            assert(
              resumedSubCalls[1]?.tool === 'bash' && resumedSubCalls[1]?.status === 'completed',
              `续跑后挂起的 bash 应已完成，实际 ${JSON.stringify(resumedSubCalls[1])}`,
            );

            console.log('verify-batch-subcall-resume-idempotent: ok');
          } finally {
            rmSync(probePath, { force: true });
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
  console.error('verify-batch-subcall-resume-idempotent: failed');
  console.error(error);
  process.exitCode = 1;
});
