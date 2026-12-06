import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import {
  mergePersistedCompactionMemory,
  renderPersistedCompactionMemory,
} from '../../compaction/compaction-metadata.js';
import { buildCompactionSummaryFields } from '../../session/session-message-store.js';

function textMessage(id: string, role: 'user' | 'assistant', text: string): Message {
  return { id, role, content: [{ type: 'text', text }], createdAt: 1 };
}

describe('被折叠项的可回溯指针（D5）', () => {
  it('userGoals 超过上限时记录被折叠的 messageId', () => {
    const fields = buildCompactionSummaryFields([
      textMessage('u1', 'user', '目标一'),
      textMessage('u2', 'user', '目标二'),
      textMessage('u3', 'user', '目标三'),
      textMessage('u4', 'user', '目标四'),
      textMessage('u5', 'user', '目标五'),
    ]);

    // 保留最新的 3 条
    expect(fields.userGoals).toEqual(['目标三', '目标四', '目标五']);

    // 被折叠的两条留下指针，且从早到晚
    expect(fields.droppedRefs).toEqual([{ field: 'userGoals', messageIds: ['u1', 'u2'] }]);
  });

  it('assistantProgress 超过上限时同样留指针，且与 userGoals 分字段', () => {
    const fields = buildCompactionSummaryFields([
      textMessage('u1', 'user', '目标一'),
      textMessage('u2', 'user', '目标二'),
      textMessage('u3', 'user', '目标三'),
      textMessage('u4', 'user', '目标四'),
      textMessage('a1', 'assistant', '进展一'),
      textMessage('a2', 'assistant', '进展二'),
      textMessage('a3', 'assistant', '进展三'),
      textMessage('a4', 'assistant', '进展四'),
      textMessage('a5', 'assistant', '进展五'),
    ]);

    expect(fields.droppedRefs).toEqual([
      { field: 'userGoals', messageIds: ['u1'] },
      { field: 'assistantProgress', messageIds: ['a1'] },
    ]);
  });

  it('未超限时不产生 droppedRefs（不制造噪声）', () => {
    const fields = buildCompactionSummaryFields([
      textMessage('u1', 'user', '目标一'),
      textMessage('a1', 'assistant', '进展一'),
    ]);

    expect(fields.droppedRefs).toBeUndefined();
  });

  it('指针跨轮合并：去重、保序、有界', () => {
    const first = mergePersistedCompactionMemory(null, {
      coveredUntilMessageId: 'm10',
      fields: {
        userGoals: ['目标三'],
        assistantProgress: [],
        toolActivity: [],
        filesReferenced: [],
        droppedRefs: [{ field: 'userGoals', messageIds: ['u1', 'u2'] }],
      },
      newlySummarizedMessages: 10,
      trigger: 'automatic',
    });

    const second = mergePersistedCompactionMemory(first, {
      coveredUntilMessageId: 'm20',
      fields: {
        userGoals: ['目标四'],
        assistantProgress: [],
        toolActivity: [],
        filesReferenced: [],
        // 与上一轮重叠的 u2 不得重复
        droppedRefs: [{ field: 'userGoals', messageIds: ['u2', 'u3'] }],
      },
      newlySummarizedMessages: 10,
      trigger: 'automatic',
    });

    expect(second.droppedRefs).toEqual([{ field: 'userGoals', messageIds: ['u1', 'u2', 'u3'] }]);
  });

  it('渲染出的记忆正文带可回溯指针', () => {
    const memory = mergePersistedCompactionMemory(null, {
      coveredUntilMessageId: 'm10',
      fields: {
        userGoals: ['目标三'],
        assistantProgress: [],
        toolActivity: [],
        filesReferenced: [],
        droppedRefs: [{ field: 'userGoals', messageIds: ['u1', 'u2'] }],
      },
      newlySummarizedMessages: 10,
      trigger: 'automatic',
    });

    const rendered = renderPersistedCompactionMemory({
      memory,
      omittedMessages: 10,
      recentMessagesKept: 2,
      trigger: 'automatic',
    });

    expect(rendered).toContain('Folded items (retrievable by message id):');
    expect(rendered).toContain('- userGoals: u1, u2');
  });
});
