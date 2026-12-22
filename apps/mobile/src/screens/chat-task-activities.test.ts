import { describe, expect, it } from 'vitest';
import type { SessionTask } from '@openAwork/web-client';
import { reconcileTaskActivities, upsertTaskActivity } from './chat-task-activities';

function makeTask(overrides: Partial<SessionTask> = {}): SessionTask {
  return {
    id: 'task-1',
    title: '调研登录重试',
    status: 'running',
    blockedBy: [],
    completedSubtaskCount: 0,
    readySubtaskCount: 0,
    sessionId: 'child-session-1',
    assignedAgent: 'explore',
    priority: 'high',
    tags: ['task-tool'],
    createdAt: 1,
    updatedAt: 2,
    depth: 1,
    subtaskCount: 0,
    unmetDependencyCount: 0,
    ...overrides,
  };
}

describe('chat-task-activities sessionId 传递', () => {
  it('upsertTaskActivity 新建活动时保留子会话 id', () => {
    const next = upsertTaskActivity([], {
      id: 'task-1',
      name: '@explore · 调研登录重试',
      status: 'running',
      sessionId: 'child-session-1',
    });
    expect(next[0]?.sessionId).toBe('child-session-1');
  });

  it('后续事件未带 sessionId 时保留已有子会话 id', () => {
    const initial = upsertTaskActivity([], {
      id: 'task-1',
      name: '@explore · 调研登录重试',
      status: 'running',
      sessionId: 'child-session-1',
    });
    const updated = upsertTaskActivity(initial, {
      id: 'task-1',
      name: '@explore · 调研登录重试',
      status: 'done',
      output: '完成',
    });
    expect(updated[0]?.sessionId).toBe('child-session-1');
    expect(updated[0]?.status).toBe('done');
  });

  it('reconcileTaskActivities 从 SessionTask 写入子会话 id', () => {
    const activities = reconcileTaskActivities([], [makeTask()]);
    expect(activities[0]?.sessionId).toBe('child-session-1');
    expect(activities[0]?.kind).toBe('subagent');
  });
});
