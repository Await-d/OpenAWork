import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import {
  __resetTeamConversationSnapshotCacheForTesting,
  peekTeamConversationSnapshotCache,
  readTeamConversationSnapshotCache,
  writeTeamConversationSnapshotCache,
  type TeamConversationSnapshotCacheData,
} from './team-conversation-snapshot-cache.js';

function makeMessage(id: string, content = id): ChatMessage {
  return { id, role: 'assistant', content };
}

function makeCacheData(overrides: Partial<TeamConversationSnapshotCacheData> = {}) {
  const data: TeamConversationSnapshotCacheData = {
    messages: [makeMessage('m1', '缓存消息')],
    subagentNotices: [],
    dispatchAnchors: [],
    childSessions: [],
    sessionStateStatus: 'idle',
    pendingPermissions: [],
    pendingQuestions: [],
    runEvents: [],
    roleLayer: 'reception',
    substate: null,
    sessionMetadata: null,
    resolvedParentSessionId: null,
    serverTotalTurnCount: 1,
    recoveryActiveStream: null,
    requestedTurnLimit: 50,
    ...overrides,
  };
  return data;
}

beforeEach(() => {
  __resetTeamConversationSnapshotCacheForTesting();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-28T00:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  __resetTeamConversationSnapshotCacheForTesting();
});

describe('team conversation snapshot cache', () => {
  it('按作用域 + sessionId 读写，不同用户作用域互不可见，读取后一次性消费', () => {
    writeTeamConversationSnapshotCache('user-a', 'sess-1', makeCacheData());
    expect(peekTeamConversationSnapshotCache('user-a', 'sess-1')?.messages[0]?.content).toBe(
      '缓存消息',
    );
    expect(peekTeamConversationSnapshotCache('user-a', 'sess-1')).not.toBeNull();
    expect(readTeamConversationSnapshotCache('user-a', 'sess-1')?.messages[0]?.content).toBe(
      '缓存消息',
    );
    expect(readTeamConversationSnapshotCache('user-a', 'sess-1')).toBeNull();
    expect(readTeamConversationSnapshotCache('user-b', 'sess-1')).toBeNull();
  });

  it('超过空闲时间后惰性失效', () => {
    writeTeamConversationSnapshotCache('user-a', 'sess-1', makeCacheData());
    vi.advanceTimersByTime(4 * 60 * 1000);
    expect(peekTeamConversationSnapshotCache('user-a', 'sess-1')).not.toBeNull();
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(peekTeamConversationSnapshotCache('user-a', 'sess-1')).toBeNull();
    expect(readTeamConversationSnapshotCache('user-a', 'sess-1')).toBeNull();
  });

  it('条目超过上限时淘汰最久未使用的条目', () => {
    for (let index = 0; index < 4; index += 1) {
      writeTeamConversationSnapshotCache('user-a', `sess-${index}`, makeCacheData());
    }
    expect(readTeamConversationSnapshotCache('user-a', 'sess-0')).toBeNull();
    expect(readTeamConversationSnapshotCache('user-a', 'sess-1')).not.toBeNull();
    expect(readTeamConversationSnapshotCache('user-a', 'sess-2')).not.toBeNull();
    expect(readTeamConversationSnapshotCache('user-a', 'sess-3')).not.toBeNull();
  });

  it('单条内容超过体量上限时不缓存，并清除同键旧缓存', () => {
    writeTeamConversationSnapshotCache('user-a', 'sess-1', makeCacheData());
    writeTeamConversationSnapshotCache(
      'user-a',
      'sess-1',
      makeCacheData({ messages: [makeMessage('big', 'x'.repeat(4_000_100))] }),
    );
    expect(readTeamConversationSnapshotCache('user-a', 'sess-1')).toBeNull();
  });
});
