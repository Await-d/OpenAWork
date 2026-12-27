import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSubagentProgress } from '../subagent-progress.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import type { SubagentNotice } from '@openAwork/shared';
import {
  DispatchAnchorCard,
  estimateDispatchCardHeight,
} from '../dispatch/dispatch-anchor-card.js';
import { SubagentNoticeRow } from '@openAwork/shared-ui';
import type { ChatMessage, ChatUsageDetails } from '../../conversation-runtime/messages/support.js';
import {
  isAssistantReplyMessage,
  readAssistantTracePayload,
} from '../../conversation-runtime/messages/support.js';
import { CHAT_SCROLL_BOTTOM_SPACER_HEIGHT } from '../../conversation-runtime/scroll/scroll-constants.js';
import {
  InlinePermissionQuickBar,
  MessageRow,
  type ResolveInlinePermissionActionsFn,
  sharedUiThemeVars,
} from '../session/ChatPageSections.js';
import MarkdownMessageContent from '../markdown/markdown-message-content.js';
import { GroupedToolCallPill } from '../tool-call/index.js';
import {
  detectCrossMessageToolGroups,
  type CrossMessageToolGroup,
} from '../../conversation-runtime/messages/group-cross-message-tools.js';
import { isBlankAssistantContentInMinimalMode } from './blank-assistant-content.js';
import {
  detectMinimalProcessRuns,
  EMPTY_MINIMAL_PROCESS_PLAN,
  type MinimalProcessPlan,
} from './minimal-process-merge.js';
import { setElementScrollTop } from '../../../utils/dom/scroll.js';
import { decideTimeDivider } from './time-divider.js';
import { HandoffEventRow, type ChatHandoffEvent } from './handoff-event-row.js';
import {
  buildChatVirtualBlocks,
  ChatVirtualLayout,
  VIRTUAL_BLOCK_ENTRY_LIMIT,
  type ChatVirtualBlock,
} from './chat-virtual-layout.js';

export interface ChatRenderAction {
  id: string;
  label: string;
  onClick: () => void;
  title?: string;
}

export interface ChatIdentityOverride {
  color?: string;
  displayName: string;
  icon?: string;
  initials?: string;
}

export interface ChatRenderEntry {
  actions?: ChatRenderAction[];
  groupIdentityKey?: string;
  identityOverride?: ChatIdentityOverride;
  message: ChatMessage;
  presentationMode?: 'chat' | 'team';
  renderContent: (message: ChatMessage) => React.ReactNode;
  usageDetails?: ChatUsageDetails;
}

/**
 * 渲染群组 = 判别联合。`kind` 必填，因此**每个**访问 `.entries` / `.role` 的消费者
 * 都必须显式窄化——这给了编译期保护，避免新增群组类型时被静默当成消息组处理
 * （本仓历史上多次出现的「静默错位」失效模式）。
 *
 * `subagent-notice` 群组承载网关注入的子代理完成通知（`role: 'synthetic'`），
 * 对齐 opencode 把 notice 作为时间线行渲染的语义；它**不是**聊天气泡，
 * 因此不进入 `ChatMessage[]`、也不触碰 role 分支密集的消息渲染层。
 */
export interface ChatRenderMessageGroup {
  kind: 'messages';
  actions?: ChatRenderAction[];
  entries: ChatRenderEntry[];
  key: string;
  role: ChatMessage['role'];
}

export interface ChatRenderNoticeGroup {
  kind: 'subagent-notice';
  /** 与消息组同一时间轴，用于按位置排序。 */
  createdAt: number;
  key: string;
  notice: SubagentNotice;
}

export interface ChatRenderDispatchGroup {
  kind: 'dispatch-card';
  /** 与消息组同一时间轴，用于按位置排序。 */
  createdAt: number;
  key: string;
  dispatchId: string;
  itemCount: number;
}

/**
 * 团队交接事件行（demo `.handoff-event`）：与通知行 / 派工卡同属「叠加层群组」，
 * 按 `createdAt` 插入消息群组之间，不进入 `ChatMessage[]`。
 */
export interface ChatRenderHandoffEventGroup {
  kind: 'handoff-event';
  /** 与消息组同一时间轴，用于按位置排序。 */
  createdAt: number;
  key: string;
  event: ChatHandoffEvent;
}

export type ChatRenderGroup =
  | ChatRenderMessageGroup
  | ChatRenderNoticeGroup
  | ChatRenderDispatchGroup
  | ChatRenderHandoffEventGroup;

export interface ChatProviderDescriptor {
  id: string;
  name?: string;
  type?: string;
}

export interface InlinePermissionQuickBarPermission {
  requestId: string;
  toolName: string;
  reason: string;
  scope: string;
  riskLevel: string;
  previewAction?: string;
}

interface ChatMessageGroupListProps {
  activeModelId: string;
  activeModelLabel?: string;
  activeProviderId: string;
  bottomRef: React.RefObject<HTMLDivElement | null>;
  /**
   * 消息列表末尾的底部留白高度（默认 CHAT_SCROLL_BOTTOM_SPACER_HEIGHT）。
   *
   * Team 对话流把引导条 / 团队动态作为 afterMessages 挂在消息列表下方，
   * 默认的 80–160px 留白会在最后一条消息与引导条之间留出一段突兀的空白，
   * 因此 team 侧传 0，让尾随内容紧贴最后一条消息。
   */
  bottomSpacerHeight?: number | string;
  currentUserDisplayName?: string;
  currentUserEmail: string;
  groups: ChatRenderGroup[];
  /**
   * 布局「纪元」：宽度相关输入（消息布局 / 可读宽度 / 容器语义）变化时由宿主递增。
   *
   * 虚拟列表的块高签名**不含宽度**（`getGroupLayoutSignature` 只看内容与折叠档），
   * 因此宽度一变，离屏块的高度缓存不会失效——它们没有 DOM 节点，ResizeObserver
   * 也看不到。不主动清就会留下「旧宽度实测 + 新宽度实测」混合算出的偏移表，
   * 表现为滚动到该区域时块重叠或大段空隙，且**只要不重挂载就一直错**。
   *
   * 已挂载块不在此列：它们由 ResizeObserver 实测纠正，清掉反而会让布局退回估高
   * （估高按 90 字符/行算，窄列下会低估约一倍）。
   */
  layoutEpoch?: number;
  /**
   * 一次性「滚动到指定历史消息」请求（`nonce` 变化即视为新请求）。虚拟化下
   * 目标组可能仍在挂载窗口之外——此时调用方的 `scrollIntoView` 会因查不到
   * 节点而静默失效，本组件按目标组偏移先粗滚动一次，把目标带进 overscan 窗口。
   */
  pendingMessageScroll?: { messageId: string; nonce: number } | null;
  pendingPermissions?: InlinePermissionQuickBarPermission[];
  providerCatalog?: ReadonlyMap<string, ChatProviderDescriptor>;
  resolveInlinePermissionActions?: ResolveInlinePermissionActionsFn;
  scrollRegionRef: React.RefObject<HTMLDivElement | null>;
  trailingContent?: React.ReactNode;
  /**
   * 点击子代理通知行时打开对应子会话。
   *
   * **必须由本组件显式透传给 `ChatGroupBlock`**：调用方（`ChatConversationView`）
   * 是用 JSX 展开传进来的，而 JSX 展开不做多余属性检查——props 未声明/未透传时
   * 不会报类型错误，只会让通知行的 `onOpenChild` 恒为 undefined（整行点不动）。
   */
  onOpenSubagentChild?: (childSessionId: string) => void;
}

const DEFAULT_GROUP_HEIGHT = 148;
const OVERSCAN_PX = 720;
/**
 * **组与组之间**的间距。
 *
 * 虚拟化后每个块是 `position: absolute`，块与块之间没有文档流——父容器的
 * flex `gap` 对绝对定位子项完全失效。而「非虚拟化」路径（<32 组）的组间距
 * 正是由 `ChatConversationView` / `TeamConversationLayout` 的
 * `contentColumnStyle.gap` 提供的，因此这里必须补上同一个值，否则同一个
 * 会话会因为消息条数多寡呈现两种节奏（长会话松、短会话紧）。
 *
 * 改它必须同步那两个 `contentColumnStyle` 的 gap（当前非紧凑 0.5rem = 8px）。
 * 注意那个 gap 只是组间留白的**一半**，另一半是相邻两行各自的 `padding: 6px 0`。
 */
const GROUP_GAP_PX = 8;
/**
 * **同一组内**相邻虚拟块之间的间距（一个 group 的条目超过
 * `VIRTUAL_BLOCK_ENTRY_LIMIT` 时会被切成多块）。
 *
 * 必须与 `.chat-message-group` 的 `gap` 保持一致（`chat-message.css`，
 * 当前 2px）——视觉上它们本该是同一组的连续内容，分叉就会出现「组内切口」。
 */
const GROUP_INNER_GAP_PX = 2;
const TIME_DIVIDER_HEIGHT_PX = 28;
const VIRTUALIZATION_GROUP_THRESHOLD = 32;
/**
 * 单例 ResizeObserver 的槽位键：每个组件实例各持一份缓存 Map，键只作占位。
 */
const RESIZE_OBSERVER_SLOT = 'viewport';

const FALLBACK_VIEWPORT_HEIGHT = 720;
// Shared bottom-spacer height — see scroll-constants.ts for rationale.
// Importing here means the value is single-sourced; trimming it
// brings the latest message closer to the composer everywhere.

export function ChatMessageGroupList({
  activeModelId,
  activeModelLabel,
  activeProviderId,
  bottomRef,
  bottomSpacerHeight = CHAT_SCROLL_BOTTOM_SPACER_HEIGHT,
  currentUserDisplayName,
  currentUserEmail,
  groups: allGroups,
  layoutEpoch,
  pendingMessageScroll,
  pendingPermissions,
  providerCatalog,
  onOpenSubagentChild,
  resolveInlinePermissionActions,
  scrollRegionRef,
  trailingContent,
}: ChatMessageGroupListProps) {
  const progress = useSubagentProgress();
  const groups = progress
    ? allGroups.filter(
        (group) =>
          group.kind !== 'subagent-notice' ||
          group.notice.source !== 'subagent' ||
          !group.notice.targetSessionId ||
          !progress.knownIds.has(group.notice.targetSessionId) ||
          progress.visibleIds.has(group.notice.targetSessionId),
      )
    : allGroups;
  const shouldVirtualize =
    groups.length >= VIRTUALIZATION_GROUP_THRESHOLD ||
    groups.some(
      (group) => group.kind === 'messages' && group.entries.length > VIRTUAL_BLOCK_ENTRY_LIMIT,
    );
  const activePendingPermissions = pendingPermissions?.filter((p) => p.requestId) ?? [];
  const showQuickBar =
    activePendingPermissions.length > 0 && resolveInlinePermissionActions !== undefined;

  const dividerLabels = useMemo(() => computeDividerLabels(groups), [groups]);

  /**
   * 「简洁」档标记：整条空白的助手消息（纯工具 / 纯思考轮）不渲染行壳，
   * 只留零高度锚点。非虚拟化分支与虚拟化分支共用同一个判定来源。
   */
  const hideBlankEntries = useDisplayPreferencesStore((s) => s.executionTraceMode) === 'minimal';

  /**
   * 「仅最新一条消息展示统计信息」的判定基准：倒序找最后一个 assistant 组里
   * 最后一条**真正的回复**（同一组内可能有多条消息，只有末尾那条是最新）。
   *
   * 必须跳过 assistant 事件卡（权限 / 工具结果 / 压缩 / 审计）：它们不是回复正文，
   * 一旦夺走「最新」身份，真正的回复就会被当成历史折叠（高度骤降 ⇒ 滚动钳位 ⇒ 视口
   * 停在历史位置、跟随挂起）。判定单一来源：`isAssistantReplyMessage`。
   *
   * 在列表顶层算一次而不是在每行内算：虚拟化与非虚拟化两条分支共用同一结果，
   * MessageRow 也不必再订阅列表结构。groups 引用变化才重算，倒序扫描通常
   * 第一步即命中，成本可忽略。
   */
  const latestAssistantMessageId = useMemo(() => {
    for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
      const group = groups[groupIndex];
      if (!group || group.kind !== 'messages' || group.role !== 'assistant') continue;
      for (let entryIndex = group.entries.length - 1; entryIndex >= 0; entryIndex -= 1) {
        const entry = group.entries[entryIndex];
        if (entry && isAssistantReplyMessage(entry.message)) return entry.message.id;
      }
    }
    return null;
  }, [groups]);

  if (!shouldVirtualize) {
    return (
      <>
        {groups.map((group, groupIndex) => (
          <ChatGroupBlock
            key={group.key}
            activeModelId={activeModelId}
            activeModelLabel={activeModelLabel}
            activeProviderId={activeProviderId}
            currentUserDisplayName={currentUserDisplayName}
            currentUserEmail={currentUserEmail}
            group={group}
            hideBlankEntries={hideBlankEntries}
            latestAssistantMessageId={latestAssistantMessageId}
            providerCatalog={providerCatalog}
            timeDividerLabel={dividerLabels[groupIndex] ?? null}
            {...(onOpenSubagentChild ? { onOpenSubagentChild } : {})}
          />
        ))}
        {showQuickBar && (
          <InlinePermissionQuickBar
            permissions={activePendingPermissions}
            resolveActions={resolveInlinePermissionActions}
          />
        )}
        {trailingContent}
        <div ref={bottomRef} style={{ height: bottomSpacerHeight, flexShrink: 0 }} />
      </>
    );
  }

  return (
    <VirtualizedChatGroupViewport
      activeModelId={activeModelId}
      activeModelLabel={activeModelLabel}
      activeProviderId={activeProviderId}
      bottomRef={bottomRef}
      bottomSpacerHeight={bottomSpacerHeight}
      currentUserDisplayName={currentUserDisplayName}
      currentUserEmail={currentUserEmail}
      dividerLabels={dividerLabels}
      groups={groups}
      layoutEpoch={layoutEpoch}
      latestAssistantMessageId={latestAssistantMessageId}
      pendingMessageScroll={pendingMessageScroll}
      pendingPermissions={activePendingPermissions}
      providerCatalog={providerCatalog}
      resolveInlinePermissionActions={showQuickBar ? resolveInlinePermissionActions : undefined}
      scrollRegionRef={scrollRegionRef}
      trailingContent={trailingContent}
      {...(onOpenSubagentChild ? { onOpenSubagentChild } : {})}
    />
  );
}

function computeDividerLabels(groups: ChatRenderGroup[]): Array<string | null> {
  const now = Date.now();
  const labels: Array<string | null> = [];
  let previousTs: number | null = null;

  for (const group of groups) {
    const ts = readGroupTimestamp(group);
    const decision = decideTimeDivider(ts, previousTs, now);
    labels.push(decision.show ? decision.label : null);
    if (ts != null && Number.isFinite(ts)) {
      previousTs = ts;
    }
  }

  return labels;
}

function readGroupTimestamp(group: ChatRenderGroup): number | null {
  if (
    group.kind === 'subagent-notice' ||
    group.kind === 'dispatch-card' ||
    group.kind === 'handoff-event'
  ) {
    return group.createdAt;
  }
  const first = group.entries[0]?.message;
  if (!first) return null;
  const raw = first.createdAt;
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  // createdAt may also arrive as ISO string from older payloads.
  const parsed = Date.parse(raw as unknown as string);
  return Number.isFinite(parsed) ? parsed : null;
}

function VirtualizedChatGroupViewport({
  activeModelId,
  activeModelLabel,
  activeProviderId,
  bottomRef,
  bottomSpacerHeight = CHAT_SCROLL_BOTTOM_SPACER_HEIGHT,
  currentUserDisplayName,
  currentUserEmail,
  dividerLabels,
  groups,
  layoutEpoch,
  latestAssistantMessageId,
  pendingMessageScroll,
  pendingPermissions,
  providerCatalog,
  resolveInlinePermissionActions,
  scrollRegionRef,
  trailingContent,
  onOpenSubagentChild,
}: ChatMessageGroupListProps & {
  dividerLabels: Array<string | null>;
  latestAssistantMessageId: string | null;
}) {
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT);
  const [scrollTop, setScrollTop] = useState(0);
  /**
   * 估高用的「过程段是否折叠」。
   *
   * 订阅而不是 `getState()`：设置里切换档位时必须重算全表估高与签名，否则
   * 旧估高会一直用到该组被重新挂载（虚拟列表会先跳一下再由 ResizeObserver 纠正）。
   * 历史消息的 `turnActive` 恒为 false（刷新后没有活跃请求），因此「回答完成后
   * 折叠」在这一层等价于「折叠」；流式中的那条气泡不进本估高路径。
   */
  const executionTraceMode = useDisplayPreferencesStore((s) => s.executionTraceMode);
  const collapseProcess = executionTraceMode !== 'never-collapse';
  /**
   * 「简洁」档标记：整条空白的助手消息（纯工具 / 纯思考轮）不渲染行壳。
   * 传入渲染层（ChatGroupBlock）与估高层（estimateGroupHeight）必须是同一个值，
   * 否则虚拟列表会按「行壳还在」估高，留出一段没有内容的空白。
   */
  const hideBlankEntries = executionTraceMode === 'minimal';
  const [measuredVersion, setMeasuredVersion] = useState(0);
  // 测量容器仅在 ref 提交回调、ResizeObserver 或 effect 中写入；渲染期只读。
  // 新布局和 ref 回调表在 useMemo 内局部分配，不改写已发布的 state 缓存。
  const [groupHeightsCache] = useState(() => new Map<string, number>());
  const [groupSignaturesCache] = useState(() => new Map<string, string>());
  const groupContentMetricsRef = useRef(new Map<string, GroupContentMetrics>());
  const [nodeCache] = useState(() => new Map<string, HTMLDivElement>());
  const [resizeObserverCache] = useState(() => new Map<string, ResizeObserver>());
  const [committedBlocks, setCommittedBlocks] = useState<{
    groups: ChatRenderGroup[];
    blocks: ChatVirtualBlock[];
  } | null>(null);
  const blocks = useMemo(
    () =>
      committedBlocks?.groups === groups
        ? committedBlocks.blocks
        : buildChatVirtualBlocks(groups, committedBlocks?.blocks),
    [groups, committedBlocks],
  );
  useEffect(() => {
    if (committedBlocks?.groups !== groups) setCommittedBlocks({ groups, blocks });
  }, [groups, blocks, committedBlocks]);

  const { layout, blockExtras } = useMemo(() => {
    const nextLayout = new ChatVirtualLayout();
    const extras = new Map<string, number>();
    // 纯锚点块（合并段尾条 / 空白消息）渲染高度为 0：它自己不吃块间 gap（否则每个
    // 尾条块都会白占 2px），组间 gap 由它前面最后一个可见块补上（见 resolveVirtualBlockGaps）。
    const anchorOnlyBlocks = blocks.map(
      (block) => hideBlankEntries && isAnchorOnlyBlock(block, groups),
    );
    const blockGaps = resolveVirtualBlockGaps(blocks, anchorOnlyBlocks);
    nextLayout.reconcile(
      blocks.map((block) => block.key),
      (index) => {
        const { group, key, entryOffset, groupIndex } = blocks[index]!;
        const gap = blockGaps[index] ?? 0;
        extras.set(key, gap);
        return (
          resolveGroupHeight({
            estimateHeight:
              estimateGroupHeight(group, collapseProcess, hideBlankEntries, {
                fullGroup: groups[groupIndex] ?? group,
                entryOffset,
              }) + (entryOffset === 0 && dividerLabels[groupIndex] ? TIME_DIVIDER_HEIGHT_PX : 0),
            hasObservedNode: nodeCache.has(key),
            measuredHeight: groupHeightsCache.get(key),
            signatureMatches:
              groupSignaturesCache.get(key) ===
              getGroupLayoutSignature(group, collapseProcess, hideBlankEntries),
          }) + gap
        );
      },
    );
    return { layout: nextLayout, blockExtras: extras };
  }, [
    blocks,
    collapseProcess,
    groups,
    hideBlankEntries,
    dividerLabels,
    nodeCache,
    groupHeightsCache,
    groupSignaturesCache,
  ]);

  useEffect(() => {
    const scrollRegion = scrollRegionRef.current;
    if (!scrollRegion) {
      return;
    }

    const syncViewport = () => {
      setViewportHeight(scrollRegion.clientHeight || FALLBACK_VIEWPORT_HEIGHT);
      setScrollTop(scrollRegion.scrollTop);
    };

    const handleScroll = () => {
      setScrollTop(scrollRegion.scrollTop);
      setViewportHeight(scrollRegion.clientHeight || FALLBACK_VIEWPORT_HEIGHT);
    };

    syncViewport();
    scrollRegion.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', syncViewport);

    return () => {
      scrollRegion.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', syncViewport);
    };
  }, [scrollRegionRef]);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver((entries) => {
      let changed = false;

      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.virtualGroupKey;
        if (!key) {
          continue;
        }

        const nextHeight = Math.ceil(entry.contentRect.height);
        if (nextHeight > 0 && groupHeightsCache.get(key) !== nextHeight) {
          groupHeightsCache.set(key, nextHeight);
          layout.update(key, nextHeight + (blockExtras.get(key) ?? 0));
          changed = true;
        }
      }

      if (changed) {
        setMeasuredVersion((value) => value + 1);
      }
    });
    // 观察器同样改由 state 缓存承载（而不是 useRef）：交给 `ref=` 的节点回调在提交期
    // 需要它来 observe / unobserve，而编译器把「ref 属性值可达范围内的 ref 读取」判成
    // 渲染期访问 ref，整个组件会因此退出优化。实例生命周期与原来完全一致。
    resizeObserverCache.set(RESIZE_OBSERVER_SLOT, observer);

    for (const element of nodeCache.values()) {
      observer.observe(element);
    }

    return () => {
      observer.disconnect();
      resizeObserverCache.delete(RESIZE_OBSERVER_SLOT);
    };
  }, [layout, blockExtras, groupHeightsCache, resizeObserverCache, nodeCache]);

  useEffect(() => {
    const validKeys = new Set(blocks.map((block) => block.key));
    let changed = false;

    for (const block of blocks) {
      const { group, key } = block;
      const signature = getGroupLayoutSignature(group, collapseProcess, hideBlankEntries);
      const metrics = readGroupContentMetrics(group);
      const previousSignature = groupSignaturesCache.get(key);

      if (previousSignature !== undefined && previousSignature !== signature) {
        const previousMetrics = groupContentMetricsRef.current.get(key);
        const shrank =
          previousMetrics !== undefined && metrics.contentWeight < previousMetrics.contentWeight;
        const statusChanged =
          previousMetrics !== undefined && metrics.statuses !== previousMetrics.statuses;

        // 内容缩水或状态跃迁（流式结束、折叠生效、编辑截断）时旧实测可能偏大，必须丢弃重测；
        // 仅屏幕内内容增长时保留旧实测并由 RO 纠正；离屏组必须清掉过期实测，
        // 否则下方签名更新后，下一次布局会误把旧高度当成当前内容的可信实测。
        if (shrank || statusChanged || !nodeCache.has(key)) {
          const measured = Math.ceil(nodeCache.get(key)?.getBoundingClientRect().height ?? 0);
          if (measured > 0) groupHeightsCache.set(key, measured);
          else groupHeightsCache.delete(key);
          const divider =
            block.entryOffset === 0 && dividerLabels[block.groupIndex] ? TIME_DIVIDER_HEIGHT_PX : 0;
          layout.update(
            key,
            (measured ||
              estimateGroupHeight(group, collapseProcess, hideBlankEntries, {
                fullGroup: groups[block.groupIndex] ?? group,
                entryOffset: block.entryOffset,
              }) + divider) + (blockExtras.get(key) ?? 0),
          );
        }
        changed = true;
      }

      groupSignaturesCache.set(key, signature);
      groupContentMetricsRef.current.set(key, metrics);
    }

    for (const key of groupSignaturesCache.keys()) {
      if (!validKeys.has(key)) {
        const element = nodeCache.get(key);
        if (element) resizeObserverCache.get(RESIZE_OBSERVER_SLOT)?.unobserve(element);
        nodeCache.delete(key);
        groupHeightsCache.delete(key);
        groupSignaturesCache.delete(key);
        groupContentMetricsRef.current.delete(key);
      }
    }

    if (changed) {
      setMeasuredVersion((value) => value + 1);
    }
  }, [blocks, layout, blockExtras, collapseProcess, groups, hideBlankEntries]);

  /**
   * 宽度变化后失效离屏块的高度缓存。
   *
   * 为什么不并进上面那个签名 effect：那条路径的判据是「签名失配」，而宽度
   * **不能**进签名——进了会让每次宽度 tick 都对全表做 `getBoundingClientRect`，
   * 60fps 拖拽下必炸。宽度变化只能由宿主显式告知，代价是一次 O(离屏块数)
   * 的估高重算，无强制布局。
   */
  const previousLayoutEpochRef = useRef(layoutEpoch);
  useEffect(() => {
    const previousEpoch = previousLayoutEpochRef.current;
    previousLayoutEpochRef.current = layoutEpoch;
    // 首次挂载 / 宿主未提供纪元：没有「旧宽度下的实测」要清。
    if (previousEpoch === undefined || previousEpoch === layoutEpoch) return;

    for (const block of blocks) {
      const { key, group, entryOffset, groupIndex } = block;
      // 已挂载块交给 ResizeObserver：它们下一帧就有新实测。
      if (nodeCache.has(key)) continue;
      groupHeightsCache.delete(key);
      const divider = entryOffset === 0 && dividerLabels[groupIndex] ? TIME_DIVIDER_HEIGHT_PX : 0;
      layout.update(
        key,
        estimateGroupHeight(group, collapseProcess, hideBlankEntries, {
          fullGroup: groups[groupIndex] ?? group,
          entryOffset,
        }) +
          divider +
          (blockExtras.get(key) ?? 0),
      );
    }

    setMeasuredVersion((value) => value + 1);
  }, [
    layoutEpoch,
    blocks,
    layout,
    blockExtras,
    collapseProcess,
    groups,
    hideBlankEntries,
    dividerLabels,
    groupHeightsCache,
    nodeCache,
  ]);

  // 实测只更新对应块的前缀和；滚动时不再遍历全表或解析消息内容。
  const layoutView = useMemo(() => layout.readView(measuredVersion), [layout, measuredVersion]);
  const visibleRange = {
    startIndex: Math.max(0, layoutView.lowerBound(Math.max(0, scrollTop - OVERSCAN_PX)) - 1),
    endIndex: Math.min(
      blocks.length,
      layoutView.lowerBound(scrollTop + viewportHeight + OVERSCAN_PX) + 2,
    ),
  };

  const measuredNodeCallbacks = useMemo(() => {
    const callbacks = new Map<string, (element: HTMLDivElement | null) => void>();
    for (const { key } of blocks) {
      callbacks.set(key, (element: HTMLDivElement | null) => {
        const previousElement = nodeCache.get(key);
        if (previousElement && previousElement !== element) {
          resizeObserverCache.get(RESIZE_OBSERVER_SLOT)?.unobserve(previousElement);
          nodeCache.delete(key);
        }

        if (!element) {
          return;
        }

        nodeCache.set(key, element);

        // Immediately measure on mount. Relying only on ResizeObserver can leave
        // the first paint on estimate heights — common when a long history jumps
        // to the bottom and the top-of-list groups briefly enter the overscan
        // window before true heights are known. That mismatch is the main cause
        // of the occasional "first message is scrambled until refresh" bug.
        const measuredHeight = Math.ceil(element.getBoundingClientRect().height);
        if (measuredHeight > 0 && groupHeightsCache.get(key) !== measuredHeight) {
          groupHeightsCache.set(key, measuredHeight);
          layout.update(key, measuredHeight + (blockExtras.get(key) ?? 0));
          setMeasuredVersion((value) => value + 1);
        }

        resizeObserverCache.get(RESIZE_OBSERVER_SLOT)?.observe(element);
      });
    }
    return callbacks;
  }, [blocks, nodeCache, groupHeightsCache, resizeObserverCache, layout, blockExtras]);

  const visibleBlocks = blocks.slice(visibleRange.startIndex, visibleRange.endIndex);

  // 一次性「滚动到目标消息」：历史跳转 / 搜索扩窗后，目标组可能仍在挂载窗口
  // 之外（离屏组不渲染节点），调用方的 `scrollIntoView` 会因查不到节点而静默
  // 失效，视口就会停在无关位置。这里按目标组的布局偏移粗滚动一次，把目标带进
  // overscan 窗口；节点挂载后由调用方（jump list / search）精确居中并高亮。
  const handledMessageScrollNonceRef = useRef(0);
  useEffect(() => {
    const request = pendingMessageScroll;
    if (!request || request.nonce === handledMessageScrollNonceRef.current) return;

    const scrollRegion = scrollRegionRef.current;
    if (!scrollRegion || scrollRegion.clientHeight === 0) return;

    const targetIndex = blocks.findIndex(
      ({ group }) =>
        group.kind === 'messages' &&
        group.entries.some((entry) => entry.message.id === request.messageId),
    );
    // 目标还没进入当前渲染窗口（扩窗尚未落地）：保留请求，等下一次渲染再试。
    if (targetIndex < 0) return;

    handledMessageScrollNonceRef.current = request.nonce;

    const targetTop = layout.offset(targetIndex);
    const targetBottom = layout.offset(targetIndex + 1);
    const desiredTop = targetTop + (targetBottom - targetTop) / 2 - scrollRegion.clientHeight / 2;
    const maxTop = Math.max(0, scrollRegion.scrollHeight - scrollRegion.clientHeight);
    // scrollRegion 来自 props 传入的 ref，直接写 scrollTop 会让本组件整体退出
    // React Compiler 优化，故走收敛函数（见 utils/dom/scroll.ts）。
    const nextTop = Math.max(0, Math.min(desiredTop, maxTop));
    setElementScrollTop(scrollRegion, nextTop);
    setScrollTop(nextTop);
  }, [blocks, layout, pendingMessageScroll, scrollRegionRef]);

  return (
    <>
      <div
        data-testid="chat-virtualized-group-list"
        style={{
          position: 'relative',
          minHeight: layoutView.totalHeight,
        }}
      >
        {visibleBlocks.map((block, index) => {
          const actualIndex = visibleRange.startIndex + index;
          const { group, key, entryOffset, groupIndex } = block;

          return (
            <div
              key={key}
              data-virtual-group-key={key}
              ref={measuredNodeCallbacks.get(key)}
              style={{
                position: 'absolute',
                top: layoutView.offset(actualIndex),
                left: 0,
                right: 0,
                // Do not clip content while heights are still settling.
                // Clipping against a stale estimate is what makes the first
                // (and other) messages look scrambled until a full remount.
                overflow: 'visible',
              }}
            >
              <ChatGroupBlock
                activeModelId={activeModelId}
                activeModelLabel={activeModelLabel}
                activeProviderId={activeProviderId}
                currentUserDisplayName={currentUserDisplayName}
                currentUserEmail={currentUserEmail}
                group={group}
                hideBlankEntries={hideBlankEntries}
                // 过程段必须跨虚拟块连续：计划按**整组**算（见 ChatGroupBlock 的
                // `minimalProcessPlan` 注释），块内用 entryOffset 取绝对下标。
                minimalProcessPlan={
                  hideBlankEntries
                    ? readMinimalProcessPlan(groups[groupIndex] ?? group)
                    : EMPTY_MINIMAL_PROCESS_PLAN
                }
                latestAssistantMessageId={latestAssistantMessageId}
                providerCatalog={providerCatalog}
                entryOffset={entryOffset}
                timeDividerLabel={entryOffset === 0 ? (dividerLabels[groupIndex] ?? null) : null}
                {...(onOpenSubagentChild ? { onOpenSubagentChild } : {})}
              />
            </div>
          );
        })}
      </div>
      {pendingPermissions && pendingPermissions.length > 0 && resolveInlinePermissionActions && (
        <InlinePermissionQuickBar
          permissions={pendingPermissions}
          resolveActions={resolveInlinePermissionActions}
        />
      )}
      {trailingContent}
      <div ref={bottomRef} style={{ height: bottomSpacerHeight, flexShrink: 0 }} />
    </>
  );
}

/**
 * 子代理结果卡片正文的渲染器：注入给 shared-ui 的 `SubagentNoticeRow`，
 * 让 `answer` / `raw` 正文按 Markdown 渲染（`<results>` 分节已在通知侧解析，
 * 这里渲染的是纯正文）。模块级函数引用天然稳定，不破坏结果卡片的 memo。
 */
function renderSubagentResultBody(markdown: string): React.ReactNode {
  return <MarkdownMessageContent content={markdown} />;
}

/**
 * 跨消息工具合并计划：连续纯工具轮折叠成一颗 pill。
 *
 * `groups` 以**段首** entry 索引为键；`tailIndexes` 是段内除首条外的所有索引，
 * 渲染层把它们换成零高度锚点（保留 `data-message-id`，不占布局）。
 */
interface CrossMessageToolPlan {
  groups: ReadonlyMap<number, CrossMessageToolGroup>;
  tailIndexes: ReadonlySet<number>;
  /** tail 索引 → 段首索引（渲染时用于给锚点标出所属段）。 */
  headByTail: ReadonlyMap<number, number>;
}

const EMPTY_CROSS_MESSAGE_PLAN: CrossMessageToolPlan = {
  groups: new Map(),
  tailIndexes: new Set(),
  headByTail: new Map(),
};

/**
 * 组对象与消息对象在发布后都是不可变的（entries 不原地修改），按引用缓存安全，
 * 且渲染层与 `estimateGroupHeight` 共用同一份结果，命中率接近 100%。
 */
const crossMessageToolPlanCache = new WeakMap<ChatRenderGroup, CrossMessageToolPlan>();

/**
 * 「简洁」档的跨消息过程合并计划（按 group 引用缓存，与
 * `crossMessageToolPlanCache` 同一策略：组对象发布后不可变，命中率接近 100%）。
 *
 * 只在「简洁」档消费：其余档位的过程段是**按消息**折叠的（`collapse-always` 等），
 * 跨消息并段会改变它们既有的观感。
 */
const minimalProcessPlanCache = new WeakMap<ChatRenderGroup, MinimalProcessPlan>();

function readMinimalProcessPlan(group: ChatRenderGroup): MinimalProcessPlan {
  if (group.kind !== 'messages') return EMPTY_MINIMAL_PROCESS_PLAN;
  const cached = minimalProcessPlanCache.get(group);
  if (cached !== undefined) return cached;
  const plan = detectMinimalProcessRuns(group.entries.map((entry) => entry.message));
  minimalProcessPlanCache.set(group, plan);
  return plan;
}

function readCrossMessageToolPlan(group: ChatRenderGroup): CrossMessageToolPlan {
  if (group.kind !== 'messages') return EMPTY_CROSS_MESSAGE_PLAN;

  const cached = crossMessageToolPlanCache.get(group);
  if (cached !== undefined) return cached;

  const groups = detectCrossMessageToolGroups(group.entries.map((entry) => entry.message));
  const tailIndexes = new Set<number>();
  const headByTail = new Map<number, number>();
  for (const [headIndex, merged] of groups) {
    // 首条保留完整 MessageRow（承载合并 pill），其余收成锚点。
    for (let index = 1; index < merged.indices.length; index += 1) {
      const tailIndex = merged.indices[index]!;
      tailIndexes.add(tailIndex);
      headByTail.set(tailIndex, headIndex);
    }
  }

  const plan: CrossMessageToolPlan = { groups, tailIndexes, headByTail };
  crossMessageToolPlanCache.set(group, plan);
  return plan;
}

/**
 * 合并段的渲染入口：复用 `GroupedToolCallPill`，把整段的工具调用合成一颗。
 * `groupKey` 决定文案桶（bash → 「运行了 N 次命令」），与单条消息内的分组同源。
 */
function MergedCrossMessageToolPill({ group }: { group: CrossMessageToolGroup }) {
  return (
    <GroupedToolCallPill
      groupKey={group.groupKey}
      toolName={group.toolName}
      calls={[...group.toolCalls]}
    />
  );
}

/**
 * 被折叠进合并 pill 的后续消息：只保留定位锚点，不占布局。
 *
 * **不能用「不渲染」代替**：`data-message-id` 被搜索浮层、右栏「跳到该消息」、
 * 滚动锚点恢复三处依赖，缺节点会让跳转静默失效。零高度元素能被
 * `querySelector` 命中；`captureScrollAnchor` / `restoreScrollAnchor` 对
 * `height === 0` 的锚点本来就走「距底部距离不变」回退，因此不会错乱。
 */
function MergedToolAnchor({
  messageId,
  headMessageId,
}: {
  messageId: string;
  headMessageId: string;
}) {
  return (
    <div
      data-message-id={messageId}
      data-merged-into={headMessageId}
      aria-hidden="true"
      style={{ height: 0, overflow: 'hidden' }}
    />
  );
}

/**
 * 「简洁」档下整条空白消息的零高度锚点。
 *
 * 与 `MergedToolAnchor` 同一条契约：`data-message-id` 必须仍可被
 * `querySelector('[data-message-id="..."]')` 命中（搜索浮层 / 右栏跳转 / 滚动锚点
 * 三处依赖），但行壳（头像列、消息头、hover 复制按钮、padding）不占布局——
 * 空白行正是「简洁档什么都看不见」缺陷的载体。
 */
function BlankContentAnchor({ messageId }: { messageId: string }) {
  return (
    <div
      data-message-id={messageId}
      data-blank-in-minimal="true"
      aria-hidden="true"
      style={{ height: 0, overflow: 'hidden' }}
    />
  );
}

/**
 * 「简洁」档的整条空白判定（按消息引用缓存；消息对象发布后不可变，
 * 与 `crossMessageToolPlanCache` 同一策略）。返回 `undefined` 表示
 * 非「简洁」档、不参与判定（调用方照常渲染整行）。
 */
const blankInMinimalCache = new WeakMap<ChatRenderEntry['message'], boolean>();

function isBlankInMinimalCached(message: ChatRenderEntry['message']): boolean {
  const cached = blankInMinimalCache.get(message);
  if (cached !== undefined) return cached;
  const blank = isBlankAssistantContentInMinimalMode(message);
  blankInMinimalCache.set(message, blank);
  return blank;
}

/**
 * 该虚拟块是否**整块都是零高度锚点**（合并段尾条 / 「简洁」档空白消息）。
 *
 * 虚拟分块按条数切（8 条一块），合并后一个长回合的尾条很容易被切成一整块。
 * 这种块渲染高度是 0，但布局层若仍按「块」算 gap，每块都会白占 2px 的块内
 * gap，且组间 gap 会被算在错误的块上。调用方据此让锚点块不占 gap、并让前一个
 * 可见块直接按**下一个可见块**决定内/间间距（见 `layout` 的 gap 计算）。
 *
 * 判定必须与渲染层同源：尾条（`minimalPlan.headByTail`）与空白消息
 * （`isBlankInMinimalCached`）都是零高度锚点，其余任何条目都是可见行。
 */
function isAnchorOnlyBlock(block: ChatVirtualBlock, groups: readonly ChatRenderGroup[]): boolean {
  const { group, entryOffset, groupIndex } = block;
  if (group.kind !== 'messages') return false;
  const fullGroup = groups[groupIndex] ?? group;
  const minimalPlan = readMinimalProcessPlan(fullGroup);
  for (let entryIndex = 0; entryIndex < group.entries.length; entryIndex += 1) {
    const absoluteIndex = entryOffset + entryIndex;
    if (minimalPlan.headByTail.has(absoluteIndex)) continue;
    if (minimalPlan.runs.has(absoluteIndex)) return false;
    const entry = group.entries[entryIndex];
    if (!entry) continue;
    if (isBlankInMinimalCached(entry.message)) continue;
    return false;
  }
  return true;
}

/**
 * 每个虚拟块**后面**要补的间距（px）。
 *
 * 常规情形与老规则等价：块内还有同组的下一块 → `GROUP_INNER_GAP_PX`；到了组尾
 * → `GROUP_GAP_PX`；整张表最后一块 → 0。
 *
 * 纯锚点块（`anchorOnlyBlocks[i]`）自身高度为 0：它**不占 gap**，而它前面那个可见块
 * 要跳过它们，直接看**下一个可见块**来决定补组内还是组间间距 —— 否则「12 轮合并成
 * 1 行」的组会被虚拟分块切成 [可见块][纯尾条块]，中间白多出 2px 的块内 gap
 * （现场：「合并后中间空一截」的残余部分）。
 */
export function resolveVirtualBlockGaps(
  blocks: readonly ChatVirtualBlock[],
  anchorOnlyBlocks: readonly boolean[],
): number[] {
  const gaps: number[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block) {
      gaps.push(0);
      continue;
    }
    if (index >= blocks.length - 1 || anchorOnlyBlocks[index] === true) {
      gaps.push(0);
      continue;
    }
    // 跳过尾部的纯锚点块，找下一个**可见**块决定这是组内间距还是组间间距。
    let nextIndex = index + 1;
    while (nextIndex < blocks.length && anchorOnlyBlocks[nextIndex] === true) nextIndex += 1;
    const nextBlock = blocks[nextIndex];
    if (!nextBlock) {
      gaps.push(0);
      continue;
    }
    gaps.push(nextBlock.groupIndex === block.groupIndex ? GROUP_INNER_GAP_PX : GROUP_GAP_PX);
  }
  return gaps;
}

const ChatGroupBlock = React.memo(function ChatGroupBlock({
  activeModelId,
  activeModelLabel,
  activeProviderId,
  currentUserDisplayName,
  currentUserEmail,
  group,
  hideBlankEntries = false,
  minimalProcessPlan,
  latestAssistantMessageId,
  onOpenSubagentChild,
  providerCatalog,
  timeDividerLabel,
  entryOffset = 0,
}: {
  entryOffset?: number;
  activeModelId: string;
  activeModelLabel?: string;
  activeProviderId: string;
  currentUserDisplayName?: string;
  currentUserEmail: string;
  group: ChatRenderGroup;
  /**
   * 「简洁」档标记：整条空白的助手消息（纯工具 / 纯思考轮）不渲染行壳，
   * 只留零高度锚点。非「简洁」档恒为 false（其余档位过程段始终可见）。
   */
  hideBlankEntries?: boolean;
  /**
   * 「简洁」档的跨消息过程段合并计划。
   *
   * 虚拟分块（每块最多 `VIRTUAL_BLOCK_ENTRY_LIMIT` 条）会把一个组切成多个
   * `ChatGroupBlock`，而过程段必须**跨块**连续——不传时本组件只能看到自己这一块
   * 的 entries，12 轮的长回合会被切在块边界上（8 轮 + 4 轮两行）。列表层按整组
   * 算好计划传进来，块内用 `entryOffset + entryIndex` 取绝对下标。
   */
  minimalProcessPlan?: MinimalProcessPlan;
  /** 当前会话最新一条 assistant 消息的 id；未传时所有消息都视为最新。 */
  latestAssistantMessageId?: string | null;
  /** 点击子代理通知时打开对应子会话；未传入时通知行不可点击。 */
  onOpenSubagentChild?: (childSessionId: string) => void;
  providerCatalog?: ReadonlyMap<string, ChatProviderDescriptor>;
  timeDividerLabel?: string | null;
}) {
  if (group.kind === 'subagent-notice') {
    return (
      <div
        className="chat-message-group"
        data-chat-group-root="true"
        data-group-key={group.key}
        data-role="synthetic"
      >
        {timeDividerLabel ? <TimeDividerRow label={timeDividerLabel} /> : null}
        {/* 通知行复用消息行的列结构（占位头像 + 同一条 flex gap），
            保证通知文本与相邻消息的**内容列**左对齐；窄屏下 gap 收窄也自动跟随，
            避免再写死一个 40px 缩进。 */}
        <div className="chat-message-row chat-message-row--notice" data-role="synthetic">
          <div className="chat-message-avatar-frame" aria-hidden="true">
            <div className="chat-message-avatar-spacer" />
          </div>
          <div className="chat-message-main">
            <SubagentNoticeRow
              notice={group.notice}
              renderBody={renderSubagentResultBody}
              {...(onOpenSubagentChild ? { onOpenChild: onOpenSubagentChild } : {})}
            />
          </div>
        </div>
      </div>
    );
  }

  if (group.kind === 'dispatch-card') {
    return (
      <div
        className="chat-message-group"
        data-chat-group-root="true"
        data-group-key={group.key}
        data-role="synthetic"
      >
        {timeDividerLabel ? <TimeDividerRow label={timeDividerLabel} /> : null}
        {/* 与通知行同一套列骨架（占位头像 + 同一条 flex gap）：卡片要和相邻消息的
            **内容列**左对齐，窄屏下 gap 收窄也自动跟随。
            用普通 `chat-message-row` 而不是 `--notice` 修饰符：卡片有自己的纵向
            呼吸（`dispatch-plan` 的边框与内边距），不该继承紧凑通知行的行高约束。 */}
        <div className="chat-message-row" data-role="synthetic">
          <div className="chat-message-avatar-frame" aria-hidden="true">
            <div className="chat-message-avatar-spacer" />
          </div>
          <div className="chat-message-main">
            <DispatchAnchorCard dispatchId={group.dispatchId} itemCount={group.itemCount} />
          </div>
        </div>
      </div>
    );
  }

  if (group.kind === 'handoff-event') {
    return (
      <div
        className="chat-message-group"
        data-chat-group-root="true"
        data-group-key={group.key}
        data-group-kind="handoff-event"
        data-role="synthetic"
      >
        {timeDividerLabel ? <TimeDividerRow label={timeDividerLabel} /> : null}
        {/* 与通知行同一套列骨架（占位头像 + 同一条 flex gap）：交接行要和相邻消息的
         **内容列**左对齐，窄屏下 gap 收窄也自动跟随。 */}
        <div
          className="chat-message-row chat-message-row--notice"
          data-role="synthetic"
          data-handoff-event={group.event.id}
        >
          <div className="chat-message-avatar-frame" aria-hidden="true">
            <div className="chat-message-avatar-spacer" />
          </div>
          <div className="chat-message-main">
            <HandoffEventRow event={group.event} />
          </div>
        </div>
      </div>
    );
  }

  // 连续纯工具轮折叠计划（按 group 引用缓存，见 readCrossMessageToolPlan）。
  // 放在三个 kind 分支之后：非消息组不需要这份计算。
  //
  // 「简洁」档改走**跨消息过程段合并**（`minimalProcessPlan`，见
  // `minimal-process-merge.ts`）：它把连续纯过程轮并成一个可展开的段，比
  // 「合成一颗 pill」多一层展开能力，且能合并混合桶的工具与思考。两套计划互斥——
  // 同一批消息不能既是合并 pill 又是合并段。
  const crossMessageToolPlan = hideBlankEntries
    ? EMPTY_CROSS_MESSAGE_PLAN
    : readCrossMessageToolPlan(group);
  const resolvedMinimalProcessPlan = hideBlankEntries
    ? (minimalProcessPlan ?? readMinimalProcessPlan(group))
    : EMPTY_MINIMAL_PROCESS_PLAN;

  // 「简洁」档下的整条空白消息集合：内容层对这些消息返回 null，行壳也一并省掉
  // （见下方 BlankContentAnchor），组头与组级动作转移到第一个可见条目。
  // mergedGroup.has 的条目渲染的是合并 pill（可见），不参与判定。
  const blankEntryIndexes = hideBlankEntries
    ? new Set(
        group.entries
          .map((entry, index) => ({
            index,
            blank: !crossMessageToolPlan.groups.has(index) && isBlankInMinimalCached(entry.message),
          }))
          .filter((item) => item.blank)
          .map((item) => item.index),
      )
    : null;
  const firstVisibleEntryIndex = blankEntryIndexes
    ? group.entries.findIndex((_, index) => !blankEntryIndexes.has(index))
    : 0;

  return (
    <div
      className="chat-message-group"
      data-chat-group-root="true"
      data-group-key={group.key}
      data-role={group.role}
    >
      {timeDividerLabel ? <TimeDividerRow label={timeDividerLabel} /> : null}
      {group.entries.map((entry, entryIndex) => {
        const resolvedProviderId = entry.message.providerId?.trim() || activeProviderId;
        const resolvedProvider = resolvedProviderId
          ? providerCatalog?.get(resolvedProviderId)
          : undefined;

        // 「简洁」档的跨消息过程段：段首那条渲染合并后的过程段（`mergedMessage`
        // 是渲染用派生对象），段内其余换成零高度锚点。计划下标按**整组**算，
        // 块内要加上 `entryOffset`（虚拟分块会把长回合切成多块）。
        const absoluteIndex = entryOffset + entryIndex;
        const minimalRun = resolvedMinimalProcessPlan.runs.get(absoluteIndex);
        const minimalHeadIndex = resolvedMinimalProcessPlan.headByTail.get(absoluteIndex);
        if (minimalHeadIndex !== undefined) {
          return (
            <MergedToolAnchor
              key={entry.message.id}
              messageId={entry.message.id}
              headMessageId={
                resolvedMinimalProcessPlan.runs.get(minimalHeadIndex)?.mergedMessage.id ?? ''
              }
            />
          );
        }

        // 合并段含流式消息时，段首行要接管它的「实时」身份：
        // - 渲染闭包换成流式那条的（`streaming: true` → 思考「进行中」/ 未结束状态）；
        // - actions（停止生成）、usageDetails（本轮统计）、isLatestMessage（meta 行）
        //   都来自流式那条——它成了零高度锚点，自己的 MessageRow 不再渲染。
        const streamingEntry =
          minimalRun?.streamingIndex !== undefined
            ? group.entries[minimalRun.streamingIndex - entryOffset]
            : undefined;

        // 连续纯工具轮折叠：段首那条承载合并 pill，段内其余换成零高度锚点。
        // 判据与缓存见 `readCrossMessageToolPlan`（纯只读派生，不写回消息）。
        const mergedGroup = crossMessageToolPlan.groups.get(entryIndex);
        const headIndex = crossMessageToolPlan.headByTail.get(entryIndex);
        if (mergedGroup === undefined && headIndex !== undefined) {
          return (
            <MergedToolAnchor
              key={entry.message.id}
              messageId={entry.message.id}
              headMessageId={group.entries[headIndex]?.message.id ?? ''}
            />
          );
        }

        // 「简洁」档的整条空白消息：内容层已经返回 null，这里再把行壳
        // （头像列 / 消息头 / hover 复制按钮 / padding）一并省掉——空白行
        // 连成一片就是用户报告的「简洁档什么都看不见」。判据见
        // `blank-assistant-content.ts`（与渲染层共用同一套原语，保守取向）。
        // 注意：合并段首条渲染的是 pill（不是空白），必须排除在判定之外。
        if (
          hideBlankEntries &&
          mergedGroup === undefined &&
          isBlankInMinimalCached(entry.message)
        ) {
          return <BlankContentAnchor key={entry.message.id} messageId={entry.message.id} />;
        }

        return (
          <MessageRow
            key={entry.message.id}
            message={minimalRun ? minimalRun.mergedMessage : entry.message}
            providerId={resolvedProviderId}
            providerName={resolvedProvider?.name}
            providerType={resolvedProvider?.type}
            modelId={entry.message.model?.trim() || activeModelLabel || activeModelId}
            email={currentUserEmail}
            currentUserDisplayName={currentUserDisplayName}
            actions={
              streamingEntry
                ? (streamingEntry.actions ?? entry.actions)
                : entryOffset + entryIndex === firstVisibleEntryIndex
                  ? (group.actions ?? entry.actions)
                  : entry.actions
            }
            groupedWithPrevious={
              entryOffset + entryIndex > 0 && entryOffset + entryIndex !== firstVisibleEntryIndex
            }
            identityOverride={entry.identityOverride}
            presentationMode={entry.presentationMode ?? 'chat'}
            renderContent={
              mergedGroup
                ? () => <MergedCrossMessageToolPill group={mergedGroup} />
                : (streamingEntry?.renderContent ?? entry.renderContent)
            }
            sharedUiThemeVars={sharedUiThemeVars}
            usageDetails={streamingEntry?.usageDetails ?? entry.usageDetails}
            isLatestMessage={
              latestAssistantMessageId === undefined
                ? undefined
                : (streamingEntry?.message.id ?? entry.message.id) === latestAssistantMessageId
            }
          />
        );
      })}
    </div>
  );
});

function TimeDividerRow({ label }: { label: string }) {
  return (
    <div className="chat-time-divider" aria-hidden="true">
      <span className="chat-time-divider-line" />
      <span className="chat-time-divider-label">{label}</span>
      <span className="chat-time-divider-line" />
    </div>
  );
}

// 分组布局高度的解析输入：由布局 useMemo 组装，纯函数便于单测。
export interface ResolveGroupHeightInput {
  /** 该组当前是否有已挂载并纳入 ResizeObserver 观测的 DOM 节点。 */
  hasObservedNode: boolean;
  /** 当前内容签名是否与上一次一致（一致说明实测高度仍然可信）。 */
  signatureMatches: boolean;
  /** 上一次的实测高度，可能不存在。 */
  measuredHeight: number | undefined;
  /** 封顶估算高度，仅在实测不可信时使用。 */
  estimateHeight: number;
}

export function resolveGroupHeight(input: ResolveGroupHeightInput): number {
  const { estimateHeight, hasObservedNode, measuredHeight, signatureMatches } = input;

  if (signatureMatches) {
    return measuredHeight ?? estimateHeight;
  }

  // 签名不一致但该组当前有已挂载、被 RO 观测的节点时，仍然沿用上一次实测高度：
  // 屏幕内的组永远有 DOM，ResizeObserver 会在任何真实尺寸变化时纠正它；
  // 若此时退回封顶估算，后续所有组的偏移都会整体上移并发生重叠。
  // 离屏组（无节点）仍然走签名门禁，因为其实测高度可能已经过期。
  if (hasObservedNode && measuredHeight !== undefined) {
    return measuredHeight;
  }

  return estimateHeight;
}

interface GroupContentMetrics {
  contentWeight: number;
  statuses: string;
}

/**
 * 组布局签名 / 内容度量 / 单条消息高度估算的弱缓存。
 *
 * 虚拟化列表每帧都要为**全表**重算这三样（`layout` 与 `visibleRange` 各一遍，加上
 * 同步签名的 effect），而组对象与消息对象在发布后都是不可变的（entries 不原地修改，
 * 消息更新走新对象），按引用缓存安全且命中率接近 100%。
 *
 * 实测背景：`estimateGroupHeight` 内部会对每条消息调用 `readAssistantTracePayload`
 * （带 parts 的消息要重建 trace、无 parts 的老消息要 `JSON.parse` 整段 content），
 * 原实现每帧两次全表执行——长会话 + 工具输出多时，这是纯浪费的每帧线性成本。
 */
const groupContentMetricsCache = new WeakMap<ChatRenderGroup, GroupContentMetrics>();
const groupLayoutSignatureCache = new WeakMap<ChatRenderGroup, string>();
/**
 * 估高缓存。
 *
 * **必须把 `collapseProcess` 存进去**：设置里切「完全不折叠 ↔ 任何折叠档」时，
 * 同一条消息的估高会差「N 张工具卡」的体量，而 `message` 对象引用不变——
 * 只按消息缓存会让切换后的首帧继续用旧估高（虚拟列表跳一下再由 ResizeObserver 纠正）。
 */
const messageHeightEstimateCache = new WeakMap<
  ChatRenderEntry['message'],
  { collapseProcess: boolean; height: number }
>();

function readGroupContentMetrics(group: ChatRenderGroup): GroupContentMetrics {
  const cached = groupContentMetricsCache.get(group);
  if (cached !== undefined) {
    return cached;
  }

  let metrics: GroupContentMetrics;
  if (group.kind === 'subagent-notice') {
    // 通知行是固定高度的单行，内容权重只用于高度估算的兜底。
    metrics = { contentWeight: 0, statuses: group.notice.state };
  } else if (group.kind === 'dispatch-card') {
    // 卡片内容由 `DispatchAnchorCard` 自己轮询，本层看不到 item 列表；
    // 只按锚点记录的事项数给一个内容权重兜底（仅影响高度估算）。
    metrics = { contentWeight: group.itemCount * 16, statuses: '' };
  } else if (group.kind === 'handoff-event') {
    const detailLength =
      (group.event.failureReason?.length ?? 0) + (group.event.summary?.length ?? 0);
    metrics = { contentWeight: detailLength, statuses: group.event.state };
  } else {
    let contentWeight = 0;
    const statuses: string[] = [];

    for (const entry of group.entries) {
      const message = entry.message;
      contentWeight += message.content.length;
      contentWeight += (message.parts?.length ?? 0) * 64;
      contentWeight += (message.modifiedFilesSummary?.files.length ?? 0) * 16;
      statuses.push(message.status ?? '');
    }

    metrics = { contentWeight, statuses: statuses.join('|') };
  }

  groupContentMetricsCache.set(group, metrics);
  return metrics;
}

function getGroupLayoutSignature(
  group: ChatRenderGroup,
  collapseProcess: boolean,
  hideBlankEntries = false,
): string {
  // 折叠档位进签名：同一批消息在「完全不折叠 / 任何折叠档」下高度差一个数量级，
  // 不把它算进去会让切换后旧实测 / 旧估算一路沿用。
  // 「简洁」档同样要进签名：它与「回答完成后折叠」的 collapseProcess 同为 true，
  // 但空白消息整条换成零高度锚点，实测高度差一截——不进签名会让切到「简洁」后
  // 离屏块继续沿用旧实测，滚动过去就是一整段空白。
  const modeTag = `${collapseProcess ? ':p1' : ':p0'}${hideBlankEntries ? ':b1' : ':b0'}`;
  const cached = groupLayoutSignatureCache.get(group);
  if (cached !== undefined && cached.startsWith(modeTag)) {
    return cached;
  }

  let signature: string;
  if (group.kind === 'subagent-notice') {
    signature = `notice:${group.notice.id}:${group.notice.state}:${group.notice.description}`;
  } else if (group.kind === 'dispatch-card') {
    // **刻意不含运行状态**：签名一变就会触发虚拟化重算与重排，而状态每 2s
    // 随轮询变化一次。状态只影响卡片内部高度，由 ResizeObserver 实测纠偏；
    // 把它写进签名等于让整个时间线每 2s 重排一次。
    signature = `dispatch:${group.dispatchId}:${group.itemCount}`;
  } else if (group.kind === 'handoff-event') {
    signature = `handoff:${group.event.id}:${group.event.state}:${group.event.failureReason ?? ''}`;
  } else {
    signature = group.entries
      .map((entry) => {
        const message = entry.message;
        return [
          message.id,
          message.status ?? '',
          message.content.length,
          message.parts?.length ?? 0,
          message.modifiedFilesSummary?.files.length ?? 0,
        ].join(':');
      })
      .join('|');
  }

  signature = `${modeTag}:${signature}`;
  groupLayoutSignatureCache.set(group, signature);
  return signature;
}

function estimateMessageContentHeight(
  message: ChatRenderEntry['message'],
  collapseProcess: boolean,
): number {
  const cached = messageHeightEstimateCache.get(message);
  if (cached !== undefined && cached.collapseProcess === collapseProcess) {
    return cached.height;
  }

  let height = 0;
  // Try to parse assistant trace content for a more accurate estimate.
  const trace = readAssistantTracePayload(message);
  if (trace) {
    // Text content
    const textChars = trace.text.length;
    height += Math.min(360, Math.max(48, Math.ceil(textChars / 90) * 18));

    if (collapseProcess) {
      // 折叠态下整段过程收成一行摘要（思考 + 工具 + 事件共用这一个折叠头）。
      const hasProcess =
        (trace.reasoningBlocks?.some((block) => block.trim().length > 0) ?? false) ||
        trace.toolCalls.length > 0;
      if (hasProcess) {
        height += PROCESS_COLLAPSED_ROW_HEIGHT;
      }
    } else {
      // Reasoning blocks — each rendered as a collapsible section
      if (trace.reasoningBlocks) {
        for (const block of trace.reasoningBlocks) {
          height += Math.min(200, Math.max(40, Math.ceil(block.length / 90) * 18));
        }
      }

      // Tool calls — each rendered as a card with header + collapsible body
      if (trace.toolCalls.length > 0) {
        height += trace.toolCalls.length * 120;
      }
    }
  } else {
    // Plain text content
    const contentChars = message.content.length;
    height += Math.min(540, Math.max(64, Math.ceil(contentChars / 90) * 18));
  }

  messageHeightEstimateCache.set(message, { collapseProcess, height });
  return height;
}

/**
 * 合并 pill 折叠态的实际高度：单行（图标 + 文案 + 计数），与
 * `.tool-call-grouped-header` 的 `padding: 2px 0` + `line-height: 1.5` 对齐。
 * 挂载后由 ResizeObserver 实测覆盖，这里只保证首帧估算不把 6 条消息按
 * 「每条 N 个工具 × 120px」算成一座山。
 */
const MERGED_TOOL_PILL_HEIGHT = 24;

/**
 * 执行过程段折叠后的实际高度：一行（`ExecutionTraceSection` 的折叠头，
 * `font-size: 12px` + `padding: 2px 6px` + 图标 12px）。
 * 与 `MERGED_TOOL_PILL_HEIGHT` 同量级；挂载后由 ResizeObserver 实测覆盖。
 */
const PROCESS_COLLAPSED_ROW_HEIGHT = 24;

export function estimateGroupHeight(
  group: ChatRenderGroup,
  collapseProcess: boolean,
  hideBlankEntries = false,
  options?: {
    /** 「简洁」档跨消息过程段合并计划所对应的**整组**（虚拟分块时 group 只是其中一块）。 */
    fullGroup?: ChatRenderGroup;
    /** 本块在整组里的起始下标（虚拟分块）；非分块场景为 0。 */
    entryOffset?: number;
  },
): number {
  if (group.kind === 'subagent-notice') {
    // 单行紧凑通知：行高 16px + 上下各 8px padding + 8px 兜底。
    return 16 + 8 + 8 + 8;
  }

  if (group.kind === 'dispatch-card') {
    // 首帧估高；挂载后由 ResizeObserver 实测覆盖。
    return estimateDispatchCardHeight(group.itemCount);
  }

  if (group.kind === 'handoff-event') {
    // 单行 pill；带原因 / 摘要时多一行（允许换行）。挂载后由 ResizeObserver 实测覆盖。
    const hasDetail = Boolean(group.event.failureReason || group.event.summary);
    return hasDetail ? 52 : 32;
  }

  // 「简洁」档走跨消息过程段合并（与渲染层同源，见 readMinimalProcessPlan）：
  // 非「简洁」档 crossMessageToolPlan 才生效（渲染层同样互斥）。
  const plan = hideBlankEntries ? EMPTY_CROSS_MESSAGE_PLAN : readCrossMessageToolPlan(group);
  const minimalPlan = hideBlankEntries
    ? readMinimalProcessPlan(options?.fullGroup ?? group)
    : EMPTY_MINIMAL_PROCESS_PLAN;
  const entryOffset = options?.entryOffset ?? 0;
  let estimatedContentHeight = 0;
  let extraHeaderHeight = 0;
  let renderedEntryCount = 0;

  for (let entryIndex = 0; entryIndex < group.entries.length; entryIndex++) {
    // 被折叠进合并 pill / 合并过程段的后续消息只渲染零高度锚点，不占布局也不带消息头。
    if (plan.headByTail.has(entryIndex)) continue;
    if (minimalPlan.headByTail.has(entryOffset + entryIndex)) continue;

    const entry = group.entries[entryIndex]!;

    // 「简洁」档的整条空白消息渲染成零高度锚点（BlankContentAnchor），
    // 既不占内容高也不带消息头。必须与渲染层同一个判定（isBlankInMinimalCached
    // 按消息引用缓存），否则估高会为空白行预留 48–540px，虚拟列表首帧就是一整段空白。
    if (hideBlankEntries && !plan.groups.has(entryIndex) && isBlankInMinimalCached(entry.message)) {
      continue;
    }

    if (renderedEntryCount > 0) {
      extraHeaderHeight += 28;
    }
    renderedEntryCount += 1;

    // 合并段首条渲染的是单行 pill / 单行折叠头，而不是它自己那 2 个工具卡。
    estimatedContentHeight += minimalPlan.runs.has(entryOffset + entryIndex)
      ? PROCESS_COLLAPSED_ROW_HEIGHT
      : plan.groups.has(entryIndex)
        ? MERGED_TOOL_PILL_HEIGHT
        : estimateMessageContentHeight(entry.message, collapseProcess);
  }

  // 整块全是零高度锚点（虚拟分块切出来的「纯尾条块」，或整组都是空白消息）：
  // 它渲染出来的高度就是 0，**不能套 DEFAULT_GROUP_HEIGHT** —— 否则块会先占
  // 148px，而实测 0 又被 `nextHeight > 0` 守卫忽略（0 不进缓存），这 148px 会
  // 永久留着。现场就是「合并后中间空一大截」。
  if (renderedEntryCount === 0) return 0;

  return DEFAULT_GROUP_HEIGHT + estimatedContentHeight + extraHeaderHeight;
}
