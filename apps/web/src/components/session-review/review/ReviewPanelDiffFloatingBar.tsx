import { useEffect, useRef, useState } from 'react';
import { SPLIT_MIN_CONTAINER_WIDTH } from '@openAwork/shared-ui';
import './ReviewPanelDiffFloatingBar.css';
import { DIFF_VIEW_MODE_OPTIONS, type DiffViewMode } from './review-panel-model.js';

function resolveViewModeLabel(mode: DiffViewMode): string {
  return DIFF_VIEW_MODE_OPTIONS.find((option) => option.value === mode)?.label ?? mode;
}

function ChevronIcon({ direction }: { readonly direction: 'up' | 'down' }) {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="12"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.2"
      viewBox="0 0 24 24"
      width="12"
    >
      {direction === 'up' ? <path d="m18 15-6-6-6 6" /> : <path d="m6 9 6 6 6-6" />}
    </svg>
  );
}

function ColumnsIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="12"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
      width="12"
    >
      <rect height="18" rx="2" width="18" x="3" y="3" />
      <path d="M12 3v18" />
    </svg>
  );
}

function ViewModeMenu({
  degradedToUnified,
  onChange,
  splitAvailable,
  viewMode,
}: {
  readonly degradedToUnified: boolean;
  readonly onChange: (mode: DiffViewMode) => void;
  readonly splitAvailable: boolean;
  readonly viewMode: DiffViewMode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const closeOnOutsidePointer = (event: PointerEvent): void => {
      if (rootRef.current?.contains(event.target as Node)) {
        return;
      }
      setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  const splitHint = splitAvailable
    ? '并排显示修改前后的内容'
    : `面板至少需要 ${SPLIT_MIN_CONTAINER_WIDTH}px 宽才能并排显示，把面板拖宽后可用`;

  return (
    <div className="review-panel-diff-bar__menu" ref={rootRef}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`对比布局：${resolveViewModeLabel(viewMode)}`}
        className="review-panel-diff-bar__button"
        onClick={() => setOpen((previous) => !previous)}
        title={
          degradedToUnified
            ? `面板宽度不足 ${SPLIT_MIN_CONTAINER_WIDTH}px，已临时按上下展示；拖宽后自动生效`
            : '切换对比布局'
        }
        type="button"
      >
        <ColumnsIcon />
        <span className="review-panel-diff-bar__label">{resolveViewModeLabel(viewMode)}</span>
        <ChevronIcon direction="up" />
      </button>
      {open ? (
        <div aria-label="对比布局" className="review-panel-diff-bar__menu-list" role="menu">
          {DIFF_VIEW_MODE_OPTIONS.map((option) => {
            const mode = option.value;
            const disabled = mode === 'split' && !splitAvailable;
            const active = mode === viewMode;
            const className = active
              ? 'review-panel-diff-bar__menu-item review-panel-diff-bar__menu-item--active'
              : 'review-panel-diff-bar__menu-item';
            return (
              <button
                aria-current={active ? 'true' : undefined}
                className={className}
                disabled={disabled}
                key={mode}
                onClick={() => {
                  onChange(mode);
                  setOpen(false);
                }}
                role="menuitemradio"
                title={mode === 'split' ? splitHint : '单栏上下排布，窄面板下更易读'}
                type="button"
              >
                {option.label}
                {mode === 'split' && !splitAvailable ? (
                  <span className="review-panel-diff-bar__menu-hint">宽度不足</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export interface ReviewPanelDiffFloatingBarProps {
  /** 视口顶部所在变更块（0 基），由 `UnifiedCodeDiff` 跟随滚动上报。 */
  readonly activeChangeIndex: number;
  readonly busy: boolean;
  /** 当前文件还能不能提交「保留」——全部变更已接受时不可用。 */
  readonly canAccept: boolean;
  /** 当前文件还能不能提交「撤销」——没有可回滚记录时不可用。 */
  readonly canReject: boolean;
  readonly changeCount: number;
  /**
   * 用户选了「左右对比」但面板宽度不足，当前按上下渲染。
   *
   * 选择必须保留（拖宽后自动生效），所以这里不改 `diffViewMode`，
   * 只把「此刻没生效」这件事说清楚。
   */
  readonly degradedToUnified: boolean;
  readonly diffViewMode: DiffViewMode;
  readonly onAccept: () => void;
  readonly onGoNext: () => void;
  readonly onGoPrev: () => void;
  readonly onReject: () => void;
  readonly onChangeViewMode: (mode: DiffViewMode) => void;
  /** 该文件是否已有审查请求在途（按钮文案据此变成「保留中…」）。 */
  readonly pending: boolean;
  readonly pendingDecision: 'accepted' | 'rejected' | null;
  readonly splitAvailable: boolean;
}

/**
 * 覆盖在 diff 代码区底部的操作条。
 *
 * 刻意只放「作用于当前文件 / 当前 diff」的动作：跨文件的批量审查仍在 header，
 * 变更范围筛选也在 header——浮条一旦承载全局操作，就会出现两个入口对同一
 * 状态各自解释的情况（例如浮条显示「保留」是整批还是这个文件）。
 */
export function ReviewPanelDiffFloatingBar({
  activeChangeIndex,
  busy,
  canAccept,
  canReject,
  changeCount,
  degradedToUnified,
  diffViewMode,
  onAccept,
  onChangeViewMode,
  onGoNext,
  onGoPrev,
  onReject,
  pending,
  pendingDecision,
  splitAvailable,
}: ReviewPanelDiffFloatingBarProps) {
  /**
   * 导航只在 unified 布局成立：split 的解析结果没有「变更块」这一层，
   * 与块级回滚「仅 unified」是同一个约束。这里保持按钮可见但置灰——
   * 隐藏会让浮条宽度随布局跳动，用户也不知道为什么功能消失了。
   */
  const navigationAvailable = diffViewMode === 'unified' && changeCount > 0;
  const navigationHint =
    diffViewMode === 'split'
      ? '左右对比下无法按变更跳转，切回上下对比可用'
      : '该文件没有可跳转的变更块';
  const interactionDisabled = busy || pending;
  const prevDisabled = !navigationAvailable || activeChangeIndex <= 0;
  const nextDisabled = !navigationAvailable || activeChangeIndex >= changeCount - 1;

  return (
    <div aria-label="Diff 操作" className="review-panel-diff-bar" role="toolbar">
      <div aria-label="变更导航" className="review-panel-diff-bar__group" role="group">
        <button
          aria-label="上一处变更"
          className="review-panel-diff-bar__icon-button"
          disabled={prevDisabled}
          onClick={onGoPrev}
          title={navigationAvailable ? '跳到上一处变更' : navigationHint}
          type="button"
        >
          <ChevronIcon direction="up" />
        </button>
        <span
          aria-live="polite"
          className="review-panel-diff-bar__counter"
          title={
            navigationAvailable
              ? `第 ${activeChangeIndex + 1} 处，共 ${changeCount} 处`
              : navigationHint
          }
        >
          {navigationAvailable ? `${activeChangeIndex + 1}/${changeCount}` : '—'}
        </span>
        <button
          aria-label="下一处变更"
          className="review-panel-diff-bar__icon-button"
          disabled={nextDisabled}
          onClick={onGoNext}
          title={navigationAvailable ? '跳到下一处变更' : navigationHint}
          type="button"
        >
          <ChevronIcon direction="down" />
        </button>
      </div>

      <span aria-hidden="true" className="review-panel-diff-bar__divider" />

      <button
        className="review-panel-diff-bar__button review-panel-diff-bar__button--accept"
        disabled={interactionDisabled || !canAccept}
        onClick={onAccept}
        title={canAccept ? '接受这个文件的全部变更' : '该文件的变更都已被接受，或只剩已回滚的记录'}
        type="button"
      >
        {pending && pendingDecision === 'accepted' ? '保留中…' : '保留'}
      </button>
      <button
        className="review-panel-diff-bar__button review-panel-diff-bar__button--reject"
        disabled={interactionDisabled || !canReject}
        onClick={onReject}
        title={
          canReject
            ? '拒绝这个文件的变更并回滚到本次会话开始前'
            : '该文件的变更都已被拒绝，或已没有可回滚的记录'
        }
        type="button"
      >
        {pending && pendingDecision === 'rejected' ? '撤销中…' : '撤销'}
      </button>

      <span aria-hidden="true" className="review-panel-diff-bar__divider" />

      <ViewModeMenu
        degradedToUnified={degradedToUnified}
        onChange={onChangeViewMode}
        splitAvailable={splitAvailable}
        viewMode={diffViewMode}
      />
    </div>
  );
}
