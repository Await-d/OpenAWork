/**
 * 终端快捷键与剪贴板（T-02）。
 *
 * 拆成两层：
 *  - `resolveTerminalShortcut` 是**纯判定**函数（可直接用对象字面量测），
 *    回答「这个按键该由终端接管吗」；
 *  - `createTerminalCustomKeyHandler` 负责把判定结果接到副作用上，
 *    并 `preventDefault()` 掉浏览器默认行为（否则 Ctrl+F 会弹出浏览器查找栏）。
 *
 * `Ctrl/⌘+L` 的选择理由：发送 `\x0c` 给后端而不是 `term.clear()`。
 * shell（bash/zsh/fish）自身把 Ctrl+L 绑成「保留当前输入行重绘屏幕」，
 * 走控制字符能让本地显示与后端的 ring buffer 保持一致；若只用
 * `term.clear()` 清本地缓冲，后端仍保留旧输出，重连时 snapshot 会把
 * 已清掉的日志重新灌回来，用户会看到「清了又回来」的鬼影。
 *
 * 剪贴板的两条通道不对称，这是本模块最容易被改错的地方：
 *  - **写**有兜底：`navigator.clipboard` 只在安全上下文（HTTPS / localhost）存在，
 *    不可用时回落隐藏 textarea + `execCommand('copy')`（见 `writeClipboardText`）；
 *  - **读没有 API 级兜底**：浏览器早已移除 `execCommand('paste')`，非安全上下文里
 *    Clipboard API 也不存在。那里**唯一**能工作的粘贴通道是浏览器原生粘贴 ——
 *    用户按键后浏览器派发 `paste` 事件，事件里带着 `clipboardData`。
 *
 * 因此「读不到剪贴板」不是拦下 `Ctrl/⌘+Shift+V` 再报一句技术错误的理由：
 * 拦下来等于把唯一可用的通道也堵死。`canReadClipboard` 为 false 时必须放行，
 * 由 `context` 显式携带该能力（见 `resolveTerminalShortcut`）。
 *
 * 点「粘贴」按钮时同理：读不到剪贴板就**进入等待原生粘贴的状态**（聚焦终端 +
 * 引导浮层 + 捕获一次 `paste` 事件），而不是弹一条「环境不支持」的错误。捕获侧
 * 的实现见 `useTerminalSession`，文案与事件读取在本模块下半部分。
 */

import { copyTextToClipboard } from '@openAwork/shared-ui';
import { canReadClipboardText } from '../../../utils/clipboard/clipboard-read.js';

/**
 * 能否通过 Clipboard API 读取剪贴板（实现见 `utils/clipboard/clipboard-read.ts`）。
 *
 * 探测逻辑与代码编辑器右键「粘贴」共用：两边各自实现必然漂移，而漂移的后果
 * 是「终端能粘、编辑器点了没反应」。这里 re-export 保持终端域的导入路径不变。
 */
export { canReadClipboardText };

export type TerminalShortcut =
  'copy' | 'paste' | 'search' | 'clear-buffer' | 'clear-shell' | 'kill-line';

/** 判定所需的按键信息子集（`KeyboardEvent` 结构上满足）。 */
export interface TerminalKeyEventLike {
  type: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** 判定所需的终端能力子集（`Terminal` 结构上满足）。 */
export interface TerminalSelectionSource {
  getSelection(): string;
}

/**
 * 判定所需的上下文。
 */
export interface TerminalShortcutContext {
  /** 终端当前是否有选中文本（决定 Ctrl+Shift+C 是否接管）。 */
  hasSelection: boolean;
  /**
   * 剪贴板**读取**是否可用（见 `canReadClipboardText`）。
   *
   * 为 false 时 `Ctrl/⌘+Shift+V` 一律放行：此时浏览器原生粘贴是唯一可用的
   * 粘贴通道，拦下来只会得到一条「环境不支持」的死路错误。
   */
  canReadClipboard: boolean;
}

/**
 * 判定矩阵（其余按键一律返回 `null` = 放行给 xterm）：
 *
 * | 按键 | 结果 | 说明 |
 * | --- | --- | --- |
 * | Ctrl/⌘+Shift+C | `copy` | 无选中时返回 `null`，不劫持浏览器默认复制 |
 * | Ctrl/⌘+Shift+V | `paste` | 走输入队列注入，不用 `term.paste()` 的透明通道；**读不到剪贴板时返回 `null`**，让浏览器原生粘贴顶上 |
 * | ⌘+Backspace | `kill-line` | 删到行首（readline 的 Ctrl+U / `0x15`），参考实现同款 |
 * | Ctrl/⌘+V | `null` | 保持浏览器默认，交由 xterm `onData` 处理 |
 * | Ctrl/⌘+F | `search` | 打开/聚焦搜索条 |
 * | Ctrl/⌘+K | `clear-buffer` | `term.clear()` |
 * | Ctrl/⌘+L | `clear-shell` | 发 `\x0c`，保留 shell 清屏语义 |
 * | Ctrl+C / Ctrl+D / Ctrl+Z … | `null` | 中断、EOF、挂起必须放行 |
 */
export function resolveTerminalShortcut(
  event: TerminalKeyEventLike,
  context: TerminalShortcutContext,
): TerminalShortcut | null {
  if (event.type !== 'keydown') {
    return null;
  }
  if (event.altKey) {
    return null;
  }
  if (!event.ctrlKey && !event.metaKey) {
    return null;
  }
  // Ctrl+Shift+C 在浏览器里 `key` 是大写 'C'，统一小写后再比对。
  const key = event.key.toLowerCase();

  // macOS：⌘+Backspace = 删到行首（readline 的 Ctrl+U）。只认 meta，避免抢
  // Ctrl+Backspace（各 shell / 终端对它的语义不一致）。
  if (key === 'backspace' && event.metaKey && !event.ctrlKey && !event.shiftKey) {
    return 'kill-line';
  }
  if (key === 'c' && event.shiftKey) {
    return context.hasSelection ? 'copy' : null;
  }
  if (key === 'v' && event.shiftKey) {
    // 读不到剪贴板时放行原生粘贴：xterm 的隐藏 textarea 会收到浏览器的 `paste`
    // 事件，数据经 `term.onData` 进入输入队列（粘贴保护仍然生效）。拦下来的话
    // 「Ctrl+Shift+V 粘不进来」就成了必然，还只能得到一句用户无从下手的环境错误。
    return context.canReadClipboard ? 'paste' : null;
  }
  if (key === 'f') {
    return 'search';
  }
  if (key === 'k' && !event.shiftKey) {
    return 'clear-buffer';
  }
  if (key === 'l' && !event.shiftKey) {
    return 'clear-shell';
  }
  return null;
}

export interface TerminalKeyHandlerDeps {
  terminal: TerminalSelectionSource;
  /** 已选中的文本 → 剪贴板。 */
  copySelection: (text: string) => void;
  /** 读剪贴板 → 输入队列（含粘贴保护）。 */
  requestPaste: () => void;
  openSearch: () => void;
  clearBuffer: () => void;
  /** 向后端发送 `\x0c`。 */
  sendShellClear: () => void;
  /** 向后端发送 `\x15`（删到行首）；仅在真实 PTY 上有效。 */
  sendKillLine: () => void;
}

/**
 * 生成可交给 `term.attachCustomKeyEventHandler` 的处理器。
 * 返回 `false` 表示已接管（xterm 不再向 pty 发送按键）。
 */
export function createTerminalCustomKeyHandler(
  deps: TerminalKeyHandlerDeps,
): (event: KeyboardEvent) => boolean {
  return (event) => {
    const selection = deps.terminal.getSelection();
    const shortcut = resolveTerminalShortcut(event, {
      hasSelection: selection.length > 0,
      canReadClipboard: canReadClipboardText(),
    });
    if (!shortcut) {
      return true;
    }
    // 拦住浏览器默认行为，否则 Ctrl+F / Ctrl+L 会被宿主页面吃掉。
    event.preventDefault();
    switch (shortcut) {
      case 'copy':
        deps.copySelection(selection);
        return false;
      case 'paste':
        deps.requestPaste();
        return false;
      case 'search':
        deps.openSearch();
        return false;
      case 'clear-buffer':
        deps.clearBuffer();
        return false;
      case 'clear-shell':
        deps.sendShellClear();
        return false;
      case 'kill-line':
        deps.sendKillLine();
        return false;
    }
  };
}

/**
 * 「读不到剪贴板」时给用户看的**可执行**指引。
 *
 * 只说「当前环境不支持读取剪贴板」是无效信息：用户会以为功能坏了。真实原因
 * 是浏览器安全策略（非 HTTPS / localhost 访问时没有 Clipboard API），而绕开它
 * 的办法就摆在键盘上 —— 直接按 Ctrl+V 走浏览器原生粘贴。
 */
export const CLIPBOARD_READ_UNAVAILABLE_HINT =
  '当前页面读不到剪贴板（HTTP 访问或未授权），请直接按 Ctrl+V 粘贴，或改用 HTTPS 访问';

export async function readClipboardText(): Promise<string> {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard?.readText) {
    throw new Error(CLIPBOARD_READ_UNAVAILABLE_HINT);
  }
  return clipboard.readText();
}

/**
 * 写入剪贴板。
 *
 * 委托 `@openAwork/shared-ui` 的公共封装而不是直接取 `navigator.clipboard`：
 * 该 API 在非安全上下文（http + 内网 IP / 域名）与部分 Tauri WebView 里根本不存在，
 * 直接访问 `.writeText` 会在事件处理器里**同步**抛 `TypeError`（挂在 Promise 链上的
 * `.catch()` 接不住）；封装内部会回落隐藏 textarea + `execCommand('copy')`，
 * 两条路径都失败才抛错，调用方据此展示「复制失败」。
 */
export async function writeClipboardText(text: string): Promise<void> {
  await copyTextToClipboard(text);
}

/* ────────────────────────── 原生粘贴捕获（非安全上下文） ────────────────────────── */

/**
 * 等待用户按下 Ctrl+V 的时长上限。
 *
 * 太短会让「先点粘贴、再去别处复制」的人白等一轮；太长则浮层一直挂在终端上，
 * 用户会以为终端卡在某种状态里。20s 覆盖「点一下 → 切窗口复制 → 切回来粘贴」
 * 的常见节奏，超时自动收起且不产生任何副作用。
 */
export const NATIVE_PASTE_CAPTURE_MS = 20_000;

/** 浮层主标题：一条祈使句，用户不需要读第二行也知道该做什么。 */
export const NATIVE_PASTE_PROMPT_TITLE = '按 Ctrl+V 粘贴';

/**
 * 浮层说明。刻意先讲「为什么」，再讲「按什么键」——用户看到「读不到剪贴板」
 * 时第一反应是功能坏了，先给出原因（浏览器安全策略）才能接受这是一次正常的
 * 降级而不是故障。
 */
export const NATIVE_PASTE_PROMPT_DETAIL =
  'HTTP 访问时浏览器不开放剪贴板读取（只在 HTTPS / localhost 下提供）。按下 Ctrl+V（macOS 为 ⌘+V）即可直接粘进终端，粘贴保护照常生效。';

/** 浮层的次要说明：想恢复「点一下就粘贴」只有一条路。 */
export const NATIVE_PASTE_PROMPT_HTTPS_HINT = '想恢复按钮直读剪贴板，需改用 HTTPS 访问。';

/**
 * `ClipboardEvent.clipboardData` 的读取子集。
 *
 * 取结构子集而不是 `DataTransfer`：调用方（hook）拿到的是真实事件对象，
 * 测试用最小对象即可构造，不需要伪造整个 DataTransfer。
 */
export interface ClipboardDataLike {
  getData(type: string): string;
}

export interface ClipboardEventLike {
  clipboardData: ClipboardDataLike | null;
}

/**
 * 从 `paste` 事件里取出纯文本。
 *
 * 只认文本：终端不接受富文本 / 图片，拿到 HTML 或文件列表也没有可执行的语义。
 * `text/plain` 为空时回退 `text`（旧版 Safari / 部分内嵌 WebView 只填后者）。
 */
export function readClipboardEventText(event: ClipboardEventLike): string {
  const data = event.clipboardData;
  if (!data) {
    return '';
  }
  const plain = data.getData('text/plain');
  return plain.length > 0 ? plain : data.getData('text');
}

/** 浮层展示所需的捕获态：`reason` 非空表示这次降级来自一次失败的读取。 */
export interface NativePasteCaptureState {
  /** 上一次 Clipboard API 读取失败的原因（用户点「粘贴」直接降级时为 null）。 */
  reason: string | null;
}
