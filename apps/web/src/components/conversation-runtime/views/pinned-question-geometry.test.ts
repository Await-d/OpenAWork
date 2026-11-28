import { describe, expect, it } from 'vitest';

import {
  computeQuestionMetrics,
  resolvePinnedQuestionIndex,
  resolvePinnedQuestionIndexByDocumentOrder,
  resolvePinnedQuestionIndexWithMountedBoundary,
  resolveQuestionJumpScrollTop,
  shiftPinnedQuestionMetrics,
  type PinnedQuestionMetrics,
  type PinnedQuestionTurnRef,
} from './pinned-question-geometry.js';

const turns: PinnedQuestionTurnRef[] = [{ id: 'q1' }, { id: 'q2' }, { id: 'q3' }];

/** 构造锚点缓存；未列出的 id 视为未测量。只关心 bottom 时 top 给同值即可。 */
function metricsOf(entries: Record<string, number>): Map<string, PinnedQuestionMetrics> {
  return new Map(Object.entries(entries).map(([id, bottom]) => [id, { top: bottom, bottom }]));
}

describe('computeQuestionMetrics', () => {
  it('把视口坐标换算成内容坐标', () => {
    // 滚到 200，容器顶边在视口 y=100，锚点占视口 y=300..340
    // ⇒ 内容坐标 400..440
    expect(
      computeQuestionMetrics({
        scrollTop: 200,
        regionTop: 100,
        elementTop: 300,
        elementBottom: 340,
      }),
    ).toEqual({ top: 400, bottom: 440 });
  });

  it('锚点顶部贴住容器顶部时 top 等于 scrollTop', () => {
    expect(
      computeQuestionMetrics({
        scrollTop: 500,
        regionTop: 80,
        elementTop: 80,
        elementBottom: 120,
      }),
    ).toEqual({ top: 500, bottom: 540 });
  });

  it('锚点已在容器顶部之上时 top 小于 scrollTop', () => {
    expect(
      computeQuestionMetrics({
        scrollTop: 500,
        regionTop: 80,
        elementTop: 20,
        elementBottom: 60,
      }),
    ).toEqual({ top: 440, bottom: 480 });
  });
});

describe('resolvePinnedQuestionIndex', () => {
  it('没有轮次时返回 -1', () => {
    expect(resolvePinnedQuestionIndex({ turns: [], metrics: metricsOf({}), scrollTop: 500 })).toBe(
      -1,
    );
  });

  it('全部未测量时返回 -1（不能把「没测到」当成「已越过」）', () => {
    expect(resolvePinnedQuestionIndex({ turns, metrics: metricsOf({}), scrollTop: 500 })).toBe(-1);
  });

  it('停在会话最顶部时返回 -1', () => {
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 100, q2: 400, q3: 700 }),
        scrollTop: 0,
      }),
    ).toBe(-1);
  });

  it('只有第一条越过时返回 0', () => {
    // scrollTop=200，阈值 = 196；只有 q1(100) 满足
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 100, q2: 400, q3: 700 }),
        scrollTop: 200,
      }),
    ).toBe(0);
  });

  it('前两条越过时返回 1（取最后一条越过的）', () => {
    // scrollTop=500，阈值 = 496；q1(100)、q2(400) 满足，q3(700) 不满足
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 100, q2: 400, q3: 700 }),
        scrollTop: 500,
      }),
    ).toBe(1);
  });

  it('三条全部越过时返回 2（读最新回复到底部）', () => {
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 100, q2: 400, q3: 700 }),
        scrollTop: 800,
      }),
    ).toBe(2);
  });

  it('阈值内不算越过（防边界抖动）', () => {
    // scrollTop=402，阈值 = 398；q2(400) 不满足，只有 q1(100) 满足
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 100, q2: 400, q3: 700 }),
        scrollTop: 402,
      }),
    ).toBe(0);
    // scrollTop=405，阈值 = 401；q2(400) 满足
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 100, q2: 400, q3: 700 }),
        scrollTop: 405,
      }),
    ).toBe(1);
  });

  it('拿 bottom 而不是 top 判定（只露半截的提问不算遮住）', () => {
    // q1 横跨 100..300：顶部已越过 scrollTop=200，但底部还在下方 ⇒ 不算遮住
    const metrics = new Map<string, PinnedQuestionMetrics>([['q1', { top: 100, bottom: 300 }]]);
    expect(resolvePinnedQuestionIndex({ turns: [turns[0]!], metrics, scrollTop: 200 })).toBe(-1);
    // 滚到 320 之后整条都在上方 ⇒ 算遮住
    expect(resolvePinnedQuestionIndex({ turns: [turns[0]!], metrics, scrollTop: 320 })).toBe(0);
  });

  it('中间一条未测量时仍能命中已测量的轮次', () => {
    // q2 缺失；scrollTop=500 时 q1(100) 满足、q3(700) 不满足
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 100, q3: 700 }),
        scrollTop: 500,
      }),
    ).toBe(0);
  });

  it('后续内容增高不影响判定（内容坐标与视口无关）', () => {
    const metrics = metricsOf({ q1: 100, q2: 400, q3: 700 });
    const before = resolvePinnedQuestionIndex({ turns, metrics, scrollTop: 500 });
    const after = resolvePinnedQuestionIndex({ turns, metrics, scrollTop: 500 });
    expect(before).toBe(1);
    expect(after).toBe(1);
  });

  it('自定义阈值会收紧判定', () => {
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 100 }),
        scrollTop: 100,
        thresholdPx: 0,
      }),
    ).toBe(-1);
    expect(
      resolvePinnedQuestionIndex({
        turns,
        metrics: metricsOf({ q1: 99 }),
        scrollTop: 100,
        thresholdPx: 0,
      }),
    ).toBe(0);
  });
});

describe('resolveQuestionJumpScrollTop', () => {
  it('未测量时不给出滚动目标（不能瞎滚）', () => {
    expect(resolveQuestionJumpScrollTop({ metrics: undefined })).toBeNull();
  });

  it('按 top 减默认留白计算目标位置', () => {
    expect(resolveQuestionJumpScrollTop({ metrics: { top: 800, bottom: 860 } })).toBe(756);
  });

  it('靠近顶部时钳到 0', () => {
    expect(resolveQuestionJumpScrollTop({ metrics: { top: 10, bottom: 70 } })).toBe(0);
  });

  it('支持自定义留白', () => {
    expect(resolveQuestionJumpScrollTop({ metrics: { top: 800, bottom: 860 }, marginPx: 0 })).toBe(
      800,
    );
  });
});

describe('resolvePinnedQuestionIndexWithMountedBoundary', () => {
  it('没有任何锚点挂载时不给结果（与纯坐标判据一致）', () => {
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({}),
        scrollTop: 500,
        firstMountedIndex: -1,
      }),
    ).toBe(-1);
  });

  it('首个已挂载锚点之前的那一轮就是固定轮次（长回复把提问挤出渲染窗口）', () => {
    // 真实场景：打开长会话停在底部，只挂载了 q3，q1 / q2 没有任何坐标。
    // 此时 q2 必然在视口上方 ⇒ 固定条应显示它，而不是收起。
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({}),
        scrollTop: 5000,
        firstMountedIndex: 2,
      }),
    ).toBe(1);
  });

  it('停在会话最顶部时首个挂载锚点就是第一轮，不给结果', () => {
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({}),
        scrollTop: 0,
        firstMountedIndex: 0,
      }),
    ).toBe(-1);
  });

  it('坐标判据更精确时取坐标结果（不被挂载边界往回拉）', () => {
    // q1(100) 已越过、q2(400) 未越过；首个已挂载是 q2 ⇒ 边界下界是 0，坐标结果是 0
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({ q1: 100, q2: 400, q3: 700 }),
        scrollTop: 200,
        firstMountedIndex: 1,
      }),
    ).toBe(0);
  });

  it('坐标判定与挂载边界同时给出时取更大值', () => {
    // q1 已越过，但首个已挂载是 q3（q2 被虚拟化卸载且无坐标）：
    // q2 必然在视口上方 ⇒ 应显示 1，而不是停在 q1。
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({ q1: 100, q3: 900 }),
        scrollTop: 500,
        firstMountedIndex: 2,
      }),
    ).toBe(1);
  });

  it('一条提问锚点都没挂载时，用「已越过顶边的已挂载行」反查它之前最近一轮', () => {
    // 会话有 3 轮，视口停在 q2 与 q3 之间的超长回复里：q1/q2/q3 全都没挂载，
    // 但那条回复（文档顺序 5）已越过顶边 ⇒ 之前的最后一轮是 q2（顺序 3）。
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({}),
        scrollTop: 4000,
        firstMountedIndex: -1,
        documentOrders: [1, 3, 7],
        coveredDocumentOrder: 5,
      }),
    ).toBe(1);
  });

  it('已遮住行的文档顺序在第一条提问之前时不给结果', () => {
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({}),
        scrollTop: 40,
        firstMountedIndex: -1,
        documentOrders: [1, 3, 7],
        coveredDocumentOrder: 1,
      }),
    ).toBe(-1);
  });

  it('文档顺序缺项时跳过该轮，不把缺项当成「在第一轮之前」', () => {
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({}),
        scrollTop: 4000,
        firstMountedIndex: -1,
        documentOrders: [1, undefined, 7],
        coveredDocumentOrder: 6,
      }),
    ).toBe(0);
  });

  it('文档顺序兜底不能把精确的坐标结果往回拉', () => {
    // 坐标判据已给出 q3（2）；已遮住行的顺序只到 5 ⇒ 兜底只能给 1
    expect(
      resolvePinnedQuestionIndexWithMountedBoundary({
        turns,
        metrics: metricsOf({ q1: 100, q2: 400, q3: 700 }),
        scrollTop: 800,
        firstMountedIndex: -1,
        documentOrders: [1, 3, 7],
        coveredDocumentOrder: 5,
      }),
    ).toBe(2);
  });
});

describe('resolvePinnedQuestionIndexByDocumentOrder', () => {
  it('没有已越过顶边的行时不给结果', () => {
    expect(
      resolvePinnedQuestionIndexByDocumentOrder({
        documentOrders: [1, 3],
        coveredDocumentOrder: null,
      }),
    ).toBe(-1);
  });

  it('取「顺序在已遮住行之前」的最后一轮', () => {
    expect(
      resolvePinnedQuestionIndexByDocumentOrder({
        documentOrders: [1, 3, 7],
        coveredDocumentOrder: 7,
      }),
    ).toBe(1);
  });

  it('顺序不单调时也不提前 break（宿主映射带缺项时不能漏掉后面的轮次）', () => {
    expect(
      resolvePinnedQuestionIndexByDocumentOrder({
        documentOrders: [5, 1, 9],
        coveredDocumentOrder: 6,
      }),
    ).toBe(1);
  });
});

describe('shiftPinnedQuestionMetrics', () => {
  it('整体平移未挂载条目的坐标（加载更早消息后所有锚点下移）', () => {
    const metrics = metricsOf({ q1: 100, q2: 400 });

    shiftPinnedQuestionMetrics(metrics, 320);

    expect(metrics.get('q1')).toEqual({ top: 420, bottom: 420 });
    expect(metrics.get('q2')).toEqual({ top: 720, bottom: 720 });
  });

  it('位移为 0 时不重建对象（避免每帧无意义分配）', () => {
    const metrics = metricsOf({ q1: 100 });
    const before = metrics.get('q1');

    shiftPinnedQuestionMetrics(metrics, 0);

    expect(metrics.get('q1')).toBe(before);
  });

  it('空表不抛错', () => {
    const metrics = new Map<string, PinnedQuestionMetrics>();
    expect(() => shiftPinnedQuestionMetrics(metrics, 12)).not.toThrow();
  });
});
