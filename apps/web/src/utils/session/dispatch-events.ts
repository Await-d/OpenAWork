/**
 * 「在对话里发起派工」的窗口事件通道。
 *
 * 沿用 `/templates`（`openAwork:open-templates`）的既有范式：菜单层只负责派发事件，
 * 真正的建单逻辑放在拥有 `input` / `currentSessionId` / `token` 的页面层。
 * 这样菜单项不需要知道会话上下文，也不需要把一堆回调透传三层。
 *
 * 事件本身**不携带请求文本**——请求由订阅方读当前的输入框状态。理由：输入框内容
 * 每次按键都变，若把它放进事件 detail，订阅方就得按输入内容重绑定监听，
 * 代价与「一个稳定监听 + 读最新值」相比没有收益。
 */
const START_DISPATCH_EVENT = 'openAwork:start-dispatch';

/** 请求发起一次派工（由 composer 的 `/dispatch` 快捷项调用）。 */
export function requestStartDispatch(): void {
  window.dispatchEvent(new CustomEvent(START_DISPATCH_EVENT));
}

/** 订阅「发起派工」请求；返回取消订阅函数。 */
export function subscribeStartDispatch(handler: () => void): () => void {
  const listener = (): void => handler();
  window.addEventListener(START_DISPATCH_EVENT, listener);
  return () => window.removeEventListener(START_DISPATCH_EVENT, listener);
}
