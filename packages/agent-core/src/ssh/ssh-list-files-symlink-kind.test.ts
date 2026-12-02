import { afterEach, describe, expect, it, vi } from 'vitest';
import { SSHConnectionManagerImpl, type SSHConnection } from './ssh-connection-manager.js';

/**
 * `listFiles` 的符号链接分类。
 *
 * 现场（2026-12-02 排障包）：远端目录里有一条指向目录的符号链接，`/ssh/files` 把它
 * 标成 `file`，前端据此自动预览「第一个文件」→ `GET /ssh/file` 稳定回 400
 * 「远端路径是目录」；而且目录里明明有真文本文件，预览面板却是空的。
 *
 * 根因是 SFTP `readdir` 返回 **lstat** 语义的 attrs：指向目录的链接 `isDirectory()`
 * 为 false、`isSymbolicLink()` 为 true。修复方式是只对链接条目补一次 `stat`
 * （SFTP 的 stat 跟随链接），其余条目一个请求都不多发。
 */

type AttrKind = 'file' | 'directory' | 'symlink';

function attrsOf(kind: AttrKind) {
  return {
    isDirectory: () => kind === 'directory',
    isSymbolicLink: () => kind === 'symlink',
  };
}

interface FakeEntry {
  filename: string;
  longname?: string;
  attrs?: ReturnType<typeof attrsOf>;
}

function conn(id: string): SSHConnection {
  return {
    id,
    name: id,
    host: 'h',
    port: 22,
    username: 'u',
    authType: 'password',
    password: 'p',
    status: 'connected',
    createdAt: 0,
  };
}

function makeManager(options: {
  entries: FakeEntry[];
  /** 省略即模拟「注入的旧客户端 / 极简 SFTP 实现」：没有 stat 能力。 */
  stat?: (
    path: string,
    cb: (err: Error | undefined, stats: { isDirectory?: () => boolean }) => void,
  ) => void;
  /** 符号链接补判的总预算（ms）；不传走实现的默认值。 */
  linkStatBudgetMs?: number;
}) {
  const statCalls: string[] = [];
  const sftp: Record<string, unknown> = {
    readFile(_path: string, _opts: unknown, cb: (err: Error | undefined, data: string) => void) {
      queueMicrotask(() => cb(undefined, 'contents'));
    },
    writeFile() {},
    readdir(_path: string, cb: (err: Error | undefined, list: FakeEntry[]) => void) {
      queueMicrotask(() => cb(undefined, options.entries));
    },
  };
  if (options.stat) {
    const stat = options.stat;
    sftp['stat'] = (
      path: string,
      cb: (err: Error | undefined, stats: { isDirectory?: () => boolean }) => void,
    ) => {
      statCalls.push(path);
      stat(path, cb);
    };
  }

  const handlers: Record<string, () => void> = {};
  const client = {
    on(event: string, cb: () => void) {
      handlers[event] = cb;
      return client;
    },
    connect() {
      queueMicrotask(() => handlers['ready']?.());
      return client;
    },
    exec() {},
    sftp(cb: (err: Error | undefined, wrapper: unknown) => void) {
      queueMicrotask(() => cb(undefined, sftp));
    },
    end() {},
  };

  const manager = new SSHConnectionManagerImpl({
    clients: new Map([['c1', client as never]]),
    ...(options.linkStatBudgetMs === undefined
      ? {}
      : { sftpLinkStatBudgetMs: options.linkStatBudgetMs }),
  });
  manager.addConnection(conn('c1'));
  return { manager, statCalls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SSHConnectionManagerImpl.listFiles 符号链接分类', () => {
  it('指向目录的符号链接标成 directory（并保留尾部斜杠归一）', async () => {
    const { manager, statCalls } = makeManager({
      entries: [
        {
          filename: 'linkdir',
          longname: 'lrwxrwxrwx 1 u g 4 Jan 1 00:00 linkdir -> /srv/real',
          attrs: attrsOf('symlink'),
        },
        {
          filename: 'a.txt',
          longname: '-rw-r--r-- 1 u g 1 Jan 1 00:00 a.txt',
          attrs: attrsOf('file'),
        },
      ],
      stat: (_path, cb) => cb(undefined, { isDirectory: () => true }),
    });

    const entries = await manager.listFiles('c1', '/srv/');

    expect(entries).toEqual([
      { name: 'linkdir', path: '/srv/linkdir', kind: 'directory' },
      { name: 'a.txt', path: '/srv/a.txt', kind: 'file' },
    ]);
    // 只对链接补 stat —— 普通文件不该多一次往返。
    expect(statCalls).toEqual(['/srv/linkdir']);
  });

  it('指向文件的符号链接保持 file', async () => {
    const { manager, statCalls } = makeManager({
      entries: [
        {
          filename: 'link.txt',
          longname: 'lrwxrwxrwx 1 u g 4 Jan 1 00:00 link.txt -> /srv/a.txt',
          attrs: attrsOf('symlink'),
        },
      ],
      stat: (_path, cb) => cb(undefined, { isDirectory: () => false }),
    });

    const entries = await manager.listFiles('c1', '/srv');

    expect(entries).toEqual([{ name: 'link.txt', path: '/srv/link.txt', kind: 'file' }]);
    expect(statCalls).toEqual(['/srv/link.txt']);
  });

  it('断链 / stat 报错时保持 file，不把整个列表搞挂', async () => {
    const { manager } = makeManager({
      entries: [
        {
          filename: 'broken',
          longname: 'lrwxrwxrwx 1 u g 4 Jan 1 00:00 broken -> /srv/gone',
          attrs: attrsOf('symlink'),
        },
        { filename: 'a.txt', attrs: attrsOf('file') },
      ],
      stat: (_path, cb) => cb(new Error('No such file'), {}),
    });

    const entries = await manager.listFiles('c1', '/srv');

    // 判不出来就保持原判定：点开时 readFile 的目录守卫会给出可读的 4xx。
    expect(entries.map((entry) => entry.kind)).toEqual(['file', 'file']);
    expect(entries).toHaveLength(2);
  });

  it('SFTP 实现没有 stat 时保持 file（行为与改动前一致）', async () => {
    const { manager } = makeManager({
      entries: [
        {
          filename: 'linkdir',
          longname: 'lrwxrwxrwx 1 u g 4 Jan 1 00:00 linkdir -> /srv/real',
          attrs: attrsOf('symlink'),
        },
      ],
    });

    const entries = await manager.listFiles('c1', '/srv');

    expect(entries).toEqual([{ name: 'linkdir', path: '/srv/linkdir', kind: 'file' }]);
  });

  it('attrs 缺 isSymbolicLink 时用 longname 首字符兜底', async () => {
    // 部分 SFTP 实现不回 permissions 字段，两个 predicate 都恒为 false；
    // 此时只有 longname（`lrwxrwxrwx …`）能说明它是链接。
    const { manager, statCalls } = makeManager({
      entries: [
        {
          filename: 'linkdir',
          longname: 'lrwxrwxrwx 1 u g 4 Jan 1 00:00 linkdir -> /srv/real',
          attrs: { isDirectory: () => false, isSymbolicLink: () => false },
        },
      ],
      stat: (_path, cb) => cb(undefined, { isDirectory: () => true }),
    });

    const entries = await manager.listFiles('c1', '/srv');

    expect(entries[0]?.kind).toBe('directory');
    expect(statCalls).toEqual(['/srv/linkdir']);
  });

  it('普通文件与目录一个 stat 都不发', async () => {
    const { manager, statCalls } = makeManager({
      entries: [
        { filename: 'a.txt', attrs: attrsOf('file') },
        { filename: 'sub', attrs: attrsOf('directory') },
      ],
      stat: (_path, cb) => cb(undefined, { isDirectory: () => true }),
    });

    const entries = await manager.listFiles('c1', '/srv');

    expect(entries.map((entry) => entry.kind)).toEqual(['file', 'directory']);
    expect(statCalls).toEqual([]);
  });

  /**
   * 半开通道：`readdir` 能回包、`stat` 永远不回。
   *
   * 单次 stat 的上限是 60s，而链接数与目录相关：40 个链接按并发 8 排队就是
   * 5 轮 × 60s ≈ 5 分钟，用户点开一个目录会卡到没有任何反馈。总预算必须把
   * 整批拉回与改动前同量级（60s），而不是按链接数累积。
   */
  it('远端 stat 不响应时整批受总预算约束，不按链接数累积超时', async () => {
    const { manager } = makeManager({
      entries: Array.from({ length: 40 }, (_unused, index) => ({
        filename: `link-${index}`,
        attrs: attrsOf('symlink'),
      })),
      stat: () => undefined,
      linkStatBudgetMs: 10,
    });

    const startedAt = Date.now();
    const entries = await manager.listFiles('c1', '/srv');
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(entries).toHaveLength(40);
    // 判不出来的保持原判定（file），且不能因为超时把列表整个搞挂。
    expect(entries.every((entry) => entry.kind === 'file')).toBe(true);
  });
});
