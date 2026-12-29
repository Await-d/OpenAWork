/**
 * 260515-team-phase-b · T-11
 *
 * /team-events WS 订阅 + TeamEventDispatcher + Zustand stores。
 *
 * 架构：
 *   - `useTeamEventsConnection` hook 管理 WS 连接生命周期
 *   - 收到事件后按 type 分发到 3 个 store：
 *     - useHandoffStore：handoff 状态变化
 *     - useLayerStore：session 树 / 层级关系
 *     - useTeamNotificationStore：toast / badge 计数
 *
 * 这些 store 被 T-12~T-15 的 UI 组件消费。
 */

import { create } from 'zustand';
import {
  cleanUserFacingTaskTitle,
  formatTeamHandoffSummary,
  parseServerTimestamp,
} from '@openAwork/shared';
import { resolveDisplayHandoffLayer, resolveDisplayRoleLayer } from './team-layer-display.js';
import { isHandledReviewDispositionPayload } from '@openAwork/web-client';
import type { RollbackReceipt, TeamRuntimePlanningProgressRecord } from '@openAwork/web-client';
import { useTeamUsageStore, useTeamToolCallStore } from './team-usage.js';
import { applyRollbackReceipt } from './rollback-tombstones.js';
import {
  canonicalClarificationNodeId,
  countActionablePendingClarifications,
  resolveClarificationNodeId,
} from './clarification-identity.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export type HandoffState = 'pending' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled';

export type TeamRoleLayer =
  'user' | 'reception' | 'pm1' | 'pm2' | 'executor' | 'tester' | 'reviewer';

export interface HandoffEvent {
  type: string;
  taskId?: string;
  sessionId?: string;
  layer?: TeamRoleLayer;
  timestamp: number;
  payload: Record<string, unknown>;
}

export interface HandoffEntry {
  id: string;
  state: HandoffState;
  fromRoleLayer: TeamRoleLayer;
  toRoleLayer: TeamRoleLayer;
  fromSessionId?: string;
  toSessionId?: string | null;
  /** 发起本 handoff 的聊天回合键，用于按「本轮」聚合统计、排除历史记录污染。 */
  clientRequestId?: string | null;
  /** 服务端 created_at 解析出的毫秒时间戳（缺失时用 updatedAt 兜底）。 */
  createdAt?: number;
  paused?: boolean;
  sessionId?: string;
  /** 第一次进入 running/claimed 的时间戳（毫秒）。 */
  startedAt?: number;
  /** 进入终态（completed/failed/cancelled）的时间戳（毫秒）。 */
  endedAt?: number;
  /** 失败原因（若已失败）。 */
  failureReason?: string | null;
  /** 当前重试轮次。 */
  retryCount?: number;
  /** 后端判定的可恢复失败标记。 */
  recoverableFailure?: boolean;
  /** 后端判定的「可由用户关闭」标记（不可恢复、且非 PM2 仍在裁决的 executor/reviewer 失败）。 */
  dismissableFailure?: boolean;
  /** PM2 评审处置已被用户确认（redispatch / 退回 PM1 / 接管），该失败项不应再出现在错误简报中。 */
  reviewDispositionHandled?: boolean;
  /** 该 handoff 的请求载荷摘要（来自事件 payload 的意图/下一步文案，可选）。 */
  summary?: string;
  updatedAt: number;
}

export interface LayerNode {
  sessionId: string;
  roleLayer: TeamRoleLayer;
  parentSessionId: string | null;
  state: HandoffState | 'idle';
  rootSessionId?: string;
  personaKey?: string | null;
  displayName?: string | null;
  title?: string;
  /** 细粒度子状态（如 drafting_spec、dispatching、reviewing 等），来自 WS 实时推送 */
  substate?: string | null;
  /** substate 最后更新时间戳，用于单调性守卫 */
  substateUpdatedAt?: number;
  /** 服务端 session 最近活跃时间（running 会话每分钟由心跳推进），用于运行态「最后活动」 */
  updatedAt?: number;
}

export type TeamEventsConnectionState =
  'idle' | 'connecting' | 'connected' | 'offline' | 'reconnecting' | 'stopped';

interface TeamRuntimeSnapshotHandoffRecord {
  claimedAt?: string | null;
  clientRequestId?: string | null;
  completedAt?: string | null;
  createdAt?: string | null;
  dismissableFailure?: boolean;
  failureReason?: string | null;
  fromRoleLayer: string;
  fromSessionId: string;
  id: string;
  /** 后端快照返回的持久化 payload（含 rewrittenIntent/goal 等），用于提取 summary */
  payload?: unknown;
  paused?: boolean;
  recoverableFailure?: boolean;
  retryCount?: number;
  startedAt?: string | null;
  state: string;
  toRoleLayer: string;
  toSessionId: string | null;
  updatedAt: string;
}

function normalizeSnapshotPayload(payload: unknown): Record<string, unknown> | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null;
  }
  return Object.fromEntries(Object.entries(payload));
}

interface TeamRuntimeSnapshotSessionRecord {
  id: string;
  parentSessionId: string | null;
  roleInstance?: {
    rootSessionId: string;
    roleLayer: string;
    personaKey: string | null;
    displayName: string | null;
  };
  roleLayer: string | null;
  stateStatus: string;
  title: string | null;
  updatedAt?: string | null;
}

// ─── Handoff Store ──────────────────────────────────────────────────────────

interface HandoffStoreState {
  handoffs: Map<string, HandoffEntry>;
  applyEvent: (event: HandoffEvent) => void;
  clear: () => void;
  replaceAll: (entries: HandoffEntry[]) => void;
}

/**
 * 从 handoff 事件 payload 中尽力提取一段"请求载荷摘要"用于跨层对话线程展示。
 * 优先级：goal > rewrittenIntent > sourceIntent > recommendedNextStep > summary。
 *
 * 注意：PM2 创建子 handoff 时将 DispatchPackage（含 goal 字段）作为 payload 传入，
 * 因此 goal 必须排在最前，否则所有 PM2→executor/reviewer 的任务都会回退到
 * "层级名 · id短码"的无意义显示。
 */
function extractHandoffSummary(
  payload: unknown,
  layers?: { fromRoleLayer?: string | null; toRoleLayer?: string | null },
): string | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    if (!layers) return undefined;
    return formatTeamHandoffSummary({ ...layers, payload: {} }) ?? undefined;
  }
  const record = payload as Record<string, unknown>;
  const friendly = formatTeamHandoffSummary({
    fromRoleLayer: layers?.fromRoleLayer ?? null,
    toRoleLayer: layers?.toRoleLayer ?? null,
    payload: record,
  });
  if (friendly) return friendly;
  for (const key of ['goal', 'rewrittenIntent', 'sourceIntent', 'recommendedNextStep', 'summary']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return cleanUserFacingTaskTitle(value, 80) || value.trim();
    }
  }
  return undefined;
}
function extractAssignedMemberIdentity(
  payload: Record<string, unknown>,
): { id?: string; personaKey?: string; displayName?: string } | undefined {
  const assignedMember = payload['assignedMember'];
  if (
    typeof assignedMember !== 'object' ||
    assignedMember === null ||
    Array.isArray(assignedMember)
  ) {
    return undefined;
  }
  const record = assignedMember as Record<string, unknown>;
  const id = typeof record['id'] === 'string' && record['id'].trim() ? record['id'].trim() : null;
  const personaKey =
    typeof record['personaKey'] === 'string' && record['personaKey'].trim()
      ? record['personaKey'].trim()
      : null;
  const displayName =
    typeof record['displayName'] === 'string' && record['displayName'].trim()
      ? record['displayName'].trim()
      : null;
  if (!id && !personaKey && !displayName) {
    return undefined;
  }
  return {
    ...(id ? { id } : {}),
    ...(personaKey ? { personaKey } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

export const useHandoffStore = create<HandoffStoreState>((set) => ({
  handoffs: new Map(),
  applyEvent: (event) => {
    if (!event.taskId) return;
    set((state) => {
      const next = new Map(state.handoffs);
      const existing = next.get(event.taskId!) ?? {
        id: event.taskId!,
        state: 'pending' as HandoffState,
        fromRoleLayer: (event.payload['fromRoleLayer'] as TeamRoleLayer) ?? 'reception',
        toRoleLayer: (event.payload['toRoleLayer'] as TeamRoleLayer) ?? 'executor',
        updatedAt: event.timestamp,
      };
      const rawToRoleLayer =
        typeof event.payload['toRoleLayer'] === 'string'
          ? event.payload['toRoleLayer']
          : existing.toRoleLayer;
      const displayToRoleLayer = normalizeTeamRoleLayer(
        resolveDisplayHandoffLayer(rawToRoleLayer, event.payload),
      );

      // #9 事件单调性守卫：WS 投递不保证顺序，断连补发 / 网络抖动都可能让一条
      // **较旧**的事件（timestamp 更小）在较新事件之后到达。若无脑覆盖，会把
      // handoff 从 completed 回退成 running（甚至闪回 pending），让前端进度条
      // 倒退、终态丢失。这里只接受 timestamp >= 已记录 updatedAt 的事件；旧事件
      // 直接丢弃。注意 handoff 可合法地 running→pending（retry/recovery），但
      // 那条 retry 事件带的是**更新**的时间戳，仍会被正常接受，不受影响。
      const isExistingEntry = next.has(event.taskId!);
      if (isExistingEntry && event.timestamp < existing.updatedAt) {
        return state;
      }

      const newState = (event.payload['state'] as HandoffState) ?? existing.state;
      const nextFromSessionId =
        typeof event.payload['fromSessionId'] === 'string' &&
        event.payload['fromSessionId'].length > 0
          ? event.payload['fromSessionId']
          : existing.fromSessionId;
      const nextToSessionId =
        typeof event.payload['toSessionId'] === 'string'
          ? event.payload['toSessionId']
          : event.payload['toSessionId'] === null
            ? null
            : event.sessionId && event.sessionId !== nextFromSessionId
              ? event.sessionId
              : existing.toSessionId;
      const nextPaused =
        typeof event.payload['paused'] === 'boolean' ? event.payload['paused'] : existing.paused;
      const nextFailureReason =
        typeof event.payload['reason'] === 'string'
          ? event.payload['reason']
          : existing.failureReason;
      const nextRetryCount =
        typeof event.payload['retryCount'] === 'number'
          ? event.payload['retryCount']
          : existing.retryCount;
      const nextClientRequestId =
        typeof event.payload['clientRequestId'] === 'string'
          ? event.payload['clientRequestId']
          : event.payload['clientRequestId'] === null
            ? null
            : existing.clientRequestId;
      const payloadCreatedAt =
        typeof event.payload['createdAt'] === 'string'
          ? parseTimestampMs(event.payload['createdAt'])
          : undefined;
      const nextCreatedAt = existing.createdAt ?? payloadCreatedAt ?? event.timestamp;
      const nextRecoverableFailure =
        typeof event.payload['recoverableFailure'] === 'boolean'
          ? event.payload['recoverableFailure']
          : existing.recoverableFailure;
      // dismissableFailure 只随快照下发（事件总线不携带）：事件缺省时保留已水合的值，
      // 仅当事件显式携带 boolean 时才覆盖。
      const nextDismissableFailure =
        typeof event.payload['dismissableFailure'] === 'boolean'
          ? event.payload['dismissableFailure']
          : existing.dismissableFailure;

      // 派生 startedAt：第一次进入 running/claimed 时记录
      const isStartingNow =
        (newState === 'running' || newState === 'claimed') && existing.startedAt === undefined;

      // 派生 endedAt：进入终态时记录
      const isEndingNow =
        (newState === 'completed' || newState === 'failed' || newState === 'cancelled') &&
        existing.endedAt === undefined;

      // 请求载荷摘要：从事件 payload 尽力提取（首次出现即固定，不被后续覆盖）。
      const incomingSummary = extractHandoffSummary(event.payload, {
        fromRoleLayer:
          typeof event.payload['fromRoleLayer'] === 'string'
            ? event.payload['fromRoleLayer']
            : null,
        toRoleLayer:
          typeof event.payload['toRoleLayer'] === 'string' ? event.payload['toRoleLayer'] : null,
      });

      next.set(event.taskId!, {
        ...existing,
        toRoleLayer: displayToRoleLayer,
        ...(nextFromSessionId ? { fromSessionId: nextFromSessionId } : {}),
        ...(nextToSessionId !== undefined ? { toSessionId: nextToSessionId } : {}),
        ...(nextPaused !== undefined ? { paused: nextPaused } : {}),
        state: newState,
        sessionId: nextToSessionId ?? event.sessionId ?? existing.sessionId,
        updatedAt: event.timestamp,
        createdAt: nextCreatedAt,
        ...(nextClientRequestId !== undefined ? { clientRequestId: nextClientRequestId } : {}),
        ...(isStartingNow ? { startedAt: event.timestamp } : {}),
        ...(isEndingNow ? { endedAt: event.timestamp } : {}),
        ...(nextFailureReason !== undefined ? { failureReason: nextFailureReason } : {}),
        ...(nextRetryCount !== undefined ? { retryCount: nextRetryCount } : {}),
        ...(nextRecoverableFailure !== undefined
          ? { recoverableFailure: nextRecoverableFailure }
          : {}),
        ...(nextDismissableFailure !== undefined
          ? { dismissableFailure: nextDismissableFailure }
          : {}),
        ...(existing.summary === undefined && incomingSummary ? { summary: incomingSummary } : {}),
      });
      return { handoffs: next };
    });
  },
  replaceAll: (entries) =>
    set(() => ({
      handoffs: new Map(entries.map((entry) => [entry.id, entry])),
    })),
  clear: () => set({ handoffs: new Map() }),
}));

// ─── Layer Store ────────────────────────────────────────────────────────────

interface LayerStoreState {
  nodes: Map<string, LayerNode>;
  addNode: (node: LayerNode) => void;
  updateNodeState: (sessionId: string, state: HandoffState | 'idle') => void;
  updateNodeSubstate: (sessionId: string, substate: string | null, timestamp: number) => void;
  clear: () => void;
  replaceAll: (nodes: LayerNode[]) => void;
}

export const useLayerStore = create<LayerStoreState>((set) => ({
  nodes: new Map(),
  addNode: (node) =>
    set((state) => {
      const next = new Map(state.nodes);
      const existing = next.get(node.sessionId);
      next.set(node.sessionId, existing ? { ...existing, ...node } : node);
      return { nodes: next };
    }),
  updateNodeState: (sessionId, newState) =>
    set((state) => {
      const next = new Map(state.nodes);
      const existing = next.get(sessionId);
      if (existing) {
        next.set(sessionId, { ...existing, state: newState });
      }
      return { nodes: next };
    }),
  updateNodeSubstate: (sessionId, substate, timestamp) =>
    set((state) => {
      const next = new Map(state.nodes);
      const existing = next.get(sessionId);
      if (existing) {
        // 单调性守卫：忽略比当前更旧的 substate 更新
        if (existing.substateUpdatedAt && timestamp < existing.substateUpdatedAt) {
          return state;
        }
        next.set(sessionId, {
          ...existing,
          substate,
          substateUpdatedAt: timestamp,
        });
      }
      return { nodes: next };
    }),
  replaceAll: (nodes) =>
    set(() => ({
      nodes: new Map(nodes.map((node) => [node.sessionId, node])),
    })),
  clear: () => set({ nodes: new Map() }),
}));

// ─── Notification Store ─────────────────────────────────────────────────────

interface TeamNotificationStoreState {
  events: HandoffEvent[];
  mergeRuntime: (events: HandoffEvent[]) => void;
  markEventRead: (eventKey: string) => void;
  markEventUnread: (eventKey: string) => void;
  readEventKeys: Set<string>;
  unreadCount: number;
  push: (event: HandoffEvent) => void;
  markAllRead: () => void;
  clear: () => void;
}

export function getTeamNotificationEventKey(event: HandoffEvent): string {
  const payloadMessageId =
    typeof event.payload['messageId'] === 'string' ? event.payload['messageId'] : '';
  return [
    event.type,
    payloadMessageId,
    event.taskId ?? '',
    event.sessionId ?? '',
    String(event.timestamp),
    typeof event.payload['summary'] === 'string' ? event.payload['summary'] : '',
  ].join('|');
}

function appendNotificationEvents(
  state: Pick<TeamNotificationStoreState, 'events' | 'readEventKeys' | 'unreadCount'>,
  incoming: HandoffEvent[],
): Pick<TeamNotificationStoreState, 'events' | 'readEventKeys' | 'unreadCount'> {
  const seen = new Set(state.events.map(getTeamNotificationEventKey));
  const additions = incoming.filter((event) => {
    const key = getTeamNotificationEventKey(event);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  if (additions.length === 0) {
    return state;
  }
  const unreadDelta = additions.filter(
    (event) => !state.readEventKeys.has(getTeamNotificationEventKey(event)),
  ).length;
  const merged = [...state.events, ...additions]
    .sort((left, right) => left.timestamp - right.timestamp)
    .slice(-100);
  // Bound `readEventKeys` to the keys still present after the 100-event slice.
  // Otherwise, on a long-lived team page, keys for events that scrolled out of
  // the window accumulate forever (the Set never shrinks) — an unbounded
  // frontend memory leak in the same family as the backend dedupe-map sweeps.
  // Recomputing `unreadCount` from the surviving buffer (events whose key is
  // not in the pruned read set) matches `markEventRead`'s own definition and
  // also fixes the latent count drift when an unread event is evicted.
  const survivingKeys = new Set(merged.map(getTeamNotificationEventKey));
  // Prune read-keys whose event scrolled out of the buffer. Gate on membership,
  // not relative size: stale keys can exist even when `readEventKeys` is smaller
  // than the surviving-event count (e.g. 60 read keys vs 100 fresh unread events),
  // so a size-based guard would silently skip the prune and leak.
  let prunedReadEventKeys = state.readEventKeys;
  if (state.readEventKeys.size > 0) {
    let changed = false;
    const next = new Set<string>();
    for (const key of state.readEventKeys) {
      if (survivingKeys.has(key)) {
        next.add(key);
      } else {
        changed = true;
      }
    }
    if (changed) {
      prunedReadEventKeys = next;
    }
  }
  const unreadCount = merged.reduce(
    (count, event) => count + (prunedReadEventKeys.has(getTeamNotificationEventKey(event)) ? 0 : 1),
    0,
  );
  return {
    events: merged,
    readEventKeys: prunedReadEventKeys,
    unreadCount,
  };
}

export const useTeamNotificationStore = create<TeamNotificationStoreState>((set) => ({
  events: [],
  mergeRuntime: (events) =>
    set((state) => {
      if (events.length === 0) {
        return state;
      }
      const next = appendNotificationEvents(state, events);
      return {
        events: next.events,
        readEventKeys: next.readEventKeys,
        unreadCount: next.unreadCount,
      };
    }),
  markEventRead: (eventKey) =>
    set((state) => {
      if (state.readEventKeys.has(eventKey)) {
        return state;
      }
      const readEventKeys = new Set(state.readEventKeys);
      readEventKeys.add(eventKey);
      const unreadCount = state.events.reduce(
        (count, event) => count + (readEventKeys.has(getTeamNotificationEventKey(event)) ? 0 : 1),
        0,
      );
      return {
        readEventKeys,
        unreadCount,
      };
    }),
  markEventUnread: (eventKey) =>
    set((state) => {
      if (!state.readEventKeys.has(eventKey)) {
        return state;
      }
      const readEventKeys = new Set(state.readEventKeys);
      readEventKeys.delete(eventKey);
      const unreadCount = state.events.reduce(
        (count, event) => count + (readEventKeys.has(getTeamNotificationEventKey(event)) ? 0 : 1),
        0,
      );
      return {
        readEventKeys,
        unreadCount,
      };
    }),
  readEventKeys: new Set<string>(),
  unreadCount: 0,
  push: (event) =>
    set((state) => {
      const next = appendNotificationEvents(state, [event]);
      return {
        events: next.events,
        readEventKeys: next.readEventKeys,
        unreadCount: next.unreadCount,
      };
    }),
  markAllRead: () =>
    set((state) => ({
      readEventKeys: new Set(state.events.map(getTeamNotificationEventKey)),
      unreadCount: 0,
    })),
  clear: () => set({ events: [], readEventKeys: new Set<string>(), unreadCount: 0 }),
}));

// ─── Clarification Store ────────────────────────────────────────────────────

/**
 * 单条 [NEEDS CLARIFICATION] 待澄清记录。
 *
 * 来源：
 *   - 后端 c 层（PM1）解析 spec.md 时遇到 [NEEDS CLARIFICATION: ...] 标记
 *   - 通过 team-events WS 推送 type='artifact.needs-clarification'
 *
 * 状态：
 *   - pending：等待用户回答
 *   - answered：用户已通过 inbound 通道回复
 *   - dismissed：用户主动忽略（不传给 c 层，但保留记录）
 */
export type ClarificationStatus = 'pending' | 'answered' | 'dismissed';

/** PM1 grill 澄清题的结构化选项（缺省时前端回退自由输入）。 */
export interface ClarificationOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface ClarificationItem {
  /** 传输 id：原样用于 inbound submit（questionId）/ 忽略 / 去重。 */
  id: string;
  /**
   * 规范节点 id：引擎侧的逻辑问题身份（剥离确认节点的 `@rN` 轮次后缀）。
   * 用于把同一问题跨轮的旧条目识别为「已被新一轮取代」，而不是并列成多个待答题。
   */
  nodeId: string;
  sessionId: string;
  /** PM1 的 source session id（用作 inbound submit 的 target sessionId） */
  fromSessionId: string;
  question: string;
  context: string;
  createdAt: number;
  status: ClarificationStatus;
  answer?: string;
  answeredAt?: number;
  /** 澄清轮次（多轮 grill 时由 PM1 的 artifact.needs-clarification 载荷携带；0 基） */
  round?: number;
  /** 结构化选项；空/缺失表示该题只能自由输入 */
  options?: ClarificationOption[];
}

/**
 * 外部输入形态：runtime snapshot / 历史构造可能没有 `nodeId`，
 * 由 `replaceFromRuntime` 统一补齐（不改变既有调用方签名语义）。
 */
export type ClarificationItemInput = Omit<ClarificationItem, 'nodeId'> & {
  nodeId?: string;
};

function parseClarificationOptions(value: unknown): ClarificationOption[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const options: ClarificationOption[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      continue;
    }
    const record = candidate as Record<string, unknown>;
    const label = record['label'];
    if (typeof label !== 'string' || label.trim().length === 0) {
      continue;
    }
    const description = record['description'];
    if (description !== undefined && typeof description !== 'string') {
      continue;
    }
    const recommended = record['recommended'];
    if (recommended !== undefined && typeof recommended !== 'boolean') {
      continue;
    }
    options.push({
      label,
      ...(typeof description === 'string' ? { description } : {}),
      ...(typeof recommended === 'boolean' ? { recommended } : {}),
    });
  }
  return options;
}

interface ClarificationStoreState {
  items: ClarificationItem[];
  /** 待回答数：只计「可回答」的 pending（被新一轮取代的轮次不计入）。 */
  pendingCount: number;
  push: (event: HandoffEvent) => void;
  markAnswered: (id: string, answer: string) => void;
  dismiss: (id: string) => void;
  clear: () => void;
  replaceFromRuntime: (items: readonly ClarificationItemInput[]) => void;
}

export const useClarificationStore = create<ClarificationStoreState>((set) => ({
  items: [],
  pendingCount: 0,
  push: (event) =>
    set((state) => {
      // payload.clarifications 是数组：见 services/agent-gateway/src/handoff/artifact-chain.ts
      const raw = event.payload['clarifications'];
      if (!Array.isArray(raw)) return state;
      const fromSessionId = (event.payload['fromSessionId'] as string) ?? event.sessionId ?? '';
      const rawRound = event.payload['round'];
      const round = typeof rawRound === 'number' ? rawRound : undefined;
      const newItems: ClarificationItem[] = [];
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as {
          context?: string;
          id?: string;
          options?: unknown;
          question?: string;
        };
        if (!item.id || !item.question) continue;
        // 去重：已有相同 id 不重复 push
        if (state.items.some((existing) => existing.id === item.id)) continue;
        const options = parseClarificationOptions(item.options);
        newItems.push({
          id: item.id,
          nodeId: canonicalClarificationNodeId(item.id),
          sessionId: event.sessionId ?? '',
          fromSessionId,
          question: item.question,
          context: item.context ?? '',
          createdAt: event.timestamp,
          status: 'pending',
          ...(options.length > 0 ? { options } : {}),
          ...(round !== undefined ? { round } : {}),
        });
      }
      if (newItems.length === 0) return state;
      const items = [...state.items, ...newItems];
      return {
        items,
        pendingCount: countActionablePendingClarifications(items),
      };
    }),
  markAnswered: (id, answer) =>
    set((state) => {
      const items = state.items.map((item) =>
        item.id === id
          ? { ...item, status: 'answered' as ClarificationStatus, answer, answeredAt: Date.now() }
          : item,
      );
      return {
        items,
        pendingCount: countActionablePendingClarifications(items),
      };
    }),
  dismiss: (id) =>
    set((state) => {
      const items = state.items.map((item) =>
        item.id === id ? { ...item, status: 'dismissed' as ClarificationStatus } : item,
      );
      return {
        items,
        pendingCount: countActionablePendingClarifications(items),
      };
    }),
  replaceFromRuntime: (items) =>
    set((state) => {
      const normalized = items.map((item) => ({
        ...item,
        nodeId: resolveClarificationNodeId(item),
      }));
      const runtimeById = new Map(normalized.map((item) => [item.id, item]));
      const merged: ClarificationItem[] = [...normalized];
      for (const existing of state.items) {
        const runtimeItem = runtimeById.get(existing.id);
        if (!runtimeItem) {
          if (existing.status === 'answered' || existing.status === 'dismissed') {
            merged.push(existing);
          }
          continue;
        }
        if (
          (existing.status === 'answered' || existing.status === 'dismissed') &&
          runtimeItem.status === 'pending'
        ) {
          const index = merged.findIndex((item) => item.id === existing.id);
          if (index >= 0) {
            merged[index] = existing;
          }
        }
      }
      return {
        items: merged,
        pendingCount: countActionablePendingClarifications(merged),
      };
    }),
  clear: () => set({ items: [], pendingCount: 0 }),
}));

// ─── Planning Progress Store ──────────────────────────────────────────────

export interface TeamPlanningProgressEntry {
  handoffId: string;
  fromSessionId: string;
  sessionId: string;
  layer: TeamRoleLayer;
  stage: string;
  stageLabel: string;
  status: 'calling' | 'retrying';
  attempt: number;
  stageStartedAt: number;
  attemptStartedAt: number;
  heartbeatAt: number;
  retryAt?: number;
  retryDelayMs?: number;
  reason?: string;
  updatedAt: number;
}

interface TeamPlanningProgressStoreState {
  entries: Map<string, TeamPlanningProgressEntry>;
  applyEvent: (event: HandoffEvent) => void;
  replaceFromRuntime: (records: TeamRuntimePlanningProgressRecord[]) => void;
  clear: () => void;
}

function readProgressString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readProgressNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizePlanningProgressRecord(
  payload: Record<string, unknown>,
  fallback: { handoffId: string | null; sessionId: string | null; timestamp: number },
): TeamPlanningProgressEntry | null {
  const handoffId = readProgressString(payload['handoffId']) ?? fallback.handoffId;
  const sessionId = readProgressString(payload['sessionId']) ?? fallback.sessionId;
  if (!handoffId || !sessionId) return null;
  const stage = readProgressString(payload['stage']) ?? 'planning';
  const stageLabel = readProgressString(payload['stageLabel']) ?? stage;
  const rawLayer = readProgressString(payload['layer']);
  const layer: TeamRoleLayer = rawLayer === 'pm2' ? 'pm2' : 'pm1';
  const status = payload['status'] === 'retrying' ? 'retrying' : 'calling';
  const attemptRaw = readProgressNumber(payload['attempt']);
  const attempt = attemptRaw !== null && attemptRaw >= 1 ? Math.floor(attemptRaw) : 1;
  const attemptStartedAt = readProgressNumber(payload['attemptStartedAt']) ?? fallback.timestamp;
  const stageStartedAt = readProgressNumber(payload['stageStartedAt']) ?? attemptStartedAt;
  const heartbeatAt = readProgressNumber(payload['heartbeatAt']) ?? fallback.timestamp;
  const updatedAt = readProgressNumber(payload['updatedAt']) ?? heartbeatAt;
  const retryAt = readProgressNumber(payload['retryAt']);
  const retryDelayMs = readProgressNumber(payload['retryDelayMs']);
  const reason = readProgressString(payload['reason']);
  return {
    handoffId,
    fromSessionId: readProgressString(payload['fromSessionId']) ?? '',
    sessionId,
    layer,
    stage,
    stageLabel,
    status,
    attempt,
    stageStartedAt,
    attemptStartedAt,
    heartbeatAt,
    ...(retryAt !== null ? { retryAt } : {}),
    ...(retryDelayMs !== null ? { retryDelayMs } : {}),
    ...(reason ? { reason } : {}),
    updatedAt,
  };
}

export const useTeamPlanningProgressStore = create<TeamPlanningProgressStoreState>((set) => ({
  entries: new Map(),
  applyEvent: (event) => {
    const payload = event.payload ?? {};
    if (payload['active'] === false) {
      const handoffId =
        readProgressString(payload['handoffId']) ?? readProgressString(event.taskId ?? null);
      if (!handoffId) return;
      set((state) => {
        if (!state.entries.has(handoffId)) return state;
        const entries = new Map(state.entries);
        entries.delete(handoffId);
        return { entries };
      });
      return;
    }
    const record = normalizePlanningProgressRecord(payload, {
      handoffId: readProgressString(event.taskId ?? null),
      sessionId: readProgressString(event.sessionId ?? null),
      timestamp: event.timestamp,
    });
    if (!record) return;
    set((state) => {
      const existing = state.entries.get(record.handoffId);
      if (existing && existing.updatedAt > record.updatedAt) return state;
      const entries = new Map(state.entries);
      entries.set(record.handoffId, record);
      return { entries };
    });
  },
  replaceFromRuntime: (records) =>
    set((state) => {
      const entries = new Map<string, TeamPlanningProgressEntry>();
      let newestRuntimeUpdatedAt = 0;
      for (const record of records) {
        const existing = state.entries.get(record.handoffId);
        // 运行时快照可能早于 WS 心跳到达：已有条目的 updatedAt 更新时保留本地，
        // 避免快照把「最近心跳」回退成旧时间，误显示为几十秒前没有心跳。
        if (existing && existing.updatedAt > record.updatedAt) {
          entries.set(record.handoffId, existing);
        } else {
          entries.set(record.handoffId, { ...record });
        }
        if (record.updatedAt > newestRuntimeUpdatedAt) {
          newestRuntimeUpdatedAt = record.updatedAt;
        }
      }
      // 快照请求发出后才开始的规划任务：保留比快照更新的本地条目，等下一次快照对齐。
      for (const [handoffId, existing] of state.entries) {
        if (entries.has(handoffId)) continue;
        if (existing.updatedAt > newestRuntimeUpdatedAt) {
          entries.set(handoffId, existing);
        }
      }
      return { entries };
    }),
  clear: () => set({ entries: new Map() }),
}));

export function hydrateTeamPlanningProgressStore(
  records: TeamRuntimePlanningProgressRecord[] | undefined,
): void {
  useTeamPlanningProgressStore.getState().replaceFromRuntime(records ?? []);
}

// ─── Connection Store ──────────────────────────────────────────────────────

interface TeamEventsConnectionStoreState {
  lastCloseCode: number | null;
  lastError: string | null;
  lastOpenAt: number | null;
  lastProtocolErrorCode: string | null;
  lastRecoveredAt: number | null;
  nextRetryAt: number | null;
  reconnectAttempt: number;
  setSnapshot: (input: Partial<Omit<TeamEventsConnectionStoreState, 'setSnapshot'>>) => void;
  state: TeamEventsConnectionState;
}

export const useTeamEventsConnectionStore = create<TeamEventsConnectionStoreState>((set) => ({
  lastCloseCode: null,
  lastError: null,
  lastOpenAt: null,
  lastProtocolErrorCode: null,
  lastRecoveredAt: null,
  nextRetryAt: null,
  reconnectAttempt: 0,
  setSnapshot: (input) =>
    set((state) => ({
      ...state,
      ...input,
    })),
  state: 'idle',
}));

// ─── Event Dispatcher ───────────────────────────────────────────────────────

/** 解析 `session.messages.rolled_back` 的 payload；形状不完整时返回 null。 */
function parseRollbackReceiptPayload(payload: Record<string, unknown>): RollbackReceipt | null {
  const sessionId = payload['sessionId'];
  const cutoffMessageId = payload['cutoffMessageId'];
  const cutoffTimeMs = payload['cutoffTimeMs'];
  const tombstoneAtMs = payload['tombstoneAtMs'];
  if (
    typeof sessionId !== 'string' ||
    typeof cutoffMessageId !== 'string' ||
    typeof cutoffTimeMs !== 'number' ||
    typeof tombstoneAtMs !== 'number'
  ) {
    return null;
  }
  const readStringArray = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  const applied = payload['applied'];
  return {
    sessionId,
    cutoffMessageId,
    cutoffTimeMs,
    tombstoneAtMs,
    removedMessageIds: readStringArray(payload['removedMessageIds']),
    invalidatedClientRequestIds: readStringArray(payload['invalidatedClientRequestIds']),
    affectedSessionIds: readStringArray(payload['affectedSessionIds']),
    ...(typeof applied === 'boolean' ? { applied } : {}),
  };
}

export function dispatchTeamEvent(event: HandoffEvent): void {
  const { applyEvent } = useHandoffStore.getState();
  const { addNode, updateNodeState, updateNodeSubstate } = useLayerStore.getState();
  const { push } = useTeamNotificationStore.getState();
  const { push: pushClarifications } = useClarificationStore.getState();

  // 回合回退：先登记作废窗口（晚到事件仍可能复活旧记录，读取期过滤是最后一道闸）。
  // 事件继续进通知缓冲区——reload 策略以它为事件源；随即标记已读，且「团队动态」
  // 白名单不含该类型，因此既不产生未读角标、也不进动态流。
  if (event.type === 'session.messages.rolled_back') {
    const receipt = parseRollbackReceiptPayload(event.payload);
    if (receipt) {
      applyRollbackReceipt(receipt);
    }
    push(event);
    useTeamNotificationStore.getState().markEventRead(getTeamNotificationEventKey(event));
    return;
  }

  // 规划层 LLM 进度事件：只进专属进度 store，不进通知 / handoff store
  //（15s 一次的阶段心跳不该产生未读角标或「待处理」噪声）。
  if (event.type === 'planning.progress') {
    useTeamPlanningProgressStore.getState().applyEvent(event);
    return;
  }

  // 后端 stream-team-events.ts 通过 __teamEventKind 标记区分事件类型。
  const teamEventKind = event.payload?.['__teamEventKind'] as string | undefined;

  // 指标遥测事件（team_usage / team_tool_call / team_timing）复用了
  // `type: 'session.substate.changed'` 作为信封类型，但它们是纯度量数据，
  // 只应路由到 usage / tool-call store。绝不能进 handoff / notification store：
  //   - 进 notification → "待回复"列表被大量"阶段更新"噪声刷屏（即截图里看到的
  //     重复 session.substate.changed 行），且每条都触发会话 reload 风暴。
  //   - 进 handoff store → applyEvent 因无 taskId 直接 return，本就无副作用，
  //     但显式短路更清晰。
  const isTelemetryEvent =
    teamEventKind === 'team_usage' ||
    teamEventKind === 'team_tool_call' ||
    teamEventKind === 'team_timing';

  if (!isTelemetryEvent) {
    // handoff.* 与 scheduler.task-* 都承载 handoff 状态/paused 位变化，
    // 必须进入 handoff store。否则 pause/resume 只能等下一轮 snapshot 才可见，
    // 页面会表现为"不实时"。
    if (
      event.type.startsWith('handoff.') ||
      event.type === 'scheduler.task-paused' ||
      event.type === 'scheduler.task-resumed'
    ) {
      applyEvent(event);
    }
    push(event);
  }

  // 单独分发 [NEEDS CLARIFICATION]
  if (event.type === 'artifact.needs-clarification') {
    pushClarifications(event);
  }

  // 当 handoff started 时，把新 session 加入 layer tree
  if (event.type === 'handoff.started' && event.sessionId) {
    const toRoleLayer = normalizeTeamRoleLayer(
      resolveDisplayHandoffLayer(
        (event.payload['toRoleLayer'] as string | undefined) ?? 'executor',
        event.payload,
      ),
    );
    const fromSessionId = (event.payload['fromSessionId'] as string) ?? null;
    const assignedMember = extractAssignedMemberIdentity(event.payload);
    addNode({
      sessionId: event.sessionId,
      roleLayer: toRoleLayer,
      parentSessionId: fromSessionId,
      state: 'running',
      ...(assignedMember?.personaKey ? { personaKey: assignedMember.personaKey } : {}),
      ...(assignedMember?.displayName || assignedMember?.id
        ? { displayName: assignedMember.displayName ?? assignedMember.id }
        : {}),
    });
    // 确保 parent（from session）也在 tree 中（reception 节点可能还没加入）
    if (fromSessionId && !useLayerStore.getState().nodes.has(fromSessionId)) {
      const fromRoleLayer = (event.payload['fromRoleLayer'] as TeamRoleLayer) ?? 'reception';
      addNode({
        sessionId: fromSessionId,
        roleLayer: fromRoleLayer,
        parentSessionId: null,
        state: 'running',
      });
    }
  }

  if (
    (event.type === 'handoff.completed' ||
      event.type === 'handoff.failed' ||
      event.type === 'handoff.cancelled') &&
    event.sessionId
  ) {
    const state = event.type.replace('handoff.', '') as HandoffState;
    updateNodeState(event.sessionId, state);
  }

  if (
    (event.type === 'scheduler.task-paused' || event.type === 'scheduler.task-resumed') &&
    event.sessionId
  ) {
    const nextState =
      event.type === 'scheduler.task-paused'
        ? 'claimed'
        : normalizeLayerNodeState((event.payload['state'] as string | undefined) ?? 'running');
    updateNodeState(event.sessionId, nextState);
  }

  // ─── substate 实时更新 ──────────────────────────────────────────────
  // 后端每次 setSubstate 都会推送 session.substate.changed 事件。
  // 直接更新 layer store 中的 substate 字段，无需等待 HTTP reload，
  // 让进度条（TeamSubstateProgressBar）能实时更新。
  if (event.type === 'session.substate.changed' && !isTelemetryEvent && event.sessionId) {
    const substate = (event.payload['substate'] as string | null | undefined) ?? null;
    const ts = typeof event.timestamp === 'number' ? event.timestamp : Date.now();
    updateNodeSubstate(event.sessionId, substate, ts);
  }

  // ─── handoff.created：提前将新 session 加入 layer tree ──────────────
  // 不等 handoff.started，在 created 阶段就添加节点（状态为 pending），
  // 让 useMultiSessionAttach 尽早建立 SSE 连接，减少流式事件丢失窗口。
  if (event.type === 'handoff.created' && event.sessionId) {
    const toRoleLayer = normalizeTeamRoleLayer(
      resolveDisplayHandoffLayer(
        (event.payload['toRoleLayer'] as string | undefined) ?? 'executor',
        event.payload,
      ),
    );
    const fromSessionId = (event.payload['fromSessionId'] as string) ?? null;
    // 只在节点不存在时添加（避免覆盖已 started 的节点状态）
    if (!useLayerStore.getState().nodes.has(event.sessionId)) {
      addNode({
        sessionId: event.sessionId,
        roleLayer: toRoleLayer,
        parentSessionId: fromSessionId,
        state: 'pending',
      });
    }
  }

  // ─── handoff.reclaimed：将状态回退到 pending ────────────────────────
  // 崩溃恢复时 handoff 被回收重试，前端节点状态应回退，
  // 让用户看到进度条回退而非停留在旧的 running 状态。
  if (event.type === 'handoff.reclaimed' && event.sessionId) {
    updateNodeState(event.sessionId, 'pending');
    // 清除 substate，让进度条重置
    updateNodeSubstate(event.sessionId, null, Date.now());
  }

  // ─── Team tabs data: usage / tool_call / timing 事件路由 ─────────────
  // 按 kind 分发到对应 zustand store（telemetry 事件已在上方从 notification /
  // handoff store 中排除，这里只做度量聚合）。
  if (teamEventKind === 'team_usage') {
    const { applyUsageEvent } = useTeamUsageStore.getState();
    const usageSessionId = (event.payload['sessionId'] as string) ?? event.sessionId ?? undefined;
    // layer 归属：优先用事件显式 layer，否则由 session→roleLayer 映射推导。
    const explicitLayer = (event.payload['layer'] as string) ?? event.layer ?? undefined;
    const derivedLayer =
      explicitLayer ??
      (usageSessionId ? useLayerStore.getState().nodes.get(usageSessionId)?.roleLayer : undefined);
    applyUsageEvent({
      agentId: (event.payload['agentId'] as string) ?? undefined,
      sessionId: usageSessionId,
      ...(derivedLayer ? { layer: derivedLayer } : {}),
      provider: (event.payload['provider'] as string) ?? undefined,
      model: (event.payload['model'] as string) ?? undefined,
      inputTokens: (event.payload['inputTokens'] as number) ?? 0,
      outputTokens: (event.payload['outputTokens'] as number) ?? 0,
      reasoningTokens: (event.payload['reasoningTokens'] as number) ?? undefined,
      cacheReadTokens: (event.payload['cacheReadTokens'] as number) ?? undefined,
      cacheWriteTokens: (event.payload['cacheWriteTokens'] as number) ?? undefined,
      costUsd: (event.payload['costUsd'] as number) ?? undefined,
      timestamp: event.timestamp,
    });
  } else if (teamEventKind === 'team_tool_call') {
    const { applyToolCallEvent } = useTeamToolCallStore.getState();
    const toolSessionId = (event.payload['sessionId'] as string) ?? event.sessionId ?? undefined;
    const explicitLayer = (event.payload['layer'] as string) ?? event.layer ?? undefined;
    const derivedLayer =
      explicitLayer ??
      (toolSessionId ? useLayerStore.getState().nodes.get(toolSessionId)?.roleLayer : undefined);
    applyToolCallEvent({
      agentId: (event.payload['agentId'] as string) ?? undefined,
      ...(derivedLayer ? { layer: derivedLayer } : {}),
      sessionId: toolSessionId,
      toolName: (event.payload['toolName'] as string) ?? 'unknown',
      durationMs: (event.payload['durationMs'] as number) ?? 0,
      success: (event.payload['success'] as boolean) ?? true,
      errorType: (event.payload['errorMessage'] as string) ?? undefined,
      timestamp: event.timestamp,
    });
  }
  // team_timing 事件由 TimingView 直接从 useHandoffStore 的 handoff 时间戳派生，
  // 不需要额外 store——但如果后续需要更细粒度的 per-round timing，可以在这里加。
}

function parseTimestampMs(value: string | null | undefined): number | undefined {
  const parsed = parseServerTimestamp(value);
  return parsed ?? undefined;
}

function normalizeTeamRoleLayer(value: string | null | undefined): TeamRoleLayer {
  switch (value) {
    case 'user':
    case 'reception':
    case 'pm1':
    case 'pm2':
    case 'executor':
    case 'tester':
    case 'reviewer':
      return value;
    default:
      return 'reception';
  }
}

function normalizeLayerNodeState(value: string | null | undefined): HandoffState | 'idle' {
  switch (value) {
    case 'pending':
    case 'claimed':
    case 'running':
    case 'completed':
    case 'failed':
    case 'cancelled':
      return value;
    case 'paused':
      return 'claimed';
    default:
      return 'idle';
  }
}

export function hydrateTeamRuntimeStores(input: {
  handoffs: TeamRuntimeSnapshotHandoffRecord[];
  sessions: TeamRuntimeSnapshotSessionRecord[];
}): void {
  useHandoffStore.getState().replaceAll(
    input.handoffs.map((record) => {
      const updatedAt = parseTimestampMs(record.updatedAt) ?? Date.now();
      const createdAt = parseTimestampMs(record.createdAt);
      // 从快照 payload 提取 summary，使刷新后任务清单仍能显示有意义的标题
      const snapshotPayload = normalizeSnapshotPayload(record.payload);
      const summaryFromSnapshot = extractHandoffSummary(snapshotPayload ?? record.payload, {
        fromRoleLayer: record.fromRoleLayer,
        toRoleLayer: record.toRoleLayer,
      });
      return {
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(record.clientRequestId !== undefined
          ? { clientRequestId: record.clientRequestId }
          : {}),
        ...(parseTimestampMs(record.completedAt)
          ? { endedAt: parseTimestampMs(record.completedAt) }
          : normalizeLayerNodeState(record.state) !== 'running' &&
              normalizeLayerNodeState(record.state) !== 'claimed' &&
              normalizeLayerNodeState(record.state) !== 'pending'
            ? { endedAt: updatedAt }
            : {}),
        fromSessionId: record.fromSessionId,
        id: record.id,
        fromRoleLayer: normalizeTeamRoleLayer(record.fromRoleLayer),
        ...(typeof record.paused === 'boolean' ? { paused: record.paused } : {}),
        sessionId: record.toSessionId ?? record.fromSessionId,
        startedAt: parseTimestampMs(record.startedAt) ?? parseTimestampMs(record.claimedAt),
        state: normalizeLayerNodeState(record.state) as HandoffState,
        toSessionId: record.toSessionId,
        toRoleLayer: normalizeTeamRoleLayer(
          resolveDisplayHandoffLayer(record.toRoleLayer, record.payload),
        ),
        ...(record.failureReason !== undefined ? { failureReason: record.failureReason } : {}),
        ...(typeof record.retryCount === 'number' ? { retryCount: record.retryCount } : {}),
        ...(typeof record.recoverableFailure === 'boolean'
          ? { recoverableFailure: record.recoverableFailure }
          : {}),
        ...(typeof record.dismissableFailure === 'boolean'
          ? { dismissableFailure: record.dismissableFailure }
          : {}),
        ...(isHandledReviewDispositionPayload(record.payload)
          ? { reviewDispositionHandled: true }
          : {}),
        ...(summaryFromSnapshot ? { summary: summaryFromSnapshot } : {}),
        updatedAt,
      };
    }),
  );

  useLayerStore.getState().replaceAll(
    input.sessions.map((session) => {
      const updatedAt = parseTimestampMs(session.updatedAt);
      return {
        parentSessionId: session.parentSessionId,
        roleLayer: normalizeTeamRoleLayer(
          resolveDisplayRoleLayer({
            roleLayer: session.roleLayer ?? session.roleInstance?.roleLayer,
            personaKey: session.roleInstance?.personaKey,
          }),
        ),
        sessionId: session.id,
        state: normalizeLayerNodeState(session.stateStatus),
        ...(session.roleInstance?.rootSessionId
          ? { rootSessionId: session.roleInstance.rootSessionId }
          : {}),
        ...(session.roleInstance?.personaKey
          ? { personaKey: session.roleInstance.personaKey }
          : {}),
        ...(session.roleInstance?.displayName
          ? { displayName: session.roleInstance.displayName }
          : {}),
        ...(session.title ? { title: session.title } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      };
    }),
  );
}

export function hydrateClarificationStore(
  items: Array<{
    answer?: string;
    answeredAt?: number;
    context: string;
    createdAt: number;
    fromSessionId: string;
    id: string;
    options?: ClarificationOption[];
    question: string;
    sessionId: string;
    status: ClarificationStatus;
  }>,
): void {
  useClarificationStore.getState().replaceFromRuntime(
    items.map(({ options, ...item }) => ({
      ...item,
      ...(item.answer ? { answer: item.answer } : {}),
      ...(typeof item.answeredAt === 'number' ? { answeredAt: item.answeredAt } : {}),
      ...(options && options.length > 0 ? { options } : {}),
    })),
  );
}

export function hydrateNotificationStore(
  events: Array<{
    layer?: string;
    payload: Record<string, unknown>;
    sessionId?: string;
    taskId?: string;
    timestamp: number;
    type: string;
  }>,
): void {
  useTeamNotificationStore.getState().mergeRuntime(
    events.map((event) => ({
      payload: event.payload,
      timestamp: event.timestamp,
      type: event.type,
      ...(event.layer ? { layer: normalizeTeamRoleLayer(event.layer) } : {}),
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      ...(event.taskId ? { taskId: event.taskId } : {}),
    })),
  );
}

// ─── WS Connection Hook ─────────────────────────────────────────────────────

let wsInstance: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let manualDisconnect = false;
let lastProtocolErrorCode: string | null = null;
// §0.150 client-side liveness watchdog state. The gateway pings at the
// PROTOCOL level (browsers auto-answer those and never surface them to JS)
// and idle-closes after 45s, but a half-open socket (server crash / network
// partition with no TCP FIN) leaves the browser socket OPEN indefinitely:
// `onmessage`/`onclose` never fire, reconnect never triggers, and the team
// UI silently freezes on stale state while still showing "connected". This
// app-level probe sends `{type:'ping'}` (which the gateway answers with
// `pong`) and tears the socket down once the server has gone silent past a
// tolerance window, handing recovery to the normal onclose backoff path.
let livenessTimer: ReturnType<typeof setInterval> | null = null;
let lastServerActivityAt = 0;

const TEAM_EVENTS_RECONNECT_BASE_MS = 2_000;
const TEAM_EVENTS_RECONNECT_MAX_MS = 30_000;

/** Client-side application ping cadence (keeps the half-open detector primed
 * and also refreshes the gateway's own 45s idle timer). */
const TEAM_EVENTS_CLIENT_PING_INTERVAL_MS = 15_000;
/** Tolerance window: if NOTHING (team event, the initial `connected`, or a
 * `pong`) arrives from the server within this span, the socket is presumed
 * half-open and torn down. Must exceed 2 ping intervals so a single dropped
 * pong doesn't cause a spurious reconnect, yet stay well under the OS TCP
 * timeout (minutes) that the browser would otherwise wait on. */
const TEAM_EVENTS_CLIENT_LIVENESS_TIMEOUT_MS = 40_000;

/**
 * Pure decision for one liveness-probe tick. `ping` keeps the connection
 * primed; `reconnect` means the server has gone silent past the tolerance
 * window, so the caller must tear the socket down and let onclose reconnect.
 */
export function resolveTeamEventsLivenessAction(input: {
  msSinceLastServerActivity: number;
  livenessTimeoutMs?: number;
}): 'ping' | 'reconnect' {
  const timeout = input.livenessTimeoutMs ?? TEAM_EVENTS_CLIENT_LIVENESS_TIMEOUT_MS;
  return input.msSinceLastServerActivity > timeout ? 'reconnect' : 'ping';
}

function stopTeamEventsLivenessProbe(): void {
  if (livenessTimer) {
    clearInterval(livenessTimer);
    livenessTimer = null;
  }
}

function startTeamEventsLivenessProbe(ws: WebSocket): void {
  stopTeamEventsLivenessProbe();
  livenessTimer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const action = resolveTeamEventsLivenessAction({
      msSinceLastServerActivity: Date.now() - lastServerActivityAt,
    });
    if (action === 'reconnect') {
      // Server silent past tolerance → presume half-open. Closing triggers
      // the onclose handler, which runs the normal backoff-reconnect path.
      stopTeamEventsLivenessProbe();
      try {
        ws.close();
      } catch {
        /* already closing/closed */
      }
      return;
    }
    try {
      ws.send(JSON.stringify({ type: 'ping' }));
    } catch {
      // send threw (socket died between the readyState check and here) →
      // tear down so onclose can reconnect.
      stopTeamEventsLivenessProbe();
      try {
        ws.close();
      } catch {
        /* noop */
      }
    }
  }, TEAM_EVENTS_CLIENT_PING_INTERVAL_MS);
}

export function computeTeamEventsReconnectDelay(attempt: number): number {
  const safeAttempt = Math.max(0, attempt);
  return Math.min(TEAM_EVENTS_RECONNECT_BASE_MS * 2 ** safeAttempt, TEAM_EVENTS_RECONNECT_MAX_MS);
}

export function resolveTeamEventsCloseStrategy(input: {
  closeCode: number;
  lastErrorCode?: string | null;
  manualDisconnect: boolean;
  online: boolean;
}): {
  lastError: string | null;
  shouldReconnect: boolean;
  state: TeamEventsConnectionState;
} {
  if (input.manualDisconnect) {
    return {
      lastError: null,
      shouldReconnect: false,
      state: 'stopped',
    };
  }

  if (input.lastErrorCode === 'UNAUTHORIZED' || input.closeCode === 1008) {
    return {
      lastError: 'team-events 认证失效，请重新登录后再连接。',
      shouldReconnect: false,
      state: 'stopped',
    };
  }

  if (!input.online) {
    return {
      lastError: '当前网络离线，等待网络恢复。',
      shouldReconnect: true,
      state: 'offline',
    };
  }

  return {
    lastError: input.closeCode === 1001 ? 'team-events 空闲超时，准备自动重连。' : null,
    shouldReconnect: true,
    state: 'reconnecting',
  };
}

export function connectTeamEvents(gatewayUrl: string, token: string): void {
  if (wsInstance && wsInstance.readyState <= WebSocket.OPEN) {
    return;
  }
  manualDisconnect = false;
  const setConnection = useTeamEventsConnectionStore.getState().setSnapshot;
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (isOffline) {
    setConnection({
      lastError: '当前网络离线，等待恢复后重连。',
      nextRetryAt: null,
      state: 'offline',
    });
    return;
  }
  const currentAttempt = useTeamEventsConnectionStore.getState().reconnectAttempt;
  setConnection({
    lastError: null,
    nextRetryAt: null,
    state: currentAttempt > 0 ? 'reconnecting' : 'connecting',
  });
  const wsUrl =
    gatewayUrl.replace(/^http/, 'ws') + `/team-events?token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    if (wsInstance !== ws) return;
    lastProtocolErrorCode = null;
    const openedAt = Date.now();
    lastServerActivityAt = openedAt;
    startTeamEventsLivenessProbe(ws);
    useTeamEventsConnectionStore.getState().setSnapshot({
      lastCloseCode: null,
      lastError: null,
      lastOpenAt: openedAt,
      lastProtocolErrorCode: null,
      lastRecoveredAt: currentAttempt > 0 ? openedAt : null,
      nextRetryAt: null,
      reconnectAttempt: 0,
      state: 'connected',
    });
  };

  ws.onmessage = (msg) => {
    if (wsInstance !== ws) return;
    // Any frame (team event, the initial `connected`, or a `pong` answer to
    // our liveness ping) proves the server is alive — refresh the watchdog.
    lastServerActivityAt = Date.now();
    try {
      const event = JSON.parse(msg.data as string) as HandoffEvent;
      if ((event as { type?: string; code?: string; message?: string }).type === 'error') {
        lastProtocolErrorCode = (event as { code?: string }).code ?? null;
        useTeamEventsConnectionStore.getState().setSnapshot({
          lastProtocolErrorCode: lastProtocolErrorCode,
          lastError:
            (event as { message?: string }).message ??
            (event as { code?: string }).code ??
            'team-events error',
        });
        return;
      }
      if (event.type && event.type !== 'connected' && event.type !== 'pong') {
        dispatchTeamEvent(event);
      }
    } catch (_err) {
      void _err;
      // 忽略非法 JSON
    }
  };

  ws.onclose = (event) => {
    if (wsInstance !== ws) return;
    wsInstance = null;
    stopTeamEventsLivenessProbe();
    const strategy = resolveTeamEventsCloseStrategy({
      closeCode: event.code,
      lastErrorCode: lastProtocolErrorCode,
      manualDisconnect,
      online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    });
    lastProtocolErrorCode = null;
    if (!strategy.shouldReconnect) {
      useTeamEventsConnectionStore.getState().setSnapshot({
        lastCloseCode: event.code,
        lastError: strategy.lastError,
        lastProtocolErrorCode: lastProtocolErrorCode,
        lastRecoveredAt: null,
        nextRetryAt: null,
        reconnectAttempt: 0,
        state: strategy.state,
      });
      return;
    }
    const attempt = useTeamEventsConnectionStore.getState().reconnectAttempt + 1;
    const delay = computeTeamEventsReconnectDelay(attempt - 1);
    const nextRetryAt = Date.now() + delay;
    useTeamEventsConnectionStore.getState().setSnapshot({
      lastCloseCode: event.code,
      ...(strategy.lastError ? { lastError: strategy.lastError } : {}),
      lastProtocolErrorCode: lastProtocolErrorCode,
      lastRecoveredAt: null,
      nextRetryAt,
      reconnectAttempt: attempt,
      state: strategy.state,
    });
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectTeamEvents(gatewayUrl, token);
      }, delay);
    }
  };

  ws.onerror = () => {
    if (wsInstance !== ws) return;
    useTeamEventsConnectionStore.getState().setSnapshot({
      lastError: 'team-events 连接异常，准备重连。',
    });
    ws.close();
  };

  const handleOnline = () => {
    if (manualDisconnect) return;
    if (!wsInstance || wsInstance.readyState > WebSocket.OPEN) {
      connectTeamEvents(gatewayUrl, token);
    }
  };
  const handleOffline = () => {
    useTeamEventsConnectionStore.getState().setSnapshot({
      lastError: '当前网络离线，等待网络恢复。',
      lastRecoveredAt: null,
      state: 'offline',
    });
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    ws.addEventListener('close', () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    });
  }

  wsInstance = ws;
}

export function disconnectTeamEvents(): void {
  manualDisconnect = true;
  lastProtocolErrorCode = null;
  stopTeamEventsLivenessProbe();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (wsInstance) {
    const previous = wsInstance;
    wsInstance = null;
    previous.close();
  }
  useTeamEventsConnectionStore.getState().setSnapshot({
    lastCloseCode: null,
    lastProtocolErrorCode: null,
    lastRecoveredAt: null,
    nextRetryAt: null,
    reconnectAttempt: 0,
    state: 'stopped',
  });
}
