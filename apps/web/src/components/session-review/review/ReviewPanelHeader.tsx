import type { ReactNode } from 'react';
import type { SessionFileReviewDecision } from '@openAwork/web-client';
import './ReviewPanelHeader.css';
import { CHANGE_SCOPE_OPTIONS, type ChangeScope } from './review-panel-model.js';

export interface ReviewPanelHeaderProps {
  readonly bulkActionableCount: number;
  readonly bulkPending: SessionFileReviewDecision | null;
  readonly changeScope: ChangeScope;
  readonly onAcceptAll: () => void;
  readonly onChangeScope: (scope: ChangeScope) => void;
  readonly onClose?: () => void;
  readonly onRejectAll: () => void;
  /** 审查面板的二级分区切换器（文件变更 / 产物），由调用方构造。 */
  readonly sectionSwitcher?: ReactNode;
  /** diff 专属控件（变更范围 / 批量审查）是否可见；产物分区应传 false。 */
  readonly showDiffControls?: boolean;
  readonly status: string;
}

function LayersIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="14"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
      width="14"
    >
      <path d="M12 2L2 7l10 5 10-5-10-5z" />
      <path d="M2 17l10 5 10-5" />
      <path d="M2 12l10 5 10-5" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="14"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
      width="14"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function CloseButton({ onClose }: { readonly onClose: () => void }) {
  return (
    <button
      type="button"
      aria-label="收起审查面板"
      className="review-panel-header__close-button"
      onClick={onClose}
    >
      <CloseIcon />
    </button>
  );
}

function SegmentedButton({
  active,
  label,
  onClick,
}: {
  readonly active: boolean;
  readonly label: string;
  readonly onClick: () => void;
}) {
  const className = active
    ? 'review-panel-header__segmented-button review-panel-header__segmented-button--active'
    : 'review-panel-header__segmented-button';

  return (
    <button type="button" aria-pressed={active} className={className} onClick={onClick}>
      {label}
    </button>
  );
}

function BulkReviewButtons({
  actionableCount,
  onAcceptAll,
  onRejectAll,
  pending,
}: {
  readonly actionableCount: number;
  readonly onAcceptAll: () => void;
  readonly onRejectAll: () => void;
  readonly pending: SessionFileReviewDecision | null;
}) {
  const disabled = actionableCount === 0 || pending !== null;

  return (
    <div role="group" aria-label="批量审查" className="review-panel-header__bulk-group">
      <button
        aria-label={`全部接受当前范围的 ${actionableCount} 个待审查文件`}
        className="review-panel-header__bulk-button review-panel-header__bulk-button--accept"
        disabled={disabled}
        onClick={onAcceptAll}
        title={`接受当前范围内 ${actionableCount} 个待审查文件`}
        type="button"
      >
        {pending === 'accepted' ? '接受中…' : '全部接受'}
      </button>
      <button
        aria-label={`全部拒绝当前范围的 ${actionableCount} 个待审查文件`}
        className="review-panel-header__bulk-button review-panel-header__bulk-button--reject"
        disabled={disabled}
        onClick={onRejectAll}
        title={`拒绝当前范围内 ${actionableCount} 个待审查文件`}
        type="button"
      >
        {pending === 'rejected' ? '拒绝中…' : '全部拒绝'}
      </button>
    </div>
  );
}

export function ReviewPanelHeader({
  bulkActionableCount,
  bulkPending,
  changeScope,
  onAcceptAll,
  onChangeScope,
  onClose,
  onRejectAll,
  sectionSwitcher,
  showDiffControls = true,
  status,
}: ReviewPanelHeaderProps) {
  return (
    <div className="review-panel-header">
      <div className="review-panel-header__top">
        <div className="review-panel-header__identity">
          <span className="review-panel-header__title">
            <LayersIcon />
            审查
          </span>
          <span className="review-panel-header__status" title={status}>
            {status}
          </span>
        </div>

        {onClose !== undefined ? <CloseButton onClose={onClose} /> : null}
      </div>

      <div className="review-panel-header__controls">
        {sectionSwitcher}

        {showDiffControls ? (
          <>
            <div
              role="group"
              aria-label="变更范围"
              className="review-panel-header__segmented-group"
            >
              {CHANGE_SCOPE_OPTIONS.map((scope) => (
                <SegmentedButton
                  key={scope.value}
                  active={changeScope === scope.value}
                  label={scope.label}
                  onClick={() => onChangeScope(scope.value)}
                />
              ))}
            </div>

            {/* 对比布局切换不在这里：它属于「看 diff 时」的操作，放在代码区浮条上
                （那里与内容同处一屏）。同一功能两个入口必然出现两套状态解释。 */}

            <BulkReviewButtons
              actionableCount={bulkActionableCount}
              onAcceptAll={onAcceptAll}
              onRejectAll={onRejectAll}
              pending={bulkPending}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}
