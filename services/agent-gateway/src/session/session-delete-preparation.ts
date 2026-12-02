/**
 * 会话删除前的**共享判定**：可删性（是否有阻塞项）与任务图根解析。
 *
 * 为什么单独成模块：删除会话有两条入口 —— 用户手动 `DELETE /sessions/:id`
 * （`routes/sessions.ts`）与后台自动清理（`session-auto-delete.ts`）。两条入口
 * 必须用**同一套**「什么情况下不允许删」的判据，否则自动清理会比手动删除更激进
 * （或更保守），而这种分叉不会在编译期暴露，只会在某个凌晨把正在跑的会话删掉。
 *
 * 本模块刻意只做纯判定 / 解析，**不执行删除**（删除仍是 `session-tree-delete.ts`
 * 的职责），也不直接读 routes 层的内存态：in-flight 判定由调用方以回调注入，
 * 避免 session 层反向依赖 routes 层。
 */

import { logGatewayWarn } from '../infra/gateway-logger.js';
import { resolveTaskGraphProjectRoot } from '../task/task-graph-root.js';
import { hasPendingSessionInteraction } from './session-runtime-state.js';
import { hasFreshSessionRuntimeThread } from './session-runtime-thread-store.js';

export type SessionDeletionBlockReason =
  'pendingInteraction' | 'runtimeThread' | 'state' | 'stream';

/** 判定阻塞项所需的最小会话投影。 */
export interface SessionDeletionCandidate {
  id: string;
  state_status: string;
}

/**
 * 从一批待删会话中找出**第一个**阻塞项；返回 `null` 表示整批可删。
 *
 * 四条判据的顺序与原手动删除路径一致（stream → runtimeThread → pendingInteraction
 * → state）：越靠前的判据越「实时」，先命中能给出更准确的 409 原因。
 *
 * `hasInFlightStream` 缺省视为「没有在飞流」——后台自动清理只处理 `updated_at`
 * 已超过保留期（天级）且 `state_status === 'idle'` 的会话，那一时刻存在起流窗口
 * 的概率可以忽略；手动删除必须显式传入真实判定。
 */
export function findSessionDeletionBlocker<Row extends SessionDeletionCandidate>(input: {
  hasInFlightStream?: (sessionId: string) => boolean;
  sessionsToDelete: ReadonlyArray<Row>;
  userId: string;
}): { reason: SessionDeletionBlockReason; session: Row } | null {
  const hasInFlightStream = input.hasInFlightStream ?? (() => false);
  for (const session of input.sessionsToDelete) {
    if (hasInFlightStream(session.id)) {
      return { reason: 'stream', session };
    }

    if (hasFreshSessionRuntimeThread({ sessionId: session.id, userId: input.userId })) {
      return { reason: 'runtimeThread', session };
    }

    if (hasPendingSessionInteraction(session.id)) {
      return { reason: 'pendingInteraction', session };
    }

    if (session.state_status !== 'idle') {
      return { reason: 'state', session };
    }
  }

  return null;
}

/**
 * 判定一个错误是否为「跨主机工作区不可访问」。
 *
 * `resolveTaskGraphProjectRoot` 内部调用 `assertWorkspacePathSupportedByCurrentHost`，
 * 主机不兼容时抛的是**裸 `Error`**（文案是前端稳定契约，见 workspace-paths.ts）。
 * 该裸 Error 一旦冒泡到全局 error-handler，会命中兜底分支被替换成
 * 「服务器内部错误。」，导致前端拿不到可判定的文案。
 */
export function isCrossHostWorkspaceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('无法访问') && message.includes('路径');
}

/**
 * 删除会话时的任务图根解析：跨主机不可访问时返回 null。
 *
 * 会话数据删除是本地 SQLite 操作，与任务图所在设备无关。若在此处抛错，一个绑定在
 * 别的设备工作区上的会话将**永远删不掉**（删除流程整体 500），因此降级为
 * 「任务图残留、交由 GC 处理」，不阻塞会话本体删除。
 */
export function resolveTaskGraphProjectRootForDelete(sessionId: string): string | null {
  try {
    return resolveTaskGraphProjectRoot(sessionId);
  } catch (error) {
    if (!isCrossHostWorkspaceError(error)) {
      throw error;
    }
    logGatewayWarn(
      `[sessions] 会话 ${sessionId} 的任务图位于其他设备的文件系统上，删除时跳过任务图清理：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}
