import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionsClient } from './sessions.js';

const originalFetch = globalThis.fetch;
const BASE_URL = 'http://localhost:3000';

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const JOB = {
  id: 'job-1',
  sessionId: 'session-1',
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

function makeResponse(payload: unknown): Response {
  return {
    ok: true,
    status: 202,
    json: async () => payload,
  } as unknown as Response;
}

describe('createSessionsClient worktree 自动创建', () => {
  it('创建 / 列表 / 查询 / 取消走对应端点并解析 job', async () => {
    const requests: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      requests.push({ url, method: init?.method ?? 'GET' });
      if (url.endsWith('/create')) {
        return makeResponse({ ok: true, job: JOB });
      }
      if (url.includes('/create-jobs/job-1/cancel')) {
        return makeResponse({
          ok: true,
          cancelled: true,
          job: { ...JOB, cancelRequested: true },
        });
      }
      if (url.includes('/create-jobs/job-1')) {
        return makeResponse({ ok: true, job: { ...JOB, status: 'creating', progress: 20 } });
      }
      return makeResponse({ ok: true, jobs: [JOB] });
    }) as typeof fetch;

    const client = createSessionsClient(BASE_URL);
    const created = await client.createWorktreeJob('token-1', 'session-1', {
      repoRoot: '/ws/repo',
      branchName: 'feat',
    });
    expect(created.id).toBe('job-1');
    const jobs = await client.listWorktreeCreateJobs('token-1', 'session-1', 5);
    expect(jobs).toHaveLength(1);
    const current = await client.getWorktreeCreateJob('token-1', 'session-1', 'job-1');
    expect(current.status).toBe('creating');
    const cancelled = await client.cancelWorktreeCreateJob('token-1', 'session-1', 'job-1');
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.job.cancelRequested).toBe(true);
    expect(requests.map((item) => `${item.method} ${item.url}`)).toEqual([
      `POST ${BASE_URL}/sessions/session-1/workspace/worktree/create`,
      `GET ${BASE_URL}/sessions/session-1/workspace/worktree/create-jobs?limit=5`,
      `GET ${BASE_URL}/sessions/session-1/workspace/worktree/create-jobs/job-1`,
      `POST ${BASE_URL}/sessions/session-1/workspace/worktree/create-jobs/job-1/cancel`,
    ]);
  });
});
