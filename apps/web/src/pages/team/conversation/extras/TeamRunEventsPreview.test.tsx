// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '@openAwork/shared';
import { TeamRunEventsPreview } from './TeamRunEventsPreview.js';

afterEach(() => {
  cleanup();
});

const SAMPLE_EVENTS: RunEvent[] = [
  { type: 'text_delta', delta: '先梳理一下当前进展' },
  { type: 'tool_result', toolCallId: 'tool-1', toolName: 'bash', output: 'ok', isError: false },
];

const NO_ITEM_EVENTS: RunEvent[] = [{ type: 'thinking_start' }];

describe('TeamRunEventsPreview', () => {
  it('事件为空时不渲染任何内容', () => {
    const { container } = render(<TeamRunEventsPreview runEvents={[]} />);

    expect(container.firstChild).toBeNull();
    expect(screen.queryByText('过程时间线')).toBeNull();
  });

  it('事件不产生条目时不渲染任何内容', () => {
    const { container } = render(<TeamRunEventsPreview runEvents={NO_ITEM_EVENTS} />);

    expect(container.firstChild).toBeNull();
  });

  it('默认折叠：渲染标题、计数、最新条目标题与详情预览，不渲染历史条目', () => {
    render(<TeamRunEventsPreview runEvents={SAMPLE_EVENTS} />);

    expect(screen.getByText('过程时间线')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText('工具结果 · bash')).toBeTruthy();
    // 折叠态直接展示最新一条的详情，避免只剩「分析过程」这类无信息量的分类标题
    expect(screen.getByText('已返回 bash 执行结果')).toBeTruthy();
    expect(screen.queryByText('文本生成')).toBeNull();
    expect(screen.queryByText('先梳理一下当前进展')).toBeNull();

    const toggle = screen.getByLabelText('展开过程时间线');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('展开');
  });

  it('团队内置指令显示层级 / 动作与可读摘要，而不是裸英文工具名', () => {
    const events: RunEvent[] = [
      {
        type: 'tool_call_delta',
        toolCallId: 'team-1',
        toolName: 'reply_direct',
        inputDelta: '{"text":"你好，这是直接回复"}',
      },
      {
        type: 'tool_result',
        toolCallId: 'team-1',
        toolName: 'reply_direct',
        output: '已直接回复用户。',
        isError: false,
      },
    ];
    render(<TeamRunEventsPreview runEvents={events} />);

    expect(screen.getByText('工具结果 · 直接回复')).toBeTruthy();
    expect(screen.getByText('已返回直接回复结果')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('展开过程时间线'));
    expect(screen.getByText('工具调用 · 接待层 · 直接回复')).toBeTruthy();
    expect(screen.getByText('你好，这是直接回复')).toBeTruthy();
    expect(screen.getByText('已返回直接回复结果')).toBeTruthy();
    expect(screen.queryByText(/工具调用 · reply_direct/)).toBeNull();
  });

  it('点击切换按钮后渲染时间线条目，再次点击恢复折叠', () => {
    render(<TeamRunEventsPreview runEvents={SAMPLE_EVENTS} />);

    fireEvent.click(screen.getByLabelText('展开过程时间线'));

    const expandedToggle = screen.getByLabelText('收起过程时间线');
    expect(expandedToggle.getAttribute('aria-expanded')).toBe('true');
    expect(expandedToggle.textContent).toBe('收起');
    expect(screen.getByText('文本生成')).toBeTruthy();
    expect(screen.getByText('先梳理一下当前进展')).toBeTruthy();
    expect(screen.getByText('已返回 bash 执行结果')).toBeTruthy();
    expect(screen.getByText('最新')).toBeTruthy();
    expect(screen.getByText('文本 1')).toBeTruthy();
    expect(screen.getByText('工具 1')).toBeTruthy();
    expect(document.querySelectorAll('.team-run-timeline__item')).toHaveLength(2);

    fireEvent.click(expandedToggle);

    expect(screen.getByLabelText('展开过程时间线').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('文本生成')).toBeNull();
    expect(screen.queryByText('先梳理一下当前进展')).toBeNull();
    // 折叠后历史条目收起，但最新一条详情仍作为预览保留
    expect(screen.getByText('已返回 bash 执行结果')).toBeTruthy();
    expect(screen.queryByText('最新')).toBeNull();
  });

  it('展开后为带 occurredAt 的条目展示时间，缺失时间时不伪造时间', () => {
    const occurredAt = new Date(2026, 5, 6, 9, 8, 7).getTime();
    const events: RunEvent[] = [
      { type: 'text_delta', delta: '先梳理一下当前进展', occurredAt },
      { type: 'tool_result', toolCallId: 'tool-1', toolName: 'bash', output: 'ok', isError: false },
    ];
    render(<TeamRunEventsPreview runEvents={events} />);

    fireEvent.click(screen.getByLabelText('展开过程时间线'));

    expect(screen.getByText('09:08:07')).toBeTruthy();
    expect(document.querySelectorAll('.team-run-timeline__time')).toHaveLength(1);
  });

  it('计数展示合并后的总条数，展开列表只保留最近 8 条', () => {
    const events: RunEvent[] = Array.from({ length: 10 }, (_, index) => ({
      type: 'tool_result',
      toolCallId: `tool-${index}`,
      toolName: 'bash',
      output: 'ok',
      isError: false,
    }));
    render(<TeamRunEventsPreview runEvents={events} />);

    expect(screen.getByText('10')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('展开过程时间线'));
    expect(document.querySelectorAll('.team-run-timeline__item')).toHaveLength(8);
    expect(screen.getByText('仅展示最近 8 条，共 10 条过程事件')).toBeTruthy();
  });
});
