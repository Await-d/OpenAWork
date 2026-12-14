import { describe, expect, it } from 'vitest';

import {
  DISCARD_UNDO_MAX_ENTRIES,
  DISCARD_UNDO_TTL_MS,
  createDiscardUndoRegistry,
} from '../../workspace/git/undo.js';

/**
 * 撤销登记表的纯逻辑回归。
 *
 * 这里断言的都是「错了也不会报错，只会让用户白丢一次撤销机会」的语义：
 * 一次性消费、过期、越权不消耗、超限淘汰最旧。路由层的接线由
 * `git-discard-undo.test.ts` 覆盖。
 */

const baseInput = {
  workspaceRoot: '/repo',
  treeHash: 'tree-1',
  filePaths: ['a.txt'],
  userId: 'u-1',
};

describe('createDiscardUndoRegistry', () => {
  it('register 返回带过期时间的凭据，默认 TTL 是 60s', () => {
    const registry = createDiscardUndoRegistry({ createToken: () => 'tok-1' });
    const snapshot = registry.register(baseInput);

    expect(snapshot.undoToken).toBe('tok-1');
    expect(snapshot.treeHash).toBe('tree-1');
    expect(snapshot.filePaths).toEqual(['a.txt']);
    expect(snapshot.expiresAtMs).toBeGreaterThan(Date.now());
    expect(snapshot.expiresAtMs).toBeLessThanOrEqual(Date.now() + DISCARD_UNDO_TTL_MS);
    expect(registry.size()).toBe(1);
  });

  it('take 命中后即删除：同一凭据不能用第二次', () => {
    const registry = createDiscardUndoRegistry({ createToken: () => 'tok-1' });
    registry.register(baseInput);

    const first = registry.take({ undoToken: 'tok-1', userId: 'u-1', workspaceRoot: '/repo' });
    expect(first.kind).toBe('ok');

    const second = registry.take({ undoToken: 'tok-1', userId: 'u-1', workspaceRoot: '/repo' });
    expect(second.kind).toBe('missing');
    expect(registry.size()).toBe(0);
  });

  it('过期条目落成 expired 并被清理', () => {
    let now = 1_000;
    const registry = createDiscardUndoRegistry({
      createToken: () => 'tok-1',
      now: () => now,
      ttlMs: 100,
    });
    registry.register(baseInput);

    now += 101;
    expect(registry.take({ undoToken: 'tok-1', userId: 'u-1', workspaceRoot: '/repo' }).kind).toBe(
      'expired',
    );
    expect(registry.size()).toBe(0);
  });

  it('别人的凭据：拒绝且不消耗', () => {
    const registry = createDiscardUndoRegistry({ createToken: () => 'tok-1' });
    registry.register(baseInput);

    expect(registry.take({ undoToken: 'tok-1', userId: 'u-2', workspaceRoot: '/repo' }).kind).toBe(
      'forbidden',
    );
    // 关键：越权请求不得把本人的撤销机会清掉。
    expect(registry.size()).toBe(1);
    expect(registry.take({ undoToken: 'tok-1', userId: 'u-1', workspaceRoot: '/repo' }).kind).toBe(
      'ok',
    );
  });

  it('另一个工作区：拒绝且不消耗', () => {
    const registry = createDiscardUndoRegistry({ createToken: () => 'tok-1' });
    registry.register(baseInput);

    expect(registry.take({ undoToken: 'tok-1', userId: 'u-1', workspaceRoot: '/other' }).kind).toBe(
      'workspace_mismatch',
    );
    expect(registry.size()).toBe(1);
  });

  it('超过上限时淘汰最早登记的一条', () => {
    let seq = 0;
    const registry = createDiscardUndoRegistry({
      createToken: () => `tok-${++seq}`,
      maxEntries: 2,
    });
    registry.register(baseInput);
    registry.register(baseInput);
    registry.register(baseInput);

    expect(registry.size()).toBe(2);
    expect(registry.take({ undoToken: 'tok-1', userId: 'u-1', workspaceRoot: '/repo' }).kind).toBe(
      'missing',
    );
    expect(registry.take({ undoToken: 'tok-3', userId: 'u-1', workspaceRoot: '/repo' }).kind).toBe(
      'ok',
    );
  });

  it('默认上限是 32 条', () => {
    expect(DISCARD_UNDO_MAX_ENTRIES).toBe(32);
  });
});
