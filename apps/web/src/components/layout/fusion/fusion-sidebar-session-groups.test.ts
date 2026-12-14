import { describe, expect, it } from 'vitest';
import type { Session } from '../../../hooks/workspace/useSessions.js';
import type {
  WorkspaceSessionGroup,
  WorkspaceSessionTreeGroup,
  WorkspaceSessionTreeNode,
} from '../../../utils/session/session-grouping.js';
import {
  UNBOUND_WORKSPACE_GROUP_KEY,
  UNBOUND_WORKSPACE_LABEL,
  getWorkspaceGroupKey,
} from '../../../utils/session/session-grouping.js';
import { buildFusionChatGroups, countRunningSessions } from './fusion-sidebar-session-groups.js';

function makeSession(id: string, title = id): Session {
  return {
    id,
    title,
    updated_at: '2026-07-07T08:00:00.000Z',
  };
}

function makeNode(
  session: Session,
  children: WorkspaceSessionTreeNode<Session>[] = [],
): WorkspaceSessionTreeNode<Session> {
  return { session, children };
}

function makeGroup(
  workspacePath: string | null,
  sessions: Session[],
  sshConnectionId: string | null = null,
): WorkspaceSessionGroup<Session> {
  return {
    groupKey: getWorkspaceGroupKey(workspacePath, sshConnectionId),
    workspacePath,
    workspaceLabel: workspacePath ?? UNBOUND_WORKSPACE_LABEL,
    sshConnectionId,
    sessions,
  };
}

function makeTreeGroup(
  workspacePath: string | null,
  roots: WorkspaceSessionTreeNode<Session>[],
  sshConnectionId: string | null = null,
): WorkspaceSessionTreeGroup<Session> {
  const sessions: Session[] = [];
  const visit = (node: WorkspaceSessionTreeNode<Session>) => {
    sessions.push(node.session);
    node.children.forEach(visit);
  };
  roots.forEach(visit);

  return {
    groupKey: getWorkspaceGroupKey(workspacePath, sshConnectionId),
    workspacePath,
    workspaceLabel: workspacePath ?? UNBOUND_WORKSPACE_LABEL,
    sshConnectionId,
    sessions,
    roots,
  };
}

const ROOT_A = makeSession('a', '会话 A');
const ROOT_B = makeSession('b', '会话 B');
const CHILD_B = makeSession('b-child', '会话 B 子');

describe('buildFusionChatGroups', () => {
  it('非搜索态：按工作区分组并保留空工作区组', () => {
    const rows = buildFusionChatGroups({
      groupedSessions: [makeGroup('/repo/alpha', [ROOT_A]), makeGroup('/repo/empty', [])],
      groupedSessionTrees: [makeTreeGroup('/repo/alpha', [makeNode(ROOT_A)])],
      sessionCountByWorkspace: new Map([
        ['/repo/alpha', 1],
        ['/repo/empty', 0],
      ]),
      isSearching: false,
    });

    expect(rows.map((row) => row.key)).toEqual(['/repo/alpha', '/repo/empty']);
    expect(rows[1]?.sessionCount).toBe(0);
    expect(rows[1]?.roots).toEqual([]);
  });

  it('非搜索态：会话不会被抽离工作区（置顶只影响组内顺序，不改分组结构）', () => {
    const rows = buildFusionChatGroups({
      groupedSessions: [makeGroup('/repo/alpha', [ROOT_A, ROOT_B])],
      groupedSessionTrees: [makeTreeGroup('/repo/alpha', [makeNode(ROOT_A), makeNode(ROOT_B)])],
      sessionCountByWorkspace: new Map([['/repo/alpha', 2]]),
      isSearching: false,
    });

    // 只有一个分组，且两条会话都还在这个分组里：不存在跨工作区的顶层「置顶」分组。
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toBe('/repo/alpha');
    expect(rows[0]?.sessionCount).toBe(2);
    expect(rows[0]?.roots.map((node) => node.session.id)).toEqual(['a', 'b']);
  });

  it('非搜索态：子会话仍挂在父节点下，不因任何抽取而提升为根', () => {
    const rows = buildFusionChatGroups({
      groupedSessions: [makeGroup('/repo/alpha', [ROOT_B, CHILD_B])],
      groupedSessionTrees: [makeTreeGroup('/repo/alpha', [makeNode(ROOT_B, [makeNode(CHILD_B)])])],
      sessionCountByWorkspace: new Map([['/repo/alpha', 2]]),
      isSearching: false,
    });

    expect(rows).toHaveLength(1);
    const alphaRow = rows[0];
    expect(alphaRow?.sessionCount).toBe(2);
    expect(alphaRow?.roots.map((node) => node.session.id)).toEqual(['b']);
    expect(alphaRow?.roots[0]?.children.map((node) => node.session.id)).toEqual(['b-child']);
  });

  it('非搜索态：多个工作区都活跃时按名称字母序，空组沉底', () => {
    const oldSession: Session = {
      id: 'old',
      title: '旧会话',
      updated_at: '2026-07-01T00:00:00.000Z',
    };
    const newSession: Session = {
      id: 'new',
      title: '新会话',
      updated_at: '2026-09-01T00:00:00.000Z',
    };

    const rows = buildFusionChatGroups({
      groupedSessions: [
        makeGroup('/repo/old', [oldSession]),
        makeGroup('/repo/empty', []),
        makeGroup('/repo/new', [newSession]),
      ],
      groupedSessionTrees: [
        makeTreeGroup('/repo/old', [makeNode(oldSession)]),
        makeTreeGroup('/repo/new', [makeNode(newSession)]),
      ],
      sessionCountByWorkspace: new Map([
        ['/repo/old', 1],
        ['/repo/new', 1],
        ['/repo/empty', 0],
      ]),
      isSearching: false,
    });

    // 「new」的会话更新更近，但两个工作区都活跃时按字母序：
    // 名称 new < old，且空组 empty 沉底。
    expect(rows.map((row) => row.key)).toEqual(['/repo/new', '/repo/old', '/repo/empty']);
  });

  it('非搜索态：活跃组全部排在闲置组之前，与字母序无关', () => {
    const activeSession = makeSession('active', '活跃会话');

    const rows = buildFusionChatGroups({
      groupedSessions: [
        makeGroup('/repo/aaa-idle', []),
        makeGroup('/repo/zzz-active', [activeSession]),
      ],
      groupedSessionTrees: [makeTreeGroup('/repo/zzz-active', [makeNode(activeSession)])],
      sessionCountByWorkspace: new Map([
        ['/repo/aaa-idle', 0],
        ['/repo/zzz-active', 1],
      ]),
      isSearching: false,
    });

    expect(rows.map((row) => row.key)).toEqual(['/repo/zzz-active', '/repo/aaa-idle']);
  });

  it('非搜索态：SSH 工作区把连接 id 透传到渲染模型', () => {
    const sshSession: Session = makeSession('ssh', '远端会话');
    const localSession: Session = makeSession('local', '本地会话');

    const rows = buildFusionChatGroups({
      groupedSessions: [
        makeGroup('/repo/remote', [sshSession], 'ssh-1'),
        makeGroup('/repo/local', [localSession]),
      ],
      groupedSessionTrees: [
        makeTreeGroup('/repo/remote', [makeNode(sshSession)], 'ssh-1'),
        makeTreeGroup('/repo/local', [makeNode(localSession)]),
      ],
      sessionCountByWorkspace: new Map([
        [getWorkspaceGroupKey('/repo/remote', 'ssh-1'), 1],
        ['/repo/local', 1],
      ]),
      isSearching: false,
    });

    // 远端组的键带连接维度：两台主机的同名目录因此不会挤进同一个分组。
    expect(rows.map((row) => row.key)).toEqual([
      '/repo/local',
      getWorkspaceGroupKey('/repo/remote', 'ssh-1'),
    ]);
    expect(rows[0]?.sshConnectionId).toBeNull();
    expect(rows[1]?.sshConnectionId).toBe('ssh-1');
  });

  it('非搜索态：两台主机上的同名远端目录各自成组，互不合并', () => {
    const hostASession: Session = makeSession('host-a', 'A 机会话');
    const hostBSession: Session = makeSession('host-b', 'B 机会话');

    const rows = buildFusionChatGroups({
      groupedSessions: [
        makeGroup('/srv/app', [hostASession], 'ssh-a'),
        makeGroup('/srv/app', [hostBSession], 'ssh-b'),
      ],
      groupedSessionTrees: [
        makeTreeGroup('/srv/app', [makeNode(hostASession)], 'ssh-a'),
        makeTreeGroup('/srv/app', [makeNode(hostBSession)], 'ssh-b'),
      ],
      sessionCountByWorkspace: new Map([
        [getWorkspaceGroupKey('/srv/app', 'ssh-a'), 1],
        [getWorkspaceGroupKey('/srv/app', 'ssh-b'), 1],
      ]),
      isSearching: false,
    });

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.sshConnectionId).sort()).toEqual(['ssh-a', 'ssh-b']);
    // 每组各自带回本主机的会话树。
    expect(rows.flatMap((row) => row.roots.map((node) => node.session.id)).sort()).toEqual([
      'host-a',
      'host-b',
    ]);
  });

  it('非搜索态：未指定工作区的会话组永远沉底，不参与最近活动排序', () => {
    const freshUnboundSession: Session = {
      id: 'unbound-fresh',
      title: '刚聊过的无工作区会话',
      updated_at: '2026-09-13T00:00:00.000Z',
    };
    const staleBoundSession: Session = {
      id: 'bound-stale',
      title: '较早的工作区会话',
      updated_at: '2026-07-01T00:00:00.000Z',
    };

    const rows = buildFusionChatGroups({
      groupedSessions: [
        makeGroup(null, [freshUnboundSession]),
        makeGroup('/repo/stale', [staleBoundSession]),
      ],
      groupedSessionTrees: [
        makeTreeGroup(null, [makeNode(freshUnboundSession)]),
        makeTreeGroup('/repo/stale', [makeNode(staleBoundSession)]),
      ],
      sessionCountByWorkspace: new Map([
        [UNBOUND_WORKSPACE_GROUP_KEY, 1],
        ['/repo/stale', 1],
      ]),
      isSearching: false,
    });

    expect(rows.map((row) => row.workspacePath)).toEqual(['/repo/stale', null]);
    expect(rows[1]?.workspaceLabel).toBe(UNBOUND_WORKSPACE_LABEL);
  });

  it('搜索态：忽略置顶状态并使用命中计数', () => {
    const rows = buildFusionChatGroups({
      groupedSessions: [makeGroup('/repo/alpha', [ROOT_A, ROOT_B])],
      groupedSessionTrees: [makeTreeGroup('/repo/alpha', [makeNode(ROOT_A)])],
      sessionCountByWorkspace: new Map([['/repo/alpha', 2]]),
      isSearching: true,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toBe('/repo/alpha');
    expect(rows[0]?.sessionCount).toBe(1);
    expect(rows[0]?.roots.map((node) => node.session.id)).toEqual(['a']);
  });
});

describe('countRunningSessions', () => {
  it('统计含子会话的运行中数量', () => {
    const runningParent: Session = { ...makeSession('running'), state_status: 'running' };
    const runningChild: Session = { ...makeSession('child'), state_status: 'running' };
    const idle: Session = makeSession('idle');

    expect(
      countRunningSessions([makeNode(runningParent, [makeNode(runningChild)]), makeNode(idle)]),
    ).toBe(2);
    expect(countRunningSessions([])).toBe(0);
  });
});

describe('buildFusionChatGroups — 置顶工作区排序', () => {
  const EMPTY_A = makeGroup('/repo/a', []);
  const EMPTY_B = makeGroup('/repo/b', []);
  const EMPTY_C = makeGroup('/repo/c', []);

  function build(pinnedWorkspaceKeys?: readonly string[]) {
    return buildFusionChatGroups({
      groupedSessions: [EMPTY_A, EMPTY_B, EMPTY_C],
      groupedSessionTrees: [
        makeTreeGroup('/repo/a', []),
        makeTreeGroup('/repo/b', []),
        makeTreeGroup('/repo/c', []),
      ],
      sessionCountByWorkspace: new Map([
        ['/repo/a', 0],
        ['/repo/b', 0],
        ['/repo/c', 0],
      ]),
      isSearching: false,
      ...(pinnedWorkspaceKeys ? { pinnedWorkspaceKeys } : {}),
    });
  }

  it('置顶工作区整组排到最前，顺序 = 置顶顺序', () => {
    // 基线：三个空组按名称字母序 a / b / c。
    expect(build().map((row) => row.key)).toEqual(['/repo/a', '/repo/b', '/repo/c']);

    expect(build(['/repo/c', '/repo/a']).map((row) => row.key)).toEqual([
      '/repo/c',
      '/repo/a',
      '/repo/b',
    ]);
  });

  it('置顶压过「活跃分组优先」：有会话的未置顶组不能把置顶组顶下去', () => {
    const activeB = makeGroup('/repo/b', [ROOT_A]);
    const rows = buildFusionChatGroups({
      groupedSessions: [EMPTY_A, activeB],
      groupedSessionTrees: [
        makeTreeGroup('/repo/a', []),
        makeTreeGroup('/repo/b', [makeNode(ROOT_A)]),
      ],
      sessionCountByWorkspace: new Map([
        ['/repo/a', 0],
        ['/repo/b', 1],
      ]),
      isSearching: false,
      pinnedWorkspaceKeys: ['/repo/a'],
    });

    expect(rows.map((row) => row.key)).toEqual(['/repo/a', '/repo/b']);
  });
});
