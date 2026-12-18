// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionsClient } from '@openAwork/web-client';
import { WorkspaceWarpDialog } from './workspace-warp-dialog.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    json: async () => payload,
    ok: status >= 200 && status < 300,
    status,
  } as unknown as Response;
}

const BASE_JOB = {
  id: 'job-1',
  sessionId: 'sess-1',
  userId: 'u-1',
  status: 'queued',
  step: 'queued',
  progress: 0,
  message: '排队',
  repoRoot: '/ws/repo',
  path: null,
  branch: null,
  baseRef: 'HEAD',
  force: false,
  include: null,
  workspace: null,
  error: null,
  errorCode: null,
  rollback: null,
  cancelRequested: false,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z',
  completedAt: null,
  steps: [],
};

describe('WorkspaceWarpDialog 自动创建 Worktree', () => {
  it('提交 repoRoot / baseRef / branchName / force，轮询完成后回调并关闭', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, ...(init ? { init } : {}) });
      if (url.endsWith('/sessions/sess-1/workspace/worktree/create')) {
        return Promise.resolve(jsonResponse({ ok: true, job: BASE_JOB }, 202));
      }
      if (url.endsWith('/workspace/worktree/create-jobs/job-1')) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            job: {
              ...BASE_JOB,
              status: 'completed',
              step: 'completed',
              progress: 100,
              message: 'worktree 已创建并绑定到会话',
              path: '/ws/.openawork-worktrees/repo/feat',
              branch: 'feat-branch',
              completedAt: '2026-12-15T00:00:02.000Z',
            },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: 'not found' }, 404));
    }) as typeof fetch;

    const onComplete = vi.fn();
    const onClose = vi.fn();
    const sessionsClient = createSessionsClient('http://localhost:3000');
    render(
      <WorkspaceWarpDialog
        isOpen
        onClose={onClose}
        sessionId="sess-1"
        currentWorkingDirectory="/ws/repo"
        sessionsClient={sessionsClient}
        token="token-1"
        onComplete={onComplete}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '自动创建 Worktree' }));
    const repoInput = screen.getByLabelText('源仓库路径（repoRoot）') as HTMLInputElement;
    expect(repoInput.value).toBe('/ws/repo');
    fireEvent.change(screen.getByPlaceholderText('基础 ref（可选，默认 HEAD）'), {
      target: { value: 'origin/main' },
    });
    fireEvent.change(screen.getByPlaceholderText(/分支名/), {
      target: { value: 'feat-branch' },
    });
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[checkboxes.length - 1]!);
    fireEvent.click(screen.getByRole('button', { name: '自动创建并绑定' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
    const post = requests.find((item) =>
      item.url.endsWith('/sessions/sess-1/workspace/worktree/create'),
    );
    expect(post?.init?.method).toBe('POST');
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      repoRoot: '/ws/repo',
      baseRef: 'origin/main',
      branchName: 'feat-branch',
      force: true,
    });
  });

  it('不填 baseRef 时默认发送 copyUncommitted=true（对齐 oaw worktree create）', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, ...(init ? { init } : {}) });
      if (url.endsWith('/sessions/sess-1/workspace/worktree/create')) {
        return Promise.resolve(jsonResponse({ ok: true, job: BASE_JOB }, 202));
      }
      if (url.endsWith('/workspace/worktree/create-jobs/job-1')) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            job: { ...BASE_JOB, status: 'completed', progress: 100, step: 'completed' },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: 'not found' }, 404));
    }) as typeof fetch;

    const onComplete = vi.fn();
    const onClose = vi.fn();
    const sessionsClient = createSessionsClient('http://localhost:3000');
    render(
      <WorkspaceWarpDialog
        isOpen
        onClose={onClose}
        sessionId="sess-1"
        currentWorkingDirectory={null}
        sessionsClient={sessionsClient}
        token="token-1"
        onComplete={onComplete}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '自动创建 Worktree' }));
    fireEvent.change(screen.getByLabelText('源仓库路径（repoRoot）'), {
      target: { value: '/ws/repo' },
    });
    fireEvent.click(screen.getByRole('button', { name: '自动创建并绑定' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    const post = requests.find((item) =>
      item.url.endsWith('/sessions/sess-1/workspace/worktree/create'),
    );
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      repoRoot: '/ws/repo',
      copyUncommitted: true,
    });
  });
});
