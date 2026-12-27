// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyPersistedUiStateSnapshot,
  readPersistedUiStateSnapshot,
  useUIStateStore,
} from './uiState.js';

function resetTeamTabState(): void {
  useUIStateStore.setState({
    teamTabs: [],
    activeTeamTabId: null,
    closedTeamSessionTabIds: [],
    lastEvictedTab: null,
  });
}

beforeEach(() => {
  localStorage.clear();
  resetTeamTabState();
});

describe('uiState — 团队会话标签', () => {
  it('按 sessionId 去重：重复打开复用标签并更新标题 / 工作区，且激活它', () => {
    const firstId = useUIStateStore.getState().addTeamSessionTab('team-1', '旧标题', 'ws-1');
    const secondId = useUIStateStore.getState().addTeamSessionTab('team-2', '团队二', 'ws-2');
    expect(secondId).not.toBe(firstId);

    const reopenedId = useUIStateStore.getState().addTeamSessionTab('team-1', '新标题', 'ws-1');
    const state = useUIStateStore.getState();
    expect(reopenedId).toBe(firstId);
    expect(state.teamTabs).toHaveLength(2);
    expect(state.teamTabs.find((tab) => tab.sessionId === 'team-1')?.title).toBe('新标题');
    expect(state.teamTabs.find((tab) => tab.sessionId === 'team-1')?.teamWorkspaceId).toBe('ws-1');
    expect(state.activeTeamTabId).toBe(firstId);
  });

  it('关闭激活标签后激活相邻标签并记录 closedTeamSessionTabIds', () => {
    const firstId = useUIStateStore.getState().addTeamSessionTab('team-1', '团队一', 'ws-1');
    const secondId = useUIStateStore.getState().addTeamSessionTab('team-2', '团队二', 'ws-1');

    const nextTab = useUIStateStore.getState().closeTeamTab(secondId);
    const state = useUIStateStore.getState();
    expect(nextTab?.id).toBe(firstId);
    expect(state.activeTeamTabId).toBe(firstId);
    expect(state.teamTabs.map((tab) => tab.sessionId)).toEqual(['team-1']);
    expect(state.closedTeamSessionTabIds).toContain('team-2');

    useUIStateStore.getState().clearClosedTeamSessionTabIds();
    expect(useUIStateStore.getState().closedTeamSessionTabIds).toEqual([]);
  });

  it('closeTeamSessionTabs 按会话 id 批量关闭并合并关闭标记', () => {
    useUIStateStore.getState().addTeamSessionTab('team-1', '团队一', 'ws-1');
    useUIStateStore.getState().addTeamSessionTab('team-2', '团队二', 'ws-1');
    const thirdId = useUIStateStore.getState().addTeamSessionTab('team-3', '团队三', 'ws-1');

    const nextTab = useUIStateStore.getState().closeTeamSessionTabs(['team-1', 'team-3']);
    expect(nextTab?.id).not.toBe(thirdId);
    expect(useUIStateStore.getState().teamTabs.map((tab) => tab.sessionId)).toEqual(['team-2']);
    expect(useUIStateStore.getState().closedTeamSessionTabIds).toEqual(['team-1', 'team-3']);
  });

  it('支持拖拽排序与按顺序固化（applyTeamTabOrder）', () => {
    useUIStateStore.getState().addTeamSessionTab('team-1', '团队一', 'ws-1');
    useUIStateStore.getState().addTeamSessionTab('team-2', '团队二', 'ws-1');
    useUIStateStore.getState().addTeamSessionTab('team-3', '团队三', 'ws-1');
    const ids = useUIStateStore.getState().teamTabs.map((tab) => tab.id);

    const [firstId, secondId, thirdId] = ids;
    expect(firstId && secondId && thirdId).toBeTruthy();

    useUIStateStore.getState().reorderTeamTabs(0, 2);
    expect(useUIStateStore.getState().teamTabs.map((tab) => tab.id)).toEqual([
      secondId,
      thirdId,
      firstId,
    ]);

    useUIStateStore.getState().applyTeamTabOrder([thirdId!, firstId!, secondId!]);
    expect(useUIStateStore.getState().teamTabs.map((tab) => tab.id)).toEqual([
      thirdId,
      firstId,
      secondId,
    ]);
  });

  it('回灌快照时归一化 teamTabs，并把失效的激活项落回第一个标签', async () => {
    await applyPersistedUiStateSnapshot(
      {
        teamTabs: [
          {
            id: 'team-tab-1',
            type: 'session',
            sessionId: 'team-1',
            title: '团队一',
            teamWorkspaceId: 'ws-1',
            createdAt: 1,
          },
        ],
        activeTeamTabId: 'missing-tab',
        closedTeamSessionTabIds: ['team-1'],
      },
      32,
    );

    const state = useUIStateStore.getState();
    expect(state.teamTabs).toHaveLength(1);
    expect(state.activeTeamTabId).toBe('team-tab-1');
    expect(state.closedTeamSessionTabIds).toEqual([]);
  });

  it('同步标题、流式状态与工作区，并随 uiState 持久化（关闭标记为瞬态）', () => {
    const tabId = useUIStateStore.getState().addTeamSessionTab('team-1', '旧标题', 'ws-old');
    useUIStateStore.getState().syncTeamTabTitles(new Map([['team-1', '远端标题']]));
    useUIStateStore.getState().updateTeamTabStreaming('team-1', true);
    useUIStateStore.getState().updateTeamTabWorkspace(tabId, 'ws-new');

    const tab = useUIStateStore.getState().teamTabs[0];
    expect(tab?.title).toBe('远端标题');
    expect(tab?.streaming).toBe(true);
    expect(tab?.teamWorkspaceId).toBe('ws-new');

    useUIStateStore.getState().closeTeamTab(tabId);
    useUIStateStore.getState().addTeamSessionTab('team-2', '团队二', 'ws-2');
    const persisted = readPersistedUiStateSnapshot();
    expect(persisted.state.teamTabs).toHaveLength(1);
    expect(persisted.state.activeTeamTabId).toBeTypeOf('string');
    expect(persisted.state).not.toHaveProperty('closedTeamSessionTabIds');
  });
});
