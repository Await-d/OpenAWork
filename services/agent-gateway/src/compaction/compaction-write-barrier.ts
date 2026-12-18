import { describeError, logGatewayWarn } from '../infra/gateway-logger.js';

interface SessionScope {
  sessionId: string;
  userId: string;
}

interface WriteBarrier {
  depth: number;
  writes: Map<string, DeferredWrite>;
}

// 补投在释放时同步完成。只有模型可见的消息变化才需要重建请求，展示卡不算。
export interface CompactionWriteBatch {
  readonly wakeIds: Set<string>;
  historyChanged: boolean;
}

type DeferredWrite = (batch: CompactionWriteBatch) => void;

function createBarrier(): WriteBarrier {
  return { depth: 0, writes: new Map() };
}

// 普通流允许子任务回传；只有压缩快照的读写区间需要冻结。不能通过 running 推断。
const active = new Map<string, WriteBarrier>();

function scopeKey(scope: SessionScope): string {
  return JSON.stringify([scope.userId, scope.sessionId]);
}

export function beginCompactionSnapshot(scope: SessionScope): () => boolean {
  const key = scopeKey(scope);
  const barrier = active.get(key) ?? createBarrier();
  active.set(key, barrier);
  barrier.depth++;
  let released = false;
  return () => {
    if (released) return false;
    released = true;
    if (--barrier.depth > 0) return false;
    active.delete(key);
    // 同步回写，确保下一轮加载历史时已经包含通知。单条失败不能阻断其他子任务。
    const batch: CompactionWriteBatch = { wakeIds: new Set(), historyChanged: false };
    for (const write of barrier.writes.values()) {
      try {
        write(batch);
      } catch (error: unknown) {
        logGatewayWarn('压缩结束后回写子任务结果失败', {
          sessionId: scope.sessionId,
          ...describeError(error),
        });
      }
    }
    barrier.writes.clear();
    return batch.historyChanged;
  };
}

export function deferCompactionWrite(
  scope: SessionScope,
  id: string,
  write: DeferredWrite,
): boolean {
  const barrier = active.get(scopeKey(scope));
  if (!barrier) return false;
  barrier.writes.set(id, write);
  return true;
}
