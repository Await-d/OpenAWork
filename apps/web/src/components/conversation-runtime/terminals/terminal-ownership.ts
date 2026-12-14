/**
 * 终端归属判定与排序权重。
 *
 * 终端面板里同时存在两类终端：
 *  - **用户终端**：用户在面板里点「＋」新建的常驻 shell（`toolName: 'quick_terminal'`），
 *    可输入、可重启，是「我的终端」；
 *  - **Agent 终端**：agent 调 bash / 后台任务产生的终端。一次对话里可能同时挂着
 *    十几个，按创建时间倒序排列时会把用户自己的终端顶到看不见的位置。
 *
 * 因此排序必须**先按归属分组、再按时间**：用户终端始终在前，同组内新的在前。
 * 分组（`SessionTerminalsPanel`）与视觉标识（`TerminalTabStrip`）共用同一判据，
 * 避免出现「排在前面的却不是标着『我的终端』的那个」这种自相矛盾。
 */

/** 判定所需的最小字段集合（`SessionTerminalView` 结构上满足）。 */
export interface TerminalOwnershipLike {
  /** 网关下发的归属；旧网关不下发。 */
  source?: 'agent' | 'user';
  toolName: string;
  /** 是否常驻终端；仅用户终端与 agent 的持久终端为 true。 */
  persistent?: boolean;
}

/**
 * 是否为用户自己创建的终端。
 *
 * 判据保守优先：有 `source` 就以它为准（网关侧权威值）。旧网关不下发该字段时，
 * 只有「常驻 + `quick_terminal`」才认作用户终端 —— agent 的一次性 bash 命令
 * 不写 `persistent`，不会被误判成「我的终端」。
 */
export function isUserTerminal(terminal: TerminalOwnershipLike): boolean {
  if (terminal.source !== undefined) return terminal.source === 'user';
  return terminal.persistent === true && terminal.toolName === 'quick_terminal';
}

/**
 * 排序比较器：用户终端在前，同组内按 `startedAtMs` 倒序（新的在前）。
 *
 * 单独导出是为了让列表视图与分屏 tab 条用**同一个**次序——两处各写一份
 * 迟早会出现「tab 条里排第一、列表里排第五」。
 */
export function compareTerminalPriority(
  left: TerminalOwnershipLike & { startedAtMs: number },
  right: TerminalOwnershipLike & { startedAtMs: number },
): number {
  const leftUser = isUserTerminal(left) ? 1 : 0;
  const rightUser = isUserTerminal(right) ? 1 : 0;
  if (leftUser !== rightUser) return rightUser - leftUser;
  return right.startedAtMs - left.startedAtMs;
}

/**
 * 终端是否「正在干活」——用于标签上的活跃度指示。
 *
 * `running` 是唯一真正在产出的状态；`tmux-spawned` 只是远端会话存在，
 * 没有本地输出流，给脉冲会误导成「有输出」。
 */
export function isTerminalProducing(terminal: { status: string }): boolean {
  return terminal.status === 'running';
}

/** `compareTerminalDisplayPriority` 需要的最小字段集合。 */
export interface TerminalDisplayOrderLike extends TerminalOwnershipLike {
  readonly startedAtMs: number;
  readonly status: string;
  readonly pinned?: boolean;
}

/**
 * 终端 **tab 条**的显示顺序：固定 → 用户终端 → 正在产出 → 创建时间正序（旧 → 新）。
 *
 * 与上面的 `compareTerminalPriority` 有三处刻意的差异，改动前先读完：
 *
 * 1. **多了 `pinned` 与「正在产出」两档。** 固定是用户明确要求「一直看得见」；而在
 *    同一组里，正在跑的终端（`status === 'running'`）是用户此刻最可能要看的东西 ——
 *    按创建时间排会把它埋在一堆已结束的条目后面。
 * 2. **`producing` 排在「用户终端」之后。** 归属是**稳定的分组**（保证 agent 终端再多
 *    也不会把你自己的终端顶出视野），活跃度只在组内生效 —— 与侧栏「组间固定位、组内
 *    按活跃度」同一套哲学。
 * 3. **组内是正序（旧 → 新）。** tab 条与 VS Code 一致：新终端加在**右侧**；而
 *    `compareTerminalPriority` 服务的是「最新在前」的列表视图。
 *
 * 抽成导出函数是为了让面板排序与测试共用同一份判据：排序写错时表现只是「某类终端
 * 忽上忽下」，靠肉眼看代码几乎发现不了。
 */
export function compareTerminalDisplayPriority(
  left: TerminalDisplayOrderLike,
  right: TerminalDisplayOrderLike,
): number {
  const leftPinned = left.pinned === true ? 1 : 0;
  const rightPinned = right.pinned === true ? 1 : 0;
  if (leftPinned !== rightPinned) return rightPinned - leftPinned;

  const leftUser = isUserTerminal(left) ? 1 : 0;
  const rightUser = isUserTerminal(right) ? 1 : 0;
  if (leftUser !== rightUser) return rightUser - leftUser;

  const leftProducing = isTerminalProducing(left) ? 1 : 0;
  const rightProducing = isTerminalProducing(right) ? 1 : 0;
  if (leftProducing !== rightProducing) return rightProducing - leftProducing;

  return left.startedAtMs - right.startedAtMs;
}
