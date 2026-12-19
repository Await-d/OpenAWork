import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearPendingChatAttachments,
  setPendingChatAttachments,
  takePendingChatAttachments,
  type PendingChatAttachment,
} from './pending-attachments';

const ITEMS: PendingChatAttachment[] = [
  { artifactId: 'a-1', name: 'photo.png', sizeBytes: 10, type: 'image', mimeType: 'image/png' },
];

beforeEach(() => {
  clearPendingChatAttachments();
});

describe('pending chat attachments', () => {
  it('匹配会话时取出并消费一次', () => {
    setPendingChatAttachments('s-1', ITEMS);
    expect(takePendingChatAttachments('s-2')).toEqual([]);
    expect(takePendingChatAttachments('s-1')).toEqual(ITEMS);
    expect(takePendingChatAttachments('s-1')).toEqual([]);
  });

  it('空列表会清空旧待处理项', () => {
    setPendingChatAttachments('s-1', ITEMS);
    setPendingChatAttachments('s-1', []);
    expect(takePendingChatAttachments('s-1')).toEqual([]);
  });
});
