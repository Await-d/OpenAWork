// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelSettingsEntry } from '../../../components/common/display/ChannelSubscriptionSettings.js';
import { ChannelConversationHistoryPanel } from './channel-conversation-history-panel.js';

const mocks = vi.hoisted(() => ({
  listConversations: vi.fn(),
  createConversation: vi.fn(),
  navigate: vi.fn(),
  loggerError: vi.fn(),
  requestSessionListRefresh: vi.fn(),
}));

vi.mock('react-router', () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock('@openAwork/web-client', () => ({
  createChannelsClient: () => ({
    listConversations: mocks.listConversations,
    createConversation: mocks.createConversation,
  }),
}));

vi.mock('../../../utils/log/logger.js', () => ({
  logger: { error: mocks.loggerError, warn: vi.fn() },
}));

vi.mock('../../../utils/session/session-list-events.js', () => ({
  requestSessionListRefresh: mocks.requestSessionListRefresh,
}));

function makeChannel(): ChannelSettingsEntry {
  return {
    id: 'telegram-1',
    type: 'telegram',
    name: '工程群 Telegram',
    enabled: true,
    status: 'connected',
    config: {},
    subscriptions: [{ chatId: 'chat-1', name: '工程群', enabled: true }],
    features: { autoReply: true, streamingReply: false, autoStart: false },
  };
}

beforeEach(() => {
  mocks.listConversations.mockResolvedValue([]);
  mocks.createConversation.mockReset();
  mocks.navigate.mockReset();
  mocks.loggerError.mockReset();
  mocks.requestSessionListRefresh.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ChannelConversationHistoryPanel', () => {
  it('按 Chat ID 新建渠道会话后跳转到聊天页', async () => {
    mocks.createConversation.mockResolvedValue({ sessionId: 'session-new' });
    render(
      <ChannelConversationHistoryPanel
        channels={[makeChannel()]}
        gatewayUrl="http://localhost:3000"
        token="token-1"
      />,
    );

    fireEvent.change(screen.getByLabelText('新建渠道会话'), {
      target: { value: ' chat-9 ' },
    });
    fireEvent.click(screen.getByRole('button', { name: '新建会话' }));

    await waitFor(() => {
      expect(mocks.createConversation).toHaveBeenCalledWith('token-1', 'telegram-1', {
        chatId: 'chat-9',
      });
    });
    await waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith('/chat/session-new');
    });
    expect(mocks.requestSessionListRefresh).toHaveBeenCalled();
  });

  it('新建失败时显示错误信息且不跳转', async () => {
    mocks.createConversation.mockRejectedValue(new Error('Channel not found'));
    render(
      <ChannelConversationHistoryPanel
        channels={[makeChannel()]}
        gatewayUrl="http://localhost:3000"
        token="token-1"
      />,
    );

    fireEvent.change(screen.getByLabelText('新建渠道会话'), {
      target: { value: 'chat-9' },
    });
    fireEvent.click(screen.getByRole('button', { name: '新建会话' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Channel not found');
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('Chat ID 为空时新建按钮禁用', () => {
    render(
      <ChannelConversationHistoryPanel
        channels={[makeChannel()]}
        gatewayUrl="http://localhost:3000"
        token="token-1"
      />,
    );

    const button = screen.getByRole('button', { name: '新建会话' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
