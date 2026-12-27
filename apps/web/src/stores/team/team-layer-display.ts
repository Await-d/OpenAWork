import type { TeamRoleLayer } from './team-events.js';

function trimLower(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isQaIdentity(personaKey: string | null | undefined, specialty?: string | null): boolean {
  const persona = trimLower(personaKey);
  const spec = trimLower(specialty);
  return (
    spec === 'qa' ||
    persona === 'executor:qa' ||
    persona.startsWith('executor:qa:') ||
    persona.startsWith('tester:')
  );
}

function normalizeDisplayLayer(value: string | null | undefined): TeamRoleLayer | null {
  switch (typeof value === 'string' ? value.trim() : '') {
    case 'user':
    case 'reception':
    case 'pm1':
    case 'pm2':
    case 'executor':
    case 'tester':
    case 'reviewer':
      return value!.trim() as TeamRoleLayer;
    default:
      return null;
  }
}

/**
 * 展示层映射：网关权威层只有 executor/reviewer；QA（测试验证工程师）在
 * 执行层下作为专长槽位运行。前端统一把 `executor:qa` 会话展示到「测试层」
 * 泳道/工作流节点，避免测试层永远为空，同时不改动后端 handoff 协议。
 */
export function resolveDisplayRoleLayer(input: {
  roleLayer?: string | null;
  personaKey?: string | null;
  specialty?: string | null;
}): TeamRoleLayer {
  const layer = normalizeDisplayLayer(input.roleLayer) ?? 'reception';
  if (layer === 'executor' && isQaIdentity(input.personaKey, input.specialty)) {
    return 'tester';
  }
  return layer;
}

function extractAssignedMemberIdentity(
  payload: unknown,
): { personaKey?: string | null; specialty?: string | null } | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const member = record['assignedMember'];
  if (typeof member !== 'object' || member === null || Array.isArray(member)) {
    return null;
  }
  const memberRecord = member as Record<string, unknown>;
  return {
    personaKey: typeof memberRecord['personaKey'] === 'string' ? memberRecord['personaKey'] : null,
    specialty: typeof memberRecord['specialty'] === 'string' ? memberRecord['specialty'] : null,
  };
}

function isQaHandoffPayload(payload: unknown): boolean {
  const member = extractAssignedMemberIdentity(payload);
  if (member && isQaIdentity(member.personaKey, member.specialty)) {
    return true;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return false;
  }
  const profile = (payload as Record<string, unknown>)['taskProfile'];
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) {
    return false;
  }
  return (profile as Record<string, unknown>)['kind'] === 'verify';
}

/** handoff 的事件/快照展示层映射（原始 toRoleLayer 仍是 executor，仅 UI 投影到 tester）。 */
export function resolveDisplayHandoffLayer(
  roleLayer: string | null | undefined,
  payload?: unknown,
): TeamRoleLayer | string {
  const normalized = typeof roleLayer === 'string' ? roleLayer.trim() : '';
  if (normalized === 'executor' && isQaHandoffPayload(payload)) {
    return 'tester';
  }
  return normalized || roleLayer || 'executor';
}

/** 团队编制槽位的展示层：`executor:qa` 测试验证槽位归入测试层。 */
export function resolveDisplayRosterLayer(slot: {
  layer?: string | null;
  specialty?: string | null;
  personaKey?: string | null;
}): TeamRoleLayer | null {
  const raw = normalizeDisplayLayer(slot.layer);
  if (!raw) return null;
  if (raw === 'executor' && isQaIdentity(slot.personaKey, slot.specialty)) {
    return 'tester';
  }
  return raw;
}
