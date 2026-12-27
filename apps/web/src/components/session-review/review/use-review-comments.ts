import { useEffect, useMemo, useState } from 'react';
import {
  createReviewCommentsClient,
  type CreateSessionReviewCommentInput,
  type SessionReviewCommentView,
  type UpdateSessionReviewCommentInput,
} from '@openAwork/web-client';
import { getReviewPanelErrorMessage, isAbortError } from './review-panel-model.js';

export interface UseReviewCommentsInput {
  readonly enabled: boolean;
  readonly gatewayUrl: string;
  readonly revision?: number;
  readonly sessionId: string | null;
  readonly token: string | null;
}

export interface UseReviewCommentsResult {
  readonly comments: readonly SessionReviewCommentView[];
  readonly error: string | null;
  readonly loading: boolean;
  readonly mutating: boolean;
  readonly refetch: () => void;
  readonly createComment: (
    input: CreateSessionReviewCommentInput,
  ) => Promise<SessionReviewCommentView>;
  readonly updateComment: (
    commentId: string,
    input: UpdateSessionReviewCommentInput,
  ) => Promise<SessionReviewCommentView>;
  readonly deleteComment: (commentId: string) => Promise<void>;
  readonly markSent: (commentIds: readonly string[]) => Promise<number>;
}

/**
 * 审查评论面板的数据层。
 *
 * 列表随 `enabled` / `sessionId` / `revision` 重新拉取；增删改走本地状态回写，
 * 不额外刷新整份列表（避免评论操作触发整页 diff 重载）。会话切换时清空旧评论，
 * 防止上一个会话的评论短暂挂在新 diff 上。
 */
export function useReviewComments({
  enabled,
  gatewayUrl,
  revision = 0,
  sessionId,
  token,
}: UseReviewCommentsInput): UseReviewCommentsResult {
  const client = useMemo(() => createReviewCommentsClient(gatewayUrl), [gatewayUrl]);
  const [comments, setComments] = useState<SessionReviewCommentView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mutating, setMutating] = useState(false);
  const [refetchTick, setRefetchTick] = useState(0);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    if (!token || !sessionId) {
      setComments([]);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setComments([]);
    setLoading(true);
    setError(null);

    void client
      .list(token, sessionId, { signal: controller.signal })
      .then((nextComments) => {
        if (controller.signal.aborted) {
          return;
        }
        setComments(nextComments);
      })
      .catch((loadError: unknown) => {
        if (controller.signal.aborted || isAbortError(loadError)) {
          return;
        }
        setComments([]);
        setError(getReviewPanelErrorMessage(loadError));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [client, enabled, refetchTick, revision, sessionId, token]);

  async function runMutation<T>(run: () => Promise<T>): Promise<T> {
    setMutating(true);
    let result: T;
    try {
      result = await run();
    } catch (mutationError) {
      setMutating(false);
      throw mutationError;
    }
    setMutating(false);
    return result;
  }

  function requireContext(): { sessionId: string; token: string } {
    if (!token || !sessionId) {
      throw new Error('会话上下文缺失，无法操作审查评论。');
    }
    return { sessionId, token };
  }

  async function createComment(
    input: CreateSessionReviewCommentInput,
  ): Promise<SessionReviewCommentView> {
    return runMutation(async () => {
      const context = requireContext();
      const created = await client.create(context.token, context.sessionId, input);
      setComments((previous) => [...previous, created]);
      return created;
    });
  }

  async function updateComment(
    commentId: string,
    input: UpdateSessionReviewCommentInput,
  ): Promise<SessionReviewCommentView> {
    return runMutation(async () => {
      const context = requireContext();
      const updated = await client.update(context.token, context.sessionId, commentId, input);
      setComments((previous) =>
        previous.map((comment) => (comment.id === commentId ? updated : comment)),
      );
      return updated;
    });
  }

  async function deleteComment(commentId: string): Promise<void> {
    return runMutation(async () => {
      const context = requireContext();
      await client.remove(context.token, context.sessionId, commentId);
      setComments((previous) => previous.filter((comment) => comment.id !== commentId));
    });
  }

  async function markSent(commentIds: readonly string[]): Promise<number> {
    return runMutation(async () => {
      const context = requireContext();
      const updatedCount = await client.markSent(context.token, context.sessionId, commentIds);
      if (updatedCount > 0) {
        const sentAt = new Date().toISOString();
        const sentIds = new Set(commentIds);
        setComments((previous) =>
          previous.map((comment) => (sentIds.has(comment.id) ? { ...comment, sentAt } : comment)),
        );
      }
      return updatedCount;
    });
  }

  return {
    comments,
    createComment,
    deleteComment,
    error,
    loading,
    markSent,
    mutating,
    refetch: () => setRefetchTick((tick) => tick + 1),
    updateComment,
  };
}
