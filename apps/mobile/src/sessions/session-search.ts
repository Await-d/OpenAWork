import type { SessionSearchResult } from '@openAwork/web-client';

export interface SessionMessageSearchHit {
  id: string;
  messageId: string;
  role: string;
  sessionId: string;
  snippet: string;
  title: string;
  updatedAt: string;
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 归一化网关 `/sessions/search` 结果：补齐缺失标题/摘要、丢弃无会话 ID 的条目，
 * 并按「会话 + 消息」去重，避免重复渲染同一命中。
 */
export function mapSessionSearchResults(
  results: SessionSearchResult[] | null | undefined,
): SessionMessageSearchHit[] {
  if (!Array.isArray(results)) return [];
  const seen = new Set<string>();
  const hits: SessionMessageSearchHit[] = [];
  for (const result of results) {
    if (!result || typeof result !== 'object') continue;
    const sessionId = cleanText(result.sessionId);
    if (!sessionId) continue;
    const messageId = cleanText(result.messageId);
    const snippet = cleanText(result.snippet);
    const id = `${sessionId}:${messageId || snippet}`;
    if (seen.has(id)) continue;
    seen.add(id);
    hits.push({
      id,
      messageId,
      role: cleanText(result.role),
      sessionId,
      snippet: snippet || '匹配到会话消息',
      title: cleanText(result.title) || '未命名会话',
      updatedAt: cleanText(result.updatedAt),
    });
  }
  return hits;
}
