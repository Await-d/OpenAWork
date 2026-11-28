/**
 * 工作区删除共享逻辑的单元测试。
 *
 * 重点覆盖三条容易写错的语义（详见 `workspace-group-deletion.ts` 文件头）：
 *  1. 删除入口文案必须区分「连同会话删 / 仅移除工作区 / 未绑定分组」；
 *  2. 部分失败时**不摘工作区**，且文案要说明「工作区未移除」；
 *  3. 逐条删除遇错要继续删完，收尾（onFinally）在抛错时必须仍然执行。
 */

import { describe, expect, it, vi } from 'vitest';
import {
  deleteWorkspaceGroupSessions,
  formatWorkspaceGroupDeleteLabel,
  formatWorkspaceGroupDeletionNotice,
  isUnboundWorkspaceGroup,
  runWorkspaceDeletionOnce,
  type WorkspaceGroupDeletionTarget,
} from './workspace-group-deletion.js';

function buildTarget(
  overrides: Partial<WorkspaceGroupDeletionTarget> = {},
): WorkspaceGroupDeletionTarget {
  return {
    groupKey: '/home/await/project/OpenAWork',
    workspacePath: '/home/await/project/OpenAWork',
    workspaceLabel: 'OpenAWork',
    sessionIds: ['s1', 's2'],
    sshConnectionId: null,
    ...overrides,
  };
}

describe('formatWorkspaceGroupDeleteLabel', () => {
  it('有会话的工作区：明说是连同会话一起删', () => {
    expect(
      formatWorkspaceGroupDeleteLabel({
        workspacePath: '/repo',
        workspaceLabel: 'repo',
        sessionCount: 3,
      }),
    ).toBe('删除工作区及 3 个会话');
  });

  it('空工作区：只说移除（没有会话可删）', () => {
    expect(
      formatWorkspaceGroupDeleteLabel({
        workspacePath: '/repo',
        workspaceLabel: 'repo',
        sessionCount: 0,
      }),
    ).toBe('移除工作区「repo」');
  });

  it('未绑定分组：不出现「工作区」字样，避免误导', () => {
    expect(
      formatWorkspaceGroupDeleteLabel({
        workspacePath: null,
        workspaceLabel: '会话',
        sessionCount: 4,
      }),
    ).toBe('删除会话分组（4 个）');
  });
});

describe('formatWorkspaceGroupDeletionNotice', () => {
  it('全部成功：报告工作区与会话数量', () => {
    expect(
      formatWorkspaceGroupDeletionNotice(buildTarget(), { successCount: 2, failedCount: 0 }),
    ).toEqual({ message: '已删除工作区「OpenAWork」及 2 个会话', tone: 'success' });
  });

  it('空工作区删除：只说已移除', () => {
    expect(
      formatWorkspaceGroupDeletionNotice(buildTarget({ sessionIds: [] }), {
        successCount: 0,
        failedCount: 0,
      }),
    ).toEqual({ message: '已移除工作区「OpenAWork」', tone: 'success' });
  });

  it('未绑定分组：文案里不出现「工作区未移除」', () => {
    expect(
      formatWorkspaceGroupDeletionNotice(buildTarget({ workspacePath: null, sessionIds: ['s1'] }), {
        successCount: 1,
        failedCount: 0,
      }).message,
    ).toBe('已删除会话分组中的 1 个会话');
  });

  it('部分失败：警告语气 + 必须点明工作区未移除', () => {
    const notice = formatWorkspaceGroupDeletionNotice(buildTarget(), {
      successCount: 1,
      failedCount: 1,
    });
    expect(notice.tone).toBe('warning');
    expect(notice.message).toContain('已删除 1 个会话');
    expect(notice.message).toContain('1 个失败');
    expect(notice.message).toContain('工作区未移除');
    expect(notice.durationMs).toBeGreaterThan(0);
  });
});

describe('deleteWorkspaceGroupSessions', () => {
  it('逐条删除并分别统计成功 / 失败', async () => {
    const deleteSession = vi.fn(async (sessionId: string) => sessionId !== 's2');

    const outcome = await deleteWorkspaceGroupSessions(
      { sessionIds: ['s1', 's2', 's3'] },
      deleteSession,
    );

    expect(outcome).toEqual({ successCount: 2, failedCount: 1 });
    expect(deleteSession.mock.calls.map(([id]) => id)).toEqual(['s1', 's2', 's3']);
  });

  it('单条失败不中断后续删除（用户要的是尽量删干净）', async () => {
    const deleteSession = vi.fn(async () => false);

    await deleteWorkspaceGroupSessions({ sessionIds: ['a', 'b'] }, deleteSession);

    expect(deleteSession).toHaveBeenCalledTimes(2);
  });

  it('空分组：不调用删除，直接返回 0', async () => {
    const deleteSession = vi.fn(async () => true);

    await expect(deleteWorkspaceGroupSessions({ sessionIds: [] }, deleteSession)).resolves.toEqual({
      successCount: 0,
      failedCount: 0,
    });
    expect(deleteSession).not.toHaveBeenCalled();
  });
});

describe('runWorkspaceDeletionOnce', () => {
  it('正常返回时执行收尾', async () => {
    const onFinally = vi.fn();

    await expect(runWorkspaceDeletionOnce({ onFinally, run: async () => 'ok' })).resolves.toBe(
      'ok',
    );
    expect(onFinally).toHaveBeenCalledTimes(1);
  });

  it('抛错时也执行收尾，并把错误继续抛出（不得静默吞掉）', async () => {
    const onFinally = vi.fn();
    const failure = new Error('network down');

    await expect(
      runWorkspaceDeletionOnce({
        onFinally,
        run: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(onFinally).toHaveBeenCalledTimes(1);
  });
});

describe('isUnboundWorkspaceGroup', () => {
  it('只看 workspacePath 是否为 null', () => {
    expect(isUnboundWorkspaceGroup({ workspacePath: null })).toBe(true);
    expect(isUnboundWorkspaceGroup({ workspacePath: '/repo' })).toBe(false);
  });
});
