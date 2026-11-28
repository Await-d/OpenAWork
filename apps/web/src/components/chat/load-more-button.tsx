import type { ReactNode } from 'react';
import './load-more-button.css';

/**
 * 列表「加载更多」次级动作的统一形态。
 *
 * 之前各调用点各自拼一段 `加载更多子代理（N 个，剩余 N 个）` 的长文案塞进一个
 * 实心边框块里：窄面板下必然折成两行、两个数字还重复，观感更接近输入框而不是按钮。
 * 现在收成「图标 + 动作名 + 剩余量徽标」三段：动作名可省略号收缩，剩余量不参与收缩，
 * 因此任何宽度下都是单行；同时它贴在 flex 宿主左侧、按内容宽度收窄，不再被拉成
 * 与列表项等宽的整条块。
 */
export function LoadMoreButton({
  label,
  remaining,
  onClick,
  icon,
}: {
  label: string;
  remaining: number;
  onClick: () => void;
  icon?: ReactNode;
}) {
  return (
    <button type="button" className="load-more-button" data-remaining={remaining} onClick={onClick}>
      {icon ? (
        <span aria-hidden="true" className="load-more-button__icon">
          {icon}
        </span>
      ) : null}
      <span className="load-more-button__label">{label}</span>
      <span className="load-more-button__count">剩余 {remaining} 个</span>
    </button>
  );
}

/** 展开更多列表项的默认图标（下向 chevron，向下 = 继续展开）。 */
export function LoadMoreChevronIcon() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
