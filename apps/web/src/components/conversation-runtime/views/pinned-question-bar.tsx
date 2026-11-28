/**
 * 固定提问条 · 顶部浮层
 *
 * 形态是「34px 单行引用条」：轮次号 + 摘要 + 上/下条跳转。不占布局高度，
 * 出现 / 收起只动 transform + opacity —— 一旦改成占布局，出现瞬间整个消息区
 * 会下移一次，正在读的那行会跳走。
 *
 * 判据与测量都在 `use-pinned-question-turn.ts` 里；本组件只负责渲染与回调。
 */

import './pinned-question-bar.css';

import type { PinnedQuestionTurn } from './use-pinned-question-turn.js';

export interface ChatPinnedQuestionBarProps {
  /** 全部提问，顺序必须与文档顺序一致。 */
  turns: ReadonlyArray<PinnedQuestionTurn>;
  /** 当前轮次下标；`-1` 表示收起。 */
  activeIndex: number;
  /** 跳到某一轮提问（点摘要、或点 ↑ / ↓）。 */
  onJumpToTurn: (index: number) => void;
  /** 台账里还有更早的轮次未加载：首条时 ↑ 变成「载入更早」。 */
  hasOlder?: boolean;
  /** 向更早翻一页（`hasOlder` 为真时由 ↑ 触发）。 */
  onLoadOlder?: () => void;
}

function ChevronUp() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m18 15-6-6-6 6" />
    </svg>
  );
}

function ChevronDown() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function ChatPinnedQuestionBar({
  turns,
  activeIndex,
  onJumpToTurn,
  hasOlder = false,
  onLoadOlder,
}: ChatPinnedQuestionBarProps) {
  const activeTurn =
    activeIndex >= 0 && activeIndex < turns.length ? turns[activeIndex] : undefined;
  const visible = activeTurn !== undefined && activeTurn.text.trim().length > 0;
  // 只有一条提问时，「第几轮」和上/下跳都没有意义，隐藏以免制造无效控件；
  // 但台账里还有更早轮次时，↑ 仍要能用来继续翻页。
  const showTurnNav = turns.length > 1 || hasOlder;
  // 序号优先用台账的真实轮次号；旧调用方（无台账）回退到窗口内序号。
  const ordinal = activeTurn?.ordinal ?? activeIndex + 1;
  const showOrdinal = showTurnNav && (turns.length > 1 || ordinal > 1);
  const canStepBack = activeIndex > 0 || (activeIndex === 0 && hasOlder);
  // 「上一条」与「载入更早」是两种不同动作：首条且没有更早轮次时仍是「上一条」(禁用)，
  // 首条但台账还有更早轮次时才是「载入更早」——标签必须跟着动作走。
  const upLabel = activeIndex > 0 || !hasOlder ? '上一条提问' : '载入更早提问';

  return (
    <div
      className="chat-pinned-question"
      data-active={visible ? 'true' : 'false'}
      data-testid="chat-pinned-question"
      role="region"
      aria-label="已固定的提问"
      aria-hidden={!visible}
    >
      {showOrdinal && visible ? (
        <span className="chat-pinned-question__turn" aria-hidden="true">
          #{ordinal}
        </span>
      ) : null}
      <button
        type="button"
        className="chat-pinned-question__text"
        onClick={() => {
          if (visible) onJumpToTurn(activeIndex);
        }}
        title="回到这条提问"
      >
        {activeTurn?.text ?? ''}
      </button>
      {showTurnNav ? (
        <div className="chat-pinned-question__nav">
          <button
            type="button"
            onClick={() => {
              if (activeIndex > 0) {
                onJumpToTurn(activeIndex - 1);
                return;
              }
              onLoadOlder?.();
            }}
            disabled={!canStepBack}
            aria-label={upLabel}
            title={upLabel}
          >
            <ChevronUp />
          </button>
          <button
            type="button"
            onClick={() => onJumpToTurn(activeIndex + 1)}
            disabled={activeIndex >= turns.length - 1}
            aria-label="下一条提问"
            title="下一条提问"
          >
            <ChevronDown />
          </button>
        </div>
      ) : null}
    </div>
  );
}
