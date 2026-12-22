import { describe, expect, it } from 'vitest';
import type { CompetitionCandidateStateView, CompetitionRecordView } from '@openAwork/web-client';
import {
  COMPETITION_CANDIDATE_STATUS_LABELS,
  COMPETITION_STATUS_LABELS,
  countCompetitionCandidatesByStatus,
  formatCompetitionRepoRoot,
  isCompetitionCandidateSelectable,
  isCompetitionTerminal,
} from './competition-page-model.js';

const BASE_RECORD: CompetitionRecordView = {
  id: 'comp-1',
  userId: 'u-1',
  repoRoot: '/ws/repo/',
  baseRef: 'HEAD',
  prompt: 'task',
  system: null,
  permissionMode: 'yolo',
  timeoutMs: 600000,
  maxCostUsd: null,
  totalCostUsd: 0,
  cleanupOnCancel: true,
  status: 'completed',
  error: null,
  cancelRequested: false,
  chosenCandidateId: null,
  mergedAt: null,
  mergeCommit: null,
  mergeStatus: null,
  mergeNote: null,
  createdAt: '',
  updatedAt: '',
  completedAt: '',
  candidates: [],
};

const CANDIDATE: CompetitionCandidateStateView = {
  id: 'cand-1',
  providerId: 'p1',
  modelId: 'm1',
  modelLabel: 'Model 1',
  providerName: 'Provider 1',
  status: 'completed',
  sessionId: 's-1',
  worktreePath: '/ws/.openawork-worktrees/repo/c1',
  branch: 'openawork/competition-1-cand-1',
  baseRef: 'HEAD',
  baseCommit: 'abc',
  resultText: 'done',
  error: null,
  durationMs: 123,
  costUsd: null,
  inputPricePerMillion: null,
  outputPricePerMillion: null,
  diff: null,
  startedAt: null,
  completedAt: null,
  worktreeCleanedAt: null,
  cleanupError: null,
};

describe('competition-page-model', () => {
  it('状态标签与仓库路径格式化', () => {
    expect(COMPETITION_STATUS_LABELS.running).toBe('运行中');
    expect(COMPETITION_CANDIDATE_STATUS_LABELS.timeout).toBe('超时');
    expect(formatCompetitionRepoRoot('/ws/repo/')).toBe('/ws/repo');
    expect(formatCompetitionRepoRoot('')).toBe('/');
  });

  it('仅终态且未选优时已完成候选可合并；已清理/运行中不可', () => {
    expect(isCompetitionTerminal(BASE_RECORD)).toBe(true);
    expect(isCompetitionTerminal({ ...BASE_RECORD, status: 'running' })).toBe(false);
    expect(isCompetitionCandidateSelectable(BASE_RECORD, CANDIDATE)).toBe(true);
    expect(
      isCompetitionCandidateSelectable({ ...BASE_RECORD, chosenCandidateId: 'cand-1' }, CANDIDATE),
    ).toBe(false);
    expect(
      isCompetitionCandidateSelectable(BASE_RECORD, {
        ...CANDIDATE,
        worktreeCleanedAt: '2026-12-15T00:00:00.000Z',
      }),
    ).toBe(false);
    expect(isCompetitionCandidateSelectable(BASE_RECORD, { ...CANDIDATE, status: 'failed' })).toBe(
      false,
    );
  });

  it('按状态计数', () => {
    const counts = countCompetitionCandidatesByStatus({
      ...BASE_RECORD,
      candidates: [
        CANDIDATE,
        { ...CANDIDATE, id: 'cand-2', status: 'failed' },
        { ...CANDIDATE, id: 'cand-3', status: 'failed' },
      ],
    });
    expect(counts.completed).toBe(1);
    expect(counts.failed).toBe(2);
    expect(counts.running).toBe(0);
  });
});
