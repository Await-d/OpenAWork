import type { TeamRuntimeAlert } from './team-failure-policy.js';
import { trackTeamRuntimeAlertTransition } from './team-runtime-telemetry.js';
import { clearTeamRuntimeAlertControl } from './team-runtime-alert-control-store.js';

export interface TeamRuntimeAlertState extends TeamRuntimeAlert {
  firstDetectedAt: number;
  lastDetectedAt: number;
  occurrenceCount: number;
  resolvedAt: number | null;
  status: 'ongoing' | 'open' | 'reopened' | 'resolved';
}

const activeAlertsByUser = new Map<string, Map<TeamRuntimeAlert['code'], TeamRuntimeAlertState>>();
const recentResolvedAlertsByUser = new Map<string, TeamRuntimeAlertState[]>();
const MAX_RESOLVED_ALERTS = 50;

function cloneState(state: TeamRuntimeAlertState): TeamRuntimeAlertState {
  return { ...state };
}

function resolveAlertBucketKey(userId: string, scopeKey?: string): string {
  return scopeKey ? `${userId}\u0000${scopeKey}` : userId;
}

function getActiveBucket(
  userId: string,
  scopeKey?: string,
): Map<TeamRuntimeAlert['code'], TeamRuntimeAlertState> {
  const key = resolveAlertBucketKey(userId, scopeKey);
  const bucket = activeAlertsByUser.get(key);
  if (bucket) {
    return bucket;
  }
  const next = new Map<TeamRuntimeAlert['code'], TeamRuntimeAlertState>();
  activeAlertsByUser.set(key, next);
  return next;
}

function getResolvedBucket(userId: string, scopeKey?: string): TeamRuntimeAlertState[] {
  const key = resolveAlertBucketKey(userId, scopeKey);
  const bucket = recentResolvedAlertsByUser.get(key);
  if (bucket) {
    return bucket;
  }
  const next: TeamRuntimeAlertState[] = [];
  recentResolvedAlertsByUser.set(key, next);
  return next;
}

function takeRecentlyResolvedAlert(
  userId: string,
  code: TeamRuntimeAlert['code'],
  scopeKey?: string,
): TeamRuntimeAlertState | null {
  const bucket = getResolvedBucket(userId, scopeKey);
  const index = bucket.findIndex((item) => item.code === code);
  if (index < 0) {
    return null;
  }
  const [resolved] = bucket.splice(index, 1);
  return resolved ?? null;
}

export function reconcileTeamRuntimeAlerts(input: {
  alerts: TeamRuntimeAlert[];
  capturedAtMs: number;
  /**
   * 控制记录作用域键。默认 undefined 表示用户级全局控制；与 scopeKey 语义不同时
   * （例如 workspace 级控制搭配 session 级诊断桶），某作用域内的告警 resolved 不会
   * 越权清除另一个作用域的控制记录。
   */
  controlScopeKey?: string;
  /** 内存告警状态桶作用域键；undefined 表示原有用户级全局桶。 */
  scopeKey?: string;
  userId: string;
}): {
  activeAlerts: TeamRuntimeAlertState[];
  recentResolvedAlerts: TeamRuntimeAlertState[];
} {
  const activeAlerts = getActiveBucket(input.userId, input.scopeKey);
  const recentResolvedAlerts = getResolvedBucket(input.userId, input.scopeKey);
  const seen = new Set<TeamRuntimeAlert['code']>();

  for (const alert of input.alerts) {
    seen.add(alert.code);
    const existing = activeAlerts.get(alert.code);
    if (!existing) {
      const previouslyResolved = takeRecentlyResolvedAlert(
        input.userId,
        alert.code,
        input.scopeKey,
      );
      const next: TeamRuntimeAlertState = {
        ...alert,
        firstDetectedAt: input.capturedAtMs,
        lastDetectedAt: input.capturedAtMs,
        occurrenceCount: 1,
        resolvedAt: null,
        status: previouslyResolved ? 'reopened' : 'open',
      };
      activeAlerts.set(alert.code, next);
      trackTeamRuntimeAlertTransition({
        alertCode: alert.code,
        severity: alert.severity,
        transition: previouslyResolved ? 'reopened' : 'opened',
      });
      continue;
    }

    existing.message = alert.message;
    existing.severity = alert.severity;
    existing.suggestedAction = alert.suggestedAction;
    existing.lastDetectedAt = input.capturedAtMs;
    existing.occurrenceCount += 1;
    existing.status = 'ongoing';
  }

  for (const [code, state] of activeAlerts.entries()) {
    if (seen.has(code)) {
      continue;
    }
    activeAlerts.delete(code);
    const resolved: TeamRuntimeAlertState = {
      ...state,
      resolvedAt: input.capturedAtMs,
      status: 'resolved',
    };
    const controlScopeMatchesStateScope =
      input.controlScopeKey === undefined
        ? input.scopeKey === undefined
        : input.controlScopeKey === input.scopeKey;
    if (controlScopeMatchesStateScope) {
      clearTeamRuntimeAlertControl({
        alertCode: code,
        ...(input.controlScopeKey ? { scopeKey: input.controlScopeKey } : {}),
        userId: input.userId,
      });
    }
    recentResolvedAlerts.unshift(resolved);
    if (recentResolvedAlerts.length > MAX_RESOLVED_ALERTS) {
      recentResolvedAlerts.splice(MAX_RESOLVED_ALERTS);
    }
    trackTeamRuntimeAlertTransition({
      alertCode: code,
      severity: state.severity,
      transition: 'resolved',
    });
  }

  return {
    activeAlerts: listActiveTeamRuntimeAlerts(input.userId, input.scopeKey),
    recentResolvedAlerts: listResolvedTeamRuntimeAlerts(input.userId, 10, input.scopeKey),
  };
}

export function listActiveTeamRuntimeAlerts(
  userId: string,
  scopeKey?: string,
): TeamRuntimeAlertState[] {
  return Array.from(getActiveBucket(userId, scopeKey).values())
    .sort((left, right) => {
      const severityRank = (value: TeamRuntimeAlertState['severity']) =>
        value === 'critical' ? 0 : value === 'warning' ? 1 : 2;
      const bySeverity = severityRank(left.severity) - severityRank(right.severity);
      if (bySeverity !== 0) {
        return bySeverity;
      }
      return right.lastDetectedAt - left.lastDetectedAt;
    })
    .map(cloneState);
}

export function listResolvedTeamRuntimeAlerts(
  userId: string,
  limit = 10,
  scopeKey?: string,
): TeamRuntimeAlertState[] {
  return getResolvedBucket(userId, scopeKey).slice(0, limit).map(cloneState);
}

export function __resetTeamRuntimeAlertStoreForTesting(): void {
  activeAlertsByUser.clear();
  recentResolvedAlertsByUser.clear();
}
