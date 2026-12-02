/**
 * SSH 工作区预览的 exec 通道降级回归。
 *
 * 背景（线上排障包）：远端 sshd 未启用 SFTP 子系统时，`/workspace/file` 与
 * `/workspace/tree` 对**每一个**请求都回 501 —— 28 条错误日志里有 21 条来自这个
 * 根因。文件树与文件预览在那个会话里整块失效，而同一连接的 exec 通道完全正常
 * （同一条连接上的 bash 命令跑得好好的，agent 也能用 `bash` 读到文件）。
 *
 * 契约：只有「SFTP 子系统缺失」这一个失败降级到 exec 通道，其它错误保持既有
 * 状态码不变（404 / 500 / 413 …）。两条路径必须产出**同形状**的 `RemoteTreeNode`
 * 与**同一个** 10MB 预览上限。
 *
 * 这里全部用桩 context / proxy，绝不打开真实 SSH 连接。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type {
  ExecResult,
  SSHExecOptions,
  SSHFileBytes,
  SSHFileEntry,
  SSHFilePreview,
} from '@openAwork/agent-core';
import { SshSftpUnavailableError } from '@openAwork/agent-core';
import type { SshRemoteExecutionContext } from '../../tools/ssh-remote-execution.js';
import {
  classifySshPreviewError,
  readRemoteDirectoryTree,
  readRemoteTextFile,
} from '../../workspace/ssh-workspace-preview.js';

/** 与 `routes/workspace.ts` / `workspace-ssh-routes.ts` 的预览上限一致。 */
const MAX_BYTES = 10 * 1024 * 1024;

const REMOTE_ROOT = '/home/dev/project';

type ExecCommandImpl = (command: string, options?: SSHExecOptions) => Promise<ExecResult>;
type ListFilesImpl = (remotePath: string) => Promise<SSHFileEntry[]>;
type ReadFileBytesImpl = (
  remotePath: string,
  options?: { maxBytes?: number },
) => Promise<SSHFileBytes>;

interface PreviewHarness {
  context: SshRemoteExecutionContext;
  execCommand: Mock<ExecCommandImpl>;
  listFiles: Mock<ListFilesImpl>;
  readFileBytes: Mock<ReadFileBytesImpl>;
}

const SFTP_MISSING = async (): Promise<never> => {
  throw new SshSftpUnavailableError();
};

/**
 * 造一个只含桩 proxy 的远端上下文。
 *
 * `connectionId` 每个用例各不相同：降级告警是**连接级**去重的，共用 id 会让
 * 「只提示一次」的断言被前一个用例提前消费掉。
 */
function createHarness(input: {
  connectionId: string;
  readFileBytes?: ReadFileBytesImpl;
  listFiles?: ListFilesImpl;
  execCommand?: ExecCommandImpl;
}): PreviewHarness {
  const execCommand = vi.fn<ExecCommandImpl>(
    input.execCommand ?? (async () => ({ stdout: '', stderr: '', exitCode: 0 })),
  );
  const listFiles = vi.fn<ListFilesImpl>(input.listFiles ?? (async () => []));
  const readFileBytes = vi.fn<ReadFileBytesImpl>(
    input.readFileBytes ??
      (async () => ({ data: Buffer.alloc(0), size: 0, truncated: false, isDirectory: false })),
  );

  const context: SshRemoteExecutionContext = {
    sessionId: 's-preview',
    boundSessionId: 's-preview',
    connectionId: input.connectionId,
    host: 'example.com',
    username: 'dev',
    port: 22,
    baseDir: REMOTE_ROOT,
    proxy: {
      execCommand,
      listFiles,
      readFileBytes,
      readFile: async (): Promise<SSHFilePreview> => ({
        path: '',
        content: '',
        encoding: 'utf8',
        truncated: false,
      }),
      writeFile: async () => undefined,
    },
  };

  return { context, execCommand, listFiles, readFileBytes };
}

let warnSpy: Mock<(...args: unknown[]) => void>;

beforeEach(() => {
  // 降级会刻意打一条告警；用例里不需要它污染输出，需要断言的用例直接用 spy。
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe('readRemoteTextFile — SFTP 不可用时降级到 exec', () => {
  it('SFTP 缺失 → 用 cat 读回正文，返回与 SFTP 路径同形状的结果', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-read',
      readFileBytes: SFTP_MISSING,
      execCommand: async () => ({ stdout: 'export const a = 1;\n', stderr: '', exitCode: 0 }),
    });

    const file = await readRemoteTextFile(harness.context, `${REMOTE_ROOT}/src/a.ts`, MAX_BYTES);

    expect(file).toEqual({
      path: `${REMOTE_ROOT}/src/a.ts`,
      content: 'export const a = 1;\n',
      truncated: false,
    });
    expect(harness.readFileBytes).toHaveBeenCalledTimes(1);
    expect(harness.execCommand).toHaveBeenCalledTimes(1);
    const options = harness.execCommand.mock.calls[0]?.[1];
    // 预览上限必须与 SFTP 路径同一个值（否则降级后能读到更大的文件）。
    expect(options?.maxOutputBytes).toBe(MAX_BYTES);
    expect(options?.timeoutMs).toBeGreaterThan(0);
  });

  it('含单引号的路径按 POSIX 规则转义（断言完整命令串，无裸引号）', async () => {
    const remotePath = `${REMOTE_ROOT}/it's a dir/a'b.ts`;
    const harness = createHarness({
      connectionId: 'conn-fallback-quote',
      readFileBytes: SFTP_MISSING,
      execCommand: async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }),
    });

    await readRemoteTextFile(harness.context, remotePath, MAX_BYTES);

    // `'` → `'\''`：闭合单引号、插入转义后的字面量、再重新开引号。
    const quoted = `'/home/dev/project/it'\\''s a dir/a'\\''b.ts'`;
    const command = harness.execCommand.mock.calls[0]?.[0] ?? '';

    expect(command).toBe(
      `if [ -d ${quoted} ]; then exit 3; fi; ` +
        `if [ ! -e ${quoted} ]; then exit 4; fi; ` +
        `if [ "$(wc -c < ${quoted} | tr -d ' ')" -gt ${MAX_BYTES} ]; then exit 5; fi; ` +
        `cat -- ${quoted}`,
    );
    // 未转义形态绝不能出现在命令里——那正是注入点。
    expect(command).not.toContain(`it's a dir`);
    expect(command).not.toContain(`a'b.ts`);
  });

  it('超过 10MB 仍然拒绝（413 + 与本地同源的文案），不做截断', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-large',
      readFileBytes: SFTP_MISSING,
      // 远端 `wc -c` 判超限后以专用退出码返回，不把正文推过来。
      execCommand: async () => ({ stdout: '', stderr: '', exitCode: 5 }),
    });

    await expect(
      readRemoteTextFile(harness.context, `${REMOTE_ROOT}/big.log`, MAX_BYTES),
    ).rejects.toMatchObject({
      statusCode: 413,
      message: expect.stringContaining('10MB'),
    });
  });

  it('判体积与 cat 之间文件变大（stdout 被截断）时同样 413', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-truncated',
      readFileBytes: SFTP_MISSING,
      execCommand: async () => ({
        stdout: 'x'.repeat(16),
        stderr: '',
        exitCode: 0,
        stdoutTruncated: true,
      }),
    });

    await expect(
      readRemoteTextFile(harness.context, `${REMOTE_ROOT}/race.log`, MAX_BYTES),
    ).rejects.toMatchObject({ statusCode: 413 });
  });

  it('目录 → 400，不存在 → 404（与 SFTP 路径同一组状态码）', async () => {
    const directory = createHarness({
      connectionId: 'conn-fallback-dir',
      readFileBytes: SFTP_MISSING,
      execCommand: async () => ({ stdout: '', stderr: '', exitCode: 3 }),
    });
    await expect(
      readRemoteTextFile(directory.context, `${REMOTE_ROOT}/src`, MAX_BYTES),
    ).rejects.toMatchObject({ statusCode: 400, message: '目标路径不是文件。' });

    const missing = createHarness({
      connectionId: 'conn-fallback-missing',
      readFileBytes: SFTP_MISSING,
      execCommand: async () => ({ stdout: '', stderr: '', exitCode: 4 }),
    });
    await expect(
      readRemoteTextFile(missing.context, `${REMOTE_ROOT}/nope.ts`, MAX_BYTES),
    ).rejects.toMatchObject({ statusCode: 404, message: '目标文件不存在。' });
  });

  it('含 NUL 的路径直接 400，绝不拼接进命令', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-nul',
      readFileBytes: SFTP_MISSING,
    });

    await expect(
      readRemoteTextFile(harness.context, `${REMOTE_ROOT}/a\0b`, MAX_BYTES),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(harness.execCommand).not.toHaveBeenCalled();
  });

  it('降级告警按连接只打一次', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-warn',
      readFileBytes: SFTP_MISSING,
      execCommand: async () => ({ stdout: 'x', stderr: '', exitCode: 0 }),
    });

    await readRemoteTextFile(harness.context, `${REMOTE_ROOT}/a.ts`, MAX_BYTES);
    await readRemoteTextFile(harness.context, `${REMOTE_ROOT}/b.ts`, MAX_BYTES);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('未启用 SFTP 子系统');
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('dev@example.com:22');
  });
});

describe('readRemoteTextFile — 非 SFTP 缺失的错误不降级', () => {
  it('不存在仍 404，且一次 exec 都不发', async () => {
    const harness = createHarness({
      connectionId: 'conn-no-fallback-notfound',
      readFileBytes: async () => {
        throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      },
    });

    await expect(
      readRemoteTextFile(harness.context, `${REMOTE_ROOT}/nope.ts`, MAX_BYTES),
    ).rejects.toMatchObject({ statusCode: 404, message: '目标文件不存在。' });
    expect(harness.execCommand).not.toHaveBeenCalled();
  });

  it('权限错误原样上抛（分类后仍是 500），且一次 exec 都不发', async () => {
    const harness = createHarness({
      connectionId: 'conn-no-fallback-denied',
      readFileBytes: async () => {
        throw new Error('permission denied');
      },
    });

    const error: unknown = await readRemoteTextFile(
      harness.context,
      `${REMOTE_ROOT}/secret.ts`,
      MAX_BYTES,
    ).catch((caught: unknown) => caught);

    expect(classifySshPreviewError(error).statusCode).toBe(500);
    expect(harness.execCommand).not.toHaveBeenCalled();
  });
});

describe('readRemoteDirectoryTree — SFTP 不可用时降级到一次 find', () => {
  /** 一次 `find` 的典型输出：目录先、文件后，每行带 `D ` / `F ` 前缀。 */
  const FIND_STDOUT = [
    'D ./src',
    'D ./src/nested',
    'D ./node_modules',
    'F ./README.md',
    'F ./src/app.ts',
    'F ./src/nested/deep.ts',
    'F ./node_modules/pkg/index.js',
    '',
  ].join('\n');

  it('顶层 listFiles 撞 SFTP 缺失 → 用 find 构建同形状的树', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-tree',
      listFiles: SFTP_MISSING,
      execCommand: async () => ({ stdout: FIND_STDOUT, stderr: '', exitCode: 0 }),
    });
    const counter = { count: 0 };

    const nodes = await readRemoteDirectoryTree({
      context: harness.context,
      dirPath: REMOTE_ROOT,
      depth: 2,
      maxEntries: 500,
      counter,
    });

    expect(nodes).toEqual([
      {
        path: `${REMOTE_ROOT}/src`,
        name: 'src',
        type: 'directory',
        children: [
          {
            path: `${REMOTE_ROOT}/src/nested`,
            name: 'nested',
            type: 'directory',
            children: [],
          },
          { path: `${REMOTE_ROOT}/src/app.ts`, name: 'app.ts', type: 'file' },
        ],
      },
      { path: `${REMOTE_ROOT}/README.md`, name: 'README.md', type: 'file' },
    ]);
    // 计数口径与 SFTP 路径一致：每个节点 +1（含被剪掉的 node_modules 子树不计）。
    expect(counter.count).toBe(4);
    // 只发一次远端调用（逐层 listFiles 在无 SFTP 时一步都走不了）。
    expect(harness.execCommand).toHaveBeenCalledTimes(1);
  });

  it('find 命令带上了同一套深度上限与忽略规则', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-tree-command',
      listFiles: SFTP_MISSING,
      execCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    });

    await readRemoteDirectoryTree({
      context: harness.context,
      dirPath: REMOTE_ROOT,
      depth: 3,
      maxEntries: 500,
      counter: { count: 0 },
    });

    const command = harness.execCommand.mock.calls[0]?.[0] ?? '';
    expect(command).toContain(`cd '${REMOTE_ROOT}'`);
    expect(command).toContain('find . -maxdepth 3');
    // 与 SFTP 路径的 REMOTE_TREE_IGNORED_NAMES 同源（当前只有 node_modules）。
    expect(command).toContain(`-name 'node_modules'`);
    expect(command).toContain('-prune');
    expect(command).toContain(`-type d -print | sed 's/^/D /'`);
    expect(command).toContain(`-type f -print | sed 's/^/F /'`);
  });

  it('node_modules 即使出现在列表里也不进树（与 SFTP 路径同口径）', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-tree-ignored',
      listFiles: SFTP_MISSING,
      execCommand: async () => ({ stdout: FIND_STDOUT, stderr: '', exitCode: 0 }),
    });

    const nodes = await readRemoteDirectoryTree({
      context: harness.context,
      dirPath: REMOTE_ROOT,
      depth: 4,
      maxEntries: 500,
      counter: { count: 0 },
    });

    expect(JSON.stringify(nodes)).not.toContain('node_modules');
  });

  it('条目上限与深度上限都生效（maxEntries 截断、depth 决定 maxdepth）', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-tree-limits',
      listFiles: SFTP_MISSING,
      execCommand: async () => ({ stdout: FIND_STDOUT, stderr: '', exitCode: 0 }),
    });
    const counter = { count: 0 };

    const nodes = await readRemoteDirectoryTree({
      context: harness.context,
      dirPath: REMOTE_ROOT,
      depth: 1,
      maxEntries: 2,
      counter,
    });

    // depth 1：根层目录没有 children；maxEntries 2：只保留 src + README.md。
    expect(nodes).toEqual([
      { path: `${REMOTE_ROOT}/src`, name: 'src', type: 'directory', children: [] },
      { path: `${REMOTE_ROOT}/README.md`, name: 'README.md', type: 'file' },
    ]);
    expect(counter.count).toBe(2);
    expect(harness.execCommand.mock.calls[0]?.[0]).toContain('find . -maxdepth 1');
  });

  it('cd 失败（目录不存在）→ 404，与 SFTP 的 not-found 口径一致', async () => {
    const harness = createHarness({
      connectionId: 'conn-fallback-tree-missing',
      listFiles: SFTP_MISSING,
      execCommand: async () => ({
        stdout: '',
        stderr: 'cd: /home/dev/gone: No such file or directory',
        exitCode: 1,
      }),
    });

    await expect(
      readRemoteDirectoryTree({
        context: harness.context,
        dirPath: '/home/dev/gone',
        depth: 2,
        maxEntries: 500,
        counter: { count: 0 },
      }),
    ).rejects.toMatchObject({ statusCode: 404, message: '目标目录不存在。' });
  });

  it('非 SFTP 缺失的顶层错误不降级：原样上抛且不发 exec', async () => {
    const harness = createHarness({
      connectionId: 'conn-no-fallback-tree',
      listFiles: async () => {
        throw new Error('permission denied');
      },
    });

    const error: unknown = await readRemoteDirectoryTree({
      context: harness.context,
      dirPath: REMOTE_ROOT,
      depth: 2,
      maxEntries: 500,
      counter: { count: 0 },
    }).catch((caught: unknown) => caught);

    expect(classifySshPreviewError(error).statusCode).toBe(500);
    expect(harness.execCommand).not.toHaveBeenCalled();
  });

  it('子目录失败仍降级为空子节点（既有语义不变），不触发 find 兜底', async () => {
    const harness = createHarness({
      connectionId: 'conn-no-fallback-tree-child',
      listFiles: async (remotePath) => {
        if (remotePath === REMOTE_ROOT) {
          return [{ name: 'src', path: `${REMOTE_ROOT}/src`, kind: 'directory' }];
        }
        throw new SshSftpUnavailableError();
      },
    });

    const nodes = await readRemoteDirectoryTree({
      context: harness.context,
      dirPath: REMOTE_ROOT,
      depth: 2,
      maxEntries: 500,
      counter: { count: 0 },
    });

    expect(nodes).toEqual([
      { path: `${REMOTE_ROOT}/src`, name: 'src', type: 'directory', children: [] },
    ]);
    expect(harness.execCommand).not.toHaveBeenCalled();
  });
});
