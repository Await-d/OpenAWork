/**
 * 固定提问条的几何判据（纯函数，零 DOM）。
 *
 * ## 为什么不用实时 rect
 *
 * 消息列表是虚拟化的（`chat-message-group-list.tsx` 按 group 切片，`OVERSCAN_PX = 720`），
 * 而 `canJoinEntry` 要求**同 role** 才能并入同一组 —— 提问与它的回复必然分属两个 group。
 * 于是长回复读到中段时，提问所在的 group 已滚出 overscan，节点被卸载，
 * `getBoundingClientRect()` 返回**全 0 矩形**。
 *
 * 把 0 当成「已越过顶边」是方向相反的错：最该收起的时刻反而亮着。所以判据改成
 * 「缓存锚点的内容坐标，再和实时 scrollTop 比」。同一份缓存也让「跳回该提问」
 * 在节点已卸载时仍然可用 —— `scrollIntoView` 在那种情况下会静默失效。
 *
 * ## 为什么缓存内容坐标是稳的
 *
 * `offset = scrollTop_测量时 + (元素位置 - 容器 top)`，即锚点在**滚动内容**坐标系里的位置，
 * 与视口无关。
 *
 * - 锚点**下方**内容增高（流式输出、图片加载）：offset 不变，scrollTop 不变 ⇒ 判据不变。
 * - 锚点**上方**插入内容（加载更早消息）：offset 随之增大；此时 scrollTop 通常仍在
 *   0 附近，`bottom < scrollTop` 更难成立 ⇒ 偏保守，不会误亮。
 * - 用户滚动：只有 scrollTop 变 ⇒ 判据按预期翻转。
 *
 * 反例（为什么不能缓存「距内容底部的距离」）：那个值会随下方内容增高而增大，
 * 但缓存不会自动跟着更新，于是「内容长高」会被误读成「提问被顶出去了」。
 */

/** 一轮提问的锚点身份（顺序必须与文档顺序一致）。 */
export interface PinnedQuestionTurnRef {
  id: string;
}

/** 锚点在内容坐标系里的上下边界。 */
export interface PinnedQuestionMetrics {
  top: number;
  bottom: number;
}

/**
 * 判定阈值（px）：锚点底部要越过容器顶边这么多像素才算「已遮住」。
 *
 * 取 4 而不是 0：`scrollTop` 与 `getBoundingClientRect()` 之间存在亚像素舍入，
 * 边界上会来回抖动，固定条跟着闪烁。
 */
export const PINNED_QUESTION_OVERFLOW_THRESHOLD_PX = 4;

/**
 * 跳回某条提问时，让它的顶部落在容器顶部下方这么多像素。
 *
 * 取 44 而不是 24：条本身占 34px（`pinned-question-bar.css` 的 `height`），留白
 * 小于条高时，跳转落点会被固定在顶部的条盖住 —— 用户点了「回到这条提问」，
 * 结果看到的是条压着它的前两行。44 = 34（条高）+ 10（呼吸）。
 */
export const PINNED_QUESTION_JUMP_MARGIN_PX = 44;

/**
 * 把一次 DOM 测量换算成锚点在内容坐标系里的上下边界。
 *
 * @param scrollTop 测量时的滚动容器 `scrollTop`
 * @param regionTop 滚动容器 `getBoundingClientRect().top`
 * @param elementTop 锚点元素 `getBoundingClientRect().top`
 * @param elementBottom 锚点元素 `getBoundingClientRect().bottom`
 */
export function computeQuestionMetrics(input: {
  scrollTop: number;
  regionTop: number;
  elementTop: number;
  elementBottom: number;
}): PinnedQuestionMetrics {
  const delta = input.scrollTop - input.regionTop;
  return {
    top: input.elementTop + delta,
    bottom: input.elementBottom + delta,
  };
}

/**
 * 取「最后一条底部已越过容器顶边的提问」的下标；没有则返回 -1（固定条应收起）。
 *
 * 返回的是**当前视口所在的那一轮**：读最新回复时它是最新提问，往上翻历史时
 * 它会换成当前段所属的提问。
 *
 * 缓存缺失的轮次直接跳过（不是 break）—— 缓存只会随节点挂载补齐，若因一条
 * 未测量就提前终止，会把后面已经测到的轮次一起丢掉。
 */
export function resolvePinnedQuestionIndex(input: {
  turns: ReadonlyArray<PinnedQuestionTurnRef>;
  metrics: ReadonlyMap<string, PinnedQuestionMetrics>;
  scrollTop: number;
  thresholdPx?: number;
}): number {
  const threshold = input.scrollTop - (input.thresholdPx ?? PINNED_QUESTION_OVERFLOW_THRESHOLD_PX);
  let found = -1;
  for (let index = 0; index < input.turns.length; index += 1) {
    const turn = input.turns[index];
    if (!turn) continue;
    const metrics = input.metrics.get(turn.id);
    if (metrics === undefined) continue;
    // 比 bottom 而非 top：只有整条提问都在视口顶部之上才算遮住，
    // 否则会出现「条上写着一条还露着半截的提问」。
    if (metrics.bottom < threshold) {
      found = index;
    }
  }
  return found;
}

/**
 * 用「文档顺序」推断视口上方最近的一轮提问。
 *
 * 只在**一条 user 锚点都没挂载**时才有意义：此时坐标判据与挂载边界都无从下手。
 * 但已挂载的**其他行**（assistant / tool / synthetic）仍在 DOM 里，它们的文档顺序
 * 由宿主给出（`messages` 索引）。若某一行已越过容器顶边，那么它之前的**所有**内容
 * 都在视口上方，包括它之前最近的一轮提问 —— 这条推断不需要任何提问锚点的坐标。
 *
 * ## 为什么必须要求「已越过顶边」
 *
 * 只凭「在文档顺序上位于某行之前」是不够的：那行可能还在视口里，它之前的提问
 * 也可能还露着半截。只有整行都越过了顶边（`bottom < scrollTop - 阈值`），
 * 它之前的内容才必然都被遮住。
 *
 * @param documentOrders 每轮提问在完整消息顺序中的位置，与 `turns` 一一对应；缺项表示顺序未知
 * @param coveredDocumentOrder 已越过容器顶边的已挂载行里**最大**的文档顺序；`null` 表示没有
 */
export function resolvePinnedQuestionIndexByDocumentOrder(input: {
  documentOrders: ReadonlyArray<number | undefined>;
  coveredDocumentOrder: number | null;
}): number {
  const covered = input.coveredDocumentOrder;
  if (covered === null) return -1;
  let found = -1;
  for (let index = 0; index < input.documentOrders.length; index += 1) {
    const order = input.documentOrders[index];
    // 不 break：宿主的顺序映射可能带缺项，不能假定严格单调递增而不出错。
    if (order === undefined || order >= covered) continue;
    found = index;
  }
  return found;
}

/**
 * 在 {@link resolvePinnedQuestionIndex} 之上补两层「无需坐标」的兜底。
 *
 * 虚拟化只挂载视口附近的行，因此**第一轮提问可能从未被测到**：打开一个长会话
 * 直接停在底部时，末条回复若高于「视口 + overscan」，提问行根本没有进过渲染窗口，
 * 缓存里空空如也，纯坐标判据只能返回 `-1` —— 固定条在最该出现的场景里不出现。
 *
 * 兜底一（挂载边界）：已经挂载的提问锚点一定在渲染窗口内，若其中**最靠前**的那个
 * 在文档顺序里的下标是 `i`，那么 `i` 之前的轮次必然都在视口上方（否则它们会先被
 * 挂载）。于是 `i - 1` 就是当前视口所属的轮次。
 *
 * 兜底二（文档顺序，见 {@link resolvePinnedQuestionIndexByDocumentOrder}）：一条提问
 * 锚点都没挂载时，用「已越过顶边的已挂载行」反查它之前最近的一轮。会话里有超长回复
 * 时这是常态（视口停在回复中段，前后的提问都在 overscan 之外），没有它固定条会在
 * 最该出现的时候整条消失 —— 而用户此时恰恰是在读「某一问」的回复。
 *
 * 三条判据取较大值：坐标判据能精确到「半截露头」的边界，另外两条只是下界，
 * 不该把精确结果往回拉。
 *
 * @param firstMountedIndex 已挂载用户锚点里最靠前的那个在 `turns` 中的下标；-1 表示一个都没挂载
 * @param documentOrders 每轮提问的文档顺序（与 `turns` 一一对应），缺失时该轮不参与兜底二
 * @param coveredDocumentOrder 已越过容器顶边的已挂载行中最大的文档顺序
 */
export function resolvePinnedQuestionIndexWithMountedBoundary(input: {
  turns: ReadonlyArray<PinnedQuestionTurnRef>;
  metrics: ReadonlyMap<string, PinnedQuestionMetrics>;
  scrollTop: number;
  firstMountedIndex: number;
  thresholdPx?: number;
  documentOrders?: ReadonlyArray<number | undefined>;
  coveredDocumentOrder?: number | null;
}): number {
  const found = resolvePinnedQuestionIndex(input);
  const byMountedBoundary = input.firstMountedIndex < 0 ? -1 : input.firstMountedIndex - 1;
  const byDocumentOrder =
    input.documentOrders && input.coveredDocumentOrder !== undefined
      ? resolvePinnedQuestionIndexByDocumentOrder({
          documentOrders: input.documentOrders,
          coveredDocumentOrder: input.coveredDocumentOrder,
        })
      : -1;
  // 首个已挂载锚点自身已被遮住时，坐标判据必然已经给出 >= 它的结果，
  // `Math.max` 在这里是恒等的，写出来只是让三条判据的强弱关系显式化。
  return Math.max(found, byMountedBoundary, byDocumentOrder);
}

/**
 * 把整张缓存按 `delta` 平移。
 *
 * 锚点在内容坐标系里的位置只受它**上方**内容高度影响，而上方的变化对下方所有
 * 锚点是同一个平移量（prepend 历史、上方折叠块展开、上方图片加载）。因此当
 * 一次全量测量发现某个**仍有缓存**的锚点位移了 `delta`，未挂载的那些条目同样
 * 位移了 `delta` —— 不跟着平移，它们就会带着旧坐标参与判据，被误判成「已滚出」
 * 而把固定条指到错误的轮次。
 *
 * `delta` 必须用锚点的 `top` 算：`top` 只由上方内容决定，而 `bottom` 还受锚点
 * 自身高度影响（展开 / 折叠会让它单独变化）。
 */
export function shiftPinnedQuestionMetrics(
  metrics: Map<string, PinnedQuestionMetrics>,
  delta: number,
): void {
  if (delta === 0) return;
  for (const [id, entry] of metrics) {
    metrics.set(id, { top: entry.top + delta, bottom: entry.bottom + delta });
  }
}

/**
 * 算出「跳回某条提问」应滚动到的 `scrollTop`；未测量时返回 `null`。
 *
 * 用缓存坐标而不是 `scrollIntoView`：目标节点可能已被虚拟列表卸载，
 * 而 `scrollIntoView` 还会连带滚动所有可滚动祖先（把整页带走）。
 */
export function resolveQuestionJumpScrollTop(input: {
  metrics: PinnedQuestionMetrics | undefined;
  marginPx?: number;
}): number | null {
  if (!input.metrics) return null;
  const margin = input.marginPx ?? PINNED_QUESTION_JUMP_MARGIN_PX;
  return Math.max(0, input.metrics.top - margin);
}
