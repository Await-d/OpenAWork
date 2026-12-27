/**
 * 工作区变更脏标记总线（in-process）
 * ────────────────────────────────
 *
 * 为什么需要它：`/workspace/git/*` 是**仓库真相**的唯一入口，但真相会在两种情况下变化 ——
 * 用户在面板里点了暂存 / 丢弃，以及**agent 在会话里直接写盘**。后者不经过任何 git 路由，
 * 面板只能靠 `REFRESH_INTERVAL_MS`（8s）轮询才知道「多了三个文件」。8s 不长，但它恰好
 * 覆盖了最危险的那条路径：列表陈旧 → 用户点「丢弃」→ 连带丢掉 agent 刚写的改动
 * （方案 R-04）。撤销窗口（T-15）只是事后补救，这里才是把窗口压到近零。
 *
 * 设计口径（与 `composer-queue-events-bus` / `session-state-events-bus` 同构）：
 *
 *  - 纯发布订阅，**不持久化、不重放**。断线期间的事件必然丢失，一致性由「面板可见时
 *    的轮询 + 窗口聚焦刷新」兜底 —— 那两条路径本来就在，广播只负责把延迟从秒级压到毫秒级。
 *  - 广播是**脏标记**，不携带 entries。服务端是唯一真相源，客户端收到后重读
 *    `GET /workspace/git/status`（ETag 304 会把「其实没变」的那次读降成零成本）。
 *  - 按 `userId` + `workspaceRoot` 定向：同一台机器上不同账号、不同工作区互不可见。
 *  - **只对能改动文件系统的工具发**（`WORKSPACE_FILE_INDEX_WRITE_TOOLS` 同一名单）：
 *    只读工具发脏标记等于把轮询从 8s 改成「每次工具调用」，那是纯噪声。
 */

import { getSessionOwnerUserId } from '../infra/session-owner-cache.js';

export type WorkspaceFilesChangeReason = 'git_write' | 'tool_write' | 'http_write';

export interface WorkspaceFilesChangedEvent {
  /** 变化原因（诊断 / 客户端日志用；客户端一律按脏标记处理，不做分支）。 */
  reason: WorkspaceFilesChangeReason;
  /** 变化涉及的工作区根（客户端按它过滤：别的会话的工作区与当前面板无关）。 */
  workspaceRoot: string;
  /** 触发变化的会话；后台 / 无会话来源时为 `null`。 */
  sessionId: string | null;
  timestamp: number;
  type: 'workspace.files.changed';
  userId: string;
}

export type WorkspaceFilesEventsListener = (event: WorkspaceFilesChangedEvent) => void;

export interface WorkspaceFilesEventsBusStats {
  listenerCount: number;
  listenerErrorCount: number;
  publishedCount: number;
}

class WorkspaceFilesEventsBus {
  private listenerErrorCount = 0;
  private listeners = new Set<WorkspaceFilesEventsListener>();
  private publishedCount = 0;

  publish(event: WorkspaceFilesChangedEvent): void {
    this.publishedCount += 1;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者抛错不得让整条链断掉 —— 在场的其他客户端仍需收到事件。
        // 刻意不引 logger：本模块被工具执行的 finally 同步引用，不能在那里引入额外依赖。
        this.listenerErrorCount += 1;
      }
    }
  }

  subscribe(listener: WorkspaceFilesEventsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  stats(): WorkspaceFilesEventsBusStats {
    return {
      listenerCount: this.listeners.size,
      listenerErrorCount: this.listenerErrorCount,
      publishedCount: this.publishedCount,
    };
  }

  /** 仅供测试 / 重启时清理用。运行时不要主动调用。 */
  __clearForTesting(): void {
    this.listeners.clear();
    this.listenerErrorCount = 0;
    this.publishedCount = 0;
  }
}

const bus = new WorkspaceFilesEventsBus();

/**
 * 发布一次「工作区文件变了」脏标记。
 *
 * 两个入口共用它：`/workspace/git/*` 写路由（`git_write`）与工具执行收尾
 * （`tool_write`）。收敛到一个函数而不是各调用方内联：`type` 字面量写错一处就是
 * 「客户端永远收不到该变化」，而 TypeScript 只校验字面量、拦不住「忘了发」。
 *
 * `userId` 为空串时**不发**：那是「解析不出归属」的会话（已删除 / 无主），发给谁都不对，
 * 而且会让所有在线客户端白读一次 status。
 */
export function publishWorkspaceFilesDirty(input: {
  reason: WorkspaceFilesChangeReason;
  workspaceRoot: string;
  sessionId?: string | null;
  userId: string;
}): void {
  const userId = input.userId.trim();
  if (userId.length === 0 || input.workspaceRoot.trim().length === 0) {
    return;
  }
  bus.publish({
    reason: input.reason,
    workspaceRoot: input.workspaceRoot,
    sessionId: input.sessionId ?? null,
    timestamp: Date.now(),
    type: 'workspace.files.changed',
    userId,
  });
}

/**
 * 便捷封装：按会话解析归属后发布。
 *
 * 解析不出 owner（会话不存在 / 已删除）时静默跳过 —— 这条路径跑在工具执行的 `finally`
 * 里，任何失败都不能覆盖工具本身的结果，也不该在无主会话上抛错。
 */
export function publishWorkspaceFilesDirtyForSession(input: {
  reason: WorkspaceFilesChangeReason;
  sessionId: string;
  workspaceRoot: string;
}): void {
  const userId = getSessionOwnerUserId(input.sessionId);
  publishWorkspaceFilesDirty({
    reason: input.reason,
    sessionId: input.sessionId,
    userId: userId ?? '',
    workspaceRoot: input.workspaceRoot,
  });
}

export function subscribeToWorkspaceFilesEvents(
  listener: WorkspaceFilesEventsListener,
): () => void {
  return bus.subscribe(listener);
}

export function getWorkspaceFilesEventsBusStats(): WorkspaceFilesEventsBusStats {
  return bus.stats();
}

export function __clearWorkspaceFilesEventsBusForTesting(): void {
  bus.__clearForTesting();
}
