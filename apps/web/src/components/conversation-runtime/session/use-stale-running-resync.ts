/**
 * 「running 但长时间没有进展」的检测与恢复入口（"批准后卡住" / 僵尸回合的客户端兜底）。
 *
 * 背景：权限 reply 路由把会话置为 running 后以 fire-and-forget 触发 resume；若 resume
 * 早期失败未能把状态收敛回 idle（网关侧已由 `stream-runtime.ts` 的
 * `convergeSessionStateAfterFailedResume` 覆盖已知抛点），会话会永远停在 running
 * 却没有活跃流——客户端 attach 重试全部落空、恢复轮询无限循环、发送键长期禁用。
 *
 * 这里是纵深防御：状态持续异常超过阈值时给用户一个可操作的「重新同步」——调网关
 * `POST /sessions/:id/stream/stop-active` 权威收敛（stopAnyInFlight + cancelPending
 * + reconcileSessionRuntime）后刷新本地快照。该端点在没有活跃流时是纯状态修复，
 * 语义安全；阈值（60s）覆盖 attach 重试（8 次指数退避）的正常上限，正常续跑不会
 * 误触发。
 *
 * **「没有进展」的判据是活跃流游标是否前进，不是「有没有活跃流」**：僵尸回合的
 * in-flight 占位仍在，`/recovery` 会一直返回 `activeStream`，按布尔值判定会让本 hook
 * 永不进入候选态——而状态条上的「重新同步」是用户唯一的权威收敛入口。有活跃流时
 * 阈值放宽到 {@link STALLED_ACTIVE_STREAM_THRESHOLD_MS}，因为长工具执行期间游标本来
 * 就不动（见该常量注释）。
 *
 * **`paused` 也同样需要兜底**：除了「真的在等用户处理」，`paused` 也可能是残留——
 * 交互已被别端裁决 / 自动裁决，但 `permission_requests`、`question_requests` 已无
 * pending，而 `sessions.state_status` 仍停在 paused。这种形态下会话既不会自己收敛，
 * 也不会因为「无活跃流」而被 attach 逻辑修正，用户只能整页刷新。区分依据是**会话级
 * 待办数**（`pendingInteractionCount`）：只有当它为 0 时，`paused` 才算候选；
 * 有待办时一律视为正常等待，绝不展示恢复入口。
 *
 * 实现要点：计时与复位必须住在**同一个** effect 里。拆成两个 effect 时，后声明的
 * 「会话切换复位」effect 会在同一提交里把计时 effect 刚写入的起点清成 null，interval
 * 回调从此永远读不到起点——stale 永远不会置 true（回归测试覆盖）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * 「状态疑似卡住且持续无活跃流」的判定阈值。
 *
 * 覆盖 running（应为 idle）与 paused 无待办（应为 idle）两种异常形态；60s 覆盖
 * attach 重试（8 次指数退避）的正常上限，正常续跑不会误触发。
 */
export const STALE_RUNNING_THRESHOLD_MS = 60_000;

/**
 * 活跃流存在但**游标停止前进**的判定阈值。
 *
 * 比「无活跃流」那条宽松得多，因为「有活跃流 + 长时间没有新事件」是长工具执行的
 * 常态：前台 `bash` 跑几分钟到十几分钟（现场有 `sleep 560`），期间网关不产生任何
 * run event。用 60s 会把正在跑的命令判成卡住，用户点「重新同步」等于直接 abort 它。
 *
 * 5 分钟是取舍点：覆盖绝大多数构建 / 测试 / 安装，同时让真僵尸不至于要等到网关
 * 进程重启（`stale-turn-recovery` 在最后事件是工具执行态时不会自愈）。按钮本身不
 * 自动 abort，用户看到「疑似卡住」仍可自行判断。
 */
export const STALLED_ACTIVE_STREAM_THRESHOLD_MS = 300_000;

const STALE_RUNNING_TICK_MS = 1_000;

interface StaleRunningEntry {
  /**
   * 进展指纹：`会话 id + 活跃流游标`。任一变化都视为「有进展」并重新起算——
   * 会话切换如此，活跃流真的产出新事件（`lastSeq` 前进）同样如此。
   */
  progressKey: string;
  sessionId: string | null;
  since: number;
}

export interface UseStaleRunningResyncOptions {
  /**
   * 活跃流当前的事件游标（`recoveryActiveStream.lastSeq`）；无活跃流时传 `null`。
   *
   * **判据不能用「有没有活跃流」**：僵尸回合的 in-flight 占位仍在，`/recovery` 会一直
   * 返回 `activeStream`，于是「无活跃流才判定」这条永远不成立——用户既看不到
   * 「重新同步」，也没有别的权威收敛入口（`session-run-state-bar` 只在 `stale` 时
   * 渲染那个按钮）。只有真的产出新事件 `lastSeq` 才会前进，**停滞才是「没有进展」
   * 的证据**。
   */
  activeStreamLastSeq: number | null;
  /** 页面是否可见；不可见时不累计计时（回到前台重新起算）。 */
  isPageActive: boolean;
  /**
   * 会话级待办交互数（待审批 + 待回答）。
   *
   * `paused` 的两种来源靠它区分：> 0 = 真的在等用户处理（正常态，不判定）；
   * 0 = 可能是残留 paused（异常态，需要兜底入口）。
   */
  pendingInteractionCount: number;
  /** 「重新同步」动作：收敛服务端状态并刷新本地快照。 */
  onResync: () => Promise<void> | void;
  sessionId: string | null;
  /**
   * 远端会话忙状态。`running` 一律参与判定；`paused` 仅在无待办交互时参与
   * （见 `pendingInteractionCount`），避免把「等待审批 / 等待回答」误判为卡住。
   */
  status: 'running' | 'paused' | null | undefined;
}

export interface StaleRunningResync {
  /** 是否应展示「重新同步」入口。 */
  stale: boolean;
  /** 点击「重新同步」；内部串行化并重置计时。 */
  resync: () => void;
}

/**
 * 「重新同步」动作的统一包装：try → finally 收尾（**无 catch**：异常沿 promise 链上抛，
 * 与原语义一致）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持「无 catch 的 try」与 finally 子句，本 hook
 * 这处 try 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runResyncOnce(ctx: {
  onFinally: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  try {
    await ctx.run();
  } finally {
    ctx.onFinally();
  }
}

export function useStaleRunningResync(options: UseStaleRunningResyncOptions): StaleRunningResync {
  const {
    activeStreamLastSeq,
    isPageActive,
    onResync,
    pendingInteractionCount,
    sessionId,
    status,
  } = options;
  const [stale, setStale] = useState(false);
  const staleSinceRef = useRef<StaleRunningEntry | null>(null);
  const resyncingRef = useRef(false);

  // paused + 有待办交互是正常等待态（用户还没批准 / 还没回答），不能亮恢复入口；
  // paused + 待办为 0 则只可能是状态残留，与 running 同等对待。
  const isStaleCandidateStatus =
    status === 'running' || (status === 'paused' && pendingInteractionCount === 0);
  const isCandidate = isPageActive && isStaleCandidateStatus;
  // 无活跃流 → 60s；有活跃流但游标停滞 → 5 分钟（长工具执行的常态，见常量注释）。
  const thresholdMs =
    activeStreamLastSeq === null ? STALE_RUNNING_THRESHOLD_MS : STALLED_ACTIVE_STREAM_THRESHOLD_MS;
  const progressKey = `${sessionId ?? ''}:${activeStreamLastSeq ?? 'none'}`;

  // 计时 + 全部复位路径合并且仅此一个 effect：
  //   - 候选态中断（状态变化 / 页面切后台）→ 清空起点、stale 归位；
  //   - 会话切换 / 活跃流游标前进 → 同样重新起算（即使新旧会话同为候选态）；
  //   - 依赖 [isCandidate, progressKey, sessionId, thresholdMs]：任一变化都会重跑。
  useEffect(() => {
    if (!isCandidate) {
      staleSinceRef.current = null;
      setStale(false);
      return;
    }

    const entry = staleSinceRef.current;
    // 会话切换、或活跃流游标前进（真的有新事件）→ 起点作废重新起算，已置位的
    // stale 也必须归位：否则旧会话 / 上一段进展留下的「重新同步」会继续挂着。
    if (entry === null || entry.sessionId !== sessionId || entry.progressKey !== progressKey) {
      staleSinceRef.current = { progressKey, sessionId, since: Date.now() };
      setStale(false);
    }

    const timer = window.setInterval(() => {
      const current = staleSinceRef.current;
      if (current !== null && Date.now() - current.since >= thresholdMs) {
        setStale(true);
      }
    }, STALE_RUNNING_TICK_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [isCandidate, progressKey, sessionId, thresholdMs]);

  const resync = useCallback(() => {
    if (resyncingRef.current) {
      return;
    }
    resyncingRef.current = true;
    void (async () => {
      // try/finally 下沉到模块级 `runResyncOnce`（见其注释）。
      await runResyncOnce({
        onFinally: () => {
          resyncingRef.current = false;
          // 重新计时：给服务端收敛与随后几轮刷新留出窗口，避免按钮秒级重现。
          staleSinceRef.current = { progressKey, sessionId, since: Date.now() };
          setStale(false);
        },
        run: async () => {
          await onResync();
        },
      });
    })();
  }, [onResync, progressKey, sessionId]);

  return { resync, stale };
}
