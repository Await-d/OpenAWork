import type { SessionReviewCommentView } from '@openAwork/web-client';
import { buildReviewCommentMessage } from './review-comment-message.js';

export interface SendReviewCommentsInput {
  readonly comments: readonly SessionReviewCommentView[];
  /** 把合成后的正文写入会话（composer queue / steam 由调用方决定）。 */
  readonly enqueue: (text: string) => Promise<void>;
  /** 发送成功后标记这些评论已送达。 */
  readonly markSent: (commentIds: string[]) => Promise<number>;
}

/**
 * 发送未解决的审查意见到会话。
 *
 * 顺序固定为「先 enqueue、后 markSent」：反过来的话，enqueue 失败会让评论
 * 被标成已发送，用户以为意见已送达而 agent 什么也没收到。两条都成功才返回数量；
 * 任一步抛错由调用方展示，评论保持原状态（`sentAt` 仍为空）以便重试。
 */
export async function sendReviewComments(input: SendReviewCommentsInput): Promise<number> {
  const openComments = input.comments.filter((comment) => comment.status === 'open');
  if (openComments.length === 0) {
    return 0;
  }
  const text = buildReviewCommentMessage(openComments);
  if (text.length === 0) {
    return 0;
  }

  await input.enqueue(text);
  await input.markSent(openComments.map((comment) => comment.id));
  return openComments.length;
}
