import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../../utils/log/logger.js';
import { SSH_REMOTE_DIRECTORY_ERROR_MESSAGE } from './settings-page-helpers.js';
import { useSettingsSsh } from './use-settings-ssh.js';

/**
 * SSH 面板的「进入目录时自动预览」。
 *
 * 现场（2026-12-02 排障包）：目录里第一条 `file` 是指向目录的符号链接，网关
 * `/ssh/file` 回 400「远端路径是目录」。旧实现只试第一个候选，于是预览被清空、
 * 明明有真文本文件也显示空白，而且每次进入该目录都会在排障包里留一条 400。
 *
 * 两层防护：网关侧 `listFiles` 已经会把这类链接标成 `directory`（见 agent-core 的
 * `ssh-list-files-symlink-kind.test.ts`）；这里锁的是**客户端兜底**——远端不回 mode
 * 时仍会以 `file` 下发，自动预览必须换下一个候选而不是放弃。
 */

const sshMocks = vi.hoisted(() => ({
  listFiles: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  createSshClient: () => ({
    listFiles: sshMocks.listFiles,
    readFile: sshMocks.readFile,
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    upload: vi.fn(),
    mkdir: vi.fn(),
  }),
}));

function renderSshHook() {
  return renderHook(() =>
    useSettingsSsh({
      gatewayUrl: 'http://gateway.test',
      token: 'token-1',
      sshConnections: [],
      setSshConnections: vi.fn(),
      sshDialogs: [],
      setSshDialogs: vi.fn(),
      // 保持 false：恢复对话的 effect 与本用例无关，开着会引入额外 listFiles 调用。
      sshDialogsReady: false,
    }),
  );
}

beforeEach(() => {
  sshMocks.listFiles.mockReset();
  sshMocks.readFile.mockReset();
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
});

// spy 必须复位：否则下一个用例再 spyOn 同一方法会叠一层包装，
// `logger.warn` 的调用次数会按层数重复计数（断言会假红/假绿）。
afterEach(() => {
  vi.restoreAllMocks();
});

describe('useSettingsSsh 自动预览候选', () => {
  it('首个候选是目录软链时继续尝试下一个文件', async () => {
    sshMocks.listFiles.mockResolvedValue([
      { name: 'linkdir', path: '/srv/linkdir', kind: 'file' },
      { name: 'readme.md', path: '/srv/readme.md', kind: 'file' },
    ]);
    sshMocks.readFile
      .mockRejectedValueOnce(new Error(SSH_REMOTE_DIRECTORY_ERROR_MESSAGE))
      .mockResolvedValueOnce({
        path: '/srv/readme.md',
        content: 'hello',
        encoding: 'utf8',
        truncated: false,
      });

    const { result } = renderSshHook();
    await act(async () => {
      await result.current.loadSshFiles('c1', '/srv');
    });

    expect(sshMocks.readFile.mock.calls.map((call) => call[2])).toEqual([
      '/srv/linkdir',
      '/srv/readme.md',
    ]);
    expect(result.current.sshPreview?.content).toBe('hello');
    expect(result.current.sshPreview?.name).toBe('readme.md');
    // 目录软链是已知形态，不是失败：不该刷 warn。
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('其它预览错误直接停止，不再试后面的候选', async () => {
    sshMocks.listFiles.mockResolvedValue([
      { name: 'a.txt', path: '/srv/a.txt', kind: 'file' },
      { name: 'b.txt', path: '/srv/b.txt', kind: 'file' },
    ]);
    sshMocks.readFile.mockRejectedValue(new Error('SSH 操作超时,请稍后重试。'));

    const { result } = renderSshHook();
    await act(async () => {
      await result.current.loadSshFiles('c1', '/srv');
    });

    expect(sshMocks.readFile).toHaveBeenCalledTimes(1);
    expect(result.current.sshPreview).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('没有候选文件时不发预览请求（列表里只有目录）', async () => {
    sshMocks.listFiles.mockResolvedValue([
      { name: 'sub', path: '/srv/sub', kind: 'directory' },
      { name: 'linkdir', path: '/srv/linkdir', kind: 'directory' },
    ]);

    const { result } = renderSshHook();
    await act(async () => {
      await result.current.loadSshFiles('c1', '/srv');
    });

    expect(sshMocks.readFile).not.toHaveBeenCalled();
    expect(result.current.sshPreview).toBeNull();
    expect(result.current.sshNodes).toHaveLength(2);
  });
});
