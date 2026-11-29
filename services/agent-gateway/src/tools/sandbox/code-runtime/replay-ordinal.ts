/**
 * 按序号复用副作用子调用（重放安全的基石）。
 *
 * ## 为什么要另起一套判据
 *
 * 原来的续跑复用只有一种身份：**参数指纹**（`tool` + 规范化参数 hash）。它精确，
 * 但有一个致命盲区：脚本里只要出现不确定参数（`Date.now()`、`Math.random()`、
 * 把当前时间拼进路径），重放时指纹必然不同 → 取不回上次结果 → `write` / `bash`
 * **被真的执行第二次**。用户只会看到文件被写了两遍。
 *
 * 序号能补上这个盲区：重放时**脚本源码完全相同**（来自数据库里的 rawInput，不是
 * 模型重发），所以「本次第 k 个副作用子调用」在语义上就是「上次第 k 个」。
 *
 * ## 为什么只对副作用生效
 *
 * 只读调用**不能**按序号复用。反例：脚本先 `glob('*.ts')` 再遍历读取，两次执行
 * 之间文件数变了，序号会整体错位；此时按序号复用会把「A 的内容」交给「想读 B 的
 * 调用」——模型会拿着错误数据继续推理，比重复执行糟得多。
 *
 * 两类操作的正确取舍是相反的：
 *   - 副作用：宁可跳过（少做一次，可检测：`resumed: true` + `degradedCalls`），
 *     不可重复（做两次，不可逆）。
 *   - 只读：宁可重跑（拿最新数据），不可复用错数据。
 *
 * 因此本文件只处理副作用；只读继续走指纹精确匹配。
 *
 * ## 为什么用「副作用序号」而不是「调用序号」
 *
 * 若按全部调用编号，中间夹着的只读调用数量一变，后面所有副作用的序号就整体偏移，
 * 序号判据当场失效。只统计副作用调用后，只读数量波动不再影响对齐。
 */

/** 上一次执行中一条**有副作用**子调用的记录。 */
export interface ResumedSideEffectCall {
  /** 上一次执行中的第几个副作用子调用（只读调用不占号）。 */
  ordinal: number;
  tool: string;
  /** 上次的身份指纹，用于把多重集池里的同一条也消费掉（保持残留判定准确）。 */
  identity: string;
  output: unknown;
  isError: boolean;
  durationMs?: number;
}

export type OrdinalReuseDecision =
  | { kind: 'reuse'; entry: ResumedSideEffectCall }
  | { kind: 'execute' }
  /** 同一序号上工具名不同：执行路径分叉，不能猜，交给上层中止。 */
  | { kind: 'diverged'; priorTool: string };

export interface OrdinalReuseInput {
  readonly isReadOnly: boolean;
  readonly ordinal: number;
  readonly tool: string;
  readonly prior: readonly ResumedSideEffectCall[] | undefined;
}

/**
 * 判定本次副作用子调用是否可以复用上次结果。
 *
 * 只读调用、没有上次记录、或序号超出上次范围（审批点之后的调用）一律「正常执行」。
 */
export function decideOrdinalReuse(input: OrdinalReuseInput): OrdinalReuseDecision {
  if (input.isReadOnly) return { kind: 'execute' };
  if (input.prior === undefined || input.prior.length === 0) return { kind: 'execute' };

  const entry = input.prior.find((item) => item.ordinal === input.ordinal);
  if (entry === undefined) return { kind: 'execute' };
  if (entry.tool !== input.tool) return { kind: 'diverged', priorTool: entry.tool };
  return { kind: 'reuse', entry };
}
