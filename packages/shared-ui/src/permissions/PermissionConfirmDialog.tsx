import { color } from '../tokens.js';
import { useEffect, useRef } from 'react';
import type { CSSProperties } from 'react';
import { useModalFocusManagement } from '../feedback/modal-focus.js';

export interface PermissionItem {
  type: string;
  scope: string;
  required: boolean;
}

export interface PermissionConfirmDialogProps {
  open: boolean;
  skillName: string;
  permissions: PermissionItem[];
  trustLevel: 'full' | 'standard' | 'restricted';
  onConfirm: () => void;
  onCancel: () => void;
}

const TRUST_COLOR: Record<string, string> = {
  full: color.success,
  standard: 'var(--accent)',
  restricted: color.danger,
};
const TRUST_LABEL: Record<string, string> = {
  full: '完全信任',
  standard: '标准',
  restricted: '受限',
};

const RISK_COLOR: Record<string, string> = { true: color.danger, false: 'var(--fg-muted)' };

const s: Record<string, CSSProperties> = {
  overlay: {
    position: 'fixed' as const,
    inset: 0,
    background: 'rgba(0,0,0,0.6)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1000,
    // 与 ModalShell 同口径：遮罩可整体滚动，卡片有高度上限，
    // 内容再多也点得到底部的取消 / 确认按钮。
    padding: 24,
    overflowY: 'auto' as const,
    overscrollBehavior: 'contain' as const,
  },
  dialog: {
    background: 'var(--bg-overlay)',
    border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
    borderRadius: 14,
    padding: '1.5rem',
    width: 440,
    maxWidth: '90vw',
    fontFamily: 'system-ui, sans-serif',
    boxShadow: '0 20px 60px rgba(0,0,0,0.4)',
    // 高度上限 + 列向布局：权限清单在中间滚动，标题与按钮恒定可见。
    // 内联样式只能写一个长度单位：用 `vh`（全平台支持）而不是 `dvh`
    // ——后者在老浏览器上会让整条声明失效，等于没有高度上限。
    maxHeight: 'calc(100vh - 48px)',
    display: 'flex',
    flexDirection: 'column' as const,
    minHeight: 0,
    overflow: 'hidden' as const,
  },
  hdr: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: '1rem',
    flexShrink: 0,
  },
  title: { margin: 0, fontSize: 14, fontWeight: 700, color: 'var(--fg-default)' },
  subtitle: { margin: '0.25rem 0 0', fontSize: 12, color: 'var(--fg-muted)' },
  badge: {
    fontSize: 10,
    fontWeight: 700,
    padding: '2px 7px',
    borderRadius: 4,
    textTransform: 'uppercase' as const,
    letterSpacing: 0.5,
    whiteSpace: 'nowrap' as const,
  },
  permList: {
    margin: '0 0 1.25rem',
    display: 'flex',
    flexDirection: 'column' as const,
    gap: 0,
    border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
    borderRadius: 8,
    // 横向仍裁掉圆角溢出，纵向改为滚动：权限项数量不设上限。
    // 用两条独立声明而不是 `overflow: 'hidden auto'`：双值简写在 jsdom 的
    // cssstyle 里不被解析（读回来是空串），回归断言会因此形同虚设。
    overflowX: 'hidden' as const,
    overflowY: 'auto' as const,
    minHeight: 0,
    flex: '1 1 auto' as const,
  },
  permRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    padding: '0.55rem 0.85rem',
    borderBottom: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
    fontSize: 12,
  },
  permType: {
    fontFamily: 'monospace',
    fontSize: 12,
    color: 'var(--accent)',
    minWidth: 80,
  },
  permScope: { color: 'var(--fg-default)', flex: 1, fontSize: 12 },
  footer: { display: 'flex', gap: 8, justifyContent: 'flex-end', flexShrink: 0 },
};

function actionBtn(color: string, bg?: string): CSSProperties {
  const c = bg ?? color;
  return {
    background: `${c}22`,
    color,
    border: `1px solid ${c}44`,
    borderRadius: 7,
    padding: '0.45rem 1rem',
    fontSize: 12,
    cursor: 'pointer',
    fontWeight: 600,
  };
}

export function PermissionConfirmDialog({
  open,
  skillName,
  permissions,
  trustLevel,
  onConfirm,
  onCancel,
}: PermissionConfirmDialogProps) {
  // Esc = 取消。**必须挂在 window 上**：原来挂在 dialog 元素上，而该元素没有
  // `tabIndex`，焦点不在内部按钮时按键根本传不进来 —— 用户按 Esc 毫无反应。
  // 钩子写在 `if (!open)` 之前，避免「条件调用 hook」。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusManagement(dialogRef, open);

  if (!open) return null;

  const trustColor = TRUST_COLOR[trustLevel] ?? 'var(--fg-muted)';
  const requiredCount = permissions.filter((p) => p.required).length;

  return (
    <div style={s.overlay}>
      <div
        ref={dialogRef}
        style={s.dialog}
        role="dialog"
        aria-modal="true"
        aria-label={`安装 ${skillName}？`}
        tabIndex={-1}
      >
        <div style={s.hdr}>
          <div>
            <h3 style={s.title}>安装 {skillName}？</h3>
            <p style={s.subtitle}>{requiredCount} 个所需权限</p>
          </div>
          <span style={{ ...s.badge, background: `${trustColor}22`, color: trustColor }}>
            {TRUST_LABEL[trustLevel]}
          </span>
        </div>

        {permissions.length > 0 && (
          // data 属性给回归测试一个稳定选择器：权限项数量不设上限，这一段必须是
          // 唯一可滚动区（头/脚由 flexShrink: 0 固定）。
          <div data-permission-list="true" style={s.permList}>
            {permissions.map((perm, i) => {
              const riskColor = RISK_COLOR[String(perm.required)];
              const isLast = i === permissions.length - 1;
              return (
                <div
                  key={`${perm.type}-${perm.scope}`}
                  style={{
                    ...s.permRow,
                    borderBottom: isLast
                      ? 'none'
                      : '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
                  }}
                >
                  <span style={s.permType}>{perm.type}</span>
                  <span style={s.permScope}>{perm.scope}</span>
                  <span
                    style={{
                      ...s.badge,
                      fontSize: 9,
                      background: `${riskColor}22`,
                      color: riskColor,
                    }}
                  >
                    {perm.required ? '必需' : '可选'}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {permissions.length === 0 && (
          <div
            style={{
              padding: '0.75rem',
              marginBottom: '1.25rem',
              background: 'rgba(52,211,153,0.08)',
              border: '1px solid rgba(52,211,153,0.2)',
              borderRadius: 8,
              fontSize: 12,
              color: color.success,
            }}
          >
            无需特殊权限。
          </div>
        )}

        <div style={s.footer}>
          <button type="button" style={actionBtn('var(--fg-muted)')} onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            style={actionBtn(color.fgOnAccent, 'var(--accent)')}
            onClick={onConfirm}
          >
            确认安装
          </button>
        </div>
      </div>
    </div>
  );
}
