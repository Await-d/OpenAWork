import type {
  CompetitionCandidateStateView,
  CompetitionCandidateStatusView,
  CompetitionPermissionModeView,
  CompetitionRecordView,
  CompetitionStatusView,
} from '@openAwork/web-client';

export const COMPETITION_STATUS_LABELS: Record<CompetitionStatusView, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export const COMPETITION_CANDIDATE_STATUS_LABELS: Record<CompetitionCandidateStatusView, string> = {
  pending: '等待中',
  creating_worktree: '创建 worktree',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  timeout: '超时',
  cancelled: '已取消',
};

export const COMPETITION_PERMISSION_LABELS: Record<CompetitionPermissionModeView, string> = {
  yolo: '完全自动批准（yolo）',
  'auto-edit': '仅文件编辑自动批准（auto-edit）',
  ask: '需要人工审批（ask，可能停滞）',
};

export const COMPETITION_DEFAULT_TIMEOUT_MS = 600_000;

export function isCompetitionTerminal(record: CompetitionRecordView): boolean {
  return record.status !== 'running';
}

export function isCompetitionCandidateSelectable(
  record: CompetitionRecordView,
  candidate: CompetitionCandidateStateView,
): boolean {
  return (
    record.status !== 'running' &&
    record.chosenCandidateId === null &&
    candidate.status === 'completed' &&
    candidate.worktreeCleanedAt === null &&
    candidate.worktreePath !== null
  );
}

export function countCompetitionCandidatesByStatus(
  record: CompetitionRecordView,
): Record<CompetitionCandidateStatusView, number> {
  const counts: Record<CompetitionCandidateStatusView, number> = {
    pending: 0,
    creating_worktree: 0,
    running: 0,
    completed: 0,
    failed: 0,
    timeout: 0,
    cancelled: 0,
  };
  for (const candidate of record.candidates) {
    counts[candidate.status] += 1;
  }
  return counts;
}

export function formatCompetitionRepoRoot(repoRoot: string): string {
  const trimmed = repoRoot.replace(/\/+$/, '');
  return trimmed.length > 0 ? trimmed : '/';
}
