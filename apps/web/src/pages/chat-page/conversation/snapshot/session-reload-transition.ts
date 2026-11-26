export interface ActiveLocalStreamPreservationInput {
  readonly activeSessionId: string | null;
  readonly isStreaming: boolean;
  readonly loadedSessionId?: string | null;
  readonly requestedSessionId: string | null;
}

export function shouldPreserveActiveLocalStream(
  input: ActiveLocalStreamPreservationInput,
): boolean {
  return (
    input.isStreaming &&
    input.requestedSessionId !== null &&
    input.requestedSessionId === (input.loadedSessionId ?? input.activeSessionId)
  );
}

export interface FreshBootstrapStreamInput {
  /**
   * 上一次「已加载完成」的会话 id。`null` 表示还没有任何会话加载完成过
   * （典型场景：首页 → 新建会话 → 发出第一条消息）。
   */
  readonly loadedSessionId: string | null;
  /** 当前本地流实际归属的会话 id。 */
  readonly activeSessionId: string | null;
  readonly isStreaming: boolean;
  /** 会话切换 effect 当前准备加载的会话 id。 */
  readonly requestedSessionId: string | null;
}

/**
 * 新会话的「第一条消息」是否正在本地渲染。
 *
 * `ensureSession` 建好会话后，`startStandardChatStream` 会立刻乐观追加用户消息并
 * 置 `streaming`，而 `currentLoadedSessionIdRef` 要等 lifecycle effect 提交后才镜像
 * 到新会话。中间这段窗口里，会话切换 effect 若按「会话 id 不一致」执行重置
 * （`setMessages([])` / `setSessionStateStatus(null)` / `resetStreamState()`），
 * 就会把正在进行的首轮对话打断——用户看到的就是「首次发送拿不到对话，只能刷新
 * 或切会话」。因此这段窗口必须与 bootstrap 分支同等对待、整段跳过。
 *
 * 判定除 `loadedSessionId === null` 外，还要求当前活跃流确实属于请求目标。否则从
 * 「首页 → 新会话 A 首轮流式」切到「远端正在运行的会话 B」时，A 的流会被误当成 B
 * 的 bootstrap，跳过复位并把 A 的临时状态带到 B。
 */
export function shouldPreserveFreshBootstrapStream(input: FreshBootstrapStreamInput): boolean {
  return (
    input.loadedSessionId === null &&
    input.isStreaming &&
    input.requestedSessionId !== null &&
    input.requestedSessionId === input.activeSessionId
  );
}

export interface SnapshotSyncUnseenCountInput {
  /** 本次切换是否命中视图缓存（只有缓存视图才存在「看到的是旧数据」）。 */
  readonly restoredFromCache: boolean;
  /** 应用快照前本地已有的消息数（即缓存视图的消息数）。 */
  readonly previousCount: number;
  /** 快照并入后的消息数。 */
  readonly nextCount: number;
  /**
   * 应用快照的那一刻用户是否处于跟随（贴底）状态。
   *
   * 跟随中会平滑贴到最新，新增内容必然进入视口，不需要「N 条新消息」入口；
   * 只有已离开底部的用户才需要把新增量显式标出来。
   */
  readonly following: boolean;
}

/**
 * 快照并入后需要提示「有 N 条新消息」的条数（0 表示不提示）。
 *
 * 三个前提缺一不可：
 * 1. 本次是缓存恢复 —— 非缓存路径走骨架屏，「缓存是旧数据」这个问题不存在；
 * 2. 用户当时不在底部 —— 在底部会自动跟随，再叠一个入口只是噪声；
 * 3. 消息数确实增长 —— 契约只增不减，若快照反而更少（服务端窗口更窄）
 *    不得提示「负数条新消息」。
 *
 * 计数只是粗粒度的「新增条数」：`reconcileSnapshotChatMessages` 会按 id /
 * 内容等价合流，用长度差近似用户尚未看到的尾部量。它的唯一用途是入口文案，
 * 不参与任何状态裁决，因此不需要精确到「哪几条」。
 */
export function resolveSnapshotSyncUnseenCount(input: SnapshotSyncUnseenCountInput): number {
  if (!input.restoredFromCache || input.following) {
    return 0;
  }
  return Math.max(0, input.nextCount - input.previousCount);
}
