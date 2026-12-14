/**
 * 丢弃改动的撤销窗口（discard undo）
 * ─────────────────────────────────
 *
 * `git restore --worktree` 是**不可逆**的：一旦执行，未暂存的修改就没了。VS Code
 * 的 SCM 面板同样没有撤销，但它的用户是手点；我们的面板旁边就坐着会持续写盘的
 * agent —— 「列表陈旧 + 点错一行」就是真实的数据损失（方案 R-04）。
 *
 * 做法：丢弃前用影子仓库 `capture()` 记一份整树快照，把它和「本次丢弃的文件列表」
 * 一起放进一个**短命的内存登记表**（默认 60s）。前端在这段时间里可以点「撤销」，
 * 网关用 `restoreSelective` 把文件内容放回去。
 *
 * 三条设计取舍：
 *
 *  1. **登记表在内存里，不落库**。撤销窗口只有 60s，进程重启后本来也不该还能撤销
 *     （快照虽在磁盘上，但「用户是否还记得这次操作」已经无从判断）；落库只会带来
 *     一张永远只有几十行、还要定期清理的表。
 *  2. **一次性消费**：`take` 命中即删除。撤销成功后再点一次必须失败，而不是拿同一
 *     份快照覆盖用户在此期间的新改动。
 *  3. **按 userId + workspaceRoot 校验**：token 是随机 UUID，但校验不能只靠「猜不到」
 *     —— 同一台机器上另一个账号不该能撤销别人的丢弃。
 *
 * 注意这里**不**判断「文件在此期间是否又被改过」。那条校验需要逐文件 stat + 内容
 * 比对，成本高于收益：窗口只有 60s、撤销是一次性显式点击、且 `restoreSelective` 本身
 * 就在 worktree 锁内执行。真要更严，应该由用户显式确认「覆盖当前内容」。
 */

import { randomUUID } from 'node:crypto';

/** 撤销窗口时长：与前端倒计时同源（前端从响应里的 `expiresAt` 读，不硬编码）。 */
export const DISCARD_UNDO_TTL_MS = 60_000;

/**
 * 同时保留的撤销条目上限。
 *
 * 32 条足够覆盖「连续丢弃多个文件」的真实操作，又不会让一个长跑进程攒下无限内存。
 * 超限时淘汰**最早登记**的一条（Map 的插入序即时间序）。
 */
export const DISCARD_UNDO_MAX_ENTRIES = 32;

/** 一次丢弃对应的撤销凭据。 */
export interface DiscardUndoSnapshot {
  readonly undoToken: string;
  readonly workspaceRoot: string;
  /** 影子仓库的整树 hash（丢弃**之前**的状态）。 */
  readonly treeHash: string;
  /** 本次被丢弃的文件（工作区相对路径）。 */
  readonly filePaths: readonly string[];
  readonly userId: string;
  readonly expiresAtMs: number;
}

export interface RegisterDiscardUndoInput {
  readonly workspaceRoot: string;
  readonly treeHash: string;
  readonly filePaths: readonly string[];
  readonly userId: string;
}

/**
 * 撤销失败的原因。分成四种而不是一个 `null`，是因为它们对用户的含义完全不同：
 * 过期要提示「窗口已过」，越权要 403，仓库不匹配说明是另一处工作区。
 */
export type DiscardUndoTakeFailure = 'missing' | 'expired' | 'forbidden' | 'workspace_mismatch';

export type DiscardUndoTakeResult =
  | { readonly kind: 'ok'; readonly snapshot: DiscardUndoSnapshot }
  | { readonly kind: DiscardUndoTakeFailure };

export interface DiscardUndoRegistry {
  register(input: RegisterDiscardUndoInput): DiscardUndoSnapshot;
  take(input: {
    readonly undoToken: string;
    readonly userId: string;
    readonly workspaceRoot: string;
  }): DiscardUndoTakeResult;
  /** 当前登记条数（测试与诊断用）。 */
  size(): number;
}

export interface DiscardUndoRegistryOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly createToken?: () => string;
}

export function createDiscardUndoRegistry(
  options: DiscardUndoRegistryOptions = {},
): DiscardUndoRegistry {
  const ttlMs = options.ttlMs ?? DISCARD_UNDO_TTL_MS;
  const maxEntries = options.maxEntries ?? DISCARD_UNDO_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const createToken = options.createToken ?? randomUUID;
  const entries = new Map<string, DiscardUndoSnapshot>();

  /** 惰性清理：只在读写时顺带扫一遍，不额外起定时器（进程里不该为 60s 的窗口挂 timer）。 */
  function pruneExpired(currentMs: number): void {
    for (const [token, snapshot] of entries) {
      if (snapshot.expiresAtMs <= currentMs) {
        entries.delete(token);
      }
    }
  }

  return {
    register(input) {
      const currentMs = now();
      pruneExpired(currentMs);

      const snapshot: DiscardUndoSnapshot = {
        undoToken: createToken(),
        workspaceRoot: input.workspaceRoot,
        treeHash: input.treeHash,
        filePaths: [...input.filePaths],
        userId: input.userId,
        expiresAtMs: currentMs + ttlMs,
      };
      entries.set(snapshot.undoToken, snapshot);

      // 超限淘汰最早登记的一条：Map 保持插入顺序，第一个 key 就是最旧的。
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done === true) break;
        entries.delete(oldest.value);
      }

      return snapshot;
    },

    take(input) {
      const snapshot = entries.get(input.undoToken);
      if (snapshot === undefined) {
        return { kind: 'missing' };
      }
      if (snapshot.expiresAtMs <= now()) {
        entries.delete(input.undoToken);
        return { kind: 'expired' };
      }
      // 越权与仓库不匹配都**不删除**条目：那是别人/别处的请求，不该消耗掉本人的
      // 撤销机会（否则一个错误的请求就能把用户的撤销窗口清掉）。
      if (snapshot.userId !== input.userId) {
        return { kind: 'forbidden' };
      }
      if (snapshot.workspaceRoot !== input.workspaceRoot) {
        return { kind: 'workspace_mismatch' };
      }
      entries.delete(input.undoToken);
      return { kind: 'ok', snapshot };
    },

    size() {
      pruneExpired(now());
      return entries.size;
    },
  };
}
