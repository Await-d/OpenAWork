import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __clearWorkspaceFilesEventsBusForTesting,
  getWorkspaceFilesEventsBusStats,
  publishWorkspaceFilesDirty,
  subscribeToWorkspaceFilesEvents,
  type WorkspaceFilesChangedEvent,
} from '../../workspace/workspace-files-events-bus.js';

/**
 * 工作区脏标记总线的纯逻辑回归。
 *
 * 这里断言的都是「错了不会报错，只会让面板慢一拍（或白读一次）」的语义：
 * 空 userId 不发、空工作区不发、订阅者抛错不断链、退订后不再收。
 * 路由 / 工具侧的接线由 `git-workspace-broadcast.test.ts` 与面板用例覆盖。
 */

afterEach(() => {
  __clearWorkspaceFilesEventsBusForTesting();
});

describe('publishWorkspaceFilesDirty', () => {
  it('正常输入下按 userId + workspaceRoot 发出', () => {
    const received: WorkspaceFilesChangedEvent[] = [];
    subscribeToWorkspaceFilesEvents((event) => received.push(event));

    publishWorkspaceFilesDirty({
      reason: 'tool_write',
      sessionId: 's-1',
      userId: 'u-1',
      workspaceRoot: '/repo',
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      reason: 'tool_write',
      sessionId: 's-1',
      type: 'workspace.files.changed',
      userId: 'u-1',
      workspaceRoot: '/repo',
    });
    expect(typeof received[0]?.timestamp).toBe('number');
  });

  it('userId 为空串时不发（解析不出归属的会话不该让所有客户端白读）', () => {
    const listener = vi.fn();
    subscribeToWorkspaceFilesEvents(listener);

    publishWorkspaceFilesDirty({
      reason: 'tool_write',
      userId: '   ',
      workspaceRoot: '/repo',
    });

    expect(listener).not.toHaveBeenCalled();
    expect(getWorkspaceFilesEventsBusStats().publishedCount).toBe(0);
  });

  it('workspaceRoot 为空时不发', () => {
    const listener = vi.fn();
    subscribeToWorkspaceFilesEvents(listener);

    publishWorkspaceFilesDirty({ reason: 'git_write', userId: 'u-1', workspaceRoot: '' });

    expect(listener).not.toHaveBeenCalled();
  });

  it('sessionId 缺省时落成 null（后台来源没有会话）', () => {
    const received: WorkspaceFilesChangedEvent[] = [];
    subscribeToWorkspaceFilesEvents((event) => received.push(event));

    publishWorkspaceFilesDirty({ reason: 'git_write', userId: 'u-1', workspaceRoot: '/repo' });

    expect(received[0]?.sessionId).toBeNull();
  });

  it('单个订阅者抛错不影响其它订阅者', () => {
    const healthy = vi.fn();
    subscribeToWorkspaceFilesEvents(() => {
      throw new Error('boom');
    });
    subscribeToWorkspaceFilesEvents(healthy);

    expect(() =>
      publishWorkspaceFilesDirty({ reason: 'tool_write', userId: 'u-1', workspaceRoot: '/repo' }),
    ).not.toThrow();
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(getWorkspaceFilesEventsBusStats().listenerErrorCount).toBe(1);
  });

  it('退订后不再收到事件', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToWorkspaceFilesEvents(listener);

    publishWorkspaceFilesDirty({ reason: 'tool_write', userId: 'u-1', workspaceRoot: '/repo' });
    unsubscribe();
    publishWorkspaceFilesDirty({ reason: 'tool_write', userId: 'u-1', workspaceRoot: '/repo' });

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
