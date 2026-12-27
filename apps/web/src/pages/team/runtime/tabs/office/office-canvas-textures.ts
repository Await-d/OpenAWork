import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import { formatSidebarTeamStatus } from '../../data/team-runtime-status.js';

/** 从实时 runtime 状态或旧状态文案回退解析团队运行态。 */
export function resolveOfficeRuntimeStatus(input: {
  runtimeStatus?: AgentTeamsSidebarTeam['status'] | null;
  statusLabel?: string | null;
}): AgentTeamsSidebarTeam['status'] {
  if (input.runtimeStatus) {
    return input.runtimeStatus;
  }

  const normalized = input.statusLabel?.trim() ?? '';
  if (normalized.includes('暂停')) {
    return 'paused';
  }
  if (normalized.includes('失败')) {
    return 'failed';
  }
  if (normalized.includes('完成')) {
    return 'completed';
  }
  if (normalized.includes('空闲')) {
    return 'idle';
  }
  return 'running';
}

export function formatOfficeRuntimeStatus(status: AgentTeamsSidebarTeam['status']): string {
  return formatSidebarTeamStatus(status);
}
