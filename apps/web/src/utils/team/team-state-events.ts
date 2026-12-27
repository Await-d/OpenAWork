/**
 * Team 本地现场（打开状态 / 布局）与工作台现场同步之间的桥接事件。
 *
 * 团队页的历史状态散落在 localStorage（`teamV2.*`），不像 chat 那样都在 uiState
 * store 里。`workspace-state-sync` 通过这两个事件感知「本地有改动需要推送」与
 * 「远端快照已回灌，请重新读取」。
 */

export const TEAM_STATE_CHANGED_EVENT = 'openawork:team-state-changed';
export const TEAM_STATE_APPLIED_EVENT = 'openawork:team-state-applied';

export function notifyTeamStateChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(TEAM_STATE_CHANGED_EVENT));
}

export function notifyTeamStateApplied(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(TEAM_STATE_APPLIED_EVENT));
}
