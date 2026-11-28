/**
 * useWorkspaceGroupPathEdit — 侧栏「编辑工作区路径」的交互控制器。
 *
 * 交互分两段（与「删除工作区」一样，把状态机收在一处，避免每个入口各写一套）：
 *  1. `beginWorkspacePathEdit(target)`：进入「选目录」阶段，调用方据此打开工作区选择器；
 *  2. `pickWorkspacePath(nextPath)`：用户选定新目录——组内有会话时先进入确认弹窗
 *     （`pendingPathEdit`），无会话时直接执行（只改登记，没必要为 0 个会话弹窗）。
 *
 * 三条不变量：
 *  - **先迁会话、后改登记**：只有 `failedCount === 0` 才替换 `savedWorkspaces`；
 *    否则登记仍指向旧路径，与未迁移的会话保持一致（语义见 `workspace-group-path-edit.ts`）。
 *  - **幂等提交锁**：确认按钮连点、或两个入口同时触发，只能发出一次迁移。
 *  - **别名随路径走**：仅在全部成功时搬运，失败时旧别名留在旧路径（与登记一致）。
 *
 * 为什么迁移本身不在这个 hook 里用 try/finally：React Compiler 1.0.0 不支持
 * `try/finally`，写在 hook 里会让整个 hook 脱靶。收尾逻辑走模块级的
 * `runWorkspacePathEditOnce`。
 */

import { useCallback, useRef, useState } from 'react';
import { toast } from '../../common/feedback/ToastNotification.js';
import type { WorkspaceIdentity } from '../../../utils/session/session-grouping.js';
import {
  editWorkspaceGroupSessions,
  formatWorkspaceGroupPathEditNotice,
  moveWorkspaceAlias,
  runWorkspacePathEditOnce,
  type WorkspaceGroupPathEditTarget,
} from './workspace-group-path-edit.js';

/** 选好新路径、等待用户确认的一次编辑（仅当组内有会话时出现）。 */
export interface PendingWorkspacePathEdit {
  target: WorkspaceGroupPathEditTarget;
  nextPath: string;
}

export interface UseWorkspaceGroupPathEditParams {
  /**
   * 迁移单个会话到新路径，返回是否成功（含「本来就在新路径」）。
   *
   * 调用方按组类型分流：本地组走 `PATCH /sessions/:id/workspace`（force=true，服务端
   * 会校验本地路径 + 写 warp 审计），SSH 组走 `PATCH /sessions/:id`（远端路径不受
   * 本地 roots 校验约束）。
   */
  migrateSession: (
    sessionId: string,
    target: WorkspaceGroupPathEditTarget,
    nextPath: string,
  ) => Promise<boolean>;
  /** 把「已保存工作区」的登记身份从旧路径换到新路径（全部会话迁移成功后才调用）。 */
  replaceWorkspace: (from: WorkspaceIdentity, to: WorkspaceIdentity) => void;
  /** 迁移结束后刷新会话列表 / 运行时快照；失败也要调（部分成功的会话已经换了工作区）。 */
  onCompleted?: () => void;
}

export function useWorkspaceGroupPathEdit({
  migrateSession,
  replaceWorkspace,
  onCompleted,
}: UseWorkspaceGroupPathEditParams) {
  /** 正在等待选择新路径的目标；`null` 表示选择器不该为「编辑」而打开。 */
  const [pathEditTarget, setPathEditTarget] = useState<WorkspaceGroupPathEditTarget | null>(null);
  /**
   * 与 state 同源的一次性目标。
   *
   * 选择器在「选完目录」时读取它（`pickWorkspacePath`）——必须走 ref 而不是 state：
   * 该回调由弹窗组件在 `await validatePath` 之后触发，闭包里的 state 可能是旧值；
   * 而 ref 是同步真相，且「取用即清空」不会让下一次普通选目录被误判成编辑。
   */
  const pathEditTargetRef = useRef<WorkspaceGroupPathEditTarget | null>(null);
  /** 已选好路径、等待确认的编辑。 */
  const [pendingPathEdit, setPendingPathEdit] = useState<PendingWorkspacePathEdit | null>(null);
  const [editingGroupKeys, setEditingGroupKeys] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  /** 与 `editingGroupKeys` 同源的同步真相：回调里判重入不能依赖 state 的提交时机。 */
  const editingGroupKeysRef = useRef(new Set<string>());
  /** 确认按钮的提交锁：避免同一次确认被重复触发。 */
  const submitLockRef = useRef(false);

  const isWorkspaceGroupPathEditing = useCallback(
    (groupKey: string) => editingGroupKeys.has(groupKey),
    [editingGroupKeys],
  );

  const beginWorkspacePathEdit = useCallback((target: WorkspaceGroupPathEditTarget) => {
    if (editingGroupKeysRef.current.has(target.groupKey)) {
      return;
    }
    setPendingPathEdit(null);
    pathEditTargetRef.current = target;
    setPathEditTarget(target);
  }, []);

  /**
   * 放弃「待选目标」（选择器被关闭 / 取消）。
   *
   * **只清待选目标，不动已进入确认弹窗的编辑**：本回调由 picker 的 onDismiss 触发，
   * 而 onDismiss 在「选择成功 → 进入确认弹窗 → 关闭 picker」这条路径上也会执行；
   * 一并清空会让确认弹窗刚出现就消失。提交中不允许中断。
   */
  const cancelWorkspacePathEdit = useCallback(() => {
    if (submitLockRef.current) {
      return;
    }
    pathEditTargetRef.current = null;
    setPathEditTarget(null);
  }, []);

  const runEdit = useCallback(
    (input: PendingWorkspacePathEdit) => {
      const { target, nextPath } = input;
      if (submitLockRef.current || editingGroupKeysRef.current.has(target.groupKey)) {
        return;
      }

      submitLockRef.current = true;
      editingGroupKeysRef.current.add(target.groupKey);
      setEditingGroupKeys((previous) => {
        const next = new Set(previous);
        next.add(target.groupKey);
        return next;
      });

      void runWorkspacePathEditOnce({
        onFinally: () => {
          submitLockRef.current = false;
          editingGroupKeysRef.current.delete(target.groupKey);
          setEditingGroupKeys((previous) => {
            if (!previous.has(target.groupKey)) {
              return previous;
            }
            const next = new Set(previous);
            next.delete(target.groupKey);
            return next;
          });
          setPendingPathEdit((current) =>
            current && current.target.groupKey === target.groupKey ? null : current,
          );
        },
        run: async () => {
          const outcome = await editWorkspaceGroupSessions(target, (sessionId) =>
            migrateSession(sessionId, target, nextPath),
          );

          // 部分失败**不改登记**：旧路径分组必须继续承载未迁移的会话。
          if (outcome.failedCount === 0) {
            replaceWorkspace(
              {
                workspacePath: target.workspacePath,
                sshConnectionId: target.sshConnectionId,
              },
              {
                workspacePath: nextPath,
                sshConnectionId: target.sshConnectionId,
              },
            );
            moveWorkspaceAlias({
              fromPath: target.workspacePath,
              fromConnectionId: target.sshConnectionId,
              toPath: nextPath,
              toConnectionId: target.sshConnectionId,
            });
          }

          const notice = formatWorkspaceGroupPathEditNotice(target, nextPath, outcome);
          toast(notice.message, notice.tone, notice.durationMs);
          onCompleted?.();
        },
      }).catch((error: unknown) => {
        console.warn('编辑工作区路径失败', error);
        toast('编辑工作区路径失败，请稍后重试', 'error', 4200);
        onCompleted?.();
      });
    },
    [migrateSession, onCompleted, replaceWorkspace],
  );

  /**
   * 用户选定了新目录。
   *
   * 校验三条边界：路径为空 / 与当前路径相同 → 直接放弃（不弹确认、不发请求）；
   * 组内无会话 → 直接执行（只改登记）。
   */
  const pickWorkspacePath = useCallback(
    (nextPath: string): void => {
      const normalizedPath = nextPath.trim();
      if (!normalizedPath) {
        return;
      }
      const target = pathEditTargetRef.current;
      if (!target) {
        // 选择器不是为「编辑」打开的：按普通选目录处理，绝不动会话。
        return;
      }
      // 取用即清空：下一次普通选目录（或另一次编辑）不会沿用这次的目标。
      pathEditTargetRef.current = null;
      setPathEditTarget(null);
      if (normalizedPath === target.workspacePath) {
        toast('新路径与当前工作区路径相同，未做修改', 'warning');
        return;
      }

      const edit: PendingWorkspacePathEdit = { target, nextPath: normalizedPath };
      if (target.sessionIds.length === 0) {
        runEdit(edit);
        return;
      }
      setPendingPathEdit(edit);
    },
    [runEdit],
  );

  const confirmWorkspacePathEdit = useCallback(() => {
    if (!pendingPathEdit) {
      return;
    }
    runEdit(pendingPathEdit);
  }, [pendingPathEdit, runEdit]);

  const cancelPendingWorkspacePathEdit = useCallback(() => {
    if (submitLockRef.current) {
      return;
    }
    setPendingPathEdit(null);
  }, []);

  return {
    /** 等待选择新路径的目标；调用方据此决定 picker 是否以「编辑」模式打开。 */
    pendingWorkspacePathEditTarget: pathEditTarget,
    /** 选好路径、等待确认的编辑；`null` 表示确认弹窗未打开。 */
    pendingWorkspacePathEdit: pendingPathEdit,
    /** 该分组是否正在迁移（用于禁用菜单项 / 弹窗按钮）。 */
    isWorkspaceGroupPathEditing,
    beginWorkspacePathEdit,
    cancelWorkspacePathEdit,
    pickWorkspacePath,
    confirmWorkspacePathEdit,
    cancelPendingWorkspacePathEdit,
  };
}
