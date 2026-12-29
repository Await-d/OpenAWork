/**
 * team-studio · 活跃会话数据装配
 *
 * 把 layerNodes（实时层级节点）+ layerMessages（对话面板上报的各角色实例消息）
 * 合并成「活跃会话」列表，供 3D 视图顶栏的团队名称筛选器与右侧会话实时渲染面板使用。
 * 纯函数，不依赖 React / DOM，便于单测。
 */

import type { StudioLayerMessageLike, StudioLayerNodeLike } from './types.js';
import {
  computeSubstateProgress,
  selectSubstateMeta,
  substateLabelAny,
} from '../../../data/substates.js';
import { disambiguateNames, resolveLayerDepartment } from './studio-data.js';

export type LiveSessionScope = 'active' | 'all';

export interface LiveSessionAgentLike {
  id: string;
  /** 该成员对应的角色会话 id（同一 personaKey 的并行会话各自独立成成员时用于精确匹配）。 */
  sessionId?: string;
  /** 成员展示名（已按同名规则消歧时直接复用，保证与会话列表 / 3D 成员一致）。 */
  name?: string;
  progress?: number;
  action?: string;
  statusLabel?: string;
}

export interface StudioLiveSessionMessage {
  id: string;
  role: string;
  content: string;
  streaming?: boolean;
}

export interface StudioLiveSession {
  sessionId: string;
  name: string;
  layer: string;
  layerLabel: string;
  state: string;
  stateLabel: string;
  /** 是否活跃：running / claimed / pending 或正在流式输出。 */
  active: boolean;
  streaming: boolean;
  title: string;
  substate: string | null;
  actionLabel: string;
  progress: number;
  /** 最新一条消息 / 流式输出摘要（筛选器列表预览用）。 */
  latestText: string;
  /** 最近消息（含流式占位），供实时渲染面板逐条展示。 */
  messages: StudioLiveSessionMessage[];
}

const LAYER_LABELS: Record<string, string> = {
  reception: '接待层',
  pm1: '规划层',
  pm2: '管控层',
  executor: '执行层',
  tester: '测试层',
  reviewer: '评审层',
  user: '用户',
};

const STATE_LABELS: Record<string, string> = {
  running: '工作中',
  claimed: '处理中',
  pending: '等待中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  idle: '待命中',
  paused: '已暂停',
};

const ACTIVE_STATES = new Set(['running', 'claimed', 'pending']);
const LIVE_MESSAGE_LIMIT = 8;

export function liveLayerLabel(layer: string | null | undefined): string {
  const key = (layer ?? '').trim();
  return LAYER_LABELS[key] ?? (key || '未知层');
}

export function liveStateLabel(state: string | null | undefined): string {
  const key = (state ?? '').trim() || 'idle';
  return STATE_LABELS[key] ?? key;
}

function summarizeLiveText(content: string, max = 160): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function sessionPriority(session: StudioLiveSession): number {
  if (session.state === 'running') return 0;
  if (session.state === 'claimed') return 1;
  if (session.state === 'pending') return 2;
  if (session.active) return 3;
  if (session.state === 'idle') return 4;
  return 5;
}

function buildMessages(
  sessionId: string,
  entry: StudioLayerMessageLike | undefined,
): StudioLiveSessionMessage[] {
  if (!entry) return [];
  const out: StudioLiveSessionMessage[] = entry.messages
    .slice(-LIVE_MESSAGE_LIMIT)
    .map((message, index) => ({
      id: message.id || `${sessionId}-m-${index}`,
      role: message.role,
      content: message.content,
    }));
  const streaming = entry.streamingMessage;
  const streamingText = streaming?.content?.trim() ?? '';
  if (streaming && streamingText) {
    out.push({
      id: streaming.id || `${sessionId}-streaming`,
      role: streaming.role || 'assistant',
      content: streaming.content,
      streaming: true,
    });
  }
  return out.slice(-LIVE_MESSAGE_LIMIT);
}

export function buildLiveSessions(input: {
  layerNodes: readonly StudioLayerNodeLike[];
  layerMessages: readonly StudioLayerMessageLike[];
  agents?: readonly LiveSessionAgentLike[];
}): StudioLiveSession[] {
  const { layerNodes, layerMessages, agents = [] } = input;
  const messageBySession = new Map<string, StudioLayerMessageLike>();
  for (const entry of layerMessages) {
    for (const sessionId of entry.sessionIds) {
      if (!messageBySession.has(sessionId)) messageBySession.set(sessionId, entry);
    }
  }
  const agentById = new Map<string, LiveSessionAgentLike>();
  const agentBySessionId = new Map<string, LiveSessionAgentLike>();
  for (const agent of agents) {
    if (agent.id) agentById.set(agent.id, agent);
    if (agent.sessionId) agentBySessionId.set(agent.sessionId, agent);
  }

  const sessions: StudioLiveSession[] = [];
  const seen = new Set<string>();
  const fixedNames = new Map<string, string>();

  const pushSession = (params: {
    sessionId: string;
    node?: StudioLayerNodeLike;
    entry?: StudioLayerMessageLike;
  }): void => {
    const { sessionId, node, entry } = params;
    if (!sessionId || seen.has(sessionId)) return;
    seen.add(sessionId);
    const layer = (node?.roleLayer || entry?.layer || '').trim();
    const state = (node?.state || entry?.lifecycle || 'idle').trim() || 'idle';
    const streamingText = entry?.streamingMessage?.content?.trim() ?? '';
    const streaming = streamingText.length > 0;
    const active = ACTIVE_STATES.has(state) || streaming;
    const layerLabel = liveLayerLabel(layer);
    const rawName =
      entry?.displayName?.trim() ||
      node?.displayName?.trim() ||
      node?.personaKey?.trim() ||
      `${layerLabel}会话`;
    const direct = agentBySessionId.get(sessionId);
    const fallback = node?.personaKey
      ? (agentById.get(node.personaKey.trim()) ?? agentById.get(sessionId))
      : agentById.get(sessionId);
    const agent =
      direct ??
      (fallback && (!fallback.sessionId || fallback.sessionId === sessionId)
        ? fallback
        : undefined);
    const agentName = agent?.name?.trim();
    if (agentName) fixedNames.set(sessionId, agentName);
    const name = agentName || rawName;
    const substate = node?.substate?.trim() || null;
    const substateLabel = substateLabelAny(substate);
    const stateLabel = liveStateLabel(state);
    const actionLabel = substateLabel || agent?.action?.trim() || stateLabel;
    const meta = selectSubstateMeta(layer);
    const computedProgress =
      meta && substate ? computeSubstateProgress(meta.order, substate) : null;
    const progress =
      agent && typeof agent.progress === 'number' && Number.isFinite(agent.progress)
        ? Math.max(0, Math.min(100, Math.round(agent.progress)))
        : (computedProgress ?? (state === 'completed' ? 100 : 0));
    const messages = buildMessages(sessionId, entry);
    const latestRaw = streaming ? streamingText : (messages[messages.length - 1]?.content ?? '');
    sessions.push({
      sessionId,
      name,
      layer,
      layerLabel,
      state,
      stateLabel,
      active,
      streaming,
      title: node?.title?.trim() || '',
      substate: substateLabel ?? substate,
      actionLabel,
      progress,
      latestText: summarizeLiveText(latestRaw),
      messages,
    });
  };

  for (const node of layerNodes) {
    if (!node || !node.sessionId) continue;
    if (node.roleLayer === 'user') continue;
    pushSession({
      sessionId: node.sessionId,
      node,
      entry: messageBySession.get(node.sessionId),
    });
  }
  for (const entry of layerMessages) {
    if (!entry || entry.layer === 'user') continue;
    for (const sessionId of entry.sessionIds) {
      if (!sessionId || seen.has(sessionId)) continue;
      pushSession({ sessionId, entry });
    }
  }

  sessions.sort(
    (a, b) =>
      sessionPriority(a) - sessionPriority(b) ||
      a.name.localeCompare(b.name, 'zh-CN') ||
      a.sessionId.localeCompare(b.sessionId),
  );
  // 未绑定到具体成员（如已结束的历史会话 / 超出圆桌容量的会话）时按层同名消歧，
  // 并避开已由成员占用的展示名（例如 集成工程师 #1 / #2 / #3）。
  const takenNamesByLayer = new Map<string, Set<string>>();
  const rememberName = (layer: string, name: string): void => {
    const set = takenNamesByLayer.get(layer) ?? new Set<string>();
    set.add(name);
    takenNamesByLayer.set(layer, set);
  };
  for (const session of sessions) {
    const fixed = fixedNames.get(session.sessionId);
    if (fixed) rememberName(session.layer, fixed);
  }
  const pending = sessions.filter((session) => !fixedNames.has(session.sessionId));
  const pendingBaseTotals = new Map<string, number>();
  for (const session of pending) {
    const key = `${session.layer}\u0000${session.name}`;
    pendingBaseTotals.set(key, (pendingBaseTotals.get(key) ?? 0) + 1);
  }
  const pendingNameById = new Map<string, string>();
  for (const session of pending) {
    const taken = takenNamesByLayer.get(session.layer) ?? new Set<string>();
    takenNamesByLayer.set(session.layer, taken);
    const base = session.name;
    const total = pendingBaseTotals.get(`${session.layer}\u0000${base}`) ?? 0;
    let name = base;
    if (total > 1 || taken.has(base)) {
      let occurrence = 1;
      while (taken.has(`${base} #${occurrence}`)) occurrence += 1;
      name = `${base} #${occurrence}`;
    }
    taken.add(name);
    pendingNameById.set(session.sessionId, name);
  }
  return sessions.map((session) => {
    const name =
      fixedNames.get(session.sessionId) ?? pendingNameById.get(session.sessionId) ?? session.name;
    return name === session.name ? session : { ...session, name };
  });
}

export function filterLiveSessions(
  sessions: readonly StudioLiveSession[],
  options: { query?: string; scope?: LiveSessionScope } = {},
): StudioLiveSession[] {
  const query = (options.query ?? '').trim().toLowerCase();
  const scope = options.scope ?? 'active';
  return sessions.filter((session) => {
    if (scope === 'active' && !session.active) return false;
    if (!query) return true;
    return [
      session.name,
      session.layerLabel,
      session.title,
      session.actionLabel,
      session.stateLabel,
      session.latestText,
    ].some((text) => text.toLowerCase().includes(query));
  });
}

/* ── 成员关联会话（选中成员 → 供只读会话视图按需加载） ─────────────────── */

export interface StudioMemberSession {
  sessionId: string;
  name: string;
  /** 列表展示名：`title || name`，同层同名会话追加 ` #N` 序号。 */
  label: string;
  layer: string;
  layerLabel: string;
  title: string;
  state: string;
  stateLabel: string;
  active: boolean;
  streaming: boolean;
}

export interface StudioMemberSessionInput {
  agent: {
    id: string;
    name: string;
    /** 未追加同名序号的原始显示名（同名成员展示名带 ` #N` 时用于兜底匹配）。 */
    baseName?: string | null;
    /** 该成员对应的角色会话 id：同一 personaKey 的并行会话各自独立成成员时精确匹配。 */
    sessionId?: string | null;
    department?: string | null;
  } | null;
  layerNodes: readonly StudioLayerNodeLike[];
  /** 可选：仅用于无节点时的兜底会话发现与流式标记，不复制消息正文。 */
  layerMessages?: readonly StudioLayerMessageLike[];
}

/**
 * 把选中的 3D 成员映射到其关联会话（只输出会话元数据，不装配消息正文）：
 *   - 优先按 layerNode.personaKey === agent.id（或 sessionId === agent.id）匹配；
 *   - 未命中时按「成员显示名 + 所属部门层级」兜底；
 *   - 消息加载与渲染交给只读 <TeamConversationView/>（首屏限量 + 上滑加载更早消息 +
 *     流式更新），避免在 3D 视图层重复保存 / 渲染整份消息数组。
 */
export function buildMemberSessions(input: StudioMemberSessionInput): StudioMemberSession[] {
  const { agent, layerNodes, layerMessages = [] } = input;
  if (!agent) return [];
  const agentId = agent.id.trim();
  const agentName = (agent.baseName ?? agent.name).trim();
  const agentSessionId = agent.sessionId?.trim() ?? '';

  const entryBySession = new Map<string, StudioLayerMessageLike>();
  for (const entry of layerMessages) {
    if (!entry || entry.layer === 'user') continue;
    for (const sessionId of entry.sessionIds) {
      if (sessionId && !entryBySession.has(sessionId)) entryBySession.set(sessionId, entry);
    }
  }

  const matched: Array<{
    sessionId: string;
    node?: StudioLayerNodeLike;
    entry?: StudioLayerMessageLike;
  }> = [];
  const seen = new Set<string>();
  const push = (
    sessionId: string,
    node?: StudioLayerNodeLike,
    entry?: StudioLayerMessageLike,
  ): void => {
    if (!sessionId || seen.has(sessionId)) return;
    seen.add(sessionId);
    matched.push({ sessionId, node, entry: entry ?? entryBySession.get(sessionId) });
  };

  if (agentSessionId) {
    // 成员已绑定具体角色会话（同一 personaKey 的并行会话各自独立成成员）：只返回该会话。
    for (const node of layerNodes) {
      if (!node || node.roleLayer === 'user') continue;
      if (node.sessionId !== agentSessionId) continue;
      push(node.sessionId, node);
    }
    if (matched.length === 0) {
      const entry = entryBySession.get(agentSessionId);
      if (entry) push(agentSessionId, undefined, entry);
    }
  } else {
    for (const node of layerNodes) {
      if (!node || !node.sessionId || node.roleLayer === 'user') continue;
      const persona = node.personaKey?.trim();
      const department = resolveLayerDepartment(node.roleLayer);
      // 与 buildStudioAgents 的成员 id 规则保持一致：无 personaKey 的层级节点成员 id 为
      // `layer:<department>:<sessionId>`，据此精确匹配自身会话，不依赖显示名兜底。
      const derivedId =
        persona && persona.length > 0
          ? persona
          : department
            ? `layer:${department}:${node.sessionId}`
            : null;
      if ((derivedId && derivedId === agentId) || node.sessionId === agentId) {
        push(node.sessionId, node);
      }
    }

    if (matched.length === 0 && agentName) {
      const departmentMatches = (layer: string | null | undefined): boolean => {
        if (!agent.department) return true;
        const department = resolveLayerDepartment(layer);
        return department == null || department === agent.department;
      };
      const nameMatches = layerNodes.filter((node) => {
        if (!node || !node.sessionId || node.roleLayer === 'user') return false;
        if (node.displayName?.trim() !== agentName) return false;
        return departmentMatches(node.roleLayer);
      });
      // 同名成员归属：多个节点共享同一 personaKey 时视为同一成员（与 buildStudioAgents 合并语义一致）；
      // 否则无法判定归属，宁可不挂会话也不把别的同名成员会话显示到当前成员下。
      const personaKeys = new Set(nameMatches.map((node) => node.personaKey?.trim() || ''));
      const unambiguous =
        nameMatches.length === 1 ||
        (nameMatches.length > 1 && personaKeys.size === 1 && !personaKeys.has(''));
      if (unambiguous) {
        for (const node of nameMatches) push(node.sessionId, node);
      }
      if (matched.length === 0) {
        const messageMatches = layerMessages.filter(
          (entry) =>
            entry &&
            entry.layer !== 'user' &&
            entry.displayName?.trim() === agentName &&
            departmentMatches(entry.layer),
        );
        if (messageMatches.length === 1) {
          const entry = messageMatches[0]!;
          for (const sessionId of entry.sessionIds) push(sessionId, undefined, entry);
        }
      }
    }
  }

  const sessions: StudioMemberSession[] = matched.map(({ sessionId, node, entry }) => {
    const layer = (node?.roleLayer || entry?.layer || '').trim();
    const state = (node?.state || entry?.lifecycle || 'idle').trim() || 'idle';
    const streaming = Boolean(entry?.streamingMessage);
    const title = node?.title?.trim() || '';
    const name =
      entry?.displayName?.trim() ||
      node?.displayName?.trim() ||
      node?.personaKey?.trim() ||
      agentName ||
      '成员会话';
    return {
      sessionId,
      name,
      label: title || name,
      layer,
      layerLabel: liveLayerLabel(layer),
      title,
      state,
      stateLabel: liveStateLabel(state),
      active: ACTIVE_STATES.has(state) || streaming,
      streaming,
    };
  });
  sessions.sort((a, b) => (a.active === b.active ? 0 : a.active ? -1 : 1));
  const labels = disambiguateNames(
    sessions,
    (session) => session.layer,
    (session) => session.label,
  );
  return sessions.map((session, index) => {
    const label = labels[index] ?? session.label;
    return label === session.label ? session : { ...session, label };
  });
}
