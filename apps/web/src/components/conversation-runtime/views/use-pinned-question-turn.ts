import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';

import {
  PINNED_QUESTION_JUMP_MARGIN_PX,
  PINNED_QUESTION_OVERFLOW_THRESHOLD_PX,
  computeQuestionMetrics,
  resolvePinnedQuestionIndexWithMountedBoundary,
  resolveQuestionJumpScrollTop,
  shiftPinnedQuestionMetrics,
  type PinnedQuestionMetrics,
} from './pinned-question-geometry.js';

/** 一轮提问：id 用于对齐 DOM 锚点，text 用于条上摘要。 */
export interface PinnedQuestionTurn {
  id: string;
  text: string;
  /** 真实轮次号（来自轮次台账）；缺省时展示层回退到窗口内序号。 */
  ordinal?: number;
}

export interface UsePinnedQuestionTurnOptions {
  /** 消息滚动容器（`chat-scroll-region`）。 */
  scrollRegionRef: RefObject<HTMLDivElement | null>;
  /** 全部提问，顺序必须与文档顺序一致。 */
  turns: ReadonlyArray<PinnedQuestionTurn>;
  /**
   * 会话标识。切换会话时清空测量缓存 —— 不同会话的消息 id 可能复用，
   * 沿用旧坐标会让固定条指向错误的轮次。
   */
  sessionKey: string | null;
  /** 关掉时一律返回 -1（搜索面板打开、或宿主显式禁用）。 */
  enabled?: boolean;
  /**
   * 「把这个提问弄进渲染窗口」的宿主入口，与搜索浮层 / 历史跳转列表共用
   * `useEnsureMessageVisible`。虚拟化卸载过、或被「加载更早」分页裁掉的提问
   * 没有任何坐标，只有宿主能扩窗 / 载入历史把它挂出来。
   *
   * 不传时跳转只对「已挂载或已测量」的目标生效。
   */
  ensureMessageVisible?: (messageId: string) => Promise<void> | void;
  /**
   * 「消息 id → 在完整消息顺序中的位置」的宿主解析（`messages` 索引即可）。
   *
   * 只在**一条提问锚点都没挂载**时才用得上：视口停在一条超长回复中段、
   * 或提问被「加载更早」分页裁掉时，坐标与挂载边界都无从推断，而会话里
   * 明明有大量提问 —— 没有这一层，固定条会在最该出现的时候整条消失。
   * 有它就能用「已越过顶边的已挂载行」（任意 role）反查它之前最近的一轮。
   *
   * 不传时退化为原有两条判据（坐标 + 挂载边界）。
   */
  resolveMessageOrder?: (messageId: string) => number | null;
}

/** 锚点选择器：只认「用户消息 + 带 id」的行，synthetic / 工具行不参与。 */
const TURN_ANCHOR_SELECTOR = '[data-role="user"][data-message-id]';

/**
 * 补齐之后等目标节点出现的时间上限。
 *
 * 与历史跳转列表同量级（它等 1500ms）：`ensureMessageVisible` 返回时 React 可能
 * 还没 commit 扩窗结果，光看一次 DOM 会把「马上就挂上来」误判成「找不到」。
 */
const JUMP_REVEAL_TIMEOUT_MS = 1500;

/** 跳转落点高亮的持续时间。与搜索 / 历史跳转共用同一属性与观感。 */
const JUMP_FLASH_MS = 1200;

/** 落点高亮属性，样式定义在 `chat-message.css`（`[data-search-flash='true']`）。 */
const JUMP_FLASH_ATTR = 'data-search-flash';

/**
 * 把滚动容器移到指定位置。
 *
 * 单独抽成模块级函数：React Compiler 的「不可变值」校验会把组件作用域里的
 * `region.scrollTop = …` 判成修改不可变值（它无法区分 DOM 节点与 React 持有的值），
 * 而滚动确实是命令式副作用。改成「只接收参数的模块级函数」既保留真实语义，
 * 也让校验回到它真正要防的场景（改 props / state / ref 契约）。
 */
function scrollRegionTo(region: HTMLDivElement, scrollTop: number): void {
  region.scrollTop = scrollTop;
}

/** 在滚动容器内按 `data-message-id` 找锚点（不依赖调用方是否已有坐标）。 */
function queryAnchor(region: HTMLDivElement, messageId: string): HTMLElement | null {
  for (const node of region.querySelectorAll<HTMLElement>(TURN_ANCHOR_SELECTOR)) {
    if (node.dataset.messageId === messageId) return node;
  }
  return null;
}

/** 现场测量一个锚点；节点尚未布局（高 0）时返回 `null`，不写入假坐标。 */
function measureAnchor(region: HTMLDivElement, node: HTMLElement): PinnedQuestionMetrics | null {
  const rect = node.getBoundingClientRect();
  // 零高度说明节点刚挂载尚未布局（或已被隐藏）：此时写入会让上下边界都落到
  // 容器顶部附近，被判成「已越过顶边」—— 正是最坏的方向。
  if (rect.height <= 0) return null;
  return computeQuestionMetrics({
    scrollTop: region.scrollTop,
    regionTop: region.getBoundingClientRect().top,
    elementTop: rect.top,
    elementBottom: rect.bottom,
  });
}

/** 等目标锚点挂载出来；超时 / 容器失联即放弃（有界，不悬挂）。 */
function waitForAnchor(
  region: HTMLDivElement,
  messageId: string,
  timeoutMs: number,
): Promise<HTMLElement | null> {
  const mounted = queryAnchor(region, messageId);
  if (mounted) return Promise.resolve(mounted);

  return new Promise((resolve) => {
    const deadline = performance.now() + timeoutMs;
    const tick = (): void => {
      if (region.isConnected === false) {
        resolve(null);
        return;
      }
      const node = queryAnchor(region, messageId);
      if (node) {
        resolve(node);
        return;
      }
      if (performance.now() >= deadline) {
        resolve(null);
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** `usePinnedQuestionTurn` 的返回值。 */
export interface PinnedQuestionTurnState {
  /** 当前视口所在轮次的下标；`-1` 表示没有（固定条应收起）。 */
  activeIndex: number;
  /** 跳到某一轮提问；目标需要补齐才能挂载时异步完成。 */
  jumpToTurn: (index: number) => void;
}

/**
 * 追踪「当前视口所在的那一轮提问」。
 *
 * 返回轮次下标（`-1` 表示没有，固定条应收起）与「跳回某一轮」的动作。
 *
 * ## 测量策略
 *
 * - **滚动时只补测「尚未缓存」的锚点**：用户滚动不改变元素在内容坐标系里的位置，
 *   已有缓存依然有效；虚拟列表新挂载的锚点才需要测量。
 * - **内容尺寸变化时全量重测**：流式增长 / 图片加载 / 折叠展开会改变锚点上方的高度，
 *   此时缓存失效。全量测量顺带用「首个仍有缓存的锚点」的位移量，把**未挂载**条目
 *   整体平移到新坐标系（`shiftPinnedQuestionMetrics`）—— 它们不会因为不在 DOM 里
 *   就逃过上方内容增高的影响。
 * - 只靠 `scroll` 事件会漏掉「用户没滚动、但内容在长」的帧，所以额外挂
 *   `ResizeObserver` 观察滚动区的第一个子元素（内容列）。
 * - 一个锚点都没测到时仍有兜底：首个已挂载锚点之前的轮次必然在视口上方，
 *   固定条显示它（`resolvePinnedQuestionIndexWithMountedBoundary`）。
 * - **连一个提问锚点都没挂载**时（长回复中段 / 分页裁掉），用宿主给的
 *   `resolveMessageOrder` 找「已越过顶边的已挂载行」，它之前最近的一轮提问必然
 *   也被遮住 —— 没有这一层，条会在最该出现的时候整条消失。
 */
export function usePinnedQuestionTurn({
  scrollRegionRef,
  turns,
  sessionKey,
  enabled = true,
  ensureMessageVisible,
  resolveMessageOrder,
}: UsePinnedQuestionTurnOptions): PinnedQuestionTurnState {
  const [activeIndex, setActiveIndex] = useState(-1);
  const metricsRef = useRef<Map<string, PinnedQuestionMetrics>>(new Map());
  const flashTimerRef = useRef<number | null>(null);
  const flashedAnchorRef = useRef<HTMLElement | null>(null);

  // 依赖用「id 序列」而不是 turns 数组：宿主每次渲染都会重新 filter 出
  // 新数组，直接依赖会让监听反复拆建。join 结果本身也缓存 —— 流式期间
  // 这条 join 会跟着每一帧跑，没有必要重复分配。
  const turnIds = useMemo(() => turns.map((turn) => turn.id), [turns]);
  const turnIdsKey = useMemo(() => turnIds.join('\u0000'), [turnIds]);
  const turnRefs = useMemo(() => turnIds.map((id) => ({ id })), [turnIds]);
  const indexById = useMemo(() => new Map(turnIds.map((id, index) => [id, index])), [turnIds]);

  useEffect(() => {
    metricsRef.current = new Map();
    setActiveIndex(-1);
  }, [sessionKey]);

  useEffect(() => {
    const region = scrollRegionRef.current;
    if (!region || !enabled) {
      setActiveIndex(-1);
      return undefined;
    }

    if (turnRefs.length === 0) {
      setActiveIndex(-1);
      return undefined;
    }

    const metricsById = metricsRef.current;
    let frame = 0;
    let forceMeasure = true;

    const measure = () => {
      frame = 0;
      const currentRegion = scrollRegionRef.current;
      if (!currentRegion) return;

      const regionRect = currentRegion.getBoundingClientRect();
      const scrollTop = currentRegion.scrollTop;
      const nodes = currentRegion.querySelectorAll<HTMLElement>(TURN_ANCHOR_SELECTOR);

      let firstMountedIndex = -1;
      let calibrationDelta: number | null = null;
      const measured: Array<{ id: string; metrics: PinnedQuestionMetrics }> = [];

      for (const node of nodes) {
        const id = node.dataset.messageId;
        if (!id) continue;

        const index = indexById.get(id);
        if (index !== undefined && (firstMountedIndex < 0 || index < firstMountedIndex)) {
          firstMountedIndex = index;
        }

        const cached = metricsById.get(id);
        // 已有缓存且本次不是「内容变了」⇒ 跳过，避免每帧为全表做布局读取
        if (cached && !forceMeasure) continue;

        const metrics = measureAnchor(currentRegion, node);
        if (!metrics) continue;

        // 用「仍有缓存的锚点」标定整张表的位移：上方内容增高（加载更早 / 展开 /
        // 图片加载）对所有下方锚点是同一个平移量。只取第一条，避免拿被自身
        // 高度变化影响的条目反复校准。
        if (cached && calibrationDelta === null) {
          calibrationDelta = metrics.top - cached.top;
        }
        measured.push({ id, metrics });
      }

      if (calibrationDelta !== null) {
        shiftPinnedQuestionMetrics(metricsById, calibrationDelta);
      }
      for (const entry of measured) {
        metricsById.set(entry.id, entry.metrics);
      }
      forceMeasure = false;

      // 一条提问锚点都没挂载（视口停在超长回复中段 / 提问被分页裁掉）：坐标与
      // 挂载边界都没得推，只能借「已越过顶边的其他消息行」反查它之前最近的一轮。
      // 只在没有锚点时才做这次额外布局读取，正常滚动路径零开销。
      let coveredDocumentOrder: number | null = null;
      if (firstMountedIndex < 0 && resolveMessageOrder) {
        for (const node of currentRegion.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const id = node.dataset.messageId;
          if (!id) continue;
          const order = resolveMessageOrder(id);
          if (order === null) continue;
          const metrics = measureAnchor(currentRegion, node);
          if (!metrics) continue;
          if (metrics.bottom >= scrollTop - PINNED_QUESTION_OVERFLOW_THRESHOLD_PX) continue;
          coveredDocumentOrder =
            coveredDocumentOrder === null ? order : Math.max(coveredDocumentOrder, order);
        }
      }

      const documentOrders =
        coveredDocumentOrder !== null && resolveMessageOrder
          ? turnRefs.map((turn) => resolveMessageOrder(turn.id) ?? undefined)
          : undefined;

      const next = resolvePinnedQuestionIndexWithMountedBoundary({
        turns: turnRefs,
        metrics: metricsById,
        scrollTop,
        firstMountedIndex,
        ...(documentOrders ? { documentOrders } : {}),
        ...(coveredDocumentOrder !== null ? { coveredDocumentOrder } : {}),
      });
      setActiveIndex((previous) => (previous === next ? previous : next));
    };

    const schedule = (force: boolean) => {
      if (force) forceMeasure = true;
      if (frame) return;
      frame = window.requestAnimationFrame(measure);
    };

    // 首帧必须全量：缓存可能来自上一个会话（已清空，但锚点位置仍需测一次）
    measure();

    const onScroll = () => schedule(false);
    region.addEventListener('scroll', onScroll, { passive: true });

    const content = region.firstElementChild;
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => schedule(true));
    if (observer && content) {
      observer.observe(content);
    }

    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      region.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
    // turnIdsKey / indexById / turnRefs 同源于 turns 的 id 序列；id 序列变了 key 必变。
  }, [scrollRegionRef, turnIdsKey, indexById, turnRefs, sessionKey, enabled, resolveMessageOrder]);

  // 卸载时收掉落点高亮，避免二次进入会话时烧着一个不该亮的块
  useEffect(
    () => () => {
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      flashedAnchorRef.current?.removeAttribute(JUMP_FLASH_ATTR);
      flashedAnchorRef.current = null;
    },
    [],
  );

  /** 落点高亮：复用搜索 / 历史跳转的 `data-search-flash`（样式在 `chat-message.css`）。 */
  const flashTarget = (region: HTMLDivElement, messageId: string): void => {
    const node = queryAnchor(region, messageId);
    if (!node) return;

    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    if (flashedAnchorRef.current && flashedAnchorRef.current !== node) {
      flashedAnchorRef.current.removeAttribute(JUMP_FLASH_ATTR);
    }
    node.setAttribute(JUMP_FLASH_ATTR, 'true');
    flashedAnchorRef.current = node;
    flashTimerRef.current = window.setTimeout(() => {
      node.removeAttribute(JUMP_FLASH_ATTR);
      if (flashedAnchorRef.current === node) flashedAnchorRef.current = null;
      flashTimerRef.current = null;
    }, JUMP_FLASH_MS);
  };

  /**
   * 目标连坐标都没有：先请宿主把它挂载出来，再测量、滚动、高亮。
   *
   * 不做这一步的话，长会话里「↑ 上一条提问」会点了毫无反应 —— 目标被虚拟化
   * 卸载了，缓存里也没有它，旧实现直接 return。补齐入口与搜索浮层、历史跳转
   * 列表共用，避免两套扩容 / 载入历史逻辑各自演化。
   */
  const revealThenJump = async (messageId: string): Promise<void> => {
    try {
      await ensureMessageVisible?.(messageId);
    } catch {
      // 宿主补齐失败不阻断：目标可能刚好在本次渲染里挂上了，下面仍会再等一次
    }
    const region = scrollRegionRef.current;
    if (!region) return;

    const node = await waitForAnchor(region, messageId, JUMP_REVEAL_TIMEOUT_MS);
    const targetRegion = scrollRegionRef.current;
    if (!node || !targetRegion) return;

    const metrics = measureAnchor(targetRegion, node);
    if (!metrics) return;
    metricsRef.current.set(messageId, metrics);

    const nextScrollTop = resolveQuestionJumpScrollTop({
      metrics,
      marginPx: PINNED_QUESTION_JUMP_MARGIN_PX,
    });
    if (nextScrollTop === null) return;
    scrollRegionTo(targetRegion, nextScrollTop);
    flashTarget(targetRegion, messageId);
  };

  /**
   * 跳到某一轮提问。
   *
   * 优先用**缓存的内容坐标**而不是 `scrollIntoView`：目标节点可能已被虚拟列表卸载，
   * 而 `scrollIntoView` 会连带滚动所有可滚动祖先（把整页带走）。缓存缺失时先现场量
   * 一次；连节点都不在 DOM 里才走补齐链路 —— 那条路径会改变上方高度，只能用补齐后
   * 的**新**测量值，不能沿用旧缓存。
   */
  const jumpToTurn = (index: number): void => {
    const region = scrollRegionRef.current;
    const target = turns[index];
    if (!region || !target) return;

    const cached = metricsRef.current.get(target.id);
    const node = cached ? null : queryAnchor(region, target.id);
    const metrics = cached ?? (node ? measureAnchor(region, node) : null);

    if (!metrics) {
      void revealThenJump(target.id);
      return;
    }

    metricsRef.current.set(target.id, metrics);
    const nextScrollTop = resolveQuestionJumpScrollTop({
      metrics,
      marginPx: PINNED_QUESTION_JUMP_MARGIN_PX,
    });
    if (nextScrollTop === null) return;
    scrollRegionTo(region, nextScrollTop);
    flashTarget(region, target.id);
  };

  return { activeIndex, jumpToTurn };
}
