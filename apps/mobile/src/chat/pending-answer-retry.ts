import type { InputImageContent } from '@openAwork/shared';
import type { MobileInputImage } from './chat-message-content';

export interface PendingAnswerRetry {
  displayMessage: string;
  inputParts?: InputImageContent[];
  maxTokens?: number;
  model?: string;
  requestMessage: string;
  sessionId: string;
  temperature?: number;
  userContent: string;
  userInputImages?: MobileInputImage[];
}

let pending: PendingAnswerRetry | null = null;

export function setPendingAnswerRetry(input: PendingAnswerRetry): void {
  pending = { ...input };
}

/** 只在目标会话匹配时消费，避免把重试请求发到另一个会话。 */
export function takePendingAnswerRetry(sessionId: string): PendingAnswerRetry | null {
  if (!pending || pending.sessionId !== sessionId) {
    return null;
  }
  const value = pending;
  pending = null;
  return value;
}

export function clearPendingAnswerRetry(): void {
  pending = null;
}
