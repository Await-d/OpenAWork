/**
 * 主会话历史列表的范围过滤回归。
 *
 * 现场缺陷：加载更早的会话（游标续页）后，侧栏里会冒出几条「以子代理任务标题命名的
 * 会话」。根因是渲染层把「父会话不在本批已加载集合」的子代理会话提升成了根节点
 *（`buildWorkspaceSessionTree` 的 `roots.push(node)` 分支）。父会话缺失是常态：
 * `excludeTeam` 把 team 父会话过滤掉、路径筛选 / 游标窗口截断、父会话已删除。
 *
 * 这里锁四件事：
 *  ① 主会话与对话分支永远保留（分支也写 `parentSessionId`，但不是子代理）；
 *  ② 父会话在集合内的子代理会话保留（既有「父行折叠看子代理」的业务意图）；
 *  ③ 父会话不在集合内的子代理会话被剔除，不再冒充主会话；
 *  ④ 无剔除时返回原数组引用（memo 依赖它 bail out）。
 */
import { describe, expect, it } from 'vitest';
import { scopeSessionsToMainHistory } from './session-list-scope.js';

interface Row {
  id: string;
  metadata_json?: string;
}

function mainSession(id: string): Row {
  return { id, metadata_json: JSON.stringify({ workingDirectory: '/repo' }) };
}

function subagentSession(id: string, parentSessionId: string): Row {
  return {
    id,
    metadata_json: JSON.stringify({
      parentSessionId,
      subagentType: 'explore',
      createdByTool: 'task',
    }),
  };
}

function branchSession(id: string, parentSessionId: string): Row {
  // 对话分支：同样写 parentSessionId，但没有 createdByTool。
  return { id, metadata_json: JSON.stringify({ parentSessionId }) };
}

describe('scopeSessionsToMainHistory', () => {
  it('保留主会话与对话分支（分支不是子代理）', () => {
    const rows = [mainSession('main-1'), branchSession('branch-1', 'main-1')];

    expect(scopeSessionsToMainHistory(rows).map((row) => row.id)).toEqual(['main-1', 'branch-1']);
  });

  it('父会话在集合内时保留子代理会话（作为嵌套子节点）', () => {
    const rows = [mainSession('main-1'), subagentSession('child-1', 'main-1')];

    const scoped = scopeSessionsToMainHistory(rows);

    expect(scoped.map((row) => row.id)).toEqual(['main-1', 'child-1']);
    // 引用不变：没有剔除时不能造新数组。
    expect(scoped).toBe(rows);
  });

  it('父会话不在集合内时剔除子代理会话（不得冒充主会话行）', () => {
    // 父会话是 team 会话（被 excludeTeam 过滤）或被游标窗口截断。
    const rows = [
      mainSession('main-1'),
      subagentSession('orphan-1', 'team-parent-not-loaded'),
      subagentSession('orphan-2', 'deleted-parent'),
    ];

    expect(scopeSessionsToMainHistory(rows).map((row) => row.id)).toEqual(['main-1']);
  });

  it('多级子代理链：祖先链完整才保留，中间断链则剔除', () => {
    const complete = [
      mainSession('main-1'),
      subagentSession('child-1', 'main-1'),
      subagentSession('grandchild-1', 'child-1'),
    ];
    expect(scopeSessionsToMainHistory(complete).map((row) => row.id)).toEqual([
      'main-1',
      'child-1',
      'grandchild-1',
    ]);

    const broken = [
      subagentSession('child-2', 'main-missing'),
      subagentSession('grandchild-2', 'child-2'),
    ];
    expect(scopeSessionsToMainHistory(broken)).toEqual([]);
  });

  it('父链停在对话分支上时仍然保留（分支本身可作根节点渲染）', () => {
    const rows = [
      branchSession('branch-1', 'main-not-loaded'),
      subagentSession('child-1', 'branch-1'),
    ];

    expect(scopeSessionsToMainHistory(rows).map((row) => row.id)).toEqual(['branch-1', 'child-1']);
  });

  it('父子成环时终止并剔除（脏数据不能把列表渲染拖死）', () => {
    const rows = [subagentSession('a', 'b'), subagentSession('b', 'a')];

    expect(scopeSessionsToMainHistory(rows)).toEqual([]);
  });

  it('非子代理会话集合原样返回（保持原数组引用）', () => {
    const rows = [mainSession('main-1'), mainSession('main-2')];

    const scoped = scopeSessionsToMainHistory(rows);

    expect(scoped).toBe(rows);
  });

  it('look_at 辅助会话不算子代理，父会话缺失时仍保留', () => {
    const rows: Row[] = [
      {
        id: 'look-at-1',
        metadata_json: JSON.stringify({ parentSessionId: 'gone', createdByTool: 'look_at' }),
      },
    ];

    expect(scopeSessionsToMainHistory(rows).map((row) => row.id)).toEqual(['look-at-1']);
  });
});
