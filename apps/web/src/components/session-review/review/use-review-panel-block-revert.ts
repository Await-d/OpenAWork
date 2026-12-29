import { useState } from 'react';
import type { DiffChangeBlock } from '@openAwork/shared-ui';
import { createSessionsClient } from '@openAwork/web-client';
import type { SessionFileContentRevertInput } from '@openAwork/web-client';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { buildRevertedFileContent } from './review-panel-block-revert.js';
import type { ReviewPanelFileGroup } from './review-panel-file-groups.js';
import { isReviewPanelConflictError } from './review-panel-model.js';

/**
 * 正在回滚的块。
 *
 * **必须带文件名**：`blockId` 只是「这个文件里的第 N 处变更」（`block:0` / `block:1`），
 * 两个不同文件都会有 `block:0`。只按 blockId 判 pending 会让另一个文件的同号块
 * 同时显示「回滚中…」，用户以为它在处理自己没点的那一处。
 */
export interface ReviewPanelBlockRevertTarget {
  readonly blockId: string;
  readonly file: string;
}

export interface UseReviewPanelBlockRevertInput {
  readonly gatewayUrl: string;
  readonly onRefetch: () => void;
  /** 块级回滚的实现；缺省走会话 owner 端点（Chat / Team owner）。 */
  readonly revertFileContent?: ReviewPanelRevertFileContent;
  readonly sessionId: string | null;
  readonly token: string | null;
}

/** 回滚一个变更块的实现（共享会话的 `operate` 权限走 shared 端点）。 */
export type ReviewPanelRevertFileContent = (
  token: string,
  sessionId: string,
  input: SessionFileContentRevertInput,
) => Promise<unknown>;

export interface UseReviewPanelBlockRevertResult {
  readonly pendingTarget: ReviewPanelBlockRevertTarget | null;
  readonly revertBlock: (group: ReviewPanelFileGroup, block: DiffChangeBlock) => void;
}

/**
 * 审查面板的「回滚此块」。
 *
 * 与整文件拒绝的区别：这里只把选中的变更块换回 before 版本，**不写审查决定**——
 * 文件相对会话开始仍然有变更，只是用户手工改回了其中一处。
 *
 * 目标内容在前端合成（见 `buildRevertedFileContent`），网关只做「当前磁盘是否仍是
 * 我看到的那一版」这道门。因此请求带的是该文件**最新一条记录**的 requestId，
 * 它同时定位了 workspace root 与内容基线。
 */
export function useReviewPanelBlockRevert({
  gatewayUrl,
  onRefetch,
  revertFileContent,
  sessionId,
  token,
}: UseReviewPanelBlockRevertInput): UseReviewPanelBlockRevertResult {
  const [pendingTarget, setPendingTarget] = useState<ReviewPanelBlockRevertTarget | null>(null);

  async function runRevert(group: ReviewPanelFileGroup, block: DiffChangeBlock): Promise<void> {
    const latestEntry = group.entries.at(-1);
    const requestId = latestEntry?.requestId;
    if (!token || !sessionId || !requestId) {
      toast('会话上下文缺失，无法回滚该变更块。', 'warning');
      return;
    }

    const nextContent = buildRevertedFileContent({
      afterText: group.merged.after ?? '',
      beforeText: group.merged.before ?? '',
      blockIds: [block.id],
    });
    if (nextContent === null) {
      toast('这一块没有可回滚的改动。', 'info');
      return;
    }

    setPendingTarget({ blockId: block.id, file: group.file });
    try {
      const revert =
        revertFileContent ??
        ((revertToken, revertSessionId, revertInput) =>
          createSessionsClient(gatewayUrl).revertFileContent(
            revertToken,
            revertSessionId,
            revertInput,
          ));
      const sourceSessionId =
        latestEntry.sessionId && latestEntry.sessionId !== sessionId
          ? latestEntry.sessionId
          : undefined;
      await revert(token, sessionId, {
        blockIds: [block.id],
        filePath: group.file,
        nextContent,
        requestId,
        ...(sourceSessionId ? { sourceSessionId } : {}),
      });
      toast(`已回滚 ${group.file} 中的一处变更。`, 'success');
      onRefetch();
    } catch (error) {
      // 409 是内容门拦下的（agent / 编辑器改过这个文件），必须让用户知道要刷新，
      // 而不是笼统报「回滚失败」——否则他会反复点同一块。
      toast(
        isReviewPanelConflictError(error)
          ? `文件内容已变化，请刷新后重试：${group.file}`
          : `回滚失败：${group.file}`,
        isReviewPanelConflictError(error) ? 'warning' : 'error',
      );
    } finally {
      setPendingTarget(null);
    }
  }

  return {
    pendingTarget,
    revertBlock: (group, block) => {
      void runRevert(group, block);
    },
  };
}
