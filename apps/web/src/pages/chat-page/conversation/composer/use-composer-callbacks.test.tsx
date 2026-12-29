// @vitest-environment jsdom
import React, { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ComposerMenuState,
  MentionItem,
  SlashCommandItem,
} from '../../../../components/conversation-runtime/messages/support.js';
import { detectComposerTrigger } from '../../../../components/conversation-runtime/messages/support.js';
import { useComposerCallbacks } from './use-composer-callbacks.js';

afterEach(() => {
  cleanup();
});

describe('useComposerCallbacks', () => {
  function renderHarness(
    input = '继续跟进这个问题',
    overrides: Partial<Parameters<typeof useComposerCallbacks>[0]> = {},
  ) {
    const navigateInputHistory = vi.fn(() => true);
    const exitInputHistoryBrowsing = vi.fn();
    const enqueueComposerMessage = vi.fn(async () => true);
    const sendMessage = vi.fn(async () => true);

    function Harness() {
      const [value, setValue] = useState(input);
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      const callbacks = useComposerCallbacks({
        composerMenu: null,
        setComposerMenu: () => undefined,
        input: value,
        setInput: setValue,
        textareaRef,
        slashCommandItems: [],
        mentionItems: [],
        stopCapability: 'none',
        streaming: false,
        canStopCurrentSessionStream: false,
        remoteSessionBusyState: null,
        stopActiveMessage: () => undefined,
        enqueueComposerMessage,
        sendMessage,
        appendFiles: () => undefined,
        navigateInputHistory,
        isBrowsingInputHistory: false,
        exitInputHistoryBrowsing,
        ...overrides,
      });

      return (
        <textarea
          ref={textareaRef}
          value={value}
          onChange={callbacks.handleInputChange}
          onKeyDown={callbacks.handleKeyDown}
        />
      );
    }

    const view = render(<Harness />);

    return {
      exitInputHistoryBrowsing,
      enqueueComposerMessage,
      navigateInputHistory,
      sendMessage,
      textarea: view.getByRole('textbox'),
    };
  }

  it('输入法组合态按 Enter 不会发送消息', () => {
    const { sendMessage, textarea } = renderHarness('nihao');

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('输入法组合态按 Enter 也不会触发排队', () => {
    const { enqueueComposerMessage, sendMessage, textarea } = renderHarness('继续跟进这个问题', {
      remoteSessionBusyState: 'running',
    });

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });

    expect(enqueueComposerMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('忙碌态按 Enter 会排队，而不是直接发送', () => {
    const { enqueueComposerMessage, sendMessage, textarea } = renderHarness('继续跟进这个问题', {
      remoteSessionBusyState: 'running',
    });

    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(enqueueComposerMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('暂停态（等待审批 / 等待回答）按 Enter 排队，不硬发新一轮', () => {
    // paused 时网关**仍会拒绝**新一轮：`routes/stream.ts` 在重放之后用
    // `hasPendingSessionInteraction` 判定，命中即返回 409 `SESSION_PENDING_INTERACTION`。
    // 硬发的后果比「静默入队」更糟——提问卡继续亮着、错误提示弹出、文字还留在输入框
    // 里；而排队是「先落库、不丢」：交互消解后由网关侧 drain（`scheduleComposerQueueAutoRun`）
    // 自动发出。会话空闲态才轮到直接发送，见下一条用例。
    const { enqueueComposerMessage, sendMessage, textarea } = renderHarness('先做这件事', {
      remoteSessionBusyState: 'paused',
    });

    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(enqueueComposerMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('完整 slash 命令在菜单打开时按 Enter 会直接发送，而不是再次补全', () => {
    const setComposerMenu = vi.fn();
    const { sendMessage, textarea } = renderHarness('/compact', {
      composerMenu: {
        type: 'slash',
        query: 'compact',
        start: 0,
        end: 8,
        selectedIndex: 0,
      },
      setComposerMenu,
      slashCommandItems: [
        {
          id: 'slash-compact',
          kind: 'slash',
          source: 'command',
          type: 'insert',
          label: '/compact',
          description: '压缩当前会话上下文',
          badgeLabel: '命令',
          insertText: '/compact ',
          onSelect: async () => undefined,
        },
      ],
    });

    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(setComposerMenu).toHaveBeenCalledWith(null);
  });

  it('菜单 label 省略前导斜杠时（/compact 展示为 compact），输入 /compact 按 Enter 仍然直接发送', () => {
    const { sendMessage, textarea } = renderHarness('/compact', {
      composerMenu: {
        type: 'slash',
        query: 'compact',
        start: 0,
        end: 8,
        selectedIndex: 0,
      },
      slashCommandItems: [
        {
          id: 'slash-compact',
          kind: 'slash',
          source: 'command',
          type: 'insert',
          label: 'compact',
          description: '压缩当前会话上下文',
          badgeLabel: '命令',
          insertText: '/compact ',
          onSelect: async () => undefined,
        },
      ],
    });

    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('单行输入按 ArrowUp 会进入历史浏览', () => {
    const { navigateInputHistory, textarea } = renderHarness('继续跟进这个问题');

    fireEvent.keyDown(textarea, { key: 'ArrowUp' });

    expect(navigateInputHistory).toHaveBeenCalledWith('older');
  });

  it('历史浏览态按 ArrowDown 会回到更新的记录', () => {
    const { navigateInputHistory, textarea } = renderHarness('旧记录', {
      isBrowsingInputHistory: true,
    });

    fireEvent.keyDown(textarea, { key: 'ArrowDown' });

    expect(navigateInputHistory).toHaveBeenCalledWith('newer');
  });

  it('多行输入且光标不在首行时，ArrowUp 不抢占原生移动', () => {
    const { navigateInputHistory, textarea } = renderHarness('第一行\n第二行');
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new TypeError('Expected textarea element.');
    }
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);

    fireEvent.keyDown(textarea, { key: 'ArrowUp' });

    expect(navigateInputHistory).not.toHaveBeenCalled();
  });

  it('带修饰键的 ArrowUp 不触发输入历史浏览', () => {
    const { navigateInputHistory, textarea } = renderHarness('继续跟进这个问题');

    fireEvent.keyDown(textarea, { key: 'ArrowUp', altKey: true });

    expect(navigateInputHistory).not.toHaveBeenCalled();
  });

  it('Backspace 在已识别的斜杠 token 尾部整体删除 token 与尾随空格', () => {
    const { textarea } = renderHarness('/git-master 帮我提交', {
      slashTokens: ['/git-master'],
    });
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new TypeError('Expected textarea element.');
    }
    textarea.setSelectionRange(12, 12);

    fireEvent.keyDown(textarea, { key: 'Backspace' });

    expect(textarea.value).toBe('帮我提交');
  });

  it('斜杠菜单打开时 Backspace 保持普通逐字编辑，不整体删除', () => {
    const { textarea } = renderHarness('/git-master', {
      slashTokens: ['/git-master'],
      composerMenu: { type: 'slash', query: 'git-master', start: 0, end: 11, selectedIndex: 0 },
    });
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new TypeError('Expected textarea element.');
    }
    textarea.setSelectionRange(11, 11);

    const notPrevented = fireEvent.keyDown(textarea, { key: 'Backspace' });

    expect(notPrevented).toBe(true);
    expect(textarea.value).toBe('/git-master');
  });
});

describe('useComposerCallbacks @ 提及选择', () => {
  const DIRECTORY_ITEM: MentionItem = {
    id: 'dir:apps',
    kind: 'mention',
    label: 'apps/',
    description: '',
    insertText: '@apps/',
    isDirectory: true,
  };

  const SSH_CATEGORY_ITEM: MentionItem = {
    id: 'ssh-category',
    kind: 'mention',
    source: 'ssh-category',
    label: 'SSH 配置',
    description: '引用已配置的 SSH 连接作为上下文',
    insertText: '@ssh:',
    keepsMenuOpen: true,
  };

  const FILE_ITEM: MentionItem = {
    id: 'src/a.ts',
    kind: 'mention',
    label: 'a.ts',
    description: 'src',
    insertText: '@src/a.ts ',
  };

  const BOT_ITEM: MentionItem = {
    id: 'bot:bot-1',
    kind: 'mention',
    label: '值班助手',
    description: 'Bot · 巡检构建',
    insertText: '@值班助手 ',
  };

  function renderSelectionHarness(options: {
    initialInput: string;
    initialMenu: NonNullable<ComposerMenuState>;
    item: MentionItem | SlashCommandItem;
    sendMessage?: (text?: string) => Promise<boolean>;
  }) {
    let applySelection: ((item: MentionItem | SlashCommandItem) => Promise<void>) | null = null;
    const sendMessage = options.sendMessage ?? (async () => true);
    let latestMenu: ComposerMenuState = options.initialMenu;

    function Harness() {
      const [value, setValue] = useState(options.initialInput);
      const [menu, setMenu] = useState<ComposerMenuState>(options.initialMenu);
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      latestMenu = menu;

      const callbacks = useComposerCallbacks({
        composerMenu: menu,
        setComposerMenu: (next) => {
          setMenu((prev) => (typeof next === 'function' ? next(prev) : next));
        },
        input: value,
        setInput: setValue,
        textareaRef,
        slashCommandItems: options.item.kind === 'slash' ? [options.item] : [],
        mentionItems: options.item.kind === 'mention' ? [options.item] : [],
        stopCapability: 'none',
        streaming: false,
        canStopCurrentSessionStream: false,
        remoteSessionBusyState: null,
        stopActiveMessage: () => undefined,
        enqueueComposerMessage: async () => true,
        sendMessage,
        appendFiles: () => undefined,
        navigateInputHistory: () => false,
        isBrowsingInputHistory: false,
        exitInputHistoryBrowsing: () => undefined,
      });
      applySelection = callbacks.applyComposerSelection;

      return (
        <div>
          <textarea ref={textareaRef} value={value} readOnly />
          <span data-testid="composer-input">{value}</span>
        </div>
      );
    }

    const view = render(<Harness />);

    return {
      getInput: () => view.getByTestId('composer-input').textContent ?? '',
      getMenu: () => latestMenu,
      sendMessage,
      applySelection: async () => {
        const selection = applySelection;
        if (!selection) {
          throw new Error('applyComposerSelection 未初始化');
        }
        await act(async () => {
          await selection(options.item);
        });
      },
    };
  }

  it('选中目录后菜单保持打开并写入 @apps/ 前缀', async () => {
    const harness = renderSelectionHarness({
      initialInput: '@app',
      initialMenu: { type: 'mention', query: 'app', start: 0, end: 4, selectedIndex: 0 },
      item: DIRECTORY_ITEM,
    });

    await harness.applySelection();

    expect(harness.getInput()).toBe('@apps/');
    expect(harness.getMenu()).toMatchObject({
      type: 'mention',
      query: 'apps/',
      start: 0,
      end: 6,
    });
    expect(detectComposerTrigger('@apps/', 6)).toEqual({
      type: 'mention',
      query: 'apps/',
      start: 0,
      end: 6,
    });
  });

  it('选中 SSH 分类入口后菜单保持打开并写入 @ssh: 前缀', async () => {
    const harness = renderSelectionHarness({
      initialInput: '@',
      initialMenu: { type: 'mention', query: '', start: 0, end: 1, selectedIndex: 0 },
      item: SSH_CATEGORY_ITEM,
    });

    await harness.applySelection();

    expect(harness.getInput()).toBe('@ssh:');
    expect(harness.getMenu()).toMatchObject({
      type: 'mention',
      query: 'ssh:',
      start: 0,
      end: 5,
    });
  });

  it('选中带 onSelect 的提及条目时写入文本并触发回调', async () => {
    const onSelect = vi.fn();
    const harness = renderSelectionHarness({
      initialInput: '@ssh:',
      initialMenu: { type: 'mention', query: 'ssh:', start: 0, end: 5, selectedIndex: 0 },
      item: {
        id: 'ssh:conn-1',
        kind: 'mention',
        source: 'ssh',
        label: '生产服务器',
        description: 'SSH · deploy@prod.example.com:22',
        insertText: '@ssh:生产服务器 (deploy@prod.example.com:22) ',
        onSelect,
      },
    });

    await harness.applySelection();

    expect(harness.getInput()).toBe('@ssh:生产服务器 (deploy@prod.example.com:22) ');
    expect(harness.getMenu()).toBeNull();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('选中文件后关闭菜单并写入带尾随空格的 @path', async () => {
    const harness = renderSelectionHarness({
      initialInput: '@src/a',
      initialMenu: { type: 'mention', query: 'src/a', start: 0, end: 6, selectedIndex: 0 },
      item: FILE_ITEM,
    });

    await harness.applySelection();

    expect(harness.getInput()).toBe('@src/a.ts ');
    expect(harness.getMenu()).toBeNull();
  });

  it('选中 Bot 后关闭菜单并写入 @<bot.name>', async () => {
    const harness = renderSelectionHarness({
      initialInput: '@值班',
      initialMenu: { type: 'mention', query: '值班', start: 0, end: 3, selectedIndex: 0 },
      item: BOT_ITEM,
    });

    await harness.applySelection();

    expect(harness.getInput()).toBe('@值班助手 ');
    expect(harness.getMenu()).toBeNull();
  });

  it('选中服务端斜杠命令会直接发送，而不是停在补全态', async () => {
    const sendMessage = vi.fn(async () => true);
    const harness = renderSelectionHarness({
      initialInput: '/comp',
      initialMenu: { type: 'slash', query: 'comp', start: 0, end: 5, selectedIndex: 0 },
      sendMessage,
      item: {
        id: 'slash-compact',
        kind: 'slash',
        source: 'command',
        type: 'insert',
        label: 'compact',
        description: '压缩当前会话上下文',
        badgeLabel: '命令',
        insertText: '/compact ',
        sendOnSelect: true,
        onSelect: async () => undefined,
      },
    });

    await harness.applySelection();

    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    expect(harness.sendMessage).toHaveBeenCalledWith('/compact');
    expect(harness.getMenu()).toBeNull();
  });

  it('技能类斜杠条目只补全高亮 token，不替换成整句指令文本，也不自动发送', async () => {
    const sendMessage = vi.fn(async () => true);
    const harness = renderSelectionHarness({
      initialInput: '/git',
      initialMenu: { type: 'slash', query: 'git', start: 0, end: 4, selectedIndex: 0 },
      sendMessage,
      item: {
        id: 'skill:git-master',
        kind: 'slash',
        source: 'skill',
        type: 'insert',
        label: 'git-master',
        description: 'git 工作流',
        token: '/git-master',
        insertText: '/git-master ',
        promptText: '使用技能「git-master」：',
        onSelect: async () => undefined,
      },
    });

    await harness.applySelection();

    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(harness.getInput()).toBe('/git-master ');
  });
});
