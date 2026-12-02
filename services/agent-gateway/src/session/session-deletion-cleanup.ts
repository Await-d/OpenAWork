import { AgentTaskStoreImpl } from '@openAwork/agent-core';
import { z } from 'zod';
import { getGatewayArtifactManager } from '../infra/artifact-manager.js';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { removeSessionSpillDirectory } from '../tools/tool-output-spill.js';
import { removeUnreferencedBackupFile } from './session-file-backup-store.js';

const cleanupPayloadSchema = z.object({
  sessions: z.array(z.object({ id: z.string(), taskGraphProjectRoot: z.string().nullable() })),
  backupPaths: z.array(z.string()),
});

type CleanupPayload = z.infer<typeof cleanupPayloadSchema>;
type CleanupRow = { id: number; payload_json: string; attempts: number; next_attempt_at: number };

const taskStore = new AgentTaskStoreImpl();

/** 必须与会话的数据库删除在同一事务内执行。 */
export function enqueueSessionDeletionCleanup(payload: CleanupPayload): void {
  sqliteRun('INSERT INTO session_deletion_cleanup (payload_json) VALUES (?)', [
    JSON.stringify(payload),
  ]);
}

async function removeSessionDeletionFiles(payload: CleanupPayload): Promise<void> {
  const removedSessions = payload.sessions.filter(
    ({ id }) => !sqliteGet('SELECT id FROM sessions WHERE id = ?', [id]),
  );
  const errors: unknown[] = [];
  async function attempt(cleanup: () => Promise<void>): Promise<void> {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }

  await attempt(() =>
    getGatewayArtifactManager().removeForDeletedSessions(
      new Set(removedSessions.map(({ id }) => id)),
    ),
  );
  for (const { id, taskGraphProjectRoot } of removedSessions) {
    await attempt(() => removeSessionSpillDirectory(id));
    if (taskGraphProjectRoot !== null) {
      await attempt(() => taskStore.deleteGraph(taskGraphProjectRoot, id));
    }
  }
  for (const path of payload.backupPaths) {
    await attempt(() => removeUnreferencedBackupFile(path));
  }
  if (errors.length > 0) throw new AggregateError(errors, '会话磁盘产物清理失败');
}

type SessionDeletionCleanupWorker = ReturnType<typeof createSessionDeletionCleanupWorker>;

export interface SessionDeletionCleanupWorkerHandle {
  /** 交还所有权；归零时才真正停掉 worker。 */
  release(): Promise<void>;
  schedule(delayMs?: number): void;
}

/**
 * 进程内共享的清理 worker（**单例 + 引用计数**）。
 *
 * 消费者必须是单例：`session_deletion_cleanup` 是一张队列表，两个 worker 会对同一行
 * 各自执行一遍磁盘删除（虽然删除本身幂等，但每个会话树会多花一次全量目录扫描）。
 * 手动删除（`routes/sessions.ts`）与自动清理（`session-auto-delete.ts`）因此共用这一份。
 *
 * 生命周期用**引用计数**而不是「谁先关谁负责」：路由挂在 Fastify 的 `onClose` 上，
 * 而一个进程里可能有多个宿主（测试里每条用例一个新 app，真实场景是 sidecar 重启路径）。
 * 早期直接让 `onClose` 关掉单例，后果是第一个 app 关闭后 worker 永久 `closed`，
 * 后续 app 的 `schedule()` 全部变成空操作 —— 会话行删了、磁盘产物永远留着。
 */
let sharedCleanupWorker: SessionDeletionCleanupWorker | null = null;
let sharedCleanupOwnerCount = 0;

export function acquireSessionDeletionCleanupWorker(): SessionDeletionCleanupWorkerHandle {
  sharedCleanupOwnerCount += 1;
  sharedCleanupWorker ??= createSessionDeletionCleanupWorker();
  const worker = sharedCleanupWorker;
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      sharedCleanupOwnerCount = Math.max(0, sharedCleanupOwnerCount - 1);
      if (sharedCleanupOwnerCount > 0) return;
      if (sharedCleanupWorker === worker) sharedCleanupWorker = null;
      await worker.close();
    },
    schedule: (delayMs?: number) => worker.schedule(delayMs),
  };
}

/**
 * 推进共享 worker。只在**当前有存活 owner** 时生效：没有 owner 说明这条进程里没有
 * 人在跑清理（例如只调了 `runSessionAutoDeleteSweep` 的测试），此时队列行保持原样，
 * 由下一个 owner 起来时消费 —— 队列是持久化的，不会丢。
 */
export function scheduleSessionDeletionCleanup(): void {
  sharedCleanupWorker?.schedule();
}

/** Test-only: 关掉并丢弃单例，让下一个用例从干净状态开始。 */
export async function __resetSessionDeletionCleanupWorkerForTesting(): Promise<void> {
  sharedCleanupOwnerCount = 0;
  const worker = sharedCleanupWorker;
  sharedCleanupWorker = null;
  if (worker) await worker.close();
}

/** 单消费者，每轮处理一棵树，可从数据库恢复未完成的清理。 */
export function createSessionDeletionCleanupWorker() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let closed = false;

  function schedule(delayMs = 0): void {
    if (closed || running) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      running = runNext();
    }, delayMs);
    timer.unref();
  }

  async function runNext(): Promise<void> {
    // 首次查询也放到异步边界后，确保 running 已登记。
    await Promise.resolve();
    let delay: number | undefined;
    try {
      const row = sqliteGet<CleanupRow>(
        `SELECT id, payload_json, attempts, next_attempt_at FROM session_deletion_cleanup
         ORDER BY next_attempt_at, id LIMIT 1`,
      );
      if (!row) return;
      delay = Math.max(0, row.next_attempt_at - Date.now());
      if (delay > 0) return;
      try {
        await removeSessionDeletionFiles(cleanupPayloadSchema.parse(JSON.parse(row.payload_json)));
        sqliteRun('DELETE FROM session_deletion_cleanup WHERE id = ?', [row.id]);
        // 队列里可能还有别的树（批量删除 / 上一轮积压）。继续推进到队列空，
        // 而不是每次 `schedule()` 只消费一行——那会让积压按「一次删除一棵树」的速度消化。
        delay = 0;
      } catch (error) {
        logGatewayWarn('会话磁盘清理失败，稍后重试', { jobId: row.id, error });
        sqliteRun(
          'UPDATE session_deletion_cleanup SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?',
          [Date.now() + Math.min(300_000, 1_000 * 2 ** Math.min(row.attempts, 9)), row.id],
        );
      }
    } catch (error) {
      logGatewayWarn('读取或更新会话清理队列失败，稍后重试', error);
      delay = 5_000;
    } finally {
      running = undefined;
      if (delay !== undefined) schedule(delay);
    }
  }

  return {
    schedule,
    async close(): Promise<void> {
      closed = true;
      clearTimeout(timer);
      await running;
    },
  };
}
