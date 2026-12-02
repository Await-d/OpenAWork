import { describe, expect, it, vi } from 'vitest';
import { HttpError, type WorkspaceClient } from '@openAwork/web-client';
import {
  FILE_TREE_BATCH_DELETE_CHUNK,
  deleteWorkspacePaths,
  pruneNestedFileTreePaths,
} from './use-file-tree-batch-actions.js';

/**
 * 这些用例锁的都是「会静默造成数据不一致」的分支：
 * - 祖先覆盖去重：漏了就是「1 成功 N 失败」的假故障；
 * - 分批：漏了就是超过 200 项时整批 400，一个都删不掉；
 * - 批次抛错：漏了就是「提示已删除、磁盘还在」；
 * - SSH 回退：漏了就是远端一个都删不掉，还报「不支持批量删除」这种无解文案。
 */

describe('pruneNestedFileTreePaths', () => {
  it('去掉被祖先目录覆盖的后代路径', () => {
    expect(
      pruneNestedFileTreePaths(['/ws/src/a.ts', '/ws/src', '/ws/src/lib/b.ts', '/ws/readme.md']),
    ).toEqual(['/ws/src', '/ws/readme.md']);
  });

  it('前缀相同但不是同一子树时必须全部保留', () => {
    // `/ws/src` 是 `/ws/src2` 的字符串前缀，但删 `/ws/src` 不会带走 `/ws/src2`。
    // 误判会让用户以为选中了 2 项、实际只删掉 1 项。
    expect(pruneNestedFileTreePaths(['/ws/src', '/ws/src2', '/ws/src2/a.ts'])).toEqual([
      '/ws/src',
      '/ws/src2',
    ]);
  });

  it('Windows 反斜杠路径同样识别祖先关系', () => {
    expect(pruneNestedFileTreePaths(['C:\\ws\\src', 'C:\\ws\\src\\a.ts'])).toEqual(['C:\\ws\\src']);
  });

  it('重复路径只保留一份，输出按长度、同长度按字典序', () => {
    // 输出顺序即「长度升序 + 同长度字典序」：祖先一定比后代短，这个顺序让
    // 一次遍历就能判定覆盖关系。删除顺序本身无语义，所以这个契约只是实现细节，
    // 但必须固定下来——否则确认框里的示例名顺序会随实现漂移。
    expect(pruneNestedFileTreePaths(['/ws/b.ts', '/ws/a.ts', '/ws/b.ts'])).toEqual([
      '/ws/a.ts',
      '/ws/b.ts',
    ]);
  });

  it('空输入返回空数组', () => {
    expect(pruneNestedFileTreePaths([])).toEqual([]);
  });
});

/** 只实现 deleteEntries / deleteEntry 的假客户端，其余方法不会被调用。 */
function createFakeClient(overrides: {
  deleteEntries?: WorkspaceClient['deleteEntries'];
  deleteEntry?: WorkspaceClient['deleteEntry'];
}): WorkspaceClient {
  return {
    deleteEntries:
      overrides.deleteEntries ?? (async () => ({ ok: true, deleted: 0, failed: 0, results: [] })),
    deleteEntry: overrides.deleteEntry ?? (async () => undefined),
  } as unknown as WorkspaceClient;
}

describe('deleteWorkspacePaths', () => {
  it('本地工作区一次批量请求，并原样透出逐条结果', async () => {
    const deleteEntries = vi.fn(async (_token: string, paths: string[]) => ({
      ok: false,
      deleted: 1,
      failed: 1,
      results: paths.map((path, index) => ({
        path,
        ok: index === 0,
        ...(index === 0 ? {} : { error: '目标路径不存在。' }),
      })),
    }));

    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries }),
      accessToken: 'token-1',
      identity: { workspaceRoot: '/ws' },
      paths: ['/ws/a.ts', '/ws/b.ts'],
    });

    expect(deleteEntries).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual([
      { path: '/ws/a.ts', ok: true },
      { path: '/ws/b.ts', ok: false, error: '目标路径不存在。' },
    ]);
  });

  it('超过单批上限时按 200 条分批', async () => {
    const total = FILE_TREE_BATCH_DELETE_CHUNK * 2 + 5;
    const paths = Array.from({ length: total }, (_unused, index) => `/ws/f-${index}.ts`);
    const deleteEntries = vi.fn(async (_token: string, chunk: string[]) => ({
      ok: true,
      deleted: chunk.length,
      failed: 0,
      results: chunk.map((path) => ({ path, ok: true })),
    }));

    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries }),
      accessToken: 'token-1',
      identity: {},
      paths,
    });

    expect(deleteEntries).toHaveBeenCalledTimes(3);
    expect(outcomes).toHaveLength(total);
    expect(outcomes.every((entry) => entry.ok)).toBe(true);
  });

  it('某一批抛错时该批全部记为失败，不得静默丢弃', async () => {
    const deleteEntries = vi.fn(async () => {
      throw new Error('网络异常，批量删除工作区条目失败。');
    });

    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries }),
      accessToken: 'token-1',
      identity: {},
      paths: ['/ws/a.ts', '/ws/b.ts'],
    });

    expect(outcomes).toEqual([
      { path: '/ws/a.ts', ok: false, error: '网络异常，批量删除工作区条目失败。' },
      { path: '/ws/b.ts', ok: false, error: '网络异常，批量删除工作区条目失败。' },
    ]);
  });

  it('网关少回某条结果时把缺失项补成失败', async () => {
    const deleteEntries = vi.fn(async () => ({
      ok: true,
      deleted: 1,
      failed: 0,
      results: [{ path: '/ws/a.ts', ok: true }],
    }));

    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries }),
      accessToken: 'token-1',
      identity: {},
      paths: ['/ws/a.ts', '/ws/b.ts'],
    });

    expect(outcomes).toEqual([
      { path: '/ws/a.ts', ok: true },
      { path: '/ws/b.ts', ok: false, error: '网关未返回该条目的处理结果。' },
    ]);
  });

  it('SSH 工作区退化为逐条 deleteEntry，不走批量接口', async () => {
    const deleteEntries = vi.fn();
    const deleteEntry = vi.fn(async (_token: string, path: string) => {
      if (path === '/remote/b.ts') throw new Error('远端权限不足。');
    });

    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries, deleteEntry }),
      accessToken: 'token-1',
      identity: { sshConnectionId: 'conn-1' },
      paths: ['/remote/a.ts', '/remote/b.ts'],
    });

    expect(deleteEntries).not.toHaveBeenCalled();
    expect(deleteEntry).toHaveBeenCalledTimes(2);
    expect(outcomes).toEqual([
      { path: '/remote/a.ts', ok: true },
      { path: '/remote/b.ts', ok: false, error: '远端权限不足。' },
    ]);
  });

  it('空路径列表不发任何请求', async () => {
    const deleteEntries = vi.fn();
    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries }),
      accessToken: 'token-1',
      identity: {},
      paths: [],
    });

    expect(outcomes).toEqual([]);
    expect(deleteEntries).not.toHaveBeenCalled();
  });
});

describe('deleteWorkspacePaths 的 SSH 回退', () => {
  it('批量接口以 batch_not_supported_for_ssh 拒绝时自动回退逐条删除', async () => {
    // 会话绑定 SSH 时前端只发 sessionId，`identity.sshConnectionId` 拿不到，
    // 所以第一次一定走批量接口并被网关拒绝。此时不能把整批标记成失败：
    // 用户点的是「删除选中」，没有「逐条删除」的入口，全批失败等于功能不可用。
    const deleteEntries = vi.fn(async (): Promise<never> => {
      throw new HttpError('SSH 远程工作区暂不支持批量删除，请逐条删除。', 400, {
        code: 'batch_not_supported_for_ssh',
      });
    });
    const deleteEntry = vi.fn(async () => undefined);

    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries, deleteEntry }),
      accessToken: 'token',
      identity: { sessionId: 'ssh-session' },
      paths: ['/remote/a.ts', '/remote/b.ts'],
    });

    expect(deleteEntries).toHaveBeenCalledTimes(1);
    expect(deleteEntry).toHaveBeenCalledTimes(2);
    expect(outcomes).toEqual([
      { path: '/remote/a.ts', ok: true },
      { path: '/remote/b.ts', ok: true },
    ]);
  });

  it('其他错误仍然整批标记失败，不逐条重试', async () => {
    // 网络故障 / 500 逐条重试只会让用户多等 N 倍时间，结论还是失败。
    const deleteEntries = vi.fn(async (): Promise<never> => {
      throw new Error('网络异常，批量删除工作区条目失败。');
    });
    const deleteEntry = vi.fn(async () => undefined);

    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries, deleteEntry }),
      accessToken: 'token',
      identity: { sessionId: 'local-session' },
      paths: ['/ws/a.ts'],
    });

    expect(deleteEntry).not.toHaveBeenCalled();
    expect(outcomes).toEqual([
      { path: '/ws/a.ts', ok: false, error: '网络异常，批量删除工作区条目失败。' },
    ]);
  });
});

describe('deleteWorkspacePaths 的逐条并发', () => {
  it('批量被 SSH 拒绝回退时并发执行，但结果顺序与入参一致', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const deleteEntries = vi.fn(async (): Promise<never> => {
      throw new HttpError('SSH 远程工作区暂不支持批量删除，请逐条删除。', 400, {
        code: 'batch_not_supported_for_ssh',
      });
    });
    const deleteEntry = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // 让每个请求真的「重叠」一会儿，否则串行实现也能骗过 maxInFlight 断言。
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    });

    const paths = ['/remote/a.ts', '/remote/b.ts', '/remote/c.ts', '/remote/d.ts', '/remote/e.ts'];
    const outcomes = await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntries, deleteEntry }),
      accessToken: 'token',
      identity: { sessionId: 'ssh-session' },
      paths,
    });

    expect(maxInFlight).toBeGreaterThan(1);
    // 顺序稳定是硬约束：toast 里「首条失败原因」取的是第一个失败项，
    // 顺序乱了用户看到的解释就与实际操作顺序无关。
    expect(outcomes.map((entry) => entry.path)).toEqual(paths);
  });

  it('SSH 远端逐条删除保持串行（避免争用同一条连接的 channel）', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const deleteEntry = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    });

    await deleteWorkspacePaths({
      client: createFakeClient({ deleteEntry }),
      accessToken: 'token',
      identity: { sessionId: 'ssh-session', sshConnectionId: 'conn-1' },
      paths: ['/remote/a.ts', '/remote/b.ts', '/remote/c.ts'],
    });

    expect(maxInFlight).toBe(1);
  });
});
