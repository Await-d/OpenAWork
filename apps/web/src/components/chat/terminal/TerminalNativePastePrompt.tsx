/**
 * TerminalNativePastePrompt — 「读不到剪贴板」时的等待粘贴浮层。
 *
 * 为什么需要它：非安全上下文（`http://<内网 IP 或域名>`）里浏览器不提供
 * Clipboard API，而 `execCommand('paste')` 早已被移除 —— 网页侧**没有任何**
 * 办法主动读取剪贴板。唯一还能工作的通道是用户按下 Ctrl+V，由浏览器派发
 * `paste` 事件（捕获侧见 `useTerminalSession` 的 `handleNativePaste`）。
 *
 * 因此这个浮层不是「错误提示」，而是一次**操作态**：告诉用户现在按 Ctrl+V
 * 就能完成粘贴，并说明为什么按钮不能直接读（避免被当成功能坏了）。
 *
 * 焦点约束（改动时务必保留）：
 *  - 浮层里**不得**放可聚焦控件参与 Tab 序：Ctrl+V 只会派发到当前焦点元素，
 *    焦点一旦离开终端的隐藏 textarea，粘贴就落不到终端里；
 *  - 「取消」按钮用 `tabIndex={-1}` + `onMouseDown` 阻止抢焦点，键盘取消走 Esc
 *    （由 hook 在终端容器上捕获）。
 */

import {
  NATIVE_PASTE_PROMPT_DETAIL,
  NATIVE_PASTE_PROMPT_HTTPS_HINT,
  NATIVE_PASTE_PROMPT_TITLE,
} from './terminal-key-handlers.js';

interface TerminalNativePastePromptProps {
  /** 上一次 Clipboard API 读取失败的原因；无（直接降级）时为 null。 */
  reason: string | null;
  onCancel: () => void;
}

export function TerminalNativePastePrompt({ reason, onCancel }: TerminalNativePastePromptProps) {
  return (
    <div
      className="terminal-native-paste"
      role="status"
      aria-live="polite"
      data-testid="terminal-native-paste"
    >
      <kbd className="terminal-native-paste__kbd">Ctrl+V</kbd>
      <div className="terminal-native-paste__body">
        <p className="terminal-native-paste__title">{NATIVE_PASTE_PROMPT_TITLE}</p>
        <p className="terminal-native-paste__detail">{NATIVE_PASTE_PROMPT_DETAIL}</p>
        {reason === null ? null : (
          <p className="terminal-native-paste__reason">读取剪贴板失败：{reason}</p>
        )}
        <p className="terminal-native-paste__hint">{NATIVE_PASTE_PROMPT_HTTPS_HINT}</p>
      </div>
      <button
        type="button"
        className="terminal-native-paste__cancel"
        data-testid="terminal-native-paste-cancel"
        tabIndex={-1}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onCancel}
      >
        取消
      </button>
    </div>
  );
}
