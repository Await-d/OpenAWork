/* ── Workspace warp dialog (P3-WARP stage 0) ──
 *
 * Lets the user explicitly rebind a session's `workingDirectory` to a
 * different absolute path. The gateway's `PATCH /sessions/:id/workspace`
 * endpoint enforces the legacy "first workspace wins" lock by default
 * — this dialog wraps that endpoint with the `force=true` opt-in so
 * the warp is always a deliberate user action, never a silent rebind.
 *
 * Constraints kept on purpose:
 *   - Path must be absolute (the gateway's `validateWorkspacePath`
 *     would reject relative paths anyway, but we surface a friendlier
 *     hint inline rather than waiting on a 403).
 *   - When the request hits the gateway's 409 immutable-workspace
 *     guard, we leave the dialog open so the user can retry with the
 *     "force" checkbox toggled on.
 *   - Saved workspace paths from the UI store are surfaced as quick
 *     pick chips so the user does not have to retype a long path.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useModalFocusManagement } from '@openAwork/shared-ui';
import {
  HttpError,
  type SessionWorkspaceBinding,
  type SessionWorktreeCreateJob,
  type SessionsClient,
} from '@openAwork/web-client';
import { useLocalSavedWorkspacePaths } from '../../../stores/ui/uiState.js';

interface WorkspaceWarpDialogProps {
  isOpen: boolean;
  onClose: () => void;
  sessionId: string;
  currentWorkingDirectory: string | null;
  currentWorkspaceBinding?: SessionWorkspaceBinding | null;
  sessionsClient: SessionsClient;
  token: string;
  onComplete: () => void;
}

const OVERLAY_STYLE: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'var(--bg-base)',
  zIndex: 100,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 16,
  // 与 ModalShell 同口径：遮罩可整体滚动，卡片有高度上限。
  overflowY: 'auto',
  overscrollBehavior: 'contain',
};

const PANEL_STYLE: React.CSSProperties = {
  width: 'min(560px, 96vw)',
  background: 'var(--bg-overlay)',
  border: '1px solid var(--border-default)',
  borderRadius: 10,
  padding: '18px 20px',
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  boxShadow: 'var(--shadow-lg)',
  color: 'var(--fg-strong)',
  // 已保存路径的快捷 chips 会随工作区数量变多，必须给高度上限（内联用 vh）。
  maxHeight: 'calc(100vh - 32px)',
  minHeight: 0,
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  // auto margin：内容高于可视视口时归零、面板回到顶部，否则 flex 居中会把顶部裁掉。
  marginTop: 'auto',
  marginBottom: 'auto',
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

const PILL_STYLE: React.CSSProperties = {
  fontSize: 11,
  padding: '3px 8px',
  borderRadius: 999,
  border: '1px solid var(--border-subtle)',
  background: 'var(--bg-surface)',
  color: 'var(--fg-default)',
  cursor: 'pointer',
  fontFamily: 'var(--mono)',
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

function readErrorCode(err: unknown): string | undefined {
  if (!(err instanceof HttpError)) return undefined;
  const data = err.data as { code?: unknown } | undefined;
  return typeof data?.code === 'string' ? data.code : undefined;
}

function readServerErrorMessage(err: unknown): string | null {
  if (err instanceof HttpError) {
    const data = err.data as { error?: unknown; message?: unknown } | undefined;
    if (typeof data?.error === 'string' && data.error.length > 0) return data.error;
    if (typeof data?.message === 'string' && data.message.length > 0) return data.message;
  }
  return err instanceof Error ? err.message : null;
}

function isAbsoluteWorkspaceInput(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * 工作区切换提交的统一包装：置 submitting / 清 error → try → catch 交给 `onError`
 * → finally 清 submitting。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，也不支持 try 内
 * 的值块（`...(cond ? … : {})`、`&&`）。语义逐字照搬。
 */
async function runWorkspaceWarpOnce(ctx: {
  setSubmitting: (submitting: boolean) => void;
  setError: (message: string | null) => void;
  onError: (error: unknown) => void;
  run: () => Promise<void>;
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

function isTerminalWorktreeJob(job: SessionWorktreeCreateJob): boolean {
  return job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled';
}

function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal.aborted) {
      rejectDelay(new Error('polling aborted'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveDelay();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      rejectDelay(new Error('polling aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function pollWorktreeCreateJob(ctx: {
  sessionsClient: SessionsClient;
  token: string;
  sessionId: string;
  jobId: string;
  signal: AbortSignal;
  onUpdate: (job: SessionWorktreeCreateJob) => void;
}): Promise<SessionWorktreeCreateJob | null> {
  let current = await ctx.sessionsClient.getWorktreeCreateJob(ctx.token, ctx.sessionId, ctx.jobId);
  ctx.onUpdate(current);
  while (!isTerminalWorktreeJob(current)) {
    await delayWithSignal(500, ctx.signal);
    current = await ctx.sessionsClient.getWorktreeCreateJob(ctx.token, ctx.sessionId, ctx.jobId);
    ctx.onUpdate(current);
  }
  return current;
}

export function WorkspaceWarpDialog({
  isOpen,
  onClose,
  sessionId,
  currentWorkingDirectory,
  currentWorkspaceBinding = null,
  sessionsClient,
  token,
  onComplete,
}: WorkspaceWarpDialogProps) {
  // warp 目标是本地目录（远端工作区走 SSH 选择器），故取本地投影即可。
  const savedWorkspacePaths = useLocalSavedWorkspacePaths();
  const [mode, setMode] = useState<'directory' | 'worktree' | 'create'>(
    currentWorkspaceBinding?.kind ?? 'directory',
  );
  const [draft, setDraft] = useState(currentWorkingDirectory ?? '');
  const [createBaseRef, setCreateBaseRef] = useState('');
  const [createBranchName, setCreateBranchName] = useState('');
  const [createCopyUncommitted, setCreateCopyUncommitted] = useState(true);
  const [createJob, setCreateJob] = useState<SessionWorktreeCreateJob | null>(null);
  const [cancelRequested, setCancelRequested] = useState(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const [force, setForce] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusManagement(dialogRef, isOpen);

  // Each time the dialog opens reset transient state so a previously
  // surfaced error or stale draft does not bleed across sessions.
  useEffect(() => {
    if (isOpen) {
      setMode(currentWorkspaceBinding?.kind ?? 'directory');
      setDraft(currentWorkingDirectory ?? '');
      setCreateBaseRef('');
      setCreateBranchName('');
      setCreateCopyUncommitted(true);
      setCreateJob(null);
      setCancelRequested(false);
      setForce(false);
      setError(null);
      setSubmitting(false);
    }
    return () => {
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
    };
  }, [isOpen, currentWorkingDirectory, currentWorkspaceBinding?.kind]);

  // Esc = 关闭（与「取消」同语义）。提交中不关：请求还在飞，关掉会让用户
  // 既看不到结果也无法重试。原来这个弹窗没有任何键盘关闭通道。
  useEffect(() => {
    if (!isOpen || submitting) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, submitting, onClose]);

  const trimmedDraft = draft.trim();
  const isAbsolute = isAbsoluteWorkspaceInput(trimmedDraft);
  const currentKind = currentWorkspaceBinding?.kind ?? 'directory';
  const unchanged =
    mode !== 'create' && mode === currentKind && trimmedDraft === (currentWorkingDirectory ?? '');
  const willClear = mode === 'directory' && trimmedDraft.length === 0;
  const requiresForce = !!currentWorkingDirectory && (mode === 'create' || !unchanged);
  const createDisabled = mode === 'create' && !isAbsolute;

  const quickPicks = useMemo(
    () =>
      mode === 'directory'
        ? savedWorkspacePaths.filter(
            (path) => path !== currentWorkingDirectory && path !== trimmedDraft,
          )
        : [],
    [savedWorkspacePaths, currentWorkingDirectory, trimmedDraft, mode],
  );

  if (!isOpen) return null;

  async function submit(): Promise<void> {
    if (submitting) return;
    if (mode === 'worktree' && trimmedDraft.length === 0) {
      setError('请输入已有 worktree 的绝对路径');
      return;
    }
    if (mode === 'create' && trimmedDraft.length === 0) {
      setError('请输入源仓库的绝对路径（repoRoot）');
      return;
    }
    if (!willClear && !isAbsolute) {
      setError('请输入绝对路径（以 / 或盘符开头）');
      return;
    }
    if (mode === 'create') {
      setCreateJob(null);
      setCancelRequested(false);
      pollAbortRef.current?.abort();
      const controller = new AbortController();
      pollAbortRef.current = controller;
      await runWorkspaceWarpOnce({
        setSubmitting,
        setError,
        onError: (err) => {
          const code = readErrorCode(err);
          if (code === 'workspace_immutable' && requiresForce && !force) {
            setError(
              '该会话已绑定原工作区。要自动创建并切换到新 worktree，请勾选“强制切换”后重试。',
            );
          } else if (err instanceof HttpError && err.status === 403) {
            setError(readServerErrorMessage(err) ?? '该路径不允许（被工作区安全策略拒绝）');
          } else if (err instanceof HttpError && err.status === 404) {
            setError(readServerErrorMessage(err) ?? '会话不存在或不属于当前用户');
          } else if (err instanceof HttpError && err.status === 409) {
            setError(readServerErrorMessage(err) ?? '会话当前状态不允许自动创建 worktree');
          } else {
            setError(readServerErrorMessage(err) ?? `自动创建 worktree 失败：${String(err)}`);
          }
        },
        run: async () => {
          const started = await sessionsClient.createWorktreeJob(token, sessionId, {
            repoRoot: trimmedDraft,
            ...(createBaseRef.trim() ? { baseRef: createBaseRef.trim() } : {}),
            ...(createBranchName.trim() ? { branchName: createBranchName.trim() } : {}),
            ...(createBaseRef.trim().length === 0
              ? { copyUncommitted: createCopyUncommitted }
              : {}),
            ...(requiresForce && force ? { force: true } : {}),
          });
          setCreateJob(started);
          const finished = await pollWorktreeCreateJob({
            sessionsClient,
            token,
            sessionId,
            jobId: started.id,
            signal: controller.signal,
            onUpdate: (job) => setCreateJob(job),
          });
          if (!finished) return;
          if (finished.status === 'completed') {
            onComplete();
            onClose();
            return;
          }
          if (finished.status === 'cancelled') {
            setError('已取消自动创建，网关已回滚本次创建的目录与分支。');
            return;
          }
          setError(finished.error ?? '自动创建 worktree 失败。');
        },
      });
      return;
    }
    // 置 submitting / 清 error 与 try/catch/finally 一起下沉到模块级 `runWorkspaceWarpOnce`。
    await runWorkspaceWarpOnce({
      setSubmitting,
      setError,
      onError: (err) => {
        const code = readErrorCode(err);
        if (
          mode === 'directory' &&
          err instanceof HttpError &&
          err.status === 409 &&
          requiresForce &&
          !force
        ) {
          // Surface the lock as a structured warning so the user can
          // tick the force checkbox and retry — we keep the dialog
          // open instead of bouncing them back to the detail panel.
          setError('该会话已绑定原工作区。要切换到新路径，请勾选下方“强制切换”后重试。');
        } else if (code === 'workspace_immutable' && requiresForce && !force) {
          setError('该会话已绑定原工作区。要切换到新 worktree，请勾选下方“强制切换”后重试。');
        } else if (err instanceof HttpError && err.status === 403) {
          setError(readServerErrorMessage(err) ?? '该路径不允许（被工作区安全策略拒绝）');
        } else if (err instanceof HttpError && err.status === 404) {
          setError(readServerErrorMessage(err) ?? '会话不存在或不属于当前用户');
        } else if (err instanceof HttpError && err.status === 409) {
          setError(readServerErrorMessage(err) ?? '会话当前状态不允许切换工作区');
        } else {
          setError(readServerErrorMessage(err) ?? `切换失败：${String(err)}`);
        }
      },
      run: async () => {
        if (mode === 'worktree') {
          await sessionsClient.importWorktree(token, sessionId, {
            path: trimmedDraft,
            ...(requiresForce && force ? { force: true } : {}),
          });
        } else {
          await sessionsClient.warpWorkspace(token, sessionId, {
            workingDirectory: willClear ? null : trimmedDraft,
            // Always send force when the session already has a workspace
            // and the path is changing — otherwise the gateway returns
            // 409. The checkbox below is a UX speed bump for the user
            // to acknowledge it; we don't auto-fall-through to force
            // without that explicit click.
            ...(requiresForce && force ? { force: true } : {}),
          });
        }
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
      aria-label="切换会话工作区"
      tabIndex={-1}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div style={PANEL_STYLE}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>切换会话工作区</h3>
          <p style={{ margin: 0, color: 'var(--fg-default)', fontSize: 12, lineHeight: 1.6 }}>
            {mode === 'worktree'
              ? '把已建好的 git worktree 绑定到本会话。后续工具调用、终端、文件索引与审阅都落在该 worktree 中，不会改主工作区。'
              : mode === 'create'
                ? '由网关在后台自动执行 git worktree add、创建分支并应用 .worktreeinclude，完成后绑定到本会话；支持进度与取消，失败会自动回滚目录与分支。'
                : '将本会话绑定到新的绝对路径。后续工具调用、文件审阅、新消息都会以新路径为根。'}
            {currentWorkingDirectory && '历史消息保留不变。'}
          </p>
        </div>

        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            onClick={() => setMode('directory')}
            disabled={submitting}
            style={{
              ...SECONDARY_BUTTON,
              ...(mode === 'directory'
                ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                : {}),
            }}
          >
            普通目录
          </button>
          <button
            type="button"
            onClick={() => setMode('worktree')}
            disabled={submitting}
            style={{
              ...SECONDARY_BUTTON,
              ...(mode === 'worktree'
                ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                : {}),
            }}
          >
            导入 Worktree
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('create');
              setDraft((previous) => previous || currentWorkingDirectory || '');
            }}
            disabled={submitting}
            style={{
              ...SECONDARY_BUTTON,
              ...(mode === 'create'
                ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                : {}),
            }}
          >
            自动创建 Worktree
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 600 }}>
            当前路径
            {currentWorkspaceBinding?.kind === 'worktree'
              ? `（Worktree${currentWorkspaceBinding.branch ? ` · ${currentWorkspaceBinding.branch}` : ''}）`
              : ''}
          </span>
          <div
            style={{
              padding: '6px 8px',
              border: '1px dashed var(--border-subtle)',
              borderRadius: 6,
              background: 'var(--bg-surface)',
              fontFamily: 'var(--mono)',
              fontSize: 12,
              color: 'var(--fg-default)',
              wordBreak: 'break-all',
            }}
          >
            {currentWorkingDirectory ?? '（未绑定）'}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label
            htmlFor="workspace-warp-input"
            style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 600 }}
          >
            {mode === 'worktree'
              ? 'Worktree 路径'
              : mode === 'create'
                ? '源仓库路径（repoRoot）'
                : '目标路径'}
          </label>
          <input
            id="workspace-warp-input"
            type="text"
            placeholder={
              mode === 'worktree'
                ? '/absolute/path/to/existing-worktree（需先用 git worktree add / oaw worktree create 建好）'
                : mode === 'create'
                  ? '/absolute/path/to/git-repo（默认在仓库旁 .openawork-worktrees 下创建）'
                  : '/absolute/path/to/workspace（留空则解除绑定）'
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            style={INPUT_STYLE}
            spellCheck={false}
            autoFocus
            disabled={submitting}
          />
          {mode === 'worktree' && (
            <span style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
              导入只校验并绑定已有 worktree，不会创建目录；必须是 linked worktree 根目录，且 SSH
              会话不支持。清理 worktree 时未合并分支会被保留。
            </span>
          )}
          {mode === 'create' && (
            <>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  placeholder="基础 ref（可选，默认 HEAD）"
                  value={createBaseRef}
                  onChange={(e) => setCreateBaseRef(e.target.value)}
                  style={INPUT_STYLE}
                  spellCheck={false}
                  disabled={submitting}
                />
                <input
                  type="text"
                  placeholder="分支名（可选，自动生成 openawork/worktree-*）"
                  value={createBranchName}
                  onChange={(e) => setCreateBranchName(e.target.value)}
                  style={INPUT_STYLE}
                  spellCheck={false}
                  disabled={submitting}
                />
              </div>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 11,
                  color: 'var(--fg-default)',
                }}
              >
                <input
                  type="checkbox"
                  checked={createCopyUncommitted}
                  onChange={(e) => setCreateCopyUncommitted(e.target.checked)}
                  disabled={submitting || createBaseRef.trim().length > 0}
                />
                复制源工作树未提交改动（不填 baseRef 时对齐 oaw worktree create；填写 baseRef
                时干净检出）
              </label>
              <span style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
                自动创建会在后台执行并返回进度；失败或取消时回滚本次创建的目录与分支。SSH
                会话不支持；目标路径需位于网关允许的工作区范围内。
              </span>
            </>
          )}
          {!willClear && !isAbsolute && draft.length > 0 && (
            <span style={{ fontSize: 11, color: 'var(--danger)' }}>
              路径必须是绝对路径（以 / 或盘符开头）
            </span>
          )}
        </div>

        {quickPicks.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 600 }}>
              最近使用的工作区
            </span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {quickPicks.slice(0, 6).map((path) => (
                <button
                  key={path}
                  type="button"
                  onClick={() => setDraft(path)}
                  style={PILL_STYLE}
                  title={path}
                  disabled={submitting}
                >
                  {path.length > 40 ? `…${path.slice(-38)}` : path}
                </button>
              ))}
            </div>
          </div>
        )}

        {requiresForce && (
          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              padding: '8px 10px',
              border: '1px solid var(--warning)',
              borderRadius: 6,
              background: 'color-mix(in srgb, var(--warning) 8%, transparent)',
              fontSize: 12,
              lineHeight: 1.6,
              color: 'var(--fg-strong)',
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={force}
              onChange={(e) => setForce(e.target.checked)}
              disabled={submitting}
              style={{ marginTop: 3, flexShrink: 0 }}
            />
            <span>
              <strong>强制切换</strong>。 历史消息中的工具调用是基于{' '}
              <code>{currentWorkingDirectory}</code>{' '}
              写入的；切换后再请求执行旧路径下的文件，可能会失败或读取到错误位置。 切换记录会写入{' '}
              <code>workspaceWarpHistory</code>。
            </span>
          </label>
        )}

        {mode === 'create' && createJob && (
          <div
            aria-live="polite"
            style={{
              padding: '10px 12px',
              border: '1px solid var(--border-default)',
              borderRadius: 6,
              background: 'var(--bg-surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                fontSize: 12,
              }}
            >
              <strong>创建进度 {createJob.progress}%</strong>
              <span style={{ color: 'var(--fg-muted)' }}>
                {cancelRequested ? '正在取消…' : createJob.status}
              </span>
            </div>
            <div
              style={{
                height: 6,
                borderRadius: 999,
                background: 'var(--bg-overlay)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${Math.max(0, Math.min(100, createJob.progress))}%`,
                  height: '100%',
                  background: 'var(--accent)',
                  transition: 'width 200ms ease',
                }}
              />
            </div>
            <span style={{ fontSize: 11, color: 'var(--fg-default)' }}>
              {createJob.message}
              {createJob.path ? ` · ${createJob.path}` : ''}
            </span>
            {createJob.status !== 'completed' &&
              createJob.status !== 'failed' &&
              createJob.status !== 'cancelled' && (
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    style={SECONDARY_BUTTON}
                    disabled={cancelRequested}
                    onClick={() => {
                      if (!token) return;
                      setCancelRequested(true);
                      void sessionsClient
                        .cancelWorktreeCreateJob(token, sessionId, createJob.id)
                        .then((outcome) => setCreateJob(outcome.job))
                        .catch((cause: unknown) => {
                          setCancelRequested(false);
                          setError(cause instanceof Error ? cause.message : '取消创建失败。');
                        });
                    }}
                  >
                    取消创建
                  </button>
                </div>
              )}
          </div>
        )}

        {error && (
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
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" onClick={onClose} style={SECONDARY_BUTTON} disabled={submitting}>
            取消
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            style={{
              ...PRIMARY_BUTTON,
              opacity: submitting || unchanged || createDisabled ? 0.6 : 1,
              cursor: submitting || unchanged || createDisabled ? 'not-allowed' : 'pointer',
            }}
            disabled={submitting || unchanged || createDisabled}
          >
            {submitting
              ? mode === 'worktree'
                ? '导入中…'
                : mode === 'create'
                  ? '创建中…'
                  : '切换中…'
              : mode === 'worktree'
                ? '导入并绑定'
                : mode === 'create'
                  ? '自动创建并绑定'
                  : willClear
                    ? '解除绑定'
                    : '应用切换'}
          </button>
        </div>
      </div>
    </div>
  );
}
