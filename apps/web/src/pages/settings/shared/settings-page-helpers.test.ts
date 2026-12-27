// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isSshDirectoryPreviewError,
  normalizeSubagentLimits,
  normalizeSubagentModelPolicy,
  parseBoundedIntegerInput,
  resolveSshDialogRestore,
  SSH_REMOTE_DIRECTORY_ERROR_MESSAGE,
  tauriInvoke,
} from './settings-page-helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tauriInvoke', () => {
  it('runtime.isTauri=true 但 IPC 未注入时返回中文错误', async () => {
    vi.stubGlobal('window', { isTauri: true } as unknown as Window & typeof globalThis);

    await expect(tauriInvoke('noop')).rejects.toThrow('Tauri IPC 尚未就绪。');
  });

  it('非 Tauri 环境时返回中文错误', async () => {
    vi.stubGlobal('window', {} as unknown as Window & typeof globalThis);

    await expect(tauriInvoke('noop')).rejects.toThrow('当前不在 Tauri 桌面环境中运行。');
  });
});

describe('normalizeSubagentModelPolicy', () => {
  it('undefined 时回退到 auto 默认值', () => {
    expect(normalizeSubagentModelPolicy(undefined)).toEqual({ modelMode: 'auto' });
  });

  it('非法取值回退到 auto', () => {
    expect(normalizeSubagentModelPolicy({ modelMode: 'unknown' })).toEqual({ modelMode: 'auto' });
    expect(normalizeSubagentModelPolicy('inherit-main')).toEqual({ modelMode: 'auto' });
  });

  it('inherit-main 时保留跟随主会话', () => {
    expect(normalizeSubagentModelPolicy({ modelMode: 'inherit-main' })).toEqual({
      modelMode: 'inherit-main',
    });
  });
});

describe('normalizeSubagentLimits', () => {
  it('undefined / 非对象时回落默认值（4 / 1）', () => {
    expect(normalizeSubagentLimits(undefined)).toEqual({
      maxActivePerRoot: 4,
      maxNestingDepth: 1,
      maxActiveTeamExecutors: 8,
    });
    expect(normalizeSubagentLimits('bad')).toEqual({
      maxActivePerRoot: 4,
      maxNestingDepth: 1,
      maxActiveTeamExecutors: 8,
    });
  });

  it('保留合法取值', () => {
    expect(
      normalizeSubagentLimits({
        maxActivePerRoot: 6,
        maxNestingDepth: 2,
      }),
    ).toEqual({
      maxActivePerRoot: 6,
      maxNestingDepth: 2,
      maxActiveTeamExecutors: 8,
    });
  });

  it('部分字段缺失时逐项回落默认值', () => {
    expect(normalizeSubagentLimits({ maxActivePerRoot: 8 })).toEqual({
      maxActivePerRoot: 8,
      maxNestingDepth: 1,
      maxActiveTeamExecutors: 8,
    });
  });

  it('越界值收敛到护栏边界', () => {
    expect(
      normalizeSubagentLimits({
        maxActivePerRoot: 999,
        maxNestingDepth: 99,
      }),
    ).toEqual({
      maxActivePerRoot: 16,
      maxNestingDepth: 8,
      maxActiveTeamExecutors: 8,
    });
  });

  it('历史键 maxRunningPerRoot 回落为活跃上限', () => {
    expect(normalizeSubagentLimits({ maxRunningPerRoot: 8, maxTotalPerRoot: 30 })).toEqual({
      maxActivePerRoot: 8,
      maxNestingDepth: 1,
      maxActiveTeamExecutors: 8,
    });
  });

  it('新键优先于历史键 maxRunningPerRoot', () => {
    expect(normalizeSubagentLimits({ maxActivePerRoot: 5, maxRunningPerRoot: 12 })).toEqual({
      maxActivePerRoot: 5,
      maxNestingDepth: 1,
      maxActiveTeamExecutors: 8,
    });
  });
});

describe('parseBoundedIntegerInput', () => {
  it('合法整数原样返回', () => {
    expect(parseBoundedIntegerInput('7', 1, 16)).toBe(7);
  });

  it('越界 / 空串 / 非数字返回 null（调用方保留上一次有效值）', () => {
    expect(parseBoundedIntegerInput('99', 1, 16)).toBeNull();
    expect(parseBoundedIntegerInput('0', 1, 16)).toBeNull();
    expect(parseBoundedIntegerInput('', 1, 16)).toBeNull();
    expect(parseBoundedIntegerInput('abc', 1, 16)).toBeNull();
  });
});

describe('resolveSshDialogRestore', () => {
  it('命中第一个仍存在的对话，且连接已 connected 时拉文件', () => {
    const dialogs = [
      { connectionId: 'c1', cwd: '/home/a' },
      { connectionId: 'c2', cwd: '/srv' },
    ];
    const connections = [
      { id: 'c1', status: 'connected' },
      { id: 'c2', status: 'connected' },
    ];

    expect(resolveSshDialogRestore(dialogs, connections)).toEqual({
      connectionId: 'c1',
      cwd: '/home/a',
      shouldLoadFiles: true,
    });
  });

  it('命中对话但连接未就绪时只选中、不拉文件', () => {
    const dialogs = [{ connectionId: 'c1', cwd: '/var/log' }];
    const connections = [{ id: 'c1', status: 'connecting' }];

    expect(resolveSshDialogRestore(dialogs, connections)).toEqual({
      connectionId: 'c1',
      cwd: '/var/log',
      shouldLoadFiles: false,
    });
  });

  it('跳过连接已被删除的历史对话，落到下一个仍存在的对话', () => {
    const dialogs = [
      { connectionId: 'gone', cwd: '/x' },
      { connectionId: 'c2', cwd: '/y' },
    ];
    const connections = [{ id: 'c2', status: 'connected' }];

    expect(resolveSshDialogRestore(dialogs, connections)).toEqual({
      connectionId: 'c2',
      cwd: '/y',
      shouldLoadFiles: true,
    });
  });

  it('对话 cwd 为空时回退到根目录', () => {
    const dialogs = [{ connectionId: 'c1', cwd: '' }];
    const connections = [{ id: 'c1', status: 'connected' }];

    expect(resolveSshDialogRestore(dialogs, connections)?.cwd).toBe('/');
  });

  it('无可用对话时退化为第一个 connected 的连接', () => {
    const dialogs: { connectionId: string; cwd: string }[] = [];
    const connections = [
      { id: 'c1', status: 'disconnected' },
      { id: 'c2', status: 'connected' },
    ];

    expect(resolveSshDialogRestore(dialogs, connections)).toEqual({
      connectionId: 'c2',
      cwd: '/',
      shouldLoadFiles: true,
    });
  });

  it('既无对话又无 connected 连接时返回 null', () => {
    const connections = [{ id: 'c1', status: 'disconnected' }];

    expect(resolveSshDialogRestore([], connections)).toBeNull();
  });
});

describe('isSshDirectoryPreviewError', () => {
  // 文案锚点：与网关 `routes/ssh.ts` 的 directory 分支逐字一致。网关改了文案
  // 而这里没跟，客户端会退化成「预览失败但列表保留」——本断言用于尽早暴露漂移。
  it('常量与网关文案逐字一致', () => {
    expect(SSH_REMOTE_DIRECTORY_ERROR_MESSAGE).toBe('远端路径是目录，无法作为文件预览。');
  });

  it('命中网关的目录文案（软链目录被 /ssh/files 标成 file 后预览）', () => {
    expect(isSshDirectoryPreviewError(new Error('远端路径是目录，无法作为文件预览。'))).toBe(true);
  });

  it('其它预览失败不误判', () => {
    expect(isSshDirectoryPreviewError(new Error('远端文件不存在。'))).toBe(false);
    expect(isSshDirectoryPreviewError(new Error('SSH 操作超时,请稍后重试。'))).toBe(false);
    expect(isSshDirectoryPreviewError('远端路径是目录，无法作为文件预览。')).toBe(false);
    expect(isSshDirectoryPreviewError(undefined)).toBe(false);
  });
});
