import { useEffect } from 'react';
import type { CSSProperties } from 'react';

export interface WorkspacePathEditDialogProps {
  /** 迁移中：禁用两个按钮，避免重复提交。 */
  migrating?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  open: boolean;
  /** 工作区展示名（别名 / 路径末段），仅用于文案。 */
  workspaceLabel: string;
  /** 当前路径。 */
  fromPath: string;
  /** 目标路径。 */
  toPath: string;
  /** 将随工作区一起迁移的会话数。 */
  sessionCount: number;
}

const styles: Record<string, CSSProperties> = {
  overlay: {
    position: 'fixed',
    inset: 0,
    background: 'color-mix(in srgb, var(--bg-base) 60%, transparent)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1000,
    padding: 16,
    // 与 ModalShell 同口径：遮罩可滚动，卡片有高度上限（内容再多也关得掉）。
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  },
  dialog: {
    width: 460,
    maxWidth: 'calc(100vw - 32px)',
    borderRadius: 16,
    border: '1px solid color-mix(in oklch, var(--accent) 24%, var(--border-subtle))',
    background: 'linear-gradient(180deg, var(--bg-overlay) 0%, var(--bg-base))',
    boxShadow: 'var(--shadow-lg)',
    padding: 20,
    display: 'flex',
    flexDirection: 'column',
    gap: 16,
    // 内联样式只能写一个长度单位：用全平台可用的 `vh`。
    maxHeight: 'calc(100vh - 32px)',
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    width: 'fit-content',
    padding: '4px 10px',
    borderRadius: 999,
    background: 'var(--accent-subtle)',
    color: 'var(--accent)',
    fontSize: 10,
    fontWeight: 800,
    letterSpacing: '0.04em',
  },
  title: {
    margin: 0,
    fontSize: 16,
    fontWeight: 800,
    color: 'var(--fg-strong)',
    lineHeight: 1.35,
  },
  description: {
    margin: 0,
    fontSize: 12,
    lineHeight: 1.7,
    color: 'var(--fg-default)',
  },
  pathCard: {
    borderRadius: 14,
    border: '1px solid var(--border-subtle)',
    background: 'var(--bg-overlay)',
    padding: '12px 14px',
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
  pathRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    minWidth: 0,
  },
  pathLabel: {
    fontSize: 10,
    color: 'var(--fg-muted)',
    fontWeight: 700,
  },
  pathValue: {
    fontSize: 12,
    color: 'var(--fg-strong)',
    fontWeight: 600,
    lineHeight: 1.5,
    wordBreak: 'break-all',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
  },
  warning: {
    borderRadius: 12,
    border: '1px solid var(--accent-border)',
    background: 'var(--accent-subtle)',
    color: 'var(--fg-default)',
    padding: '10px 12px',
    fontSize: 11,
    lineHeight: 1.6,
  },
  footer: {
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 10,
    flexWrap: 'wrap',
  },
  secondaryButton: {
    border: '1px solid var(--border-subtle)',
    background: 'transparent',
    color: 'var(--fg-default)',
    borderRadius: 10,
    padding: '9px 14px',
    fontSize: 12,
    fontWeight: 700,
    cursor: 'pointer',
  },
  primaryButton: {
    border: 'none',
    background: 'var(--accent)',
    color: 'var(--fg-on-accent)',
    borderRadius: 10,
    padding: '9px 14px',
    fontSize: 12,
    fontWeight: 700,
    cursor: 'pointer',
  },
};

/**
 * 「编辑工作区路径」确认框。
 *
 * 为什么需要二次确认：迁移会**改写组内全部会话的工作区绑定**，这是用户点右键时
 * 最容易被忽略的连带影响。对话框必须同时展示「旧路径 → 新路径」与「会迁移几个会话」，
 * 让用户在按下确认前就知道代价。
 */
export function WorkspacePathEditDialog({
  migrating = false,
  onCancel,
  onConfirm,
  open,
  workspaceLabel,
  fromPath,
  toPath,
  sessionCount,
}: WorkspacePathEditDialogProps) {
  // Esc = 取消（与点遮罩同语义）。迁移请求在飞时不关：关掉会让用户既看不到结果
  // 也无法重试。钩子写在 `if (!open)` 之前，避免「条件调用 hook」。
  useEffect(() => {
    if (!open || migrating) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, migrating, onCancel]);

  if (!open) {
    return null;
  }

  return (
    <div
      style={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="workspace-path-edit-title"
      onClick={(event) => {
        if (event.target === event.currentTarget && !migrating) {
          onCancel();
        }
      }}
    >
      <div style={styles.dialog}>
        <span style={styles.badge}>编辑工作区路径</span>
        <h3 id="workspace-path-edit-title" style={styles.title}>
          把工作区「{workspaceLabel}」迁到新路径？
        </h3>
        <p style={styles.description}>
          {sessionCount > 0
            ? `该工作区下的 ${sessionCount} 个会话会一并迁移到新路径，从下一个回合开始在新目录执行。`
            : '该工作区下没有会话，只会更新工作区登记。'}
        </p>

        <div style={styles.pathCard}>
          <div style={styles.pathRow}>
            <span style={styles.pathLabel}>当前路径</span>
            <span style={styles.pathValue}>{fromPath}</span>
          </div>
          <div style={styles.pathRow}>
            <span style={styles.pathLabel}>新路径</span>
            <span style={styles.pathValue}>{toPath}</span>
          </div>
        </div>

        {sessionCount > 0 ? (
          <div style={styles.warning}>
            迁移会改写这些会话的工作区绑定；正在运行的会话会在下一次工具调用时使用新路径。
          </div>
        ) : null}

        <div style={styles.footer}>
          <button
            type="button"
            onClick={onCancel}
            disabled={migrating}
            style={{
              ...styles.secondaryButton,
              cursor: migrating ? 'not-allowed' : 'pointer',
              opacity: migrating ? 0.5 : 1,
            }}
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={migrating}
            style={{
              ...styles.primaryButton,
              cursor: migrating ? 'not-allowed' : 'pointer',
              opacity: migrating ? 0.6 : 1,
            }}
          >
            {migrating ? '迁移中…' : `确认迁移${sessionCount > 0 ? ` ${sessionCount} 个会话` : ''}`}
          </button>
        </div>
      </div>
    </div>
  );
}
