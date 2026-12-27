/**
 * 预览快捷键提示浮层：只渲染 hook 交回的「已接线」描述符，组合键与动作名全部来自
 * `BROWSER_PREVIEW_SHORTCUTS`，禁止在此手写快捷键字面量。
 *
 * 常驻提示条在窄面板里会折成多行、挤占预览高度，因此收成工具栏上的一个键盘图标：
 * 点击才展开浮层，不占布局空间；悬停/点击即可看到「预览聚焦时可用」与全部组合键。
 */

import { useEffect, useRef, useState, type CSSProperties } from 'react';

import type { BrowserPreviewShortcutDescriptor } from './hooks/use-browser-preview-shortcuts.js';

const WRAP_STYLE: CSSProperties = {
  position: 'relative',
  flexShrink: 0,
};

const TRIGGER_STYLE: CSSProperties = {
  width: 26,
  height: 26,
  padding: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  border: '1px solid var(--border-subtle)',
  borderRadius: 6,
  background: 'transparent',
  color: 'var(--fg-default)',
  cursor: 'pointer',
  flexShrink: 0,
  fontSize: 0,
};

const POPOVER_STYLE: CSSProperties = {
  position: 'absolute',
  top: 'calc(100% + 4px)',
  right: 0,
  zIndex: 30,
  minWidth: 220,
  maxWidth: 300,
  padding: '8px 10px',
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  border: '1px solid var(--border-default)',
  borderRadius: 8,
  background: 'var(--bg-overlay)',
  boxShadow: 'var(--shadow-lg)',
};

const HEADER_STYLE: CSSProperties = {
  color: 'var(--fg-subtle)',
  fontSize: 10,
  lineHeight: 1.4,
};

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  color: 'var(--fg-default)',
  fontSize: 10.5,
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
};

const COMBO_STYLE: CSSProperties = {
  padding: '0 4px',
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-xs)',
  background: 'var(--bg-base)',
  color: 'var(--fg-muted)',
  fontFamily: 'var(--font-mono, monospace)',
  fontSize: 10,
};

interface BrowserShortcutHintsProps {
  shortcuts: readonly BrowserPreviewShortcutDescriptor[];
}

export function BrowserShortcutHints({ shortcuts }: BrowserShortcutHintsProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (wrapRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  if (shortcuts.length === 0) return null;

  return (
    <div ref={wrapRef} style={WRAP_STYLE}>
      <button
        type="button"
        title="预览快捷键"
        aria-label="预览快捷键"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="ui-hover-icon-pop"
        style={{
          ...TRIGGER_STYLE,
          border: open ? '1px solid var(--accent)' : TRIGGER_STYLE.border,
          background: open ? 'color-mix(in oklch, var(--accent) 12%, transparent)' : 'transparent',
          color: open ? 'var(--accent)' : 'var(--fg-default)',
        }}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="2" y="5" width="20" height="14" rx="2" />
          <path d="M6 9h.01" />
          <path d="M10 9h.01" />
          <path d="M14 9h.01" />
          <path d="M18 9h.01" />
          <path d="M6 12h.01" />
          <path d="M18 12h.01" />
          <path d="M8 15h8" />
        </svg>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="预览快捷键"
          data-testid="browser-shortcut-hints"
          style={POPOVER_STYLE}
        >
          <div style={HEADER_STYLE}>预览聚焦时可用</div>
          {shortcuts.map((shortcut) => (
            <div key={shortcut.id} style={ROW_STYLE}>
              <span>{shortcut.label}</span>
              <kbd style={COMBO_STYLE}>{shortcut.combination}</kbd>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
