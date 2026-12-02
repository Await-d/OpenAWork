import { describe, expect, it } from 'vitest';

import {
  isSameSessionLocalStream,
  resolveBootstrapSessionState,
  resolveSnapshotSyncUnseenCount,
  shouldPreserveActiveLocalStream,
  shouldPreserveFreshBootstrapStream,
  shouldSaveSessionViewCache,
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

describe('isSameSessionLocalStream', () => {
  it('已加载会话仍在流式中且请求的就是它 → 视为同一会话', () => {
    expect(
      isSameSessionLocalStream({
        activeSessionId: 'session-1',
        isStreaming: true,
        loadedSessionId: 'session-1',
        requestedSessionId: 'session-1',
      }),
    ).toBe(true);
  });

  it('切到别的会话时绝不认成同一会话，即使 activeSessionRef 已提前指向目标', () => {
    // 这正是「切换被整段跳过、页面停在旧会话」的根因形态：
    // lifecycle 的镜像 effect 在路由变化时把 activeSessionRef 写成了目标会话，
    // 旧实现拿它当 loadedSessionId 的兜底，判据退化成 `B === B` 恒真。
    expect(
      isSameSessionLocalStream({
        activeSessionId: 'session-2',
        isStreaming: true,
        loadedSessionId: 'session-1',
        requestedSessionId: 'session-2',
      }),
    ).toBe(false);
  });

  it('还没加载过任何会话（loadedSessionId=null）时不存在「同一会话」', () => {
    // 这段窗口属于「首个会话 bootstrap」，由 shouldPreserveFreshBootstrapStream
    // 用 pendingBootstrapSessionRef 单独判定；这里必须返回 false，否则
    // 新建会话首轮流式中切走会被误当成「还是同一个会话」。
    expect(
      isSameSessionLocalStream({
        activeSessionId: 'session-2',
        isStreaming: true,
        loadedSessionId: null,
        requestedSessionId: 'session-2',
      }),
    ).toBe(false);
  });

  it('没有本地流时不保留（走正常快照加载）', () => {
    expect(
      isSameSessionLocalStream({
        activeSessionId: 'session-1',
        isStreaming: false,
        loadedSessionId: 'session-1',
        requestedSessionId: 'session-1',
      }),
    ).toBe(false);
  });
});

describe('shouldSaveSessionViewCache', () => {
  it('内容归属与即将离开的会话一致 → 允许保存', () => {
    expect(
      shouldSaveSessionViewCache({
        previousSessionId: 'session-1',
        requestedSessionId: 'session-2',
        messagesOwnerSessionId: 'session-1',
      }),
    ).toBe(true);
  });

  it('内容归属落后于会话 id（transition 未提交）→ 拒绝保存，宁可丢缓存也不串内容', () => {
    // 快速连切 A → B → C：`previousSessionId` 已推进到 B，而 `messages` 仍是 A 的。
    // 保存下去就是 `save(B, A 的消息)`，之后每次切到 B 都显示 A，直到缓存被淘汰。
    expect(
      shouldSaveSessionViewCache({
        previousSessionId: 'session-2',
        requestedSessionId: 'session-3',
        messagesOwnerSessionId: 'session-1',
      }),
    ).toBe(false);
  });

  it('同一会话（软重载）不写缓存：没有「离开」这回事', () => {
    expect(
      shouldSaveSessionViewCache({
        previousSessionId: 'session-1',
        requestedSessionId: 'session-1',
        messagesOwnerSessionId: 'session-1',
      }),
    ).toBe(false);
  });

  it('没有上一个会话（首次进入）不写缓存', () => {
    expect(
      shouldSaveSessionViewCache({
        previousSessionId: null,
        requestedSessionId: 'session-1',
        messagesOwnerSessionId: null,
      }),
    ).toBe(false);
  });
});

describe('resolveBootstrapSessionState', () => {
  it('正常 bootstrap（建好会话后立刻导航到位）：保留本地状态且不清旗标', () => {
    expect(
      resolveBootstrapSessionState({
        pendingBootstrapSessionId: 'session-1',
        activeSessionId: 'session-1',
        requestedSessionId: 'session-1',
      }),
    ).toEqual({ clearFlag: false, shouldPreserve: true });
  });

  it('新建后立刻切走（活跃视图已是别的会话）：旗标过期，必须清空且不保留', () => {
    // 不清就会在之后重新打开 session-1 时走 bootstrap 分支**保留 session-2 的
    // messages** 并把归属写成 session-1 —— 现场就是「打开 B 却看到 A 的正文」。
    expect(
      resolveBootstrapSessionState({
        pendingBootstrapSessionId: 'session-1',
        activeSessionId: 'session-2',
        requestedSessionId: 'session-1',
      }),
    ).toEqual({ clearFlag: true, shouldPreserve: false });
  });

  it('回欢迎页（没有目标会话）：窗口结束，旗标必须清空', () => {
    expect(
      resolveBootstrapSessionState({
        pendingBootstrapSessionId: 'session-1',
        activeSessionId: 'session-1',
        requestedSessionId: null,
      }),
    ).toEqual({ clearFlag: true, shouldPreserve: false });
  });

  it('没有旗标：什么都不做', () => {
    expect(
      resolveBootstrapSessionState({
        pendingBootstrapSessionId: null,
        activeSessionId: 'session-2',
        requestedSessionId: 'session-1',
      }),
    ).toEqual({ clearFlag: false, shouldPreserve: false });
  });

  it('旗标指向另一个会话（本拍不是它的 bootstrap）：不保留', () => {
    expect(
      resolveBootstrapSessionState({
        pendingBootstrapSessionId: 'session-2',
        activeSessionId: 'session-2',
        requestedSessionId: 'session-1',
      }),
    ).toEqual({ clearFlag: false, shouldPreserve: false });
  });
});
