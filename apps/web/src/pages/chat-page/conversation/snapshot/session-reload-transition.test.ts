import { describe, expect, it } from 'vitest';

import {
  resolveSnapshotSyncUnseenCount,
  shouldPreserveActiveLocalStream,
  shouldPreserveFreshBootstrapStream,
} from './session-reload-transition.js';

describe('shouldPreserveFreshBootstrapStream', () => {
  it('新会话首条消息正在流式时保留本地状态（此时尚未加载过任何会话）', () => {
    expect(
      shouldPreserveFreshBootstrapStream({
        activeSessionId: 'session-1',
        isStreaming: true,
        loadedSessionId: null,
        requestedSessionId: 'session-1',
      }),
    ).toBe(true);
  });

  it('已加载过会话后切走不得跳过重置，否则会串会话', () => {
    expect(
      shouldPreserveFreshBootstrapStream({
        activeSessionId: 'session-2',
        isStreaming: true,
        loadedSessionId: 'session-1',
        requestedSessionId: 'session-2',
      }),
    ).toBe(false);
  });

  it('首轮流式属于其他会话时不得当作目标会话的 bootstrap', () => {
    expect(
      shouldPreserveFreshBootstrapStream({
        activeSessionId: 'session-1',
        isStreaming: true,
        loadedSessionId: null,
        requestedSessionId: 'session-2',
      }),
    ).toBe(false);
  });

  it('没有流式时按正常加载路径处理', () => {
    expect(
      shouldPreserveFreshBootstrapStream({
        activeSessionId: 'session-1',
        isStreaming: false,
        loadedSessionId: null,
        requestedSessionId: 'session-1',
      }),
    ).toBe(false);
  });
});

describe('shouldPreserveActiveLocalStream', () => {
  it('同一会话的本地流仍在运行时保留消息和流状态', () => {
    expect(
      shouldPreserveActiveLocalStream({
        activeSessionId: 'session-1',
        isStreaming: true,
        requestedSessionId: 'session-1',
      }),
    ).toBe(true);
  });

  it('会话已切换或本地流已结束时允许重新加载快照', () => {
    expect(
      shouldPreserveActiveLocalStream({
        activeSessionId: 'session-1',
        isStreaming: true,
        requestedSessionId: 'session-2',
      }),
    ).toBe(false);
    expect(
      shouldPreserveActiveLocalStream({
        activeSessionId: 'session-1',
        isStreaming: false,
        requestedSessionId: 'session-1',
      }),
    ).toBe(false);
  });

  it('路由 ref 已指向新会话时仍以已加载会话决定是否保留流', () => {
    expect(
      shouldPreserveActiveLocalStream({
        activeSessionId: 'session-2',
        isStreaming: true,
        loadedSessionId: 'session-1',
        requestedSessionId: 'session-2',
      }),
    ).toBe(false);
  });
});

describe('resolveSnapshotSyncUnseenCount', () => {
  it('缓存视图 + 用户不在底部 → 提示新增条数', () => {
    expect(
      resolveSnapshotSyncUnseenCount({
        following: false,
        nextCount: 14,
        previousCount: 10,
        restoredFromCache: true,
      }),
    ).toBe(4);
  });

  it('用户仍在底部时不需要入口（内容会平滑进入视口）', () => {
    expect(
      resolveSnapshotSyncUnseenCount({
        following: true,
        nextCount: 14,
        previousCount: 10,
        restoredFromCache: true,
      }),
    ).toBe(0);
  });

  it('非缓存路径不提示：骨架屏已经表达过加载中', () => {
    expect(
      resolveSnapshotSyncUnseenCount({
        following: false,
        nextCount: 14,
        previousCount: 0,
        restoredFromCache: false,
      }),
    ).toBe(0);
  });

  it('快照反而更少时钳成 0，不渲染「负数条新消息」', () => {
    expect(
      resolveSnapshotSyncUnseenCount({
        following: false,
        nextCount: 6,
        previousCount: 10,
        restoredFromCache: true,
      }),
    ).toBe(0);
  });
});
