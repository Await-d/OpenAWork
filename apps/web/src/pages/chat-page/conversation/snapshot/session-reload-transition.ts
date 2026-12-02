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

export interface BootstrapSessionStateInput {
  /** `pendingBootstrapSessionRef` 的当前值（`ensureSession` 建好会话时写入）。 */
  readonly pendingBootstrapSessionId: string | null;
  /** 本地流 / 视图**实际**归属的会话（`activeSessionRef`）。 */
  readonly activeSessionId: string | null;
  /** 会话切换 effect 本次要加载的会话 id。 */
  readonly requestedSessionId: string | null;
}

export interface BootstrapSessionState {
  /** 旗标已过期，调用方必须清空它。 */
  readonly clearFlag: boolean;
  /** 本次切换确实还在 bootstrap 窗口内，可以保留本地 messages / 流式状态。 */
  readonly shouldPreserve: boolean;
}

/**
 * 解析 `pendingBootstrapSessionRef` 在本次切换里是否还有效。
 *
 * 旗标的有效期只有「建好会话 → 导航提交」这一小段，**判定不能只看 id 相等**：
 * `runEnsureSession` 建好会话时先同步 `activateSessionView(新会话)`、再置旗标，
 * 所以「活跃视图仍指向它」就是窗口还在的证据。一旦活跃视图已经是别的会话
 * （新建后立刻切走、点导航栏回欢迎页），旗标就过期了。
 *
 * 过期不清理不是「少一次优化」：之后重新打开那个会话会走 bootstrap 分支**保留
 * 当前的 `messages`**（此刻装的是别的会话的转录）并把归属写成自己，离开时还会
 * 把这份内容存进它的缓存槽 —— 表现就是「打开 B 却看到 A 的正文」，而且只有
 * 刷新（缓存随组件销毁）才恢复。
 */
export function resolveBootstrapSessionState(
  input: BootstrapSessionStateInput,
): BootstrapSessionState {
  if (input.pendingBootstrapSessionId === null) {
    return { clearFlag: false, shouldPreserve: false };
  }
  // 回欢迎页 = 没有会话，bootstrap 窗口同样结束（消息已被清空，保留它只会把
  // 「空内容」认成新会话的转录并直接 return，连 recovery 都不拉）。
  if (
    input.requestedSessionId === null ||
    input.activeSessionId !== input.pendingBootstrapSessionId
  ) {
    return { clearFlag: true, shouldPreserve: false };
  }
  return {
    clearFlag: false,
    shouldPreserve: input.pendingBootstrapSessionId === input.requestedSessionId,
  };
}

export interface SameSessionLocalStreamInput extends ActiveLocalStreamPreservationInput {
  /**
   * 「已加载快照」对应的会话 id（`currentLoadedSessionIdRef`）。
   *
   * 与 `ActiveLocalStreamPreservationInput.loadedSessionId` 同源，这里单独要求
   * 非可选：判据必须能区分「null（还没加载过任何会话）」与「某个具体会话」。
   */
  readonly loadedSessionId: string | null;
}

/**
 * 本次「会话切换」是否其实是「同一个会话的本地流仍在跑」。
 *
 * 为什么不能直接用 `shouldPreserveActiveLocalStream`：它在 `loadedSessionId` 缺失时
 * 会用 `activeSessionId` 兜底，而那个值在路由刚变、`setCurrentSessionId` 还没提交的
 * 窗口里可能已经指向**目标**会话 —— 兜底因此恒成立，判据退化成「只要在流式中就保留」。
 * 真切到另一个会话时，`runChatSessionSwitchEffect` 会整段跳过重置
 * （`setCurrentSessionId` / `setMessages` / `resetStreamState` / 缓存保存全不执行），
 * 页面停在旧会话，而且 effect 依赖不变、不会重跑，**只能刷新页面**。
 *
 * 因此这里把「同一会话」的判据钉死在 `loadedSessionId` 上，并且明确：
 * `loadedSessionId === null`（还没加载过任何会话）时不存在「同一会话」。
 * 首个会话正在 bootstrap 的那条路径由 `shouldPreserveFreshBootstrapStream` 处理，
 * 它的权威标记是 `pendingBootstrapSessionRef`。
 */
export function isSameSessionLocalStream(input: SameSessionLocalStreamInput): boolean {
  return (
    shouldPreserveActiveLocalStream(input) &&
    input.loadedSessionId !== null &&
    input.requestedSessionId === input.loadedSessionId
  );
}

export interface SessionViewCacheSaveInput {
  /** 即将离开的会话（`currentLoadedSessionIdRef`，跟随紧急 lane）。 */
  readonly previousSessionId: string | null;
  /** 本次要切到的会话。 */
  readonly requestedSessionId: string | null;
  /** `messages` 内容**已提交**的归属会话（`messagesOwnerSessionIdRef`）。 */
  readonly messagesOwnerSessionId: string | null;
}

/**
 * 是否允许把当前视图写进 `previousSessionId` 的缓存槽。
 *
 * 两个 id 来自**不同的更新通道**：`previousSessionId` 跟随紧急 lane 的
 * `setCurrentSessionId`，`messages` 则在 `startTransition` 里（可延迟、可被高优先级
 * 更新反复打断）。快速连切（A → B → C）时中间那个 commit 里前者已推进到 B、后者仍是
 * A 的转录 —— 此时保存就是 `save(B, A 的消息)`，之后**每次**切到 B 都会把 A 的内容
 * 画出来，直到该条目被淘汰（4 条 / 4000 条 / 8M 字符）或整页刷新。
 *
 * 归属不匹配时宁可丢一次缓存（代价只是切回时重新拉一次 recovery），
 * 也不能让缓存槽永久串内容。
 */
export function shouldSaveSessionViewCache(input: SessionViewCacheSaveInput): boolean {
  return (
    input.previousSessionId !== null &&
    input.previousSessionId !== input.requestedSessionId &&
    input.messagesOwnerSessionId === input.previousSessionId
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
