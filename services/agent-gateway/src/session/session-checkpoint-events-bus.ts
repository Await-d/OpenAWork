/**
 * 会话检查点变化总线（in-process）。
 *
 * 契约与 `session-state-events-bus` 同构：纯发布订阅、不持久化、不重放；订阅者
 * 自行按 `userId` 过滤。重放 / 对账由 `GET /sessions` 快照里的 `metadata_json` 承担。
 *
 * 为什么单独一条总线：checkpoint 与运行态正交，混进 `session.state.changed` 会让
 * 客户端现有的 attach / 忙态判定误读「只是进度更新」为「会话起轮」。
 */

import type { SessionCheckpointRecord } from './session-workspace-metadata.js';

export interface SessionCheckpointChangedEvent {
  checkpoint: SessionCheckpointRecord | null;
  sessionId: string;
  timestamp: number;
  type: 'session.checkpoint.changed';
  userId: string;
}

export type SessionCheckpointEventsListener = (event: SessionCheckpointChangedEvent) => void;

export interface SessionCheckpointEventsBusStats {
  listenerCount: number;
  listenerErrorCount: number;
  publishedCount: number;
}

class SessionCheckpointEventsBus {
  private listenerErrorCount = 0;
  private listeners = new Set<SessionCheckpointEventsListener>();
  private publishedCount = 0;

  publish(event: SessionCheckpointChangedEvent): void {
    this.publishedCount += 1;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者抛错不得让整条链断掉——其它客户端仍需收到事件。
        this.listenerErrorCount += 1;
      }
    }
  }

  subscribe(listener: SessionCheckpointEventsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  stats(): SessionCheckpointEventsBusStats {
    return {
      listenerCount: this.listeners.size,
      listenerErrorCount: this.listenerErrorCount,
      publishedCount: this.publishedCount,
    };
  }

  /** 仅供测试 / 重启时清理用。 */
  __clearForTesting(): void {
    this.listeners.clear();
    this.listenerErrorCount = 0;
    this.publishedCount = 0;
  }
}

const bus = new SessionCheckpointEventsBus();

export function publishSessionCheckpointChangedEvent(event: SessionCheckpointChangedEvent): void {
  bus.publish(event);
}

export function subscribeToSessionCheckpointEvents(
  listener: SessionCheckpointEventsListener,
): () => void {
  return bus.subscribe(listener);
}

export function getSessionCheckpointEventsBusStats(): SessionCheckpointEventsBusStats {
  return bus.stats();
}

export function __clearSessionCheckpointEventsBusForTesting(): void {
  bus.__clearForTesting();
}
