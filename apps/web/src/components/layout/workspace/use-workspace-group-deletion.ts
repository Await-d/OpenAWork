/**
 * useWorkspaceGroupDeletion — 侧栏「删除工作区（含其下会话）」的交互控制器。
 *
 * 把三件事收在一处，避免每个入口各写一套：
 *  1. 确认弹窗的状态（`pendingDeletion`）与「删除中」标记；
 *  2. **幂等提交锁**：确认按钮点两下、或回车重复触发，只能发出一次删除；
 *  3. 「全部成功才摘工作区」的收尾顺序（语义见 `workspace-group-deletion.ts`）。
 *
 * 为什么删除本身不在这个 hook 里用 try/finally：React Compiler 1.0.0 不支持
 * `try/finally`，写在 hook 里会让整个 hook 脱靶（连带调用方一起失去优化）。
 * 收尾逻辑走模块级的 `runWorkspaceDeletionOnce`。
 */

import { useCallback, useRef, useState } from 'react';
import { toast } from '../../common/feedback/ToastNotification.js';
import {
  deleteWorkspaceGroupSessions,
  formatWorkspaceGroupDeletionNotice,
  runWorkspaceDeletionOnce,
  type WorkspaceGroupDeletionTarget,
} from './workspace-group-deletion.js';

export interface UseWorkspaceGroupDeletionParams {
  /**
   * 删除单个会话，返回是否成功（含「本来就不存在」）。
   *
   * 调用方应传**静默**版本（`suppressToast`）：批量删除逐条弹 toast 会刷满屏幕，
   * 结果统一由本 hook 汇总成一条。
   */
  deleteSession: (sessionId: string) => Promise<boolean>;
  /** 把工作区从「已保存工作区」里摘掉；仅在全部会话删除成功后才调用。 */
  removeWorkspace: (identity: { workspacePath: string; sshConnectionId: string | null }) => void;
}

export function useWorkspaceGroupDeletion({
  deleteSession,
  removeWorkspace,
}: UseWorkspaceGroupDeletionParams) {
  const [pendingDeletion, setPendingDeletion] = useState<WorkspaceGroupDeletionTarget | null>(null);
  const [deletingGroupKeys, setDeletingGroupKeys] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  /** 与 `deletingGroupKeys` 同源的同步真相：回调里判重入不能依赖 state 的提交时机。 */
  const deletingGroupKeysRef = useRef(new Set<string>());
  /** 确认按钮的提交锁：避免同一次确认被重复触发。 */
  const submitLockRef = useRef(false);

  const isWorkspaceGroupDeleting = useCallback(
    (groupKey: string) => deletingGroupKeys.has(groupKey),
    [deletingGroupKeys],
  );

  const requestWorkspaceGroupDeletion = useCallback((target: WorkspaceGroupDeletionTarget) => {
    setPendingDeletion(target);
  }, []);

  const cancelWorkspaceGroupDeletion = useCallback(() => {
    if (submitLockRef.current) {
      return;
    }
    setPendingDeletion((current) => {
      if (current && deletingGroupKeysRef.current.has(current.groupKey)) {
        return current;
      }
      return null;
    });
  }, []);

  const confirmWorkspaceGroupDeletion = useCallback(() => {
    if (!pendingDeletion) {
      return;
    }
    if (submitLockRef.current || deletingGroupKeysRef.current.has(pendingDeletion.groupKey)) {
      return;
    }

    const target = pendingDeletion;
    // `void` 出去之前先占位：后续 await 期间的重入请求会被上面的两条判定挡掉。
    submitLockRef.current = true;
    deletingGroupKeysRef.current.add(target.groupKey);
    setDeletingGroupKeys((previous) => {
      const next = new Set(previous);
      next.add(target.groupKey);
      return next;
    });

    void runWorkspaceDeletionOnce({
      onFinally: () => {
        submitLockRef.current = false;
        deletingGroupKeysRef.current.delete(target.groupKey);
        setDeletingGroupKeys((previous) => {
          if (!previous.has(target.groupKey)) {
            return previous;
          }
          const next = new Set(previous);
          next.delete(target.groupKey);
          return next;
        });
        setPendingDeletion((current) =>
          current && current.groupKey === target.groupKey ? null : current,
        );
      },
      run: async () => {
        const outcome = await deleteWorkspaceGroupSessions(target, deleteSession);
        // 部分失败时**不摘工作区**：会话还在，摘掉只会留下一个「删不干净」的孤儿分组。
        if (outcome.failedCount === 0 && target.workspacePath) {
          removeWorkspace({
            workspacePath: target.workspacePath,
            sshConnectionId: target.sshConnectionId,
          });
        }
        const notice = formatWorkspaceGroupDeletionNotice(target, outcome);
        toast(notice.message, notice.tone, notice.durationMs);
      },
    }).catch((error: unknown) => {
      console.warn('删除工作区失败', error);
      toast('删除工作区失败，请稍后重试', 'error', 4200);
    });
  }, [deleteSession, pendingDeletion, removeWorkspace]);

  return {
    /** 当前等待确认的删除目标；`null` 表示确认弹窗未打开。 */
    pendingWorkspaceDeletion: pendingDeletion,
    /** 该分组是否正在删除（用于禁用菜单项 / 弹窗按钮）。 */
    isWorkspaceGroupDeleting,
    requestWorkspaceGroupDeletion,
    cancelWorkspaceGroupDeletion,
    confirmWorkspaceGroupDeletion,
  };
}
