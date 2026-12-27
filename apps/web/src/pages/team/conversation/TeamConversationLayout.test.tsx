// @vitest-environment jsdom

import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TeamConversationLayout,
  type TeamConversationLayoutProps,
} from './TeamConversationLayout.js';
import { TEAM_CONVERSATION_COLUMN_MAX_WIDTH } from './team-conversation-column.js';

vi.mock('@openAwork/shared-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/shared-ui')>();
  return {
    ...actual,
    describeReasoningEffort: (level: string) => level,
    getSupportedReasoningEffortsForModel: () => ['low', 'medium', 'high'],
  };
});

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/composer-input-history')) {
        return Response.json({ entries: [] });
      }
      if (url.endsWith('/composer-queue')) {
        return Response.json({ items: [] });
      }
      throw new Error(`未声明的测试请求：${url}`);
    }),
  );
});

afterEach(async () => {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  cleanup();
  vi.unstubAllGlobals();
});

function createLayoutProps(
  overrides: Partial<TeamConversationLayoutProps> = {},
): TeamConversationLayoutProps {
  return {
    sessionId: 'team-session-1',
    sessionSource: 'team',
    currentUserEmail: 'team@example.com',
    gatewayUrl: 'https://gateway.test',
    token: 'token-test',
    composerDisabled: false,
    messages: [],
    groupedMessageEntries: [],
    visibleMessageCount: 0,
    hiddenMessageCount: 0,
    visibleStreaming: false,
    showSessionSwitchSkeleton: false,
    remoteSessionBusyState: null,
    pendingPermissions: [],
    providerCatalog: new Map([['openai', { id: 'openai', name: 'OpenAI', type: 'openai' }]]),
    activeProviderId: 'openai',
    activeModelId: 'gpt-5.4',
    onLoadEarlier: vi.fn(),
    streaming: false,
    stoppingStream: false,
    streamError: null,
    onDismissStreamError: vi.fn(),
    checkpointCount: 0,
    pendingQuestionsCount: 0,
    stopCapability: 'none',
    scrollRegionRef: createRef<HTMLDivElement>(),
    contentColumnRef: createRef<HTMLDivElement>(),
    bottomRef: createRef<HTMLDivElement>(),
    onScroll: vi.fn(),
    showScrollToBottom: false,
    hasPendingFollowContent: false,
    onScrollToBottom: vi.fn(),
    editorMode: false,
    sessionTodos: [],
    rightOpen: false,
    activePendingQuestion: null,
    inlineQuestionAnswers: [],
    inlineQuestionCustomInputs: [],
    inlineQuestionReplyStatus: null,
    inlineQuestionReplyError: null,
    onToggleInlineQuestionOption: vi.fn(),
    onChangeInlineQuestionCustomInput: vi.fn(),
    onReplyInlineQuestion: vi.fn(),
    historyEditPrompt: null,
    onCloseHistoryEdit: vi.fn(),
    onResendHistoryEdit: vi.fn(),
    onContinueHistoryEdit: vi.fn(),
    retryPrompt: null,
    onCloseRetry: vi.fn(),
    onRetryCurrent: vi.fn(),
    chatSearch: {
      close: vi.fn(),
      currentIndex: 0,
      gotoMatch: vi.fn(),
      gotoNext: vi.fn(),
      gotoPrev: vi.fn(),
      isOpen: false,
      matches: [],
      open: vi.fn(),
      query: '',
      roleFilter: null,
      setQuery: vi.fn(),
      setRoleFilter: vi.fn(),
    },
    composerVariant: 'session',
    providers: [
      {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai',
        enabled: true,
        defaultModels: [
          {
            id: 'gpt-5.4',
            label: 'GPT-5.4',
            enabled: true,
            supportsThinking: true,
          },
        ],
      },
    ],
    activeProvider: { name: 'OpenAI', type: 'openai' },
    activeModelOption: { id: 'gpt-5.4', label: 'GPT-5.4', supportsThinking: true },
    activeModelCanConfigureThinking: true,
    canStopCurrentSessionStream: false,
    dialogueMode: 'coding',
    manualAgentId: '',
    yoloMode: false,
    webSearchEnabled: false,
    thinkingEnabled: false,
    reasoningEffort: 'medium',
    selectedImageEditReferenceArtifactId: null,
    input: '',
    setInput: vi.fn(),
    textareaRef: createRef<HTMLTextAreaElement>(),
    onComposerSubmit: vi.fn(),
    onStopComposer: vi.fn(),
    onComposerModelSelect: vi.fn(),
    onToggleWebSearch: vi.fn(),
    onThinkingEnabledChange: vi.fn(),
    onReasoningEffortChange: vi.fn(),
    onManualAgentChange: vi.fn(),
    onClearManualAgentId: vi.fn(),
    ...overrides,
  };
}

describe('TeamConversationLayout', () => {
  it('在 composer 上方展示当前接收目标，回接待只切换明确的会话而不提交草稿', () => {
    const onOpenSession = vi.fn();
    const props = createLayoutProps({
      input: '尚未发送的草稿',
      composerRecipient: {
        roleLayer: 'executor',
        displayName: '前端执行成员',
        sessionMetadata: { teamRoleInstance: { displayName: '元数据成员' } },
        receptionSessionId: 'my-reception',
        onOpenSession,
      },
    });
    render(<TeamConversationLayout {...props} />);

    expect(screen.getByText('发送给：前端执行成员')).toBeTruthy();
    expect(screen.queryByText('发送给：元数据成员')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '回到接待' }));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith('my-reception');
    expect(props.onComposerSubmit).not.toHaveBeenCalled();
    expect(props.setInput).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('尚未发送的草稿');
  });

  it.each([
    ['reception', '接待别名', { teamRoleInstance: { displayName: '其他名字' } }, '接待'],
    ['executor', '  ', { teamRoleInstance: { displayName: '元数据成员' } }, '元数据成员'],
    ['executor', null, null, '执行层'],
    ['pm1', null, null, '规划层'],
    ['pm2', null, null, '管控层'],
    ['reviewer', null, null, '评审层'],
    ['tester', null, null, '测试层'],
    ['unknown', null, null, '未指定'],
    [null, null, null, '未指定'],
  ])('接收身份 %s 正确回落至 %s / %s / %s', (roleLayer, displayName, sessionMetadata, expected) => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({ composerRecipient: { roleLayer, displayName, sessionMetadata } })}
      />,
    );

    const recipient = screen.getByText(`发送给：${expected}`);
    expect(recipient.getAttribute('title')).toBe(`发送给：${expected}`);
    expect(screen.queryByRole('button', { name: '回到接待' })).toBeNull();
    expect(
      recipient.compareDocumentPosition(screen.getByRole('textbox')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it.each([
    { roleLayer: 'reception', receptionSessionId: 'my-reception', onOpenSession: vi.fn() },
    { roleLayer: 'executor', receptionSessionId: 'team-session-1', onOpenSession: vi.fn() },
    { roleLayer: 'executor', receptionSessionId: 'my-reception' },
    { roleLayer: 'executor', receptionSessionId: '  ', onOpenSession: vi.fn() },
  ])('没有可安全切换的接待目标时隐藏返回入口 %#', (recipient) => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({ composerRecipient: { ...recipient, sessionMetadata: null } })}
      />,
    );
    expect(screen.queryByRole('button', { name: '回到接待' })).toBeNull();
  });

  it('只读会话不显示 composer 接收目标或返回动作', () => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({
          composerDisabled: true,
          composerDisabledHint: '此会话为只读',
          composerRecipient: {
            roleLayer: 'executor',
            displayName: '前端执行成员',
            sessionMetadata: null,
            receptionSessionId: 'my-reception',
            onOpenSession: vi.fn(),
          },
        })}
      />,
    );
    expect(screen.queryByText('发送给：前端执行成员')).toBeNull();
    expect(screen.queryByRole('button', { name: '回到接待' })).toBeNull();
    expect(screen.getByRole('note').style.padding).toBe('12px 16px');
  });

  it('加载更早消息按钮使用团队间距标尺', () => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({ hiddenMessageCount: 1, remoteSessionBusyState: 'paused' })}
      />,
    );

    const button = screen.getByTestId('chat-load-earlier');
    expect(button.style.gap).toBe('8px');
    expect(button.style.padding).toBe('0px 12px');
  });

  it('opens the Fast model settings entry from team composer', () => {
    render(<TeamConversationLayout {...createLayoutProps()} />);

    fireEvent.click(screen.getByLabelText('打开模型设置与思考等级'));

    expect(screen.getByText('Fast 快速模型')).toBeTruthy();
    // 思考等级已改为滑块:可配置时滑条不应禁用(档位标签现为中文短名,不再是有名按钮)
    const slider = screen.getByLabelText('思考等级') as HTMLInputElement;
    expect(slider.disabled).toBe(false);
  });

  it('renders beforeMessages above the scroll region inside the main conversation column', () => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({
          beforeMessages: <div data-testid="team-before-messages">顶部信息条</div>,
        })}
      />,
    );

    const beforeMessages = screen.getByTestId('team-before-messages');
    const scrollRegion = screen.getByTestId('chat-scroll-region');

    expect(beforeMessages.parentElement).toBe(scrollRegion.parentElement);
    expect(beforeMessages.nextElementSibling).toBe(scrollRegion);
  });

  it('beforeMessagesInline 渲染在滚动区内内容列顶部，不占滚动区外固定高度', () => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({
          beforeMessagesInline: <div data-testid="team-before-inline">本轮过程回放</div>,
        })}
      />,
    );

    const scrollRegion = screen.getByTestId('chat-scroll-region');
    const contentColumn = screen.getByTestId('chat-content-column');
    const inlineSlot = screen.getByTestId('team-before-inline');

    expect(scrollRegion.contains(inlineSlot)).toBe(true);
    expect(contentColumn.contains(inlineSlot)).toBe(true);
    expect(contentColumn.firstElementChild).toBe(inlineSlot);
  });

  it('afterMessages 固定在滚动区之外、输入框上方，afterMessagesInline 随消息流滚动', () => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({
          afterMessages: <div data-testid="team-fixed-after-messages">工作流画布</div>,
          afterMessagesInline: <div data-testid="team-inline-after-messages">团队反馈</div>,
        })}
      />,
    );

    const scrollRegion = screen.getByTestId('chat-scroll-region');
    const contentColumn = screen.getByTestId('chat-content-column');
    const fixedSlot = screen.getByTestId('team-fixed-after-messages');
    const inlineSlot = screen.getByTestId('team-inline-after-messages');
    const textbox = screen.getByRole('textbox');

    // 固定槽位不在滚动区里：滚动消息时不会跟着滚走
    expect(scrollRegion.contains(fixedSlot)).toBe(false);
    // 固定在滚动区之后、输入框之前（贴近 composer 上方）
    expect(
      scrollRegion.compareDocumentPosition(fixedSlot) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      fixedSlot.compareDocumentPosition(textbox) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // inline 槽位仍在内容列内：紧贴最后一条消息，随消息流滚动
    expect(scrollRegion.contains(inlineSlot)).toBe(true);
    expect(contentColumn.contains(inlineSlot)).toBe(true);
  });

  it('对话内容列与 composer 同轴：最大宽度 860 且水平居中', () => {
    render(<TeamConversationLayout {...createLayoutProps()} />);

    const contentColumn = screen.getByTestId('chat-content-column');
    expect(contentColumn.style.maxWidth).toBe(`${TEAM_CONVERSATION_COLUMN_MAX_WIDTH}px`);
    expect(contentColumn.style.marginLeft).toBe('auto');
    expect(contentColumn.style.marginRight).toBe('auto');
  });

  it('仅在输入框上方展示远端会话状态', () => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({
          remoteSessionBusyState: 'paused',
          pendingQuestionsCount: 1,
        })}
      />,
    );

    const status = screen.getByTestId('chat-session-runtime-status');
    const composer = screen.getByRole('textbox');

    expect(
      status.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByTestId('chat-remote-stream-placeholder')).toBeNull();
  });

  it('staleRunningResync 时状态条展示「重新同步」并透传点击回调', () => {
    const onStaleRunningResync = vi.fn();
    render(
      <TeamConversationLayout
        {...createLayoutProps({
          remoteSessionBusyState: 'running',
          staleRunningResync: true,
          onStaleRunningResync,
        })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '重新同步' }));
    expect(onStaleRunningResync).toHaveBeenCalledTimes(1);
  });

  it('未 stale 时不展示「重新同步」（状态条本身仍渲染）', () => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({
          remoteSessionBusyState: 'paused',
          onStaleRunningResync: vi.fn(),
        })}
      />,
    );

    // paused 相位不在去重范围内，状态条稳定渲染 —— 以此证明「没有按钮」不是
    // 「什么都没渲染」的平凡通过（与 chat 侧同一条不变量）。
    expect(screen.getByTestId('chat-session-runtime-status')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '重新同步' })).toBeNull();
  });

  it('team 不渲染审批方式档位控件（composerExtras.permissionMode = false）', () => {
    render(<TeamConversationLayout {...createLayoutProps()} />);

    expect(screen.queryByRole('button', { name: /每次询问|编辑自动|免审批/ })).toBeNull();
  });

  it('team 不渲染语音输入入口（composerExtras.voice = false）', () => {
    render(<TeamConversationLayout {...createLayoutProps()} />);

    expect(screen.queryByTitle('语音输入')).toBeNull();
  });

  it('无接收身份时连 footer slot 的外层 wrapper 都不渲染', () => {
    // 回归守卫：ChatComposer 用 `{composerFooterSlot && <div className="chat-composer__footer-slot">}`
    // 判断，而 JSX 元素恒为真值。若 Layout 无条件传 <TeamComposerRecipientBar />（组件内部返回 null），
    // wrapper 仍会被渲染，凭空多出 `padding-bottom: var(--spacing-2)` 的死空白。
    const { container } = render(<TeamConversationLayout {...createLayoutProps()} />);

    expect(container.querySelector('.chat-composer__footer-slot')).toBeNull();
  });

  it('composerFooterRightSlot 渲染在 chat-composer__footer-slot 右侧', () => {
    const { container } = render(
      <TeamConversationLayout
        {...createLayoutProps({
          composerRecipient: {
            roleLayer: 'reception',
            sessionMetadata: null,
          },
          composerFooterRightSlot: <span data-testid="footer-right-slot">当前卡点</span>,
        })}
      />,
    );

    const slot = container.querySelector('.chat-composer__footer-slot');
    expect(slot).not.toBeNull();
    expect(screen.getByText('发送给：接待')).toBeTruthy();
    const right = screen.getByTestId('footer-right-slot');
    expect(slot?.contains(right)).toBe(true);
    expect(right.parentElement?.style.marginLeft).toBe('auto');
  });

  it('开启 composerExtras.voice 时渲染语音输入入口', () => {
    render(<TeamConversationLayout {...createLayoutProps({ composerExtras: { voice: true } })} />);

    expect(screen.getByTitle('语音输入')).not.toBeNull();
  });

  it('透传 statsData 并渲染输入框下方统计栏', () => {
    render(
      <TeamConversationLayout
        {...createLayoutProps({
          statsData: {
            totalCostUsd: 0,
            currentRoundCostUsd: 0,
            totalInputTokens: 1000,
            totalOutputTokens: 200,
            contextUsedTokens: 2000,
            contextMaxTokens: 10_000,
            contextIsEstimated: true,
            messageTurns: 2,
            hiddenMessageCount: 0,
            serverTotalTurnCount: null,
            compactionCount: 0,
            childSessionCount: 0,
            sessionTaskCount: 0,
            totalDurationMs: 0,
            streaming: false,
          },
        })}
      />,
    );

    expect(screen.getByRole('group', { name: '会话统计' })).toBeTruthy();
    expect(screen.getByText('2 轮')).toBeTruthy();
  });

  it('模型设置里的 Fast 开关接线到 onFastModeToggle', async () => {
    const onFastModeToggle = vi.fn(async () => undefined);
    render(
      <TeamConversationLayout {...createLayoutProps({ fastEnabled: false, onFastModeToggle })} />,
    );

    fireEvent.click(screen.getByLabelText('打开模型设置与思考等级'));
    const toggle = screen.getByRole('switch', { name: '切换 OpenAI Fast 模式' });
    expect((toggle as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(onFastModeToggle).toHaveBeenCalledWith(true);
  });

  it('输入框为空时双击 Esc 触发编辑上一条用户消息', () => {
    const onEditPreviousUserMessage = vi.fn();
    render(
      <TeamConversationLayout {...createLayoutProps({ input: '', onEditPreviousUserMessage })} />,
    );

    const textbox = screen.getByRole('textbox');
    fireEvent.keyDown(textbox, { key: 'Escape' });
    fireEvent.keyDown(textbox, { key: 'Escape' });

    expect(onEditPreviousUserMessage).toHaveBeenCalledTimes(1);
  });
});
