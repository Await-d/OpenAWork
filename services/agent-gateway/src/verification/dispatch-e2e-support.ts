/**
 * 派工「真实上游链路」验收的共享脚手架。
 *
 * 被 `verify-dispatch-upstream-e2e.ts`（成功路径）与
 * `verify-dispatch-failure-retry-e2e.ts`（失败 / 重试 / 部分完成）共用。
 *
 * 只负责「把真实网关跑起来 + 配好指向模拟上游的 provider」，
 * 不 mock 任何派工代码——只有最底层 `fetch` 由各脚本自己拦截。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import authPlugin from '../infra/auth.js';
import { connectDb, migrate, sqliteRun } from '../infra/db.js';
import { registerErrorHandler } from '../infra/error-handler.js';
import requestWorkflowPlugin from '../runtime/request-workflow.js';
import { registerDispatchRoutes } from '../routes/dispatches.js';
import { settingsRoutes } from '../routes/settings.js';
import { DispatchScheduler } from '../dispatch/dispatch-scheduler.js';
import type { DispatchDetail } from '@openAwork/shared';
import { assert } from './task-verification-helpers.js';

export const PROVIDER_ID = 'dispatch-e2e-provider';
export const MODEL_ID = 'dispatch-e2e-model';

/** 规划阶段 system 提示词的特征片段。 */
const PLANNING_MARKER = '拆分个人文档分析任务';
/** 执行阶段 system 提示词的特征片段。 */
const EXECUTION_MARKER = '摘要、信息提取或文本审阅';

export function isPlanningRequest(body: string): boolean {
  return body.includes(PLANNING_MARKER);
}

export function isExecutionRequest(body: string): boolean {
  return body.includes(EXECUTION_MARKER);
}

export interface DispatchHarness {
  app: FastifyInstance;
  scheduler: DispatchScheduler;
  send: (
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    url: string,
    payload?: object,
  ) => Promise<{ statusCode: number; body: string; json: <T>() => T }>;
  getDetail: (id: string) => Promise<DispatchDetail>;
}

/**
 * 建库 + 起真实网关（设置路由 + 派工路由 + 真实调度器），并配好模拟上游 provider。
 */
export async function startDispatchHarness(): Promise<DispatchHarness> {
  await connectDb();
  await migrate();

  const owner = `u-dispatch-e2e-${randomUUID()}`;
  sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    owner,
    `${owner}@example.test`,
  ]);

  const app = Fastify();
  registerErrorHandler(app).setSpaIndexHtml('<main>dispatches</main>');
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(settingsRoutes);
  const scheduler = new DispatchScheduler();
  await app.register(registerDispatchRoutes, { enabled: () => true, scheduler });
  await app.ready();
  scheduler.start();

  const headers = { authorization: `Bearer ${app.jwt.sign({ sub: owner })}` };
  const send: DispatchHarness['send'] = (method, url, payload) =>
    app.inject({ method, url, payload, headers });

  const getDetail: DispatchHarness['getDetail'] = async (id) => {
    const response = await send('GET', `/dispatch-assistant/${id}`);
    assert(response.statusCode === 200, `读取详情失败：${response.statusCode} ${response.body}`);
    return response.json<DispatchDetail>();
  };

  const saved = await send('PUT', '/settings/providers', {
    providers: [
      {
        id: PROVIDER_ID,
        type: 'openai',
        name: 'Dispatch E2E Upstream',
        enabled: true,
        baseUrl: 'https://dispatch-e2e.invalid/v1',
        apiKey: 'e2e-key',
        upstreamProtocol: 'chat_completions',
        defaultModels: [{ id: MODEL_ID, label: MODEL_ID, enabled: true }],
      },
    ],
    activeSelection: {
      chat: { providerId: PROVIDER_ID, modelId: MODEL_ID },
      fast: { providerId: PROVIDER_ID, modelId: MODEL_ID },
    },
  });
  assert(saved.statusCode === 200, `保存 provider 失败：${saved.statusCode} ${saved.body}`);

  return { app, scheduler, send, getDetail };
}

/** 排空真实调度器与网关，供 finally 调用。 */
export async function stopDispatchHarness(harness: DispatchHarness): Promise<void> {
  await harness.scheduler.stop();
  await harness.app.close();
}
