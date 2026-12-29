import type {
  SlashCommandItem,
  MentionItem,
  ComposerMenuState,
} from '../../../../components/conversation-runtime/messages/support.js';
import {
  resolveComposerSlashTokenDeletion,
  sanitizeComposerPlainText,
  detectComposerTrigger,
} from '../../../../components/conversation-runtime/messages/support.js';
import { isImeComposingKeyboardEvent } from '../../../../components/chat/composer/ime-composition.js';

export interface ComposerCallbacksOptions {
  composerMenu: ComposerMenuState | null;
  setComposerMenu: (
    value:
      ComposerMenuState | null | ((prev: ComposerMenuState | null) => ComposerMenuState | null),
  ) => void;
  input: string;
  setInput: (value: string | ((prev: string) => string)) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  slashCommandItems: SlashCommandItem[];
  /** 输入框中已识别的斜杠 token（供整体删除，与高亮共用同一份目录）。 */
  slashTokens?: readonly string[];
  mentionItems: MentionItem[];
  stopCapability: string;
  streaming: boolean;
  canStopCurrentSessionStream: boolean;
  /**
   * 会话占用态。`running`（执行权被占用）与 `paused`（挂着未消解的待回答 / 待审批）
   * 都会把裸 Enter 降级为排队：前者硬发会撞单飞锁，后者硬发会撞待交互门禁。
   */
  remoteSessionBusyState: 'running' | 'paused' | null;
  stopActiveMessage: () => void;
  enqueueComposerMessage: () => Promise<boolean>;
  /**
   * 提交一次发送。`overrideText` 用于菜单「选中即发送」：那条路径不等 input 回写，
   * 直接以条目文本提交（否则会与 setState 的异步提交抢时序）。
   */
  sendMessage: (overrideText?: string) => Promise<boolean>;
  appendFiles: (files: File[]) => void;
  navigateInputHistory: (direction: 'older' | 'newer') => boolean;
  isBrowsingInputHistory: boolean;
  exitInputHistoryBrowsing: () => void;
}

export interface ComposerCallbacksReturn {
  handleKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  handleInputChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  handleInputSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => void;
  handlePaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  replaceComposerToken: (
    start: number,
    end: number,
    replacement: string,
    options?: { keepMenuOpen?: boolean },
  ) => void;
  applyComposerSelection: (item: SlashCommandItem | MentionItem) => Promise<void>;
  updateComposerMenu: (value: string, caret: number) => void;
}

export function useComposerCallbacks(opts: ComposerCallbacksOptions): ComposerCallbacksReturn {
  const {
    composerMenu,
    setComposerMenu,
    input,
    setInput,
    textareaRef,
    slashCommandItems,
    slashTokens = [],
    mentionItems,
    stopCapability,
    streaming,
    canStopCurrentSessionStream,
    remoteSessionBusyState,
    stopActiveMessage,
    enqueueComposerMessage,
    sendMessage,
    appendFiles,
    navigateInputHistory,
    isBrowsingInputHistory,
    exitInputHistoryBrowsing,
  } = opts;

  /**
   * 菜单里的命令 label 不一定带前导斜杠（`compact` 就是刻意省掉 `/` 的展示名），
   * 而用户输入必然是 `/compact`。比较前统一去掉前导斜杠 —— 否则「输入 `/compact`
   * 按回车」会被判成非精确命令，只补全一个空格、不发送，现场表现就是回车没反应。
   */
  function normalizeSlashLabel(value: string): string {
    return value.trim().toLowerCase().replace(/^\/+/, '');
  }

  function isExactSlashCommandInput(): boolean {
    if (!composerMenu || composerMenu.type !== 'slash') {
      return false;
    }

    const normalizedInput = normalizeSlashLabel(input);
    if (normalizedInput.length === 0) {
      return false;
    }

    return slashCommandItems.some((item) => normalizeSlashLabel(item.label) === normalizedInput);
  }

  function replaceComposerToken(
    start: number,
    end: number,
    replacement: string,
    options?: { keepMenuOpen?: boolean },
  ) {
    const before = input.slice(0, start);
    const after = input.slice(end);
    const nextValue = `${before}${replacement}${after}`;
    const nextCaret = before.length + replacement.length;
    exitInputHistoryBrowsing();
    setInput(nextValue);
    if (options?.keepMenuOpen) {
      updateComposerMenu(nextValue, nextCaret);
    } else {
      setComposerMenu(null);
    }
    requestAnimationFrame(() => {
      if (!textareaRef.current) return;
      textareaRef.current.focus();
      textareaRef.current.setSelectionRange(nextCaret, nextCaret);
    });
  }

  async function applyComposerSelection(item: SlashCommandItem | MentionItem) {
    if (!composerMenu) return;
    if (item.kind === 'slash') {
      if (item.type === 'insert') {
        const insertText = item.insertText ?? '';
        replaceComposerToken(composerMenu.start, composerMenu.end, insertText);
        // 「选中即发送」：服务端斜杠命令没有参数补全，点选就等于执行。先把文本写回
        // 输入框（保持点选后可见的痕迹），再以 overrideText 立即提交一次。
        if (item.sendOnSelect === true) {
          const commandText = insertText.trim();
          if (commandText.length > 0) {
            await sendMessage(commandText);
          }
        }
        return;
      }
      setComposerMenu(null);
      await item.onSelect();
      return;
    }
    if (item.isDirectory === true || item.keepsMenuOpen === true) {
      replaceComposerToken(composerMenu.start, composerMenu.end, item.insertText, {
        keepMenuOpen: true,
      });
      return;
    }
    replaceComposerToken(composerMenu.start, composerMenu.end, item.insertText);
    await item.onSelect?.();
  }

  function shouldNavigateOlderInputHistory(textarea: HTMLTextAreaElement) {
    const selectionStart = textarea.selectionStart ?? 0;
    const selectionEnd = textarea.selectionEnd ?? selectionStart;
    if (selectionStart !== selectionEnd) {
      return false;
    }

    if (!input.includes('\n')) {
      return true;
    }

    return selectionStart === 0;
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // 输入法组合态下不做任何按键拦截，交还给浏览器/输入法处理。
    // 否则中文用户按回车确认候选词会被当成「发送消息」。
    if (isImeComposingKeyboardEvent(e)) {
      return;
    }
    if (composerMenu) {
      const currentItems = composerMenu.type === 'slash' ? slashCommandItems : mentionItems;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setComposerMenu((prev) =>
          prev
            ? {
                ...prev,
                selectedIndex:
                  currentItems.length === 0 ? 0 : (prev.selectedIndex + 1) % currentItems.length,
              }
            : prev,
        );
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setComposerMenu((prev) =>
          prev
            ? {
                ...prev,
                selectedIndex:
                  currentItems.length === 0
                    ? 0
                    : (prev.selectedIndex - 1 + currentItems.length) % currentItems.length,
              }
            : prev,
        );
        return;
      }
      if (e.key === 'Enter' && currentItems.length > 0 && isExactSlashCommandInput()) {
        e.preventDefault();
        setComposerMenu(null);
        void sendMessage();
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && currentItems.length > 0) {
        e.preventDefault();
        const selectedItem = currentItems[composerMenu.selectedIndex] ?? currentItems[0];
        if (selectedItem) void applyComposerSelection(selectedItem);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setComposerMenu(null);
        return;
      }
    }
    // 高亮斜杠 token 按整体删除：菜单打开时仍按普通文本编辑（用户可能正在改查询词），
    // 菜单关闭后 Backspace / Delete 一次移除整个 token 及其后紧跟的一个空格。
    if (
      (e.key === 'Backspace' || e.key === 'Delete') &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !e.nativeEvent.isComposing &&
      !composerMenu &&
      slashTokens.length > 0
    ) {
      const selectionStart = e.currentTarget.selectionStart ?? 0;
      const selectionEnd = e.currentTarget.selectionEnd ?? selectionStart;
      const deletion = resolveComposerSlashTokenDeletion(input, slashTokens, {
        key: e.key,
        selectionStart,
        selectionEnd,
      });
      if (deletion) {
        e.preventDefault();
        replaceComposerToken(deletion.start, deletion.end, '');
        return;
      }
    }
    const isPlainHistoryNavigationKey =
      !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.nativeEvent.isComposing;
    if (
      isPlainHistoryNavigationKey &&
      e.key === 'ArrowUp' &&
      shouldNavigateOlderInputHistory(e.currentTarget) &&
      navigateInputHistory('older')
    ) {
      e.preventDefault();
      return;
    }
    if (
      isPlainHistoryNavigationKey &&
      e.key === 'ArrowDown' &&
      isBrowsingInputHistory &&
      navigateInputHistory('newer')
    ) {
      e.preventDefault();
      return;
    }
    if ((stopCapability === 'precise' || stopCapability === 'best_effort') && e.key === 'Escape') {
      e.preventDefault();
      void stopActiveMessage();
      return;
    }
    // 带修饰键的 Enter（如 Cmd/Ctrl+Enter）由输入框层处理为「追加排队」，
    // 这里不拦截，避免被降级成普通发送。
    //
    // 两种「占用」都必须把 Enter 降级为排队，缺一不可：
    // - `running`：网关持有单飞锁，硬发必被拒成 SESSION_ALREADY_RUNNING；
    // - `paused`：会话挂着未消解的待回答 / 待审批，硬发会撞 SESSION_PENDING_INTERACTION；
    //   更要紧的是那条提问卡会继续亮着（界面仍说「在等你回答」），而新一轮已经跑起来——
    //   这正是「没等用户回答就继续往下执行」的观感来源。用户此刻敲的文字应当排进待发
    //   队列，等交互消解（或本轮结束）后由 drain 自动发出。
    const isPlainEnter = e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
    if (
      (streaming || canStopCurrentSessionStream || remoteSessionBusyState !== null) &&
      isPlainEnter
    ) {
      e.preventDefault();
      void enqueueComposerMessage();
      return;
    }
    if (isPlainEnter) {
      e.preventDefault();
      void sendMessage();
    }
  }

  function handleInputChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const nextValue = e.target.value;
    exitInputHistoryBrowsing();
    setInput(nextValue);
    updateComposerMenu(nextValue, e.target.selectionStart ?? nextValue.length);
  }

  function handleInputSelect(e: React.SyntheticEvent<HTMLTextAreaElement>) {
    const target = e.currentTarget;
    updateComposerMenu(target.value, target.selectionStart ?? target.value.length);
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const imageFiles = Array.from(e.clipboardData.items)
      .filter((item) => item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file))
      .map((file, index) => {
        if (file.name) return file;
        const extension = file.type.split('/')[1] || 'png';
        return new File([file], `pasted-image-${Date.now()}-${index}.${extension}`, {
          type: file.type,
        });
      });

    const pastedText = e.clipboardData.getData('text/plain');
    const sanitizedPastedText = sanitizeComposerPlainText(pastedText);
    const shouldInterceptTextPaste = sanitizedPastedText !== pastedText;

    if (imageFiles.length > 0 || shouldInterceptTextPaste) {
      e.preventDefault();
      if (sanitizedPastedText.length > 0) {
        exitInputHistoryBrowsing();
        const target = e.currentTarget;
        const selectionStart = target.selectionStart ?? target.value.length;
        const selectionEnd = target.selectionEnd ?? selectionStart;
        const nextValue =
          target.value.slice(0, selectionStart) +
          sanitizedPastedText +
          target.value.slice(selectionEnd);
        const nextCaret = selectionStart + sanitizedPastedText.length;
        setInput(nextValue);
        updateComposerMenu(nextValue, nextCaret);
        requestAnimationFrame(() => {
          textareaRef.current?.setSelectionRange(nextCaret, nextCaret);
        });
      }
      if (imageFiles.length > 0) appendFiles(imageFiles);
      return;
    }
  }

  function updateComposerMenu(value: string, caret: number) {
    const trigger = detectComposerTrigger(value, caret);
    if (!trigger) {
      setComposerMenu(null);
      return;
    }
    setComposerMenu((prev) => {
      if (
        !prev ||
        prev.type !== trigger.type ||
        prev.start !== trigger.start ||
        prev.end !== trigger.end
      ) {
        return { ...trigger, selectedIndex: 0 };
      }
      return { ...trigger, selectedIndex: prev.selectedIndex };
    });
  }

  return {
    handleKeyDown,
    handleInputChange,
    handleInputSelect,
    handlePaste,
    replaceComposerToken,
    applyComposerSelection,
    updateComposerMenu,
  };
}
