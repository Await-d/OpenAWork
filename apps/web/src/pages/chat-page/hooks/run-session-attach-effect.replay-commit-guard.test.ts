import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 「纯重放不提交」守卫的**接线回归**。
 *
 * ## 为什么用源码扫描而不是行为测试
 *
 * 这两条守卫的作用都是「**什么都不做**」——不落消息。要行为化验证，得把整个
 * attach effect 连 SSE 传输、recovery 快照、轮次推导一起 mock 起来，构造出
 * 「重放了已落库内容且历史里已有逐字相同的一段」这个精确现场；那种测试一旦
 * 上游重构就会大面积失效，而它保护的其实只是一件事：**两个收尾出口都调用了
 * 同一个判据**。
 *
 * 判据本身（`canAdoptSnapshotRound` 的方向性、`resolveAttachCommitRoundIndex`
 * 的四条件）已有纯函数单测覆盖（`request-id.test.ts` / `round-request-id.test.ts`），
 * 这里只钉住「谁在什么位置调用它」。
 *
 * ## 这条守卫防的是什么
 *
 * 历史缺陷：`closeCurrentAttachRoundIntoMessage` 有守卫，但 `onDone` 走的是
 * `finalizeStreamMessage`，**完全绕开**了它。于是「本次 attach 只是重放了网关
 * 早已落库的内容」这个事实在收尾出口没被利用 —— `accumulated` 的初值是 recovery
 * 快照正文，收尾时它仍然非空，`finalizeStreamMessage` 就再落一条副本。多次 attach
 * （切会话回来 / 断线重连 / 审批续跑）会逐次累积，现场就是「一次交互后整段历史
 * 重复，刷新才恢复」。
 *
 * 所以本文件锁三件事：
 *  1. 两个出口都调用了 `isReplayedOnlyAttachContent()`；
 *  2. 该判据同时要求「过程级证据」（看到了重放、没有新内容、无待处理交互）与
 *     「内容级证据」（历史里已有逐字相同的这一段）—— 只有前者会在抑制启发式
 *     误伤时**静默丢内容**，只有后者会在正文恰好重复时误判；
 *  3. 内容级判据的三条收窄（同一 base / 正文 trim 后相等 / base 缺失保守返回
 *     false）都在。
 */
const SOURCE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'run-session-attach-effect.ts'),
  'utf8',
);

/** 取出一个函数/常量的声明体（从 `needle` 起，按大括号配平截取）。 */
function readDeclaration(needle: string): string {
  const at = SOURCE.indexOf(needle);
  expect(at, `找不到声明：${needle}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  let started = false;
  for (let cursor = at; cursor < SOURCE.length; cursor += 1) {
    const char = SOURCE[cursor];
    if (char === '{') {
      depth += 1;
      started = true;
      continue;
    }
    if (char === '}') {
      depth -= 1;
      if (started && depth === 0) {
        return SOURCE.slice(at, cursor + 1);
      }
    }
  }
  throw new Error(`声明未闭合：${needle}`);
}

describe('纯重放不提交 · 两个收尾出口都接线', () => {
  it('轮边界出口（closeCurrentAttachRoundIntoMessage）在提交前调用判据', () => {
    const body = readDeclaration('const closeCurrentAttachRoundIntoMessage = (timestamp: number)');

    // 必须在 `commitStreamingRound` 之前就 return，否则副本已经落进 messages。
    const guardAt = body.indexOf('isReplayedOnlyAttachContent()');
    const commitAt = body.indexOf('commitStreamingRound(');
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(commitAt).toBeGreaterThanOrEqual(0);
    expect(guardAt).toBeLessThan(commitAt);
    // 命中即 `return null`（不提交，但仍让调用方知道「本轮没有可提交内容」）。
    expect(body.slice(guardAt, guardAt + 120)).toMatch(/return null;/);
  });

  it('onDone 出口在 finalizeStreamMessage 之前也调用判据', () => {
    // `onDone` 是内联箭头函数，取它到下一个顶层回调之间的一段。
    const onDoneAt = SOURCE.indexOf('onDone: (stopReason, streamAgentId');
    expect(onDoneAt).toBeGreaterThanOrEqual(0);
    const onErrorAt = SOURCE.indexOf('onError: (code, message, technicalDetail)', onDoneAt);
    expect(onErrorAt).toBeGreaterThan(onDoneAt);
    const body = SOURCE.slice(onDoneAt, onErrorAt);

    expect(body).toContain('isReplayedOnlyAttachContent()');
    // 守卫必须参与 `if` 条件：写成 `if (skip) {} else if (...)` 之外的形态时，
    // 空块会被 `no-empty` 拦下，实际实现只能是「并入条件」。
    //
    // **必须带词边界**：`/&&\s*!skipFinalizeForReplayedOnly/` 会命中
    // `!skipFinalizeForReplayedOnlyMutationProbe`（子串），于是「把守卫改名成
    // 另一个变量、条件里引用错的变量」这类改坏方式检测不出来 —— 实测过，
    // 变异后 5 条用例全过。`\b` 让 `…Only` 后面必须是非词字符，改坏即失败。
    expect(body).toMatch(/&&\s*!skipFinalizeForReplayedOnly\b/);
    // 且必须在 finalize 之前求值。
    const guardAt = body.search(/const\s+skipFinalizeForReplayedOnly\b/);
    const finalizeAt = body.indexOf('finalizeStreamMessage({');
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(finalizeAt).toBeGreaterThan(guardAt);
  });

  it('onDone 出口额外排除「已取消」与「审批暂停」两种必须留痕的终态', () => {
    const onDoneAt = SOURCE.indexOf('onDone: (stopReason, streamAgentId');
    const onErrorAt = SOURCE.indexOf('onError: (code, message, technicalDetail)', onDoneAt);
    const body = SOURCE.slice(onDoneAt, onErrorAt);
    const guardAt = body.search(/const\s+skipFinalizeForReplayedOnly\b/);
    expect(guardAt).toBeGreaterThanOrEqual(0);
    const guardBody = body.slice(
      guardAt,
      body.indexOf(';', body.indexOf('isReplayedOnlyAttachContent()', guardAt)),
    );

    // 取消是必须留痕的终态（用户要看到「已停止」）。
    expect(guardBody).toContain('!wasCancelled');
    // 审批暂停那一轮必须落成消息，否则气泡一消失、正文与工具卡整段丢失。
    // 注意不能只依赖闭包变量 `pausedForPermission`：attach 接上时流可能已经
    // 处于暂停，`onDone` 直接带 `tool_permission` 而没先发过 permission 事件。
    expect(guardBody).toContain('!isPausedForPermission');
  });
});

describe('纯重放不提交 · 判据的四条条件', () => {
  it('判据同时要求过程级证据与内容级证据', () => {
    const body = readDeclaration('const isReplayedOnlyAttachContent = ()');

    // 过程级：确实看到过重放，且本次没有未被抑制的新内容。
    expect(body).toContain('sawReplayedAttachContent');
    expect(body).toContain('!sawFreshAttachContent');
    // 无待处理交互（等审批 / 等回答时那一轮必须落成消息）。
    expect(body).toContain('!pausedForPermission');
    expect(body).toContain('!pausedForQuestion');
    // 内容级：库里确实已有逐字相同的这一段。**缺这一条就会在抑制启发式
    // 误伤时静默丢内容**（`suppressReplayedRoundContent` 把真正的新输出全丢掉，
    // 过程级判据于是得出「本次没有新内容」）。
    expect(body).toContain('isAccumulatedAlreadyPersisted()');
  });

  it('纯工具轮的已提交 toolCallId 重放会被标记并在重建流式卡前跳过', () => {
    const eventAt = SOURCE.indexOf("if (event.type === 'tool_call_delta')");
    const progressAt = SOURCE.indexOf("if (event.type === 'tool_progress')", eventAt);
    expect(eventAt).toBeGreaterThanOrEqual(0);
    expect(progressAt).toBeGreaterThan(eventAt);
    const body = SOURCE.slice(eventAt, progressAt);
    const replayGuardAt = body.indexOf('committedToolCallIds.has(event.toolCallId)');
    expect(replayGuardAt).toBeGreaterThanOrEqual(0);
    expect(body.indexOf('sawReplayedAttachContent = true;', replayGuardAt)).toBeGreaterThan(
      replayGuardAt,
    );
    expect(
      body.indexOf('replayedToolCallIds.add(event.toolCallId);', replayGuardAt),
    ).toBeGreaterThan(replayGuardAt);
    expect(body.indexOf('return;', replayGuardAt)).toBeGreaterThan(replayGuardAt);
    expect(body.indexOf('liveToolCalls.set(', replayGuardAt)).toBeGreaterThan(
      body.indexOf('return;', replayGuardAt),
    );
  });

  it('纯工具轮用已落库的 toolCallId 识别重放，新工具调用仍需提交', () => {
    const body = readDeclaration('const isAccumulatedAlreadyPersisted = ()');

    expect(body).toContain('text.length === 0');
    expect(body).toContain('collectCommittedToolCallIds(history)');
    expect(body).toContain('...liveToolCalls.keys()');
    expect(body).toContain('...replayedToolCallIds');
    expect(body).toContain('hasMatchingPersistedToolCallIds');
    expect(body).toContain('if (!base) return false;');
    expect(body).toContain('resolveBaseRequestId(message.clientRequestId) !== base');
    expect(body).toMatch(/\.text \?\? ''\)\.trim\(\) === text/);
  });
});
