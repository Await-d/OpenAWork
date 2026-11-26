/**
 * 派工真实上游链路端到端验收（失败 / 重试 / 部分完成）。
 *
 * 与 `verify-dispatch-upstream-e2e.ts` 同一套脚手架，同样**不 mock 派工代码**，
 * 只拦截最底层 `fetch`。这里验证的是成功路径之外的三条真实行为：
 *
 *   1. 上游 5xx → 该事项 `failed`，批次聚合为 `partial`（其余事项照常成功）
 *   2. 失败事项可重试 → 新 attempt 成功，旧失败记录保留（`attempts.length === 2`）
 *   3. 重试成功后批次聚合回到 `succeeded`
 *
 * 上游行为按阶段切换（`failUpstream` 开关）而不是按请求次数，避免传输层重试
 * 让「第几次请求」变得不确定。
 *
 * 用法：bun services/agent-gateway/src/verification/verify-dispatch-failure-retry-e2e.ts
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

/** 会失败的那个事项的 objective 片段，用来在执行请求里识别它。 */
const FAIL_OBJECTIVE = '这条必然失败';
const SUCCESS_ANSWER = '已完成：验收后 30 日内付款。';
const RETRY_ANSWER = '重试成功：违约金为总额 5%。';

const PLAN = {
  title: '三事项并行',
  items: [
    {
      title: '会失败的事项',
      objective: `${FAIL_OBJECTIVE}（上游返回 5xx）`,
      acceptance: '能观察到失败态',
      role: 'review',
    },
    {
      title: '正常事项一',
      objective: '概括付款条款',
      acceptance: '给出结论',
      role: 'summarize',
    },
    {
      title: '正常事项二',
      objective: '提取违约条款',
      acceptance: '给出结论',
      role: 'extract',
    },
  ],
};

async function main(): Promise<void> {
  // 上游是否对「会失败的事项」返回 5xx。重试前手动置为 false。
  let failUpstream = true;

  await withTempEnv(
    {
      DATABASE_URL: ':memory:',
      OPENAWORK_ENABLE_DISPATCH: '1',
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
          if (url.includes('models.dev')) return Response.json({});

          const body = await readFetchBody(input, init);
          if (isPlanningRequest(body)) {
            return createChatCompletionsStream(JSON.stringify(PLAN));
          }
          if (isExecutionRequest(body)) {
            if (body.includes(FAIL_OBJECTIVE) && failUpstream) {
              return Response.json(
                { error: { message: '模拟上游 500', type: 'server_error' } },
                { status: 500 },
              );
            }
            if (body.includes(FAIL_OBJECTIVE)) {
              return createChatCompletionsStream(RETRY_ANSWER);
            }
            return createChatCompletionsStream(SUCCESS_ANSWER);
          }
          return createChatCompletionsStream('ok');
        },
        async () => {
          const harness = await startDispatchHarness();
          try {
            await runScenario(harness, () => {
              failUpstream = false;
            });
          } finally {
            await stopDispatchHarness(harness);
          }
        },
      );
    },
  );
}

async function runScenario(harness: DispatchHarness, healUpstream: () => void): Promise<void> {
  const { send, getDetail } = harness;

  const created = await send('POST', '/dispatch-assistant/drafts', {
    request: '把合同拆成三件事',
    excerpt: '第三条 付款周期为验收后 30 日内。第四条 违约金按总额 5% 计。',
  });
  assert(created.statusCode === 200, `生成草稿失败：${created.statusCode} ${created.body}`);
  const draft = created.json<DispatchDetail>();
  assert(draft.draftItems.length === 3, `草稿应有 3 个事项，实际 ${draft.draftItems.length}`);

  const confirmed = await send('POST', `/dispatch-assistant/${draft.id}/confirm`, {
    revision: draft.revision,
  });
  assert(confirmed.statusCode === 200, `确认派工失败：${confirmed.statusCode} ${confirmed.body}`);

  // 1) 三项跑完，整体应为 partial（1 失败 + 2 成功）。
  await waitFor(
    async () => {
      const detail = await getDetail(draft.id);
      return detail.status === 'partial' || detail.status === 'failed';
    },
    '批次未在超时内进入终态',
    600,
    50,
  );
  const partial = await getDetail(draft.id);
  assert(partial.status === 'partial', `上游 5xx 后批次应为 partial，实际 ${partial.status}`);
  assert(partial.succeeded === 2, `应有 2 个事项成功，实际 ${partial.succeeded}`);
  assert(partial.total === 3, `事项总数应为 3，实际 ${partial.total}`);

  const failedItem = partial.items.find((item) => item.attempts[0]?.status === 'failed');
  assert(failedItem !== undefined, '缺少失败事项');
  assert(
    failedItem.attempts[0]?.error === 'generation-failed',
    `上游 5xx 应归类为 generation-failed，实际 ${JSON.stringify(failedItem.attempts[0]?.error)}`,
  );
  assert(failedItem.attempts[0]?.result === null, '失败事项不应有结果');

  // 其余两个事项确实成功，且没被失败项带崩。
  const succeededItems = partial.items.filter((item) => item.attempts[0]?.status === 'succeeded');
  assert(succeededItems.length === 2, `应有两个成功事项，实际 ${succeededItems.length}`);
  for (const item of succeededItems) {
    assert(
      item.attempts[0]?.result === SUCCESS_ANSWER,
      `成功事项结果应来自上游，实际 ${JSON.stringify(item.attempts[0]?.result)}`,
    );
  }

  // 2) 上游恢复后重试失败事项：新 attempt 成功，旧失败记录保留。
  healUpstream();
  const retried = await send(
    'POST',
    `/dispatch-assistant/${draft.id}/items/${failedItem.id}/retry`,
    { expectedAttemptId: failedItem.attempts[0]?.id },
  );
  assert(retried.statusCode === 200, `重试失败：${retried.statusCode} ${retried.body}`);

  await waitFor(
    async () => (await getDetail(draft.id)).status === 'succeeded',
    '重试后批次未在超时内变 succeeded',
    600,
    50,
  );
  const healed = await getDetail(draft.id);
  assert(healed.status === 'succeeded', `重试成功后批次应为 succeeded，实际 ${healed.status}`);
  assert(healed.succeeded === 3, `重试后应 3 项成功，实际 ${healed.succeeded}`);

  const retriedItem = healed.items.find((item) => item.id === failedItem.id);
  assert(retriedItem !== undefined, '缺少重试后的事项');
  assert(
    retriedItem.attempts.length === 2,
    `重试后应保留 2 次尝试记录，实际 ${retriedItem.attempts.length}`,
  );
  assert(
    retriedItem.attempts[0]?.number === 2 && retriedItem.attempts[0]?.status === 'succeeded',
    `最新一次尝试应为第 2 次且成功，实际 ${JSON.stringify(retriedItem.attempts[0])}`,
  );
  assert(
    retriedItem.attempts[0]?.result === RETRY_ANSWER,
    `重试结果应来自上游，实际 ${JSON.stringify(retriedItem.attempts[0]?.result)}`,
  );
  assert(
    retriedItem.attempts[1]?.status === 'failed',
    `旧失败记录应保留，实际 ${JSON.stringify(retriedItem.attempts[1])}`,
  );

  console.log('PASS 上游 5xx → 该事项 failed（generation-failed），其余事项照常成功');
  console.log('PASS 批次聚合为 partial（2/3）');
  console.log('PASS 重试后新 attempt 成功且旧失败记录保留（2 次尝试）');
  console.log('PASS 重试成功后批次回到 succeeded（3/3）');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
