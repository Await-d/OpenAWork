import { describe, expect, it } from 'vitest';
import type { LocalSession } from '../db/session-store';
import {
  extractLocalSessionMessageText,
  filterSessionsForList,
  resolveSessionStatusBadge,
} from './session-list';

function session(overrides: Partial<LocalSession> & { id: string }): LocalSession {
  return {
    id: overrides.id,
    title: overrides.title !== undefined ? overrides.title : overrides.id,
    messages_json: overrides.messages_json ?? '[]',
    draft: overrides.draft ?? '',
    created_at: overrides.created_at ?? 1,
    updated_at: overrides.updated_at ?? 1,
    state_status: overrides.state_status ?? 'idle',
    last_turn_status: overrides.last_turn_status ?? null,
    pinned: overrides.pinned ?? 0,
  };
}

const SESSIONS: LocalSession[] = [
  session({ id: 'running', title: '运行中的任务', state_status: 'running' }),
  session({ id: 'paused', title: '等待审批', state_status: 'paused' }),
  session({ id: 'draft', title: '草稿会话', draft: '未发送内容' }),
  session({ id: 'pinned', title: '置顶会话', pinned: 1 }),
  session({ id: 'failed', title: '失败会话', last_turn_status: 'error' }),
  session({ id: 'idle', title: '普通会话' }),
  session({
    id: 'cached-message',
    title: '缓存消息会话',
    messages_json: JSON.stringify([
      { id: 'm1', role: 'user', content: [{ type: 'text', text: '检查登录重试逻辑' }] },
      { id: 'm2', role: 'assistant', content: '已定位边界条件' },
    ]),
  }),
];

describe('filterSessionsForList', () => {
  it('未选择筛选时返回全部', () => {
    expect(filterSessionsForList(SESSIONS, { search: '', filter: null })).toHaveLength(7);
  });

  it('进行中同时包含 running 与 paused', () => {
    expect(
      filterSessionsForList(SESSIONS, { search: '', filter: 'active' }).map((s) => s.id),
    ).toEqual(['running', 'paused']);
  });

  it('草稿、置顶与失败按真实字段过滤', () => {
    expect(
      filterSessionsForList(SESSIONS, { search: '', filter: 'draft' }).map((s) => s.id),
    ).toEqual(['draft']);
    expect(
      filterSessionsForList(SESSIONS, { search: '', filter: 'pinned' }).map((s) => s.id),
    ).toEqual(['pinned']);
    expect(
      filterSessionsForList(SESSIONS, { search: '', filter: 'failed' }).map((s) => s.id),
    ).toEqual(['failed']);
  });

  it('搜索优先并忽略筛选', () => {
    expect(
      filterSessionsForList(SESSIONS, { search: '置顶', filter: 'active' }).map((s) => s.id),
    ).toEqual(['pinned']);
    expect(
      filterSessionsForList(SESSIONS, { search: ' 草稿 ', filter: null }).map((s) => s.id),
    ).toEqual(['draft']);
  });

  it('搜索覆盖草稿与已缓存消息正文，不把 JSON 字段名当命中', () => {
    expect(
      filterSessionsForList(SESSIONS, { search: '未发送', filter: null }).map((s) => s.id),
    ).toEqual(['draft']);
    expect(
      filterSessionsForList(SESSIONS, { search: '重试逻辑', filter: null }).map((s) => s.id),
    ).toEqual(['cached-message']);
    expect(
      filterSessionsForList(SESSIONS, { search: 'content', filter: null }).map((s) => s.id),
    ).toEqual([]);
  });

  it('提取消息文本遇到非法 JSON 安全回落', () => {
    expect(extractLocalSessionMessageText('not-json')).toBe('');
    expect(extractLocalSessionMessageText('[]')).toBe('');
    expect(extractLocalSessionMessageText('{"a":1}')).toBe('');
  });
});

describe('resolveSessionStatusBadge', () => {
  it('运行中 / 等待处理 / 上次失败 / 草稿 / 空闲按真实字段区分', () => {
    expect(resolveSessionStatusBadge(session({ id: 'r', state_status: 'running' }))).toEqual({
      tone: 'running',
    });
    expect(resolveSessionStatusBadge(session({ id: 'p', state_status: 'paused' }))).toEqual({
      tone: 'warning',
      label: '等待处理',
    });
    expect(resolveSessionStatusBadge(session({ id: 'd', draft: '未发送' }))).toEqual({
      tone: 'draft',
      label: '草稿',
    });
    expect(resolveSessionStatusBadge(session({ id: 'f', last_turn_status: 'error' }))).toEqual({
      tone: 'danger',
      label: '上次失败',
    });
    expect(resolveSessionStatusBadge(session({ id: 'i' }))).toEqual({
      tone: 'muted',
      label: '空闲',
    });
  });

  it('纯空白草稿不算草稿，失败优先于草稿展示', () => {
    expect(resolveSessionStatusBadge(session({ id: 'ws', draft: '   ' }))).toEqual({
      tone: 'muted',
      label: '空闲',
    });
    expect(
      resolveSessionStatusBadge(
        session({ id: 'fe', draft: '还有草稿', last_turn_status: 'error' }),
      ),
    ).toEqual({ tone: 'danger', label: '上次失败' });
  });
});
