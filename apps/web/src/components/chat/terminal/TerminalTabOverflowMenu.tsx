/**
 * TerminalTabOverflowMenu —— 终端 tab 条超出可视宽度后的「全部终端」收纳菜单。
 *
 * 为什么需要它：`.terminal-tab-strip__list` 是 `overflow-x: auto` 的单行容器，agent
 * 一次对话能同时挂十几个终端，后面的 tab 会滑出视野；用户只能靠滚轮或拖那条 35px
 * 高、细到几乎点不中的滚动条去找。自动选中（`implicitActiveId`）只保证**最新**那个
 * 可见，解决不了「我要切到第 7 个」这件事。
 *
 * 取舍：列**全部终端**而不是「仅被滚出视野的那几个」。逐条测矩形依赖滚动位置，
 * 会让入口在用户横向滚动时反复出现/消失；而「全部」在 12–30 个的量级是更好的交互。
 *
 * 文案与图标口径必须与 tab 条一致（`terminalTabLabel` / `isUserTerminal` /
 * `CLOSED_TAB_STATUSES` 共用）：两处各写一份迟早出现「菜单里叫 A、tab 上叫 B」。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionTerminalView } from '../../conversation-runtime/terminals/terminals-api.js';
import {
  isTerminalProducing,
  isUserTerminal,
} from '../../conversation-runtime/terminals/terminal-ownership.js';
import { CLOSED_TAB_STATUSES, terminalTabLabel } from './TerminalTabStrip.js';
import { CloseIcon, PinIcon } from './TerminalIcons.js';
import './TerminalTabOverflowMenu.css';

export interface TerminalTabOverflowMenuProps {
  /** 按**tab 条同一顺序**排好的终端（面板已按 pinned / 归属 / 活跃度排过）。 */
  readonly terminals: readonly SessionTerminalView[];
  readonly activeId: string | null;
  readonly terminalTitles?: ReadonlyMap<string, string>;
  readonly onSelect: (terminalId: string) => void;
  readonly onClose: (terminalId: string) => void;
}

export function TerminalTabOverflowMenu({
  terminals,
  activeId,
  terminalTitles,
  onSelect,
  onClose,
}: TerminalTabOverflowMenuProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }

    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current?.contains(event.target instanceof Node ? event.target : null)) {
        return;
      }
      setOpen(false);
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  // 终端被全部关掉时菜单没有内容可列，直接收起，否则会留一个空面板挂在 tab 条旁。
  useEffect(() => {
    if (open && terminals.length === 0) {
      setOpen(false);
    }
  }, [open, terminals.length]);

  const handleSelect = useCallback(
    (terminalId: string) => {
      onSelect(terminalId);
      setOpen(false);
    },
    [onSelect],
  );

  return (
    <div ref={containerRef} className="terminal-tab-overflow">
      <button
        type="button"
        className="terminal-tab-overflow__trigger"
        aria-label="全部终端"
        title="全部终端"
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid="terminal-tab-overflow-trigger"
        onClick={() => setOpen((current) => !current)}
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
        <span className="terminal-tab-overflow__count">{Math.max(0, terminals.length - 1)}</span>
      </button>

      {open ? (
        <div role="menu" aria-label="全部终端" className="terminal-tab-overflow__panel">
          <div className="terminal-tab-overflow__hint">共 {terminals.length} 个终端，点击切换</div>
          <div className="terminal-tab-overflow__list">
            {terminals.map((term, index) => {
              const label = terminalTabLabel(term, index, terminalTitles?.get(term.terminalId));
              const closed = CLOSED_TAB_STATUSES.has(term.status);
              const producing = !closed && isTerminalProducing(term);

              return (
                <div key={term.terminalId} className="terminal-tab-overflow__row">
                  <button
                    type="button"
                    role="menuitem"
                    className="terminal-tab-overflow__item"
                    data-active={term.terminalId === activeId ? 'true' : 'false'}
                    data-status={closed ? 'closed' : undefined}
                    data-testid={`terminal-tab-overflow-item-${term.terminalId}`}
                    title={`${term.command} · ${term.cwd}`}
                    onClick={() => handleSelect(term.terminalId)}
                  >
                    {term.pinned === true ? (
                      <PinIcon size={13} className="terminal-tab-overflow__pin" />
                    ) : null}
                    {closed ? (
                      <span aria-hidden="true" className="terminal-tab-overflow__status" />
                    ) : null}
                    {producing ? (
                      <span aria-hidden="true" className="terminal-tab-overflow__pulse" />
                    ) : null}
                    {isUserTerminal(term) ? (
                      <span aria-hidden="true" className="terminal-tab-overflow__user" />
                    ) : null}
                    <span className="terminal-tab-overflow__label">{label}</span>
                  </button>
                  <button
                    type="button"
                    className="terminal-tab-overflow__close"
                    aria-label={`关闭终端 ${label}`}
                    title={`关闭 ${label}`}
                    onClick={() => onClose(term.terminalId)}
                  >
                    <CloseIcon size={10} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
