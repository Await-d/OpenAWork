// @vitest-environment jsdom
/**
 * 快捷键判定矩阵 + 剪贴板读写。
 *
 * 判定矩阵的重点是「不该接管的一律放行」——Ctrl+C（中断）、Ctrl+V（原生
 * 粘贴）、无选中时的 Ctrl+Shift+C 都必须把事件交还 xterm / 浏览器，
 * 否则会打断用户最常用的操作。
 *
 * 剪贴板这一节的重点是**读与写不对称**：写有 `execCommand` 兜底，读没有，
 * 所以「读不到」时 `Ctrl/⌘+Shift+V` 必须放行（浏览器原生粘贴是唯一通道），
 * 而不是拦下来报一句环境错误。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIPBOARD_READ_UNAVAILABLE_HINT,
  NATIVE_PASTE_PROMPT_DETAIL,
  NATIVE_PASTE_PROMPT_TITLE,
  canReadClipboardText,
  createTerminalCustomKeyHandler,
  readClipboardEventText,
  readClipboardText,
  resolveTerminalShortcut,
  writeClipboardText,
  type TerminalKeyEventLike,
  type TerminalShortcutContext,
} from './terminal-key-handlers.js';

function keyEvent(overrides: Partial<TerminalKeyEventLike> = {}): TerminalKeyEventLike {
  return {
    type: 'keydown',
    key: '',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

/** 安全上下文（HTTPS / localhost）：Clipboard API 可用。 */
function context(overrides: Partial<TerminalShortcutContext> = {}): TerminalShortcutContext {
  return { hasSelection: false, canReadClipboard: true, ...overrides };
}

/** 非安全上下文（http + 内网 IP / 域名）：`navigator.clipboard` 不存在。 */
const noClipboard = { canReadClipboard: false } as const;

describe('resolveTerminalShortcut', () => {
  const withSelection = context({ hasSelection: true });
  const withoutSelection = context({ hasSelection: false });

  it('Ctrl+Shift+C 命中复制，⌘+Shift+C 同样命中', () => {
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'C', ctrlKey: true, shiftKey: true }), withSelection),
    ).toBe('copy');
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'C', metaKey: true, shiftKey: true }), withSelection),
    ).toBe('copy');
  });

  it('无选中时不劫持复制', () => {
    expect(
      resolveTerminalShortcut(
        keyEvent({ key: 'C', ctrlKey: true, shiftKey: true }),
        withoutSelection,
      ),
    ).toBeNull();
  });

  it('Ctrl/⌘+Shift+V 命中粘贴', () => {
    expect(
      resolveTerminalShortcut(
        keyEvent({ key: 'V', ctrlKey: true, shiftKey: true }),
        withoutSelection,
      ),
    ).toBe('paste');
    expect(
      resolveTerminalShortcut(
        keyEvent({ key: 'v', metaKey: true, shiftKey: true }),
        withoutSelection,
      ),
    ).toBe('paste');
  });

  it('读不到剪贴板时 Ctrl/⌘+Shift+V 放行，让浏览器原生粘贴顶上', () => {
    // 关键回归：非安全上下文（http + 内网 IP）里 `navigator.clipboard` 不存在，
    // 而 `execCommand('paste')` 已被浏览器移除 —— 此时拦下 Ctrl+Shift+V 等于把
    // 唯一能粘的路径也堵死，用户只会看到「当前环境不支持读取剪贴板」。
    const noRead = context({ ...noClipboard });
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'V', ctrlKey: true, shiftKey: true }), noRead),
    ).toBeNull();
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'v', metaKey: true, shiftKey: true }), noRead),
    ).toBeNull();
  });

  it('读不到剪贴板不影响的复制判定（写有 execCommand 兜底）', () => {
    expect(
      resolveTerminalShortcut(
        keyEvent({ key: 'C', ctrlKey: true, shiftKey: true }),
        context({ hasSelection: true, ...noClipboard }),
      ),
    ).toBe('copy');
  });

  it('Ctrl/⌘+F 命中搜索，Ctrl/⌘+K 清缓冲，Ctrl/⌘+L 交 shell 清屏', () => {
    expect(resolveTerminalShortcut(keyEvent({ key: 'f', ctrlKey: true }), withoutSelection)).toBe(
      'search',
    );
    expect(resolveTerminalShortcut(keyEvent({ key: 'k', metaKey: true }), withoutSelection)).toBe(
      'clear-buffer',
    );
    expect(resolveTerminalShortcut(keyEvent({ key: 'l', ctrlKey: true }), withoutSelection)).toBe(
      'clear-shell',
    );
  });

  it('⌘+Backspace 命中「删到行首」（参考实现同款）；Ctrl+Backspace 放行给 shell', () => {
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'Backspace', metaKey: true }), withoutSelection),
    ).toBe('kill-line');
    // Ctrl+Backspace / ⌘+Shift+Backspace 语义各终端不一，不劫持。
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'Backspace', ctrlKey: true }), withoutSelection),
    ).toBeNull();
    expect(
      resolveTerminalShortcut(
        keyEvent({ key: 'Backspace', metaKey: true, shiftKey: true }),
        withoutSelection,
      ),
    ).toBeNull();
  });

  it('未命中的组合一律放行', () => {
    const cases: TerminalKeyEventLike[] = [
      keyEvent({ key: 'c', ctrlKey: true }),
      keyEvent({ key: 'v', ctrlKey: true }),
      keyEvent({ key: 'v', ctrlKey: true, shiftKey: true, altKey: true }),
      keyEvent({ key: 'd', ctrlKey: true }),
      keyEvent({ key: 'a' }),
      keyEvent({ key: 'Enter' }),
      keyEvent({ key: 'ArrowUp' }),
      keyEvent({ key: 'f', ctrlKey: true, type: 'keyup' }),
    ];

    for (const event of cases) {
      expect(resolveTerminalShortcut(event, withSelection)).toBeNull();
    }
  });
});

describe('createTerminalCustomKeyHandler', () => {
  function createDeps(selection = '') {
    return {
      terminal: { getSelection: () => selection },
      copySelection: vi.fn(),
      requestPaste: vi.fn(),
      openSearch: vi.fn(),
      clearBuffer: vi.fn(),
      sendShellClear: vi.fn(),
      sendKillLine: vi.fn(),
    };
  }

  /** 让 `canReadClipboardText()` 返回 true（jsdom 默认没有 Clipboard API）。 */
  function stubClipboardApi(): void {
    Object.defineProperty(navigator, 'clipboard', {
      value: { readText: vi.fn(async () => ''), writeText: vi.fn(async () => undefined) },
      configurable: true,
    });
  }

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('复制命中时阻止默认行为并回传选中文本', () => {
    const deps = createDeps('echo hi');
    const handler = createTerminalCustomKeyHandler(deps);
    const event = new KeyboardEvent('keydown', {
      key: 'C',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });

    expect(handler(event)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(deps.copySelection).toHaveBeenCalledWith('echo hi');
  });

  it('无选中时复制快捷键交还浏览器', () => {
    const deps = createDeps('');
    const handler = createTerminalCustomKeyHandler(deps);
    const event = new KeyboardEvent('keydown', {
      key: 'C',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });

    expect(handler(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    expect(deps.copySelection).not.toHaveBeenCalled();
  });

  it('粘贴 / 搜索 / 清缓冲 / shell 清屏各自触发对应副作用', () => {
    stubClipboardApi();
    const deps = createDeps();
    const handler = createTerminalCustomKeyHandler(deps);

    handler(
      new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true, cancelable: true }),
    );
    handler(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true }));
    handler(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
    handler(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, cancelable: true }));

    expect(deps.requestPaste).toHaveBeenCalledTimes(1);
    expect(deps.openSearch).toHaveBeenCalledTimes(1);
    expect(deps.clearBuffer).toHaveBeenCalledTimes(1);
    expect(deps.sendShellClear).toHaveBeenCalledTimes(1);
  });

  it('读不到剪贴板时不拦截 Ctrl+Shift+V（交还浏览器原生粘贴）', () => {
    // 现场缺陷回归：拦截后 `readClipboardText` 抛「当前环境不支持读取剪贴板」，
    // 而浏览器原生粘贴本该在这类环境下正常工作。
    const deps = createDeps();
    const handler = createTerminalCustomKeyHandler(deps);
    const event = new KeyboardEvent('keydown', {
      key: 'V',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });

    expect(handler(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    expect(deps.requestPaste).not.toHaveBeenCalled();
  });

  it('⌘+Backspace 触发「删到行首」并阻止默认行为', () => {
    const deps = createDeps();
    const handler = createTerminalCustomKeyHandler(deps);
    const event = new KeyboardEvent('keydown', {
      key: 'Backspace',
      metaKey: true,
      cancelable: true,
    });

    expect(handler(event)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(deps.sendKillLine).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+C 中断信号原样放行', () => {
    const deps = createDeps('some selection');
    const handler = createTerminalCustomKeyHandler(deps);
    const event = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });

    expect(handler(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    expect(deps.copySelection).not.toHaveBeenCalled();
  });
});

describe('clipboard helpers', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(document, 'execCommand');
  });

  it('读取与写入都转发给 navigator.clipboard', async () => {
    const readText = vi.fn(async () => 'pasted text');
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { readText, writeText },
      configurable: true,
    });

    await expect(readClipboardText()).resolves.toBe('pasted text');
    await writeClipboardText('copied text');
    expect(writeText).toHaveBeenCalledWith('copied text');
  });

  it('能力探测只认 readText 是否存在', () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    expect(canReadClipboardText()).toBe(false);

    Object.defineProperty(navigator, 'clipboard', {
      value: { readText: vi.fn(async () => '') },
      configurable: true,
    });
    expect(canReadClipboardText()).toBe(true);
  });

  it('读不到剪贴板时给出可执行指引，而不是一句「环境不支持」', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });

    await expect(readClipboardText()).rejects.toThrow(CLIPBOARD_READ_UNAVAILABLE_HINT);
    // 指引里必须点名 Ctrl+V —— 那是这类环境里唯一可用的粘贴路径。
    expect(CLIPBOARD_READ_UNAVAILABLE_HINT).toContain('Ctrl+V');
  });

  it('写入在无 Clipboard API 时回落 execCommand，复制功能不被环境废掉', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });

    await expect(writeClipboardText('copied text')).resolves.toBeUndefined();
    expect(execCommand).toHaveBeenCalledWith('copy');
  });
});

describe('原生粘贴捕获', () => {
  function pasteEvent(data: Record<string, string> | null): {
    clipboardData: { getData: (type: string) => string } | null;
  } {
    return {
      clipboardData:
        data === null
          ? null
          : {
              getData: (type: string) => data[type] ?? '',
            },
    };
  }

  it('优先取 text/plain，缺省时回退 text', () => {
    expect(readClipboardEventText(pasteEvent({ 'text/plain': 'plain text' }))).toBe('plain text');
    expect(readClipboardEventText(pasteEvent({ text: 'legacy text' }))).toBe('legacy text');
    expect(
      readClipboardEventText(pasteEvent({ 'text/plain': 'plain text', text: 'legacy text' })),
    ).toBe('plain text');
  });

  it('没有 clipboardData / 只有富文本时返回空串（终端不接 HTML）', () => {
    expect(readClipboardEventText(pasteEvent(null))).toBe('');
    expect(readClipboardEventText(pasteEvent({ 'text/html': '<b>x</b>' }))).toBe('');
  });

  it('引导文案是操作态而不是错误：标题直接告诉用户按什么键', () => {
    expect(NATIVE_PASTE_PROMPT_TITLE).toContain('Ctrl+V');
    // 必须说清「为什么不能用」——否则用户会认为按钮坏了。
    expect(NATIVE_PASTE_PROMPT_DETAIL).toContain('HTTP');
    expect(NATIVE_PASTE_PROMPT_DETAIL).toContain('HTTPS');
    expect(NATIVE_PASTE_PROMPT_DETAIL).not.toContain('不支持');
  });
});
