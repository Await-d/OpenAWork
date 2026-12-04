import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 源码扫描守卫：四个生命周期事件的接入位置。
 *
 * 与 `tool-hook-wiring.test.ts` 同一思路——这些位置的错法**在运行时测试里看不出来**：
 * hook 本身工作正常、既有用例全绿，只有「回合结束后队列不续跑」「唤醒被拖住」这类
 * 现场才会暴露，而那些场景没有现成的用例。
 *
 * 本文件失败 = 有人把某个接入点挪到了不该在的位置，或者把它删了。
 */
const STREAM_PATH = new URL('../../routes/stream.ts', import.meta.url);
const SESSIONS_PATH = new URL('../../routes/sessions.ts', import.meta.url);
const TASK_DELIVERY_PATH = new URL('../../task/task-job-delivery.ts', import.meta.url);

function readSource(url: URL): string {
  return readFileSync(url, 'utf8');
}

function indexOfOrFail(source: string, needle: string, label: string): number {
  const index = source.indexOf(needle);
  expect(index, `源码里找不到「${label}」，守卫无法判断，请同步更新本测试`).toBeGreaterThan(-1);
  return index;
}

describe('Stop 的接线位置', () => {
  it('必须在 clearReservation() 之后（同 drain 的理由）', () => {
    const source = readSource(STREAM_PATH);

    const clearReservation = indexOfOrFail(source, 'clearReservation();', 'clearReservation 调用');
    const stopHook = indexOfOrFail(source, 'dispatchStopHook({', 'dispatchStopHook 调用');

    // in-flight 注册表还在时派发，hooks 里的脚本会与待发队列的 drain 打架。
    expect(stopHook).toBeGreaterThan(clearReservation);
  });

  it('终态必须由 catch 记录，不能在 finally 里重新推断', () => {
    const source = readSource(STREAM_PATH);

    const outcomeDecl = indexOfOrFail(source, 'let turnOutcome:', 'turnOutcome 声明');
    const catchBlock = indexOfOrFail(source, 'turnOutcome =', 'turnOutcome 赋值');
    const finallyBlock = indexOfOrFail(source, 'dispatchStopHook({', 'Stop 派发');

    // 声明在 try 之外、赋值在 catch 里、使用在 finally 里——顺序即语义。
    expect(catchBlock).toBeGreaterThan(outcomeDecl);
    expect(finallyBlock).toBeGreaterThan(catchBlock);

    // `finally` 读不到 `catch` 的局部变量，因此必须是 try 之外的 `let`。
    const beforeTry = source.slice(
      0,
      indexOfOrFail(source, 'return await execution;', 'execution 等待'),
    );
    expect(beforeTry).toContain('let turnOutcome');
  });
});

describe('UserPromptSubmit 的接线位置', () => {
  it('必须与插件事件同一判据（唤醒不算用户提交）', () => {
    const source = readSource(STREAM_PATH);

    const promptHook = indexOfOrFail(
      source,
      'dispatchUserPromptSubmitHook({',
      'dispatchUserPromptSubmitHook 调用',
    );

    // `continueFromHistory` 在 stream.ts 里有 4 处判定，**不能取第一个**——那可能是
    // 「跳过标题生成」之类的另一个分支。正确判据是「派发点之前最近的那个守卫」。
    const guardNeedle = 'if (!input.continueFromHistory) {';
    const nearestGuard = source.lastIndexOf(guardNeedle, promptHook);
    expect(nearestGuard, '派发点之前找不到 continueFromHistory 守卫').toBeGreaterThan(-1);
    expect(promptHook).toBeGreaterThan(nearestGuard);

    // 且必须在这个守卫的块内：块结束位置（下一个同缩进的 `}`）要晚于派发点。
    const blockEnd = source.indexOf('\n  }\n', nearestGuard);
    expect(blockEnd, '找不到 continueFromHistory 块的结束位置').toBeGreaterThan(nearestGuard);
    expect(promptHook).toBeLessThan(blockEnd);
  });
});

describe('SessionStart 的接线位置', () => {
  it('必须在 INSERT 之后（派发出去的一定对应真实存在的会话）', () => {
    const source = readSource(SESSIONS_PATH);

    const insert = indexOfOrFail(
      source,
      "'INSERT INTO sessions (id, user_id, messages_json, state_status, metadata_json) VALUES (?, ?, ?, ?, ?)'",
      'sessions INSERT',
    );
    const startHook = indexOfOrFail(
      source,
      'dispatchSessionStartHook({',
      'dispatchSessionStartHook 调用',
    );

    expect(startHook).toBeGreaterThan(insert);
  });
});

describe('SubagentStop 的接线位置', () => {
  it('必须受 injected.created 保护（重复投递不是新的结算）', () => {
    const source = readSource(TASK_DELIVERY_PATH);

    const injected = indexOfOrFail(
      source,
      'const injected = injectSyntheticSessionMessage({',
      '通知注入',
    );
    const guard = indexOfOrFail(source, 'if (injected.created) {', 'created 守卫');
    const subagentHook = indexOfOrFail(
      source,
      'dispatchSubagentStopHook({',
      'dispatchSubagentStopHook 调用',
    );

    expect(guard).toBeGreaterThan(injected);
    expect(subagentHook).toBeGreaterThan(guard);

    // 守卫体内必须是派发（而不是被改成别的东西）。
    const guardBody = source.slice(guard, guard + 400);
    expect(guardBody).toContain('dispatchSubagentStopHook');
  });

  it('用 effectiveState（降级后的终态），不是原始 input.state', () => {
    const source = readSource(TASK_DELIVERY_PATH);

    const hookCall = indexOfOrFail(source, 'dispatchSubagentStopHook({', 'SubagentStop 派发');
    const callBody = source.slice(hookCall, hookCall + 400);

    // 父会话已停止期间跑完的子会话会被降级成 `cancelled`；用原始 state 会让
    // 用户的外部脚本收到「成功」，而模型拿到的是「已取消」。
    expect(callBody).toContain('state: effectiveState');
    expect(callBody).not.toContain('state: input.state');
  });
});

describe('生命周期 hooks 一律 fire-and-forget', () => {
  it('封装层必须走 void + catch，不得 await', () => {
    const source = readFileSync(new URL('../../hooks/lifecycle-hooks.ts', import.meta.url), 'utf8');

    expect(source).toContain('void dispatchHookEvent(input).catch(');
    // 四个事件都挂在用户请求的关键路径上，await 会把响应拖住。
    expect(source).not.toContain('await dispatchHookEvent(');
  });

  it('四个事件都有对应的封装函数', () => {
    const source = readFileSync(new URL('../../hooks/lifecycle-hooks.ts', import.meta.url), 'utf8');

    for (const fn of [
      'dispatchUserPromptSubmitHook',
      'dispatchSessionStartHook',
      'dispatchStopHook',
      'dispatchSubagentStopHook',
    ]) {
      expect(source, `缺少 ${fn}`).toContain(`export function ${fn}(`);
    }
  });
});
