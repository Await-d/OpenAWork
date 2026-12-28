/**
 * TeamBrowserToggle — 团队页顶栏的内置浏览器开关。
 *
 * 与 QuickTerminalToggle 同尺寸 / 同族视觉，放在顶栏终端入口旁，方便用户在团队页
 * 直接打开内置浏览器预览（控制台 / 网络 / DOM 检查器都在同一份 BuiltInBrowser 里）。
 */

interface TeamBrowserToggleProps {
  open: boolean;
  onToggle: () => void;
  disabled?: boolean;
}

export function TeamBrowserToggle({ open, onToggle, disabled }: TeamBrowserToggleProps) {
  const actionLabel = open ? '收起浏览器预览' : '打开浏览器预览';

  return (
    <button
      type="button"
      aria-pressed={open}
      aria-label={actionLabel}
      onClick={onToggle}
      disabled={disabled}
      title={open ? '收起浏览器预览' : '打开内置浏览器（调试预览）'}
      style={{
        height: 26,
        padding: '0 8px',
        borderRadius: 5,
        border: 'none',
        background: open
          ? 'color-mix(in srgb, var(--accent) 18%, var(--bg-overlay))'
          : 'transparent',
        color: open ? 'var(--accent)' : 'var(--fg-muted)',
        boxShadow: open
          ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 50%, var(--border-default))'
          : 'none',
        fontSize: 11,
        fontWeight: 600,
        cursor: disabled ? 'not-allowed' : 'pointer',
        flexShrink: 0,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <svg
        aria-hidden="true"
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="2" y1="12" x2="22" y2="12" />
        <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
      </svg>
      <span>浏览器</span>
    </button>
  );
}
