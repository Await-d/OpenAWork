// @vitest-environment jsdom
/**
 * `FusionChatRegion` 顶栏的会话列表开关回归。
 *
 * ## 为什么需要这个文件
 *
 * `ChatTopBar` 早已备好「展开会话列表」按钮（只在传了 `onToggleSidebar` 时渲染）。
 * classic 布局的 `ClassicChatRegion` 在窄视口接了它，**fusion 一直没接** —— 现场
 * 反馈「只有经典布局可以切换会话」正是这个差异：fusion 手机端只剩标题栏那个 ☰。
 *
 * 这里锁两条：
 *
 * 1. 窄视口（≤1179）→ `ChatTopBar` 收到 `onToggleSidebar`（按钮渲染）；
 * 2. 桌面（≥1180）→ 不传（Panel 常驻，多一个开关只会挤占顶栏）。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FusionChatRegion } from './FusionChatRegion.js';
import type { ChatConversationViewModel } from '../conversation/use-chat-conversation-view-props.js';

vi.mock('../conversation/ChatConversationView.js', () => ({
  ChatConversationView: ({ topBar }: { topBar: React.ReactNode }) => (
    <div data-testid="conversation-view">{topBar}</div>
  ),
}));

vi.mock('../../../components/chat/session/ChatTopBar.js', () => ({
  ChatTopBar: ({ onToggleSidebar }: { onToggleSidebar?: () => void }) => (
    <div data-testid="chat-topbar" data-has-sidebar-toggle={onToggleSidebar ? 'true' : 'false'} />
  ),
}));

vi.mock('../../../components/chat/terminal/SessionTerminalsChip.js', () => ({
  SessionTerminalsChip: () => null,
}));
vi.mock('../../../components/chat/message/message-multi-select.js', () => ({
  MultiSelectToolbar: () => null,
}));
vi.mock('../panels/ChatTerminalToggle.js', () => ({
  ChatTerminalToggle: () => null,
}));
vi.mock('../hooks/use-session-checkpoint.js', () => ({
  useSessionCheckpoint: () => null,
}));

function installMatchMedia(width: number): () => void {
  const originalMatchMedia = window.matchMedia;

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const maxWidth = /max-width:\s*(\d+)px/.exec(query)?.[1];
      const matches = maxWidth ? width <= Number(maxWidth) : false;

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

/** 只用到 chrome 上的少量字段，其余一律 undefined 即可（mock 的 ChatTopBar 不读）。 */
function makeModel(): ChatConversationViewModel {
  const chrome = {
    onChangeDialogueMode: vi.fn(),
    runCodeDisabled: false,
    onRunCodeDisabledChange: vi.fn(),
    onConfirmClarifySwitch: vi.fn(),
    clarifySwitchPending: false,
    onToggleRightOpen: vi.fn(),
    sessionTerminals: {
      terminals: [],
      runningCount: 0,
      loading: false,
      error: null,
      pendingKillIds: [],
      killTerminal: vi.fn(),
      reload: vi.fn(),
      syncing: false,
      lastSyncedAtMs: null,
    },
    terminalPanelOpened: false,
    onToggleTerminalPanel: vi.fn(),
    openCommandPalette: vi.fn(),
    bookmarkStore: { getSessionBookmarks: () => [] },
    multiSelect: {
      multiSelect: { enabled: false },
      selectedCount: 0,
      disableMultiSelect: vi.fn(),
      enableMultiSelect: vi.fn(),
      selectAll: vi.fn(),
      getSelectedMessages: () => [],
    },
    todoController: {},
    todoDetailsId: 'todo',
    activeModelOptionLabel: null,
    effectiveModelId: 'model',
    dialogueModeLabel: '对话',
    sourceBadgeLabel: null,
    dialogueModeReady: true,
    workspaceBinding: null,
    reviewPanelOpened: false,
    onToggleReviewPanel: vi.fn(),
  };

  return {
    chrome,
    sessionId: 'session-1',
    gatewayUrl: 'http://localhost:3000',
    token: 'token',
    rightOpen: false,
    dialogueMode: 'coding',
    permissionMode: 'ask',
    messages: [],
  } as unknown as ChatConversationViewModel;
}

afterEach(() => {
  cleanup();
});

describe('FusionChatRegion · 顶栏会话列表开关', () => {
  it('窄视口（≤1179）给 ChatTopBar 传 onToggleSidebar', () => {
    const restore = installMatchMedia(390);

    try {
      render(<FusionChatRegion model={makeModel()} />);
      expect(screen.getByTestId('chat-topbar').getAttribute('data-has-sidebar-toggle')).toBe(
        'true',
      );
    } finally {
      restore();
    }
  });

  it('桌面（≥1180）不传 onToggleSidebar', () => {
    const restore = installMatchMedia(1280);

    try {
      render(<FusionChatRegion model={makeModel()} />);
      expect(screen.getByTestId('chat-topbar').getAttribute('data-has-sidebar-toggle')).toBe(
        'false',
      );
    } finally {
      restore();
    }
  });
});
