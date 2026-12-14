/**
 * 工作树级 FIFO 互斥锁
 * ────────────────────
 *
 * git 对同一个 workTree 的操作会互相踩：两个 `add` 同时跑会一起抢 `.git/index.lock`，
 * 各自的 `status` 快照还会读到对方的中间态。因此所有 git 调用必须按 workTree 串行化 ——
 * 本模块就是这把锁，`executor.ts` 是它的唯一消费者。
 *
 * 契约：
 *
 *  1. **键是解析后的绝对路径**：`path.resolve(workTree)`，尾斜杠 / `.` / `..` 归一，
 *     同一个目录只对应一把锁。
 *  2. **严格 FIFO**：排队者只在上一个持有者 settle（成功**或抛错**）之后才开始，
 *     因此调用顺序可预测（`index.lock` 争抢、快照读到的中间态都不会出现）。
 *  3. **抛错不死锁**：`release` 放在 `finally` 里，永不依赖 Promise 的 reject 传播；
 *     队尾 Promise 自身永不 reject。
 *  4. **不可重入**：同一 workTree 内嵌套 `withWorktreeLock` 会自锁。需要组合多个
 *     git 步骤时，请把它们放进同一个 `fn`，不要嵌套获取同一把锁。
 *
 * 已知边界：键是字面路径，未做 `realpath` 归一 —— 同一工作树若经符号链接、大小写
 * 不同（macOS / Windows）的路径访问会拿到两把不同的锁。调用方应传规范化后的仓库根
 * （`git rev-parse --show-toplevel` 的结果）。
 */

import { resolve } from 'node:path';

/** 一把锁的队列状态。 */
interface WorktreeLockState {
  /** 队尾：下一个调用者等它 settle 后才开始。该 Promise 永不 reject。 */
  tail: Promise<void>;
  /** 持有中 + 排队中的调用数（诊断 / 测试用，0 表示空闲）。 */
  depth: number;
}

const locks = new Map<string, WorktreeLockState>();

/**
 * 在指定工作树上的互斥区内执行 `fn`。
 *
 * 排队语义：本调用会在**上一个持有者 `fn` settle 之后**才开始执行；
 * 若 `fn` 抛错，队列照常前进（错误原样抛给本次调用者）。
 */
export async function withWorktreeLock<T>(workTree: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(workTree);
  const state = locks.get(key) ?? { tail: Promise.resolve(), depth: 0 };
  locks.set(key, state);
  state.depth += 1;

  const previous = state.tail;
  // 自己的「完成信号」：在 finally 里 resolve，保证无论 fn 成败队列都能前进。
  let releaseSlot: (() => void) | undefined;
  const current = new Promise<void>((resolveCurrent) => {
    releaseSlot = resolveCurrent;
  });
  // 队尾接上自己：后到者等 current（而 current 只在本次 finally 里 resolve）。
  state.tail = previous.then(() => current);

  try {
    await previous;
    return await fn();
  } finally {
    state.depth -= 1;
    releaseSlot?.();
    // 空闲即回收：路径键的数量等于用户打开过的工作区数，长进程里不能只增不减。
    // depth 在调用时同步自增，因此 depth === 0 就代表既无持有者也无排队者。
    if (state.depth === 0) locks.delete(key);
  }
}

/** 某工作树当前的「持有中 + 排队中」计数，空闲时为 0。 */
export function getWorktreeLockDepth(workTree: string): number {
  return locks.get(resolve(workTree))?.depth ?? 0;
}

/**
 * 清空锁注册表，**仅供测试**。
 *
 * 已在排队的调用各自持有自己的 state 引用，仍会正常 settle，只是不再被
 * `getWorktreeLockDepth` 观察到 —— 所以运行时代码里绝对不要调用它。
 */
export function resetWorktreeLocksForTests(): void {
  locks.clear();
}
