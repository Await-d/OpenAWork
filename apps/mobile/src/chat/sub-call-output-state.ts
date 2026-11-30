/**
 * 子调用全文取回的**纯状态与判据**（零 import，可被 vitest 直接加载）。
 *
 * 为什么单独一个文件：hook 模块会经 `store/auth` / `web-client` 间接引入
 * `react-native`，而 vitest 解析不了 RN 的 Flow 语法（`import typeof`），
 * 整个测试文件会在加载阶段就失败。把纯逻辑与副作用分开后，
 * 判据可以被真的测到 —— 移动端没有组件测试设施，这是唯一可行的验证方式。
 */

/** 单条子调用全文的五种状态：未请求 / 加载中 / 已就绪 / 无全文 / 失败。 */
export type SubCallOutputState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; text: string }
  | { status: 'missing' }
  | { status: 'error' };

export interface SubCallOutputTarget {
  sessionId?: string;
  toolCallId?: string;
  index: number;
}

/**
 * 是否具备发起请求的条件。
 *
 * 三个都缺一不可：会话 id 定位落盘目录，toolCallId + index 定位到具体那一条。
 * 缺任何一个都只能发一个注定 404 的请求，不如直接把入口隐藏。
 *
 * `index` 必须是**非负整数**：服务端用 `parseInt` 解析路径段，
 * 传 1.5 会被静默截断成 1 —— 那会读到另一条记录，且没有任何报错。
 */
export function canLoadSubCallOutput(target: SubCallOutputTarget): boolean {
  return (
    typeof target.sessionId === 'string' &&
    target.sessionId.length > 0 &&
    typeof target.toolCallId === 'string' &&
    target.toolCallId.length > 0 &&
    Number.isInteger(target.index) &&
    target.index >= 0
  );
}

/** 把客户端返回的记录转成状态：null 表示「没有这份全文」（过保留期 / 从未落盘）。 */
export function toSubCallOutputState(record: { text: string } | null): SubCallOutputState {
  if (record === null) return { status: 'missing' };
  return { status: 'ready', text: record.text };
}

/**
 * 是否给「重试」入口。
 *
 * 只有真的失败才给。`missing` 是事实（这份全文不存在：过保留期或从未落盘），
 * 给它重试只会让用户对不存在的东西反复点。
 */
export function shouldOfferRetry(state: SubCallOutputState): boolean {
  return state.status === 'error';
}
