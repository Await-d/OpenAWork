/**
 * 派工取消的真实链路验收。
 *
 * 要回答两个读代码回答不了的问题：
 *
 *   1. 用户点「取消」后，底层 `fetch` 是否**真的被 abort**？
 *      派工链路是 `AbortController → Effect.raceFirst(effect, abortEffect)`，
 *      Effect 中断语义与「关掉 TCP 连接」之间还隔着原生 provider 实现。
 *      如果只有 Effect 被中断而 socket 没关，上游会继续烧完 token，
 *      而界面已经显示「已取消」——这类缺陷单测发现不了。
 *   2. 取消后**并发槽位是否立刻释放**？若不释放，用户会遇到
 *      「取消后剩下的事项再也派不动」，直到上游自然结束（最长 90s）。
 *
 * 场景用**两个派工单**而不是三个事项原因：事项认领顺序不保证，
 * 单批里「正常项」可能先占槽，导致「两个挂起项占满槽位」的前提不成立。
 * 拆成两批后，批 2 的排队是确定的（每用户并发上限 2 已被批 1 占满）。
 *
 * 用法：bun services/agent-gateway/src/verification/verify-dispatch-cancel-e2e.ts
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

const HANG_A = '挂起事项甲';
const HANG_B = '挂起事项乙';
const BATCH_1 = '挂起批';
const BATCH_2 = '正常批';

const HANG_PLAN = {
  title: '挂起批',
  items: [
    { title: '挂起甲', objective: HANG_A, acceptance: '可被取消', role: 'review' },
    { title: '挂起乙', objective: HANG_B, acceptance: '可被取消', role: 'review' },
  ],
};
const NORMAL_PLAN = {
  title: '正常批',
  items: [
    { title: '正常丙', objective: '概括付款条款', acceptance: '给出结论', role: 'summarize' },
  ],
};
const DONE_ANSWER = '正常完成：验收后 30 日内付款。';

/** 记录每个挂起请求的 signal 是否被 abort 过。 */
const abortProbes = new Map<string, { aborted: boolean }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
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
            const plan = body.includes(BATCH_2) ? NORMAL_PLAN : HANG_PLAN;
            return createChatCompletionsStream(JSON.stringify(plan));
          }
          if (isExecutionRequest(body)) {
            if (body.includes(HANG_A) || body.includes(HANG_B)) {
              const key = body.includes(HANG_A) ? HANG_A : HANG_B;
              const probe = { aborted: false };
              abortProbes.set(key, probe);
              return hangUntilAborted(init, () => {
                probe.aborted = true;
              });
            }
            return createChatCompletionsStream(DONE_ANSWER);
          }
          return createChatCompletionsStream('ok');
        },
        async () => {
          const harness = await startDispatchHarness();
          try {
            await runScenario(harness);
          } finally {
            await stopDispatchHarness(harness);
          }
        },
      );
    },
  );
}

/** 永不 resolve 的响应；只在调用方 signal 被 abort 时 reject。 */
function hangUntilAborted(init: RequestInit | undefined, onAbort: () => void): Promise<Response> {
  const signal = init?.signal;
  return new Promise<Response>((_resolve, reject) => {
    const fail = (): void => {
      onAbort();
      reject(new Error('上游请求已被取消'));
    };
    if (signal?.aborted === true) {
      fail();
      return;
    }
    signal?.addEventListener('abort', fail, { once: true });
  });
}

async function createAndConfirm(
  harness: DispatchHarness,
  request: string,
): Promise<DispatchDetail> {
  const created = await harness.send('POST', '/dispatch-assistant/drafts', {
    request,
    excerpt: '第三条 付款周期为验收后 30 日内。',
  });
  assert(created.statusCode === 200, `生成草稿失败：${created.statusCode} ${created.body}`);
  const draft = created.json<DispatchDetail>();

  const confirmed = await harness.send('POST', `/dispatch-assistant/${draft.id}/confirm`, {
    revision: draft.revision,
  });
  assert(confirmed.statusCode === 200, `确认派工失败：${confirmed.statusCode} ${confirmed.body}`);
  return draft;
}

async function runScenario(harness: DispatchHarness): Promise<void> {
  const { send, getDetail } = harness;

  // 1) 批 1：两个挂起事项，占满每用户并发上限 2。
  const batch1 = await createAndConfirm(harness, `${BATCH_1}：两个会挂住的审阅`);
  await waitFor(
    async () =>
      (await getDetail(batch1.id)).items.every((item) => item.attempts[0]?.status === 'running'),
    '两个挂起事项未在超时内都进入运行中',
    600,
    50,
  );
  const running = await getDetail(batch1.id);
  const itemA = running.items.find((item) => item.objective.includes(HANG_A));
  const itemB = running.items.find((item) => item.objective.includes(HANG_B));
  assert(itemA !== undefined, '缺少挂起事项甲');
  assert(itemB !== undefined, '缺少挂起事项乙');

  // 2) 批 2：正常事项必须排队（槽位已被批 1 占满）。
  const batch2 = await createAndConfirm(harness, `${BATCH_2}：一个正常摘要`);
  // 调度器每 2s 唤醒一次，等它转够两轮再断言「确实没被认领」。
  await sleep(4_500);
  const queued = await getDetail(batch2.id);
  assert(
    queued.items[0]?.attempts[0]?.status === 'queued',
    `槽位已满时新事项应排队，实际 ${queued.items[0]?.attempts[0]?.status}`,
  );
  assert(queued.status === 'queued', `批 2 应为 queued，实际 ${queued.status}`);

  // 3) 取消甲：底层 fetch 必须真的收到 abort。
  const cancelled = await send(
    'POST',
    `/dispatch-assistant/${batch1.id}/items/${itemA.id}/cancel`,
    { expectedAttemptId: itemA.attempts[0]?.id },
  );
  assert(cancelled.statusCode === 200, `取消失败：${cancelled.statusCode} ${cancelled.body}`);

  await waitFor(
    async () =>
      (await getDetail(batch1.id)).items.find((i) => i.id === itemA.id)?.attempts[0]?.status ===
      'cancelled',
    '取消后事项未进入 cancelled',
    600,
    50,
  );

  // 关键断言：上游 socket 真的被 abort，而不是只把数据库状态改了。
  assert(
    abortProbes.get(HANG_A)?.aborted === true,
    '取消后底层上游请求未被 abort（只是改了数据库状态，上游仍在消耗）',
  );

  const afterCancel = await getDetail(batch1.id);
  const cancelledItem = afterCancel.items.find((item) => item.id === itemA.id);
  assert(cancelledItem !== undefined, '缺少已取消事项');
  assert(
    cancelledItem.attempts[0]?.error === null,
    `取消不应留下错误类别（会被误报为失败），实际 ${JSON.stringify(cancelledItem.attempts[0]?.error)}`,
  );
  assert(cancelledItem.attempts[0]?.result === null, '取消不应产生结果');

  // 4) 槽位必须立刻释放：批 2 的事项开始跑并成功。
  await waitFor(
    async () => (await getDetail(batch2.id)).status === 'succeeded',
    '取消后排队事项未在超时内跑起来（并发槽位未释放）',
    600,
    50,
  );
  const batch2Final = await getDetail(batch2.id);
  assert(
    batch2Final.items[0]?.attempts[0]?.result === DONE_ANSWER,
    `排队事项结果应来自上游，实际 ${JSON.stringify(batch2Final.items[0]?.attempts[0]?.result)}`,
  );

  // 5) 取消甲不影响乙：乙仍在跑，取消乙同样会 abort 上游。
  const batch1AfterSlot = await getDetail(batch1.id);
  const itemBFinal = batch1AfterSlot.items.find((item) => item.id === itemB.id);
  assert(
    itemBFinal?.attempts[0]?.status === 'running',
    `取消甲不应影响乙，实际 ${itemBFinal?.attempts[0]?.status}`,
  );

  const cancelledB = await send(
    'POST',
    `/dispatch-assistant/${batch1.id}/items/${itemB.id}/cancel`,
    { expectedAttemptId: itemB.attempts[0]?.id },
  );
  assert(cancelledB.statusCode === 200, `取消乙失败：${cancelledB.statusCode} ${cancelledB.body}`);
  await waitFor(
    async () =>
      (await getDetail(batch1.id)).items.find((i) => i.id === itemB.id)?.attempts[0]?.status ===
      'cancelled',
    '取消乙后未进入 cancelled',
    600,
    50,
  );
  assert(abortProbes.get(HANG_B)?.aborted === true, '取消乙后底层上游请求未被 abort');

  // 6) 批 1 两项全取消 → cancelled；批 2 成功 → succeeded。
  const batch1Final = await getDetail(batch1.id);
  assert(
    batch1Final.status === 'cancelled',
    `两项都取消时批次应为 cancelled，实际 ${batch1Final.status}`,
  );
  assert(batch2Final.status === 'succeeded', `批 2 应为 succeeded，实际 ${batch2Final.status}`);

  console.log('PASS 并发上限生效：槽位占满时新派工单排队');
  console.log('PASS 取消后底层上游 fetch 真的被 abort（不只是改数据库状态）');
  console.log('PASS 取消后并发槽位立即释放，排队派工单随即跑起来');
  console.log('PASS 取消不写错误类别与结果；取消甲不影响乙');
  console.log('PASS 全取消批次聚合为 cancelled，成功批次聚合为 succeeded');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
