/**
 * 规划层（PM1 / PM2）LLM 调用的实时进度登记表。
 *
 * 规划层走非流式 `requestWorkflowLlmCompletion`：单次调用可能持续数分钟，
 * 界面上既没有 token 增量，也没有阶段心跳，用户会误以为「卡住了」。这里把
 * 当前阶段 / 第几次尝试 / 是否在等待重试 / 最近心跳登记到进程内 Map，并通过
 * `/team-events` 推送 `planning.progress` 事件；同时暴露给 `/team/runtime`
 * 快照，刷新页面后仍能看到当前阶段。
 *
 * 不变量：
 *   1. **只活在进程内存**：进程重启后 in-flight handoff 会走 checkpoint 恢复
 *      重新派发，旧进度没有保留价值（也不会误留在 UI 上）。
 *   2. **同一个 handoff 同一时刻只有一个阶段**：新 stage tracker 覆盖旧条目时
 *      旧 tracker 的 complete/fail 不能清掉新条目（token 所有权校验）。
 *   3. **心跳与阶段信息解耦**：心跳只刷新 `heartbeatAt` / `updatedAt`，不改
 *      `attemptStartedAt` / `stageStartedAt` / `retryAt`，否则界面上的「已等待」
 *      和重试倒计时会在每次心跳时被重置。
 */

import { randomUUID } from 'node:crypto';
import { publishTeamEvent } from '../bus/team-events-bus.js';

export const PLANNING_PROGRESS_HEARTBEAT_INTERVAL_MS = 15_000;
const PLANNING_PROGRESS_REASON_MAX_LENGTH = 160;

export type PlanningProgressLayer = 'pm1' | 'pm2';
export type PlanningProgressStatus = 'calling' | 'retrying';

export interface PlanningProgressIdentity {
  userId: string;
  handoffId: string;
  fromSessionId: string;
  sessionId: string;
  layer: PlanningProgressLayer;
  stage: string;
  stageLabel: string;
}

export interface PlanningProgressSnapshot {
  handoffId: string;
  fromSessionId: string;
  sessionId: string;
  layer: PlanningProgressLayer;
  stage: string;
  stageLabel: string;
  status: PlanningProgressStatus;
  attempt: number;
  stageStartedAt: number;
  attemptStartedAt: number;
  heartbeatAt: number;
  retryAt?: number;
  retryDelayMs?: number;
  reason?: string;
  updatedAt: number;
}

export interface PlanningStageTracker {
  /** 开始一次实际模型调用（首次或重试/修正）。 */
  beginAttempt(): void;
  /** 进入重试退避等待。attempt 保持为最后一次已开始的次数。 */
  waitRetry(input: { delayMs: number; reason?: string | null }): void;
  /** 阶段完成，移除进度并通知前端清空。 */
  complete(): void;
  /** 阶段失败/中止，移除进度并通知前端清空。 */
  fail(): void;
}

interface ProgressEntry {
  userId: string;
  token: string;
  snapshot: PlanningProgressSnapshot;
  timer: ReturnType<typeof setInterval> | null;
}

const activeEntries = new Map<string, ProgressEntry>();

function buildKey(userId: string, handoffId: string): string {
  return `${userId}:${handoffId}`;
}

function cloneSnapshot(snapshot: PlanningProgressSnapshot): PlanningProgressSnapshot {
  return { ...snapshot };
}

function normalizeReason(reason: string | null | undefined): string | undefined {
  if (typeof reason !== 'string') return undefined;
  const collapsed = reason.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length > PLANNING_PROGRESS_REASON_MAX_LENGTH
    ? `${collapsed.slice(0, PLANNING_PROGRESS_REASON_MAX_LENGTH - 1)}…`
    : collapsed;
}

function publishProgressEvent(entry: ProgressEntry, active: boolean): void {
  publishTeamEvent({
    type: 'planning.progress',
    taskId: entry.snapshot.handoffId,
    sessionId: entry.snapshot.sessionId,
    layer: entry.snapshot.layer,
    timestamp: Date.now(),
    userId: entry.userId,
    payload: {
      ...entry.snapshot,
      active,
    },
  });
}

function stopEntryTimer(entry: ProgressEntry): void {
  if (!entry.timer) return;
  clearInterval(entry.timer);
  entry.timer = null;
}

export function createPlanningStageTracker(input: PlanningProgressIdentity): PlanningStageTracker {
  const key = buildKey(input.userId, input.handoffId);
  const token = randomUUID();
  let entry: ProgressEntry | null = null;
  let finished = false;

  const ensureEntry = (): ProgressEntry => {
    if (entry) return entry;
    const now = Date.now();
    entry = {
      userId: input.userId,
      token,
      snapshot: {
        handoffId: input.handoffId,
        fromSessionId: input.fromSessionId,
        sessionId: input.sessionId,
        layer: input.layer,
        stage: input.stage,
        stageLabel: input.stageLabel,
        status: 'calling',
        attempt: 0,
        stageStartedAt: now,
        attemptStartedAt: now,
        heartbeatAt: now,
        updatedAt: now,
      },
      timer: null,
    };
    return entry;
  };

  const stopHeartbeat = (current: ProgressEntry): void => {
    stopEntryTimer(current);
  };

  const startHeartbeat = (current: ProgressEntry): void => {
    if (current.timer) return;
    const timer = setInterval(() => {
      if (finished || !entry) return;
      const active = activeEntries.get(key);
      if (!active || active.token !== token) {
        stopEntryTimer(current);
        return;
      }
      const now = Date.now();
      current.snapshot.heartbeatAt = now;
      current.snapshot.updatedAt = now;
      publishProgressEvent(current, true);
    }, PLANNING_PROGRESS_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    current.timer = timer;
  };

  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (!entry) return;
    stopEntryTimer(entry);
    const current = activeEntries.get(key);
    if (current?.token === token) {
      activeEntries.delete(key);
      publishProgressEvent(entry, false);
    }
    entry = null;
  };

  return {
    beginAttempt() {
      if (finished) return;
      const active = activeEntries.get(key);
      // 旧 tracker 已发布过、但同 handoff 已被新 stage tracker 接管：禁止回写。
      // 新 tracker（entry 仍为 null）允许覆盖旧条目。
      if (entry && active && active.token !== token) return;
      const now = Date.now();
      const current = ensureEntry();
      if (current.snapshot.attempt === 0) {
        current.snapshot.stageStartedAt = now;
      }
      current.snapshot.attempt += 1;
      current.snapshot.status = 'calling';
      current.snapshot.attemptStartedAt = now;
      current.snapshot.heartbeatAt = now;
      current.snapshot.updatedAt = now;
      delete current.snapshot.retryAt;
      delete current.snapshot.retryDelayMs;
      delete current.snapshot.reason;
      if (active && active.token !== token) {
        stopHeartbeat(active);
      }
      activeEntries.set(key, current);
      startHeartbeat(current);
      publishProgressEvent(current, true);
    },
    waitRetry(next) {
      if (finished || !entry) return;
      const active = activeEntries.get(key);
      if (active && active.token !== token) return;
      const current = entry;
      const normalizedDelay = Number.isFinite(next.delayMs)
        ? Math.max(0, Math.floor(next.delayMs))
        : 0;
      const now = Date.now();
      current.snapshot.status = 'retrying';
      current.snapshot.retryDelayMs = normalizedDelay;
      current.snapshot.retryAt = now + normalizedDelay;
      const reason = normalizeReason(next.reason ?? null);
      if (reason) {
        current.snapshot.reason = reason;
      } else {
        delete current.snapshot.reason;
      }
      current.snapshot.heartbeatAt = now;
      current.snapshot.updatedAt = now;
      activeEntries.set(key, current);
      startHeartbeat(current);
      publishProgressEvent(current, true);
    },
    complete() {
      finish();
    },
    fail() {
      finish();
    },
  };
}

export function listPlanningProgressForScope(input: {
  sessionIds: readonly string[];
  userId: string;
}): PlanningProgressSnapshot[] {
  const allowedSessionIds = new Set(input.sessionIds);
  if (allowedSessionIds.size === 0) return [];
  const result: PlanningProgressSnapshot[] = [];
  for (const entry of activeEntries.values()) {
    if (entry.userId !== input.userId) continue;
    if (
      !allowedSessionIds.has(entry.snapshot.sessionId) &&
      !allowedSessionIds.has(entry.snapshot.fromSessionId)
    ) {
      continue;
    }
    result.push(cloneSnapshot(entry.snapshot));
  }
  return result.sort((left, right) => right.updatedAt - left.updatedAt);
}

/**
 * 兜底清理某个 handoff 的活跃进度（watcher finally 调用）。
 * 正常路径各阶段 tracker 自己 complete/fail；这里覆盖「阶段间泄漏 / 执行体异常退出」。
 */
export function clearPlanningProgressForHandoff(input: {
  userId: string;
  handoffId: string;
}): void {
  const key = buildKey(input.userId, input.handoffId);
  const entry = activeEntries.get(key);
  if (!entry) return;
  stopEntryTimer(entry);
  activeEntries.delete(key);
  publishProgressEvent(entry, false);
}

export function __resetPlanningProgressForTesting(): void {
  for (const entry of activeEntries.values()) {
    stopEntryTimer(entry);
  }
  activeEntries.clear();
}
