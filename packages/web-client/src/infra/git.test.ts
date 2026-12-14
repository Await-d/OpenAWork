import { afterEach, describe, expect, it, vi } from 'vitest';

import { HttpError } from '../gateway/http.js';
import { createGitClient, DEFAULT_GIT_DIFF_SCOPE } from './git.js';

const BASE_URL = 'http://localhost:3000';
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function makeResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

/**
 * 装一个记录型 fetch 桩。
 *
 * 记录而不是只看返回值，是为了能对「URL + 方法 + 请求体 + 鉴权头」做逐字节断言——这几
 * 项错一个，网关就会静默走到另一个分支（或 403），只看返回值的测试抓不到。
 */
function stubFetch(responder: (url: string) => Response): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    return Promise.resolve(responder(url));
  }) as typeof fetch;
  return requests;
}

/** 取第一个请求；缺失时立刻失败，避免后面静默通过。 */
function firstRequest(requests: readonly RecordedRequest[]): RecordedRequest {
  const request = requests[0];
  if (!request) {
    throw new Error('预期 fetch 至少被调用一次。');
  }
  return request;
}

/** 请求体必须是 JSON 字符串，解析后交给断言。 */
function readJsonBody(init: RequestInit | undefined): unknown {
  const body = init?.body;
  if (typeof body !== 'string') {
    throw new Error('预期 JSON 字符串请求体。');
  }
  return JSON.parse(body) as unknown;
}

/** 一份「一切正常」的状态负载，供多个用例复用。 */
const STATUS_PAYLOAD = {
  available: true,
  repo: { workTree: '/repo', gitDir: '/repo/.git', prefix: 'apps/web' },
  branch: { head: 'main', oid: 'abc1234', upstream: 'origin/main', ahead: 1, behind: 0 },
  entries: [
    { path: 'src/a.ts', index: 'modified', worktree: null, additions: 4, deletions: 1 },
    { path: 'src/b.ts', index: null, worktree: 'untracked' },
  ],
  etag: 'W/"git-1"',
} as const;

describe('createGitClient.status', () => {
  it('成功时返回带类型的视图，entries 保持数组且 etag 保留', async () => {
    const requests = stubFetch(() => makeResponse(STATUS_PAYLOAD));
    const client = createGitClient(BASE_URL);

    const result = await client.status('token-1', '/workspace/demo');

    if (!result.available) {
      throw new Error('预期 available: true');
    }
    expect(result.repo).toEqual({
      workTree: '/repo',
      gitDir: '/repo/.git',
      prefix: 'apps/web',
    });
    expect(result.branch.head).toBe('main');
    expect(result.branch.ahead).toBe(1);
    expect(result.etag).toBe('W/"git-1"');
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]?.path).toBe('src/a.ts');
    expect(result.entries[0]?.index).toBe('modified');
    expect(result.entries[0]?.worktree).toBeNull();

    expect(firstRequest(requests).url).toBe(
      'http://localhost:3000/workspace/git/status?path=%2Fworkspace%2Fdemo',
    );
  });

  it('available:false 是产品状态，原样返回且不抛错', async () => {
    stubFetch(() =>
      makeResponse({ available: false, reason: 'not_a_repo', message: '这里不是 Git 仓库。' }),
    );
    const client = createGitClient(BASE_URL);

    const result = await client.status('token-1', '/workspace/demo');

    expect(result).toEqual({
      available: false,
      reason: 'not_a_repo',
      message: '这里不是 Git 仓库。',
    });
  });

  it('available:true 但缺 entries 时抛中文格式错误，而不是把坏数据传下去', async () => {
    stubFetch(() => makeResponse({ available: true }));
    const client = createGitClient(BASE_URL);

    try {
      await client.status('token-1', '/workspace/demo');
      throw new Error('预期 status 抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      const message = (error as Error).message;
      expect(message).toContain('格式异常');
      expect(message).toContain('entries');
      expect(message).toContain('预期');
    }
  });

  it('entries 里的坏条目同样抛格式错误', async () => {
    stubFetch(() =>
      makeResponse({
        ...STATUS_PAYLOAD,
        entries: [{ index: 'modified' }],
      }),
    );
    const client = createGitClient(BASE_URL);

    await expect(client.status('token-1', '/workspace/demo')).rejects.toThrow('entries');
  });

  it('etag 为空串时仍视为可用状态（空串是合法版本号）', async () => {
    stubFetch(() => makeResponse({ ...STATUS_PAYLOAD, etag: '' }));
    const client = createGitClient(BASE_URL);

    const result = await client.status('token-1', '/workspace/demo');

    if (!result.available) {
      throw new Error('预期 available: true');
    }
    expect(result.etag).toBe('');
  });
});

describe('createGitClient.diff', () => {
  it('拼出精确的查询串（含 scope 与 fromRef/toRef）', async () => {
    const requests = stubFetch(() =>
      makeResponse({ path: 'src/a.ts', scope: 'ref-vs-ref', patch: '@@ -1 +1 @@' }),
    );
    const client = createGitClient(BASE_URL);

    const result = await client.diff('token-1', '/workspace/demo', 'src/a.ts', 'ref-vs-ref', {
      fromRef: 'main',
      toRef: 'dev',
    });

    expect(firstRequest(requests).url).toBe(
      'http://localhost:3000/workspace/git/diff?path=%2Fworkspace%2Fdemo&filePath=src%2Fa.ts&scope=ref-vs-ref&fromRef=main&toRef=dev',
    );
    expect(result.patch).toBe('@@ -1 +1 @@');
    expect(result.scope).toBe('ref-vs-ref');
  });

  it('省略 scope 时下发默认口径，且不带 fromRef/toRef', async () => {
    const requests = stubFetch(() => makeResponse({ path: 'src/a.ts', patch: '' }));
    const client = createGitClient(BASE_URL);

    const result = await client.diff('token-1', '/workspace/demo', 'src/a.ts');

    const url = firstRequest(requests).url;
    expect(url).toBe(
      `http://localhost:3000/workspace/git/diff?path=%2Fworkspace%2Fdemo&filePath=src%2Fa.ts&scope=${DEFAULT_GIT_DIFF_SCOPE}`,
    );
    expect(url).not.toContain('fromRef');
    expect(url).not.toContain('toRef');
    expect(result.scope).toBe(DEFAULT_GIT_DIFF_SCOPE);
  });
});

describe('createGitClient 写操作', () => {
  it('stage 以 JSON body 提交 { path, filePaths } 并返回新的状态', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, status: STATUS_PAYLOAD }));
    const client = createGitClient(BASE_URL);

    const result = await client.stage('token-1', '/workspace/demo', ['src/a.ts', 'src/b.ts']);

    const request = firstRequest(requests);
    expect(request.url).toBe('http://localhost:3000/workspace/git/stage');
    expect(request.init?.method).toBe('POST');
    expect(request.init?.headers).toMatchObject({
      Authorization: 'Bearer token-1',
      'Content-Type': 'application/json',
    });
    expect(readJsonBody(request.init)).toEqual({
      path: '/workspace/demo',
      filePaths: ['src/a.ts', 'src/b.ts'],
    });
    if (!result.available) {
      throw new Error('预期 available: true');
    }
    expect(result.entries).toHaveLength(2);
  });

  it('unstage / discard 各自命中自己的端点', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, status: STATUS_PAYLOAD }));
    const client = createGitClient(BASE_URL);

    await client.unstage('token-1', '/workspace/demo', ['src/a.ts']);
    await client.discard('token-1', '/workspace/demo', ['src/b.ts']);

    expect(requests.map((request) => request.url)).toEqual([
      'http://localhost:3000/workspace/git/unstage',
      'http://localhost:3000/workspace/git/discard',
    ]);
  });

  it('commit 返回 commitHash / summary，并只在需要时下发开关', async () => {
    const requests = stubFetch(() =>
      makeResponse({
        ok: true,
        commitHash: 'deadbeefcafe',
        branch: 'main',
        summary: 'feat: 落地 Git 面板',
        status: STATUS_PAYLOAD,
      }),
    );
    const client = createGitClient(BASE_URL);

    const result = await client.commit('token-1', '/workspace/demo', {
      message: 'feat: 落地 Git 面板',
    });

    expect(result.commitHash).toBe('deadbeefcafe');
    expect(result.summary).toBe('feat: 落地 Git 面板');
    expect(result.branch).toBe('main');
    expect(result.ok).toBe(true);
    expect(firstRequest(requests).url).toBe('http://localhost:3000/workspace/git/commit');
    // 未显式开启的开关不出现在 body 里：网关据此使用自己的默认值。
    expect(readJsonBody(firstRequest(requests).init)).toEqual({
      path: '/workspace/demo',
      message: 'feat: 落地 Git 面板',
    });
  });

  it('commit 允许显式下发 amend / allowEmpty', async () => {
    const requests = stubFetch(() =>
      makeResponse({
        ok: true,
        commitHash: 'deadbeefcafe',
        branch: null,
        summary: 'chore: 补提交',
        status: STATUS_PAYLOAD,
      }),
    );
    const client = createGitClient(BASE_URL);

    await client.commit('token-1', '/workspace/demo', {
      message: 'chore: 补提交',
      amend: true,
      allowEmpty: true,
    });

    expect(readJsonBody(firstRequest(requests).init)).toEqual({
      path: '/workspace/demo',
      message: 'chore: 补提交',
      amend: true,
      allowEmpty: true,
    });
  });

  it('commit 响应缺 commitHash 时抛格式错误', async () => {
    stubFetch(() =>
      makeResponse({ ok: true, branch: 'main', summary: 'x', status: STATUS_PAYLOAD }),
    );
    const client = createGitClient(BASE_URL);

    await expect(client.commit('token-1', '/workspace/demo', { message: 'x' })).rejects.toThrow(
      'commitHash',
    );
  });
});

describe('createGitClient hunk 接口', () => {
  it('hunks 归一字段并下发默认 scope', async () => {
    const requests = stubFetch(() =>
      makeResponse({
        hunks: [
          {
            index: 0,
            header: '@@ -1,2 +1,3 @@',
            addedLines: 1,
            removedLines: 0,
            newStart: 1,
            newLines: 3,
          },
        ],
        patch: 'diff --git a/src/a.ts b/src/a.ts',
      }),
    );
    const client = createGitClient(BASE_URL);

    const result = await client.hunks('token-1', '/workspace/demo', 'src/a.ts');

    expect(result.hunks).toEqual([
      {
        index: 0,
        header: '@@ -1,2 +1,3 @@',
        addedLines: 1,
        removedLines: 0,
        newStart: 1,
        newLines: 3,
      },
    ]);
    expect(result.patch).toContain('diff --git');

    const request = firstRequest(requests);
    expect(request.url).toBe('http://localhost:3000/workspace/git/hunks');
    expect(readJsonBody(request.init)).toEqual({
      path: '/workspace/demo',
      filePath: 'src/a.ts',
      scope: DEFAULT_GIT_DIFF_SCOPE,
    });
  });

  it('stageHunks 按 hunk 下标下发并返回新状态', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, status: STATUS_PAYLOAD }));
    const client = createGitClient(BASE_URL);

    const result = await client.stageHunks('token-1', '/workspace/demo', 'src/a.ts', [0, 2]);

    const request = firstRequest(requests);
    expect(request.url).toBe('http://localhost:3000/workspace/git/hunks/stage');
    expect(readJsonBody(request.init)).toEqual({
      path: '/workspace/demo',
      filePath: 'src/a.ts',
      hunkIndexes: [0, 2],
    });
    if (!result.available) {
      throw new Error('预期 available: true');
    }
    expect(result.etag).toBe('W/"git-1"');
  });

  it('unstageHunks 命中 unstage 端点', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, status: STATUS_PAYLOAD }));
    const client = createGitClient(BASE_URL);

    await client.unstageHunks('token-1', '/workspace/demo', 'src/a.ts', [1]);

    expect(firstRequest(requests).url).toBe('http://localhost:3000/workspace/git/hunks/unstage');
  });
});

describe('createGitClient.preflight', () => {
  it('gitVersion 为 null 时归一为 null 而不是抛错', async () => {
    const requests = stubFetch(() =>
      makeResponse({
        hasUserName: true,
        hasUserEmail: false,
        gpgSignEnabled: false,
        headExists: true,
        gitVersion: null,
      }),
    );
    const client = createGitClient(BASE_URL);

    const result = await client.preflight('token-1', '/workspace/demo');

    expect(result).toEqual({
      hasUserName: true,
      hasUserEmail: false,
      gpgSignEnabled: false,
      headExists: true,
      gitVersion: null,
    });
    expect(firstRequest(requests).url).toBe(
      'http://localhost:3000/workspace/git/preflight?path=%2Fworkspace%2Fdemo',
    );
  });

  it('版本号三元组会被归一为对象', async () => {
    stubFetch(() =>
      makeResponse({
        hasUserName: true,
        hasUserEmail: true,
        gpgSignEnabled: true,
        headExists: true,
        gitVersion: { major: 2, minor: 43, patch: 0 },
      }),
    );
    const client = createGitClient(BASE_URL);

    const result = await client.preflight('token-1', '/workspace/demo');

    expect(result.gitVersion).toEqual({ major: 2, minor: 43, patch: 0 });
  });
});

describe('createGitClient 错误与鉴权', () => {
  it('HTTP 409 带 { error } 时抛携带该文案的 HttpError', async () => {
    stubFetch(() => makeResponse({ error: 'index.lock 已存在，请先结束其它 Git 进程。' }, 409));
    const client = createGitClient(BASE_URL);

    try {
      await client.stage('token-1', '/workspace/demo', ['src/a.ts']);
      throw new Error('预期 stage 抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).status).toBe(409);
      expect((error as Error).message).toBe('index.lock 已存在，请先结束其它 Git 进程。');
    }
  });

  it('网络异常收敛为中文提示', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Failed to fetch');
    }) as unknown as typeof fetch;
    const client = createGitClient(BASE_URL);

    await expect(client.status('token-1', '/workspace/demo')).rejects.toThrow(
      '网络异常，读取 Git 状态失败。',
    );
  });

  it('每个请求都带 Bearer token', async () => {
    const requests = stubFetch((url) => {
      if (url.includes('/workspace/git/commit')) {
        return makeResponse({
          ok: true,
          commitHash: 'c0ffee1',
          branch: 'main',
          summary: 'chore: 提交',
          status: STATUS_PAYLOAD,
        });
      }
      if (url.includes('/workspace/git/preflight')) {
        return makeResponse({
          hasUserName: true,
          hasUserEmail: true,
          gpgSignEnabled: false,
          headExists: true,
          gitVersion: { major: 2, minor: 43, patch: 0 },
        });
      }
      if (url.includes('/workspace/git/diff')) {
        return makeResponse({ path: 'src/a.ts', scope: DEFAULT_GIT_DIFF_SCOPE, patch: '' });
      }
      if (url.includes('/workspace/git/hunks')) {
        return makeResponse({ hunks: [], patch: '' });
      }
      return makeResponse(
        url.includes('/workspace/git/status')
          ? STATUS_PAYLOAD
          : { ok: true, status: STATUS_PAYLOAD },
      );
    });
    const client = createGitClient(BASE_URL);

    await client.status('token-1', '/workspace/demo');
    await client.diff('token-1', '/workspace/demo', 'src/a.ts');
    await client.preflight('token-1', '/workspace/demo');
    await client.hunks('token-1', '/workspace/demo', 'src/a.ts');
    await client.stage('token-1', '/workspace/demo', ['src/a.ts']);
    await client.commit('token-1', '/workspace/demo', { message: 'chore: 提交' });

    expect(requests).toHaveLength(6);
    for (const request of requests) {
      expect(request.init?.headers).toMatchObject({ Authorization: 'Bearer token-1' });
    }
  });
});
