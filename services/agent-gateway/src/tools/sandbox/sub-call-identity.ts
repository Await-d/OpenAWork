/**
 * `batch` 子调用的**身份指纹**。
 *
 * 用途唯一：审批暂停 → 续跑时，判断「本次这个子调用」是不是「上一次已经跑完的那个」。
 *
 * 为什么不能用 index：`batch` 的 `rawInput` 在续跑时来自 `permission_requests`
 * 的 `blockedToolCalls`，理论上与上次一致；但模型重发（放弃审批后重新组 batch）
 * 时会给出不同的条目顺序与数量。按 index 对齐会把 A 的产出塞给 B —— 比重复执行
 * 更糟，因为模型会拿到错误的结果并据此继续。
 *
 * 为什么用 hash 而不是原文：`results` 会整体落进 `part_v2.data`（存储上限
 * 200k 字符/条，25 个子调用共享）。把每个子调用的完整参数再抄一份进去，
 * 等于把最容易膨胀的字段（`write` 的 content）复制两遍。这里是身份判据，
 * 不是留档，16 字节足够。
 *
 * 算法与 `session/doom-loop-detector.ts` 的 `stableStringify` 语义一致
 * （对象键排序、数组保序），但那份是模块私有的。抽成共享工具要同时改
 * doom-loop / workspace-skill-signals / memory-proposal-store 三处调用方，
 * 属于独立的整理项，不在本次范围内 —— 若将来抽了，这里直接换实现即可，
 * 只要保持「键排序 + 数组保序」就不会让历史指纹失效。
 */

import { createHash } from 'node:crypto';

/** 指纹长度：64 bit。同一 batch 内最多 25 条，碰撞概率可忽略。 */
const SUB_CALL_HASH_CHARS = 16;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    // `undefined` 在 JSON 里没有表示；单独归一成字符串标签，避免和 `null` 撞车。
    return value === undefined ? '"__undefined__"' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',');
  return `{${body}}`;
}

/**
 * 生成子调用身份指纹：`<toolName>#<hash>`。
 *
 * `toolName` 保留明文而不是一起 hash —— 调试时能一眼看出「这条是哪个工具」，
 * 且不同工具同名参数的碰撞本来也该区分开（`read` 与 `glob` 收到同一份
 * `{path}` 不是同一个调用）。
 */
export function buildSubCallIdentity(tool: string, parameters: unknown): string {
  const digest = createHash('sha256')
    .update(stableStringify(parameters))
    .digest('hex')
    .slice(0, SUB_CALL_HASH_CHARS);
  return `${tool}#${digest}`;
}

/**
 * 一个**多重集**消耗器：按「先到先得」的原则消费已完成的子调用记录。
 *
 * 为什么需要多重集而不是 Map：模型完全可能在同一个 batch 里放两条**参数完全相同**
 * 的调用（例如对同一个路径读两次，或对两个内容相同但路径不同的目标做同一操作）。
 * 用 Map 覆盖会让第二条也被判成「已完成」从而被跳过，等于吞掉一次真实调用。
 *
 * 规则：每次 `take()` 命中即从池中移除一条。因此两条相同调用里，
 * 只有第一条会被续跑跳过，第二条照常执行 —— 与「它们确实是两次独立调用」一致。
 */
export class ResumedSubCallPool {
  private readonly buckets = new Map<string, unknown[]>();

  constructor(entries: ReadonlyArray<{ identity: string; output: unknown }> = []) {
    for (const entry of entries) {
      const bucket = this.buckets.get(entry.identity);
      if (bucket) {
        bucket.push(entry.output);
      } else {
        this.buckets.set(entry.identity, [entry.output]);
      }
    }
  }

  /**
   * 仍未取走的记录身份。
   *
   * 用途唯一：重放结束时判断「上次哪些已完成调用这次没被还原出来」。有残留本身不是错
   * （脚本可能又撞上审批而提前中止），必须结合「本轮是否真的执行过同名副作用工具」
   * 才能判定重复，见 `code-runtime/replay-divergence.ts`。
   */
  remainingIdentities(): string[] {
    return [...this.buckets.keys()];
  }

  /** 取走一条匹配记录；没有则返回 `undefined`（调用方应真执行该子调用）。 */
  take(identity: string): { output: unknown } | undefined {
    const bucket = this.buckets.get(identity);
    if (!bucket || bucket.length === 0) return undefined;
    const output = bucket.shift();
    if (bucket.length === 0) {
      this.buckets.delete(identity);
    }
    return { output };
  }
}
