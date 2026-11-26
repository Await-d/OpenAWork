export type DispatchAttemptStatus =
  'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled';

export type DispatchStatus = DispatchAttemptStatus | 'draft' | 'partial';
export type DispatchRole = 'summarize' | 'extract' | 'review';

export interface DispatchItemDraft {
  title: string;
  objective: string;
  acceptance: string;
  role: DispatchRole;
}

export interface DispatchDraftInput {
  request: string;
  excerpt: string;
  /**
   * 发起该派工的会话 id（可选）。
   *
   * 带上时网关会在该会话时间线里注入一条派工锚点，使计划卡出现在对话中；
   * 省略时派工只存在于总览页（存量数据与独立页面发起的派工都是这种形态）。
   * 服务端会校验该会话确实属于当前用户，非本人会话按 404 拒绝。
   */
  originSessionId?: string;
}

export interface DispatchSummary {
  id: string;
  title: string;
  status: DispatchStatus;
  total: number;
  succeeded: number;
  updatedAt: number;
}

export interface DispatchAttempt {
  id: string;
  threadId: string;
  number: number;
  kind: 'initial' | 'follow-up' | 'retry';
  status: DispatchAttemptStatus;
  question: string | null;
  result: string | null;
  error: 'model-unavailable' | 'generation-failed' | 'gateway-stopped' | null;
  stopRequested: boolean;
  createdAt: number;
  finishedAt: number | null;
}

export interface DispatchItem extends DispatchItemDraft {
  id: string;
  attempts: DispatchAttempt[];
  hasEarlierAttempts: boolean;
}

export interface DispatchDetail extends DispatchSummary, DispatchDraftInput {
  revision: number;
  selection: { providerId: string; modelId: string };
  draftItems: DispatchItemDraft[];
  items: DispatchItem[];
}

export interface DispatchList {
  enabled: boolean;
  entries: DispatchSummary[];
  nextCursor: string | null;
}

export interface DispatchDraftEdit {
  revision: number;
  title: string;
  items: DispatchItemDraft[];
}

export type DispatchItemAction =
  | { kind: 'cancel' | 'retry'; expectedAttemptId: string }
  | { kind: 'follow-up'; expectedAttemptId: string; question: string };
