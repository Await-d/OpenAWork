import { describe, expect, it } from 'vitest';
import type { SessionTab } from '../../../stores/ui/ui-state-types.js';
import { orderTitlebarTabs } from './titlebar-tab-order.js';

function sessionTab(id: string, sessionId: string, workspacePath?: string): SessionTab {
  return {
    id,
    type: 'session',
    sessionId,
    title: id,
    createdAt: 0,
    ...(workspacePath ? { workspacePath } : {}),
  };
}

function draftTab(id: string, workspacePath?: string): SessionTab {
  return {
    id,
    type: 'draft',
    title: '新会话',
    createdAt: 0,
    ...(workspacePath ? { workspacePath } : {}),
  };
}

/** 用 tab 上记录的 workspacePath 当工作区键（测试里不涉及 SSH 维度）。 */
function workspaceKeyOf(tab: SessionTab): string | null {
  return tab.workspacePath ?? null;
}

const noRecency = () => null;

describe('orderTitlebarTabs', () => {
  it('manual 模式且无置顶时保持原顺序，并带上原始下标', () => {
    const tabs = [sessionTab('a', 'sa', '/repo/a'), sessionTab('b', 'sb', '/repo/b')];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'manual',
      pinnedWorkspaces: [],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: noRecency,
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['a', 'b']);
    expect(ordered.map((entry) => entry.originalIndex)).toEqual([0, 1]);
  });

  it('置顶工作区的标签整组前置，且置顶列表顺序决定分区顺序', () => {
    const tabs = [
      sessionTab('a1', 's1', '/repo/a'),
      sessionTab('b1', 's2', '/repo/b'),
      sessionTab('a2', 's3', '/repo/a'),
      sessionTab('c1', 's4', '/repo/c'),
    ];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'manual',
      pinnedWorkspaces: ['/repo/b', '/repo/a'],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: noRecency,
    });

    // 先 /repo/b（置顶第一位），再 /repo/a（置顶第二位，组内保持原顺序），最后其余。
    expect(ordered.map((entry) => entry.tab.id)).toEqual(['b1', 'a1', 'a2', 'c1']);
  });

  it('未绑定工作区的标签不参与置顶分区，始终留在「其余」分区', () => {
    const tabs = [draftTab('draft'), sessionTab('a1', 's1', '/repo/a')];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'manual',
      pinnedWorkspaces: ['/repo/a'],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: noRecency,
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['a1', 'draft']);
  });

  it('recency 模式按 updated_at 降序排列（最近活跃优先）', () => {
    const tabs = [
      sessionTab('old', 's-old', '/repo/a'),
      sessionTab('fresh', 's-fresh', '/repo/a'),
      sessionTab('mid', 's-mid', '/repo/a'),
    ];
    const updatedAt: Record<string, string> = {
      's-old': '2026-01-01T00:00:00Z',
      's-fresh': '2026-03-01T00:00:00Z',
      's-mid': '2026-02-01T00:00:00Z',
    };

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'recency',
      pinnedWorkspaces: [],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: (sessionId) => updatedAt[sessionId] ?? null,
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['fresh', 'mid', 'old']);
  });

  it('recency 模式下置顶工作区仍然整组前置（模式只决定分区内顺序）', () => {
    const tabs = [
      sessionTab('a-old', 's1', '/repo/a'),
      sessionTab('b-fresh', 's2', '/repo/b'),
      sessionTab('a-fresh', 's3', '/repo/a'),
    ];
    const updatedAt: Record<string, string> = {
      s1: '2026-01-01T00:00:00Z',
      s2: '2026-05-01T00:00:00Z',
      s3: '2026-02-01T00:00:00Z',
    };

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'recency',
      pinnedWorkspaces: ['/repo/a'],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: (sessionId) => updatedAt[sessionId] ?? null,
    });

    // /repo/a 置顶 → 组内活跃降序（a-fresh 在 a-old 前）；/repo/b 落在「其余」分区。
    expect(ordered.map((entry) => entry.tab.id)).toEqual(['a-fresh', 'a-old', 'b-fresh']);
  });

  it('活跃时间不可解析时沉底，且与原顺序保持稳定', () => {
    const tabs = [
      sessionTab('unknown-1', 's1', '/repo/a'),
      sessionTab('known', 's2', '/repo/a'),
      sessionTab('unknown-2', 's3', '/repo/a'),
    ];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'recency',
      pinnedWorkspaces: [],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: (sessionId) =>
        sessionId === 's2' ? '2026-01-01T00:00:00Z' : 'not-a-timestamp',
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['known', 'unknown-1', 'unknown-2']);
  });

  it('活跃时刻相同时按原始下标稳定排序', () => {
    const tabs = [sessionTab('first', 's1', '/repo/a'), sessionTab('second', 's2', '/repo/a')];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'recency',
      pinnedWorkspaces: [],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: () => '2026-01-01T00:00:00Z',
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['first', 'second']);
  });

  it('草稿标签在 recency 模式下不因缺少活跃时间被排到已知会话之前', () => {
    const tabs = [draftTab('draft', '/repo/a'), sessionTab('known', 's1', '/repo/a')];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'recency',
      pinnedWorkspaces: [],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: () => '2026-01-01T00:00:00Z',
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['known', 'draft']);
  });

  it('recency 模式下运行中的会话排在最新活跃的空闲会话之前', () => {
    // 长回合里 `updated_at` 不推进，只按时间排会把正在跑的会话顶到最后。
    const tabs = [
      sessionTab('idle-fresh', 's-idle', '/repo/a'),
      sessionTab('running-old', 's-running', '/repo/a'),
    ];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'recency',
      pinnedWorkspaces: [],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: (sessionId) =>
        sessionId === 's-idle' ? '2026-05-01T00:00:00Z' : '2026-01-01T00:00:00Z',
      resolveSessionRunning: (sessionId) => sessionId === 's-running',
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['running-old', 'idle-fresh']);
  });

  it('运行中优先只在同一置顶分区内生效（置顶工作区仍整组前置）', () => {
    const tabs = [
      sessionTab('a-idle', 's-a', '/repo/a'),
      sessionTab('b-running', 's-b', '/repo/b'),
    ];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'recency',
      pinnedWorkspaces: ['/repo/a'],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: () => '2026-01-01T00:00:00Z',
      resolveSessionRunning: (sessionId) => sessionId === 's-b',
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['a-idle', 'b-running']);
  });

  it('manual 模式下运行中的会话不插队（拖拽顺序归用户）', () => {
    const tabs = [
      sessionTab('first', 's-first', '/repo/a'),
      sessionTab('running-later', 's-running', '/repo/a'),
    ];

    const ordered = orderTitlebarTabs({
      tabs,
      sortMode: 'manual',
      pinnedWorkspaces: [],
      resolveWorkspaceKey: workspaceKeyOf,
      resolveSessionUpdatedAt: () => null,
      resolveSessionRunning: (sessionId) => sessionId === 's-running',
    });

    expect(ordered.map((entry) => entry.tab.id)).toEqual(['first', 'running-later']);
  });
});
