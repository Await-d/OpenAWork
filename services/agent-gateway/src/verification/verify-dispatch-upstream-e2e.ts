/**
 * 派工真实上游链路端到端验收（成功路径）。
 *
 * 与 `__tests__/routes/dispatches.test.ts` 的区别：那里 mock 掉 `planDispatch` /
 * `generateDispatchResult`，只验证路由与队列；这里**不 mock 任何派工代码**，
 * 让请求真实穿过
 *
 *   getChatProvider → getProviderForSelection → resolveModelRouteFromProvider
 *     → runUpstreamGenerate → fetch（被本脚本拦截）→ 结算
 *
 * 只有最底层的 `fetch` 被替换成固定响应，因此可以验证派工真正发出的上游请求体：
 * 规划只带目标不带摘录、执行带摘录与历史、两阶段都不声明工具。
 *
 * 失败 / 重试 / 部分完成见 `verify-dispatch-failure-retry-e2e.ts`。
 *
 * 用法：bun services/agent-gateway/src/verification/verify-dispatch-upstream-e2e.ts
 */
import type { DispatchDetail } from '@openAwork/shared';
import {
  isExecutionRequest,
  isPlanningRequest,
  startDispatchHarness,
  stopDispatchHarness,
  type DispatchHarness,
} from './dispatch-e2e-support.js';
import {
  assert,
  createChatCompletionsStream,
  readFetchBody,
  waitFor,
  withMockFetch,
  withTempEnv,
} from './task-verification-helpers.js';

const PLAN = {
  title: '季度合同要点',
  items: [
    {
      title: '合同摘要',
      objective: '用三句话概括核心条款',
      acceptance: '覆盖付款与违约',
      role: 'summarize',
    },
  ],
};
const PLANNING_ANSWER = JSON.stringify(PLAN);
const EXECUTION_ANSWER = '上游模型返回：验收后 30 日内付款，违约金为总额 5%。';
const REQUEST = '把合同拆成摘要';
const EXCERPT = '第三条 付款周期为验收后 30 日内。';

interface CapturedRequest {
  url: string;
  body: string;
}

async function main(): Promise<void> {
  const captured: CapturedRequest[] = [];

  await withTempEnv(
    {
      DATABASE_URL: ':memory:',
      OPENAWORK_ENABLE_DISPATCH: '1',
      // 清掉默认 env provider，确保设置路由配的那个是唯一来源。
      AI_API_KEY: undefined,
      AI_API_BASE_URL: undefined,
      AI_DEFAULT_MODEL: undefined,
      ADMIN_EMAIL: undefined,
    },
    async () => {
      await withMockFetch(
        async (input, init) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const body = await readFetchBody(input, init);

          // models.dev 目录同步：返回空目录，避免真实外网请求。
          if (url.includes('models.dev')) return Response.json({});
          if (body.length > 0) captured.push({ url, body });

          if (isPlanningRequest(body)) return createChatCompletionsStream(PLANNING_ANSWER);
          if (isExecutionRequest(body)) return createChatCompletionsStream(EXECUTION_ANSWER);
          return createChatCompletionsStream('ok');
        },
        async () => {
          const harness: DispatchHarness = await startDispatchHarness();
          try {
            await runScenario(harness, captured);
          } finally {
            await stopDispatchHarness(harness);
          }
        },
      );
    },
  );
}

async function runScenario(harness: DispatchHarness, captured: CapturedRequest[]): Promise<void> {
  const { send, getDetail } = harness;

  // 1) 生成草稿（真实规划调用）。
  const created = await send('POST', '/dispatch-assistant/drafts', {
    request: REQUEST,
    excerpt: EXCERPT,
  });
  assert(created.statusCode === 200, `生成草稿失败：${created.statusCode} ${created.body}`);
  const draft = created.json<DispatchDetail>();
  assert(draft.status === 'draft', `草稿状态应为 draft，实际 ${draft.status}`);
  assert(draft.items.length === 0, '草稿阶段不应创建事项');

  // 2) 确认派工（真实入队 + 真实调度器 + 真实上游）。
  const confirmed = await send('POST', `/dispatch-assistant/${draft.id}/confirm`, {
    revision: draft.revision,
  });
  assert(confirmed.statusCode === 200, `确认派工失败：${confirmed.statusCode} ${confirmed.body}`);

  await waitFor(
    async () => (await getDetail(draft.id)).status === 'succeeded',
    '派工执行未在超时内完成',
    400,
    50,
  );
  const item = (await getDetail(draft.id)).items[0];
  assert(item !== undefined, '缺少事项');
  assert(
    item.attempts[0]?.result === EXECUTION_ANSWER,
    `结果应来自上游响应，实际 ${JSON.stringify(item.attempts[0]?.result)}`,
  );

  // 3) 追问：沿用同一线程并带上历史。
  const followUp = await send(
    'POST',
    `/dispatch-assistant/${draft.id}/items/${item.id}/follow-up`,
    { expectedAttemptId: item.attempts[0]?.id, question: '再补一句风险' },
  );
  assert(followUp.statusCode === 200, `追问失败：${followUp.statusCode} ${followUp.body}`);
  await waitFor(
    async () => {
      const attempts = (await getDetail(draft.id)).items[0]?.attempts ?? [];
      return attempts.length === 2 && attempts[0]?.status === 'succeeded';
    },
    '追问未在超时内完成',
    400,
    50,
  );

  // 4) 断言真实上游请求体。
  const planning = captured.filter((entry) => isPlanningRequest(entry.body));
  const execution = captured.filter((entry) => isExecutionRequest(entry.body));
  assert(planning.length === 1, `规划请求应只有 1 次，实际 ${planning.length}`);
  assert(execution.length === 2, `执行请求应有 2 次（首跑 + 追问），实际 ${execution.length}`);

  const planningBody = planning[0]?.body ?? '';
  assert(planningBody.includes(REQUEST), '规划请求应携带派工目标');
  assert(!planningBody.includes(EXCERPT), '规划请求不得携带粘贴的摘录');
  assert(
    planning[0]?.url.includes('dispatch-e2e.invalid'),
    `规划请求应打到配置的 provider，实际 ${planning[0]?.url}`,
  );

  const firstExecution = execution[0]?.body ?? '';
  assert(firstExecution.includes(EXCERPT), '执行请求应携带摘录');
  assert(firstExecution.includes('概括核心条款'), '执行请求应携带事项目标');

  const followUpBody = execution[1]?.body ?? '';
  assert(followUpBody.includes('再补一句风险'), '追问请求应携带追问内容');
  assert(followUpBody.includes(EXECUTION_ANSWER), '追问请求应携带同一线程的历史结果');

  // 无工具时上游请求**省略 tools 字段**（而非发空数组），两种形态都不算声明工具。
  for (const entry of [...planning, ...execution]) {
    const parsed: unknown = JSON.parse(entry.body);
    const tools =
      typeof parsed === 'object' && parsed !== null && 'tools' in parsed
        ? (parsed as { tools?: unknown[] }).tools
        : undefined;
    assert((tools ?? []).length === 0, `派工上游请求不得声明工具：${entry.body.slice(0, 120)}`);
  }

  console.log('PASS 真实 provider 配置 → 规划 → 排队 → 上游调用 → 结算');
  console.log('PASS 规划请求只带目标、不带摘录；执行请求带摘录与历史');
  console.log('PASS 两阶段上游请求均未声明工具');
  console.log('PASS 追问沿用同一线程并携带前次结果');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
