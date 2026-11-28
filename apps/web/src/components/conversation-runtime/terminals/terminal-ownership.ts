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
