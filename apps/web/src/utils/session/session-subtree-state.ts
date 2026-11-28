/**
 * 会话**子树**运行态聚合。
 *
 * ## 为什么需要（一个真实缺陷）
 *
 * `sessions.state_status` 只描述**这一条会话**自己的回合。子代理（`subagent` 工具派发的
 * 子会话）在网关侧独立跑一轮，父会话这一轮早就收尾落库成 `idle` 了——于是侧栏里
 * 「子代理还在跑、父会话显示已停止」，用户要切进去（attach 后重新 publish running）
 * 才看得到真实状态。
 *
 * 现场语义是：用户眼里父会话那一条代表的是**整棵子代理树**，子代理在跑就该显示活跃。
 * 因此显示层的 `state_status` 必须按子树聚合，而不是逐行照抄服务端那一列。
 *
 * ## 三条口径
 *
 * - **聚合方向单向**：只看自己的后代，不因为父在跑就让孩子显示在跑。孩子是独立执行体，
 *   它自己没跑就是没跑（把父的运行态往下传染，会让每个子会话都亮着绿点）。
 * - **优先级 `running` > `paused` > `idle`**：同时存在时以更「需要用户注意」的为准。
 *   子代理在跑 ⇒ 父行活跃；子代理在等审批 ⇒ 父行「待处理」，两者都比 `idle` 有意义。
 * - **只聚合列表里真实存在的节点**：子会话被时间窗口裁掉 / 不在当前过滤结果里时，
 *   不能凭空造出一个 `running`——那会让父行永远亮着，用户找不到是哪个孩子。
 *
 * 聚合结果**只用于显示**。排序、是否在最近活跃窗口内等判据仍取各自的 `updated_at`
 * （见 `session-grouping.ts` 与 `session-recency.ts`），不要把两者混成一个「活跃度」。
 */

import type { WorkspaceSessionTreeNode } from './session-grouping.js';
import { extractParentSessionId } from './session-metadata.js';

/** 会话运行态。与 `SessionRunState` / `sessions.state_status` 同词表。 */
export type SessionRunStateValue = 'idle' | 'running' | 'paused';

export interface SessionDisplayStateRow {
  id: string;
  metadata_json?: string;
  state_status?: SessionRunStateValue | string | null;
}

/** 状态优先级：数值越大越「需要用户注意」。 */
const STATE_RANK: Record<SessionRunStateValue, number> = {
  idle: 0,
  paused: 1,
  running: 2,
};

/** 服务端列可能缺省 / 脏数据（历史行、测试桩），一律按 `idle` 归一。 */
export function normalizeSessionRunState(
  state: SessionRunStateValue | string | null | undefined,
): SessionRunStateValue {
  return state === 'running' || state === 'paused' ? state : 'idle';
}

function pickMoreActiveState(
  left: SessionRunStateValue,
  right: SessionRunStateValue,
): SessionRunStateValue {
  return STATE_RANK[left] >= STATE_RANK[right] ? left : right;
}

/**
 * 为一组**扁平**会话算出每条会话的显示态（自身 + 全部后代的聚合）。
 *
 * 返回的 Map 覆盖入参里的每一个 id；不在入参里的 id 请按 `idle` 兜底。
 * 关系来自 `metadata_json.parentSessionId`（与 `buildWorkspaceSessionTree` 同源），
 * 因此调用方不需要先建树。
 */
export function buildSessionDisplayStateMap<TSession extends SessionDisplayStateRow>(
  sessions: readonly TSession[],
): ReadonlyMap<string, SessionRunStateValue> {
  const ownStateById = new Map<string, SessionRunStateValue>();
  const childrenByParentId = new Map<string, string[]>();

  for (const session of sessions) {
    ownStateById.set(session.id, normalizeSessionRunState(session.state_status));
    const parentSessionId = extractParentSessionId(session.metadata_json);
    if (!parentSessionId || parentSessionId === session.id) {
      continue;
    }
    const siblings = childrenByParentId.get(parentSessionId);
    if (siblings) {
      siblings.push(session.id);
    } else {
      childrenByParentId.set(parentSessionId, [session.id]);
    }
  }

  const displayStateById = new Map<string, SessionRunStateValue>();
  const resolving = new Set<string>();

  const resolve = (sessionId: string): SessionRunStateValue => {
    const cached = displayStateById.get(sessionId);
    if (cached !== undefined) {
      return cached;
    }

    // 环（脏 metadata 里 A 的父是 B、B 的父是 A）只可能来自坏数据：此时退回自身状态，
    // 宁可少聚合一层也不能让递归爆栈把整个列表打崩。
    if (resolving.has(sessionId)) {
      return ownStateById.get(sessionId) ?? 'idle';
    }
    resolving.add(sessionId);

    let state = ownStateById.get(sessionId) ?? 'idle';
    for (const childId of childrenByParentId.get(sessionId) ?? []) {
      state = pickMoreActiveState(state, resolve(childId));
    }

    resolving.delete(sessionId);
    displayStateById.set(sessionId, state);
    return state;
  };

  for (const sessionId of ownStateById.keys()) {
    resolve(sessionId);
  }

  return displayStateById;
}

/**
 * 为一组**已建好树**的节点算显示态，供直接拿到节点（侧栏行 / 概览浮层）的调用方使用。
 *
 * 与 {@link buildSessionDisplayStateMap} 同口径，区别只是关系直接从 `children` 读，
 * 不必回头解析 metadata。节点类型是结构化的（只要 `session` + `children`），
 * 因此 `WorkspaceSessionTreeNode<Session>` 直接可用，不必为它补 `updated_at` 之类字段。
 */
export function resolveSessionNodeDisplayState<
  TSession extends SessionDisplayStateRow,
  TNode extends { session: TSession; children: readonly TNode[] },
>(node: TNode): SessionRunStateValue {
  let state = normalizeSessionRunState(node.session.state_status);
  for (const child of node.children) {
    state = pickMoreActiveState(state, resolveSessionNodeDisplayState(child));
  }
  return state;
}

/**
 * 把聚合后的显示态盖回扁平列表：`state_status` 未变化时**保留原对象引用**。
 *
 * 保留引用很重要——这些列表要过 memo 卡片（`SessionCard`）与语义相等判定
 * （`isSessionListSemanticallyEqual`），每条都新建对象会让整列无条件重渲染。
 */
export function applySessionDisplayStates<TSession extends SessionDisplayStateRow>(
  sessions: TSession[],
  displayStateById: ReadonlyMap<string, SessionRunStateValue>,
): TSession[] {
  if (displayStateById.size === 0) {
    return sessions;
  }

  let changed = false;
  const nextSessions = sessions.map((session) => {
    const displayState = displayStateById.get(session.id);
    if (
      displayState === undefined ||
      normalizeSessionRunState(session.state_status) === displayState
    ) {
      return session;
    }
    changed = true;
    // 只替换 `state_status` 一个字段，其余字段逐字保留，断言回 `TSession` 是安全的。
    return { ...session, state_status: displayState } as TSession;
  });

  return changed ? nextSessions : sessions;
}
