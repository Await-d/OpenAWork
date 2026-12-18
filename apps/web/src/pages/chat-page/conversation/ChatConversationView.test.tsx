// @vitest-environment jsdom
/**
 * ChatConversationView 装配层回归护栏（重组前置 P0 tripwire）
 *
 * 背景：ChatPage 组装层瘦身方案会重建本组件的调用点，最大风险是
 * 「props 被丢弃 / 改名」——这类回归不会让页面报错，只会静默少渲染一块 UI。
 * 因此本文件对**每一个 load-bearing prop** 都断言其可观测产物：
 *  - slot（topBar / beforeMessages / afterMessages）挂载位置
 *  - 消息组渲染（groupedMessageEntries → MessageRow → renderContent）
 *  - hiddenMessageCount → 「加载更早」按钮 + onLoadEarlier 回调
 *  - showSessionSwitchSkeleton → 骨架屏
 *  - composerDisabled / composerDisabledHint → 禁用提示替代 composer
 *  - streamError → 错误栏、remoteSessionBusyState → 运行状态条
 *  - staleRunningResync / onStaleRunningResync → 状态条「重新同步」按钮
 *  - welcomeScreen / emptyContent → 空态分支
 *
 * 不变量：不触碰 fold-policy 的 data-collapsed 语义，也不依赖虚拟列表
 * resolveGroupHeight 的内部实现（本文件消息数远低于虚拟化阈值 32）。
 *
 * 参考：pages/team/conversation/TeamConversationLayout.test.tsx 的 fixture 风格。
 */

import { createRef } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import { ChatConversationView, type ChatConversationViewProps } from './ChatConversationView.js';

afterEach(() => {
  cleanup();
  useDisplayPreferencesStore.setState({
    messageLayout: 'unified',
    // 语音入口用例会改这个用户级偏好，必须复位避免污染同文件后续用例。
    showVoiceInputButton: true,
    // 可读宽度用例会改这个偏好；漏复位会让后面所有宽度断言拿到 fixed 分支。
    chatColumnWidth: { mode: 'auto', px: 900 },
  });
});

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'message-1',
    role: 'user',
    content: '默认消息内容',
    ...overrides,
  };
}

function makeGroup(message: ChatMessage) {
  return {
    kind: 'messages' as const,
    key: `group-${message.id}`,
    role: message.role,
    entries: [
      {
        message,
        renderContent: (entry: ChatMessage) => <span>{entry.content}</span>,
      },
    ],
  };
}

/**
 * 完整 props fixture。所有必填字段都给出可观测的最小实现；
 * 可选字段默认不传，由各用例按需注入（这样「可选槽位消失」也能被测出）。
 */
function createViewProps(
  overrides: Partial<ChatConversationViewProps> = {},
): ChatConversationViewProps {
  const messages: ChatMessage[] = overrides.messages ?? [];
  return {
    sessionId: 'session-1',
    sessionSource: 'chat',
    currentUserEmail: 'qa@example.com',
    gatewayUrl: 'https://gateway.test',
    token: 'token-test',

    messages,
    groupedMessageEntries: overrides.groupedMessageEntries ?? messages.map(makeGroup),
    visibleMessageCount: messages.length,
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
    latestUpstreamSummary: null,
    onDismissStreamError: vi.fn(),
    checkpointCount: 0,
    pendingQuestionsCount: 0,
    stopCapability: 'none',
    onOpenRecovery: vi.fn(),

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
    onCreateBranchFromHistoryEdit: vi.fn(),

    retryPrompt: null,
    onCloseRetry: vi.fn(),
    onRetryCurrent: vi.fn(),
    onRetryBranch: vi.fn(),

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
    providers: [],
    canStopCurrentSessionStream: false,
    dialogueMode: 'coding',
    manualAgentId: '',
    permissionMode: 'ask',
    webSearchEnabled: false,
    thinkingEnabled: false,
    reasoningEffort: 'medium',
    selectedImageEditReferenceArtifactId: null,

    input: '',
    setInput: vi.fn(),
    textareaRef: createRef<HTMLTextAreaElement>(),
    onComposerSubmit: vi.fn(),
    onStopComposer: vi.fn(),
    onToggleWebSearch: vi.fn(),
    onThinkingEnabledChange: vi.fn(),
    onReasoningEffortChange: vi.fn(),
    onManualAgentChange: vi.fn(),
    onClearManualAgentId: vi.fn(),

    ...overrides,
  };
}

describe('ChatConversationView — 基础骨架', () => {
  it('渲染滚动区域 / 内容列，并透传 messageLayout 到 data 属性', () => {
    render(<ChatConversationView {...createViewProps()} />);

    const scrollRegion = screen.getByTestId('chat-scroll-region');
    const contentColumn = screen.getByTestId('chat-content-column');

    expect(scrollRegion.contains(contentColumn)).toBe(true);
    expect(contentColumn.getAttribute('data-message-layout')).toBe('unified');
  });

  it('内容列盒子必须随内容增长（flexShrink: 0）—— 滚动跟随的 RO 主路径依赖它', () => {
    // `minHeight: 100%` 会关闭 flex 项的内容自动最小高度，默认 `flex-shrink: 1`
    // 会把内容列盒子压回滚动区高度：内容溢出但盒子不变 ⇒ `useScrollManager` 的
    // ResizeObserver 永不回调 ⇒ 推理段增长 / 工具卡输出 / 定稿后的异步 Markdown
    // 都追不上，收尾时视口停在最新回复上方。真实几何由 harness
    // `verify-scroll-finalize.ts` 场景 D 守卫（jsdom 不做布局）。
    render(<ChatConversationView {...createViewProps()} />);

    const contentColumn = screen.getByTestId('chat-content-column');
    expect(contentColumn.style.flexShrink).toBe('0');
    expect(contentColumn.style.minHeight).toBe('100%');
  });

  it('display preference 切到 split 时内容列 data-message-layout 同步变化', () => {
    useDisplayPreferencesStore.setState({ messageLayout: 'split' });

    render(<ChatConversationView {...createViewProps()} />);

    expect(screen.getByTestId('chat-content-column').getAttribute('data-message-layout')).toBe(
      'split',
    );
  });

  it('内容列最大宽度随可用宽度自适应：窄屏按 72% 收窄，不设上限', () => {
    render(<ChatConversationView {...createViewProps({ contentMaxWidth: 'centered' })} />);

    expect(screen.getByTestId('chat-content-column').style.maxWidth).toBe('max(72%, 420px)');
  });

  it('split 布局用 96% 占比，尽量吃满容器给左右分列留出行宽', () => {
    useDisplayPreferencesStore.setState({ messageLayout: 'split' });

    render(<ChatConversationView {...createViewProps({ contentMaxWidth: 'centered' })} />);

    expect(screen.getByTestId('chat-content-column').style.maxWidth).toBe('max(96%, 420px)');
  });

  it('contentMaxWidth 为 fluid 时内容列保持铺满容器', () => {
    render(<ChatConversationView {...createViewProps({ contentMaxWidth: 'fluid' })} />);

    expect(screen.getByTestId('chat-content-column').style.maxWidth).toBe('100%');
  });

  it('可读宽度设为固定上限时，内容列用该 px 作为 cap（保留 420px 下限与 100% 防溢出）', () => {
    useDisplayPreferencesStore.setState({ chatColumnWidth: { mode: 'fixed', px: 520 } });

    render(<ChatConversationView {...createViewProps({ contentMaxWidth: 'centered' })} />);

    const contentColumn = screen.getByTestId('chat-content-column');
    expect(contentColumn.style.maxWidth).toBe('min(100%, max(420px, 520px))');
    expect(contentColumn.getAttribute('data-content-width-mode')).toBe('fixed');
  });

  it('split 布局下固定上限同样生效——上限与分列是两个正交维度', () => {
    useDisplayPreferencesStore.setState({
      messageLayout: 'split',
      chatColumnWidth: { mode: 'fixed', px: 720 },
    });

    render(<ChatConversationView {...createViewProps({ contentMaxWidth: 'centered' })} />);

    expect(screen.getByTestId('chat-content-column').style.maxWidth).toBe(
      'min(100%, max(420px, 720px))',
    );
  });

  it('fluid（停靠分栏）优先于用户上限：面板已可能比 cap 窄，不再叠一层限制', () => {
    useDisplayPreferencesStore.setState({ chatColumnWidth: { mode: 'fixed', px: 520 } });

    render(<ChatConversationView {...createViewProps({ contentMaxWidth: 'fluid' })} />);

    expect(screen.getByTestId('chat-content-column').style.maxWidth).toBe('100%');
  });

  it('列宽拖拽手柄只在居中布局下渲染：fluid 铺满容器时没有「右边缘」可拖', () => {
    const centered = render(
      <ChatConversationView {...createViewProps({ contentMaxWidth: 'centered' })} />,
    );
    expect(screen.queryByTestId('chat-column-resize-handle')).not.toBeNull();
    centered.unmount();

    render(<ChatConversationView {...createViewProps({ contentMaxWidth: 'fluid' })} />);
    expect(screen.queryByTestId('chat-column-resize-handle')).toBeNull();
  });

  it('compact（fusion 外壳）下仍然渲染手柄——fusion 的真实组合是 compact + centered', () => {
    // `FusionChatRegion` 直接写 `compact`，而 `ChatPage` 恒传
    // `contentMaxWidth='centered'`，两者合起来才是默认布局的真实组合。
    // 早期版本把 compact 排除在手柄之外，结果**默认布局下根本没有手柄**。
    // 注意不能只传 `compact` 而不传 `contentMaxWidth`：那种组合会被
    // `isContentWidthFluid` 判成铺满（生产链路不可达），手柄本就不该渲染。
    render(
      <ChatConversationView {...createViewProps({ compact: true, contentMaxWidth: 'centered' })} />,
    );

    expect(screen.queryByTestId('chat-column-resize-handle')).not.toBeNull();
  });

  it('手柄 Enter / 双击复位回到「自适应」，而不是钉在固定的 900px', () => {
    useDisplayPreferencesStore.setState({ chatColumnWidth: { mode: 'fixed', px: 520 } });

    render(<ChatConversationView {...createViewProps({ contentMaxWidth: 'centered' })} />);

    const handle = screen
      .getByTestId('chat-column-resize-handle')
      .querySelector('[role="separator"]');
    expect(handle).not.toBeNull();

    fireEvent.keyDown(handle as Element, { key: 'Enter' });

    // 复位语义是「回到默认」，而本功能的默认是**自适应**。若按普通提交处理
    // （`mode: 'fixed', px: 900`），用户会得到「视觉没变、但从此不再随容器
    // 自适应」的隐性状态，且界面上没有任何提示。
    //
    // `px` 必须保持 520（用户上次设的值）：复位只改 `mode`，不能把记忆值顺手
    // 冲成手柄的 `bounds.default`（900）——否则下次切回固定宽度时会跳回 900。
    expect(useDisplayPreferencesStore.getState().chatColumnWidth).toEqual({
      mode: 'auto',
      px: 520,
    });
  });

  it('topBar / beforeMessages / afterMessages 三个 slot 都挂在预期位置', () => {
    render(
      <ChatConversationView
        {...createViewProps({
          topBar: <div data-testid="slot-top-bar">顶栏</div>,
          beforeMessages: <div data-testid="slot-before-messages">消息前</div>,
          afterMessages: <div data-testid="slot-after-messages">消息后</div>,
        })}
      />,
    );

    const topBar = screen.getByTestId('slot-top-bar');
    const beforeMessages = screen.getByTestId('slot-before-messages');
    const scrollRegion = screen.getByTestId('chat-scroll-region');
    const afterMessages = screen.getByTestId('slot-after-messages');

    // beforeMessages 是「对话流列」的前一个兄弟节点（与列同级、位于列之前）。
    const streamColumn = scrollRegion.parentElement;
    expect(beforeMessages.parentElement).toBe(streamColumn?.parentElement);
    expect(beforeMessages.nextElementSibling).toBe(streamColumn);
    expect(
      topBar.compareDocumentPosition(scrollRegion) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      scrollRegion.compareDocumentPosition(afterMessages) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('composer slot（composerFooterSlot / composerRightSlot）透传到 composer 区域', () => {
    render(
      <ChatConversationView
        {...createViewProps({
          composerFooterSlot: <div data-testid="slot-composer-footer">工作区</div>,
          composerRightSlot: <div data-testid="slot-composer-right">右槽</div>,
        })}
      />,
    );

    expect(screen.getByTestId('slot-composer-footer')).not.toBeNull();
    expect(screen.getByTestId('slot-composer-right')).not.toBeNull();
  });
});

describe('ChatConversationView — 消息列表与空态', () => {
  it('把 groupedMessageEntries 渲染成消息组，并透传 renderContent', () => {
    const userMessage = makeMessage({ id: 'user-1', role: 'user', content: '会话里的用户提问' });
    const assistantMessage = makeMessage({
      id: 'assistant-1',
      role: 'assistant',
      content: '会话里的助手回答',
    });

    render(
      <ChatConversationView
        {...createViewProps({
          messages: [userMessage, assistantMessage],
          groupedMessageEntries: [makeGroup(userMessage), makeGroup(assistantMessage)],
        })}
      />,
    );

    expect(screen.getByText('会话里的用户提问')).not.toBeNull();
    expect(screen.getByText('会话里的助手回答')).not.toBeNull();
    expect(document.querySelectorAll('[data-chat-group-root="true"]')).toHaveLength(2);
    expect(document.querySelector('[data-chat-group-root="true"]')?.getAttribute('data-role')).toBe(
      'user',
    );
    // 有消息时不应误渲染欢迎页
    expect(screen.queryByText('选择模式，然后开始对话')).toBeNull();
  });

  it('hiddenMessageCount > 0 时渲染「加载更早」按钮并回调 onLoadEarlier', () => {
    const onLoadEarlier = vi.fn();
    const message = makeMessage({ content: '尾部消息' });

    render(
      <ChatConversationView
        {...createViewProps({
          messages: [message],
          groupedMessageEntries: [makeGroup(message)],
          hiddenMessageCount: 37,
          onLoadEarlier,
        })}
      />,
    );

    const button = screen.getByTestId('chat-load-earlier');
    expect(button.textContent).toContain('加载更早的 20 条消息');
    expect(button.textContent).toContain('37');

    fireEvent.click(button);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it('hiddenMessageCount = 0 时不渲染「加载更早」按钮', () => {
    const message = makeMessage({ content: '仅剩一条' });
    render(
      <ChatConversationView
        {...createViewProps({
          messages: [message],
          groupedMessageEntries: [makeGroup(message)],
          hiddenMessageCount: 0,
        })}
      />,
    );

    expect(screen.queryByTestId('chat-load-earlier')).toBeNull();
  });

  it('无消息且提供 welcomeScreen 时渲染欢迎页', () => {
    render(
      <ChatConversationView
        {...createViewProps({
          messages: [],
          welcomeScreen: {
            hasWorkspace: true,
            dialogueMode: 'coding',
            onNewSession: vi.fn(),
            onOpenWorkspace: vi.fn(),
            onSelectMode: vi.fn(),
          },
        })}
      />,
    );

    expect(screen.getByText('选择模式，然后开始对话')).not.toBeNull();
  });

  it('无消息且提供 emptyContent 时渲染空态 slot（未提供 welcomeScreen）', () => {
    render(
      <ChatConversationView
        {...createViewProps({
          messages: [],
          emptyContent: <div data-testid="custom-empty">等待团队派发任务</div>,
        })}
      />,
    );

    expect(screen.getByTestId('custom-empty')).not.toBeNull();
    expect(screen.queryByText('选择模式，然后开始对话')).toBeNull();
  });

  it('showSessionSwitchSkeleton = true 时渲染骨架屏并让位给消息列表', () => {
    const message = makeMessage({ content: '切换前的旧消息' });
    render(
      <ChatConversationView
        {...createViewProps({
          messages: [message],
          groupedMessageEntries: [makeGroup(message)],
          showSessionSwitchSkeleton: true,
        })}
      />,
    );

    expect(screen.getByTestId('chat-session-skeleton')).not.toBeNull();
    expect(screen.queryByText('切换前的旧消息')).toBeNull();
  });

  it('骨架 → 内容时内容列获得交接淡入类，下一轮切换可重播', () => {
    const message = makeMessage({ content: '切换后的新消息' });
    const props = createViewProps({
      messages: [message],
      groupedMessageEntries: [makeGroup(message)],
      showSessionSwitchSkeleton: true,
    });
    const { rerender } = render(<ChatConversationView {...props} />);

    // 骨架阶段：不播交接动画。
    expect(screen.getByTestId('chat-content-column').className).not.toContain(
      'omo-content-handoff-in',
    );

    // 骨架消失（真实内容就位，下降沿）→ 播一次交接淡入。
    rerender(<ChatConversationView {...props} showSessionSwitchSkeleton={false} />);
    expect(screen.getByTestId('chat-content-column').className).toContain('omo-content-handoff-in');

    // 新一轮切换：骨架再次出现（上升沿）→ 类复位，保证下一次下降沿必定重播。
    rerender(<ChatConversationView {...props} showSessionSwitchSkeleton={true} />);
    expect(screen.getByTestId('chat-content-column').className).not.toContain(
      'omo-content-handoff-in',
    );

    // 第二次下降沿 → 类重新加上（动画在真实浏览器中随之重播）。
    rerender(<ChatConversationView {...props} showSessionSwitchSkeleton={false} />);
    expect(screen.getByTestId('chat-content-column').className).toContain('omo-content-handoff-in');
  });

  it('未经历骨架（缓存命中 / 首屏即有内容）不播交接淡入', () => {
    const message = makeMessage({ content: '缓存命中的消息' });
    render(
      <ChatConversationView
        {...createViewProps({
          messages: [message],
          groupedMessageEntries: [makeGroup(message)],
        })}
      />,
    );

    expect(screen.getByTestId('chat-content-column').className).not.toContain(
      'omo-content-handoff-in',
    );
  });
});

describe('ChatConversationView — 状态条 / 错误栏 / composer 分支', () => {
  it('streamError 非空时渲染错误栏并透传 dismiss 回调', () => {
    const onDismissStreamError = vi.fn();
    render(
      <ChatConversationView
        {...createViewProps({ streamError: '流式响应中断', onDismissStreamError })}
      />,
    );

    const errorBar = screen.getByTestId('chat-stream-error-bar');
    expect(errorBar.textContent).toContain('流式响应中断');

    fireEvent.click(screen.getByTestId('chat-stream-error-dismiss'));
    expect(onDismissStreamError).toHaveBeenCalledTimes(1);
  });

  it('提供 onContinueStreamError 时透传「继续对话」回调', () => {
    const onContinueStreamError = vi.fn();
    render(
      <ChatConversationView
        {...createViewProps({ streamError: '流式响应中断', onContinueStreamError })}
      />,
    );

    fireEvent.click(screen.getByTestId('chat-stream-error-continue'));
    expect(onContinueStreamError).toHaveBeenCalledTimes(1);
  });

  it('streamError 为空时不渲染错误栏', () => {
    render(<ChatConversationView {...createViewProps({ streamError: null })} />);
    expect(screen.queryByTestId('chat-stream-error-bar')).toBeNull();
  });

  it('remoteSessionBusyState 非空时渲染会话运行状态条', () => {
    render(<ChatConversationView {...createViewProps({ remoteSessionBusyState: 'paused' })} />);
    expect(screen.getByTestId('chat-session-runtime-status')).not.toBeNull();
  });

  it('staleRunningResync 时状态条展示「重新同步」并透传点击回调', () => {
    const onStaleRunningResync = vi.fn();
    render(
      <ChatConversationView
        {...createViewProps({
          remoteSessionBusyState: 'running',
          staleRunningResync: true,
          onStaleRunningResync,
        })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '重新同步' }));
    expect(onStaleRunningResync).toHaveBeenCalledTimes(1);
  });

  it('composerDisabled + hint 时用禁用提示替代 composer', () => {
    render(
      <ChatConversationView
        {...createViewProps({
          composerDisabled: true,
          composerDisabledHint: '只读会话，暂不可发言',
        })}
      />,
    );

    expect(screen.getByText('只读会话，暂不可发言')).not.toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('composer 可用时渲染 textarea 并透传 composerPlaceholder', () => {
    render(
      <ChatConversationView
        {...createViewProps({ composerPlaceholder: '输入消息，交给 Agent 执行' })}
      />,
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox');
    expect(textarea.placeholder).toBe('输入消息，交给 Agent 执行');
  });

  it('composerExtras.voice 为 true 时渲染语音输入入口', () => {
    render(<ChatConversationView {...createViewProps({ composerExtras: { voice: true } })} />);

    expect(screen.getByTitle('语音输入')).not.toBeNull();
  });

  it('未开启 composerExtras.voice 时不渲染语音输入入口', () => {
    render(<ChatConversationView {...createViewProps({ composerExtras: { voice: false } })} />);

    expect(screen.queryByTitle('语音输入')).toBeNull();
  });

  it('用户在设置里关闭语音输入后，即便页面允许也不展示入口', () => {
    useDisplayPreferencesStore.setState({ showVoiceInputButton: false });
    render(<ChatConversationView {...createViewProps({ composerExtras: { voice: true } })} />);

    expect(screen.queryByTitle('语音输入')).toBeNull();
  });

  it('用户在设置里开启语音输入后，页面允许即展示入口', () => {
    useDisplayPreferencesStore.setState({ showVoiceInputButton: true });
    render(<ChatConversationView {...createViewProps({ composerExtras: { voice: true } })} />);

    expect(screen.getByTitle('语音输入')).not.toBeNull();
  });
});
