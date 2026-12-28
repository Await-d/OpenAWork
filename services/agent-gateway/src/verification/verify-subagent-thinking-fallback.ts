/**
 * 子代理首条消息思考等级回退验收（真实 stream 链路 + mock 上游）。
 *
 * 上游对子代理首条请求返回 400「reasoning_effort 不支持」，网关应识别为
 * 「新建子代理首条消息错误」，把 category 自动定档的 xhigh 降为 high 并重试；
 * 第二次请求成功时任务应正常完成。
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import { closeDb, connectDb, migrate, sqliteRun } from '../infra/db.js';
import { createDefaultSandbox } from '../tools/tool-sandbox.js';
import {
  assert,
  createProtocolAwareStream,
  isSessionTitleGenerationRequest,
  isTaskToolOutput,
  readFetchBody,
  waitFor,
  withMockFetch,
  withTempEnv,
} from './task-verification-helpers.js';

function readThinkingEffort(body: string): string | undefined {
  const parsed = JSON.parse(body) as {
    output_config?: { effort?: string };
    reasoning_effort?: string;
  };
  return parsed.output_config?.effort ?? parsed.reasoning_effort;
}

async function main(): Promise<void> {
  const tempDir = await mkdtemp(join(tmpdir(), 'openawork-verify-subagent-thinking-'));
  const childEfforts: Array<string | undefined> = [];

  try {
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
            if (isSessionTitleGenerationRequest(body)) {
              return createProtocolAwareStream(url, 'title');
            }
            childEfforts.push(readThinkingEffort(body));
            if (childEfforts.length === 1) {
              return new Response(
                JSON.stringify({
                  type: 'error',
                  error: {
                    type: 'invalid_request_error',
                    message:
                      "Unsupported parameter: 'reasoning_effort' is not supported with this model.",
                  },
                }),
                { status: 400, headers: { 'Content-Type': 'application/json' } },
              );
            }
            return createProtocolAwareStream(url, '思考等级回退后完成。');
          },
          async () => {
            await connectDb();
            await migrate();
            try {
              const userId = randomUUID();
              const parentSessionId = randomUUID();
              sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
                userId,
                `thinking-fallback-${userId}@openawork.local`,
                'hash',
              ]);
              sqliteRun(
                `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status)
                 VALUES (?, ?, '[]', ?, 'paused')`,
                [
                  parentSessionId,
                  userId,
                  JSON.stringify({ permissionMode: 'yolo', workingDirectory: tempDir }),
                ],
              );

              const sandbox = createDefaultSandbox();
              const result = await sandbox.execute(
                {
                  toolCallId: 'subagent-thinking-fallback-call',
                  toolName: 'task',
                  rawInput: {
                    description: '验证子代理首条消息思考等级回退',
                    prompt: '请给出最终结论',
                    category: 'ultrabrain',
                    load_skills: [],
                    run_in_background: true,
                  },
                },
                new AbortController().signal,
                parentSessionId,
                {
                  clientRequestId: 'parent-thinking-fallback-req',
                  nextRound: 2,
                  requestData: {
                    clientRequestId: 'parent-thinking-fallback-req',
                    message: '请委派一个高强度子代理',
                    model: 'claude-opus-4-0',
                    maxTokens: 512,
                    temperature: 1,
                    upstreamRetryMaxRetries: 1,
                    webSearchEnabled: false,
                  },
                },
              );
              assert(result.isError === false, 'task tool 应成功派发');
              assert(isTaskToolOutput(result.output), 'task tool 应返回结构化结果');
              const taskOutput = result.output;

              const taskManager = new AgentTaskManagerImpl();
              await waitFor(async () => {
                const graph = await taskManager.loadOrCreate(tempDir, parentSessionId);
                return graph.tasks[taskOutput.taskId]?.status === 'completed';
              }, '思考等级回退后子代理任务应完成');

              assert(
                JSON.stringify(childEfforts) === JSON.stringify(['xhigh', 'high']),
                `子代理应先以 xhigh 请求，被拒后回退 high 重试，实际为 ${JSON.stringify(childEfforts)}`,
              );
              console.log('verify-subagent-thinking-fallback: ok');
            } finally {
              await closeDb();
            }
          },
        );
      },
    );
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
}

void main().catch((error) => {
  console.error('verify-subagent-thinking-fallback: failed');
  console.error(error);
  process.exitCode = 1;
});
