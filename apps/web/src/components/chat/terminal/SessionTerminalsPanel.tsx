/**
 * Session terminals panel — the popover that shows every bash /
 * background bash / tmux pseudo-terminal tracked for the current chat
 * session. Triggered from a chip in `ChatTopBar`.
 *
 * UX notes:
 *  - Active terminals (status `running` / `tmux-spawned`) sort to the
 *    top with a pulsing dot indicator.
 *  - Each row exposes an inline output preview (last 4KB) and a Kill
 *    button; closed rows expose a Delete button to clean up history.
 *  - Output is rendered in a mono font box with `white-space: pre-wrap`
 *    so wide log lines stay readable without horizontal scroll.
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import type { SessionTerminalStatus } from '@openAwork/shared';
import type { SessionTerminalView } from '../../conversation-runtime/terminals/terminals-api.js';
import {
  closeTerminal,
  restartSessionTerminal,
  deleteSessionTerminal,
  closeAllSessionTerminals,
} from '../../conversation-runtime/terminals/terminals-api.js';
import { InteractiveTerminalView } from './InteractiveTerminalView.js';
import { isUserTerminal } from '../../conversation-runtime/terminals/terminal-ownership.js';
import { useHorizontalWheelScroll } from '../../../hooks/use-horizontal-wheel-scroll.js';
import {
  TerminalListNoMatch,
  TerminalListToolbar,
  filterSessionTerminals,
  useSessionTerminalFilter,
} from './TerminalListToolbar.js';
import { PinIcon } from './TerminalIcons.js';

interface SessionTerminalsPanelProps {
  open: boolean;
  onClose: () => void;
  /**
   * 触发按钮的 ref。Panel 用 fixed 定位 + getBoundingClientRect 计算
   * 弹出位置,从而独立于父级 layout — 即使顶栏 chip 因为换行 / 压缩
   * 落在意外位置,popover 也始终贴在按钮下方且不会被父级 overflow:
   * hidden 截断。
   */
  anchorRef?: React.RefObject<HTMLElement | null>;
  terminals: SessionTerminalView[];
  loading: boolean;
  error: string | null;
  pendingKillIds: Set<string>;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onReload: () => void;
  gatewayUrl: string;
  token: string | null;
  sessionId: string | null;
  /** True while the background reconcile round-trip is in flight. */
  syncing?: boolean;
  /**
   * Timestamp (ms) of the last successful server sync. 面板用它渲染
   * "同步于 Xs 前"，让用户能判断列表是否可信（断线时不再显示一个
   * 静默过期的列表）。
   */
  lastSyncedAtMs?: number | null;
}

const STATUS_LABELS: Record<SessionTerminalStatus, string> = {
  running: '运行中',
  idle: '空闲',
  exited: '已退出',
  aborted: '已取消',
  timeout: '超时',
  spawn_error: '启动失败',
  killed: '已终止',
  stale: '已失效',
  'tmux-spawned': 'tmux 在运行',
  'tmux-killed': 'tmux 已关闭',
};

const STATUS_COLORS: Record<SessionTerminalStatus, { fg: string; bg: string; dot: string }> = {
  running: {
    fg: 'var(--success)',
    bg: 'color-mix(in srgb, var(--success) 18%, transparent)',
    dot: 'var(--success)',
  },
  idle: {
    fg: 'var(--aux)',
    bg: 'color-mix(in srgb, var(--aux) 14%, transparent)',
    dot: 'var(--aux)',
  },
  exited: {
    fg: 'var(--fg-default)',
    bg: 'color-mix(in srgb, var(--fg-muted) 12%, transparent)',
    dot: 'var(--fg-muted)',
  },
  aborted: {
    fg: 'var(--warning)',
    bg: 'color-mix(in srgb, var(--warning) 18%, transparent)',
    dot: 'var(--warning)',
  },
  timeout: {
    fg: 'var(--warning)',
    bg: 'color-mix(in srgb, var(--warning) 18%, transparent)',
    dot: 'var(--warning)',
  },
  spawn_error: {
    fg: 'var(--danger)',
    bg: 'color-mix(in srgb, var(--danger) 18%, transparent)',
    dot: 'var(--danger)',
  },
  killed: {
    fg: 'var(--danger)',
    bg: 'color-mix(in srgb, var(--danger) 18%, transparent)',
    dot: 'var(--danger)',
  },
  stale: {
    fg: 'var(--fg-muted)',
    bg: 'color-mix(in srgb, var(--fg-muted) 10%, transparent)',
    dot: 'var(--fg-muted)',
  },
  'tmux-spawned': {
    fg: 'var(--aux)',
    bg: 'color-mix(in srgb, var(--aux) 18%, transparent)',
    dot: 'var(--aux)',
  },
  'tmux-killed': {
    fg: 'var(--fg-muted)',
    bg: 'color-mix(in srgb, var(--fg-muted) 10%, transparent)',
    dot: 'var(--fg-muted)',
  },
};

const ACTIVE_STATUSES = new Set<SessionTerminalStatus>(['running', 'idle', 'tmux-spawned']);

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** 相对时间文案："刚刚" / "12 秒前" / "3 分钟前"。 */
function formatRelativeSync(lastSyncedAtMs: number | null | undefined, now: number): string {
  if (typeof lastSyncedAtMs !== 'number') return '尚未同步';
  const deltaMs = Math.max(0, now - lastSyncedAtMs);
  if (deltaMs < 1_000) return '刚刚同步';
  const seconds = Math.floor(deltaMs / 1_000);
  if (seconds < 60) return `${seconds} 秒前同步`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前同步`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时前同步`;
}

function formatDuration(startedAtMs: number, endedAtMs?: number): string {
  const end = endedAtMs ?? Date.now();
  const ms = Math.max(0, end - startedAtMs);
  if (ms < 1_000) return `${ms} ms`;
  const s = ms / 1_000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const remainingS = Math.floor(s % 60);
  return `${m}m ${remainingS}s`;
}

function StatusBadge({ status }: { status: SessionTerminalStatus }) {
  const palette = STATUS_COLORS[status];
  const label = STATUS_LABELS[status] ?? status;
  const isActive = ACTIVE_STATUSES.has(status);
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        padding: '2px 8px',
        borderRadius: 9999,
        fontSize: 11,
        fontWeight: 600,
        color: palette.fg,
        background: palette.bg,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: palette.dot,
          animation: isActive ? 'pulse 1.4s ease-in-out infinite' : undefined,
        }}
      />
      {label}
    </span>
  );
}

function TerminalRow({
  terminal,
  pendingKill,
  onKill,
  onDelete,
  onRestart,
  gatewayUrl,
  token,
  sessionId,
  onClose,
}: {
  terminal: SessionTerminalView;
  pendingKill: boolean;
  onKill: () => void;
  onDelete: (() => Promise<void>) | null;
  /** 已结束的持久终端：原地重启（同一 terminalId，保留回放缓冲）。 */
  onRestart?: (() => Promise<void>) | null;
  gatewayUrl: string;
  token: string | null;
  sessionId: string | null;
  onClose: (terminalId: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const isActive = ACTIVE_STATUSES.has(terminal.status);
  // Persistent terminals (kind 'foreground' from spawnPersistentTerminal)
  // can be typed into. We can't query the metadata flag from the public
  // payload, but we can rely on `toolName === 'quick_terminal'` for user
  // tabs and on a heuristic for agent persistent shells. For now treat
  // any active foreground terminal as input-capable; the backend gates
  // the actual stdin write and replies with `terminal_not_persistent`
  // for one-shot agent commands so the UI just silently no-ops.
  const inputEnabled = isActive && terminal.kind === 'foreground';
  return (
    <li
      style={{
        listStyle: 'none',
        padding: '10px 12px',
        borderBottom: '1px solid var(--border-subtle)',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minWidth: 0,
        }}
      >
        <StatusBadge status={terminal.status} />
        {/*
          固定标识：与 tab 条同源（`PinIcon` + accent 语义），否则用户在 tab 条上固定后
          打开本面板会看不到任何区别 —— 而列表正是按 `pinned_at_ms` 置顶的，没有标记时
          「为什么它排在最前」就完全无解。

          这里只做**只读**标识，不提供固定 / 取消固定按钮：固定是「把常驻终端钉住」的
          低频操作，入口统一收在 tab 条的右键菜单里，两处各放一份会让「哪个才是权威入口」
          变得含糊。
        */}
        {terminal.pinned === true ? (
          <span
            title="已固定：置顶显示，且不会被「关闭其他 / 关闭全部」关掉"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              flexShrink: 0,
              padding: '1px 6px',
              border: '1px solid var(--accent-border)',
              borderRadius: 4,
              background: 'var(--accent-muted)',
              color: 'var(--accent)',
              fontSize: 10,
              fontWeight: 600,
              whiteSpace: 'nowrap',
            }}
          >
            <PinIcon size={10} />
            固定
          </span>
        ) : null}
        <code
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            whiteSpace: 'nowrap',
            textOverflow: 'ellipsis',
            fontSize: 12,
            fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, monospace)',
            color: 'var(--fg-strong)',
          }}
          title={terminal.command}
        >
          {terminal.name || terminal.description || terminal.command}
        </code>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          style={{
            fontSize: 11,
            border: '1px solid var(--border-subtle)',
            background: 'transparent',
            color: 'var(--fg-default)',
            padding: '3px 8px',
            borderRadius: 5,
            cursor: 'pointer',
          }}
        >
          {expanded ? '收起' : '详情'}
        </button>
        {onRestart ? (
          <button
            type="button"
            title="在同一终端里重建 Shell（保留退出前的输出）"
            onClick={() => {
              setRestartError(null);
              onRestart()
                .then(() => setRestartError(null))
                .catch((error: unknown) => {
                  setRestartError(error instanceof Error ? error.message : String(error));
                });
            }}
            style={{
              fontSize: 11,
              border: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)',
              background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
              color: 'var(--accent)',
              padding: '3px 8px',
              borderRadius: 5,
              cursor: 'pointer',
            }}
          >
            重启
          </button>
        ) : null}
        {isActive ? (
          <button
            type="button"
            disabled={pendingKill}
            onClick={onKill}
            style={{
              fontSize: 11,
              border: '1px solid color-mix(in srgb, var(--danger) 50%, transparent)',
              background: 'color-mix(in srgb, var(--danger) 14%, transparent)',
              color: 'var(--danger)',
              padding: '3px 8px',
              borderRadius: 5,
              cursor: pendingKill ? 'wait' : 'pointer',
              opacity: pendingKill ? 0.6 : 1,
            }}
          >
            {pendingKill ? '终止中…' : '终止'}
          </button>
        ) : onDelete ? (
          <button
            type="button"
            onClick={() => {
              void onDelete();
            }}
            style={{
              fontSize: 11,
              border: '1px solid var(--border-subtle)',
              background: 'transparent',
              color: 'var(--fg-muted)',
              padding: '3px 8px',
              borderRadius: 5,
              cursor: 'pointer',
            }}
          >
            清理
          </button>
        ) : null}
      </div>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 12,
          fontSize: 11,
          color: 'var(--fg-muted)',
        }}
      >
        <span title="工具">{terminal.toolName}</span>
        <span
          title="工作目录"
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            maxWidth: 280,
          }}
        >
          {terminal.cwd}
        </span>
        {terminal.pid !== undefined ? <span>pid {terminal.pid}</span> : null}
        <span>{formatDuration(terminal.startedAtMs, terminal.endedAtMs)}</span>
        {terminal.outputBytesTotal > 0 ? (
          <span>{formatBytes(terminal.outputBytesTotal)} 输出</span>
        ) : null}
        {terminal.exitCode !== undefined ? <span>exit {terminal.exitCode}</span> : null}
      </div>
      {restartError ? (
        <span role="alert" style={{ fontSize: 11, color: 'var(--danger)' }}>
          {restartError}
        </span>
      ) : null}
      {expanded ? (
        <div
          style={{
            border: '1px solid var(--border-subtle)',
            borderRadius: 6,
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <div
            style={{
              height: 240,
              background: 'var(--bg-base)',
            }}
          >
            <InteractiveTerminalView
              gatewayUrl={gatewayUrl}
              token={token}
              sessionId={sessionId}
              terminal={terminal}
              inputEnabled={inputEnabled}
            />
          </div>
          {isActive && inputEnabled ? (
            <div
              style={{
                padding: '4px 10px',
                fontSize: 10.5,
                color: 'var(--fg-muted)',
                background: 'var(--bg-overlay)',
                borderTop: '1px solid var(--border-subtle)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <span>👆 直接输入命令并回车 · 完整 PTY 暂未支持(vim/top 等可能异常)</span>
              <button
                type="button"
                onClick={() => {
                  void onClose(terminal.terminalId);
                }}
                style={{
                  fontSize: 10.5,
                  border: '1px solid var(--border-subtle)',
                  background: 'transparent',
                  color: 'var(--fg-default)',
                  padding: '2px 8px',
                  borderRadius: 4,
                  cursor: 'pointer',
                }}
              >
                关闭终端
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** popover 与视口边缘之间的最小间隙（px）。 */
const POPOVER_VIEWPORT_MARGIN = 8;

/** popover 与锚点之间的垂直间隙（px）。 */
const POPOVER_ANCHOR_GAP = 6;

export interface TerminalChipPositionInput {
  anchorRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
  viewportWidth: number;
  viewportHeight: number;
  /** 首帧尺寸未知时传 0，由后续实测值覆盖。 */
  popoverWidth: number;
  popoverHeight: number;
  /** 与视口边缘的最小间隙，默认 {@link POPOVER_VIEWPORT_MARGIN}。 */
  margin?: number;
}

/**
 * 计算「会话终端」popover 的 fixed 定位坐标（纯函数，便于单测）。
 *
 * 历史缺陷（T-13 / D-4）：旧实现只按 `right: window.innerWidth - anchor.right`
 * 锚定，没有左边界夹取；375px 下 chip 靠左（anchor.right ≈ 111）而 popover 宽
 * 343px，左边缘被推到 -232px（屏幕外）。
 *
 * 语义：
 *  - 水平：优先右边缘对齐锚点右边缘（保留既有手感）；右侧放不下时改为
 *    左对齐锚点，最后统一夹取到 `[margin, viewportWidth - popoverWidth - margin]`
 *    —— 任何一边都不越出视口。
 *  - 垂直：默认贴在锚点下方（+6px）；下方空间不足时翻转到锚点上方，并夹取
 *    到 `≥ margin`。
 */
export function computeTerminalChipPosition(input: TerminalChipPositionInput): {
  left: number;
  top: number;
} {
  const { anchorRect, viewportWidth, viewportHeight, popoverWidth, popoverHeight } = input;
  const margin = input.margin ?? POPOVER_VIEWPORT_MARGIN;
  const maxLeft = Math.max(margin, viewportWidth - popoverWidth - margin);

  // 右对齐放不下（左边缘会越界）时，退回锚点左对齐，再统一夹取。
  const rightAlignedLeft = anchorRect.right - popoverWidth;
  const preferredLeft = rightAlignedLeft >= margin ? rightAlignedLeft : anchorRect.left;
  const left = Math.min(Math.max(preferredLeft, margin), maxLeft);

  const belowTop = anchorRect.bottom + POPOVER_ANCHOR_GAP;
  const flippedTop = anchorRect.top - popoverHeight - POPOVER_ANCHOR_GAP;
  const top = Math.max(
    margin,
    belowTop + popoverHeight + margin > viewportHeight ? flippedTop : belowTop,
  );

  return { left, top };
}

/**
 * 批量终止 / 批量清理的统一包装：置 batchBusy → try → finally 清 batchBusy（可附带
 * 一次刷新）。原代码**没有 catch**（异常向上抛），保持同一语义。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本组件多处
 * 这类动作会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runBatchTerminalActionOnce(ctx: {
  setBusy: (busy: boolean) => void;
  onFinally?: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setBusy(true);
  try {
    await ctx.run();
  } finally {
    ctx.setBusy(false);
    ctx.onFinally?.();
  }
}

export function SessionTerminalsPanel({
  open,
  onClose,
  anchorRef,
  terminals,
  loading,
  error,
  pendingKillIds,
  onKillTerminal,
  onReload,
  gatewayUrl,
  token,
  sessionId,
  syncing = false,
  lastSyncedAtMs = null,
}: SessionTerminalsPanelProps) {
  // ── 能力：状态筛选 + 关键字过滤 + 批量处置 ─────────────────────────
  const filter = useSessionTerminalFilter();
  // 列表是双轴滚动区（窄弹层 / 长命令），横向溢出时鼠标滚轮只产生纵向增量，用户只能
  // 去拖那条细滚动条。`respectVerticalScroll` 保证纵向还有内容可滚时依旧竖着翻列表。
  const { attachRef: attachListRef } = useHorizontalWheelScroll<HTMLUListElement>({
    respectVerticalScroll: true,
  });
  const [batchBusy, setBatchBusy] = useState(false);
  /**
   * Agent 终端分组的展开态：`null` = 用户还没手动切过，按「有没有我的终端」自动决定
   * （有 → 折叠，让用户的终端占住首屏；没有 → 展开，否则面板里只剩一个空标题）。
   * 一旦用户点过，就完全尊重用户的选择，不再自动改。
   */
  const [agentGroupOpenOverride, setAgentGroupOpenOverride] = useState<boolean | null>(null);
  // 同步时间需要随时间推移刷新（否则"12 秒前"会一直停在打开那一刻）。
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [open, lastSyncedAtMs]);

  // popover 用 portal + fixed 定位（见 `createPortal` 处注释），坐标由锚点与
  // 实测 popover 尺寸夹取得出；首帧测量完成前保持不可见，避免闪跳。
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [measured, setMeasured] = useState(false);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      setMeasured(false);
      return;
    }
    const anchorElement = anchorRef?.current;
    const popoverElement = popoverRef.current;
    if (!anchorElement || !popoverElement) {
      setMeasured(true);
      return;
    }
    const update = (): void => {
      const currentAnchor = anchorRef?.current;
      const currentPopover = popoverRef.current;
      if (!currentAnchor || !currentPopover) return;
      const anchorRect = currentAnchor.getBoundingClientRect();
      const popoverRect = currentPopover.getBoundingClientRect();
      setPosition(
        computeTerminalChipPosition({
          anchorRect,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          popoverWidth: popoverRect.width,
          popoverHeight: popoverRect.height,
        }),
      );
    };
    update();
    setMeasured(true);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    // 列表增删 / 展开详情会改变 popover 高度，尺寸变化后重新夹取，避免溢出底部。
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(() => update()) : null;
    observer?.observe(popoverElement);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      observer?.disconnect();
    };
  }, [open, anchorRef]);

  if (!open) return null;
  const active = terminals.filter((t) => ACTIVE_STATUSES.has(t.status));
  const closed = terminals.filter((t) => !ACTIVE_STATUSES.has(t.status));

  const visible = filterSessionTerminals(terminals, filter);
  const visibleActive = visible.filter((t) => ACTIVE_STATUSES.has(t.status));
  const visibleClosed = visible.filter((t) => !ACTIVE_STATUSES.has(t.status));

  // 分组：用户自己开的终端在前且始终展开，agent 产生的终端折叠在后。
  // 判据与 tab 条 / 排序共用 `isUserTerminal`（`terminal-ownership.ts`），
  // 避免出现「排在第一的不是标着『我的终端』那个」这种自相矛盾。
  const userVisible = visible.filter(isUserTerminal);
  const agentVisible = visible.filter((t) => !isUserTerminal(t));
  const splitByStatus = (list: readonly SessionTerminalView[]) => ({
    active: list.filter((t) => ACTIVE_STATUSES.has(t.status)),
    closed: list.filter((t) => !ACTIVE_STATUSES.has(t.status)),
  });
  const userGroups = splitByStatus(userVisible);
  const agentGroups = splitByStatus(agentVisible);
  /**
   * Agent 组的实际展开态。没有「我的终端」时默认展开 —— 否则用户打开面板只看到一个
   * 折叠标题、下面一片空白，比不分组更差。
   */
  const agentGroupOpen = agentGroupOpenOverride ?? userVisible.length === 0;

  /**
   * 批量终止：交给服务端**按会话全量**执行（`mode='kill-active'`）。
   *
   * 旧实现是 `Promise.all(ids.map(onKillTerminal))` —— 目标集合来自本页 `terminals`
   * （上游固定 `limit: 50`），第 51 条起的活跃终端永远停不掉；这里还叠加了筛选条件，
   * 用户点「终止全部活跃」以为停了全部，实际只停了一页。
   *
   * 两个口径固定：① 无筛选 ⇒ 不传 `onlyIds`，服务端遍历该会话**全部**活跃终端；
   * ② 有筛选 ⇒ 传筛出来的 id，保住「只处理我筛出来的这几个」的预期。
   * 筛选后恰好没有活跃项时直接返回 —— `onlyIds: []` 会被折叠成「不传」而变成全量，
   * 这是个很容易踩的陷阱（该守卫不能删）。
   */
  const handleKillAllActive = async (): Promise<void> => {
    if (!sessionId || !token) return;
    if (filter.isFiltering && visibleActive.length === 0) return;
    // try/finally 下沉到模块级 `runBatchTerminalActionOnce`（见其注释）。
    await runBatchTerminalActionOnce({
      setBusy: setBatchBusy,
      onFinally: onReload,
      run: async () => {
        await closeAllSessionTerminals({
          gatewayUrl,
          sessionId,
          token,
          mode: 'kill-active',
          ...(filter.isFiltering
            ? { onlyIds: visibleActive.map((terminal) => terminal.terminalId) }
            : {}),
        });
      },
    });
  };

  /** 批量清理：删除已完成的历史记录（同上：服务端全量 + 筛选态走 `onlyIds`）。 */
  const handleDeleteAllClosed = async (): Promise<void> => {
    if (!sessionId || !token) return;
    if (filter.isFiltering && visibleClosed.length === 0) return;
    // try/finally 下沉到模块级 `runBatchTerminalActionOnce`（见其注释）。
    await runBatchTerminalActionOnce({
      setBusy: setBatchBusy,
      onFinally: onReload,
      run: async () => {
        await closeAllSessionTerminals({
          gatewayUrl,
          sessionId,
          token,
          mode: 'purge-closed',
          ...(filter.isFiltering
            ? { onlyIds: visibleClosed.map((terminal) => terminal.terminalId) }
            : {}),
        });
      },
    });
  };

  /**
   * 单行渲染。抽出来是因为「我的终端 / Agent 终端」两个分组要复用同一套 props 装配，
   * 复制两份迟早漂移（例如新增一个行内动作只改了一处）。
   *
   * 关闭动作走 `.catch(() => undefined)` 而不是 `try/catch`：`try` 内出现 JSX 值块会让
   * React Compiler 放弃优化整个组件（仓库既有约定，见 `runBatchTerminalActionOnce`）。
   */
  const renderRow = (terminal: SessionTerminalView): ReactElement => {
    const isClosed = !ACTIVE_STATUSES.has(terminal.status);
    if (!isClosed) {
      return (
        <TerminalRow
          key={terminal.terminalId}
          terminal={terminal}
          pendingKill={pendingKillIds.has(terminal.terminalId)}
          onKill={() => {
            void onKillTerminal(terminal.terminalId);
          }}
          onDelete={null}
          gatewayUrl={gatewayUrl}
          token={token}
          sessionId={sessionId}
          onClose={async (terminalId) => {
            if (!sessionId || !token) return;
            await closeTerminal({ gatewayUrl, sessionId, terminalId, token }).catch(
              () => undefined,
            );
            onReload();
          }}
        />
      );
    }
    return (
      <TerminalRow
        key={terminal.terminalId}
        terminal={terminal}
        pendingKill={false}
        onRestart={
          sessionId && token && terminal.kind === 'foreground'
            ? async () => {
                await restartSessionTerminal({
                  gatewayUrl,
                  sessionId,
                  terminalId: terminal.terminalId,
                  token,
                });
                onReload();
              }
            : null
        }
        onKill={() => {
          void onKillTerminal(terminal.terminalId);
        }}
        onDelete={
          sessionId && token
            ? async () => {
                await deleteSessionTerminal({
                  gatewayUrl,
                  sessionId,
                  terminalId: terminal.terminalId,
                  token,
                });
                onReload();
              }
            : null
        }
        gatewayUrl={gatewayUrl}
        token={token}
        sessionId={sessionId}
        onClose={async () => {
          /* closed terminal — close button is hidden */
        }}
      />
    );
  };

  // 宿主链（CachedRouteOutlet 的路由条目）带 `contain: layout style`，CSS containment
  // 会把 `position: fixed` 的包含块从视口改成该祖先，而坐标夹取按 window 计算 ——
  // portal 到 body 后 fixed 重新相对视口（与 TerminalContextMenu 同一处理）。
  return createPortal(
    <>
      <button
        type="button"
        aria-label="关闭终端面板"
        onClick={onClose}
        style={{
          position: 'fixed',
          inset: 0,
          background: 'transparent',
          border: 'none',
          padding: 0,
          margin: 0,
          zIndex: 998,
          cursor: 'default',
        }}
      />
      <div
        ref={popoverRef}
        role="dialog"
        aria-label="会话终端"
        style={{
          // fixed 相对视口,绕开任何父级 overflow / wrap 影响。
          position: 'fixed',
          top: position?.top ?? 64,
          left: position?.left ?? 16,
          // 定位前的首帧先不可见：宽度已由 min(520px, 100vw - 32px) 兜底不越界。
          visibility: measured ? 'visible' : 'hidden',
          width: 'min(520px, calc(100vw - 32px))',
          maxHeight: 'min(560px, calc(100vh - 96px))',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg-overlay)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 10,
          boxShadow: 'var(--shadow-lg)',
          zIndex: 999,
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '10px 14px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            background: 'var(--bg-overlay)',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 2 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-strong)' }}>
              会话终端
            </span>
            <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
              {active.length} 个运行中 / 共 {terminals.length} 条记录
            </span>
            <span
              title="面板会自动与服务端对齐；页面切回前台时立即同步一次"
              style={{
                fontSize: 10,
                color: syncing ? 'var(--accent)' : 'var(--fg-muted)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: '50%',
                  background: syncing ? 'var(--accent)' : 'var(--success)',
                  opacity: syncing ? 1 : 0.6,
                }}
              />
              {syncing ? '同步中…' : formatRelativeSync(lastSyncedAtMs, nowMs)}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={onReload}
              style={{
                fontSize: 11,
                border: '1px solid var(--border-subtle)',
                background: 'transparent',
                color: 'var(--fg-default)',
                padding: '3px 10px',
                borderRadius: 6,
                cursor: 'pointer',
              }}
            >
              刷新
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              style={{
                width: 24,
                height: 24,
                border: 'none',
                background: 'transparent',
                color: 'var(--fg-muted)',
                cursor: 'pointer',
                fontSize: 16,
                lineHeight: 1,
              }}
            >
              ×
            </button>
          </div>
        </div>
        {error ? (
          <div
            style={{
              padding: '8px 14px',
              background: 'color-mix(in srgb, var(--danger) 12%, transparent)',
              color: 'var(--danger)',
              fontSize: 11,
            }}
          >
            {error}
          </div>
        ) : null}
        <div
          style={{
            padding: '8px 12px',
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-overlay)',
          }}
        >
          <TerminalListToolbar
            totalCount={terminals.length}
            activeCount={active.length}
            closedCount={closed.length}
            batchActiveCount={visibleActive.length}
            batchCleanupCount={visibleClosed.length}
            filter={filter}
            busy={batchBusy}
            onKillAllActive={handleKillAllActive}
            onCleanupAllClosed={handleDeleteAllClosed}
          />
        </div>
        <ul
          ref={attachListRef}
          data-testid="session-terminals-list"
          style={{
            margin: 0,
            padding: 0,
            flex: 1,
            overflow: 'auto',
            background: 'var(--bg-overlay)',
          }}
        >
          {loading && terminals.length === 0 ? (
            <li
              style={{
                padding: 18,
                color: 'var(--fg-muted)',
                textAlign: 'center',
                listStyle: 'none',
              }}
            >
              正在加载…
            </li>
          ) : terminals.length === 0 ? (
            <li
              style={{
                padding: 18,
                color: 'var(--fg-muted)',
                textAlign: 'center',
                listStyle: 'none',
              }}
            >
              当前会话还没有跑过终端命令。
            </li>
          ) : visible.length === 0 ? (
            <li style={{ listStyle: 'none' }}>
              <TerminalListNoMatch onReset={filter.reset} />
            </li>
          ) : (
            <>
              {/* 「我的终端」：用户自己开的常驻 shell，始终展开、排在最前。 */}
              {userVisible.length > 0 ? (
                <li
                  style={{
                    listStyle: 'none',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '6px 12px',
                    background: 'var(--bg-raised)',
                    borderTop: '1px solid var(--border-subtle)',
                    borderBottom: '1px solid var(--border-subtle)',
                    fontSize: 11,
                    fontWeight: 600,
                    color: 'var(--fg-default)',
                  }}
                >
                  <span
                    aria-hidden="true"
                    style={{ width: 2, height: 12, borderRadius: 1, background: 'var(--accent)' }}
                  />
                  <span>我的终端</span>
                  <span style={{ fontWeight: 500, color: 'var(--fg-subtle)' }}>
                    {userVisible.length}
                  </span>
                </li>
              ) : null}
              {userGroups.active.map(renderRow)}
              {userGroups.closed.map(renderRow)}
              {/* 「Agent 终端」：默认折叠。一轮里可能挂十几个，全铺开会把上面那组顶出首屏。 */}
              {agentVisible.length > 0 ? (
                <li style={{ listStyle: 'none' }}>
                  <button
                    type="button"
                    aria-expanded={agentGroupOpen}
                    onClick={() => setAgentGroupOpenOverride(!agentGroupOpen)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      width: '100%',
                      padding: '6px 12px',
                      border: 'none',
                      borderTop: '1px solid var(--border-subtle)',
                      borderBottom: '1px solid var(--border-subtle)',
                      background: 'var(--bg-raised)',
                      color: 'var(--fg-muted)',
                      fontFamily: 'inherit',
                      fontSize: 11,
                      fontWeight: 600,
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
                  >
                    <span aria-hidden="true" style={{ width: 10 }}>
                      {agentGroupOpen ? '▾' : '▸'}
                    </span>
                    <span>Agent 终端</span>
                    <span style={{ fontWeight: 500, color: 'var(--fg-subtle)' }}>
                      {agentVisible.length}
                    </span>
                  </button>
                </li>
              ) : null}
              {agentGroupOpen ? agentGroups.active.map(renderRow) : null}
              {agentGroupOpen ? agentGroups.closed.map(renderRow) : null}
            </>
          )}
        </ul>
      </div>
    </>,
    document.body,
  );
}
