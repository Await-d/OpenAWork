import type { LocalSession } from '../db/session-store';

export type SessionFilterKey = 'active' | 'draft' | 'pinned' | 'failed';

export interface SessionFilterInput {
  search: string;
  filter: SessionFilterKey | null;
}

function contentToSearchText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      const record = part as Record<string, unknown>;
      if (typeof record['text'] === 'string') return record['text'];
      if (typeof record['content'] === 'string') return record['content'];
      return '';
    })
    .filter((part) => part.length > 0)
    .join(' ');
}

/** 提取本地缓存消息的可搜索文本（仅正文，不把 JSON 字段名当命中）。 */
export function extractLocalSessionMessageText(messagesJson: string): string {
  if (!messagesJson.trim().startsWith('[')) return '';
  try {
    const parsed = JSON.parse(messagesJson) as unknown;
    if (!Array.isArray(parsed)) return '';
    return parsed
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return '';
        const record = entry as Record<string, unknown>;
        return contentToSearchText(record['content']);
      })
      .filter((part) => part.length > 0)
      .join('\n');
  } catch {
    return '';
  }
}

function matchesLocalSessionSearch(session: LocalSession, query: string): boolean {
  if ((session.title ?? '').toLowerCase().includes(query)) return true;
  if (session.draft.toLowerCase().includes(query)) return true;
  return extractLocalSessionMessageText(session.messages_json).toLowerCase().includes(query);
}

/**
 * 会话列表筛选的纯逻辑。
 *
 * 搜索优先且忽略筛选（与 Web 侧栏「搜索态关闭时间窗口」同一取舍）：
 * 搜索时还套着 Chip 会让「明明有这条却搜不到」。本地先匹配标题 / 草稿 /
 * 已缓存消息，远端历史消息由 `/sessions/search` 补足。
 */
export function filterSessionsForList(
  sessions: LocalSession[],
  input: SessionFilterInput,
): LocalSession[] {
  const query = input.search.trim().toLowerCase();
  if (query.length > 0) {
    return sessions.filter((session) => matchesLocalSessionSearch(session, query));
  }
  if (input.filter === 'active') {
    // 等审批 / 等回答（paused）也算「进行中」——它既不空闲，也需要用户注意。
    return sessions.filter(
      (session) => session.state_status === 'running' || session.state_status === 'paused',
    );
  }
  if (input.filter === 'draft') {
    return sessions.filter((session) => session.draft.trim().length > 0);
  }
  if (input.filter === 'pinned') {
    return sessions.filter((session) => Boolean(session.pinned));
  }
  if (input.filter === 'failed') {
    return sessions.filter((session) => session.last_turn_status === 'error');
  }
  return sessions;
}

export interface SessionStatusBadge {
  label?: string;
  tone: 'running' | 'warning' | 'draft' | 'muted' | 'danger';
}

/**
 * 会话卡片状态徽标：与网关 `state_status` / `last_turn_status` 同口径。
 *
 * - `running` → 运行中；
 * - `paused` → 等审批 / 等回答（warning 色，自定义文案）；
 * - `last_turn_status === 'error'` → 上次失败（danger 色，直到打开会话 ack）；
 * - 本地有草稿 → 草稿；
 * - 其余空闲不抢眼，给 `muted` 让卡片保留「空闲」语义。
 */
export function resolveSessionStatusBadge(
  session: Pick<LocalSession, 'state_status' | 'draft' | 'last_turn_status'>,
): SessionStatusBadge {
  if (session.state_status === 'running') return { tone: 'running' };
  if (session.state_status === 'paused') return { tone: 'warning', label: '等待处理' };
  if (session.last_turn_status === 'error') return { tone: 'danger', label: '上次失败' };
  if (session.draft.trim().length > 0) return { tone: 'draft', label: '草稿' };
  return { tone: 'muted', label: '空闲' };
}
