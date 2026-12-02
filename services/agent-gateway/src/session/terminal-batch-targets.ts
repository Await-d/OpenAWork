/**
 * 终端批量操作的**目标集判定**（纯函数 + 纯常量，零副作用）。
 *
 * 为什么单独成模块而不是留在 `routes/session-terminals.ts`：这些判据决定「批量操作
 * 到底会动到哪些终端」，是整套功能里最容易出错、也最需要被直接单测钉住的一段。
 * 留在路由文件里就只能靠 fastify 注入 + 真数据库才能测，而它们本身完全不需要 HTTP。
 *
 * 判据分两层：
 *   ① **面板可见集合**（`close` 模式）—— 必须与 web 端 `QuickTerminalPanel` 的
 *      `visibleTerminals` 逐条对应；
 *   ② **mode 目标集** —— 在可见集合之上，或按活跃 / 已终态二分（管理面板的两个批量）。
 */

/**
 * 「活终端」：仍持有（或可能持有）进程的状态。
 *
 * 与 web 端 `SessionTerminalsPanel` / `QuickTerminalPanel` / `TerminalListToolbar` 的
 * `ACTIVE_STATUSES` 同口径。注意它**比**单条 `/close` 路由的 `isActive`
 * （只认 `running` / `tmux-spawned`）宽一个 `idle`：`idle` 是「进程在、当前没输出」，
 * 用户视角属于活跃，批量终止应当覆盖它。
 */
export const PANEL_ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'idle',
  'tmux-spawned',
]);

/**
 * 已结束但**仍保留在终端面板上**的状态：都属于「不是用户主动关闭」的终结。
 *
 * `killed` / `tmux-killed` / `aborted` 刻意不在此列 —— 它们表示用户显式终止
 * （或停止会话连带终止），语义就是「关掉它」。若把它们也算成可见，
 * 关闭动作会在下一轮渲染里被重新展开（表现为「点关闭没反应」）。
 */
export const PANEL_RETAINED_CLOSED_STATUSES: ReadonlySet<string> = new Set([
  'exited',
  'timeout',
  'spawn_error',
  'stale',
]);

/**
 * 这条记录会出现在终端面板（tab 条）上吗。
 *
 * **两边各存一份是不得已**（web 不能反向依赖网关包）。改动任一侧时必须同步另一侧，
 * 否则会出现「界面显示 N 个，但关闭全部只关掉 M 个」的静默错配。
 */
export function isPanelVisibleTerminal(target: { kind: string; status: string }): boolean {
  if (PANEL_ACTIVE_STATUSES.has(target.status)) return true;
  return target.kind === 'foreground' && PANEL_RETAINED_CLOSED_STATUSES.has(target.status);
}

/**
 * 批量操作的三种口径。三者共用同一个路由（`POST /terminals/close-all`），
 * 因为「枚举全量 / 逐条分流 / 回报 closed·kept·failed」是同一套骨架，
 * 差别只在于「哪些行入目标集」与「每条执行什么」：
 *
 * - `close`（缺省，tab 条的「关闭其他 / 关闭全部」）：面板可见集合，按状态分流
 *   （活终端 close / kill、已终态 delete），**不**清理不展示的历史行 ——
 *   「关闭终端」是关掉用户看得见的东西，批量删历史是另一件事。
 * - `kill-active`（管理面板的「终止全部活跃」）：只取活跃行，一律 `killTerminal`
 *   （强杀，**不**走 close 的优雅收尾，**不**删记录 —— 与单个 🗑 同语义）。
 * - `purge-closed`（管理面板的「清理已结束」）：只取非活跃行，一律
 *   `deleteTerminalRecord`。这里刻意用「非活跃」而不是「面板保留集合」：
 *   管理面板列表展示的就是全部非活跃行（含 `killed` / `aborted`），
 *   若只清保留集合，用户点了「清理」却发现 `killed` 行还在。
 */
export type TerminalBatchMode = 'close' | 'kill-active' | 'purge-closed';

/** 该记录是否属于本次批量操作的目标集（不含 pinned / keepIds 的豁免判断）。 */
export function isBatchTargetForMode(
  target: { kind: string; status: string },
  mode: TerminalBatchMode,
): boolean {
  if (mode === 'kill-active') return PANEL_ACTIVE_STATUSES.has(target.status);
  if (mode === 'purge-closed') return !PANEL_ACTIVE_STATUSES.has(target.status);
  return isPanelVisibleTerminal(target);
}
