import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useModalFocusManagement } from '@openAwork/shared-ui';
import {
  createHostsClient,
  HttpError,
  type HostStatus,
  type HostSummary,
} from '@openAwork/web-client';

interface SessionHostDialogProps {
  isOpen: boolean;
  onClose: () => void;
  sessionId: string;
  currentWorkingDirectory: string | null;
  currentSshConnectionId: string | null;
  gatewayUrl: string;
  /**
   * 桌面端处于 remote 网关模式时传入「整客户端指向的远端网关地址」。
   * 服务端 `GET /hosts?remoteGatewayUrl=` 据此投影出只读的 `remote-gateway` 卡片
   * （HOST-01 的 host 视图是统一 DTO，不按会话绑定远端网关）。本地 / Web 模式传 null。
   */
  remoteGatewayUrl?: string | null;
  token: string;
  onComplete: () => void;
}

const OVERLAY_STYLE: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'color-mix(in srgb, var(--bg-base) 82%, transparent)',
  zIndex: 100,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 16,
  overflowY: 'auto',
  overscrollBehavior: 'contain',
};

const PANEL_STYLE: React.CSSProperties = {
  width: 'min(640px, 96vw)',
  maxHeight: 'calc(100vh - 32px)',
  minHeight: 0,
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  // auto margin：内容高于可视视口时归零、面板回到顶部，否则 flex 居中会把顶部裁掉。
  marginTop: 'auto',
  marginBottom: 'auto',
  background: 'var(--bg-overlay)',
  border: '1px solid var(--border-default)',
  borderRadius: 10,
  padding: '18px 20px',
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  boxShadow: 'var(--shadow-lg)',
  color: 'var(--fg-strong)',
};

const INPUT_STYLE: React.CSSProperties = {
  width: '100%',
  padding: '8px 10px',
  border: '1px solid var(--border-default)',
  borderRadius: 6,
  background: 'var(--bg-surface)',
  color: 'var(--fg-strong)',
  fontSize: 13,
  fontFamily: 'var(--mono)',
  boxSizing: 'border-box',
};

const CARD_STYLE: React.CSSProperties = {
  border: '1px solid var(--border-subtle)',
  borderRadius: 8,
  padding: '10px 12px',
  background: 'var(--bg-surface)',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  textAlign: 'left',
  width: '100%',
  color: 'var(--fg-strong)',
  cursor: 'pointer',
};

const PRIMARY_BUTTON: React.CSSProperties = {
  padding: '8px 14px',
  borderRadius: 6,
  border: '1px solid var(--accent)',
  background: 'var(--accent)',
  color: 'var(--fg-on-accent)',
  cursor: 'pointer',
  fontWeight: 600,
  fontSize: 13,
};

const SECONDARY_BUTTON: React.CSSProperties = {
  padding: '8px 14px',
  borderRadius: 6,
  border: '1px solid var(--border-default)',
  background: 'var(--bg-surface)',
  color: 'var(--fg-strong)',
  cursor: 'pointer',
  fontSize: 13,
};

const CAPABILITY_LABELS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'files.read', label: '读取文件' },
  { id: 'files.write', label: '写入文件' },
  { id: 'files.edit', label: '编辑' },
  { id: 'files.patch', label: 'Patch' },
  { id: 'files.ast_grep', label: 'AST 替换' },
  { id: 'files.create_directory', label: '建目录' },
  { id: 'terminal.pty', label: '终端' },
  { id: 'git', label: 'Git' },
  { id: 'review', label: '审查' },
  { id: 'worktree', label: 'Worktree' },
  { id: 'run_code', label: 'run_code' },
  { id: 'lsp', label: 'LSP' },
  { id: 'codegraph', label: 'CodeGraph' },
  { id: 'look_at', label: '多模态' },
  { id: 'browser', label: '浏览器' },
];

const HOST_STATUS_LABELS: Record<HostStatus, string> = {
  online: '在线',
  offline: '未连接',
  connecting: '连接中',
  error: '连接失败',
  configured: '已配置',
};

const HOST_STATUS_COLORS: Record<HostStatus, string> = {
  online: 'var(--success)',
  offline: 'var(--fg-muted)',
  connecting: 'var(--warning)',
  error: 'var(--danger)',
  configured: 'var(--aux)',
};

function readErrorMessage(error: unknown): string {
  if (error instanceof HttpError) {
    const data = error.data as { error?: unknown; message?: unknown } | undefined;
    if (typeof data?.error === 'string' && data.error.length > 0) return data.error;
    if (typeof data?.message === 'string' && data.message.length > 0) return data.message;
  }
  return error instanceof Error ? error.message : String(error);
}

async function runHostBindOnce(ctx: {
  setSubmitting: (submitting: boolean) => void;
  setError: (message: string | null) => void;
  run: () => Promise<void>;
  onError: (error: unknown) => void;
}): Promise<void> {
  ctx.setSubmitting(true);
  ctx.setError(null);
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.setSubmitting(false);
  }
}

export function SessionHostDialog({
  isOpen,
  onClose,
  sessionId,
  currentWorkingDirectory,
  currentSshConnectionId,
  gatewayUrl,
  remoteGatewayUrl = null,
  token,
  onComplete,
}: SessionHostDialogProps) {
  const hostsClient = useMemo(() => createHostsClient(gatewayUrl), [gatewayUrl]);
  const currentHostId = currentSshConnectionId ? `ssh:${currentSshConnectionId}` : 'local';
  const [hosts, setHosts] = useState<HostSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedHostId, setSelectedHostId] = useState(currentHostId);
  const [workingDirectoryDraft, setWorkingDirectoryDraft] = useState(currentWorkingDirectory ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusManagement(dialogRef, isOpen);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedHostId(currentHostId);
    setWorkingDirectoryDraft(currentWorkingDirectory ?? '');
    setError(null);
    setLoadError(null);
    setSubmitting(false);
    setLoading(true);
    let cancelled = false;
    const controller = new AbortController();
    void hostsClient
      .list(token, {
        signal: controller.signal,
        ...(remoteGatewayUrl ? { remoteGatewayUrl } : {}),
      })
      .then((nextHosts) => {
        if (cancelled) return;
        setHosts(nextHosts);
        if (nextHosts.length > 0 && !nextHosts.some((host) => host.id === currentHostId)) {
          setSelectedHostId(nextHosts[0]?.id ?? 'local');
        }
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setLoadError(readErrorMessage(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [currentHostId, currentWorkingDirectory, hostsClient, isOpen, remoteGatewayUrl, token]);

  useEffect(() => {
    if (!isOpen || submitting) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, submitting]);

  const selectedHost = useMemo(
    () => hosts.find((host) => host.id === selectedHostId) ?? null,
    [hosts, selectedHostId],
  );

  const selectHost = useCallback(
    (host: HostSummary) => {
      if (host.kind === 'remote-gateway') return;
      setSelectedHostId(host.id);
      setError(null);
      if (host.kind === 'ssh') {
        const preferred =
          currentSshConnectionId === host.sshConnectionId && currentWorkingDirectory
            ? currentWorkingDirectory
            : (host.workspaceRoots[0] ?? '');
        setWorkingDirectoryDraft(preferred);
      } else {
        setWorkingDirectoryDraft(currentSshConnectionId ? '' : (currentWorkingDirectory ?? ''));
      }
    },
    [currentSshConnectionId, currentWorkingDirectory],
  );

  if (!isOpen) return null;

  async function submit(): Promise<void> {
    if (submitting) return;
    if (!selectedHost) {
      setError('请选择目标 Host。');
      return;
    }
    if (selectedHost.kind === 'remote-gateway') {
      setError('远端网关是整客户端配置，不支持按会话切换。');
      return;
    }
    const trimmedDir = workingDirectoryDraft.trim();
    if (selectedHost.kind === 'ssh' && trimmedDir.length === 0) {
      setError('切换到 SSH host 必须填写远端工作目录（绝对路径）。');
      return;
    }
    await runHostBindOnce({
      setSubmitting,
      setError,
      onError: (caught) => {
        setError(readErrorMessage(caught));
      },
      run: async () => {
        await hostsClient.bindSession(token, sessionId, {
          hostId: selectedHost.id,
          workingDirectory:
            selectedHost.kind === 'ssh' ? trimmedDir : trimmedDir.length > 0 ? trimmedDir : null,
        });
        onComplete();
        onClose();
      },
    });
  }

  return (
    <div
      ref={dialogRef}
      style={OVERLAY_STYLE}
      role="dialog"
      aria-modal="true"
      aria-label="切换会话 Host"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <div style={PANEL_STYLE}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>切换会话 Host</h3>
          <p style={{ margin: 0, color: 'var(--fg-default)', fontSize: 12, lineHeight: 1.6 }}>
            选择该会话执行的 host（本机 / SSH）。切换要求会话处于空闲状态且无待审批 / 待回答问题；
            工具与终端会按所选 host 执行，不支持的工具有明确提示且不会回退到本机。
          </p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 600 }}>当前 Host</span>
          <div style={{ fontSize: 12, fontFamily: 'var(--mono)', color: 'var(--fg-default)' }}>
            {currentSshConnectionId ? `SSH · ${currentSshConnectionId}` : '本机'}
          </div>
        </div>

        {loading ? (
          <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>正在加载 host 列表…</div>
        ) : loadError ? (
          <div role="alert" style={{ fontSize: 12, color: 'var(--danger)' }}>
            {loadError}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {hosts.map((host) => {
              const selected = host.id === selectedHostId;
              const isCurrent = host.id === currentHostId;
              const disabled = host.kind === 'remote-gateway';
              return (
                <button
                  key={host.id}
                  type="button"
                  onClick={() => selectHost(host)}
                  disabled={disabled || submitting}
                  aria-pressed={selected}
                  style={{
                    ...CARD_STYLE,
                    borderColor: selected ? 'var(--accent)' : 'var(--border-subtle)',
                    opacity: disabled ? 0.6 : 1,
                    cursor: disabled ? 'not-allowed' : 'pointer',
                  }}
                  title={
                    disabled
                      ? '远端网关是整客户端配置（切换网关地址），不支持按会话绑定'
                      : undefined
                  }
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontWeight: 700, fontSize: 13 }}>{host.label}</span>
                      <span
                        style={{
                          fontSize: 10,
                          padding: '1px 6px',
                          borderRadius: 999,
                          border: '1px solid var(--border-subtle)',
                          color: 'var(--fg-muted)',
                        }}
                      >
                        {host.kind === 'local' ? '本机' : host.kind === 'ssh' ? 'SSH' : '远程网关'}
                      </span>
                      {isCurrent ? (
                        <span style={{ fontSize: 10, color: 'var(--accent)', fontWeight: 600 }}>
                          当前
                        </span>
                      ) : null}
                    </div>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        fontSize: 11,
                        color: HOST_STATUS_COLORS[host.status],
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          background: HOST_STATUS_COLORS[host.status],
                        }}
                      />
                      {HOST_STATUS_LABELS[host.status]}
                    </span>
                  </div>
                  {host.kind === 'ssh' && host.status !== 'online' ? (
                    <span style={{ fontSize: 11, color: 'var(--warning)' }}>
                      该连接当前未在线；切换后需先连接 SSH 才能执行远端工具。
                    </span>
                  ) : null}
                  {host.workspaceRoots.length > 0 ? (
                    <span
                      style={{
                        fontSize: 11,
                        color: 'var(--fg-muted)',
                        fontFamily: 'var(--mono)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={host.workspaceRoots.join('\n')}
                    >
                      工作区：{host.workspaceRoots.join(' · ')}
                    </span>
                  ) : null}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {CAPABILITY_LABELS.map((capability) => {
                      const supported = host.capabilities.includes(capability.id);
                      return (
                        <span
                          key={capability.id}
                          title={
                            supported
                              ? `支持：${capability.label}`
                              : `当前 Host 不支持：${capability.label}（调用时会被明确拒绝，不会回退到本机）`
                          }
                          style={{
                            fontSize: 10,
                            padding: '1px 6px',
                            borderRadius: 999,
                            border: '1px solid var(--border-subtle)',
                            color: supported ? 'var(--fg-default)' : 'var(--fg-muted)',
                            opacity: supported ? 1 : 0.35,
                            textDecoration: supported ? 'none' : 'line-through',
                          }}
                        >
                          {capability.label}
                        </span>
                      );
                    })}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {selectedHost && selectedHost.kind !== 'remote-gateway' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label
              htmlFor="session-host-working-directory"
              style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 600 }}
            >
              {selectedHost.kind === 'ssh'
                ? '远端工作目录（绝对路径）'
                : '本地工作目录（留空则解绑工作区）'}
            </label>
            <input
              id="session-host-working-directory"
              type="text"
              value={workingDirectoryDraft}
              onChange={(event) => setWorkingDirectoryDraft(event.target.value)}
              placeholder={
                selectedHost.kind === 'ssh' ? '/home/user/project' : '/absolute/path/to/workspace'
              }
              style={INPUT_STYLE}
              spellCheck={false}
              disabled={submitting}
            />
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            style={{
              padding: '8px 10px',
              border: '1px solid var(--danger)',
              borderRadius: 6,
              background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
              color: 'var(--danger)',
              fontSize: 12,
              lineHeight: 1.6,
            }}
          >
            {error}
          </div>
        ) : null}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" onClick={onClose} style={SECONDARY_BUTTON} disabled={submitting}>
            取消
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            style={{
              ...PRIMARY_BUTTON,
              opacity:
                submitting || !selectedHost || selectedHost.kind === 'remote-gateway' ? 0.6 : 1,
              cursor:
                submitting || !selectedHost || selectedHost.kind === 'remote-gateway'
                  ? 'not-allowed'
                  : 'pointer',
            }}
            disabled={submitting || !selectedHost || selectedHost.kind === 'remote-gateway'}
          >
            {submitting ? '切换中…' : '应用 Host'}
          </button>
        </div>
      </div>
    </div>
  );
}
