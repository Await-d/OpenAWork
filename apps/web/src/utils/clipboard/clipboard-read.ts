/**
 * 剪贴板**读取**能力探测（`navigator.clipboard.readText` 是否存在）。
 *
 * 为什么单独一个模块：判据被两处需要 —— 终端（粘贴按钮降级为「等待 Ctrl+V」）
 * 与代码编辑器（右键「粘贴」在内网 HTTP 下会静默失效）。两份实现必然漂移，
 * 而这类漂移的后果是「一处能粘、另一处点了没反应」。
 *
 * 硬事实：**非安全上下文**（`http://<内网 IP 或域名>`）里浏览器根本不暴露
 * `navigator.clipboard`，`document.execCommand('paste')` 也早已被移除。
 * 网页侧没有任何办法主动读取剪贴板 —— 唯一还能工作的通道是用户自己按
 * Ctrl+V，由浏览器派发 `paste` 事件（事件里带着 `clipboardData`）。
 *
 * 因此所有「读剪贴板」的按钮都必须在这个能力为 false 时**降级成可执行指引**，
 * 而不是弹一句技术错误或干脆静默失效。
 */

/**
 * 能否通过 Clipboard API 读取剪贴板。
 *
 * 只判 API 是否存在：不存在时浏览器不提供任何替代读取通道，调用方应改走
 * 「引导用户按 Ctrl+V」。存在但因权限被拒（用户点过「阻止」/ Permissions-Policy
 * 限制 / 文档失焦）无法预先探知 —— 只能等 `readText` reject，那时由调用方的
 * catch 分支带出同一条替代路径。
 */
export function canReadClipboardText(): boolean {
  return typeof globalThis.navigator?.clipboard?.readText === 'function';
}

/**
 * 点「粘贴」却读不到剪贴板时，给用户看的一句**可执行**指引。
 *
 * 只说「环境不支持」是无效信息：用户会以为功能坏了。必须先讲原因（浏览器安全
 * 策略），再给出唯一可行的动作（Ctrl+V）。
 */
export const CLIPBOARD_READ_UNAVAILABLE_PASTE_GUIDANCE =
  '内网 HTTP 访问时浏览器不开放剪贴板读取（仅 HTTPS / localhost 可用），请直接按 Ctrl+V 粘贴';
