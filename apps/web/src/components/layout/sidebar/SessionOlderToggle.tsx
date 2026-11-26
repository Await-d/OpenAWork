/**
 * 会话分组底部的「显示更早的会话」按钮。
 *
 * 经典侧栏与融合侧栏共用：两套布局都按工作区分组，且都默认只展示
 * 「昨天到今天」活跃过的会话（见 `utils/session/session-recency.ts`）。
 * 按钮点一次只放出一批（默认 10 条），剩余条数写进 `title` / `aria-label`，
 * 不额外占一行文字——侧栏已经很窄，把「还剩 N 条」摊在正文里会把
 * 每一条会话标题挤得更短。
 */

export interface SessionOlderToggleProps {
  /** 本次点击将放出的条数。 */
  nextBatchSize: number;
  /** 仍被收起的更早会话总条数。 */
  hiddenCount: number;
  onLoadOlder: () => void;
}

export function SessionOlderToggle({
  nextBatchSize,
  hiddenCount,
  onLoadOlder,
}: SessionOlderToggleProps) {
  return (
    <button
      type="button"
      className="sidebar-older-toggle"
      onClick={onLoadOlder}
      title={`还有 ${hiddenCount} 条更早的会话`}
      aria-label={`显示更早的 ${nextBatchSize} 条会话，还有 ${hiddenCount} 条更早的会话`}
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
        <path d="M3 3v5h5" />
        <path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" />
        <path d="M12 7v5l4 2" />
      </svg>
      <span
        style={{
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        显示更早的 {nextBatchSize} 条会话
      </span>
      <span
        aria-hidden="true"
        style={{
          marginLeft: 'auto',
          flexShrink: 0,
          // 继承按钮的 `--fg-muted`：再弱一档（`--fg-subtle`）在暗色主题下会掉到
          // AA 对比度以下，而「还剩几条」是判断要点几次的依据，不该是最弱的文字。
          fontSize: 10,
        }}
      >
        剩 {hiddenCount}
      </span>
    </button>
  );
}
