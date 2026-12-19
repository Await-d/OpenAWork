export interface PendingChatAttachment {
  artifactId: string;
  mimeType?: string;
  name: string;
  sizeBytes: number;
  type: 'image' | 'audio' | 'file';
}

interface PendingAttachmentsState {
  items: PendingChatAttachment[];
  sessionId: string;
}

let pending: PendingAttachmentsState | null = null;

export function setPendingChatAttachments(sessionId: string, items: PendingChatAttachment[]): void {
  pending = items.length > 0 ? { sessionId, items: [...items] } : null;
}

/** 只在目标会话匹配时消费，避免把附件误加到另一个会话。 */
export function takePendingChatAttachments(sessionId: string): PendingChatAttachment[] {
  if (!pending || pending.sessionId !== sessionId) {
    return [];
  }
  const items = pending.items;
  pending = null;
  return items;
}

export function clearPendingChatAttachments(): void {
  pending = null;
}
