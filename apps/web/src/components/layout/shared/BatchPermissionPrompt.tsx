/**
 * 同会话多条待审批权限请求的合并弹窗。
 *
 * 批量工具（`batch` / `run_code`）或同轮多个工具调用会同时创建多条 pending
 * 权限请求。旧实现一次只展示第一条，批准后又从通知快照里恢复下一条——用户看到
 * 的是弹窗反复出现（「批准一个又弹一个」）。这里把同批请求合并成一个列表：逐条
 * 处理，或一键「全部允许一次 / 全部拒绝」。
 */

import type { CSSProperties } from 'react';
import type { PermissionDecision } from '@openAwork/shared-ui';
import type { SessionPendingPermissionState } from '../../../utils/permission/pending-permission-state.js';
import { toolDisplayName } from '../../chat/tool-call/shared/tool-call-presentation.js';

const RISK_LABELS: Record<string, string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
};

const RISK_COLORS: Record<string, string> = {
  low: 'var(--success, #22c55e)',
  medium: 'var(--warning, #f59e0b)',
  high: 'var(--danger, #ef4444)',
};

export interface BatchPermissionPromptProps {
  permissions: SessionPendingPermissionState[];
  /** 当前正在提交的单条决策（用于禁用该条按钮并展示处理中）。 */
  pendingDecision: { requestId: string; decision: PermissionDecision } | null;
  /** 批量决策进行中（全部允许一次 / 全部拒绝）。 */
  batchPendingDecision: 'once' | 'reject' | null;
  errorMessage?: string;
  sessionTitle?: string;
  onNavigateToSession?: () => void;
  onDecide: (requestId: string, decision: PermissionDecision) => void;
  onBatchDecide: (decision: 'once' | 'reject') => void;
  style?: CSSProperties;
}

function decisionButtonStyle(
  tone: 'primary' | 'secondary' | 'danger',
  disabled: boolean,
): CSSProperties {
  const palette =
    tone === 'primary'
      ? {
          fg: 'var(--bg-overlay)',
          bg: 'var(--accent)',
          border: 'color-mix(in srgb, var(--accent) 70%, transparent)',
        }
      : tone === 'secondary'
        ? {
            fg: 'var(--fg-strong)',
            bg: 'rgba(99,102,241,0.14)',
            border: 'rgba(99,102,241,0.36)',
          }
        : {
            fg: 'var(--danger)',
            bg: 'rgba(248,113,113,0.08)',
            border: 'rgba(248,113,113,0.32)',
          };
  return {
    appearance: 'none',
    background: palette.bg,
    color: palette.fg,
    border: `1px solid ${palette.border}`,
    borderRadius: 7,
    padding: '0.3rem 0.65rem',
    fontSize: 11,
    fontWeight: tone === 'primary' ? 700 : 600,
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.65 : 1,
    transition: 'opacity 120ms ease, background 120ms ease',
  };
}

export function BatchPermissionPrompt({
  permissions,
  pendingDecision,
  batchPendingDecision,
  errorMessage,
  sessionTitle,
  onNavigateToSession,
  onDecide,
  onBatchDecide,
  style,
}: BatchPermissionPromptProps) {
  const isSubmitting = batchPendingDecision !== null || pendingDecision !== null;
  const hasActionable = permissions.some((permission) => permission.status !== 'deciding');
  const batchDisabled = isSubmitting || !hasActionable;

  return (
    <div
      role="dialog"
      aria-label="批量权限请求"
      aria-busy={isSubmitting}
      data-testid="batch-permission-prompt"
      style={{
        border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
        borderRadius: 12,
        padding: 14,
        background: 'var(--bg-overlay)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        maxWidth: 440,
        minWidth: 340,
        maxHeight: 'calc(100vh - 80px)',
        overflowY: 'auto',
        scrollbarWidth: 'thin',
        scrollbarColor: 'rgba(148,163,184,0.25) transparent',
        boxShadow: '0 22px 56px rgba(15, 23, 42, 0.45)',
        willChange: 'transform, opacity',
        ...style,
      }}
    >
      {/* 会话标题并入头部同一行：标题异步到达，独立一行会在首帧后把卡片撑高 = 可见跳动。 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span
          aria-hidden="true"
          style={{
            width: 22,
            height: 22,
            borderRadius: 6,
            background: 'color-mix(in srgb, var(--warning) 18%, transparent)',
            color: 'var(--warning)',
            display: 'grid',
            placeItems: 'center',
            fontSize: 13,
            fontWeight: 700,
          }}
        >
          ⚠
        </span>
        <span
          style={{
            fontSize: 13,
            fontWeight: 700,
            color: 'var(--fg-strong)',
            letterSpacing: '-0.01em',
          }}
        >
          权限申请
        </span>
        <span
          style={{
            fontSize: 10,
            fontWeight: 700,
            padding: '2px 7px',
            borderRadius: 999,
            background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
            color: 'var(--accent)',
          }}
        >
          共 {permissions.length} 项
        </span>
        <span style={{ flex: 1 }} />
        {sessionTitle &&
          (onNavigateToSession ? (
            <button
              type="button"
              onClick={onNavigateToSession}
              title={`跳转到会话：${sessionTitle}`}
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'var(--accent)',
                fontWeight: 600,
                fontSize: 10.5,
                lineHeight: 1.2,
                maxWidth: 150,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              来自 {sessionTitle}
            </button>
          ) : (
            <span
              style={{
                fontSize: 10.5,
                lineHeight: 1.2,
                fontWeight: 600,
                color: 'var(--fg-muted)',
                maxWidth: 150,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              来自 {sessionTitle}
            </span>
          ))}
      </div>

      <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
        同一批触发的 {permissions.length} 个权限申请已合并展示；可逐条处理，或一次全部处理。
      </div>

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          maxHeight: 'calc(100vh - 300px)',
          overflowY: 'auto',
          scrollbarWidth: 'thin',
          scrollbarColor: 'rgba(148,163,184,0.25) transparent',
        }}
      >
        {permissions.map((permission) => {
          const rowPending = pendingDecision?.requestId === permission.requestId;
          const isDeciding = permission.status === 'deciding';
          const disabled = isSubmitting || isDeciding;
          const riskColor = RISK_COLORS[permission.riskLevel] ?? 'var(--fg-muted)';
          return (
            <div
              key={permission.requestId}
              data-testid={`batch-permission-item-${permission.requestId}`}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
                padding: '8px 10px',
                borderRadius: 8,
                border: `1px solid ${rowPending ? 'var(--accent)' : 'rgba(148,163,184,0.18)'}`,
                background: 'var(--bg-raised)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span
                  style={{
                    fontFamily: 'var(--font-mono, monospace)',
                    fontSize: 12,
                    fontWeight: 700,
                    color: 'var(--accent)',
                  }}
                >
                  {toolDisplayName(permission.toolName)}
                </span>
                <span style={{ flex: 1 }} />
                <span
                  style={{
                    fontSize: 9,
                    fontWeight: 700,
                    padding: '1px 6px',
                    borderRadius: 999,
                    background: `${riskColor}22`,
                    color: riskColor,
                  }}
                >
                  {RISK_LABELS[permission.riskLevel] ?? permission.riskLevel}
                </span>
              </div>

              <div style={{ fontSize: 11.5, color: 'var(--fg-strong)', lineHeight: 1.5 }}>
                {permission.reason}
              </div>

              <code
                style={{
                  display: 'block',
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: 10.5,
                  padding: '4px 6px',
                  background: 'rgba(15,23,42,0.45)',
                  border: '1px solid rgba(148,163,184,0.18)',
                  borderRadius: 5,
                  color: 'var(--fg-strong)',
                  wordBreak: 'break-all',
                  whiteSpace: 'pre-wrap',
                  maxHeight: 60,
                  overflowY: 'auto',
                }}
              >
                {permission.previewAction ?? permission.scope}
              </code>

              {permission.codePreview && (
                <pre
                  style={{
                    margin: 0,
                    fontFamily: 'var(--font-mono, monospace)',
                    fontSize: 10.5,
                    lineHeight: 1.5,
                    padding: '4px 6px',
                    background: 'rgba(15,23,42,0.45)',
                    border: '1px solid rgba(148,163,184,0.18)',
                    borderRadius: 5,
                    color: 'var(--fg-strong)',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    maxHeight: 120,
                    overflowY: 'auto',
                  }}
                >
                  {permission.codePreview}
                </pre>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onDecide(permission.requestId, 'reject')}
                  style={decisionButtonStyle('danger', disabled)}
                >
                  拒绝
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onDecide(permission.requestId, 'once')}
                  style={decisionButtonStyle('secondary', disabled)}
                >
                  允许一次
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onDecide(permission.requestId, 'session')}
                  style={decisionButtonStyle('primary', disabled)}
                >
                  本会话允许
                </button>
                {rowPending && (
                  <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>正在提交…</span>
                )}
                {isDeciding && (
                  <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>正在裁决…</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {(isSubmitting || errorMessage) && (
        <div
          role={errorMessage ? 'alert' : 'status'}
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            padding: '0.5rem 0.7rem',
            borderRadius: 8,
            border: errorMessage
              ? '1px solid rgba(248,113,113,0.28)'
              : '1px solid color-mix(in srgb, var(--warning) 30%, transparent)',
            background: errorMessage
              ? 'rgba(127, 29, 29, 0.22)'
              : 'color-mix(in srgb, var(--warning) 10%, transparent)',
            color: errorMessage ? '#fecaca' : 'var(--fg-strong)',
            fontSize: 11,
            lineHeight: 1.5,
          }}
        >
          <span aria-hidden="true" style={{ fontSize: 12, lineHeight: 1.2 }}>
            {errorMessage ? '⚠' : '⏳'}
          </span>
          <span>
            {errorMessage ??
              `正在批量提交「${batchPendingDecision === 'reject' ? '全部拒绝' : '全部允许一次'}」，请稍候…`}
          </span>
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
        <button
          type="button"
          disabled={batchDisabled}
          onClick={() => onBatchDecide('reject')}
          style={decisionButtonStyle('danger', batchDisabled)}
        >
          全部拒绝
        </button>
        <button
          type="button"
          disabled={batchDisabled}
          onClick={() => onBatchDecide('once')}
          style={decisionButtonStyle('primary', batchDisabled)}
        >
          全部允许一次
        </button>
      </div>

      <div style={{ fontSize: 10, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
        批量操作仅提供「全部允许一次」与「全部拒绝」；需要放宽授权范围时请逐条处理。
      </div>
    </div>
  );
}
