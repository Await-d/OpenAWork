/**
 * TitlebarTabOverflowMenu —— 顶栏标签超出一行宽度后的「全部标签」收纳菜单。
 *
 * 为什么需要它：`.titlebar-tab-strip__tab-list` 是单行横向滚动容器（`overflow-x: auto`），
 * 标签一多就滑出视野，用户只能靠滚轮或拖滚动条才能找到后面的会话；窗口越窄越糟。
 * 自动入视（`useScrollActiveTitlebarTab`）只保证「当前激活的那个」可见，不解决
 * 「我想切到第 9 个标签」这件事。
 *
 * 取舍：这里列的是**全部标签**而不是「仅被滚出视野的那几个」。精确判断哪些标签
 * 不可见要逐个子元素测矩形，滚动、标题变长、窗口缩放都会让它抖动；而「全部标签」
 * 对 12–30 个标签的量级是更好的交互（等于一个会话切换总览），也天然不会因为
 * 滚动位置不同而给出自相矛盾的列表。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionTab } from '../../../stores/ui/uiState.js';
import './TitlebarTabOverflowMenu.css';

export interface TitlebarTabOverflowMenuProps {
  /** 按**渲染顺序**排好的标签（与顶栏一致，含置顶分区与排序模式的结果）。 */
  readonly tabs: readonly SessionTab[];
  readonly activeTabId: string | null;
  /** 已置顶会话 id：列表里给出视觉标记，与顶栏图钉同源。 */
  readonly pinnedSessionIds: ReadonlySet<string>;
  readonly onSelectTab: (tabId: string) => void;
  readonly onCloseTab: (tabId: string) => void;
}

export function TitlebarTabOverflowMenu({
  tabs,
  activeTabId,
  pinnedSessionIds,
  onSelectTab,
  onCloseTab,
}: TitlebarTabOverflowMenuProps) {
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

  // 标签被全部关掉（关闭全部 / 会话被删除）时菜单没有内容可列，直接收起，
  // 否则会留下一个空面板挂在顶栏下面。
  useEffect(() => {
    if (open && tabs.length === 0) {
      setOpen(false);
    }
  }, [open, tabs.length]);

  const handleSelect = useCallback(
    (tabId: string) => {
      onSelectTab(tabId);
      setOpen(false);
    },
    [onSelectTab],
  );

  const hiddenCount = Math.max(0, tabs.length - 1);

  return (
    <div ref={containerRef} className="titlebar-tab-overflow">
      <button
        type="button"
        title="全部标签"
        aria-label="全部标签"
        aria-expanded={open}
        aria-haspopup="menu"
        className="titlebar-tab-overflow__trigger"
        onClick={() => setOpen((current) => !current)}
      >
        <svg
          width="12"
          height="12"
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
        <span className="titlebar-tab-overflow__count">{hiddenCount}</span>
      </button>

      {open ? (
        <div role="menu" aria-label="全部标签" className="titlebar-tab-overflow__panel">
          <div className="titlebar-tab-overflow__hint">共 {tabs.length} 个标签，点击切换</div>
          <div className="titlebar-tab-overflow__list">
            {tabs.map((tab) => {
              const active = tab.id === activeTabId;
              const pinned =
                tab.type === 'session' &&
                typeof tab.sessionId === 'string' &&
                pinnedSessionIds.has(tab.sessionId);

              return (
                <div
                  key={tab.id}
                  className="titlebar-tab-overflow__row"
                  data-active={active ? 'true' : 'false'}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="titlebar-tab-overflow__item"
                    data-active={active ? 'true' : 'false'}
                    title={tab.title}
                    onClick={() => handleSelect(tab.id)}
                  >
                    {pinned ? (
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-label="已固定"
                        className="titlebar-tab-overflow__pin"
                      >
                        <line x1="12" y1="17" x2="12" y2="22" />
                        <path d="M5 17H19V15L17 9V4H18V2H6V4H7V9L5 15V17Z" />
                      </svg>
                    ) : null}
                    {tab.type === 'draft' ? (
                      <span aria-hidden="true" className="titlebar-tab-overflow__draft-dot" />
                    ) : null}
                    <span className="titlebar-tab-overflow__label">{tab.title}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`关闭标签 ${tab.title}`}
                    title="关闭标签"
                    className="titlebar-tab-overflow__close"
                    onClick={() => onCloseTab(tab.id)}
                  >
                    <svg
                      width="10"
                      height="10"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <line x1="6" y1="6" x2="18" y2="18" />
                      <line x1="18" y1="6" x2="6" y2="18" />
                    </svg>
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
