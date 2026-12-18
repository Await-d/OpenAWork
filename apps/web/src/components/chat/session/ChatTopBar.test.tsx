// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatTopBar, type ChatTopBarProps } from './ChatTopBar.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';

function installMatchMedia(width: number): () => void {
  const originalMatchMedia = window.matchMedia;

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      // 同时支持 min-width / max-width / 区间查询：`MEDIA.desktop` 是 min-width，
      // 只解析 max-width 会让它恒为 false，把桌面视口误判成紧凑档。
      const minWidth = /min-width:\s*(\d+)px/.exec(query)?.[1];
      const maxWidth = /max-width:\s*(\d+)px/.exec(query)?.[1];
      const matches =
        minWidth && maxWidth
          ? width >= Number(minWidth) && width <= Number(maxWidth)
          : minWidth
            ? width >= Number(minWidth)
            : maxWidth
              ? width <= Number(maxWidth)
              : false;

      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });

  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  };
}

/**
 * 注入一个只回调一次的 ResizeObserver 桩。
 *
 * 顶栏的收敛依据是**自身实测宽度**（平板上减去常驻侧栏后只有 460px 左右），
 * 而 jsdom 没有 ResizeObserver —— 不注入就只能验到「视口回落」那一档。
 */
function installResizeObserver(width: number): () => void {
  const original = globalThis.ResizeObserver;

  class StubResizeObserver {
    private readonly callback: ResizeObserverCallback;

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }

    observe(): void {
      this.callback(
        [{ contentRect: { width } } as unknown as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }

    unobserve(): void {
      return;
    }

    disconnect(): void {
      return;
    }
  }

  globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;

  return () => {
    globalThis.ResizeObserver = original;
  };
}

function renderTopBar(props: Partial<ChatTopBarProps> = {}) {
  return render(
    <ChatTopBar
      {...props}
      dialogueMode={props.dialogueMode ?? 'coding'}
      dialogueModeReady={props.dialogueModeReady ?? true}
      onChangeDialogueMode={props.onChangeDialogueMode ?? (() => undefined)}
      rightOpen={props.rightOpen ?? false}
      onToggleRightOpen={props.onToggleRightOpen ?? (() => undefined)}
    />,
  );
}

afterEach(() => {
  cleanup();
});

describe('ChatTopBar — 工作区绑定 chip', () => {
  it('未提供 workspaceBinding 时不渲染 chip', () => {
    renderTopBar();

    expect(screen.queryByTestId('chat-top-bar-workspace-binding')).toBeNull();
  });

  it('新建会话（提供 onSelect）渲染为可点击 chip，点击触发调整回调', () => {
    const onSelect = vi.fn();
    renderTopBar({
      workspaceBinding: {
        label: 'OpenAWork',
        fullPath: '/home/await/project/OpenAWork',
        onSelect,
      },
    });

    const chip = screen.getByTestId('chat-top-bar-workspace-binding');
    expect(chip.getAttribute('data-interactive')).toBe('true');
    expect(chip.textContent).toContain('OpenAWork');
    expect(chip.getAttribute('title')).toContain('调整绑定工作区');

    fireEvent.click(chip);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('未绑定工作区的新会话提供「选择要绑定的工作区」入口', () => {
    const onSelect = vi.fn();
    renderTopBar({ workspaceBinding: { label: '未指定工作区', fullPath: null, onSelect } });

    const chip = screen.getByRole('button', { name: '选择要绑定的工作区' });
    fireEvent.click(chip);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('顶栏 chip 显示当前 host 标识与 tooltip', () => {
    renderTopBar({
      workspaceBinding: {
        label: 'OpenAWork',
        fullPath: '/home/await/project/OpenAWork',
        hostLabel: 'SSH · dev-box',
      },
    });
    const chip = screen.getByTestId('chat-top-bar-workspace-binding');
    expect(screen.getByTestId('chat-top-bar-host-label').textContent).toBe('SSH · dev-box');
    expect(chip.getAttribute('title')).toContain('Host：SSH · dev-box');
  });

  it('对话开始后（无 onSelect）chip 转为只读锁定态，不再触发调整', () => {
    renderTopBar({
      workspaceBinding: { label: 'OpenAWork', fullPath: '/home/await/project/OpenAWork' },
    });

    const chip = screen.getByTestId('chat-top-bar-workspace-binding');
    expect(chip.getAttribute('data-interactive')).toBe('false');
    expect(chip.getAttribute('title')).toContain('绑定已锁定');
    expect(screen.queryByRole('button', { name: /调整绑定工作区/ })).toBeNull();
  });
});

describe('ChatTopBar — YOLO 已从顶栏移除', () => {
  it('permissionMode="yolo" 不再渲染任何 YOLO 入口或只读 chip', () => {
    renderTopBar({ permissionMode: 'yolo' });

    expect(screen.queryByTestId('chat-top-bar-yolo-chip')).toBeNull();
    expect(screen.queryByRole('button', { name: 'YOLO' })).toBeNull();
    expect(screen.queryByText('YOLO')).toBeNull();
  });
});

describe('ChatTopBar — 编辑器 / 浏览器 / 全屏入口由回调决定是否渲染', () => {
  it('未提供回调（Fusion 统一面板接管）时不渲染编辑器 / 浏览器 / 全屏按钮', () => {
    renderTopBar();

    expect(screen.queryByTestId('chat-top-bar-editor-toggle')).toBeNull();
    expect(screen.queryByTestId('chat-top-bar-browser-toggle')).toBeNull();
    expect(screen.queryByTestId('chat-top-bar-fullscreen-toggle')).toBeNull();
  });

  it('提供 onToggleEditorMode 时渲染编辑器按钮并触发回调', () => {
    const onToggleEditorMode = vi.fn();
    renderTopBar({ editorMode: false, onToggleEditorMode });

    const button = screen.getByTestId('chat-top-bar-editor-toggle');
    expect(button.getAttribute('title')).toBe('打开代码编辑器');

    fireEvent.click(button);
    expect(onToggleEditorMode).toHaveBeenCalledTimes(1);
  });

  it('提供 onOpenBrowser 时渲染浏览器按钮并触发回调', () => {
    const onOpenBrowser = vi.fn();
    renderTopBar({ onOpenBrowser });

    fireEvent.click(screen.getByTestId('chat-top-bar-browser-toggle'));

    expect(onOpenBrowser).toHaveBeenCalledTimes(1);
  });

  it('提供 onToggleEditorFullScreen 时渲染全屏按钮并反映 pressed 状态', () => {
    const onToggleEditorFullScreen = vi.fn();
    renderTopBar({ editorFullScreen: true, onToggleEditorFullScreen });

    const button = screen.getByTestId('chat-top-bar-fullscreen-toggle');
    expect(button.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(button);
    expect(onToggleEditorFullScreen).toHaveBeenCalledTimes(1);
  });
});

describe('ChatTopBar — 审批方式档位标识', () => {
  it('permissionMode="auto-edit" 渲染中性（aux）只读 chip，不使用琥珀警示色', () => {
    renderTopBar({ permissionMode: 'auto-edit' });

    const chip = screen.getByTestId('chat-top-bar-auto-edit-chip');
    expect(chip.tagName).toBe('SPAN');
    expect(chip.getAttribute('data-readonly')).toBe('true');
    expect(chip.getAttribute('data-tone')).toBe('info');
    expect(chip.getAttribute('title')).toBe('编辑自动（在输入框中切换）');
    expect(chip.textContent).toContain('编辑自动');
    expect(chip.getAttribute('style') ?? '').not.toContain('--warning');
    expect(screen.queryByTestId('chat-top-bar-yolo-chip')).toBeNull();
  });

  it('permissionMode="ask" 不渲染任何只读标识', () => {
    renderTopBar({ permissionMode: 'ask' });

    expect(screen.queryByTestId('chat-top-bar-yolo-chip')).toBeNull();
    expect(screen.queryByTestId('chat-top-bar-auto-edit-chip')).toBeNull();
  });

  it('未提供 permissionMode 时不渲染任何只读标识', () => {
    renderTopBar();

    expect(screen.queryByTestId('chat-top-bar-yolo-chip')).toBeNull();
    expect(screen.queryByTestId('chat-top-bar-auto-edit-chip')).toBeNull();
  });
});

describe('ChatTopBar — 来源会话只读标识', () => {
  it('提供 sourceBadgeLabel 时渲染只读 chip 并隐藏三模式切换器', () => {
    renderTopBar({ sourceBadgeLabel: '渠道：飞书' });

    const chip = screen.getByTestId('chat-top-bar-source-chip');
    expect(chip.tagName).toBe('SPAN');
    expect(chip.getAttribute('data-readonly')).toBe('true');
    expect(chip.textContent).toContain('渠道：飞书');
    expect(screen.queryByTestId('dialogue-mode-toggle')).toBeNull();
  });

  it('来源会话不渲染「确认转换」按钮（即便调用方传了回调）', () => {
    renderTopBar({
      dialogueMode: 'clarify',
      sourceBadgeLabel: '定时任务',
      onConfirmClarifySwitch: vi.fn(),
    });

    expect(screen.getByTestId('chat-top-bar-source-chip').textContent).toContain('定时任务');
    expect(screen.queryByTestId('dialogue-mode-switch-button')).toBeNull();
  });

  it('未提供来源标识时行为不变：渲染切换器、不渲染 chip', () => {
    renderTopBar({ dialogueMode: 'clarify' });

    expect(screen.getByTestId('dialogue-mode-toggle')).not.toBeNull();
    expect(screen.queryByTestId('chat-top-bar-source-chip')).toBeNull();
  });

  it('显式传 null 与缺省等价（非来源会话）', () => {
    renderTopBar({ sourceBadgeLabel: null });

    expect(screen.getByTestId('dialogue-mode-toggle')).not.toBeNull();
    expect(screen.queryByTestId('chat-top-bar-source-chip')).toBeNull();
  });
});

/**
 * metadata 未水合的窗口：`dialogueMode` 还只是「用户默认值」这个假值，此刻渲染出的
 * 切换器对来源会话既显示错误模式又可写，故整个窗口内不渲染任何模式控件。
 */
describe('ChatTopBar — 模式控件的水合门控', () => {
  it('未水合时不渲染切换器与「确认转换」', () => {
    renderTopBar({
      dialogueMode: 'clarify',
      dialogueModeReady: false,
      onConfirmClarifySwitch: vi.fn(),
    });

    expect(screen.queryByTestId('dialogue-mode-toggle')).toBeNull();
    expect(screen.queryByTestId('dialogue-mode-switch-button')).toBeNull();
    // 也不应误渲染成来源 chip：未水合时根本还不知道来源。
    expect(screen.queryByTestId('chat-top-bar-source-chip')).toBeNull();
  });

  it('水合后（草稿态 / 已加载）恢复渲染', () => {
    renderTopBar({ dialogueModeReady: true });
    expect(screen.getByTestId('dialogue-mode-toggle')).not.toBeNull();

    cleanup();
    renderTopBar({
      dialogueMode: 'clarify',
      dialogueModeReady: true,
      onConfirmClarifySwitch: vi.fn(),
    });
    expect(screen.getByTestId('dialogue-mode-switch-button')).not.toBeNull();
  });

  it('来源会话优先显示只读 chip（badge 与未水合互斥：badge 只可能在水合后产生）', () => {
    renderTopBar({ dialogueModeReady: false, sourceBadgeLabel: '渠道：飞书' });

    expect(screen.getByTestId('chat-top-bar-source-chip').textContent).toContain('渠道：飞书');
    expect(screen.queryByTestId('dialogue-mode-toggle')).toBeNull();
  });
});

describe('ChatTopBar — 手机档顶栏收敛', () => {
  it('≤640px 收起次要入口，并把终端 / 会话面板按钮收成图标', () => {
    const restoreMatchMedia = installMatchMedia(640);

    try {
      renderTopBar({
        sessionInfo: { title: '会话 abcdefgh', modelLabel: 'gpt-4o', modeLabel: '编程' },
        onOpenCommandPalette: vi.fn(),
        bookmarkCount: 3,
        onToggleMultiSelect: vi.fn(),
        permissionMode: 'auto-edit',
        onToggleTerminalPanel: vi.fn(),
        onToggleReviewPanel: vi.fn(),
      });

      // 这些入口在 375px 上会把左组压到几十像素，进而让模式切换器溢出重叠。
      expect(screen.queryByTitle('命令面板 (⌘K)')).toBeNull();
      expect(screen.queryByText(/多选/)).toBeNull();
      expect(screen.queryByText(/⭐/)).toBeNull();
      expect(screen.queryByTestId('chat-top-bar-auto-edit-chip')).toBeNull();

      // 文字收成图标：title 仍保留，无障碍名称不变。
      expect(screen.getByTitle('展开终端面板').textContent).toBe('');
      expect(screen.getByTitle('展开会话面板').textContent).toBe('');
    } finally {
      restoreMatchMedia();
    }
  });

  it('平板视口（768px）顶栏实测只有 600px 时收敛，但仍保留模型 / 模式副文案', () => {
    const restoreMatchMedia = installMatchMedia(768);
    const restoreResizeObserver = installResizeObserver(600);

    try {
      renderTopBar({
        sessionInfo: { title: '会话 abcdefgh', modelLabel: 'gpt-4o', modeLabel: '编程' },
        onOpenCommandPalette: vi.fn(),
        onToggleMultiSelect: vi.fn(),
      });

      // 768 视口减去常驻侧栏后顶栏只剩 600px 左右：按视口断点（≤640）判断会
      // 漏掉这一档，手机上已修好的溢出重叠就会在平板上复现。
      expect(screen.queryByTitle('命令面板 (⌘K)')).toBeNull();
      expect(screen.queryByText(/多选/)).toBeNull();
      // 600 仍宽于 520：模型 / 模式副文案保留。
      expect(screen.getByText('gpt-4o')).not.toBeNull();
    } finally {
      restoreResizeObserver();
      restoreMatchMedia();
    }
  });

  it('顶栏实测宽度足够（900px）时不收敛，桌面入口照常可用', () => {
    const restoreMatchMedia = installMatchMedia(1180);
    const restoreResizeObserver = installResizeObserver(900);

    try {
      renderTopBar({
        sessionInfo: { title: '会话 abcdefgh', modelLabel: 'gpt-4o', modeLabel: '编程' },
        onOpenCommandPalette: vi.fn(),
        onToggleMultiSelect: vi.fn(),
      });

      expect(screen.getByTitle('命令面板 (⌘K)')).not.toBeNull();
      expect(screen.getByText(/多选/)).not.toBeNull();
    } finally {
      restoreResizeObserver();
      restoreMatchMedia();
    }
  });

  it('≤520px 连模型 / 模式副文案与工作区名一起收起（只留图标 + tooltip）', () => {
    const restoreMatchMedia = installMatchMedia(520);

    try {
      renderTopBar({
        sessionInfo: { title: '会话 abcdefgh', modelLabel: 'gpt-4o', modeLabel: '编程' },
        workspaceBinding: { label: 'OpenAWork', fullPath: '/home/await/project/OpenAWork' },
      });

      // 只断言会话信息副文案消失：'编程' 同时是模式切换器的激活标签，不能拿它当判据。
      expect(screen.queryByText('gpt-4o')).toBeNull();
      expect(screen.queryByText('·')).toBeNull();

      const chip = screen.getByTestId('chat-top-bar-workspace-binding');
      expect(chip.textContent).toBe('');
      expect(chip.getAttribute('title')).toContain('/home/await/project/OpenAWork');
    } finally {
      restoreMatchMedia();
    }
  });

  it('桌面视口保留全部入口（窄屏收敛不得影响桌面）', () => {
    const restoreMatchMedia = installMatchMedia(1280);

    try {
      renderTopBar({
        sessionInfo: { title: '会话 abcdefgh', modelLabel: 'gpt-4o', modeLabel: '编程' },
        workspaceBinding: { label: 'OpenAWork', fullPath: '/home/await/project/OpenAWork' },
        onOpenCommandPalette: vi.fn(),
        bookmarkCount: 3,
        onToggleMultiSelect: vi.fn(),
        permissionMode: 'auto-edit',
        onToggleTerminalPanel: vi.fn(),
        onToggleReviewPanel: vi.fn(),
      });

      expect(screen.getByTitle('命令面板 (⌘K)')).not.toBeNull();
      expect(screen.getByText(/多选/)).not.toBeNull();
      expect(screen.getByText(/⭐/)).not.toBeNull();
      expect(screen.getByTestId('chat-top-bar-auto-edit-chip')).not.toBeNull();
      expect(screen.getByText('gpt-4o')).not.toBeNull();
      expect(screen.getByTestId('chat-top-bar-workspace-binding').textContent).toContain(
        'OpenAWork',
      );
      expect(screen.getByTitle('展开终端面板').textContent).toContain('终端');
      expect(screen.getByTitle('展开会话面板').textContent).toContain('会话面板');
    } finally {
      restoreMatchMedia();
    }
  });
});

describe('ChatTopBar — 右侧控件簇分组', () => {
  it('终端计数 chip 后面还有面板开关时插一条分组线', () => {
    renderTopBar({
      terminalsChip: <span>16</span>,
      onToggleTerminalPanel: vi.fn(),
      onToggleReviewPanel: vi.fn(),
    });

    // 两个控件都用 `>_` 字形（一个开终端列表、一个开终端面板），只靠间距分不开：
    // 少了这条线，现场观感就是「右上角一簇挤在一起、分不清彼此」。
    expect(screen.getByTestId('chat-top-bar-pill-divider')).not.toBeNull();
  });

  it('只有终端 chip、没有后续操作按钮时不插孤立分组线', () => {
    renderTopBar({ terminalsChip: <span>16</span>, hideRightPanelToggle: true });

    expect(screen.getByText('16')).not.toBeNull();
    expect(screen.queryByTestId('chat-top-bar-pill-divider')).toBeNull();
  });

  it('偏好关掉终端按钮时不渲染 chip，也不留分组线', () => {
    useDisplayPreferencesStore.setState({ showTerminalButton: false });

    try {
      renderTopBar({ terminalsChip: <span>16</span>, onToggleTerminalPanel: vi.fn() });

      expect(screen.queryByText('16')).toBeNull();
      expect(screen.queryByTestId('chat-top-bar-pill-divider')).toBeNull();
      // 面板开关本身仍在：分组线只是「分组」，不能把控件一起藏掉。
      expect(screen.getByTitle('展开终端面板')).not.toBeNull();
    } finally {
      useDisplayPreferencesStore.setState({ showTerminalButton: true });
    }
  });
});

describe('ChatTopBar — 确认转换按钮', () => {
  it('澄清模式且提供回调时渲染按钮，点击触发确认', () => {
    const onConfirmClarifySwitch = vi.fn();
    renderTopBar({ dialogueMode: 'clarify', onConfirmClarifySwitch });

    const button = screen.getByTestId('dialogue-mode-switch-button');
    expect(button.textContent).toContain('确认转换');
    expect(button.getAttribute('aria-label')).toContain('切换到编程模式');

    fireEvent.click(button);
    expect(onConfirmClarifySwitch).toHaveBeenCalledTimes(1);
  });

  it('非澄清模式不渲染按钮', () => {
    renderTopBar({ dialogueMode: 'coding', onConfirmClarifySwitch: vi.fn() });
    expect(screen.queryByTestId('dialogue-mode-switch-button')).toBeNull();

    cleanup();
    renderTopBar({ dialogueMode: 'programmer', onConfirmClarifySwitch: vi.fn() });
    expect(screen.queryByTestId('dialogue-mode-switch-button')).toBeNull();
  });

  it('未提供回调时不渲染按钮（team 等场景）', () => {
    renderTopBar({ dialogueMode: 'clarify' });
    expect(screen.queryByTestId('dialogue-mode-switch-button')).toBeNull();
  });

  it('请求进行中进入 pending 态：禁用且不可重复点击', () => {
    const onConfirmClarifySwitch = vi.fn();
    renderTopBar({ dialogueMode: 'clarify', onConfirmClarifySwitch, clarifySwitchPending: true });

    const button = screen.getByTestId('dialogue-mode-switch-button');
    expect(button.getAttribute('data-pending')).toBe('true');
    expect((button as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(button);
    expect(onConfirmClarifySwitch).not.toHaveBeenCalled();
  });
});
