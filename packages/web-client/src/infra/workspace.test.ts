import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWorkspaceClient } from './workspace.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('createWorkspaceClient recoverable readers', () => {
  it('listRootsResult 成功时返回 roots 列表', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ roots: ['/workspace/demo'] }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.listRootsResult('token-1');

    expect(result).toMatchObject({
      ok: true,
      retryable: false,
      roots: ['/workspace/demo'],
    });
  });

  it('fetchTreeResult 失败时返回结构化错误', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: 'tree unavailable' }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.fetchTreeResult('token-1', '/workspace/demo', { depth: 1 });

    expect(result).toMatchObject({
      ok: false,
      retryable: true,
      errorMessage: 'tree unavailable',
      status: 503,
      nodes: [],
    });
  });

  it('fetchTreeResult 会读取 ApiErrorResponse.data.message', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 400,
        json: async () => ({
          name: 'BadRequest',
          data: { message: '查询参数无效。', kind: 'Query' },
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.fetchTreeResult('token-1', '/workspace/demo', { depth: 1 });

    expect(result).toMatchObject({
      ok: false,
      retryable: false,
      errorMessage: '查询参数无效。',
      status: 400,
      nodes: [],
    });
  });

  it('searchFileIndexResult 返回命中的文件与目录并附带 q/limit', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({
          files: ['apps/web/src/pages/chat-page/ChatPage.tsx'],
          directories: ['apps/web/src/pages/chat-page'],
          truncated: false,
        }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.searchFileIndexResult('token-1', '/workspace/demo', {
      query: 'ChatPage',
      limit: 10,
    });

    expect(result).toMatchObject({
      ok: true,
      retryable: false,
      files: ['apps/web/src/pages/chat-page/ChatPage.tsx'],
      directories: ['apps/web/src/pages/chat-page'],
      truncated: false,
    });
    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const requestUrl = String(firstCall[0]);
    expect(requestUrl).toContain('/workspace/files/search?');
    expect(requestUrl).toContain('q=ChatPage');
    expect(requestUrl).toContain('limit=10');
    expect(requestUrl).not.toContain('refresh=');
  });

  it('searchFileIndexResult 仅在 refresh 为 true 时附带 refresh=1', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ files: ['a.ts'], directories: [], truncated: false }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    await client.searchFileIndexResult('token-1', '/workspace/demo', {
      query: 'a',
      refresh: true,
    });

    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    expect(String(firstCall[0])).toContain('refresh=1');
  });

  it('searchFileIndexResult 会过滤非字符串条目', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ files: ['a.ts', '', 7], directories: [null, 'src'], truncated: true }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.searchFileIndexResult('token-1', '/workspace/demo', { query: '' });

    expect(result.files).toEqual(['a.ts']);
    expect(result.directories).toEqual(['src']);
    expect(result.truncated).toBe(true);
  });

  it('searchFileIndexResult 在 q 超出上限被网关以 400 拒绝时返回结构化错误', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 400,
        json: async () => ({
          name: 'BadRequest',
          data: { message: '查询参数无效。', kind: 'Query' },
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.searchFileIndexResult('token-1', '/workspace/demo', {
      query: 'x'.repeat(5000),
    });

    expect(result).toMatchObject({
      ok: false,
      retryable: false,
      errorMessage: '查询参数无效。',
      status: 400,
      files: [],
      directories: [],
      truncated: false,
    });
  });

  it('reviewStatusResult 失败时返回结构化错误', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: 'review status unavailable' }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.reviewStatusResult('token-1', '/workspace/demo');

    expect(result).toMatchObject({
      ok: false,
      retryable: true,
      errorMessage: 'review status unavailable',
      status: 503,
      changes: [],
    });
  });
});

describe('createWorkspaceClient mutation error handling', () => {
  it('writeFile 会保留后端 error 文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 409,
        json: async () => ({ error: 'file is locked' }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');

    await expect(client.writeFile('token-1', '/workspace/demo/file.ts', 'next')).rejects.toThrow(
      'file is locked',
    );
  });

  it('deleteEntry 网络异常时会转换成中文网络错误', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Failed to fetch');
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');

    await expect(client.deleteEntry('token-1', '/workspace/demo/file.ts')).rejects.toThrow(
      '网络异常，删除工作区条目失败。',
    );
  });

  it('deleteEntry 会附带 sessionId 与 workspaceRoot 查询参数，并把相对路径绝对化', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        status: 204,
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    await client.deleteEntry('token-1', 'src/index.ts', {
      sessionId: 'session-1',
      workspaceRoot: '/workspace/demo',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const [url] = firstCall;
    expect(String(url)).toContain('/workspace/entry?');
    // 网关的路径校验只接受绝对路径，客户端在 `buildPathParams` 统一兜底归一。
    expect(String(url)).toContain('path=%2Fworkspace%2Fdemo%2Fsrc%2Findex.ts');
    expect(String(url)).toContain('sessionId=session-1');
    expect(String(url)).toContain('workspaceRoot=%2Fworkspace%2Fdemo');
  });

  it('deleteEntries 会 POST 路径数组与身份参数，并原样返回逐条结果', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: false,
          deleted: 1,
          failed: 1,
          results: [
            { path: '/workspace/demo/a.ts', ok: true },
            { path: '/workspace/demo/b.ts', ok: false, error: '目标路径不存在。' },
          ],
        }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.deleteEntries(
      'token-1',
      ['/workspace/demo/a.ts', '/workspace/demo/b.ts'],
      { sessionId: 'session-1', workspaceRoot: '/workspace/demo' },
    );

    // 部分失败必须原样透出：调用方要靠 `results` 说清「哪几个没删掉」，
    // 在这里把 failed 归零或抛错都会让 UI 只剩一句笼统提示。
    expect(result.ok).toBe(false);
    expect(result.deleted).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.results[1]?.error).toBe('目标路径不存在。');

    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const [url, init] = firstCall;
    expect(String(url)).toContain('/workspace/entries/delete');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body)) as {
      paths?: string[];
      sessionId?: string;
      workspaceRoot?: string;
    };
    expect(body.paths).toEqual(['/workspace/demo/a.ts', '/workspace/demo/b.ts']);
    expect(body.sessionId).toBe('session-1');
    expect(body.workspaceRoot).toBe('/workspace/demo');
  });

  it('deleteEntries 在网关拒绝 SSH 批量删除时抛出网关文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 400,
        json: async () => ({
          error: 'SSH 远程工作区暂不支持批量删除，请逐条删除。',
          code: 'batch_not_supported_for_ssh',
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');

    // 文案必须来自网关：调用方据此判断「该回退逐条 deleteEntry」，
    // 换成客户端自造的「批量删除失败」就丢掉了这个唯一线索。
    await expect(
      client.deleteEntries('token-1', ['/remote/a.ts'], { sshConnectionId: 'conn-1' }),
    ).rejects.toThrow('SSH 远程工作区暂不支持批量删除，请逐条删除。');
  });

  it('renameEntry 会附带 sessionId 与 workspaceRoot 请求体', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    await client.renameEntry('token-1', 'src/index.ts', 'src/main.ts', {
      sessionId: 'session-1',
      workspaceRoot: '/workspace/demo',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const [, init] = firstCall;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    expect(body).toMatchObject({
      oldPath: 'src/index.ts',
      newPath: 'src/main.ts',
      sessionId: 'session-1',
      workspaceRoot: '/workspace/demo',
    });
  });

  it('listImage-like search 操作 403 时会给出权限文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 403,
        json: async () => ({}),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');

    await expect(client.search('token-1', 'needle', '/workspace/demo')).rejects.toThrow(
      '认证失效或当前账号无权搜索工作区内容。',
    );
  });

  it('validatePath 失败时返回 valid=false 和中文错误', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: 'workspace path not allowed' }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.validatePath('token-1', '/workspace/demo/outside');

    expect(result).toMatchObject({
      valid: false,
      error: 'workspace path not allowed',
    });
  });
});

describe('createWorkspaceClient readFile SSH 身份', () => {
  it('readFileResult 未传身份时请求与本地读取完全一致（不追加身份参数）', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ content: 'demo', truncated: false }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.readFileResult('token-1', '/workspace/demo/a.ts', {
      workspaceRoot: '/workspace/demo',
      sessionId: undefined,
      sshConnectionId: undefined,
    });

    expect(result).toMatchObject({
      ok: true,
      retryable: false,
      file: { content: 'demo', truncated: false },
    });
    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const requestUrl = String(firstCall[0]);
    expect(requestUrl).toContain('/workspace/file?');
    expect(requestUrl).toContain('path=%2Fworkspace%2Fdemo%2Fa.ts');
    expect(requestUrl).toContain('workspaceRoot=%2Fworkspace%2Fdemo');
    expect(requestUrl).not.toContain('sessionId=');
    expect(requestUrl).not.toContain('sshConnectionId=');
  });

  it('readFileResult 会附带 sessionId 与 sshConnectionId 查询参数', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ content: 'remote' }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    await client.readFileResult('token-1', '/home/await/projects/demo/a.ts', {
      workspaceRoot: '/home/await/projects/demo',
      sessionId: 'session-1',
      sshConnectionId: 'conn-1',
    });

    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const requestUrl = String(firstCall[0]);
    expect(requestUrl).toContain('sessionId=session-1');
    expect(requestUrl).toContain('sshConnectionId=conn-1');
  });

  it('readFileBinary 会转发身份查询参数', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(4),
        headers: new Headers({ 'content-type': 'application/pdf' }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.readFileBinary('token-1', '/home/await/projects/demo/a.pdf', {
      sessionId: 'session-1',
    });

    expect(result.contentType).toBe('application/pdf');
    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const requestUrl = String(firstCall[0]);
    expect(requestUrl).toContain('/workspace/file/binary?');
    expect(requestUrl).toContain('sessionId=session-1');
    expect(requestUrl).not.toContain('sshConnectionId=');
  });
});

describe('createWorkspaceClient getFileIndexVersion', () => {
  it('携带 path 查询参数与 Authorization 头，并返回 root/version', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ root: '/workspace/demo', version: 7 }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.getFileIndexVersion('token-1', '/workspace/demo');

    expect(result).toEqual({ root: '/workspace/demo', version: 7 });
    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const [url, init] = firstCall;
    expect(String(url)).toContain('/workspace/files/index-version?');
    expect(String(url)).toContain('path=%2Fworkspace%2Fdemo');
    const headers = init?.headers as Record<string, string> | undefined;
    expect(headers?.Authorization).toBe('Bearer token-1');
  });

  it('响应缺少字段时回退为入参 path 与 version 0', async () => {
    globalThis.fetch = vi.fn(async () => {
      return { ok: true, json: async () => ({}) } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.getFileIndexVersion('token-1', '/workspace/demo');

    expect(result).toEqual({ root: '/workspace/demo', version: 0 });
  });

  it('省略 path 时不带 path 查询参数（网关回退默认工作区）', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ root: '/default-ws', version: 3 }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.getFileIndexVersion('token-1', '');

    expect(result).toEqual({ root: '/default-ws', version: 3 });
    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const [url] = firstCall;
    expect(String(url)).toBe('http://localhost:3000/workspace/files/index-version');
  });

  it('失败时抛带状态码的 HttpError 并映射权限文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 401,
        json: async () => ({}),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');

    await expect(client.getFileIndexVersion('token-1', '/workspace/demo')).rejects.toThrow(
      '认证失效或当前账号无权读取工作区文件索引。',
    );
  });

  it('readFile 把工作区相对路径归一到 workspaceRoot 之下再发出', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ content: 'ok' }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    await client.readFile('token-1', 'packages/web-client/src/infra/plugins.ts', {
      workspaceRoot: '/home/await/project/OpenAWork',
    });

    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const [url] = firstCall;
    const requestUrl = new URL(String(url));
    expect(requestUrl.pathname).toBe('/workspace/file');
    expect(requestUrl.searchParams.get('path')).toBe(
      '/home/await/project/OpenAWork/packages/web-client/src/infra/plugins.ts',
    );
  });

  it('readFileBinary 对越界相对路径原样透传，由网关拒绝', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({}),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = createWorkspaceClient('http://localhost:3000');
    await client
      .readFileBinary('token-1', '../secret.txt', { workspaceRoot: '/home/await/repo' })
      .catch(() => undefined);

    const firstCall = fetchMock.mock.calls[0] as [unknown, RequestInit?] | undefined;
    if (!firstCall) {
      throw new Error('expected fetch to be called');
    }
    const requestUrl = new URL(String(firstCall[0]));
    expect(requestUrl.searchParams.get('path')).toBe('../secret.txt');
  });
});

describe('createWorkspaceClient worktree GC', () => {
  it('POST /workspace/worktrees/gc 发送参数并返回回收报告', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), ...(init ? { init } : {}) });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          repoRoot: '/ws/repo',
          maxAgeMs: 604800000,
          dryRun: true,
          scanned: 2,
          autoCreated: 1,
          removed: 0,
          kept: 1,
          entries: [],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = createWorkspaceClient('http://localhost:3000');
    const result = await client.gcWorktrees('token-1', {
      repoRoot: '/ws/repo',
      dryRun: true,
      maxAgeMs: 604800000,
    });
    expect(result.dryRun).toBe(true);
    expect(result.scanned).toBe(2);
    expect(requests[0]?.url).toBe('http://localhost:3000/workspace/worktrees/gc');
    expect(requests[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      repoRoot: '/ws/repo',
      dryRun: true,
      maxAgeMs: 604800000,
    });
  });
});
