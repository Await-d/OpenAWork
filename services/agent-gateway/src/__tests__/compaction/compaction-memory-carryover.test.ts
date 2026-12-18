import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import { buildCompactionMarkerContent } from '../../compaction/compaction-marker.js';
import { buildDurableCompactionSummary } from '../../session/session-message-store.js';

function textMessage(id: string, role: 'user' | 'assistant', text: string): Message {
  return { id, role, content: [{ type: 'text', text }], createdAt: 1 };
}

function markerMessage(input: {
  readonly omittedMessages: number;
  readonly persistedMemory: unknown;
  readonly signature: string;
  readonly summary: string;
  readonly tailStartMessageId: string;
}): Message {
  const marker = buildCompactionMarkerContent({
    ...input,
    source: 'openAwork',
    markerType: 'compaction_marker',
    trigger: 'automatic',
  });
  return {
    id: `marker-${input.signature}`,
    role: 'assistant',
    clientRequestId: marker.clientRequestId,
    content: marker.content,
    createdAt: 2,
  };
}

describe('compaction memory carryover across active-history compaction', () => {
  it('keeps accumulated memory when coveredUntilMessageId was filtered out by the active boundary', () => {
    const first = buildDurableCompactionSummary({
      messages: [
        textMessage('m1', 'user', '第一轮目标'),
        textMessage('m2', 'assistant', '第一轮进展'),
      ],
      recentMessagesKept: 1,
      trigger: 'automatic',
    });
    expect(first).not.toBeNull();
    if (!first) return;

    const marker = markerMessage({
      omittedMessages: first.totalRepresentedMessages,
      persistedMemory: first.persistedMemory,
      signature: first.signature,
      summary: first.structuredSummary,
      tailStartMessageId: 'm3',
    });
    // 活跃历史：m1/m2 已被裁掉，coveredUntilMessageId = m2 不再出现。
    const second = buildDurableCompactionSummary({
      existingMemory: first.persistedMemory,
      messages: [
        marker,
        textMessage('m3', 'user', '第二轮目标'),
        textMessage('m4', 'assistant', '第二轮进展'),
      ],
      recentMessagesKept: 1,
      trigger: 'automatic',
    });

    expect(second).not.toBeNull();
    if (!second) return;
    expect(second.persistedMemory.coveredUntilMessageId).toBe('m4');
    expect(second.persistedMemory.compactionCount).toBe(2);
    expect(second.persistedMemory.summarizedMessages).toBe(4);
    expect(second.persistedMemory.userGoals).toEqual(['第一轮目标', '第二轮目标']);
    expect(second.persistedMemory.assistantProgress).toEqual(['第一轮进展', '第二轮进展']);
    expect(second.newlySummarizedMessages).toBe(2);
  });

  it('resets memory when coveredUntilMessageId is missing and no matching marker exists', () => {
    const first = buildDurableCompactionSummary({
      messages: [textMessage('m1', 'user', '旧目标'), textMessage('m2', 'assistant', '旧进展')],
      recentMessagesKept: 1,
      trigger: 'automatic',
    });
    expect(first).not.toBeNull();
    if (!first) return;

    const second = buildDurableCompactionSummary({
      existingMemory: first.persistedMemory,
      messages: [textMessage('m3', 'user', '新目标'), textMessage('m4', 'assistant', '新进展')],
      recentMessagesKept: 1,
      trigger: 'automatic',
    });

    expect(second).not.toBeNull();
    if (!second) return;
    expect(second.persistedMemory.coveredUntilMessageId).toBe('m4');
    expect(second.persistedMemory.compactionCount).toBe(1);
    expect(second.persistedMemory.summarizedMessages).toBe(2);
    expect(second.persistedMemory.userGoals).toEqual(['新目标']);
    expect(second.persistedMemory.assistantProgress).toEqual(['新进展']);
  });
});
