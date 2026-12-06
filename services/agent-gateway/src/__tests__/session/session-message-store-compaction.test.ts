import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import {
  COMPACTION_BOUNDARY_USER_TEXT,
  buildCompactionMarkerContent,
} from '../../compaction/compaction-marker.js';
import {
  buildPreparedUpstreamConversation,
  filterVisibleSessionMessages,
} from '../../session/session-message-store.js';

function textMessage(id: string, role: 'user' | 'assistant', text: string): Message {
  return {
    id,
    role,
    content: [{ type: 'text', text }],
    createdAt: Date.now(),
  };
}

function compactionMarker(
  id: string,
  summary: string,
  tailStartMessageId?: string,
  trigger: 'automatic' | 'manual' = 'manual',
): Message {
  const built = buildCompactionMarkerContent({
    source: 'openawork_internal',
    markerType: 'compaction_marker',
    summary,
    trigger,
    ...(tailStartMessageId ? { tailStartMessageId } : {}),
  });

  return {
    id,
    role: 'assistant',
    content: built.content,
    createdAt: Date.now(),
    clientRequestId: built.clientRequestId,
  };
}

describe('session message store compaction boundary', () => {
  it('在会话可见消息中裁掉压缩前历史并隐藏 marker 本身', () => {
    const visible = filterVisibleSessionMessages([
      textMessage('old-1', 'user', '旧历史 1'),
      textMessage('tail-1', 'user', '近期历史 1'),
      textMessage('tail-2', 'assistant', '近期回复 2'),
      compactionMarker('compact-1', '压缩摘要', 'tail-1'),
      textMessage('new-1', 'user', '压缩后的新问题'),
    ]);

    expect(visible.map((message) => message.id)).toEqual(['tail-1', 'tail-2', 'new-1']);
  });

  it('在旧 compaction 路径中保留 marker 对应的 tail 历史供下一轮压缩使用', () => {
    const prepared = buildPreparedUpstreamConversation(
      [
        textMessage('old-1', 'user', '旧历史 1'),
        textMessage('tail-1', 'user', '保留的近期历史'),
        textMessage('tail-2', 'assistant', '保留的近期回复'),
        compactionMarker('compact-1', '压缩摘要', 'tail-1'),
        textMessage('new-1', 'user', '压缩后的新问题'),
      ],
      { contextWindow: 1 },
    );

    expect(prepared.normalizedMessages).toEqual([
      { role: 'user', content: 'What did we do so far?' },
      { role: 'assistant', content: '压缩摘要' },
      { role: 'user', content: '保留的近期历史' },
      { role: 'assistant', content: '保留的近期回复' },
      { role: 'user', content: '压缩后的新问题' },
    ]);
  });

  /**
   * D4b：marker 投影与 fallback 头部注入**必须互斥**。
   *
   * 两者都产出「合成 user + assistant 摘要」一对：marker 走
   * `buildNormalizedConversationFromHistory`，fallback 走
   * `compactSummaryInjected && !hasMarkerInHistory` 的 unshift。
   * 互斥此前只靠 `summarySource === 'marker' | 'fallback'` 的枚举值维系，
   * 没有任何断言锁住——一旦 `resolveCompactionContext` 的判定改动（例如 marker
   * 存在但仍回退 summary），就会出现头部一份 + marker 一份的重复摘要，
   * 表现为上下文里同一段历史被讲两遍。
   */
  it('边界合成对在渲染结果中恰好出现一次（有 marker 时）', () => {
    const prepared = buildPreparedUpstreamConversation(
      [
        textMessage('old-1', 'user', '旧历史 1'),
        textMessage('tail-1', 'user', '保留的近期历史'),
        compactionMarker('compact-1', '压缩摘要', 'tail-1'),
        textMessage('new-1', 'user', '压缩后的新问题'),
      ],
      { contextWindow: 1 },
    );

    const boundaryPairs = prepared.normalizedMessages.filter(
      (message) => message.role === 'user' && message.content === COMPACTION_BOUNDARY_USER_TEXT,
    );
    expect(boundaryPairs).toHaveLength(1);
  });

  it('边界合成对不重复（无 marker、仅有 metadata 摘要时）', () => {
    const prepared = buildPreparedUpstreamConversation(
      [textMessage('old-1', 'user', '旧历史 1'), textMessage('new-1', 'user', '压缩后的新问题')],
      {
        contextWindow: 1,
        metadataJson: JSON.stringify({ lastCompactionLlmSummary: '回退摘要' }),
      },
    );

    const boundaryCount = prepared.normalizedMessages.filter(
      (message) => message.role === 'user' && message.content === COMPACTION_BOUNDARY_USER_TEXT,
    ).length;
    // 恰好 1：无 marker + 有 metadata 摘要 → 走 fallback 头部注入这一条路径。
    // 若判定改动导致它既 unshift 又投影，这里会变成 2。
    expect(boundaryCount).toBe(1);
  });
});
