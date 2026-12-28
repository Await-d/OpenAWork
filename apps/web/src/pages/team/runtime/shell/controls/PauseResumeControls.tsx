/**
 * 260515-team-phase-b · T-14
 *
 * 暂停/恢复/取消 UI：PauseConfirmDialog + ResumeStaleDialog + 按钮。
 *
 * 两个确认弹窗统一走 `ModalShell`：渲染到 body、居中遮罩、Esc/遮罩关闭、焦点陷阱、
 * 高度上限与内容区滚动。此前直接内联在页面根部，视觉上只是贴在页面底部的一条横幅。
 */

import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { ModalBody, ModalFooter, ModalHeader, ModalShell } from '@openAwork/shared-ui';
import { PauseIcon, TimerIcon, XIcon } from '../../shared/TeamIcons.js';

const DIALOG_Z_INDEX = 900;

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 14,
  padding: '20px 20px 14px',
};

const TITLE_STYLE: CSSProperties = {
  margin: 0,
  fontSize: 16,
  fontWeight: 700,
  letterSpacing: '0.01em',
  color: 'var(--fg-strong)',
};

const DESCRIPTION_STYLE: CSSProperties = {
  margin: '6px 0 0',
  fontSize: 12,
  lineHeight: 1.6,
  color: 'var(--fg-muted)',
};

const BODY_STYLE: CSSProperties = {
  display: 'grid',
  gap: 12,
  padding: '0 20px 16px',
};

const IMPACT_CARD_STYLE: CSSProperties = {
  display: 'grid',
  gap: 10,
  padding: '12px 14px',
  borderRadius: 12,
  border: '1px solid var(--border-subtle)',
  background: 'color-mix(in srgb, var(--bg-surface) 55%, transparent)',
};

const IMPACT_TITLE_STYLE: CSSProperties = {
  fontSize: 11.5,
  fontWeight: 600,
  letterSpacing: '0.04em',
  color: 'var(--fg-muted)',
};

const IMPACT_LIST_STYLE: CSSProperties = {
  display: 'grid',
  gap: 8,
  margin: 0,
  padding: 0,
  listStyle: 'none',
};

const IMPACT_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 8,
  fontSize: 12,
  lineHeight: 1.55,
  color: 'var(--fg-default)',
};

const FOOTER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  flexWrap: 'wrap',
  padding: '14px 20px 18px',
  borderTop: '1px solid var(--border-subtle)',
  background: 'color-mix(in srgb, var(--bg-surface) 45%, transparent)',
};

const FOOTER_HINT_STYLE: CSSProperties = {
  fontSize: 11.5,
  lineHeight: 1.5,
  color: 'var(--fg-muted)',
};

const FOOTER_ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  marginLeft: 'auto',
};

type ImpactTone = 'accent' | 'warning';

function DialogIconBadge({ tone, children }: { tone: ImpactTone; children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: 42,
        height: 42,
        borderRadius: 12,
        display: 'grid',
        placeItems: 'center',
        flexShrink: 0,
        background: tone === 'warning' ? 'var(--warning-muted)' : 'var(--accent-muted)',
        border: `1px solid ${tone === 'warning' ? 'var(--warning-border)' : 'var(--accent-border)'}`,
        color: tone === 'warning' ? 'var(--warning)' : 'var(--accent)',
      }}
    >
      {children}
    </span>
  );
}

function DialogCloseButton({ onClose }: { onClose: () => void }) {
  const [hovered, setHovered] = useState(false);
  return (
    <button
      type="button"
      aria-label="关闭"
      title="关闭（不做任何操作）"
      onClick={onClose}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        width: 28,
        height: 28,
        flexShrink: 0,
        display: 'grid',
        placeItems: 'center',
        borderRadius: 8,
        border: '1px solid transparent',
        background: hovered ? 'var(--bg-hover)' : 'transparent',
        color: hovered ? 'var(--fg-strong)' : 'var(--fg-muted)',
        cursor: 'pointer',
        transition: 'background 140ms ease, color 140ms ease',
      }}
    >
      <XIcon size={14} color="currentColor" />
    </button>
  );
}

function ImpactList({
  title,
  tone,
  items,
}: {
  title: string;
  tone: ImpactTone;
  items: readonly string[];
}) {
  const markStyle: CSSProperties = {
    width: 16,
    height: 16,
    marginTop: 1,
    borderRadius: 999,
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    background: tone === 'warning' ? 'var(--warning-muted)' : 'var(--accent-muted)',
    color: tone === 'warning' ? 'var(--warning)' : 'var(--accent)',
  };

  return (
    <section style={IMPACT_CARD_STYLE} aria-label={title}>
      <div style={IMPACT_TITLE_STYLE}>{title}</div>
      <ul style={IMPACT_LIST_STYLE}>
        {items.map((item) => (
          <li key={item} style={IMPACT_ROW_STYLE}>
            <span style={markStyle} aria-hidden="true">
              <svg
                width="10"
                height="10"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="20 6 9 17 4 12" />
              </svg>
            </span>
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

type DialogActionTone = 'secondary' | 'danger' | 'primary';

function DialogActionButton({
  tone,
  label,
  onClick,
  autoFocus,
}: {
  tone: DialogActionTone;
  label: string;
  onClick: () => void;
  autoFocus?: boolean;
}) {
  const [hovered, setHovered] = useState(false);

  const skin: CSSProperties =
    tone === 'danger'
      ? {
          border: '1px solid var(--danger-border)',
          background: hovered
            ? 'color-mix(in srgb, var(--danger) 88%, var(--fg-strong))'
            : 'var(--danger)',
          color: 'var(--fg-on-complement)',
          boxShadow: hovered ? '0 0 18px -6px var(--danger)' : 'none',
        }
      : tone === 'primary'
        ? {
            border: '1px solid var(--accent-border)',
            background: hovered ? 'var(--accent-hover)' : 'var(--accent)',
            color: 'var(--fg-on-accent)',
            boxShadow: hovered ? 'var(--shadow-glow)' : 'none',
          }
        : {
            border: `1px solid ${hovered ? 'var(--border-strong)' : 'var(--border-default)'}`,
            background: hovered ? 'var(--bg-hover)' : 'transparent',
            color: 'var(--fg-default)',
          };

  return (
    <button
      type="button"
      autoFocus={autoFocus}
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        height: 34,
        padding: '0 16px',
        borderRadius: 10,
        fontSize: 12.5,
        fontWeight: 650,
        lineHeight: 1,
        whiteSpace: 'nowrap',
        cursor: 'pointer',
        transition: 'background 140ms ease, border-color 140ms ease, box-shadow 140ms ease',
        ...skin,
      }}
    >
      {label}
    </button>
  );
}

// ─── PauseConfirmDialog ─────────────────────────────────────────────────────

export interface PauseConfirmDialogProps {
  open: boolean;
  activeCount: number;
  onConfirm: () => void;
  onCancel: () => void;
}

export function PauseConfirmDialog({
  open,
  activeCount,
  onConfirm,
  onCancel,
}: PauseConfirmDialogProps) {
  const titleId = useId();
  const descId = useId();
  if (!open) return null;
  return (
    <ModalShell
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      onDismiss={onCancel}
      maxWidth={460}
      zIndex={DIALOG_Z_INDEX}
      testId="pause-confirm-dialog"
    >
      <ModalHeader style={HEADER_STYLE}>
        <DialogIconBadge tone="warning">
          <PauseIcon size={18} color="currentColor" />
        </DialogIconBadge>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2 id={titleId} style={TITLE_STYLE}>
            确认暂停全部？
          </h2>
          <p id={descId} style={DESCRIPTION_STYLE}>
            当前有 <strong style={{ color: 'var(--fg-strong)' }}>{activeCount}</strong>{' '}
            个活跃任务。暂停后将停止调度新的执行。
          </p>
        </div>
        <DialogCloseButton onClose={onCancel} />
      </ModalHeader>
      <ModalBody style={BODY_STYLE}>
        <ImpactList
          title="暂停后"
          tone="accent"
          items={[
            '正在进行的 LLM 调用会在当前轮次完成后停止',
            '已产出的内容不会丢失',
            '恢复后从断点继续执行',
          ]}
        />
      </ModalBody>
      <ModalFooter style={FOOTER_STYLE}>
        <span style={FOOTER_HINT_STYLE}>可随时在顶部状态栏恢复</span>
        <div style={FOOTER_ACTIONS_STYLE}>
          <DialogActionButton tone="secondary" label="取消" autoFocus onClick={onCancel} />
          <DialogActionButton tone="danger" label="确认暂停" onClick={onConfirm} />
        </div>
      </ModalFooter>
    </ModalShell>
  );
}

// ─── ResumeStaleDialog ──────────────────────────────────────────────────────

export interface ResumeStaleDialogProps {
  open: boolean;
  staleCount: number;
  onResumeAll: () => void;
  onDismiss: () => void;
}

export function ResumeStaleDialog({
  open,
  staleCount,
  onResumeAll,
  onDismiss,
}: ResumeStaleDialogProps) {
  const titleId = useId();
  const descId = useId();
  if (!open) return null;
  return (
    <ModalShell
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      onDismiss={onDismiss}
      maxWidth={460}
      zIndex={DIALOG_Z_INDEX}
      testId="resume-stale-dialog"
    >
      <ModalHeader style={HEADER_STYLE}>
        <DialogIconBadge tone="warning">
          <TimerIcon size={18} color="currentColor" />
        </DialogIconBadge>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2 id={titleId} style={TITLE_STYLE}>
            检测到 {staleCount} 个过期任务
          </h2>
          <p id={descId} style={DESCRIPTION_STYLE}>
            这些任务可能因 gateway 重启或网络中断而停滞，是否恢复执行？
          </p>
        </div>
        <DialogCloseButton onClose={onDismiss} />
      </ModalHeader>
      <ModalBody style={BODY_STYLE}>
        <ImpactList
          title="恢复前请留意"
          tone="warning"
          items={[
            '暂停时间较长时，上下文可能已过期',
            '部分中间状态可能需要重新计算',
            '建议检查恢复后的首个产物质量',
          ]}
        />
      </ModalBody>
      <ModalFooter style={FOOTER_STYLE}>
        <span style={FOOTER_HINT_STYLE}>恢复后会继续执行已暂停的任务</span>
        <div style={FOOTER_ACTIONS_STYLE}>
          <DialogActionButton tone="secondary" label="稍后处理" onClick={onDismiss} />
          <DialogActionButton tone="primary" label="恢复全部" autoFocus onClick={onResumeAll} />
        </div>
      </ModalFooter>
    </ModalShell>
  );
}

// ─── CancelHandoffButton ────────────────────────────────────────────────────

const BUTTON_DANGER: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minHeight: 32,
  padding: '0 14px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--danger) 40%, transparent)',
  background: 'color-mix(in srgb, var(--danger) 12%, var(--bg-overlay))',
  color: 'var(--danger)',
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 700,
};

export interface CancelHandoffButtonProps {
  handoffId: string;
  onCancel: (handoffId: string) => Promise<void>;
  disabled?: boolean;
}

/**
 * 取消 handoff 的统一包装：置忙 → try → finally 清忙（**无 catch**：异常上抛）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持「无 catch 的 try」与 finally 子句，本组件
 * 这处 try 会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runCancelHandoffOnce(ctx: {
  setBusy: (busy: boolean) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setBusy(true);
  try {
    await ctx.run();
  } finally {
    ctx.setBusy(false);
  }
}

export function CancelHandoffButton({ handoffId, onCancel, disabled }: CancelHandoffButtonProps) {
  const [busy, setBusy] = useState(false);
  const handleClick = async () => {
    // try/finally 下沉到模块级 `runCancelHandoffOnce`（见其注释）。
    await runCancelHandoffOnce({
      setBusy,
      run: async () => {
        await onCancel(handoffId);
      },
    });
  };
  return (
    <button
      type="button"
      style={{ ...BUTTON_DANGER, opacity: disabled || busy ? 0.6 : 1 }}
      disabled={disabled || busy}
      onClick={() => void handleClick()}
    >
      {busy ? '取消中…' : '取消'}
    </button>
  );
}

// ─── TeamRuntimeActionButton ────────────────────────────────────────────────

const RUNTIME_ACTION_BTN_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  minHeight: 22,
  padding: '0 12px',
  borderRadius: 'var(--team-status-btn-radius, 0)',
  fontSize: 10,
  fontWeight: 650,
  flexShrink: 0,
  whiteSpace: 'nowrap',
  border: 'none',
  cursor: 'pointer',
};

export interface TeamRuntimeActionButtonProps {
  paused: boolean;
  busy?: boolean;
  onPauseAll?: () => void;
  onResumeAll?: () => void;
}

/**
 * 运行树暂停 / 恢复按钮（手机端状态横幅 / 导航行操作区复用）。
 *
 * 与 TeamStatusBar 的操作按钮共用 `team-v2-control team-status-action` 视觉类，
 * 不依赖顶栏布局，可在任意容器里渲染。
 */
export function TeamRuntimeActionButton({
  paused,
  busy = false,
  onPauseAll,
  onResumeAll,
}: TeamRuntimeActionButtonProps) {
  const onClick = paused ? onResumeAll : onPauseAll;
  if (!onClick) return null;
  const label = paused ? (busy ? '恢复中…' : '恢复全部') : busy ? '暂停中…' : '暂停全部';
  return (
    <button
      type="button"
      className="team-v2-control team-status-action"
      onClick={onClick}
      disabled={busy}
      style={{
        ...RUNTIME_ACTION_BTN_STYLE,
        cursor: busy ? 'not-allowed' : 'pointer',
        opacity: busy ? 0.6 : 1,
        color: paused ? 'var(--success)' : 'var(--accent)',
      }}
    >
      {label}
    </button>
  );
}
