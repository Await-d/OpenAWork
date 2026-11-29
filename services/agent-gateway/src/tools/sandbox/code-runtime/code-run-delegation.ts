/**
 * `run_code` 的**单次执行委派授权**：一次外层审批，覆盖本次脚本里静态可见的子工具。
 *
 * ### 这个模块是什么
 *
 * `run_code` 让模型写一段 JS，再通过 `tools` 代理顺序调用其他工具。默认每个子调用都独立
 * 走完整的权限阶梯，于是一段「先 glob、再 read 三个文件、最后 write」的脚本会弹 N 次审批，
 * 而审批人每次看到的信息都比第一次更少。用户在批准外层 `run_code` 时，审批界面上已经
 * 列出了静态扫描到的子工具清单（`sub-call-scan.ts`），重复逐个弹窗换不来任何额外信息。
 * 本模块就负责把那一次审批的**覆盖面**记下来，供子调用查询；它只做决策，不做 IO、
 * 不写日志、不起定时器 —— 授权的状态天然只活在进程内存里，进程一退出就全部消失。
 *
 * ### 为什么授权只对「一次执行」有效
 *
 * 被审批的对象是一个**具体的代码串**加一份**具体的清单**，而不是「这个用户从此允许
 * read/write」。审批人签字确认的是「这段代码可以跑」，一旦把授权提升成会话级或永久级，
 * 同一会话里下一段完全不同的代码（可能是模型被注入后生成的、也可能是上下文漂移的产物）
 * 就会继承上一段的权限 —— 签过字的东西与实际被授权执行的东西从此刻起彻底脱钩，而用户
 * 完全无从察觉。因此授权以 `toolCallId`（一次 `run_code` 执行的身份）为键，执行结束即回收。
 *
 * 另外还有一层 TTL 兜底：执行可能被抛弃而永远走不到「回收」那一步（进程重启、连接断开、
 * 停放后从未恢复）。没有 TTL 时，那些执行会留下永不失效的授权，恰好又是「签了字的对象
 * 已经不存在」的同一种错配。TTL 与停放运行标记的同名常量对齐（`parked-run-shadow.ts`），
 * 免得同一件事在仓库里出现两个口径。
 *
 * ### 为什么名单外的工具一律不覆盖（fail-closed）
 *
 * 静态扫描只能看见字面量工具名：`tools.read(…)` 与 `tools.call('read', …)` 能扫到，
 * `tools[name](…)` / `tools.call(runtimeName, …)` 扫不到。也就是说扫描结果是**下界**而
 * 不是全集。一旦把「不在清单里」解释成「默认允许」，动态拼出来的工具名 —— 恰恰是最需要
 * 人工过目的那一类 —— 就永远拿不到审批了。所以判定方向只能是：**命中清单才算被覆盖**，
 * 其余全部回落到逐次审批。两侧的失败代价极不对称：漏判只是多一次审批弹窗，误判则是静默
 * 提权（用户以为自己在批准一段只读脚本，实际放行了任意工具）。
 */

/** 授权存活时间。与停放运行标记的 TTL 对齐，避免同一语义出现两套口径。 */
export const CODE_RUN_DELEGATION_TTL_MS = 10 * 60 * 1000;

export interface CodeRunDelegationGrant {
  readonly toolCallId: string;
  readonly grantedAt: number;
  /** 本次执行被覆盖的子工具名。 */
  readonly grantedTools: ReadonlySet<string>;
}

/**
 * 内部存储形态：`toolCallId` 作键，值与对外形态只差一个键名（键是该条目的身份，不必重复存）。
 *
 * 刻意**不加**定时器/间隔做主动过期：网关里已经有足够多的周期任务，而一个纯决策模块
 * 加定时器等于把「有没有泄漏」变成需要观测的问题。惰性淘汰在每次读写时顺带完成即可 ——
 * 授权只由 `run_code` 的审批流程访问，访问频率低、条目数小，遍历成本可忽略。
 */
interface StoredGrant {
  readonly grantedAt: number;
  readonly grantedTools: ReadonlySet<string>;
}

const grants = new Map<string, StoredGrant>();

/** 惰性淘汰：任何一次访问都先把过期条目清掉，保证读取永远不会返回失效授权。 */
function pruneExpired(nowMs: number): void {
  for (const [toolCallId, grant] of grants) {
    if (nowMs - grant.grantedAt >= CODE_RUN_DELEGATION_TTL_MS) {
      grants.delete(toolCallId);
    }
  }
}

/**
 * 记录一次授权。`tools` 是静态扫描出的子工具名列表。
 *
 * 重复的同名条目无害 —— `Set` 天然去重；同一 `toolCallId` 再次授权是**替换**而不是合并，
 * 因为两次授权对应的是两次不同的执行（重试会复用 id），合并会让前一次脚本的工具残留成
 * 后一次脚本的权限。
 */
export function grantCodeRunDelegation(input: {
  toolCallId: string;
  tools: readonly string[];
  nowMs?: number;
}): void {
  const nowMs = input.nowMs ?? Date.now();
  pruneExpired(nowMs);
  grants.set(input.toolCallId, {
    grantedAt: nowMs,
    grantedTools: new Set(input.tools),
  });
}

/** 读取仍存活的授权（顺带惰性淘汰）。 */
export function readCodeRunDelegation(
  toolCallId: string,
  nowMs: number = Date.now(),
): CodeRunDelegationGrant | undefined {
  pruneExpired(nowMs);
  const grant = grants.get(toolCallId);
  if (grant === undefined) return undefined;
  return {
    toolCallId,
    grantedAt: grant.grantedAt,
    grantedTools: grant.grantedTools,
  };
}

/** 回收一条授权（执行结束时调用）。对不存在的键是无害的空操作。 */
export function revokeCodeRunDelegation(toolCallId: string): void {
  grants.delete(toolCallId);
}

/**
 * 清空所有授权。
 *
 * 测试的 `afterEach` **必须**调用它：模块级单例的残留授权会让后续用例在「本该没授权」的
 * 场景里拿到 `granted`，表现为单跑通过、整套失败。
 */
export function resetCodeRunDelegations(): void {
  grants.clear();
}

export type CodeRunDelegationDecision =
  { kind: 'granted' } | { kind: 'not-granted'; reason: 'no-grant' | 'tool-not-in-grant' };

/**
 * 判定某个子调用是否已被既有授权覆盖。
 *
 * `toolCallId` 允许是 `undefined`（调用方拿不到授权的语境，例如脚本被重放、或子调用来自
 * 另一条执行路径）：这种情况下**不存在**可对齐的授权，一律按 `no-grant` 处理，绝不能
 * 「没有 id 就去翻任意一条授权」—— 那会把 A 次执行的授权套到 B 次执行上。
 *
 * 两个 reason 刻意分开而不是合成一个布尔值：`no-grant` 是「这次执行压根没拿到授权」，
 * `tool-not-in-grant` 是「拿到了，但这个名字不在清单里（大概率是动态拼出来的）」。前者
 * 属于链路问题，后者是预期的 fail-closed 行为，排障时混在一起会指向错误的方向。
 */
export function decideCodeRunDelegation(input: {
  toolCallId: string | undefined;
  toolName: string;
  nowMs?: number;
}): CodeRunDelegationDecision {
  if (input.toolCallId === undefined) {
    return { kind: 'not-granted', reason: 'no-grant' };
  }

  const grant = readCodeRunDelegation(input.toolCallId, input.nowMs);
  if (grant === undefined) {
    return { kind: 'not-granted', reason: 'no-grant' };
  }

  if (!grant.grantedTools.has(input.toolName)) {
    return { kind: 'not-granted', reason: 'tool-not-in-grant' };
  }

  return { kind: 'granted' };
}
