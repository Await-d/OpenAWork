/**
 * `useSessionTerminals` — react state machine that mirrors a session's
 * `session_terminals` table for the ChatPage UI.
 *
 * - Hydrates on session change via `GET /sessions/:id/terminals`.
 * - `applyRunEvent` updates the in-memory map for `terminal_started`,
 *   `terminal_output`, and `terminal_exited` events received over the
 *   chat stream so the UI updates without polling.
 * - `kill(terminalId)` POSTs to the kill endpoint and applies an
 *   optimistic state update; the canonical status arrives via the
 *   matching `terminal_exited` event.
 *
 * 兜底同步（reconcile）：
 * `applyRunEvent` 只有在聊天流活着且事件确实送达时才生效。聊天流断线、
 * 后台标签页被浏览器节流、或者后端重启都会让本地 map 永远停在旧状态——
 * 表现就是"终端早就结束了，面板里还显示运行中"。为此这里额外维护一个
 * 低频兜底轮询，把服务端快照对齐回本地：
 *   - 有活跃终端时 10s 一次，纯空闲时 20s 一次（均带 ±20% 抖动）；
 *   - 页面不可见（`document.hidden`）时完全暂停，切回前台立刻对齐一次；
 *   - 失败按 2 的幂退避，最长 20s，成功后立即复位。
 *
 * 门控（`syncEnabled`）：
 * 上述所有**主动请求**（首次水合 + 兜底轮询 + 回前台对齐）都只在消费这些数据的面板
 * 确实可见时才有意义 —— 判定收在 `pages/chat-page/layout/terminal-sync-visibility.ts`。
 * `syncEnabled: false` 时本 hook 退化为「纯事件驱动」：只有 `applyRunEvent` 生效，
 * 一次网关请求都不发。开关的切换（面板打开）会立即触发一次水合，所以面板里看到的
 * 数据始终是被对齐过的。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  RunEvent,
  SessionTerminalStatus,
  StreamTerminalExitedChunk,
  StreamTerminalOutputChunk,
  StreamTerminalStartedChunk,
} from '@openAwork/shared';
import {
  killSessionTerminal,
  listSessionTerminals,
  listShellProfiles,
  renameSessionTerminal,
  type SessionTerminalView,
  type ShellProfileOption,
} from './terminals-api.js';
import { compareTerminalPriority } from './terminal-ownership.js';

export interface UseSessionTerminalsResult {
  /** Map keyed by terminalId for stable ordering and easy lookup. */
  terminals: SessionTerminalView[];
  /** Active terminals (status running or tmux-spawned). */
  runningCount: number;
  loading: boolean;
  /** Latest error message, if any. */
  error: string | null;
  /** Refetch from the server. Useful for the "refresh" button. */
  reload: () => void;
  /** Refetch without flipping `loading` — used by the reconcile loop. */
  refreshSilently: () => void;
  /**
   * Timestamp (ms) of the last successful server sync. The panel renders
   * "同步于 Xs 前" so users can tell whether the list is trustworthy.
   */
  lastSyncedAtMs: number | null;
  /** True while a silent reconcile round-trip is in flight. */
  syncing: boolean;
  /** Apply a single RunEvent to local state (called from chat stream loop). */
  applyRunEvent: (event: RunEvent) => void;
  /** Kill a terminal (optimistic). Returns the server response. */
  killTerminal: (terminalId: string) => Promise<void>;
  /** Kill several terminals in one batch (powers "全部终止"). */
  killTerminals: (terminalIds: readonly string[]) => Promise<void>;
  /** Rename a terminal. Updates local state optimistically. */
  renameTerminal: (terminalId: string, name: string | null) => Promise<void>;
  /** Remove a terminated terminal from local state (hides it from tabs). */
  dismissTerminal: (terminalId: string) => void;
  /** True while a kill request is in-flight for this terminal id. */
  pendingKillIds: Set<string>;
  /** 宿主级 shell 配置；空数组 = 不可用（面板不渲染 profile 下拉）。 */
  shellProfiles: ShellProfileOption[];
}

const ACTIVE_STATUSES: ReadonlySet<SessionTerminalStatus> = new Set(['running', 'tmux-spawned']);

/**
 * `terminal_output` 状态更新合并窗口。高输出命令/终端会让同一终端每 ~100ms
 * 产生一条 `terminal_output` 运行事件，逐条更新 ChatPage 顶层 state 会让整页
 * 持续重渲染；同一窗口内只保留该终端最新一条。
 */
export const TERMINAL_OUTPUT_STATE_FLUSH_MS = 250;

/** Reconcile cadence while at least one terminal is still active. */
const ACTIVE_RECONCILE_INTERVAL_MS = 10_000;
/** Reconcile cadence when nothing is running (still catches missed starts). */
const IDLE_RECONCILE_INTERVAL_MS = 20_000;
/** Upper bound for the failure backoff. */
const SYNC_ERROR_MAX_DELAY_MS = 20_000;
/** ±20% 抖动比例：把多客户端的轮询打点摊开。 */
const POLL_JITTER_RATIO = 0.2;

function withPollJitter(baseMs: number): number {
  const spread = baseMs * POLL_JITTER_RATIO;
  return Math.round(baseMs - spread + Math.random() * spread * 2);
}
/**
 * A locally-created row younger than this survives a server snapshot that
 * hasn't observed it yet. Without the grace window the `terminal_started`
 * SSE event racing ahead of DB visibility would make rows flicker out.
 */
const LOCAL_ROW_GRACE_MS = 15_000;

interface UseSessionTerminalsOptions {
  currentSessionId: string | null;
  gatewayUrl: string;
  token: string | null;
  /**
   * 是否允许主动请求（首次水合 + 兜底轮询 + 回前台对齐）。
   *
   * 默认 `true`（保持既有语义：调用方自己决定要不要采集）。宿主应传入
   * 「终端 / 后台任务面板是否可见」——见 `resolveTerminalsSyncEnabled`。
   * 传 `false` 时不发任何列表请求，只保留 chat 流事件驱动的本地更新；
   * 从 `false` 变 `true` 会立刻补一次水合。
   */
  syncEnabled?: boolean;
}

/**
 * 浅比较两个终端行，用于**跳过无变化的重渲染**。
 *
 * 列表接口是轮询接口（活跃期每 10s 一次，且只在面板可见时才跑）。如果每次都用服务端新解析出来的对象
 * 替换本地 map，`terminalsById` 引用必变 → `sortedTerminals` 重算 → 终端面板
 * 整棵子树重渲染，而每张卡片还内嵌一个把 `outputTail` 全文塞进去的 `<pre>`，
 * 单次重渲染的 DOM 文本量可达几百 KB。数据没变时复用旧对象引用即可让 React
 * 直接跳过。
 *
 * `shell` 是服务端每次新建的 `{ id, label }` 对象，引用比较必然不等，故按字段比。
 */
function sameTerminalRow(a: SessionTerminalView, b: SessionTerminalView): boolean {
  if (
    a.terminalId !== b.terminalId ||
    a.sessionId !== b.sessionId ||
    a.clientRequestId !== b.clientRequestId ||
    a.toolName !== b.toolName ||
    a.kind !== b.kind ||
    a.command !== b.command ||
    a.description !== b.description ||
    a.name !== b.name ||
    a.cwd !== b.cwd ||
    a.pid !== b.pid ||
    a.status !== b.status ||
    a.exitCode !== b.exitCode ||
    a.startedAtMs !== b.startedAtMs ||
    a.endedAtMs !== b.endedAtMs ||
    a.lastActivityMs !== b.lastActivityMs ||
    a.outputBytesTotal !== b.outputBytesTotal ||
    a.outputTail !== b.outputTail ||
    a.outputPath !== b.outputPath ||
    a.backend !== b.backend ||
    a.supportsResize !== b.supportsResize ||
    a.interactive !== b.interactive ||
    // 归属字段必须参与比较：`terminal_started` 事件先建本地行（老网关不带
    // source/persistent），后续列表快照补齐时若被判成「没变化」，就会复用无归属的
    // 旧对象 —— 用户的终端永远停在 Agent 组里，直到整页刷新。
    a.source !== b.source ||
    a.persistent !== b.persistent
  ) {
    return false;
  }
  const aShell = a.shell;
  const bShell = b.shell;
  if (aShell === bShell) return true;
  if (!aShell || !bShell) return false;
  return aShell.id === bShell.id && aShell.label === bShell.label;
}

/**
 * Merge a server snapshot into the local map.
 *
 * Server rows win, with two exceptions: rows with an in-flight kill keep
 * their optimistic local status, and very recent active local rows are
 * preserved when the snapshot predates them.
 *
 * 当合并结果与 `previous` 完全等价（逐行字段相同、增删均为零）时**原样返回
 * `previous`**，让 `setTerminalsById` 拿到相同引用、React 跳过重渲染。
 */
function mergeServerSnapshot(
  previous: Record<string, SessionTerminalView>,
  rows: readonly SessionTerminalView[],
  sessionId: string,
  pendingKillIds: ReadonlySet<string>,
  now: number,
): Record<string, SessionTerminalView> {
  const next: Record<string, SessionTerminalView> = {};
  const seen = new Set<string>();
  let mutated = false;

  for (const row of rows) {
    if (row.sessionId !== sessionId) continue;
    seen.add(row.terminalId);
    if (pendingKillIds.has(row.terminalId)) {
      const local = previous[row.terminalId];
      if (local) {
        next[row.terminalId] = local;
        continue;
      }
    }
    const local = previous[row.terminalId];
    if (local !== undefined && sameTerminalRow(local, row)) {
      // 复用旧引用：字段没变就不该让下游重渲染。
      next[row.terminalId] = local;
      continue;
    }
    next[row.terminalId] = row;
    mutated = true;
  }

  for (const [terminalId, local] of Object.entries(previous)) {
    if (seen.has(terminalId)) continue;
    if (ACTIVE_STATUSES.has(local.status) && now - local.startedAtMs < LOCAL_ROW_GRACE_MS) {
      next[terminalId] = local;
    }
  }

  if (!mutated && Object.keys(next).length === Object.keys(previous).length) {
    return previous;
  }
  return next;
}

/**
 * 终端同步 / 终止动作的统一包装：`run` 全流程留在 try 内，catch 交给 `onError`
 * （不传＝异常继续向上抛），finally 跑清理。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本 hook 2 处
 * 这类 try 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runTerminalsActionOnce(ctx: {
  onError?: (error: unknown) => void;
  onFinally?: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  try {
    await ctx.run();
  } catch (err) {
    if (!ctx.onError) {
      throw err;
    }
    ctx.onError(err);
  } finally {
    ctx.onFinally?.();
  }
}

export function useSessionTerminals(
  options: UseSessionTerminalsOptions,
): UseSessionTerminalsResult {
  const { currentSessionId, gatewayUrl, token, syncEnabled = true } = options;
  /**
   * 令牌走 ref，不进这些 effect 的依赖：JWT 轮换会改变 `token` 的值，若让它触发
   * 身份 effect，终端 map 会被清空（`setTerminalsById({})`）并在重新拉取完成前
   * 保持空态 —— `TerminalPane` 拿不到 active 终端，`InteractiveTerminalView` 整个
   * 卸载再重建（xterm 销毁、WS 重连、焦点丢失，正在跑的 TUI 被重置）。请求时读
   * 最新值即可；只有「有没有令牌」的变化才需要重置 / 重拉。
   */
  const tokenRef = useRef(token);
  const hasToken = token !== null;
  const [terminalsById, setTerminalsById] = useState<Record<string, SessionTerminalView>>({});
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSyncedAtMs, setLastSyncedAtMs] = useState<number | null>(null);
  const [pendingKills, setPendingKills] = useState<Set<string>>(() => new Set());
  // Used to bump a reload nonce so callers can imperatively refetch.
  const [reloadNonce, setReloadNonce] = useState(0);
  // Bumped after every reconcile attempt to re-arm the polling timer even
  // when the snapshot didn't change any state.
  const [syncTick, setSyncTick] = useState(0);
  const [shellProfiles, setShellProfiles] = useState<ShellProfileOption[]>([]);
  const inflightController = useRef<AbortController | null>(null);
  // Mirrors `pendingKills` for use inside async callbacks without adding a
  // dependency that would re-create `runSync` (and restart the loop).
  const pendingKillsRef = useRef<Set<string>>(pendingKills);
  // 渲染期直接写 ref 会被 React Compiler 判为 "Cannot access refs during render" 并放弃
  // 优化整个 hook；读取点全在异步回调里（至少晚于提交），故改为 effect 同步。
  useEffect(() => {
    tokenRef.current = token;
    pendingKillsRef.current = pendingKills;
  }, [pendingKills, token]);

  const failureCountRef = useRef(0);
  // Last `reloadNonce` handled by the reload effect below. Lets the effect
  // tell "an imperative reload was requested" apart from "the identity
  // changed", so a session switch never fires a second, redundant sync.
  const handledReloadNonceRef = useRef(0);
  // `terminal_output` 合并窗口的待处理块（同一终端只保留最新一条）与定时器。
  // 终端的实时数据面走各自的 WS/SSE 流，这里只负责列表/卡片状态，故可以合帧。
  const pendingOutputChunksRef = useRef(new Map<string, StreamTerminalOutputChunk>());
  const outputFlushTimerRef = useRef<number | null>(null);

  const flushPendingTerminalOutput = useCallback(() => {
    if (outputFlushTimerRef.current !== null) {
      window.clearTimeout(outputFlushTimerRef.current);
      outputFlushTimerRef.current = null;
    }
    const pending = [...pendingOutputChunksRef.current.values()];
    pendingOutputChunksRef.current.clear();
    if (pending.length === 0) {
      return;
    }
    setTerminalsById((previous) => {
      let next: Record<string, SessionTerminalView> | null = null;
      for (const chunk of pending) {
        const existing = (next ?? previous)[chunk.terminalId];
        if (!existing) {
          continue;
        }
        if (next === null) {
          next = { ...previous };
        }
        next[chunk.terminalId] = {
          ...existing,
          outputTail: chunk.outputTail,
          outputBytesTotal: Math.max(existing.outputBytesTotal, chunk.outputBytesTotal),
          lastActivityMs: Math.max(existing.lastActivityMs, chunk.occurredAt ?? Date.now()),
        };
      }
      return next ?? previous;
    });
  }, []);

  useEffect(() => {
    return () => {
      if (outputFlushTimerRef.current !== null) {
        window.clearTimeout(outputFlushTimerRef.current);
        outputFlushTimerRef.current = null;
      }
      pendingOutputChunksRef.current.clear();
    };
  }, []);

  // shell profile 列表是宿主级的，与会话无关：刻意不依赖 currentSessionId，
  // 否则每次切会话都会重取一份内容完全相同的列表。
  useEffect(() => {
    const currentToken = tokenRef.current;
    if (currentToken === null) {
      setShellProfiles([]);
      return;
    }
    const controller = new AbortController();
    void listShellProfiles({ gatewayUrl, token: currentToken, signal: controller.signal })
      .then((profiles) => {
        if (!controller.signal.aborted) setShellProfiles(profiles);
      })
      .catch(() => {
        if (!controller.signal.aborted) setShellProfiles([]);
      });
    return () => controller.abort();
  }, [gatewayUrl, hasToken]);

  const hasActiveTerminals = useMemo(
    () => Object.values(terminalsById).some((t) => ACTIVE_STATUSES.has(t.status)),
    [terminalsById],
  );

  /**
   * One reconcile round-trip. `initial` drives the hydration spinner,
   * `silent` is the background path and only flips `syncing`.
   */
  const runSync = useCallback(
    async (mode: 'initial' | 'silent'): Promise<void> => {
      const currentToken = tokenRef.current;
      if (!currentSessionId || currentToken === null) return;

      inflightController.current?.abort();
      const controller = new AbortController();
      inflightController.current = controller;
      if (mode === 'initial') setLoading(true);
      else setSyncing(true);

      // try/catch/finally 下沉到模块级 `runTerminalsActionOnce`（见其注释）。
      await runTerminalsActionOnce({
        onError: (err) => {
          if (controller.signal.aborted) return;
          if (err instanceof DOMException && err.name === 'AbortError') return;
          setError(err instanceof Error ? err.message : String(err));
          failureCountRef.current += 1;
        },
        onFinally: () => {
          if (!controller.signal.aborted) {
            if (mode === 'initial') setLoading(false);
            else setSyncing(false);
          }
          setSyncTick((prev) => prev + 1);
        },
        run: async () => {
          const payload = await listSessionTerminals({
            gatewayUrl,
            sessionId: currentSessionId,
            token: currentToken,
            limit: 50,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          setTerminalsById((previous) =>
            mergeServerSnapshot(
              previous,
              payload.terminals,
              currentSessionId,
              pendingKillsRef.current,
              Date.now(),
            ),
          );
          setError(null);
          failureCountRef.current = 0;
          setLastSyncedAtMs(Date.now());
        },
      });
    },
    [currentSessionId, gatewayUrl],
  );

  // 身份变化（切会话 / 换网关 / 登出）：只清空本地快照。
  //
  // 首次水合由下面的门控 effect 负责（它随 `syncEnabled` 的开关重跑）。
  // 清空**只**随身份变化发生 —— `syncEnabled` 的开关（面板收起 / 展开）绝不能
  // 顺带清空：收起面板时清空会让顶栏 chip 的运行中计数瞬间归零，展开时清空则让
  // 面板先闪一帧空列表。两者由下面的门控 effect 单独处理。
  useEffect(() => {
    // Reset on session switch — never show terminals from a different chat.
    setTerminalsById({});
    setError(null);
    setPendingKills(new Set());
    setLastSyncedAtMs(null);
    failureCountRef.current = 0;
    setLoading(false);
    setSyncing(false);

    return () => {
      inflightController.current?.abort();
      inflightController.current = null;
    };
  }, [currentSessionId, gatewayUrl, hasToken]);

  /**
   * 门控水合：会话就绪 **且** 消费方可见时拉一次。
   *
   * 从 `syncEnabled: false` → `true`（用户展开终端面板、切到「后台任务」tab）时
   * 这个 effect 会重新执行，因此面板一打开就立刻拿到被对齐过的快照；隐藏期间
   * 完全不发请求（详见文件头「门控」一节）。
   */
  useEffect(() => {
    if (!currentSessionId || !hasToken || !syncEnabled) return;
    void runSync('initial');
  }, [currentSessionId, gatewayUrl, hasToken, runSync, syncEnabled]);

  // `reload()` 只负责重新拉取，**不**重置本地快照。
  //
  // 之前这个 effect 与上面的身份 effect 合二为一，`reloadNonce` 自增会把
  // `terminalsById` 清空，`activeTerminalCount` 因此出现一次瞬时 0；
  // `TerminalPanel` 的「运行中数量 >0 → 0」effect 会把整个抽屉收起，
  // 于是建第 2 个终端时面板自动折叠（D-1）。重置只允许随身份变化发生。
  useEffect(() => {
    if (handledReloadNonceRef.current === reloadNonce) return;
    handledReloadNonceRef.current = reloadNonce;
    if (!currentSessionId || !hasToken) return;
    // `runSync` 自身会 abort 上一个 in-flight 请求，所以这里不需要额外的
    // abort 清理闭包——它只属于身份 effect（会话切换 / 卸载）。
    void runSync('initial');
  }, [reloadNonce, currentSessionId, hasToken, runSync]);

  // 兜底 reconcile 循环。延迟同时承担两个职责：常态轮询周期 + 失败退避。
  //
  // `syncEnabled === false`（面板不可见）时**不重臂**：整个循环就此停住，直到
  // 面板再次打开由门控水合 effect 重新拉起。
  useEffect(() => {
    if (!currentSessionId || !hasToken || !syncEnabled) return;

    const baseDelay = hasActiveTerminals
      ? ACTIVE_RECONCILE_INTERVAL_MS
      : IDLE_RECONCILE_INTERVAL_MS;
    const backoffDelay = baseDelay * 2 ** failureCountRef.current;
    // 失败退避不给抖动（已经在退避了，再随机只会让行为不可预期）；正常轮询
    // 给 ±20% 抖动，避免多客户端（桌面端 + 多个浏览器标签 + 移动端）在同一
    // 毫秒集中打网关，把单线程事件循环顶出周期性尖刺。
    const delay =
      failureCountRef.current > 0
        ? Math.min(backoffDelay, SYNC_ERROR_MAX_DELAY_MS)
        : withPollJitter(baseDelay);

    const timer = window.setTimeout(() => {
      // 后台标签页不做无谓请求；切回前台时由 visibilitychange 立刻补一次。
      if (typeof document !== 'undefined' && document.hidden) return;
      void runSync('silent');
    }, delay);

    return () => window.clearTimeout(timer);
  }, [currentSessionId, hasToken, syncEnabled, hasActiveTerminals, runSync, syncTick]);

  // 回到前台时立刻对齐一次，避免用户看到离开期间积压的过期状态。
  // 面板不可见时不装监听：`syncEnabled` 转 true 时会由门控水合 effect 对齐。
  useEffect(() => {
    if (!currentSessionId || !hasToken || !syncEnabled) return;
    const onVisibilityChange = (): void => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void runSync('silent');
      // 轮询定时器在 `document.hidden` 期间触发时直接 return、不重臂，而它的
      // effect 依赖都没变也不会重排 —— 后台停留足够久后轮询就永久停了。
      // 这里补一次 bump 强制重排定时器，让轮询恢复。放在回前台侧（而非
      // hidden 分支）可避免「setSyncTick → 重排 → 再 hidden → 再 bump」的自激循环。
      setSyncTick((tick) => tick + 1);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onVisibilityChange);
    };
  }, [currentSessionId, hasToken, syncEnabled, runSync]);

  const applyRunEvent = useCallback(
    (event: RunEvent) => {
      if (
        event.type !== 'terminal_started' &&
        event.type !== 'terminal_output' &&
        event.type !== 'terminal_exited'
      ) {
        return;
      }
      // Ignore events from a different session that may leak through a
      // shared stream channel.
      if (
        event.type === 'terminal_started' &&
        currentSessionId &&
        event.sessionId !== currentSessionId
      ) {
        return;
      }

      if (event.type === 'terminal_output') {
        // 合并窗口：同一终端只保留最新一条，窗口结束统一更新一次 state。
        const outEvent = event as StreamTerminalOutputChunk;
        pendingOutputChunksRef.current.set(outEvent.terminalId, outEvent);
        if (outputFlushTimerRef.current === null) {
          outputFlushTimerRef.current = window.setTimeout(() => {
            outputFlushTimerRef.current = null;
            flushPendingTerminalOutput();
          }, TERMINAL_OUTPUT_STATE_FLUSH_MS);
        }
        return;
      }

      // started / exited 立即生效：先冲掉待处理输出，避免旧 tail 覆盖新状态。
      flushPendingTerminalOutput();

      setTerminalsById((previous) => {
        if (event.type === 'terminal_started') {
          const startedEvent = event as StreamTerminalStartedChunk;
          const existing = previous[startedEvent.terminalId];
          /**
           * 归属字段沿用「事件优先、其次已有值」：老网关的启动事件不带这两个字段，
           * 直接用 undefined 覆盖会把列表快照补上的 source 抹掉，用户的终端于是
           * 在下一拍事件到达时又跳回 Agent 组。
           */
          const startedSource = startedEvent.source ?? existing?.source;
          const startedPersistent = startedEvent.persistent ?? existing?.persistent;
          const next: SessionTerminalView = {
            ...(existing ?? {
              terminalId: startedEvent.terminalId,
              sessionId: startedEvent.sessionId,
              toolName: startedEvent.toolName,
              kind: startedEvent.kind,
              command: startedEvent.command,
              cwd: startedEvent.cwd,
              status: 'running' as SessionTerminalStatus,
              startedAtMs: startedEvent.startedAtMs,
              lastActivityMs: startedEvent.startedAtMs,
              outputBytesTotal: 0,
              outputTail: '',
            }),
            terminalId: startedEvent.terminalId,
            sessionId: startedEvent.sessionId,
            toolName: startedEvent.toolName,
            kind: startedEvent.kind,
            command: startedEvent.command,
            cwd: startedEvent.cwd,
            ...(startedEvent.description ? { description: startedEvent.description } : {}),
            ...(startedEvent.clientRequestId
              ? { clientRequestId: startedEvent.clientRequestId }
              : {}),
            startedAtMs: startedEvent.startedAtMs,
            lastActivityMs: existing?.lastActivityMs ?? startedEvent.startedAtMs,
            ...(startedSource !== undefined ? { source: startedSource } : {}),
            ...(startedPersistent !== undefined ? { persistent: startedPersistent } : {}),
          };
          return { ...previous, [startedEvent.terminalId]: next };
        }
        // terminal_exited
        const exitEvent = event as StreamTerminalExitedChunk;
        const existing = previous[exitEvent.terminalId];
        if (!existing) return previous;
        return {
          ...previous,
          [exitEvent.terminalId]: {
            ...existing,
            status: exitEvent.status,
            ...(exitEvent.exitCode !== undefined ? { exitCode: exitEvent.exitCode } : {}),
            endedAtMs: exitEvent.endedAtMs,
            lastActivityMs: exitEvent.endedAtMs,
          },
        };
      });
    },
    [currentSessionId, flushPendingTerminalOutput],
  );

  const killTerminal = useCallback(
    async (terminalId: string) => {
      const currentToken = tokenRef.current;
      if (!currentSessionId || currentToken === null) return;
      setPendingKills((prev) => {
        const next = new Set(prev);
        next.add(terminalId);
        return next;
      });
      // Optimistic: mark the row's status as 'killed' so the UI updates
      // immediately. The canonical status comes back through the
      // terminal_exited RunEvent emitted by spawnAndCollect's resolution.
      setTerminalsById((previous) => {
        const existing = previous[terminalId];
        if (!existing) return previous;
        return {
          ...previous,
          [terminalId]: { ...existing, status: 'killed' as SessionTerminalStatus },
        };
      });
      // try/catch/finally 下沉到模块级 `runTerminalsActionOnce`（见其注释）。
      await runTerminalsActionOnce({
        onError: (err) => {
          setError(err instanceof Error ? err.message : String(err));
        },
        onFinally: () => {
          setPendingKills((prev) => {
            const next = new Set(prev);
            next.delete(terminalId);
            return next;
          });
        },
        run: async () => {
          const response = await killSessionTerminal({
            gatewayUrl,
            sessionId: currentSessionId,
            terminalId,
            token: currentToken,
          });
          if (response.terminal) {
            setTerminalsById((previous) => ({
              ...previous,
              [terminalId]: response.terminal as SessionTerminalView,
            }));
          }
        },
      });
    },
    [currentSessionId, gatewayUrl],
  );

  const killTerminals = useCallback(
    async (terminalIds: readonly string[]) => {
      // 串行之外的并行请求都在各自分支内处理错误，这里只做 fan-out。
      await Promise.all(terminalIds.map((terminalId) => killTerminal(terminalId)));
    },
    [killTerminal],
  );

  const reload = useCallback(() => {
    setReloadNonce((prev) => prev + 1);
  }, []);

  const refreshSilently = useCallback(() => {
    void runSync('silent');
  }, [runSync]);

  const renameTerminalFn = useCallback(
    async (terminalId: string, name: string | null) => {
      const currentToken = tokenRef.current;
      if (!currentSessionId || currentToken === null) return;
      // Optimistic update
      setTerminalsById((previous) => {
        const existing = previous[terminalId];
        if (!existing) return previous;
        const updated = { ...existing };
        if (name && name.trim().length > 0) {
          updated.name = name.trim();
        } else {
          delete updated.name;
        }
        return { ...previous, [terminalId]: updated };
      });
      try {
        const response = await renameSessionTerminal({
          gatewayUrl,
          sessionId: currentSessionId,
          terminalId,
          token: currentToken,
          name,
        });
        if (response.terminal) {
          setTerminalsById((previous) => ({
            ...previous,
            [terminalId]: response.terminal as SessionTerminalView,
          }));
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [currentSessionId, gatewayUrl],
  );

  const dismissTerminal = useCallback((terminalId: string) => {
    setTerminalsById((previous) => {
      // 同 QuickTerminalPanel：编译器不支持 computed key 解构，改用「浅拷贝 +
      // delete」，语义等价（不动 `previous`，返回不含该键的新对象）。
      const rest = { ...previous };
      delete rest[terminalId];
      return rest;
    });
  }, []);

  const sortedTerminals = useMemo<SessionTerminalView[]>(() => {
    // Defensive sessionId filter: when the user switches sessions there
    // is a tick where `currentSessionId` updates but `terminalsById`
    // hasn't been reset yet (effect runs after commit). Without this
    // filter, downstream views would mount SSE / send POSTs against
    // a stale session id, producing 404s like
    //   GET /sessions/<new>/terminals/<old-term>/stream → 404
    const list = Object.values(terminalsById);
    const filtered = currentSessionId ? list.filter((t) => t.sessionId === currentSessionId) : list;
    // 用户自己开的终端始终排在 agent 终端之前（同组内新的在前）：agent 一轮里
    // 跑十几条 bash 时，纯按创建时间倒序会把用户终端顶出可视区，用户找不到
    // 自己那个。判据与分屏 tab 条 / 列表分组共用 `compareTerminalPriority`。
    return filtered.sort(compareTerminalPriority);
  }, [terminalsById, currentSessionId]);

  const runningCount = useMemo(
    () => sortedTerminals.filter((t) => ACTIVE_STATUSES.has(t.status)).length,
    [sortedTerminals],
  );

  return {
    terminals: sortedTerminals,
    runningCount,
    loading,
    error,
    reload,
    refreshSilently,
    lastSyncedAtMs,
    syncing,
    applyRunEvent,
    killTerminal,
    killTerminals,
    renameTerminal: renameTerminalFn,
    dismissTerminal,
    pendingKillIds: pendingKills,
    shellProfiles,
  };
}
