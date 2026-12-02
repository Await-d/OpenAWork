import type { SessionFileDiffEntry, SessionFileReviewDecision } from '@openAwork/web-client';
import { formatReviewDecision } from './review-panel-model.js';
import './ReviewPanelFileActions.css';

export interface ReviewPanelDecisionBadgeProps {
  /**
   * 该文件相对会话开始没有净变更（改动被全部回滚，或一来一回互相抵消）。
   *
   * 注意它**不是**「最近一次操作是回滚」——合并后的卡片代表整个文件，块级回滚
   * 只撤销了其中一处、其余改动仍在，那时显示「已回滚」会让用户以为整份文件都撤了。
   */
  readonly noNetChange: boolean;
  /** 该文件只剩回滚记录（没有任何可审查的 Agent 变更）。 */
  readonly reverted: boolean;
  readonly reviewStatus?: SessionFileReviewDecision;
}

/**
 * 文件卡片的审查结论徽章。
 *
 * 入参刻意不是整条 diff 记录：合并后的「文件级」条目并没有单一的审查结论
 * （可能部分是「已接受」、部分是「待审查」），结论口径由调用方按组算好再传进来。
 *
 * 优先级不可颠倒：审查结论（用户的决定）> 只剩回滚记录 > 净变更为零。
 * 整文件被拒绝时后两条同时成立，但「已拒绝」才是用户做过的那件事。
 */
export function ReviewPanelDecisionBadge({
  noNetChange,
  reverted,
  reviewStatus,
}: ReviewPanelDecisionBadgeProps) {
  if (reviewStatus) {
    return (
      <span className={`review-panel-review-badge review-panel-review-badge--${reviewStatus}`}>
        {formatReviewDecision(reviewStatus)}
      </span>
    );
  }
  if (reverted) {
    return (
      <span className="review-panel-review-badge review-panel-review-badge--reverted">已回滚</span>
    );
  }
  if (noNetChange) {
    return (
      <span className="review-panel-review-badge review-panel-review-badge--reverted">
        无净变更
      </span>
    );
  }
  return null;
}

function CheckIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="12"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.5"
      viewBox="0 0 24 24"
      width="12"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function RevertIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="12"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.5"
      viewBox="0 0 24 24"
      width="12"
    >
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

export interface ReviewPanelFileRowActionsProps {
  /** 该文件是否还能提交「接受」——已全部接受的组没有可提交的记录。 */
  readonly acceptDisabled: boolean;
  readonly acceptTitle?: string;
  readonly busy: boolean;
  /** 合并后的文件级条目，仅用于 aria-label / title 里的文件名。 */
  readonly file: SessionFileDiffEntry;
  readonly onAccept: () => void;
  readonly onReject: () => void;
  readonly pending: boolean;
  /** 该文件是否还能提交「拒绝」——已全部拒绝的组没有可回滚的记录。 */
  readonly rejectDisabled: boolean;
  readonly rejectTitle?: string;
}

export function ReviewPanelFileRowActions({
  acceptDisabled,
  acceptTitle,
  busy,
  file,
  onAccept,
  onReject,
  pending,
  rejectDisabled,
  rejectTitle,
}: ReviewPanelFileRowActionsProps) {
  const disabled = busy || pending;

  // 只放操作按钮：审查状态徽章由调用方渲染到文件卡片的元信息行，
  // 否则徽章会在窄侧栏里与文件名抢横向空间（见 ReviewPanelFileList）。
  return (
    <div className="review-panel-file-row-actions">
      <button
        aria-label={`接受 ${file.file}`}
        className="review-panel-file-row-actions__button review-panel-file-row-actions__button--accept"
        disabled={disabled || acceptDisabled}
        onClick={onAccept}
        title={acceptTitle}
        type="button"
      >
        <CheckIcon />
      </button>
      <button
        aria-label={`拒绝 ${file.file}`}
        className="review-panel-file-row-actions__button review-panel-file-row-actions__button--reject"
        disabled={disabled || rejectDisabled}
        onClick={onReject}
        title={rejectTitle}
        type="button"
      >
        <RevertIcon />
      </button>
    </div>
  );
}
