/**
 * 分组底部的「加载更早的会话（来自服务端）」按钮。
 *
 * ## 与 `SessionOlderToggle` 的分工（两者不可合并）
 *
 * - `SessionOlderToggle`：服务端**已经拉到本地**的会话里，还有多少条被「昨天 00:00 起」
 *   的时间窗口收着——点一次放 10 条，**零网络开销**；
 * - 本组件：本地已全部放完，但**服务端还有更早的会话从未拉过**（游标分页），点一次按
 *   游标再取一页（`SESSIONS_LIST_PAGE_LIMIT` 条），拉回来后再由窗口裁剪逐步放出。
 *
 * 渲染顺序固定：**先放本地窗口外的，本地放完才提示去服务端拉**。两者同时出现会让
 * 用户分不清「点了会发生什么」，而且先拉服务端会白白多一次网络往返。
 *
 * 服务端还有没有更多由 `useSessions().hasMoreSessions` 决定（`nextCursor !== null`）；
 * 续页返回空数组时它会自动变 false，因此这个按钮不会永远停在「点不出结果」的状态。
 */

export interface SessionLoadMoreToggleProps {
  /** 是否正在拉取下一页（禁用按钮并给出「加载中」反馈）。 */
  isLoading: boolean;
  onLoadMore: () => void;
}

export function SessionLoadMoreToggle({ isLoading, onLoadMore }: SessionLoadMoreToggleProps) {
  return (
    <button
      type="button"
      className="sidebar-older-toggle"
      onClick={onLoadMore}
      disabled={isLoading}
      title={isLoading ? '正在加载更早的会话…' : '从服务端加载更早的会话'}
      aria-label={isLoading ? '正在加载更早的会话' : '从服务端加载更早的会话'}
      aria-busy={isLoading}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        width: '100%',
        minWidth: 0,
        padding: '6px 8px',
        borderRadius: 6,
        fontSize: 11,
        textAlign: 'left',
        cursor: isLoading ? 'progress' : 'pointer',
        opacity: isLoading ? 0.72 : 1,
      }}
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
        style={{ flexShrink: 0 }}
      >
        <path d="M12 5v14" />
        <path d="m19 12-7 7-7-7" />
      </svg>
      <span
        style={{
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {isLoading ? '正在加载更早的会话…' : '从服务端加载更早的会话'}
      </span>
    </button>
  );
}
