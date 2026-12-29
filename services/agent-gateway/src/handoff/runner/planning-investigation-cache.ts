/**
 * 规划项目调查的持久化缓存。
 *
 * 1. completed cache：按 (userId, sessionId, 目录, 意图哈希) 缓存上一轮调查结论；
 *    质量评审退回重新规划时直接复用，避免重复跑 6 轮只读调查。
 * 2. resume state：按 (userId, sessionId) 保存当前 handoff 的已读文件、观察记录与
 *    轮次；网关热重载/进程重启中断调查后从断点继续，避免每次重启从头读项目。
 *
 * 只存 app_meta 的文本，写入失败只告警、绝不影响规划主流程。
 */

import { createHash } from 'node:crypto';
import { getAppMetaValue, setAppMetaValue, sqliteRun } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';

export const PLANNING_INVESTIGATION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const PLANNING_INVESTIGATION_RESUME_TTL_MS = 30 * 60 * 1000;
export const PLANNING_INVESTIGATION_CACHE_MAX_CHARS = 200_000;
const CACHE_KEY_PREFIX = 'planning_investigation_cache_v1';
const RESUME_KEY_PREFIX = 'planning_investigation_resume_v1';

export interface PlanningInvestigationResumeState {
  round: number;
  observations: string[];
  visited: string[];
  repeatedActions: number;
  successfulReads: number;
}

interface CachedInvestigationRecord {
  directory: string;
  intentHash: string;
  content: string;
  savedAt: number;
}

interface ResumeInvestigationRecord extends PlanningInvestigationResumeState {
  handoffId: string;
  directory: string;
  intentHash: string;
  savedAt: number;
}

function hashIntent(intent: string): string {
  return createHash('sha256').update(intent).digest('hex').slice(0, 32);
}

function buildCacheKey(userId: string, sessionId: string): string {
  return `${CACHE_KEY_PREFIX}:${userId}:${sessionId}`;
}

function buildResumeKey(userId: string, sessionId: string): string {
  return `${RESUME_KEY_PREFIX}:${userId}:${sessionId}`;
}

function parseRecord(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isFresh(savedAt: unknown, now: number, ttlMs: number): savedAt is number {
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return false;
  if (savedAt > now + 60_000) return false;
  return now - savedAt <= ttlMs;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function loadPlanningInvestigationCache(input: {
  userId: string;
  sessionId: string;
  directory: string;
  intent: string;
  now?: number;
}): string | null {
  const record = parseRecord(getAppMetaValue(buildCacheKey(input.userId, input.sessionId)));
  if (!record) return null;
  const now = input.now ?? Date.now();
  if (!isFresh(record['savedAt'], now, PLANNING_INVESTIGATION_CACHE_TTL_MS)) return null;
  if (record['directory'] !== input.directory) return null;
  if (record['intentHash'] !== hashIntent(input.intent)) return null;
  const content = record['content'];
  if (typeof content !== 'string' || content.trim().length === 0) return null;
  return content;
}

export function savePlanningInvestigationCache(input: {
  userId: string;
  sessionId: string;
  directory: string;
  intent: string;
  content: string;
  now?: number;
}): boolean {
  if (input.content.trim().length === 0) return false;
  if (input.content.length > PLANNING_INVESTIGATION_CACHE_MAX_CHARS) return false;
  const record: CachedInvestigationRecord = {
    directory: input.directory,
    intentHash: hashIntent(input.intent),
    content: input.content,
    savedAt: input.now ?? Date.now(),
  };
  try {
    setAppMetaValue(buildCacheKey(input.userId, input.sessionId), JSON.stringify(record));
    return true;
  } catch (error) {
    logGatewayWarn(
      `[planning-investigation-cache] 写入调查缓存失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

function normalizeResumeState(
  raw: Record<string, unknown>,
): PlanningInvestigationResumeState | null {
  const round = raw['round'];
  const observations = raw['observations'];
  const visited = raw['visited'];
  const repeatedActions = raw['repeatedActions'];
  const successfulReads = raw['successfulReads'];
  if (
    typeof round !== 'number' ||
    !Number.isFinite(round) ||
    !isStringArray(observations) ||
    !isStringArray(visited) ||
    typeof repeatedActions !== 'number' ||
    !Number.isFinite(repeatedActions) ||
    typeof successfulReads !== 'number' ||
    !Number.isFinite(successfulReads)
  ) {
    return null;
  }
  return {
    round: Math.max(0, Math.floor(round)),
    observations,
    visited,
    repeatedActions: Math.max(0, Math.floor(repeatedActions)),
    successfulReads: Math.max(0, Math.floor(successfulReads)),
  };
}

export function loadPlanningInvestigationResumeState(input: {
  userId: string;
  sessionId: string;
  handoffId: string;
  directory: string;
  intent: string;
  now?: number;
}): PlanningInvestigationResumeState | null {
  const record = parseRecord(getAppMetaValue(buildResumeKey(input.userId, input.sessionId)));
  if (!record) return null;
  const now = input.now ?? Date.now();
  if (!isFresh(record['savedAt'], now, PLANNING_INVESTIGATION_RESUME_TTL_MS)) return null;
  if (record['handoffId'] !== input.handoffId) return null;
  if (record['directory'] !== input.directory) return null;
  if (record['intentHash'] !== hashIntent(input.intent)) return null;
  return normalizeResumeState(record);
}

export function savePlanningInvestigationResumeState(input: {
  userId: string;
  sessionId: string;
  handoffId: string;
  directory: string;
  intent: string;
  state: PlanningInvestigationResumeState;
  now?: number;
}): void {
  const record: ResumeInvestigationRecord = {
    handoffId: input.handoffId,
    directory: input.directory,
    intentHash: hashIntent(input.intent),
    savedAt: input.now ?? Date.now(),
    ...input.state,
  };
  try {
    const serialized = JSON.stringify(record);
    if (serialized.length > PLANNING_INVESTIGATION_CACHE_MAX_CHARS) return;
    setAppMetaValue(buildResumeKey(input.userId, input.sessionId), serialized);
  } catch (error) {
    logGatewayWarn(
      `[planning-investigation-cache] 写入调查断点失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function clearPlanningInvestigationResumeState(input: {
  userId: string;
  sessionId: string;
}): void {
  try {
    sqliteRun('DELETE FROM app_meta WHERE key = ?', [
      buildResumeKey(input.userId, input.sessionId),
    ]);
  } catch (error) {
    logGatewayWarn(
      `[planning-investigation-cache] 清理调查断点失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
