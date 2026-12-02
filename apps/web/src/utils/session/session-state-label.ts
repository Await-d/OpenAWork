/**
 * 会话运行态文案的**唯一来源**。
 *
 * 为什么必须收口：`paused` 在会话列表 / 管理页 / 顶栏标签 / 运行态提示条上曾经有
 * 四种写法（「暂停」「已暂停」「等待处理」），而它真正的语义只有一个——
 * **「在等用户处理（审批 / 回答）」**。写成「暂停 / 已暂停」会被读成「用户主动
 * 暂停了」，于是用户看到灰色/黄色状态点却不知道「现在轮到我操作」。
 *
 * 词表（四处必须逐字一致）：
 *
 * | state     | 文案       | 使用场景                                      |
 * | --------- | ---------- | --------------------------------------------- |
 * | `running` | 运行中     | 会话真的在跑（含子树聚合：子代理在跑也算）    |
 * | `paused`  | 等待处理   | 等审批 / 等回答 —— **不是**「已暂停」        |
 * | `error`   | 失败       | 上一轮失败（`last_turn_status === 'error'`）  |
 * | `idle`    | 空闲       | 默认值                                        |
 *
 * 移动端有一份等价实现（`apps/mobile/src/screens/SessionsScreen.tsx` 的
 * `SESSION_STATE_BADGE`）——`@openAwork/shared` 只放消息/流类型、不放业务文案，
 * 所以那份是**有意的手抄**，改这里必须同步改那里。
 *
 * 参数用宽泛的 `string | null | undefined` 而不是枚举：网关的 `sessions.state_status`
 * 在类型层面就是 `string`（`buildSafeSessionSelectColumns` 直接投影列值），而未来
 * 新增状态值时，这里应该把原值透出去（排障时能看到真实值）而不是一律显示「空闲」。
 */
export function formatSessionStateLabel(state: string | null | undefined): string {
  if (state === 'running') return '运行中';
  if (state === 'paused') return '等待处理';
  if (state === 'error') return '失败';
  if (state === 'idle') return '空闲';
  // 空值等价于默认值；未识别的状态值原样返回，便于排障时看出「多了一个新状态」。
  return state === null || state === undefined || state === '' ? '空闲' : state;
}

/**
 * 该状态是否算「会话正忙」（需要用户等待或处理）。
 *
 * 侧栏行据此把相对时间换成状态文案，团队分组据此统计「N 个会话进行中」。
 * `paused` **必须**算进来：等审批的会话既不空闲、也不该被相对时间掩盖。
 */
export function isSessionBusyState(state: string | null | undefined): boolean {
  return state === 'running' || state === 'paused';
}

/**
 * 忙碌的会话行在**时间槽位**显示的文案（取代相对时间）。
 *
 * 与 `formatSessionStateLabel` 有意区分，别把两者合并：
 *
 * - **状态名语境**（管理页徽标、顶栏 tooltip、首页状态标签）用「运行中」——
 *   回答「它现在是什么状态」。
 * - **动作态语境**（侧栏行取代相对时间）用「进行中」——回答「它还在动吗」。
 *
 * 两者在 `running` 上不同、在 `paused` 上相同（都是「等待处理」）。历史上侧栏用的
 * 就是「进行中」，收口时不要顺手统一成「运行中」——那会让列表行读起来像状态徽标，
 * 与首页「· 进行中」的 meta 文案也不一致。
 */
export function formatSessionBusyLabel(state: string | null | undefined): string {
  return state === 'paused' ? '等待处理' : '进行中';
}
