/**
 * `hooks/trust.ts` 的单元测试。
 *
 * 覆盖四条容易回归的语义：
 *   1. **fail closed**——信任文件坏掉时按「谁都不信任」处理，不是「全都信任」；
 *   2. **幂等**——重复信任 / 重复撤销都不报错，且撤销一个不存在的工作区**不创建文件**；
 *   3. **逃生门只认真值**——`=0` 必须被读成「关闭」；
 *   4. **变更通知真的会发**——UI 点完信任要立刻生效，靠的就是这条链路。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOOKS_TRUST_FILE_NAME,
  TRUST_PROJECT_HOOKS_ENV,
  isProjectHooksTrustBypassed,
  isWorkspaceTrustedForHooks,
  listTrustedWorkspacesForHooks,
  onHooksTrustChanged,
  resetHooksTrustCacheForTesting,
  resolveHooksTrustFilePath,
  trustWorkspaceForHooks,
  untrustWorkspaceForHooks,
} from '../../hooks/trust.js';

let dataDir: string;
let workspaceA: string;
let workspaceB: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'openawork-hooks-trust-'));
  workspaceA = join(dataDir, 'workspace-a');
  workspaceB = join(dataDir, 'workspace-b');
  mkdirSync(workspaceA, { recursive: true });
  mkdirSync(workspaceB, { recursive: true });
  resetHooksTrustCacheForTesting();
});

afterEach(() => {
  resetHooksTrustCacheForTesting();
  rmSync(dataDir, { recursive: true, force: true });
});

const trustFilePath = (): string => join(dataDir, HOOKS_TRUST_FILE_NAME);

describe('hooks 工作区信任', () => {
  it('从未信任过任何工作区时列表为空且判定为不可信', () => {
    expect(listTrustedWorkspacesForHooks({ dataDir })).toEqual([]);
    expect(isWorkspaceTrustedForHooks(workspaceA, { dataDir })).toBe(false);
    // 未信任过时不应该凭空创建信任文件。
    expect(existsSync(trustFilePath())).toBe(false);
  });

  it('信任后列表包含该工作区且判定为可信', () => {
    expect(trustWorkspaceForHooks(workspaceA, { dataDir })).toEqual({ ok: true });
    expect(listTrustedWorkspacesForHooks({ dataDir })).toEqual([workspaceA]);
    expect(isWorkspaceTrustedForHooks(workspaceA, { dataDir })).toBe(true);
    // 另一个工作区不受影响——信任是逐工作区的，不是全局开关。
    expect(isWorkspaceTrustedForHooks(workspaceB, { dataDir })).toBe(false);
  });

  it('重复信任是幂等的，列表里不会出现重复项', () => {
    trustWorkspaceForHooks(workspaceA, { dataDir });
    trustWorkspaceForHooks(workspaceA, { dataDir });
    trustWorkspaceForHooks(workspaceA, { dataDir });
    expect(listTrustedWorkspacesForHooks({ dataDir })).toEqual([workspaceA]);
  });

  it('路径末尾的分隔符不影响判定', () => {
    trustWorkspaceForHooks(workspaceA, { dataDir });
    expect(isWorkspaceTrustedForHooks(`${workspaceA}/`, { dataDir })).toBe(true);
  });

  it('相对路径会被归一化成绝对路径', () => {
    trustWorkspaceForHooks('.', { dataDir });
    expect(listTrustedWorkspacesForHooks({ dataDir })).toEqual([process.cwd()]);
  });

  it('空工作区路径被拒绝且不写文件', () => {
    expect(trustWorkspaceForHooks('   ', { dataDir })).toEqual({
      ok: false,
      error: '工作区路径为空',
    });
    expect(existsSync(trustFilePath())).toBe(false);
  });

  it('撤销信任后该工作区重新变为不可信，其它工作区保留', () => {
    trustWorkspaceForHooks(workspaceA, { dataDir });
    trustWorkspaceForHooks(workspaceB, { dataDir });

    expect(untrustWorkspaceForHooks(workspaceA, { dataDir })).toEqual({ ok: true });
    expect(isWorkspaceTrustedForHooks(workspaceA, { dataDir })).toBe(false);
    expect(isWorkspaceTrustedForHooks(workspaceB, { dataDir })).toBe(true);
    expect(listTrustedWorkspacesForHooks({ dataDir })).toEqual([workspaceB]);
  });

  it('撤销一个从未信任过的工作区是幂等的，且不会创建信任文件', () => {
    expect(untrustWorkspaceForHooks(workspaceA, { dataDir })).toEqual({ ok: true });
    // 关键：不能因为「撤销」就把一个原本不存在的文件创建出来。
    expect(existsSync(trustFilePath())).toBe(false);
  });

  it('信任文件损坏时按「谁都不信任」处理（fail closed）', () => {
    writeFileSync(trustFilePath(), '{ not valid json', 'utf8');
    resetHooksTrustCacheForTesting();
    // 方向必须是「降级到不信任」：坏文件读成「全信任」等于任何人改坏一个文件就拿到执行权。
    expect(listTrustedWorkspacesForHooks({ dataDir })).toEqual([]);
    expect(isWorkspaceTrustedForHooks(workspaceA, { dataDir })).toBe(false);
  });

  it('信任文件里非字符串的条目被丢弃', () => {
    writeFileSync(
      trustFilePath(),
      JSON.stringify({ trustedWorkspaces: [workspaceA, 42, null, '  '] }),
      'utf8',
    );
    resetHooksTrustCacheForTesting();
    expect(listTrustedWorkspacesForHooks({ dataDir })).toEqual([workspaceA]);
  });

  it('写入结果是稳定排序的，便于人工比对与 diff', () => {
    trustWorkspaceForHooks(workspaceB, { dataDir });
    trustWorkspaceForHooks(workspaceA, { dataDir });
    const parsed: unknown = JSON.parse(readFileSync(trustFilePath(), 'utf8'));
    expect(parsed).toEqual({ trustedWorkspaces: [workspaceA, workspaceB] });
  });
});

describe('hooks 信任逃生门', () => {
  it.each(['1', 'true', 'yes', 'TRUE', ' 1 '])('真值写法 %s 判定为已打开', (raw) => {
    expect(isProjectHooksTrustBypassed({ [TRUST_PROJECT_HOOKS_ENV]: raw })).toBe(true);
  });

  it.each(['0', 'false', 'no', '', 'off'])('非真值写法 %s 判定为未打开', (raw) => {
    expect(isProjectHooksTrustBypassed({ [TRUST_PROJECT_HOOKS_ENV]: raw })).toBe(false);
  });

  it('变量缺失时判定为未打开', () => {
    expect(isProjectHooksTrustBypassed({})).toBe(false);
  });

  it('逃生门打开时未信任的工作区也判定为可信', () => {
    expect(
      isWorkspaceTrustedForHooks(workspaceA, {
        dataDir,
        env: { [TRUST_PROJECT_HOOKS_ENV]: '1' },
      }),
    ).toBe(true);
  });

  it('逃生门打开也不影响信任列表本身的内容', () => {
    trustWorkspaceForHooks(workspaceA, { dataDir });
    // 列表反映的是「用户显式信任了什么」，与逃生门无关——UI 需要同时展示两者，
    // 才能解释「为什么取消信任之后 hook 还在跑」。
    expect(
      listTrustedWorkspacesForHooks({
        dataDir,
        env: { [TRUST_PROJECT_HOOKS_ENV]: '1' },
      }),
    ).toEqual([workspaceA]);
  });
});

describe('hooks 信任变更通知', () => {
  it('信任与撤销都会通知订阅者', () => {
    const listener = vi.fn();
    const unsubscribe = onHooksTrustChanged(listener);

    trustWorkspaceForHooks(workspaceA, { dataDir });
    expect(listener).toHaveBeenCalledTimes(1);

    untrustWorkspaceForHooks(workspaceA, { dataDir });
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('撤销一个不存在的工作区不触发通知（没有实际变更）', () => {
    const listener = vi.fn();
    const unsubscribe = onHooksTrustChanged(listener);

    untrustWorkspaceForHooks(workspaceA, { dataDir });
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
  });

  it('取消订阅后不再收到通知', () => {
    const listener = vi.fn();
    onHooksTrustChanged(listener)();

    trustWorkspaceForHooks(workspaceA, { dataDir });
    expect(listener).not.toHaveBeenCalled();
  });

  it('单个订阅者抛错不影响其它订阅者', () => {
    const boom = vi.fn(() => {
      throw new Error('listener boom');
    });
    const healthy = vi.fn();
    const offBoom = onHooksTrustChanged(boom);
    const offHealthy = onHooksTrustChanged(healthy);

    expect(() => trustWorkspaceForHooks(workspaceA, { dataDir })).not.toThrow();
    expect(healthy).toHaveBeenCalledTimes(1);

    offBoom();
    offHealthy();
  });
});

describe('hooks 信任文件路径', () => {
  it('落在数据目录下且文件名固定', () => {
    expect(resolveHooksTrustFilePath({ dataDir })).toBe(trustFilePath());
  });
});
