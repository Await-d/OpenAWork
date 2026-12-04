/**
 * Team runtime 客户端：legacy stub。
 *
 * 历史背景：
 *   - v1 暴露了 `interaction-agent/rewrite` + `team-leader/dispatch` 两个 LLM-driven 端点
 *   - v2（260518）引入五层架构 + handoff 协议后，这些端点被新路径（reception-orchestrator
 *     + watcher 自动链）完全替代
 *   - L1.4 §1.4.4 退出策略：旧路径已删除，本 client 保留接口形状但永远返回 `null`
 *
 * 为什么还保留这个文件：
 *   - `apps/web/src/pages/team/runtime/data/interaction-agent-flow.ts` 仍在调用
 *     `rewriteIntent`（本 client 当前的**唯一**生产调用方）。删除本文件前必须先处理它。
 *   - `team-leader-flow.ts` 已于 2026-12-02 删除（team-backlog TB-014 第一刀），
 *     因此 `team-leader/dispatch` 一侧**已无任何调用方** —— 本 client 的
 *     `dispatch` 方法只剩接口形状，不要再引用那个文件的「级联破坏」说法。
 *   - 新 UI（TeamSessionView）不依赖本 client，它走 inbound + 后端编排。
 *   - 本 stub 让老 UI 优雅降级（fallback 路径已存在，会落到 ack 消息）
 *
 * 长期规划：迁移 `interaction-agent-flow.ts` 的调用方 → 删除本 client。
 */

export interface InteractionAgentRewriteRequest {
  intent: string;
  context?: string;
}

export interface InteractionAgentRewriteResponse {
  createdAt: number;
  recommendedNextStep: string;
  recommendedRole: string;
  rewrittenIntent: string;
  sourceIntent: string;
  status: 'completed';
}

export interface TeamLeaderDispatchedTask {
  assigneeRole: string;
  assigneeAgentId: string;
  priority: 'low' | 'medium' | 'high';
  taskId: string;
  title: string;
}

export interface TeamLeaderRosterMember {
  role: string;
  agentId: string;
  agentLabel: string;
  capability?: string;
}

export interface TeamLeaderDispatchRequest {
  context?: string;
  recommendedRole?: string;
  rewrittenIntent: string;
  sourceIntent: string;
  teamRoster: TeamLeaderRosterMember[];
}

export interface TeamLeaderDispatchResponse {
  dispatchedTasks: TeamLeaderDispatchedTask[];
  leaderAnalysis: string;
  status: 'completed';
}

export interface TeamRuntimeClient {
  /**
   * @deprecated 老路径已移除。永远返回 `null`。新代码请走
   * `POST /team/sessions/:id/inbound-messages`（messageType='user_input'），
   * 由 reception-orchestrator 自动派发到 PM1。
   */
  rewriteIntent(
    token: string | null,
    input: InteractionAgentRewriteRequest,
  ): Promise<InteractionAgentRewriteResponse | null>;
  /**
   * @deprecated 老路径已移除。永远返回 `null`。新代码请走 watcher 自动 pm1→pm2
   * 链 + d.dispatch_package 内置指令。
   */
  dispatch(
    token: string | null,
    input: TeamLeaderDispatchRequest,
  ): Promise<TeamLeaderDispatchResponse | null>;
}

/**
 * @deprecated Legacy stub。所有方法返回 `null` 让老 UI 走 fallback 路径。
 */
export function createTeamRuntimeClient(_baseUrl: string): TeamRuntimeClient {
  return {
    async rewriteIntent() {
      return null;
    },
    async dispatch() {
      return null;
    },
  };
}
