import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { CompetitionCandidateStateView, CompetitionRecordView } from '@openAwork/web-client';
import {
  COMPETITION_CANDIDATE_STATUS_LABELS,
  COMPETITION_STATUS_LABELS,
  isCompetitionCandidateSelectable,
} from './competition-page-model.js';

function CompetitionDiffPreview({ candidate }: { candidate: CompetitionCandidateStateView }) {
  if (!candidate.diff) return null;
  return (
    <div className="compare-competition-diff">
      <div className="compare-competition-diff__summary">
        <span>{candidate.diff.filesChanged} 个文件</span>
        <span>+{candidate.diff.additions}</span>
        <span>-{candidate.diff.deletions}</span>
        {candidate.diff.filesTruncated ? <span>文件列表已截断</span> : null}
      </div>
      <ul className="compare-competition-files">
        {candidate.diff.files.map((file) => (
          <li key={`${file.status}:${file.path}`}>
            <span className="compare-competition-files__status">{file.status}</span>
            <span className="compare-competition-files__path">{file.path}</span>
            <span>{file.binary ? 'binary' : `+${file.additions} -${file.deletions}`}</span>
          </li>
        ))}
      </ul>
      {candidate.diff.patch.length > 0 ? (
        <details className="compare-competition-patch">
          <summary>{candidate.diff.patchTruncated ? '查看 patch（已截断）' : '查看 patch'}</summary>
          <pre>{candidate.diff.patch}</pre>
        </details>
      ) : null}
    </div>
  );
}

function CompetitionCandidateCard({
  record,
  candidate,
  busy,
  cleanupAfterChoose,
  onChoose,
}: {
  record: CompetitionRecordView;
  candidate: CompetitionCandidateStateView;
  busy: boolean;
  cleanupAfterChoose: boolean;
  onChoose: (candidateId: string, cleanupUnselected: boolean) => void;
}) {
  const navigate = useNavigate();
  const selectable = isCompetitionCandidateSelectable(record, candidate);
  const chosen = record.chosenCandidateId === candidate.id;
  return (
    <article
      className="compare-card compare-competition-card"
      data-status={candidate.status}
      data-chosen={chosen}
    >
      <header className="compare-card__head">
        <div className="compare-card__title">
          <strong>{candidate.modelLabel ?? candidate.modelId}</strong>
          <span>{candidate.providerName ?? candidate.providerId}</span>
        </div>
        <span className="compare-status" data-status={candidate.status}>
          {COMPETITION_CANDIDATE_STATUS_LABELS[candidate.status]}
        </span>
      </header>
      <div className="compare-card__stats">
        <span>耗时 {candidate.durationMs}ms</span>
        <span>成本 {candidate.costUsd === null ? '未知' : `$${candidate.costUsd.toFixed(4)}`}</span>
        {candidate.branch ? <span>分支 {candidate.branch}</span> : null}
        {candidate.worktreeCleanedAt ? <span>worktree 已清理</span> : null}
      </div>
      {candidate.worktreePath ? (
        <code className="compare-competition-path">{candidate.worktreePath}</code>
      ) : null}
      {candidate.error ? <p className="compare-card__error">{candidate.error}</p> : null}
      {candidate.cleanupError ? (
        <p className="compare-card__error">清理失败：{candidate.cleanupError}</p>
      ) : null}
      {candidate.resultText ? (
        <pre className="compare-card__text compare-competition-result">{candidate.resultText}</pre>
      ) : null}
      <CompetitionDiffPreview candidate={candidate} />
      <div className="compare-competition-card__actions">
        {candidate.sessionId ? (
          <button
            type="button"
            className="compare-link-btn"
            onClick={() => void navigate(`/chat/${candidate.sessionId}`)}
          >
            打开候选会话
          </button>
        ) : null}
        {selectable ? (
          <button
            type="button"
            className="compare-btn compare-btn--primary"
            disabled={busy}
            onClick={() => onChoose(candidate.id, cleanupAfterChoose)}
          >
            选为优胜并合并
          </button>
        ) : null}
        {chosen ? <span className="compare-competition-chosen">已选优</span> : null}
      </div>
    </article>
  );
}

export function CompetitionPanel({
  competition,
  busy,
  onCancel,
  onChoose,
  onCleanup,
}: {
  competition: CompetitionRecordView;
  busy: boolean;
  onCancel: () => void;
  onChoose: (candidateId: string, cleanupUnselected: boolean) => void;
  onCleanup: () => void;
}) {
  const [cleanupAfterChoose, setCleanupAfterChoose] = useState(true);
  const running = competition.status === 'running';
  const remainingWorktrees = competition.candidates.filter(
    (candidate) => candidate.worktreePath && candidate.worktreeCleanedAt === null,
  );
  return (
    <section className="compare-results compare-competition" aria-label="隔离竞赛结果">
      <div className="compare-results__summary">
        <span>竞赛状态：{COMPETITION_STATUS_LABELS[competition.status]}</span>
        <span>仓库：{competition.repoRoot}</span>
        <span>baseRef：{competition.baseRef ?? 'HEAD'}</span>
        <span>候选 {competition.candidates.length}</span>
        <span>累计成本 ${competition.totalCostUsd.toFixed(4)}</span>
        <span>
          成本预算{' '}
          {competition.maxCostUsd === null ? '不限' : `$${competition.maxCostUsd.toFixed(4)}`}
        </span>
      </div>
      {competition.error ? (
        <div className="compare-error" role="alert">
          {competition.error}
        </div>
      ) : null}
      {competition.mergeNote ? (
        <p className="compare-results__note">
          {competition.mergeNote}
          {competition.mergeCommit ? ` · commit ${competition.mergeCommit.slice(0, 12)}` : ''}
        </p>
      ) : null}
      <div className="compare-competition-toolbar">
        {running ? (
          <button
            type="button"
            className="compare-btn compare-btn--danger"
            onClick={onCancel}
            disabled={busy}
          >
            取消竞赛
          </button>
        ) : null}
        {remainingWorktrees.length > 0 ? (
          <label className="compare-competition-checkbox">
            <input
              type="checkbox"
              checked={cleanupAfterChoose}
              onChange={(event) => setCleanupAfterChoose(event.target.checked)}
              disabled={busy}
            />
            合并后自动清理未选中的 worktree
          </label>
        ) : null}
        {!running && remainingWorktrees.length > 0 ? (
          <button type="button" className="compare-btn" onClick={onCleanup} disabled={busy}>
            一键清理未选中 worktree
          </button>
        ) : null}
      </div>
      <div className="compare-grid">
        {competition.candidates.map((candidate) => (
          <CompetitionCandidateCard
            key={candidate.id}
            record={competition}
            candidate={candidate}
            busy={busy}
            cleanupAfterChoose={cleanupAfterChoose}
            onChoose={onChoose}
          />
        ))}
      </div>
    </section>
  );
}
