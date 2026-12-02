import { afterEach, describe, expect, it } from 'vitest';
import {
  CODE_RUN_DELEGATION_TTL_MS,
  decideCodeRunDelegation,
  grantCodeRunDelegation,
  readCodeRunDelegation,
  resetCodeRunDelegations,
  revokeCodeRunDelegation,
} from '../../tools/sandbox/code-runtime/code-run-delegation.js';

/**
 * 授权的存储是模块级单例，跨用例泄漏会造出最难查的一类失败：单跑通过、整套失败。
 * 因此这里**无条件**清空，而不是只在需要的用例里清。
 */
afterEach(() => {
  resetCodeRunDelegations();
});

const T0 = 1_700_000_000_000;

const decide = (toolCallId: string | undefined, toolName: string, nowMs: number = T0) =>
  decideCodeRunDelegation({ toolCallId, toolName, nowMs });

describe('run_code 单次执行委派授权', () => {
  it('清单内的子工具被覆盖', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read', 'glob'], nowMs: T0 });

    expect(decide('call-1', 'read')).toEqual({ kind: 'granted' });
    expect(decide('call-1', 'glob')).toEqual({ kind: 'granted' });
  });

  /**
   * 这条是整个模块的核心：静态扫描的结果是**下界**，`tools[name](…)` 这类动态调用
   * 扫不到。若把「不在清单里」当成「默认允许」，动态拼出来的工具名就永远拿不到审批 ——
   * 而那正是最需要人工过目的一类调用。漏判只是多弹一次窗，误判就是静默提权。
   */
  it('清单外的子工具不被覆盖（fail-closed，保护动态拼名的调用）', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read'], nowMs: T0 });

    expect(decide('call-1', 'bash')).toEqual({
      kind: 'not-granted',
      reason: 'tool-not-in-grant',
    });
    // 相似前缀不能被误认成同一工具。
    expect(decide('call-1', 'read_file')).toEqual({
      kind: 'not-granted',
      reason: 'tool-not-in-grant',
    });
  });

  it('该 toolCallId 没有授权时返回 no-grant', () => {
    expect(decide('call-unknown', 'read')).toEqual({ kind: 'not-granted', reason: 'no-grant' });
    expect(readCodeRunDelegation('call-unknown', T0)).toBeUndefined();
  });

  it('toolCallId 缺失时返回 no-grant（不得借用别处的授权）', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read'], nowMs: T0 });

    expect(decide(undefined, 'read')).toEqual({ kind: 'not-granted', reason: 'no-grant' });
  });

  it('超过 TTL 后授权失效', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read'], nowMs: T0 });

    // 差 1ms 仍有效：上界是「未到 TTL」，不是「未超过」。
    expect(readCodeRunDelegation('call-1', T0 + CODE_RUN_DELEGATION_TTL_MS - 1)).toBeDefined();
    expect(decide('call-1', 'read', T0 + CODE_RUN_DELEGATION_TTL_MS - 1)).toEqual({
      kind: 'granted',
    });

    expect(readCodeRunDelegation('call-1', T0 + CODE_RUN_DELEGATION_TTL_MS)).toBeUndefined();
    expect(decide('call-1', 'read', T0 + CODE_RUN_DELEGATION_TTL_MS)).toEqual({
      kind: 'not-granted',
      reason: 'no-grant',
    });
  });

  it('过期条目只在访问时被淘汰，且不影响其他 toolCallId', () => {
    grantCodeRunDelegation({ toolCallId: 'call-old', tools: ['read'], nowMs: T0 });
    grantCodeRunDelegation({
      toolCallId: 'call-fresh',
      tools: ['read'],
      nowMs: T0 + CODE_RUN_DELEGATION_TTL_MS,
    });

    expect(decide('call-fresh', 'read', T0 + CODE_RUN_DELEGATION_TTL_MS)).toEqual({
      kind: 'granted',
    });
    expect(decide('call-old', 'read', T0 + CODE_RUN_DELEGATION_TTL_MS)).toEqual({
      kind: 'not-granted',
      reason: 'no-grant',
    });
  });

  it('授权按 toolCallId 隔离：授权 A 不等于授权 B', () => {
    grantCodeRunDelegation({ toolCallId: 'call-a', tools: ['read'], nowMs: T0 });

    expect(decide('call-a', 'read')).toEqual({ kind: 'granted' });
    expect(decide('call-b', 'read')).toEqual({ kind: 'not-granted', reason: 'no-grant' });
  });

  /**
   * 同一 id 再次授权必须**替换**而不是合并：重试会复用 id，但重试跑的是新的一段代码、
   * 新的一份清单。合并会让上一段脚本的工具残留成下一段脚本的权限。
   */
  it('同一 toolCallId 重新授权会替换工具集', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read', 'glob'], nowMs: T0 });
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['write'], nowMs: T0 + 1000 });

    expect(decide('call-1', 'write', T0 + 1000)).toEqual({ kind: 'granted' });
    expect(decide('call-1', 'read', T0 + 1000)).toEqual({
      kind: 'not-granted',
      reason: 'tool-not-in-grant',
    });
    expect(decide('call-1', 'glob', T0 + 1000)).toEqual({
      kind: 'not-granted',
      reason: 'tool-not-in-grant',
    });
  });

  it('revoke 之后判定回落到 no-grant，且不影响其他授权', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read'], nowMs: T0 });
    grantCodeRunDelegation({ toolCallId: 'call-2', tools: ['read'], nowMs: T0 });

    revokeCodeRunDelegation('call-1');

    expect(decide('call-1', 'read')).toEqual({ kind: 'not-granted', reason: 'no-grant' });
    expect(decide('call-2', 'read')).toEqual({ kind: 'granted' });
    // 重复回收是无害的空操作。
    expect(() => revokeCodeRunDelegation('call-1')).not.toThrow();
  });

  it('reset 清空全部授权', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read'], nowMs: T0 });
    grantCodeRunDelegation({ toolCallId: 'call-2', tools: ['write'], nowMs: T0 });

    resetCodeRunDelegations();

    expect(decide('call-1', 'read')).toEqual({ kind: 'not-granted', reason: 'no-grant' });
    expect(decide('call-2', 'write')).toEqual({ kind: 'not-granted', reason: 'no-grant' });
  });

  it('重复的工具名无害（Set 去重）', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read', 'read', 'glob'], nowMs: T0 });

    const grant = readCodeRunDelegation('call-1', T0);
    expect(grant?.grantedTools.size).toBe(2);
    expect([...(grant?.grantedTools ?? [])].sort()).toEqual(['glob', 'read']);
    expect(decide('call-1', 'read')).toEqual({ kind: 'granted' });
  });

  it('读取结果回带 toolCallId 与授权时刻', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: ['read'], nowMs: T0 });

    const grant = readCodeRunDelegation('call-1', T0 + 500);
    expect(grant?.toolCallId).toBe('call-1');
    // grantedAt 记的是授权时刻，不随读取时间漂移。
    expect(grant?.grantedAt).toBe(T0);
  });

  it('空清单不覆盖任何工具', () => {
    grantCodeRunDelegation({ toolCallId: 'call-1', tools: [], nowMs: T0 });

    expect(decide('call-1', 'read')).toEqual({
      kind: 'not-granted',
      reason: 'tool-not-in-grant',
    });
  });
});
