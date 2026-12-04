/**
 * 子代理选型契约验收（261102 批次 B：入口收敛为规范名 `subagent`）。
 *
 * 背景：历史上「联网新闻检索」被全部派给 `scout`。根因不是模型乱选，而是
 * ① 白名单里没有正确的委派对象；② 委派工具的参数说明为空；③ scout 定义无边界。
 * 本脚本锁定修复后的**机制与契约**（保证后续不退化）：
 *
 *   1) 正确选项存在：`web-researcher` 通过白名单，子会话拿到它自己的系统提示词；
 *   2) 错误选择会被纠正：未知 agent 经 Claude Code `Agent` 适配层被拒，错误信息
 *      列出可用名单（模型据此自纠）——D2-a 后白名单只约束 Claude Code 兼容入口；
 *   3) 模型读到的选型指引：`subagent` 工具描述 + schema 参数说明写明
 *      「联网资讯检索派 web-researcher，不要派 scout」；
 *   4) 委派解析：`web-researcher` / `scout` 各自命中内置描述符，提示词边界不丢失；
 *   5) 工具面开关继承：父会话关闭 PTC（`runCodeDisabled`）时子会话必须一并关闭，
 *      父会话重新开启后 resume 的子会话必须把存量禁用键删掉（不留永久关闭）。
 *
 * 不在覆盖范围：真模型「选型质量」属模型行为，需真实 LLM 手工验收（用一句
 * 「查一下今天的最新新闻」驱动会话，观察 tool call 的 `subagent_type`）。
 *
 * 运行：`bun run --filter @openAwork/agent-gateway test:subagent-selection`
 */
import { randomUUID } from 'node:crypto';
import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import {
  normalizeInputForCanonical,
  UnsupportedToolError,
} from '../claude-code/claude-code-input-adapters.js';
import { CLAUDE_CODE_AGENT_ALLOWED_AGENTS } from '../claude-code/claude-code-agent-allowed-agents.js';
import { closeDb, connectDb, migrate, sqliteGet, sqliteRun, WORKSPACE_ROOT } from '../infra/db.js';
import { invalidateCatalog } from '../provider/provider-catalog.js';
import { isGatewayToolEnabledForSessionMetadata } from '../session/session-tool-visibility.js';
import { resolveDelegatedAgent } from '../task/task-agent-resolution.js';
import { buildGatewayToolDefinitions } from '../tools/tool-definitions.js';
import { createDefaultSandbox } from '../tools/tool-sandbox.js';
import {
  assert,
  createProtocolAwareStream,
  readFetchBody,
  waitFor,
  withMockFetch,
  withTempEnv,
} from './task-verification-helpers.js';

function readOutputText(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

async function main(): Promise<void> {
  const requestedModels: string[] = [];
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
          const body = await readFetchBody(url, init);
          if (body) {
            const parsed = JSON.parse(body) as { model?: string };
            if (parsed.model) requestedModels.push(parsed.model);
          }
          return createProtocolAwareStream(url, '子代理已经执行完成。');
        },
        async () => {
          await connectDb();
          await migrate();

          try {
            const userId = randomUUID();
            const parentSessionId = randomUUID();
            sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
              userId,
              `subagent-selection-${userId}@openawork.local`,
              'hash',
            ]);
            // 父会话标记 `paused`：隔离单通道交付的同步唤醒（唤醒由
            // verify-task-job-wake.ts 专门验收），让本脚本只关注选举/解析契约。
            sqliteRun(
              // yolo 档位：本脚本关注子代理选型契约，委派免审批（权限门控由
              // verify-task-tool-permission-gate.ts 专门验收）。
              // `runCodeDisabled` 一并写在这里：第 1 段派发同时验收 PTC 关闭态的继承。
              `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status) VALUES (?, ?, '[]', '{"permissionMode":"yolo","runCodeDisabled":true}', 'paused')`,
              [parentSessionId, userId],
            );

            const sandbox = createDefaultSandbox();
            const executionContext = {
              clientRequestId: 'subagent-selection-req-1',
              nextRound: 2,
              requestData: {
                clientRequestId: 'subagent-selection-req-1',
                message: '请委派一个联网检索子代理',
                model: 'o3',
                maxTokens: 512,
                temperature: 1,
                upstreamRetryMaxRetries: 1,
                webSearchEnabled: false,
              },
            };

            // ── 1) 正确选项存在：web-researcher 通过委派并落到正确 agent ──
            // 白名单现在只约束 Claude Code `Agent` 兼容入口（D2-a）：先经适配层
            // 归一（校验 + canonical=subagent），再以 `subagent` 名走沙盒派发。
            const normalizedAgentCall = normalizeInputForCanonical('Agent', {
              description: '检索最新科技新闻',
              prompt: '检索今天的最新科技新闻，多来源交叉比对。',
              subagent_type: 'web-researcher',
              run_in_background: true,
            });
            assert(
              normalizedAgentCall.canonicalName === 'subagent',
              'Claude Code Agent call should be remapped to the canonical subagent tool',
            );

            const valid = await sandbox.execute(
              {
                toolCallId: 'subagent-selection-1',
                toolName: normalizedAgentCall.canonicalName,
                rawInput: normalizedAgentCall.normalizedFields,
              },
              new AbortController().signal,
              parentSessionId,
              executionContext,
            );
            const validOutput = readOutputText(valid.output);
            assert(valid.isError === false, 'web-researcher should pass the delegation gate');
            assert(
              validOutput.includes('web-researcher'),
              'launch output should name the delegated agent (web-researcher)',
            );

            const child = sqliteGet<{ id: string; metadata_json: string }>(
              `SELECT id, metadata_json FROM sessions
               WHERE user_id = ? AND metadata_json LIKE '%"subagentType":"web-researcher"%'
               LIMIT 1`,
              [userId],
            );
            assert(child !== undefined, 'web-researcher child session should be created');
            const childMetadata = JSON.parse(child.metadata_json) as Record<string, unknown>;
            const delegatedSystemPrompt = childMetadata['delegatedSystemPrompt'];
            assert(
              typeof delegatedSystemPrompt === 'string' &&
                delegatedSystemPrompt.includes('你是 Web Researcher'),
              'child session should receive the web-researcher system prompt',
            );
            const childSessionId = child.id;
            // 会话级「PTC 模式」关闭态必须继承：`run_code` 是**工具面**控制，可见性判定
            // （`session-tool-visibility`）与 PTC 指导段（`isRunCodePromptEnabled`）都读
            // 会话自身 metadata。不继承时父会话关掉 PTC、子代理照旧有 `run_code`，
            // 用户在顶栏做的收敛对整棵委派子树无效。
            assert(
              childMetadata['runCodeDisabled'] === true,
              'child session should inherit runCodeDisabled from the parent (PTC off stays off)',
            );
            // 两端接上：继承的键必须真的让工具面收敛（可见性判定读会话自身 metadata）。
            assert(
              isGatewayToolEnabledForSessionMetadata('run_code', childMetadata) === false,
              'run_code should be invisible in the child tool surface when PTC is off',
            );

            // ── 2) 错误选择会被纠正：未知 agent 被 Claude Code Agent 适配层拒绝，
            //      错误信息列出可用名单（模型据此自纠）──
            let rejectionMessage = '';
            let rejected = false;
            try {
              normalizeInputForCanonical('Agent', {
                prompt: '随便查点东西',
                subagent_type: 'web-researcher-typo',
                run_in_background: true,
              });
            } catch (error) {
              rejected = true;
              rejectionMessage = error instanceof Error ? error.message : String(error);
              assert(
                error instanceof UnsupportedToolError,
                'rejection should surface as UnsupportedToolError',
              );
            }
            assert(rejected, 'unknown agent type should be rejected by the Agent adapter layer');
            assert(
              rejectionMessage.includes('Invalid agent type'),
              'rejection output should explain the invalid agent type',
            );
            assert(
              rejectionMessage.includes('web-researcher') && rejectionMessage.includes('scout'),
              'rejection output should list the allowed agents so the model can self-correct',
            );
            // 白名单内容即 CLAUDE_CODE_AGENT_ALLOWED_AGENTS，错误信息须完整列出。
            for (const agentId of CLAUDE_CODE_AGENT_ALLOWED_AGENTS) {
              assert(
                rejectionMessage.includes(agentId),
                `rejection output should list allowed agent "${agentId}"`,
              );
            }

            // ── 3) 模型读到的选型指引 ──
            const definitions = buildGatewayToolDefinitions();
            const subagentTool = definitions.find(
              (definition) => definition.function.name === 'subagent',
            );
            assert(
              subagentTool !== undefined,
              'subagent tool definition should be exposed to the model',
            );
            assert(
              subagentTool.function.description.includes('web-researcher') &&
                subagentTool.function.description.includes('不要派 scout'),
              'subagent tool description should route 联网资讯检索 to web-researcher (not scout)',
            );
            const subagentTypeProperty = subagentTool.function.parameters.properties[
              'subagent_type'
            ] as { description?: unknown } | undefined;
            assert(
              typeof subagentTypeProperty?.description === 'string' &&
                subagentTypeProperty.description.includes('web-researcher') &&
                subagentTypeProperty.description.includes('不要派 scout'),
              'subagent tool subagent_type parameter should carry the selection guidance',
            );

            // ── 4) 委派解析：两个 agent 各自命中内置描述符，边界不丢失 ──
            const resolvedWebResearcher = resolveDelegatedAgent(userId, {
              subagent_type: 'web-researcher',
            });
            assert(
              resolvedWebResearcher.agentId === 'web-researcher' &&
                (resolvedWebResearcher.systemPrompt ?? '').includes('你是 Web Researcher'),
              'web-researcher should resolve to its builtin descriptor',
            );
            const resolvedScout = resolveDelegatedAgent(userId, { subagent_type: 'scout' });
            assert(
              resolvedScout.agentId === 'scout' &&
                (resolvedScout.systemPrompt ?? '').includes('不承接'),
              'scout should resolve to its bounded descriptor (联网资讯检索不承接)',
            );

            // ── 收尾：等子会话跑完，避免脚本关库竞态 ──
            const taskManager = new AgentTaskManagerImpl();
            await waitFor(async () => {
              const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
              const taskDone = Object.values(graph.tasks).some(
                (task) => task.sessionId === childSessionId && task.status === 'completed',
              );
              if (!taskDone) return false;
              // task 结算与 session 状态归位不是同一次写入：resume 的入口会按
              // `state_status === 'running'` 判「已在运行」并提前返回 settled（不更新 metadata）。
              // 第 5 段要断言 resume 后的 metadata，必须等两者都落定，否则会偶发假失败。
              const childState = sqliteGet<{ state_status: string }>(
                'SELECT state_status FROM sessions WHERE id = ? LIMIT 1',
                [childSessionId],
              );
              return childState?.state_status !== 'running';
            }, 'web-researcher child task should complete');

            // 推荐模型未接入时，检索子代理应继承父会话模型及其平台，不能强行发送 MiniMax。
            sqliteRun('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)', [
              userId,
              'providers',
              JSON.stringify([
                {
                  id: 'relay',
                  type: 'custom',
                  name: '已接入平台',
                  enabled: true,
                  baseUrl: 'https://unit-test.invalid/v1',
                  apiKey: 'test-key',
                  defaultModels: [{ id: 'relay-chat', label: '主对话模型', enabled: true }],
                },
              ]),
            ]);
            sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
              JSON.stringify({
                permissionMode: 'yolo',
                modelId: 'relay-chat',
                providerId: 'relay',
              }),
              parentSessionId,
            ]);
            invalidateCatalog(userId);
            const fallbackResult = await sandbox.execute(
              {
                toolCallId: 'subagent-model-fallback',
                toolName: 'subagent',
                rawInput: {
                  subagent_type: 'librarian',
                  prompt: '核查本地插件安装机制',
                  run_in_background: true,
                },
              },
              new AbortController().signal,
              parentSessionId,
              {
                ...executionContext,
                requestData: { ...executionContext.requestData, model: 'default' },
              },
            );
            assert(!fallbackResult.isError, '未接入推荐模型不应阻断检索子代理');
            const fallbackChild = sqliteGet<{ id: string; metadata_json: string }>(
              `SELECT id, metadata_json FROM sessions WHERE user_id = ?
               AND metadata_json LIKE '%"subagentType":"librarian"%' LIMIT 1`,
              [userId],
            );
            assert(fallbackChild, '检索子会话应创建成功');
            // 父会话此刻已重新开启 PTC（metadata 里没有 `runCodeDisabled`）：子会话不得
            // 凭空写入 `false` 脏键，保持该键「缺席 = 可用」的既有语义。
            assert(
              !(
                'runCodeDisabled' in
                (JSON.parse(fallbackChild.metadata_json) as Record<string, unknown>)
              ),
              'child session should not write a dirty runCodeDisabled key',
            );
            await waitFor(async () => {
              const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
              return Object.values(graph.tasks).some(
                (task) => task.sessionId === fallbackChild.id && task.status === 'completed',
              );
            }, '检索子代理应使用主对话模型完成任务');
            assert(requestedModels.includes('relay-chat'), '实际请求应使用主对话已接入的模型');
            assert(
              !requestedModels.some((model) => model.startsWith('minimax-')),
              '不得向未接入的 MiniMax 模型发起请求',
            );

            // ── 5) resume 必须跟随父会话**当前** PTC 状态 ──
            // 父会话已重新开启 PTC，此时 resume 第 1 段那个「关闭态」子会话，存量
            // `runCodeDisabled: true` 必须被删掉；否则一次性的关闭会被 resume 永久钉在
            // 子会话上（父会话恢复了 PTC，子代理却始终没有 `run_code`）。
            const resumeResult = await sandbox.execute(
              {
                toolCallId: 'subagent-ptc-resume',
                toolName: 'subagent',
                rawInput: {
                  subagent_type: 'web-researcher',
                  prompt: '继续补充检索',
                  session_id: childSessionId,
                  run_in_background: true,
                },
              },
              new AbortController().signal,
              parentSessionId,
              executionContext,
            );
            assert(!resumeResult.isError, 'resume 既有子会话不应报错');
            const resumedChild = sqliteGet<{ metadata_json: string }>(
              'SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1',
              [childSessionId],
            );
            assert(resumedChild !== undefined, 'resume 后子会话仍应存在');
            assert(
              !(
                'runCodeDisabled' in
                (JSON.parse(resumedChild.metadata_json) as Record<string, unknown>)
              ),
              'resume should drop the stale runCodeDisabled when the parent re-enabled PTC',
            );
            await waitFor(async () => {
              const graph = await taskManager.loadOrCreate(WORKSPACE_ROOT, parentSessionId);
              return Object.values(graph.tasks).some(
                (task) => task.sessionId === childSessionId && task.status === 'completed',
              );
            }, 'resumed child task should complete');

            console.log(
              ': ok  子代理选型契约（web-researcher 放行 / 错误选择被纠正 / 指引可见 / 边界不丢失）',
            );
            console.log('[verify-subagent-selection] all assertions passed');
          } finally {
            await closeDb();
          }
        },
      );
    },
  );
}

await main();
