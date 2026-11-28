/**
 * 降级终端（`interactive === false`，即管道后端）的修复入口判定与文案。
 *
 * 背景：历史终端行可能是旧运行时（Node / 无 PTY 的 Bun 构建）留下的
 * `backend: 'pipe'`。运行时的能力已经恢复（现在能起真 PTY），但这些行**记录的是
 * 创建时那个进程的能力**，所以界面会一直挂着「快捷键与 TUI 不可用」。用户能做的
 * 只有「关掉再重开」——而那会让当前工作目录 / 会话上下文丢失。
 *
 * 「重启」在这里刚好是正确的动作：`restartPersistentTerminal` 换的是一个**新进程**，
 * 网关侧已经会把新进程的 `backend` / `interactive` 写回行元数据（见
 * `reopenTerminal` 的 `metadata` 参数），因此点一次就能原地救回。
 *
 * 但**不是所有降级终端都能救**：
 *  - 仍在跑 → 重启接口会 409（`terminal_running`），入口不该出现；
 *  - agent 一次性命令（`persistent !== true` / 非 `foreground`）→ 没有可继续的 shell；
 *  - SSH 通道 → channel 已随连接消失，重启会变成起本地 shell（网关明确拒绝）。
 */

export interface DegradedTerminalLike {
  status: string;
  kind: string;
  interactive?: boolean;
  persistent?: boolean;
  transport?: string;
}

/**
 * 该终端是否需要、且**能**被「以交互终端重建」。
 *
 * 三个条件缺一不可：显式 `interactive === false`（能力未知的旧后端不提示，避免误报）、
 * 已结束（活进程不能重启）、且是可重启的本地持久前台终端。
 */
export function canRebuildAsInteractive(terminal: DegradedTerminalLike): boolean {
  if (terminal.interactive !== false) return false;
  if (terminal.status === 'running') return false;
  if (terminal.kind !== 'foreground') return false;
  if (terminal.persistent !== true) return false;
  if (terminal.transport === 'ssh') return false;
  return true;
}

/** 提示条正文：说清楚「怎么了 + 点了会发生什么」。 */
export const DEGRADED_TERMINAL_LABEL = '降级终端 · 快捷键与 TUI 不可用';

export const DEGRADED_TERMINAL_HINT =
  '当前后端没有真实 PTY（管道模式）：Ctrl+C / Ctrl+Z / 方向键 / Tab 补全 / Ctrl+R 与 vim、htop 等 TUI 全部不可用，' +
  '只有普通字符与回车能送到 shell。';

/** 退化说明（点击动作的文案）：让用户预期「会换一个进程」。 */
export function rebuildActionLabel(): string {
  return '以交互终端重建';
}

export function rebuildActionTitle(): string {
  return '在当前标签里重启一个带真实 PTY 的 shell（会结束这个已退出的进程，输出历史保留）';
}
