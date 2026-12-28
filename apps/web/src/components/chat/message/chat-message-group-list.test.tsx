import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HandoffEventRow } from './handoff-event-row.js';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatMessageGroupList,
  estimateGroupHeight,
  resolveGroupHeight,
  resolveVirtualBlockGaps,
  type ChatRenderGroup,
} from './chat-message-group-list.js';
import {
  buildSubagentNoticeGroups,
  mergeNoticeGroupsIntoRenderGroups,
} from '../../conversation-runtime/messages/subagent-notice-groups.js';
import { groupChatRenderEntries } from '../../conversation-runtime/messages/group-render-entries.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import {
  renderChatMessageContentWithOptions,
  renderStreamingChatMessageContentWithOptions,
} from '../session/ChatPageSections.js';
import type { ChatMessage } from '../../conversation-runtime/messages/support.js';

function createToolOnlyEntry(messageId: string, toolCallId: string) {
  return {
    message: {
      id: messageId,
      role: 'assistant' as const,
      content: '',
      status: 'completed' as const,
      parts: [
        {
          id: toolCallId,
          type: 'tool' as const,
          toolCallId,
          toolName: 'bash',
          input: {},
          status: 'completed' as const,
        },
      ],
    },
    renderContent: (message: { parts?: Array<{ id: string }> }) => (
      <>
        {message.parts?.map((part) => (
          <span key={part.id} data-rendered-tool={part.id} />
        ))}
      </>
    ),
  };
}

describe('ChatMessageGroupList', () => {
  it('renders trailing content before the bottom scroll anchor', () => {
    // Given
    const bottomRef = createRef<HTMLDivElement>();

    // When
    const markup = renderToStaticMarkup(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={bottomRef}
        currentUserEmail="user@example.com"
        groups={[]}
        scrollRegionRef={createRef<HTMLDivElement>()}
        trailingContent={<div data-testid="chat-remote-stream-placeholder" />}
      />,
    );

    // Then
    const placeholderIndex = markup.indexOf('chat-remote-stream-placeholder');
    const bottomSpacerIndex = markup.indexOf('flex-shrink:0');

    expect(placeholderIndex).toBeGreaterThan(-1);
    expect(bottomSpacerIndex).toBeGreaterThan(placeholderIndex);
  });

  it('bottomSpacerHeight 可覆盖底部留白高度（team 传 0 让尾随内容紧贴最后一条消息）', () => {
    const bottomRef = createRef<HTMLDivElement>();
    const nonVirtualized = renderToStaticMarkup(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={bottomRef}
        bottomSpacerHeight={0}
        currentUserEmail="user@example.com"
        groups={[]}
        scrollRegionRef={createRef<HTMLDivElement>()}
      />,
    );
    expect(nonVirtualized).toContain('height:0');

    const groups: ChatRenderGroup[] = Array.from({ length: 32 }, (_, index) => ({
      kind: 'messages',
      entries: [],
      key: `group-${index}`,
      role: 'assistant',
    }));
    const virtualized = renderToStaticMarkup(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={bottomRef}
        bottomSpacerHeight={0}
        currentUserEmail="user@example.com"
        groups={groups}
        scrollRegionRef={createRef<HTMLDivElement>()}
      />,
    );
    expect(virtualized).toContain('height:0');
  });

  it('renders trailing content before the bottom scroll anchor when virtualized', () => {
    // Given
    const bottomRef = createRef<HTMLDivElement>();
    const groups: ChatRenderGroup[] = Array.from({ length: 32 }, (_, index) => ({
      kind: 'messages',
      entries: [],
      key: `group-${index}`,
      role: 'assistant',
    }));

    // When
    const markup = renderToStaticMarkup(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={bottomRef}
        currentUserEmail="user@example.com"
        groups={groups}
        scrollRegionRef={createRef<HTMLDivElement>()}
        trailingContent={<div data-testid="chat-remote-stream-placeholder" />}
      />,
    );

    // Then
    const placeholderIndex = markup.indexOf('chat-remote-stream-placeholder');
    const bottomSpacerIndex = markup.indexOf('flex-shrink:0');

    expect(placeholderIndex).toBeGreaterThan(-1);
    expect(bottomSpacerIndex).toBeGreaterThan(placeholderIndex);
  });

  it('把连续纯工具消息折叠成一个 pill，锚点仍保持原始消息顺序', () => {
    const groups: ChatRenderGroup[] = [
      {
        kind: 'messages',
        entries: [
          createToolOnlyEntry('assistant-tool-1', 'tool-1'),
          createToolOnlyEntry('assistant-tool-2', 'tool-2'),
        ],
        key: 'assistant-tools',
        role: 'assistant',
      },
    ];

    const markup = renderToStaticMarkup(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={createRef<HTMLDivElement>()}
        currentUserEmail="user@example.com"
        groups={groups}
        scrollRegionRef={createRef<HTMLDivElement>()}
      />,
    );

    // 段首那条承载合并 pill（两条消息的工具合成一颗），因此只渲染一次。
    expect(markup).toContain('tool-call-grouped');
    expect(markup).not.toContain('data-rendered-tool="tool-1"');
    expect(markup).not.toContain('data-rendered-tool="tool-2"');

    // 被折叠的消息只保留零高度定位锚点，顺序与消息顺序一致——
    // 搜索 / 右栏跳转 / 滚动锚点恢复都依赖 `data-message-id` 仍在 DOM 里。
    const headIndex = markup.indexOf('data-message-id="assistant-tool-1"');
    const tailIndex = markup.indexOf('data-message-id="assistant-tool-2"');
    expect(headIndex).toBeGreaterThan(-1);
    expect(tailIndex).toBeGreaterThan(headIndex);
    expect(markup).toContain('data-merged-into="assistant-tool-1"');
  });

  it('通知落在同一助手群组的条目之间时渲染在两条消息之间（而非整组之后）', () => {
    const messageGroups: ChatRenderGroup[] = [
      {
        kind: 'messages',
        key: 'turn-1',
        role: 'assistant',
        entries: [
          {
            message: { id: 'a-1', role: 'assistant', content: '', createdAt: 1_000 },
            renderContent: () => <span data-rendered-message="a-1" />,
          },
          {
            message: { id: 'a-2', role: 'assistant', content: '', createdAt: 9_000 },
            renderContent: () => <span data-rendered-message="a-2" />,
          },
        ],
      },
    ];
    const groups = mergeNoticeGroupsIntoRenderGroups({
      messageGroups,
      noticeGroups: buildSubagentNoticeGroups([
        {
          id: 'n-1',
          source: 'subagent',
          agent: 'scout',
          state: 'done',
          description: '国际时事最新新闻',
          text: 'scout 已完成 · 国际时事最新新闻',
          createdAt: 5_000,
        },
      ]),
    });

    const markup = renderToStaticMarkup(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={createRef<HTMLDivElement>()}
        currentUserEmail="user@example.com"
        groups={groups}
        scrollRegionRef={createRef<HTMLDivElement>()}
      />,
    );

    const firstIndex = markup.indexOf('data-rendered-message="a-1"');
    const noticeIndex = markup.indexOf('data-component="subagent-notice"');
    const secondIndex = markup.indexOf('data-rendered-message="a-2"');
    expect(firstIndex).toBeGreaterThan(-1);
    expect(noticeIndex).toBeGreaterThan(firstIndex);
    expect(secondIndex).toBeGreaterThan(noticeIndex);
    // 通知行必须复用消息行的列结构（占位头像 + 同一条 flex gap），
    // 否则文本会落在头像槽位下方、与消息正文差 40px（真实几何由浏览器验证）。
    expect(markup).toContain('chat-message-row--notice');
    expect(markup).toContain('chat-message-avatar-spacer');
  });

  it('交接事件行按时间插入消息之间，并完整展示交接双方 / 状态 / 失败原因', () => {
    const messageGroups: ChatRenderGroup[] = [
      {
        kind: 'messages',
        key: 'turn-1',
        role: 'assistant',
        entries: [
          {
            message: { id: 'a-1', role: 'assistant', content: '', createdAt: 1_000 },
            renderContent: () => <span data-rendered-message="a-1" />,
          },
          {
            message: { id: 'a-2', role: 'assistant', content: '', createdAt: 9_000 },
            renderContent: () => <span data-rendered-message="a-2" />,
          },
        ],
      },
    ];
    const groups = mergeNoticeGroupsIntoRenderGroups({
      messageGroups,
      noticeGroups: [
        {
          kind: 'handoff-event',
          key: 'handoff-event:h-1',
          createdAt: 5_000,
          event: {
            id: 'h-1',
            fromLabel: '接待层',
            toLabel: '规划层',
            state: 'failed',
            summary: null,
            failureReason: 'T005 任务标题不符合「[文件/模块路径] 动作 - 预期结果」格式',
          },
        },
      ],
    });

    const markup = renderToStaticMarkup(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={createRef<HTMLDivElement>()}
        currentUserEmail="user@example.com"
        groups={groups}
        scrollRegionRef={createRef<HTMLDivElement>()}
      />,
    );

    const firstIndex = markup.indexOf('data-rendered-message="a-1"');
    const handoffIndex = markup.indexOf('data-handoff-event="h-1"');
    const secondIndex = markup.indexOf('data-rendered-message="a-2"');
    expect(firstIndex).toBeGreaterThan(-1);
    expect(handoffIndex).toBeGreaterThan(firstIndex);
    expect(secondIndex).toBeGreaterThan(handoffIndex);
    expect(markup).toContain('接待层 → 规划层');
    expect(markup).toContain('失败');
    expect(markup).toContain('T005 任务标题不符合「[文件/模块路径] 动作 - 预期结果」格式');
    expect(markup).toContain('data-handoff-state="failed"');
  });

  it('交接事件行按目标层配色，失败态仍用危险色', () => {
    const executorMarkup = renderToStaticMarkup(
      <HandoffEventRow
        event={{
          id: 'h-exec',
          fromLabel: '管控层',
          toLabel: '执行层',
          toLayerColor: 'var(--chart-5)',
          state: 'completed',
          summary: '派发执行任务',
          failureReason: null,
        }}
      />,
    );
    expect(executorMarkup).toContain(
      'border-color:color-mix(in srgb, var(--chart-5) 24%, transparent)',
    );
    expect(executorMarkup).toContain(
      'background:color-mix(in srgb, var(--chart-5) 6%, transparent)',
    );
    // 状态文案仍按状态着色，不丢失「已完成」语义
    expect(executorMarkup).toContain('color:var(--success)');

    const failedMarkup = renderToStaticMarkup(
      <HandoffEventRow
        event={{
          id: 'h-fail',
          fromLabel: '管控层',
          toLabel: '评审层',
          toLayerColor: 'var(--chart-4)',
          state: 'failed',
          summary: null,
          failureReason: '生成超时',
        }}
      />,
    );
    expect(failedMarkup).toContain('var(--danger)');
    expect(failedMarkup).toContain('失败');
  });

  it('子代理通知正文按 Markdown 渲染（加粗标记不再裸露）', () => {
    const groups = buildSubagentNoticeGroups([
      {
        id: 'n-md',
        source: 'subagent',
        agent: 'explore',
        state: 'done',
        description: '结构梳理',
        text: [
          '<results>',
          '<answer>',
          '**结论**：状态机核心实现已确认。',
          '</answer>',
          '</results>',
        ].join('\n'),
        createdAt: 1_000,
      },
    ]);

    const markup = renderToStaticMarkup(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={createRef<HTMLDivElement>()}
        currentUserEmail="user@example.com"
        groups={groups}
        scrollRegionRef={createRef<HTMLDivElement>()}
      />,
    );

    expect(markup).toContain('<strong>结论</strong>');
    expect(markup).not.toContain('**结论**');
  });

  it('传入 onOpenSubagentChild 时通知行可点击并回传子会话 id', () => {
    const onOpenSubagentChild = vi.fn();
    const groups = buildSubagentNoticeGroups([
      {
        id: 'n-click',
        source: 'subagent',
        agent: 'web-researcher',
        state: 'done',
        description: '请联网检索科技行业新动态',
        text: '<subagent sessionID="child-1" state="completed">子代理已完成</subagent>',
        targetSessionId: 'child-1',
        createdAt: 1_000,
      },
    ]);

    const { container } = render(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={createRef<HTMLDivElement>()}
        currentUserEmail="user@example.com"
        groups={groups}
        onOpenSubagentChild={onOpenSubagentChild}
        scrollRegionRef={createRef<HTMLDivElement>()}
      />,
    );

    const heading = container.querySelector('[data-subagent-notice-heading="true"]');
    expect(heading).not.toBeNull();
    fireEvent.click(heading as HTMLElement);

    expect(onOpenSubagentChild).toHaveBeenCalledWith('child-1');
  });

  it('未传 onOpenSubagentChild 时通知行不可点击（不渲染按钮）', () => {
    const groups = buildSubagentNoticeGroups([
      {
        id: 'n-no-click',
        source: 'subagent',
        agent: 'web-researcher',
        state: 'done',
        description: '请联网检索科技行业新动态',
        text: '<subagent sessionID="child-1" state="completed">子代理已完成</subagent>',
        targetSessionId: 'child-1',
        createdAt: 1_000,
      },
    ]);

    const { container } = render(
      <ChatMessageGroupList
        activeModelId="gpt-5.4"
        activeProviderId="openai"
        bottomRef={createRef<HTMLDivElement>()}
        currentUserEmail="user@example.com"
        groups={groups}
        scrollRegionRef={createRef<HTMLDivElement>()}
      />,
    );

    expect(container.querySelector('[data-subagent-notice-heading="true"]')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
  });
});

describe('resolveGroupHeight', () => {
  it('uses the last measured height for an observed group when its signature changed', () => {
    // Given: 屏幕内、已有实测高度的组，内容签名变化（流式每帧新增 token）
    // When
    const height = resolveGroupHeight({
      hasObservedNode: true,
      signatureMatches: false,
      measuredHeight: 7200,
      estimateHeight: 408,
    });

    // Then: 必须沿用实测高度；回退封顶估算会让后续所有组整体上移并重叠
    expect(height).toBe(7200);
  });

  it('falls back to the estimate for an observed group without a prior measurement', () => {
    // Given: 屏幕内的组还没测过高度
    // When
    const height = resolveGroupHeight({
      hasObservedNode: true,
      signatureMatches: false,
      measuredHeight: undefined,
      estimateHeight: 408,
    });

    // Then: 没有可信实测只能先用估算，等 RO 回报真实高度
    expect(height).toBe(408);
  });

  it('ignores a stale measurement for a group without a node', () => {
    // Given: 离屏组，留存的高度来自已变化的内容
    // When
    const height = resolveGroupHeight({
      hasObservedNode: false,
      signatureMatches: false,
      measuredHeight: 7200,
      estimateHeight: 408,
    });

    // Then: 离屏组的实测可能过期，签名门禁仍然生效
    expect(height).toBe(408);
  });

  it('does not reuse a larger stale measurement when content shrinks without a node', () => {
    // Given: 内容缩水后的离屏组，旧实测偏大
    // When
    const height = resolveGroupHeight({
      hasObservedNode: false,
      signatureMatches: false,
      measuredHeight: 7200,
      estimateHeight: 120,
    });

    // Then: 不得复用偏大的旧值，必须回退估算等待重新测量
    expect(height).toBe(120);
  });

  it('trusts the measurement while the signature still matches', () => {
    // Given: 签名一致的组，即使离屏也信任实测
    // When
    const height = resolveGroupHeight({
      hasObservedNode: false,
      signatureMatches: true,
      measuredHeight: 500,
      estimateHeight: 408,
    });

    // Then
    expect(height).toBe(500);
  });
});

const STREAMING_GROUP_KEY = 'group-0';
const VIRTUALIZATION_GROUP_COUNT = 32;
const GROUP_GAP_PX = 8;
const MEASURED_STREAMING_HEIGHT = 5000;
const FILLER_MEASURED_HEIGHT = 166;

class MockResizeObserver {
  readonly observed = new Set<Element>();

  observe(target: Element): void {
    this.observed.add(target);
  }

  unobserve(target: Element): void {
    this.observed.delete(target);
  }

  disconnect(): void {
    this.observed.clear();
  }
}

function createDomRect(height: number): DOMRect {
  return {
    bottom: height,
    height,
    left: 0,
    right: 800,
    top: 0,
    width: 800,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

function installVirtualizationMocks(): void {
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const key = this.dataset.virtualGroupKey;
    const height = key === STREAMING_GROUP_KEY ? MEASURED_STREAMING_HEIGHT : FILLER_MEASURED_HEIGHT;
    return createDomRect(key ? height : 0);
  });
}

function createVirtualizedGroups(streamingContent: string): ChatRenderGroup[] {
  const streamingGroup: ChatRenderGroup = {
    kind: 'messages',
    entries: [
      {
        message: {
          content: streamingContent,
          id: 'streaming-assistant',
          role: 'assistant',
          status: 'streaming',
        },
        renderContent: () => <span />,
      },
    ],
    key: STREAMING_GROUP_KEY,
    role: 'assistant',
  };

  const fillerGroups: ChatRenderGroup[] = Array.from(
    { length: VIRTUALIZATION_GROUP_COUNT - 1 },
    (_, index) => ({
      kind: 'messages',
      entries: [
        {
          message: {
            content: 'x'.repeat(90),
            id: `filler-assistant-${index + 1}`,
            role: 'assistant',
            status: 'completed',
          },
          renderContent: () => <span />,
        },
      ],
      key: `group-${index + 1}`,
      role: 'assistant',
    }),
  );

  return [streamingGroup, ...fillerGroups];
}

function buildVirtualizedList(streamingContent: string) {
  return (
    <ChatMessageGroupList
      activeModelId="gpt-5.4"
      activeProviderId="openai"
      bottomRef={createRef<HTMLDivElement>()}
      currentUserEmail="user@example.com"
      groups={createVirtualizedGroups(streamingContent)}
      scrollRegionRef={createRef<HTMLDivElement>()}
    />
  );
}

describe('ChatMessageGroupList virtualized offsets', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps later groups offset by the measured height while a streamed group keeps growing', () => {
    // Given: 屏幕内首个组已有远大于封顶估算的实测高度
    installVirtualizationMocks();
    const view = render(buildVirtualizedList('start of the answer'));

    expect(
      view.container.querySelector<HTMLElement>('[data-virtual-group-key="group-0"]'),
    ).not.toBeNull();
    expect(
      view.container.querySelector<HTMLElement>('[data-virtual-group-key="group-1"]')?.style.top,
    ).toBe(`${MEASURED_STREAMING_HEIGHT + GROUP_GAP_PX}px`);

    // When: 该组签名因流式内容增长而变化
    view.rerender(buildVirtualizedList('start of the answer, now much longer while streaming'));

    // Then: 后续组仍按实测高度偏移，不会整体上移并与首个组重叠
    expect(
      view.container.querySelector<HTMLElement>('[data-virtual-group-key="group-1"]')?.style.top,
    ).toBe(`${MEASURED_STREAMING_HEIGHT + GROUP_GAP_PX}px`);
  });
});

const COARSE_SCROLL_VIEWPORT_HEIGHT = 600;
const COARSE_SCROLL_CONTENT_HEIGHT = 8000;
const COARSE_SCROLL_TARGET_INDEX = 20;
/** 与组件内部 `OVERSCAN_PX` 对齐：挂载窗口 = 视口 ± overscan。 */
const VIRTUAL_OVERSCAN_PX = 720;

/**
 * 所有组高度一致：虚拟视口无论走实测还是估算，偏移都均匀递增，
 * 断言只依赖「目标落进视口」这一结果，不绑定具体估算公式。
 */
function installUniformHeightMocks(): void {
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return createDomRect(this.dataset.virtualGroupKey ? FILLER_MEASURED_HEIGHT : 0);
  });
}

function createScrollRegion(): HTMLDivElement {
  const region = document.createElement('div');
  Object.defineProperty(region, 'clientHeight', {
    configurable: true,
    value: COARSE_SCROLL_VIEWPORT_HEIGHT,
  });
  Object.defineProperty(region, 'scrollHeight', {
    configurable: true,
    value: COARSE_SCROLL_CONTENT_HEIGHT,
  });
  Object.defineProperty(region, 'scrollTop', { configurable: true, writable: true, value: 0 });
  document.body.appendChild(region);
  return region;
}

function createCoarseScrollGroups(): ChatRenderGroup[] {
  return Array.from({ length: VIRTUALIZATION_GROUP_COUNT }, (_, index) => ({
    kind: 'messages' as const,
    entries: [
      {
        message: {
          content: 'x'.repeat(90),
          id: `scroll-target-${index}`,
          role: 'assistant' as const,
          status: 'completed' as const,
        },
        renderContent: () => <span />,
      },
    ],
    key: `group-${index}`,
    role: 'assistant' as const,
  }));
}

function buildCoarseScrollList(
  scrollRegionRef: React.RefObject<HTMLDivElement | null>,
  nonce: number,
) {
  return (
    <ChatMessageGroupList
      activeModelId="gpt-5.4"
      activeProviderId="openai"
      bottomRef={createRef<HTMLDivElement>()}
      currentUserEmail="user@example.com"
      groups={createCoarseScrollGroups()}
      pendingMessageScroll={{ messageId: `scroll-target-${COARSE_SCROLL_TARGET_INDEX}`, nonce }}
      scrollRegionRef={scrollRegionRef}
    />
  );
}

describe('ChatMessageGroupList pendingMessageScroll', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('按目标组偏移粗滚动，把离屏目标带进挂载窗口', () => {
    // Given: 32 组虚拟列表 + 位于挂载窗口之外的目标（索引 20）
    installUniformHeightMocks();
    const region = createScrollRegion();
    const scrollRegionRef = createRef<HTMLDivElement>();
    scrollRegionRef.current = region;

    // When
    const view = render(buildCoarseScrollList(scrollRegionRef, 1));
    act(() => {
      region.dispatchEvent(new Event('scroll'));
    });

    // Then: 目标组已挂载,且落在虚拟视口的渲染窗口内(粗滚动的目的)。
    // 注意:目标挂载后由实测高度替换估算高度,偏移会回缩,因此最终位置可能略偏
    // 视口上方——精确居中由调用方的 scrollIntoView 负责,这里只保证目标被挂载。
    const targetNode = view.container.querySelector<HTMLElement>(
      `[data-virtual-group-key="group-${COARSE_SCROLL_TARGET_INDEX}"]`,
    );
    expect(targetNode).not.toBeNull();
    const targetTop = Number.parseFloat(targetNode?.style.top ?? '0');
    const targetBottom = targetTop + FILLER_MEASURED_HEIGHT;
    expect(region.scrollTop).toBeGreaterThan(0);
    expect(targetTop).toBeLessThanOrEqual(
      region.scrollTop + COARSE_SCROLL_VIEWPORT_HEIGHT + VIRTUAL_OVERSCAN_PX,
    );
    expect(targetBottom).toBeGreaterThanOrEqual(region.scrollTop - VIRTUAL_OVERSCAN_PX);
  });

  it('同一 nonce 重复渲染不会再次滚动', () => {
    // Given: 已消费过一次请求（nonce = 7）
    installUniformHeightMocks();
    const region = createScrollRegion();
    const scrollRegionRef = createRef<HTMLDivElement>();
    scrollRegionRef.current = region;
    const view = render(buildCoarseScrollList(scrollRegionRef, 7));
    expect(region.scrollTop).toBeGreaterThan(0);

    // When: 同一 nonce 重新渲染（例如流式更新触发的重渲染）
    region.scrollTop = 0;
    view.rerender(buildCoarseScrollList(scrollRegionRef, 7));

    // Then: 不应再次抢滚动
    expect(region.scrollTop).toBe(0);
  });
});

// ── 真正空的消息不渲染行壳（零高度锚点）───────────────────────────
//
// MessageRow 的行壳（头像列 / 消息头 / hover 复制按钮 / padding）不感知内容层
// 返回 null，会留下一条 12–30px 的空白行。回归契约：
// 1. **真正空的消息**（无 parts、无 content）换成零高度锚点
//    （data-message-id / data-blank-in-minimal 保留）；
// 2. **纯过程消息不再算空白**——「简洁」档已改成把过程折成一行摘要渲染
//    （opencode compact 口径），所以有 parts 就有内容，行壳照常渲染；
// 3. 组头（消息头 + 组级动作）转移到第一个可见条目。

function createMinimalToolOnlyMessage(id: string, toolCallId: string, toolName: string) {
  return {
    id,
    role: 'assistant' as const,
    content: '',
    status: 'completed' as const,
    parts: [
      {
        id: toolCallId,
        type: 'tool' as const,
        toolCallId,
        toolName,
        input: {},
        output: 'ok',
        status: 'completed' as const,
      },
    ],
  };
}

/** 真正空的消息：无 parts、无 content —— 「简洁」档下仍走零高度锚点。 */
function createMinimalEmptyMessage(id: string) {
  return {
    id,
    role: 'assistant' as const,
    content: '',
    status: 'completed' as const,
  };
}

function renderMinimalGroups(groups: ChatRenderGroup[]) {
  return render(
    <ChatMessageGroupList
      activeModelId="test-model"
      activeModelLabel="test-model"
      activeProviderId="test"
      bottomRef={createRef<HTMLDivElement>()}
      currentUserEmail="user@example.com"
      groups={groups}
      scrollRegionRef={createRef<HTMLDivElement>()}
    />,
  );
}

describe('「简洁」档整条空白消息不渲染行壳', () => {
  afterEach(() => {
    cleanup();
    useDisplayPreferencesStore.setState({ executionTraceMode: 'collapse-after-answer' });
  });

  it('纯工具消息不再判空白：行壳照常渲染（有 parts 就有内容）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const messages = [
      createMinimalToolOnlyMessage('m1', 'c1', 'bash'),
      createMinimalToolOnlyMessage('m2', 'c2', 'read'),
      createMinimalToolOnlyMessage('m3', 'c3', 'bash'),
      createMinimalToolOnlyMessage('m4', 'c4', 'read'),
    ];
    const { container } = renderMinimalGroups([
      {
        kind: 'messages',
        key: 'm1',
        role: 'assistant',
        entries: messages.map((message) => ({
          message,
          renderContent: () => null,
        })),
      },
    ]);

    // 「简洁」档现在把过程折成一行摘要渲染，纯过程轮不再整条消失。
    // 连续的纯过程轮按「跨消息过程段」并成一个段（opencode compact 的 context 组）：
    // 段首渲染行壳，段内其余消息留零高度锚点（见 minimal-process-merge）。
    expect(container.querySelectorAll('.chat-message-row')).toHaveLength(1);
    expect(container.querySelector('[data-blank-in-minimal="true"]')).toBeNull();
    expect(container.querySelectorAll('[data-merged-into="m1"]')).toHaveLength(3);
  });

  it('真正空的消息（无 parts、无 content）仍渲染成零高度锚点', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const messages = ['m1', 'm2', 'm3', 'm4'].map((id) => createMinimalEmptyMessage(id));
    const { container } = renderMinimalGroups([
      {
        kind: 'messages',
        key: 'm1',
        role: 'assistant',
        entries: messages.map((message) => ({
          message,
          renderContent: () => null,
        })),
      },
    ]);

    // 行壳全部消失（连带消息头与 hover 复制按钮）。
    expect(container.querySelectorAll('.chat-message-row')).toHaveLength(0);
    expect(container.querySelectorAll('.chat-message-hover-actions')).toHaveLength(0);
    // data-message-id 锚点保留（搜索浮层 / 右栏跳转 / 滚动锚点三处依赖）。
    for (const message of messages) {
      expect(
        container.querySelector(`[data-message-id="${message.id}"][data-blank-in-minimal="true"]`),
      ).not.toBeNull();
    }
  });

  it('组头转移到第一个可见条目（不再顶着空白消息的名字）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const { container } = renderMinimalGroups([
      {
        kind: 'messages',
        key: 'm1',
        role: 'assistant',
        entries: [
          {
            message: createMinimalEmptyMessage('m1'),
            renderContent: () => null,
          },
          {
            message: {
              id: 'm2',
              role: 'assistant' as const,
              content: '最终回答。',
              status: 'completed' as const,
            },
            renderContent: () => <p>最终回答。</p>,
          },
        ],
      },
    ]);

    const rows = Array.from(container.querySelectorAll('.chat-message-row'));
    expect(rows).toHaveLength(1);
    // 可见条目是 m2：不因「组内位置在后」而被判成 grouped（丢头部）。
    expect(rows[0]?.getAttribute('data-message-id')).toBe('m2');
    expect(rows[0]?.getAttribute('data-grouped')).toBe('false');
    expect(rows[0]?.querySelector('.chat-message-header')).not.toBeNull();
    // m1 仍是可定位锚点。
    expect(
      container.querySelector('[data-message-id="m1"][data-blank-in-minimal="true"]'),
    ).not.toBeNull();
  });

  it('非「简洁」档不受影响：纯工具消息照常渲染', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'collapse-after-answer' });

    const { container } = renderMinimalGroups([
      {
        kind: 'messages',
        key: 'm1',
        role: 'assistant',
        entries: [
          {
            message: createMinimalToolOnlyMessage('m1', 'c1', 'bash'),
            renderContent: () => <span data-testid="tool-card" />,
          },
        ],
      },
    ]);

    expect(container.querySelectorAll('.chat-message-row')).toHaveLength(1);
    expect(container.querySelector('[data-blank-in-minimal="true"]')).toBeNull();
  });
});

describe('「简洁」档跨消息过程段合并', () => {
  afterEach(() => {
    cleanup();
    useDisplayPreferencesStore.setState({ executionTraceMode: 'collapse-after-answer' });
  });

  /** 一轮纯过程消息：空思考块 + 一个工具（网关按轮持久化助手消息的典型形态）。 */
  function createProcessRound(id: string, toolName = 'run_code') {
    return {
      id,
      role: 'assistant' as const,
      content: '',
      status: 'completed' as const,
      parts: [
        { id: `${id}-reasoning`, type: 'reasoning' as const, text: '' },
        {
          id: `${id}-tool`,
          type: 'tool' as const,
          toolCallId: `${id}-tool`,
          toolName,
          input: {},
          output: { ok: true },
          status: 'completed' as const,
        },
      ],
    };
  }

  it('12 轮纯过程消息并成一行折叠头（不再是 12 行「调用了 1 次工具」）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const messages = Array.from({ length: 12 }, (_, index) => createProcessRound(`round-${index}`));
    const { container } = renderMinimalGroups([
      {
        kind: 'messages',
        key: 'round-0',
        role: 'assistant',
        entries: messages.map((message) => ({
          message,
          renderContent: (currentMessage: ChatMessage) =>
            renderChatMessageContentWithOptions(currentMessage, { presentationMode: 'chat' }),
        })),
      },
    ]);

    // 段首那一条渲染合并后的过程段：整轮只剩一个折叠头，且按工具名点名
    // （12 个 run_code → 「执行了 12 次代码」，不再是笼统的「调用了 12 次工具」）。
    const headers = container.querySelectorAll('.execution-trace-header');
    expect(headers).toHaveLength(1);
    expect(headers[0]?.textContent ?? '').toContain('执行了 12 次代码');

    // 其余 11 条消息保留零高度锚点（搜索 / 跳转 / 滚动锚点依赖 data-message-id）。
    expect(container.querySelectorAll('[data-merged-into="round-0"]')).toHaveLength(11);
    expect(container.querySelectorAll('.chat-message-row')).toHaveLength(1);
  });

  it('压缩提示（正在自动压缩上下文）独占一组，不并进两侧的合并段', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const compactionId = 'assistant_event:compaction:run-1';
    const compaction = {
      id: compactionId,
      role: 'assistant' as const,
      content: JSON.stringify({
        type: 'compaction',
        payload: {
          title: 'compact',
          summary: '系统已压缩较早的对话内容。',
          trigger: 'automatic',
          phase: 'started',
        },
      }),
      status: 'completed' as const,
    };
    const messages = [
      createProcessRound('round-0'),
      createProcessRound('round-1'),
      compaction,
      createProcessRound('round-2'),
      createProcessRound('round-3'),
    ];
    // 与 `use-chat-render-data` 同口径：压缩消息带 `compaction:<id>` 组身份。
    const groups = groupChatRenderEntries(
      messages.map((message) => ({
        message,
        ...(message.id === compactionId ? { groupIdentityKey: `compaction:${message.id}` } : {}),
        renderContent: (currentMessage: ChatMessage) =>
          renderChatMessageContentWithOptions(currentMessage, { presentationMode: 'chat' }),
      })),
    );

    const { container } = renderMinimalGroups(groups);

    // 压缩提示渲染成自己的行（不是合并段尾条锚点、也不是空白锚点）。
    const compactionRow = container.querySelector(`[data-message-id="${compactionId}"]`);
    expect(compactionRow).not.toBeNull();
    expect(compactionRow?.getAttribute('data-merged-into')).toBeNull();
    expect(compactionRow?.getAttribute('data-blank-in-minimal')).toBeNull();
    expect(compactionRow?.classList.contains('chat-message-row')).toBe(true);
    // 两侧各自并成一行折叠头（各 2 轮），压缩卡夹在中间。
    expect(container.querySelectorAll('.execution-trace-header')).toHaveLength(2);
  });

  it('正文过渡语打断合并：正文前后的过程各自成行', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    // 纯正文消息走 content 路径（parts 里没有 reasoning / tool / event 时
    // `renderAssistantMessageContentValue` 不进入 parts 路径），因此 content 也要有值。
    const textMessage = {
      id: 'say-1',
      role: 'assistant' as const,
      content: '开始实施。',
      status: 'completed' as const,
      parts: [{ id: 'say-1-text', type: 'text' as const, text: '开始实施。' }],
    };
    const messages = [
      createProcessRound('round-0'),
      createProcessRound('round-1'),
      textMessage,
      createProcessRound('round-2'),
      createProcessRound('round-3'),
    ];

    const { container } = renderMinimalGroups([
      {
        kind: 'messages',
        key: 'round-0',
        role: 'assistant',
        entries: messages.map((message) => ({
          message,
          renderContent: (currentMessage: ChatMessage) =>
            renderChatMessageContentWithOptions(currentMessage, { presentationMode: 'chat' }),
        })),
      },
    ]);

    // 正文两侧各并成一行 → 两个折叠头 + 一句过渡语。
    expect(container.querySelectorAll('.execution-trace-header')).toHaveLength(2);
    expect(container.textContent ?? '').toContain('开始实施。');
    expect(container.querySelectorAll('[data-merged-into]')).toHaveLength(2);
  });

  it('工具执行错误不打断合并：失败轮并进同一段、标红「1 失败」且仍可折叠', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const failedRound = {
      ...createProcessRound('round-fail'),
      parts: [
        { id: 'round-fail-r', type: 'reasoning' as const, text: '' },
        {
          id: 'round-fail-t',
          type: 'tool' as const,
          toolCallId: 'round-fail-t',
          toolName: 'bash_output',
          input: {},
          output: { ok: false },
          isError: true,
          status: 'completed' as const,
        },
      ],
    };
    const messages = [
      createProcessRound('round-0'),
      createProcessRound('round-1'),
      failedRound,
      createProcessRound('round-2'),
      createProcessRound('round-3'),
    ];

    const { container } = renderMinimalGroups([
      {
        kind: 'messages',
        key: 'round-0',
        role: 'assistant',
        entries: messages.map((message) => ({
          message,
          renderContent: (currentMessage: ChatMessage) =>
            renderChatMessageContentWithOptions(currentMessage, { presentationMode: 'chat' }),
        })),
      },
    ]);

    const headers = [...container.querySelectorAll('.execution-trace-header')];
    expect(headers).toHaveLength(1);
    expect(headers[0]?.textContent ?? '').toContain('执行了 4 次代码');
    expect(headers[0]?.textContent ?? '').toContain('读取了 1 次后台终端输出');
    expect(headers[0]?.textContent ?? '').toContain('1 失败');
    // 失败不再算强制可见：可交互、默认收起（点开能看到失败卡片）。
    expect(headers[0]?.getAttribute('aria-disabled')).toBeNull();
    expect(headers[0]?.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(headers[0]!);
    expect(container.querySelector('.execution-trace-header')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  it('流式轮次并入合并段：改用流式闭包渲染，不再单独多一行', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const calls: string[] = [];
    const messages = [
      createProcessRound('round-0'),
      createProcessRound('round-1'),
      { ...createProcessRound('round-stream'), status: 'streaming' as const },
    ];

    const { container } = renderMinimalGroups([
      {
        kind: 'messages',
        key: 'round-0',
        role: 'assistant',
        entries: messages.map((message, index) => ({
          message,
          renderContent: (currentMessage: ChatMessage) => {
            calls.push(index === 2 ? 'streaming' : `completed-${index}`);
            return index === 2
              ? renderStreamingChatMessageContentWithOptions(currentMessage, {
                  presentationMode: 'chat',
                })
              : renderChatMessageContentWithOptions(currentMessage, { presentationMode: 'chat' });
          },
        })),
      },
    ]);

    const headers = container.querySelectorAll('.execution-trace-header');
    expect(headers).toHaveLength(1);
    expect(headers[0]?.textContent ?? '').toContain('执行了 3 次代码');
    // 合并段用的是流式那条的闭包（streaming: true），而不是段首已定稿那条的。
    expect(calls).toContain('streaming');
    expect(calls).not.toContain('completed-0');
  });

  it('虚拟分块切出的「纯尾条块」估高为 0（不再套 DEFAULT_GROUP_HEIGHT 留出空白带）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const messages = Array.from({ length: 12 }, (_, index) => createProcessRound(`round-${index}`));
    const entries = messages.map((message) => ({
      message,
      renderContent: () => null,
    }));
    const group: ChatRenderGroup = {
      kind: 'messages',
      key: 'round-0',
      role: 'assistant',
      entries,
    };
    // 虚拟分块（VIRTUAL_BLOCK_ENTRY_LIMIT = 8）：第二块 entries 8..11 全是合并段的尾条。
    const tailBlock: ChatRenderGroup = { ...group, entries: entries.slice(8) };
    const headBlock: ChatRenderGroup = { ...group, entries: entries.slice(0, 8) };

    expect(estimateGroupHeight(tailBlock, true, true, { fullGroup: group, entryOffset: 8 })).toBe(
      0,
    );
    expect(
      estimateGroupHeight(headBlock, true, true, { fullGroup: group, entryOffset: 0 }),
    ).toBeGreaterThan(0);
  });
});

describe('resolveVirtualBlockGaps', () => {
  function block(key: string, groupIndex: number, entryOffset = 0, isLast = true) {
    return {
      key,
      group: { kind: 'messages', key, role: 'assistant', entries: [] } as ChatRenderGroup,
      groupIndex,
      entryOffset,
      isLast,
    };
  }

  it('常规：同组块补块内间距、跨组块补组间间距、末块为 0', () => {
    const blocks = [block('a:0', 0, 0, false), block('a:8', 0, 8, true), block('b:0', 1, 0, true)];
    expect(resolveVirtualBlockGaps(blocks, [false, false, false])).toEqual([2, 8, 0]);
  });

  it('纯锚点尾块不吃 gap，前一个可见块直接按下一个可见块补组间间距', () => {
    // 12 轮合并：块 0 可见（段头），块 1 全是尾条锚点，块 2 是下一组。
    const blocks = [block('a:0', 0, 0, false), block('a:8', 0, 8, true), block('b:0', 1, 0, true)];
    expect(resolveVirtualBlockGaps(blocks, [false, true, false])).toEqual([8, 0, 0]);
  });

  it('纯锚点块之后还有同组可见块时仍补块内间距', () => {
    const blocks = [
      block('a:0', 0, 0, false),
      block('a:8', 0, 8, false),
      block('a:16', 0, 16, true),
    ];
    expect(resolveVirtualBlockGaps(blocks, [false, true, false])).toEqual([2, 0, 0]);
  });
});
