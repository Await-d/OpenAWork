/**
 * 模板列表抽屉（窄屏 / 手机端）。
 *
 * 模板页在桌面是「左侧 256px 列表 + 右侧工作区」双栏；≤1179（与设置页
 * `useCompactSettingsLayout` 同源的「桌面以下」断点）时双栏会把工作区挤到不可用，
 * 于是列表收进抽屉、由页头「模板列表」按钮打开，工作区独占整行。
 *
 * 抽屉 portal 到 `document.body`：页面根 `.page-root` 与内容列都带 `overflow: hidden`，
 * 就地渲染会被裁掉（与 `FusionSidebar` 移动端抽屉同因）。
 */

import { type CSSProperties, type ReactNode, useEffect } from 'react';
import { createPortal } from 'react-dom';

const BACKDROP_STYLE: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 9990,
  display: 'flex',
  background: 'color-mix(in srgb, var(--bg-base) 45%, transparent)',
  backdropFilter: 'blur(2px)',
};

/** 全屏关闭层：点在抽屉之外的任何位置都关闭（与 FusionSidebar 同款）。 */
const CLOSE_LAYER_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  border: 'none',
  background: 'transparent',
  cursor: 'default',
};

const PANEL_STYLE: CSSProperties = {
  position: 'relative',
  zIndex: 1,
  width: 'min(86vw, 320px)',
  maxWidth: '100vw',
  height: '100%',
  display: 'flex',
  flexDirection: 'column',
  background: 'var(--bg-overlay)',
  borderRight: '1px solid var(--border-default)',
  boxShadow: 'var(--shadow-lg)',
  paddingTop: 'env(safe-area-inset-top, 0px)',
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
};

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '10px 12px',
  borderBottom: '1px solid var(--border-subtle)',
  flexShrink: 0,
};

const CLOSE_BUTTON_STYLE: CSSProperties = {
  appearance: 'none',
  border: 'none',
  background: 'var(--bg-surface)',
  borderRadius: 8,
  width: 28,
  height: 28,
  display: 'grid',
  placeItems: 'center',
  cursor: 'pointer',
  color: 'var(--fg-muted)',
  fontSize: 12,
  flexShrink: 0,
};

const BODY_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
};

interface Props {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function TemplateListDrawer({ open, onClose, children }: Props) {
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="模板列表" style={BACKDROP_STYLE}>
      <button type="button" aria-label="关闭模板列表" style={CLOSE_LAYER_STYLE} onClick={onClose} />
      <aside style={PANEL_STYLE}>
        <div style={HEADER_STYLE}>
          <span style={{ fontSize: 13, fontWeight: 800, color: 'var(--fg-strong)' }}>模板列表</span>
          <button
            type="button"
            aria-label="关闭"
            title="关闭"
            style={CLOSE_BUTTON_STYLE}
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <div style={BODY_STYLE}>{children}</div>
      </aside>
    </div>,
    document.body,
  );
}
