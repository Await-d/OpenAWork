// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@openAwork/shared';

import {
  createAssistantTraceContent,
  type ChatMessage,
} from '../../conversation-runtime/messages/support.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import {
  renderChatMessageContentWithOptions,
  renderStreamingChatMessageContentWithOptions,
} from './ChatPageSections.js';

/**
 * 消息渲染层必须把 `options.sessionId` 透传给文件卡片 —— 上传附件是磁盘型产物，
 * 取流按会话寻址，漏传会让下载失败并让音视频静默降级。
 *
 * 这里 stub 掉取流 hook 只是为了能直接断言「传进来了什么」；取流端点本身由
 * `media/use-session-artifact-blob.test.tsx` 的契约测试负责。
 */
const { useSessionArtifactBlobMock } = vi.hoisted(() => ({
  useSessionArtifactBlobMock: vi.fn(() => ({
    objectUrl: null,
    loading: false,
    error: null,
    retry: () => undefined,
  })),
}));
vi.mock('../media/use-session-artifact-blob.js', () => ({
  useSessionArtifactBlob: useSessionArtifactBlobMock,
}));

afterEach(() => {
  cleanup();
  useSessionArtifactBlobMock.mockClear();
  useDisplayPreferencesStore.setState({
    showReasoningBlock: true,
    executionTraceMode: 'collapse-after-answer',
    foldLongMessages: false,
  });
});

/**
 * 本文件的用例断言的是「展开态下的渲染结构」——思考块合并、正文与工具卡的 DOM 顺序。
 * 默认档「回答完成后折叠」会把历史消息的过程段收成一行，那些内部节点就不存在了，
 * 因此这里统一在「完全不折叠」档下运行。折叠各档的行为由
 * `execution-trace/use-execution-trace-collapse.test.tsx` 与本文件末尾的折叠用例覆盖。
 */
beforeEach(() => {
  useDisplayPreferencesStore.setState({ executionTraceMode: 'never-collapse' });
});

describe('renderChatMessageContentWithOptions', () => {
  it('chat 模式隐藏推理时仍可通过简化按钮展开和收起思考内容', async () => {
    useDisplayPreferencesStore.setState({ showReasoningBlock: false });

    const message: ChatMessage = {
      id: 'assistant-parts-chat',
      role: 'assistant',
      content: '',
      parts: [{ id: 'reasoning-1', type: 'reasoning', text: '先判断入口，再确认渲染分支。' }],
    };

    render(<>{renderChatMessageContentWithOptions(message, { presentationMode: 'chat' })}</>);

    const button = screen.getByRole('button', { name: '思考过程' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('已完成')).toBeNull();
    expect(screen.queryByText(/[▶▼]/)).toBeNull();
    expect(screen.queryByText('生成中')).toBeNull();
    // 折叠态只有「一行」：标题 + 思考内容的最新一句（正文容器还不存在）
    expect(document.querySelector('.assistant-reasoning-notice-preview')?.textContent).toBe(
      '先判断入口，再确认渲染分支。',
    );
    expect(document.querySelector('.assistant-reasoning-body')).toBeNull();

    fireEvent.click(button);

    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByText('先判断入口，再确认渲染分支。')).not.toBeNull();
    // 展开后正文接管，同一句话不再在标题行重复一次
    expect(document.querySelector('.assistant-reasoning-notice-preview')).toBeNull();
    expect(document.querySelector('.assistant-reasoning-body')).not.toBeNull();
    expect(screen.queryByText('已完成')).toBeNull();
    expect(screen.queryByText(/[▶▼]/)).toBeNull();

    fireEvent.click(button);

    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.assistant-reasoning-notice-preview')?.textContent).toBe(
      '先判断入口，再确认渲染分支。',
    );
    expect(document.querySelector('.assistant-reasoning-body')).toBeNull();
  });

  it('team 模式隐藏推理时不展示 chat 专属占位提示', () => {
    useDisplayPreferencesStore.setState({ showReasoningBlock: false });

    const message: ChatMessage = {
      id: 'assistant-trace-team',
      role: 'assistant',
      content: createAssistantTraceContent({
        reasoningBlocks: ['先整理上下文，再继续执行。'],
        text: '',
        toolCalls: [],
      }),
    };

    render(<>{renderChatMessageContentWithOptions(message, { presentationMode: 'team' })}</>);

    expect(screen.queryByText('思考过程')).toBeNull();
    expect(screen.queryByText('已完成')).toBeNull();
  });

  it('parts 路径把同一条消息的多个思考块合并为单个展示块', () => {
    const message: ChatMessage = {
      id: 'assistant-multi-reasoning-parts',
      role: 'assistant',
      content: '',
      parts: [
        { id: 'reasoning-1', type: 'reasoning', text: '第一段推理' },
        { id: 'reasoning-2', type: 'reasoning', text: '第二段推理' },
      ],
      reasoningBlocksEndedFlags: [true, true],
      reasoningBlocksDurationsMs: [200, 100],
    };

    render(<>{renderChatMessageContentWithOptions(message, { presentationMode: 'chat' })}</>);

    const blocks = document.querySelectorAll('.assistant-reasoning-block');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.getAttribute('data-duration-ms')).toBe('300');
    expect(blocks[0]?.getAttribute('data-ended')).toBe('true');
    expect(blocks[0]?.textContent).toContain('第一段推理');
    expect(blocks[0]?.textContent).toContain('第二段推理');
  });

  it('trace 路径把同一条消息的多个思考块合并为单个展示块', () => {
    const message: ChatMessage = {
      id: 'assistant-multi-reasoning-trace',
      role: 'assistant',
      content: createAssistantTraceContent({
        reasoningBlocks: ['trace 第一段', 'trace 第二段'],
        reasoningBlocksTimings: [
          { startedAt: 100, endedAt: 300 },
          { startedAt: 300, endedAt: 500 },
        ],
        text: '',
        toolCalls: [],
      }),
    };

    render(<>{renderChatMessageContentWithOptions(message, { presentationMode: 'chat' })}</>);

    const blocks = document.querySelectorAll('.assistant-reasoning-block');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.getAttribute('data-duration-ms')).toBe('400');
    expect(blocks[0]?.textContent).toContain('trace 第一段');
    expect(blocks[0]?.textContent).toContain('trace 第二段');
  });

  /**
   * 扁平 trace 没有段序信息，只能按「先执行工具、后写总结」重建。
   *
   * 现场缺陷：一轮 `tool_use → tool_use → text` 的收尾轮，运行中走 parts 路径
   * （wire 顺序，正确），刷新后走 trace 路径 —— 旧实现把正文排在工具卡之前，
   * 于是「一句话结论」被顶到工具卡上方，整块颠倒。两条路径必须同序。
   */
  it('trace 路径把正文排在工具卡之后（与 parts 路径同序）', () => {
    const message: ChatMessage = {
      id: 'assistant-tool-then-summary-trace',
      role: 'assistant',
      content: createAssistantTraceContent({
        reasoningBlocks: ['跑一下格式检查。'],
        text: '一句话结论：本轮改动没问题。',
        toolCalls: [
          { toolCallId: 'call_a', toolName: 'bash', input: {}, status: 'completed' },
          { toolCallId: 'call_b', toolName: 'bash', input: {}, status: 'completed' },
        ],
      }),
    };

    render(<>{renderChatMessageContentWithOptions(message, { presentationMode: 'chat' })}</>);

    const container = document.querySelector('.assistant-rich-content');
    expect(container).not.toBeNull();
    // 不能用 `container.children` 直接比较：工具卡现在包在 `.execution-trace` 过程段容器里，
    // 不再是容器的直接子元素。也不要直接取第一个 `.assistant-rich-content-body` ——
    // 工具卡内部（bash 输出等）也会渲染同名 body，取到的可能不是总结正文。
    const toolCard = container!.querySelector('[class*="tool-call"]');
    const textBody = Array.from(
      container!.querySelectorAll<HTMLElement>('.assistant-rich-content-body'),
    ).find((element) => element.closest('.execution-trace') === null);
    expect(toolCard).not.toBeNull();
    expect(textBody).not.toBeUndefined();
    const documentOrder = Array.from(container!.querySelectorAll('*'));
    const toolIndex = documentOrder.indexOf(toolCard!);
    const textIndex = documentOrder.indexOf(textBody!);
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(textIndex).toBeGreaterThanOrEqual(0);
    // 工具卡在前、总结在后
    expect(toolIndex).toBeLessThan(textIndex);
  });

  it('流式 parts 路径只在活动尾部文本段绘制一个光标', () => {
    const message: ChatMessage = {
      id: 'assistant-interleaved-parts',
      role: 'assistant',
      content: '',
      parts: [
        { id: 'text-1', type: 'text', text: '前一段正文。' },
        { id: 'reasoning-1', type: 'reasoning', text: '中途再想一下。' },
        { id: 'text-2', type: 'text', text: '后一段正文。' },
      ],
      reasoningBlocksEndedFlags: [false],
    };

    render(
      <>{renderStreamingChatMessageContentWithOptions(message, { presentationMode: 'chat' })}</>,
    );

    const bodies = document.querySelectorAll('.assistant-rich-content-body');
    const cursorOwners = document.querySelectorAll(
      '.assistant-rich-content-body[data-streaming="true"]',
    );
    // 只有一个光标，且挂在 DOM 顺序里的最后一个文本段（text-2）上。
    expect(cursorOwners).toHaveLength(1);
    expect(cursorOwners[0]).toBe(bodies[bodies.length - 1]);
  });

  it('流式 parts 路径在尾部为非文本段时仍保留单个光标', () => {
    const message: ChatMessage = {
      id: 'assistant-trailing-reasoning-parts',
      role: 'assistant',
      content: '',
      parts: [
        { id: 'text-1', type: 'text', text: '先给出的正文。' },
        { id: 'reasoning-1', type: 'reasoning', text: '随后继续思考。' },
      ],
      reasoningBlocksEndedFlags: [false],
    };

    render(
      <>{renderStreamingChatMessageContentWithOptions(message, { presentationMode: 'chat' })}</>,
    );

    const bodies = document.querySelectorAll('.assistant-rich-content-body');
    const cursorOwners = document.querySelectorAll(
      '.assistant-rich-content-body[data-streaming="true"]',
    );
    // 尾部是推理块（不绘制光标），光标仍落在最后一个非空文本段（text-1）上，不退化为零。
    expect(cursorOwners).toHaveLength(1);
    expect(cursorOwners[0]).toBe(bodies[0]);
  });

  /**
   * 用户消息是 `white-space: pre-wrap` 的纯文本，长度不受任何约束：粘一段日志进来就能
   * 把整页撑开。这条用例锁住渲染入口的分流——非 assistant 角色必须走折叠，而不是原样
   * 返回正文字符串。
   */
  it('用户角色超长正文在开启折叠设置时默认折叠，短正文不折叠', () => {
    useDisplayPreferencesStore.setState({ foldLongMessages: true });
    const longUserMessage: ChatMessage = {
      id: 'user-long',
      role: 'user',
      content: Array.from(
        { length: 60 },
        (_, index) => `第 ${index + 1} 行：粘贴进来的日志正文，用于把内容推过折叠阈值。`,
      ).join('\n'),
    };

    const { unmount } = render(<>{renderChatMessageContentWithOptions(longUserMessage)}</>);
    const foldContainer = document.querySelector('.chat-markdown-fold-container');
    expect(foldContainer?.getAttribute('data-fold-scope')).toBe('user');
    expect(foldContainer?.getAttribute('data-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: '展开全部消息内容' })).toBeTruthy();
    unmount();

    const shortUserMessage: ChatMessage = {
      id: 'user-short',
      role: 'user',
      content: '短问题，不该出现任何折叠控件。',
    };
    render(<>{renderChatMessageContentWithOptions(shortUserMessage)}</>);
    expect(document.querySelector('.chat-markdown-fold-container')).toBeNull();
    expect(screen.queryByRole('button', { name: '展开全部消息内容' })).toBeNull();
    expect(screen.getByText('短问题，不该出现任何折叠控件。')).toBeTruthy();
  });
});

describe('折叠执行过程', () => {
  // 顶层 `beforeEach` 统一设了 never-collapse（本文件其余用例断言展开态结构），
  // 因此这里每个用例都要显式切到目标档位。
  const messageWithProcess: ChatMessage = {
    id: 'assistant-process-collapse',
    role: 'assistant',
    content: '',
    parts: [
      { id: 'r1', type: 'reasoning', text: '先看一下现状。' },
      {
        id: 't1',
        type: 'tool',
        toolCallId: 'call-1',
        toolName: 'bash',
        input: {},
        output: 'ok',
        status: 'completed',
      },
      { id: 'x1', type: 'text', text: '一句话结论：没问题。' },
    ],
  };

  it('默认档下历史消息的过程段折叠成一行，正文仍完整显示', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'collapse-after-answer' });

    render(
      <>{renderChatMessageContentWithOptions(messageWithProcess, { presentationMode: 'chat' })}</>,
    );

    const container = document.querySelector('.assistant-rich-content');
    expect(container).not.toBeNull();
    // 过程段只剩折叠头，段内内容（工具卡）不渲染
    expect(container?.querySelector('.execution-trace-header')).not.toBeNull();
    expect(container?.querySelector('.execution-trace-body')).toBeNull();
    // 摘要同时体现思考与命令
    const summaryText = container?.querySelector('.execution-trace-summary')?.textContent ?? '';
    expect(summaryText).toContain('思考');
    expect(summaryText).toContain('运行了 1 次命令');
    // 正文段不受折叠影响
    expect(container?.textContent).toContain('一句话结论：没问题。');
  });

  it('「简洁」档把过程折成一行摘要（默认收起），正文仍完整显示', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    render(
      <>{renderChatMessageContentWithOptions(messageWithProcess, { presentationMode: 'chat' })}</>,
    );

    const container = document.querySelector('.assistant-rich-content');
    expect(container).not.toBeNull();
    // 「简洁」档与「过程折叠」同档：一行摘要、收起，展开体不渲染。
    expect(container?.querySelector('.execution-trace-header')).not.toBeNull();
    expect(container?.querySelector('.execution-trace-body')).toBeNull();
    const summaryText = container?.querySelector('.execution-trace-summary')?.textContent ?? '';
    // 「简洁」档的组头是**活动标签**（对齐 opencode compact）：只描述做了什么，
    // **不含思考**——思考时长在展开体的「思考」行里（见 activity-label.ts 第 2 条差异）。
    expect(summaryText).toContain('运行了 1 次命令');
    expect(summaryText).not.toContain('思考');
    expect(container?.textContent).toContain('一句话结论：没问题。');
  });

  /**
   * 「简洁」档下「只有工具 / 只有思考」的消息必须**整条不渲染**。
   *
   * 旧实现只短路 `parts.length === 0`，而这类消息的 `parts` 明明有内容、只是全被档位
   * 过滤掉了，于是留下一个带 `gap` 与 padding 的空 `assistant-rich-content` —— 界面上
   * 是一条空白气泡。一个跑了 5 轮工具的回合就是 5 条空白消息。
   */
  it('「简洁」档下只有工具的消息渲染成一行摘要（不再整条消失）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const toolsOnly: ChatMessage = {
      id: 'minimal-tools-only',
      role: 'assistant',
      content: '',
      parts: [
        {
          id: 'tool-only-1',
          type: 'tool',
          toolCallId: 'call-only-1',
          toolName: 'bash',
          input: {},
          output: 'ok',
          status: 'completed',
        },
      ],
    };

    const { container } = render(
      <>{renderChatMessageContentWithOptions(toolsOnly, { presentationMode: 'chat' })}</>,
    );

    expect(container.querySelector('.assistant-rich-content')).not.toBeNull();
    // 单项段不折叠（避免折叠头套折叠头）：工具卡自己就是一行。
    expect(container.querySelector('.execution-trace')).not.toBeNull();
    expect(container.querySelector('[class*="tool-call"]')).not.toBeNull();
  });

  it('「简洁」档下只有思考的消息渲染成一行「思考」', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const reasoningOnly: ChatMessage = {
      id: 'minimal-reasoning-only',
      role: 'assistant',
      content: '',
      parts: [{ id: 'reasoning-only-1', type: 'reasoning', text: '先想一下。' }],
      reasoningBlocksEndedFlags: [true],
    };

    const { container } = render(
      <>{renderChatMessageContentWithOptions(reasoningOnly, { presentationMode: 'chat' })}</>,
    );

    expect(container.querySelector('.assistant-rich-content')).not.toBeNull();
    // 单项段平铺 → 展开体里是「思考」这一行（run 层），点开才逐段铺正文。
    expect(container.querySelector('.execution-thought-run')).not.toBeNull();
    expect(container.querySelector('.execution-thought-run-header')?.textContent).toContain('思考');
  });

  it('「简洁」档下运行中的工具段保持折叠（不会执行中撑开、结算后折回导致页面跳动）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const runningTool: ChatMessage = {
      id: 'minimal-running-tool',
      role: 'assistant',
      content: '',
      parts: [
        { id: 'running-reasoning', type: 'reasoning', text: '' },
        {
          id: 'running-tool-1',
          type: 'tool',
          toolCallId: 'call-running-1',
          toolName: 'bash',
          input: { command: 'npm test' },
          status: 'running',
        },
      ],
    };

    render(
      <>
        {renderChatMessageContentWithOptions(runningTool, {
          presentationMode: 'chat',
          turnActive: true,
        })}
      </>,
    );

    const container = document.querySelector('.assistant-rich-content');
    expect(container).not.toBeNull();
    // 一行摘要 + 「进行中」标签；展开体不渲染（不会把页面撑开）。
    expect(container?.querySelector('.execution-trace-header')).not.toBeNull();
    expect(container?.querySelector('.execution-trace-body')).toBeNull();
    expect(container?.querySelector('.execution-trace-status')?.textContent).toContain('进行中');
    // 折叠头可交互：用户点开仍能看运行中的工具卡。
    const header = container?.querySelector<HTMLButtonElement>('.execution-trace-header');
    expect(header).not.toBeNull();
    expect(header?.getAttribute('aria-disabled')).toBeNull();
    if (header) fireEvent.click(header);
    expect(container?.querySelector('.execution-trace-body')).not.toBeNull();
  });

  it('「简洁」档下待审批的工具仍然渲染（不得把审批入口藏掉）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const pendingApproval: ChatMessage = {
      id: 'minimal-pending-approval',
      role: 'assistant',
      content: '',
      parts: [
        {
          id: 'pending-1',
          type: 'tool',
          toolCallId: 'call-pending-1',
          toolName: 'bash',
          input: { command: 'rm -rf build' },
          status: 'paused',
          pendingPermissionRequestId: 'req-pending-1',
        },
      ],
    };

    const { container } = render(
      <>{renderChatMessageContentWithOptions(pendingApproval, { presentationMode: 'chat' })}</>,
    );

    expect(container.querySelector('.assistant-rich-content')).not.toBeNull();
    // 卡片本体在，而不是只剩一个空壳。
    expect(container.querySelector('[class*="tool-call"]')).not.toBeNull();
  });

  it('「简洁」档下 status=failed（无 isError）的工具仍然渲染', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'minimal' });

    const failedTool: ChatMessage = {
      id: 'minimal-failed-tool',
      role: 'assistant',
      content: '',
      parts: [
        {
          id: 'failed-1',
          type: 'tool',
          toolCallId: 'call-failed-1',
          toolName: 'bash',
          input: { command: 'false' },
          output: 'command failed',
          status: 'failed',
        },
      ],
    };

    const { container } = render(
      <>{renderChatMessageContentWithOptions(failedTool, { presentationMode: 'chat' })}</>,
    );

    expect(container.querySelector('.assistant-rich-content')).not.toBeNull();
    expect(container.querySelector('[class*="tool-call"]')).not.toBeNull();
  });
});

describe('思考内容的折叠提示只有一层', () => {
  beforeEach(() => {
    useDisplayPreferencesStore.setState({ foldLongMessages: true });
  });

  /** 超过消息级折叠阈值（1500 字符），用于触发 CollapsibleAssistantContent。 */
  const longReasoningText = Array.from(
    { length: 80 },
    (_, index) => `思考行 ${index + 1}：这是一段足够长的推理内容，用于触发消息级折叠阈值。`,
  ).join('\n\n');

  function reasoningMessage(id: string): ChatMessage {
    return {
      id,
      role: 'assistant',
      content: '',
      parts: [{ id: `${id}-reasoning`, type: 'reasoning', text: longReasoningText }],
      reasoningBlocksEndedFlags: [true],
    };
  }

  it('长思考块内部不叠加消息级「展开全部」折叠（折叠态与展开态都不出现）', () => {
    // 本用例要覆盖「折叠态 → 展开态」两态，而文件级 `beforeEach` 的「完全不折叠」档
    // 会强制展开思考块（`AssistantReasoningBlock` 的 `expandByDefault`），起点就没有
    // 「展开」按钮。这里显式切回默认档，把两态都走一遍。
    useDisplayPreferencesStore.setState({ executionTraceMode: 'collapse-after-answer' });

    render(
      <>
        {renderChatMessageContentWithOptions(reasoningMessage('long-reasoning'), {
          presentationMode: 'chat',
        })}
      </>,
    );

    const block = document.querySelector('.assistant-reasoning-block');
    expect(block).not.toBeNull();
    // 折叠态：思考块自带 展开，内部不应有第二层折叠容器
    expect(block?.querySelector('.chat-markdown-fold-container')).toBeNull();
    expect(block?.textContent).not.toContain('展开全部');

    fireEvent.click(screen.getByText('展开'));

    // 展开态：思考块自带的 收起 是唯一折叠控件；消息级折叠不介入，
    // 高度只受思考块自己的展开上限（min(60vh, 480px) + 块内滚动）约束
    expect(block?.querySelector('.chat-markdown-fold-container')).toBeNull();
    expect(block?.textContent).not.toContain('展开全部');
    expect(screen.getByText('收起')).not.toBeNull();
  });

  it('关闭推理块显示时，长思考占位展开后同样只有一层折叠', () => {
    useDisplayPreferencesStore.setState({ showReasoningBlock: false });

    render(
      <>
        {renderChatMessageContentWithOptions(reasoningMessage('hidden-long-reasoning'), {
          presentationMode: 'chat',
        })}
      </>,
    );

    fireEvent.click(screen.getByRole('button', { name: '思考过程' }));

    const body = document.querySelector('.assistant-reasoning-body');
    expect(body).not.toBeNull();
    expect(body?.querySelector('.chat-markdown-fold-container')).toBeNull();
    expect(body?.textContent).not.toContain('展开全部');
  });

  it('关闭推理块显示时，长思考占位展开后与主思考块同高并块内滚动', () => {
    useDisplayPreferencesStore.setState({ showReasoningBlock: false });

    render(
      <>
        {renderChatMessageContentWithOptions(reasoningMessage('hidden-clamped-reasoning'), {
          presentationMode: 'chat',
        })}
      </>,
    );

    fireEvent.click(screen.getByRole('button', { name: '思考过程' }));

    const body = document.querySelector<HTMLElement>('.assistant-reasoning-body');
    expect(body).not.toBeNull();
    // 与主思考块展开态共用同一份窗口样式：高度上限一致、块内滚动（而不是无限撑高消息区）
    expect(body?.style.maxHeight).toBe('min(60vh, 480px)');
    expect(body?.style.overflow).toBe('auto');
    expect(body?.style.flexDirection).toBe('column-reverse');
  });

  it('思考块内部的长代码块不再自折叠（展开思考后只有思考块自己的高度上限）', async () => {
    // 同上一用例：需要从折叠态出发，才能验证「点击展开后」的行为。
    useDisplayPreferencesStore.setState({ executionTraceMode: 'collapse-after-answer' });

    const codeFence = [
      '```ts',
      ...Array.from({ length: 150 }, (_, index) => `const value${index} = ${index};`),
      '```',
    ].join('\n');
    const message: ChatMessage = {
      id: 'long-reasoning-with-code',
      role: 'assistant',
      content: '',
      parts: [
        {
          id: 'reasoning-code-1',
          type: 'reasoning',
          text: `先写一段代码。\n\n${codeFence}`,
        },
      ],
      reasoningBlocksEndedFlags: [true],
    };

    render(<>{renderChatMessageContentWithOptions(message, { presentationMode: 'chat' })}</>);

    const block = document.querySelector('.assistant-reasoning-block');
    expect(block).not.toBeNull();

    fireEvent.click(screen.getByText('展开'));

    // MarkdownMessageContent 在 ChatPageSections 里是 React.lazy：首帧是 Suspense
    // 兜底（裸文本），必须等真实 markdown 渲染出来再断言，否则会假阳性通过。
    await waitFor(() => {
      expect(block?.querySelector('.chat-markdown-code-block')).not.toBeNull();
    });

    // 思考块内部不再出现代码块自己的「展开全部 N 行」
    expect(block?.querySelector('[data-testid="chat-markdown-code-expand"]')).toBeNull();
    expect(block?.querySelector('.chat-markdown-code-block[data-collapsed="true"]')).toBeNull();
    expect(block?.textContent).not.toContain('展开全部');
  });

  it('同一条消息里的长正文仍保留消息级「展开全部」折叠（只对思考内容关闭）', () => {
    const longText = Array.from(
      { length: 80 },
      (_, index) => `正文段落 ${index + 1}：这是一段足够长的正文内容，用于触发消息级折叠阈值。`,
    ).join('\n\n');
    const message: ChatMessage = {
      id: 'long-text-body',
      role: 'assistant',
      content: '',
      parts: [
        { id: 'long-text-reasoning', type: 'reasoning', text: '先想一下正文怎么写。' },
        { id: 'long-text-1', type: 'text', text: longText },
      ],
      reasoningBlocksEndedFlags: [true],
    };

    render(<>{renderChatMessageContentWithOptions(message, { presentationMode: 'chat' })}</>);

    const foldContainers = [...document.querySelectorAll('.chat-markdown-fold-container')];
    expect(foldContainers).toHaveLength(1);
    // 唯一的折叠容器属于正文，不在思考块内部
    expect(foldContainers[0]?.closest('.assistant-reasoning-body')).toBeNull();
    expect(screen.getByText(/展开全部/)).not.toBeNull();
  });
});

function userMessageWithImages(content: Message['content']): ChatMessage {
  return { id: 'user-attached-images', role: 'user', content: '看下这几张图', rawContent: content };
}

function getThumbnail(index: number): HTMLButtonElement {
  const thumbnail = screen.getAllByTitle('点击放大查看')[index];
  if (!(thumbnail instanceof HTMLButtonElement)) throw new Error('附件缩略图未渲染');
  return thumbnail;
}

function getLightboxImage(): HTMLImageElement {
  const image = document.querySelector<HTMLImageElement>('.image-lightbox__image');
  if (!image) throw new Error('查看器图片未渲染');
  return image;
}

function getLightboxButton(name: string): HTMLButtonElement {
  const button = screen.getByRole('button', { name });
  if (!(button instanceof HTMLButtonElement)) throw new Error(`查看器按钮未渲染：${name}`);
  return button;
}

describe('用户附件图集查看器', () => {
  it('多图时可左右切换并同步图集索引', () => {
    render(
      <>
        {renderChatMessageContentWithOptions(
          userMessageWithImages([
            { type: 'input_image', imageUrl: '/attachments/a.png', fileName: 'a.png' },
            { type: 'input_image', imageUrl: '/attachments/b.png', fileName: 'b.png' },
            { type: 'input_image', imageUrl: '/attachments/c.png', fileName: 'c.png' },
          ]),
          { presentationMode: 'chat' },
        )}
      </>,
    );

    fireEvent.click(getThumbnail(0));
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/a.png');
    expect(screen.getByText('1 / 3')).toBeTruthy();
    expect(getLightboxButton('上一张').disabled).toBe(true);

    fireEvent.click(getLightboxButton('下一张'));
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/b.png');
    expect(screen.getByText('2 / 3')).toBeTruthy();

    fireEvent.click(getLightboxButton('下一张'));
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/c.png');
    expect(screen.getByText('3 / 3')).toBeTruthy();
    expect(getLightboxButton('下一张').disabled).toBe(true);

    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/b.png');
    expect(screen.getByText('2 / 3')).toBeTruthy();
  });

  it('单图时不渲染切换按钮，行为与旧版一致', () => {
    render(
      <>
        {renderChatMessageContentWithOptions(
          userMessageWithImages([
            { type: 'input_image', imageUrl: '/attachments/only.png', fileName: 'only.png' },
          ]),
          { presentationMode: 'chat' },
        )}
      </>,
    );

    fireEvent.click(getThumbnail(0));
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/only.png');
    expect(screen.queryByRole('button', { name: '上一张' })).toBeNull();
    expect(screen.queryByRole('button', { name: '下一张' })).toBeNull();
    expect(document.querySelector('.image-lightbox__counter')).toBeNull();
  });

  it('没有 imageUrl 的附件不进入图集，索引按可预览图片重排', () => {
    render(
      <>
        {renderChatMessageContentWithOptions(
          userMessageWithImages([
            { type: 'input_image', artifactId: 'artifact-without-url' },
            { type: 'input_image', imageUrl: '/attachments/b.png', fileName: 'b.png' },
            { type: 'input_image', imageUrl: '/attachments/c.png', fileName: 'c.png' },
          ]),
          { presentationMode: 'chat' },
        )}
      </>,
    );

    expect(screen.getAllByTitle('点击放大查看')).toHaveLength(2);

    // 第二个缩略图对应图集位置 1（而不是 images 下标 2）
    fireEvent.click(getThumbnail(1));
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/c.png');
    expect(screen.getByText('2 / 2')).toBeTruthy();

    fireEvent.click(getLightboxButton('上一张'));
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/b.png');
    expect(screen.getByText('1 / 2')).toBeTruthy();
  });
});

const INTERACTIVE_SELECTOR =
  'button, a[href], input, select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])';

describe('用户附件文件名控件可访问性', () => {
  const FILE_NAME_BUTTON_NAME = '放大查看 a.png';

  function renderTwoImages() {
    render(
      <>
        {renderChatMessageContentWithOptions(
          userMessageWithImages([
            { type: 'input_image', imageUrl: '/attachments/a.png', fileName: 'a.png' },
            { type: 'input_image', imageUrl: '/attachments/b.png', fileName: 'b.png' },
          ]),
          { presentationMode: 'chat' },
        )}
      </>,
    );
  }

  it('文件名是原生按钮：可 Tab 聚焦、带 aria-label，且不与其它交互元素嵌套', () => {
    renderTwoImages();

    const fileNameButton = screen.getByRole('button', { name: FILE_NAME_BUTTON_NAME });
    expect(fileNameButton.tagName).toBe('BUTTON');
    expect(fileNameButton.getAttribute('type')).toBe('button');
    expect(fileNameButton.getAttribute('aria-label')).toBe(FILE_NAME_BUTTON_NAME);
    expect(fileNameButton.tabIndex).toBe(0);
    // 内联样式会压过伪类，交互态必须全部落在 CSS class 上。
    expect(fileNameButton.getAttribute('style')).toBeNull();

    fileNameButton.focus();
    expect(document.activeElement).toBe(fileNameButton);

    const interactiveNodes = Array.from(
      document.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR),
    );
    expect(interactiveNodes.length).toBeGreaterThan(0);
    for (const node of interactiveNodes) {
      expect(node.querySelector(INTERACTIVE_SELECTOR)).toBeNull();
    }
  });

  it('聚焦后 Enter / Space 与鼠标点击走同一激活路径，且按附件索引打开对应图片', () => {
    renderTwoImages();

    const fileNameButton = screen.getByRole('button', { name: FILE_NAME_BUTTON_NAME });
    fileNameButton.focus();
    expect(document.activeElement).toBe(fileNameButton);

    // 原生 <button> 的 Enter / Space 由浏览器合成 click，无需手写 onKeyDown；
    // jsdom 不实现该键盘合成，这里按「聚焦 → 按键 → 合成 click」的浏览器链路验证，
    // 与「放大查看」缩略图按钮用同一套断言口径。
    fireEvent.keyDown(fileNameButton, { key: 'Enter' });
    fireEvent.keyUp(fileNameButton, { key: 'Enter' });
    fireEvent.click(fileNameButton);
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/a.png');

    fireEvent.keyDown(fileNameButton, { key: ' ' });
    fireEvent.keyUp(fileNameButton, { key: ' ' });
    fireEvent.click(fileNameButton);
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/a.png');

    fireEvent.click(screen.getByRole('button', { name: '放大查看 b.png' }));
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/b.png');
  });

  it('无图源的附件文件名退化为纯文本标签，不产生多余可聚焦控件', () => {
    render(
      <>
        {renderChatMessageContentWithOptions(
          userMessageWithImages([{ type: 'input_image', artifactId: 'artifact-without-url' }]),
          { presentationMode: 'chat' },
        )}
      </>,
    );

    expect(screen.queryByRole('button')).toBeNull();

    const staticLabel = document.querySelector<HTMLElement>('.chat-attachment-file-name--static');
    expect(staticLabel?.tagName).toBe('SPAN');
    expect(staticLabel?.textContent).toBe('图片 1');
    expect(staticLabel?.getAttribute('tabindex')).toBeNull();
  });
});

/** token 断言只看实际声明，避免注释里提到的 token 名干扰 `not.toContain`。 */
function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

function readWebSource(relativePath: string): string {
  // vitest 的 root / cwd 是 apps/web（vitest.config.ts 所在目录）。
  return readFileSync(path.resolve(process.cwd(), relativePath), 'utf8');
}

describe('附件缩略图 hover 放大徽标主题 token 使用', () => {
  const cssSource = stripCssComments(
    readWebSource('src/components/chat/session/ChatPageSections.css'),
  );

  it('徽标使用中性浮层 token，禁止 accent 填充文字色与深色硬编码底色', () => {
    // --fg-on-accent 在暗色主题下是近黑色，只允许出现在 accent 实色填充之上。
    expect(cssSource).not.toContain('--fg-on-accent');
    // 历史 bug：徽标曾是 rgba(0,0,0,0.55) 深底 + --fg-on-accent 深字，暗色主题下不可见。
    expect(cssSource).not.toContain('rgba(0,0,0,0.55)');

    expect(cssSource).toContain('background: var(--bg-elevated)');
    expect(cssSource).toContain('color: var(--fg-strong)');
    expect(cssSource).toContain('border: 1px solid var(--border-emphasis)');
  });

  it('tsx 附件图集不再内联徽标颜色，改为渲染 token 化 class', () => {
    // 图集已按 `AGENTS.md` 的单文件行数规则从 `ChatPageSections.tsx` 抽到独立模块
    // （主文件当时 1462 行，落在 1300–1500 预警区间），因此这里改指向新文件。
    // 断言意图不变：徽标必须走 token 化 class，不得内联颜色、不得用 accent 填充文字色。
    const tsxSource = readWebSource('src/components/chat/session/message-media-attachments.tsx');
    const galleryStart = tsxSource.indexOf('function UserAttachedImagesGallery');
    const galleryEnd = tsxSource.indexOf('export function renderMessageMediaAttachments');
    expect(galleryStart).toBeGreaterThanOrEqual(0);
    expect(galleryEnd).toBeGreaterThan(galleryStart);

    const gallerySource = stripCssComments(tsxSource.slice(galleryStart, galleryEnd));
    expect(gallerySource).not.toContain('--fg-on-accent');
    expect(gallerySource).not.toContain('rgba(0,0,0,0.55)');
    expect(gallerySource).toContain('chat-attachment-thumbnail__zoom-badge');
  });

  it('渲染出的放大徽标 style 属性为空，样式全部走 class', () => {
    render(
      <>
        {renderChatMessageContentWithOptions(
          userMessageWithImages([
            { type: 'input_image', imageUrl: '/attachments/a.png', fileName: 'a.png' },
          ]),
          { presentationMode: 'chat' },
        )}
      </>,
    );

    const badge = document.querySelector('.chat-attachment-thumbnail__zoom-badge');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute('style')).toBeNull();
  });
});

describe('附件文件名控件交互态主题 token 使用', () => {
  const cssSource = stripCssComments(
    readWebSource('src/components/chat/session/ChatPageSections.css'),
  );

  it('覆盖 hover / active / focus-visible，禁止硬编码色值与 accent 实色填充文字色', () => {
    expect(cssSource).not.toContain('--fg-on-accent');
    expect(cssSource).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    expect(cssSource).not.toMatch(/rgba?\(/);

    expect(cssSource).toContain('.chat-attachment-file-name {');
    expect(cssSource).toContain('button.chat-attachment-file-name:hover');
    expect(cssSource).toContain('button.chat-attachment-file-name:active');
    expect(cssSource).toContain('button.chat-attachment-file-name:focus-visible');
    expect(cssSource).toContain('outline: 2px solid var(--accent)');
    expect(cssSource).toContain('box-shadow: 0 0 0 4px var(--accent-subtle)');
    expect(cssSource).toContain('color: var(--fg-muted)');
    expect(cssSource).toContain('.chat-attachment-file-name--static');
  });
});

describe('附件图集自适应布局', () => {
  function imagesOf(count: number): Message['content'] {
    return Array.from({ length: count }, (_, index) => ({
      type: 'input_image' as const,
      imageUrl: `/attachments/${index}.png`,
      fileName: `img-${index}.png`,
    }));
  }

  function renderWithImages(count: number) {
    render(
      <>
        {renderChatMessageContentWithOptions(userMessageWithImages(imagesOf(count)), {
          presentationMode: 'chat',
        })}
      </>,
    );
  }

  it('列数按图片数量决定：1 张单栏、2–4 张两列、5 张以上三列', () => {
    const cases: ReadonlyArray<readonly [number, string]> = [
      [1, '1'],
      [2, '2'],
      [3, '2'],
      [4, '2'],
      [5, '3'],
      [9, '3'],
    ];

    for (const [count, columns] of cases) {
      cleanup();
      renderWithImages(count);
      expect(document.querySelector('.chat-gallery')?.getAttribute('data-columns')).toBe(columns);
    }
  });

  it('单图容器标记 data-count=1（对应 CSS 的 contain 完整显示）', () => {
    renderWithImages(1);
    const gallery = document.querySelector('.chat-gallery');
    expect(gallery?.getAttribute('data-count')).toBe('1');
    expect(gallery?.getAttribute('data-columns')).toBe('1');
    expect(gallery?.getAttribute('data-lead-span')).toBe('false');
  });

  it('超过 9 张折叠为前 8 张 + 溢出数量入口', () => {
    renderWithImages(12);

    expect(screen.getAllByTitle('点击放大查看')).toHaveLength(8);
    expect(document.querySelector('.chat-gallery__more')?.textContent).toBe('+4');
    // 折叠入口用独立 aria-label，避免与缩略图的可见名称混淆
    expect(screen.getByRole('button', { name: '查看全部 12 张图片' })).toBeTruthy();
  });

  it('折叠入口仍可打开灯箱并翻到被折叠的图片', () => {
    renderWithImages(12);

    fireEvent.click(screen.getByRole('button', { name: '查看全部 12 张图片' }));
    // 折叠入口定位到最后一个可见格子（第 8 张），被折叠的图片可从灯箱继续翻到
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/7.png');
    expect(screen.getByText('8 / 12')).toBeTruthy();

    fireEvent.click(getLightboxButton('下一张'));
    expect(getLightboxImage().getAttribute('src')).toBe('/attachments/8.png');
    expect(screen.getByText('9 / 12')).toBeTruthy();
  });

  it('每个可预览附件都有一个同级下载按钮，且不与缩略图按钮嵌套', () => {
    renderWithImages(3);

    const downloads = screen.getAllByRole('button', { name: /^下载 / });
    expect(downloads).toHaveLength(3);
    for (const node of downloads) {
      expect(node.querySelector(INTERACTIVE_SELECTOR)).toBeNull();
      // 必须与缩略图按钮同级：嵌套 <button> 是非法 HTML，也会让点击语义二义
      expect(node.closest('.chat-gallery__thumb')).toBeNull();
    }
  });

  it('无图源附件既不渲染缩略图也不渲染下载按钮', () => {
    render(
      <>
        {renderChatMessageContentWithOptions(
          userMessageWithImages([{ type: 'input_image', artifactId: 'artifact-without-url' }]),
          { presentationMode: 'chat' },
        )}
      </>,
    );

    expect(document.querySelector('.chat-gallery__thumb')).toBeNull();
    expect(document.querySelector('.chat-gallery__download')).toBeNull();
    expect(document.querySelector('.chat-gallery__placeholder')?.textContent).toBe('图片已附加');
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('消息内文件卡片（非图片附件）', () => {
  /** 真实形态：用户正文 + 空行 + `[附件]` 段（由 appendAttachmentSummary 追加）。 */
  const ATTACHMENT_MESSAGE = [
    '帮我看看这几个文件',
    '',
    '[附件]',
    '- report.pdf (artifact:3f2a1b4c-9d8e-4f6a-b1c2-de34567890ab)',
    '内容摘录:',
    '这是文件内容预览',
    '- notes.txt (artifact:aaaaaaaa-1111-2222-3333-444444444444)',
  ].join('\n');

  function userMessageWithContent(content: string): ChatMessage {
    return {
      id: 'user-file-cards',
      role: 'user',
      content,
      rawContent: [{ type: 'text', text: content }],
    };
  }

  function renderMessage(content: string) {
    render(
      <>
        {renderChatMessageContentWithOptions(userMessageWithContent(content), {
          presentationMode: 'chat',
        })}
      </>,
    );
  }

  it('把 [附件] 段还原为文件卡片，并把该段从正文里剥离', () => {
    renderMessage(ATTACHMENT_MESSAGE);

    expect(document.querySelectorAll('.media-file-card')).toHaveLength(2);
    expect(screen.getByText('report.pdf')).toBeTruthy();
    expect(screen.getByText('notes.txt')).toBeTruthy();

    // 正文只剩用户输入：段标题、摘录块、artifactId 都不再显示第二遍
    expect(screen.getByText('帮我看看这几个文件')).toBeTruthy();
    expect(screen.queryByText('[附件]')).toBeNull();
    expect(screen.queryByText(/内容摘录/)).toBeNull();
    expect(screen.queryByText(/artifact:/)).toBeNull();
  });

  it('每张卡片带类型徽章与可访问的下载按钮', () => {
    renderMessage(ATTACHMENT_MESSAGE);

    expect(screen.getByText('PDF')).toBeTruthy();
    expect(screen.getByText('TXT')).toBeTruthy();
    expect(screen.getByRole('button', { name: '下载 report.pdf' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '下载 notes.txt' })).toBeTruthy();
  });

  it('只有 [附件] 段、没有正文时同样渲染卡片', () => {
    renderMessage(['[附件]', '- only.pdf (artifact:abc-123)'].join('\n'));

    expect(document.querySelectorAll('.media-file-card')).toHaveLength(1);
    expect(screen.getByText('only.pdf')).toBeTruthy();
  });

  it('核心防线：正文里形如引用但不在 [附件] 段内时，原样显示且不产生卡片', () => {
    renderMessage(
      ['粘贴的日志：', '- fake.pdf (artifact:deadbeef-0000-0000-0000-000000000000)'].join('\n'),
    );

    expect(document.querySelector('.media-file-card')).toBeNull();
    expect(screen.getByText(/fake\.pdf/)).toBeTruthy();
  });

  it('没有附件段的消息不产生卡片，也不被额外包裹', () => {
    renderMessage('就是一段普通消息');

    expect(document.querySelector('.media-file-card')).toBeNull();
    expect(screen.getByText('就是一段普通消息')).toBeTruthy();
  });

  it('把会话 id 透传给卡片：磁盘型附件按会话取流，漏传会静默失效', () => {
    render(
      <>
        {renderChatMessageContentWithOptions(userMessageWithContent(ATTACHMENT_MESSAGE), {
          presentationMode: 'chat',
          sessionId: 'ses-42',
        })}
      </>,
    );

    expect(document.querySelectorAll('.media-file-card')).toHaveLength(2);
    // 非音视频时第二参恒为 undefined，所以第一参就是 options.sessionId —— 断言它即可
    // 证明透传链路成立（有人删掉 sessionId={options?.sessionId} 时本用例失败）。
    expect(useSessionArtifactBlobMock).toHaveBeenCalledWith('ses-42', undefined);
  });

  it('未提供 sessionId 时仍渲染卡片，但取流 hook 收到 undefined（按预期降级）', () => {
    renderMessage(ATTACHMENT_MESSAGE);

    expect(document.querySelectorAll('.media-file-card')).toHaveLength(2);
    expect(useSessionArtifactBlobMock).toHaveBeenCalledWith(undefined, undefined);
  });
});
