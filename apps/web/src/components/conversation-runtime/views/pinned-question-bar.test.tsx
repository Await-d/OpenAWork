// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatPinnedQuestionBar } from './pinned-question-bar.js';

afterEach(() => {
  cleanup();
});

const TWO_TURNS = [
  { id: 'q1', text: '先看一眼现状' },
  { id: 'q2', text: '把接口补齐' },
];

function bar(props: Partial<Parameters<typeof ChatPinnedQuestionBar>[0]> = {}) {
  const onJumpToTurn = vi.fn();
  const view = render(
    <ChatPinnedQuestionBar
      turns={TWO_TURNS}
      activeIndex={1}
      onJumpToTurn={onJumpToTurn}
      {...props}
    />,
  );
  return { onJumpToTurn, view, root: view.getByTestId('chat-pinned-question') };
}

describe('ChatPinnedQuestionBar', () => {
  it('activeIndex 为 -1 时收起（data-active=false + aria-hidden）', () => {
    const { root, view } = bar({ activeIndex: -1 });

    expect(root.getAttribute('data-active')).toBe('false');
    expect(root.getAttribute('aria-hidden')).toBe('true');
    // 收起态不得残留上一条提问的文本，否则淡出动画里会闪一帧别人的内容
    expect(view.getByTitle('回到这条提问').textContent).toBe('');
  });

  it('激活时显示当前提问摘要，点击摘要回跳当前轮', () => {
    const { root, view, onJumpToTurn } = bar();

    expect(root.getAttribute('data-active')).toBe('true');
    expect(root.getAttribute('aria-hidden')).toBe('false');
    fireEvent.click(view.getByTitle('回到这条提问'));

    expect(onJumpToTurn).toHaveBeenCalledWith(1);
  });

  it('多条提问时显示轮次号，↓ 跳到下一条', () => {
    const { view, onJumpToTurn } = bar({ activeIndex: 0 });

    // 轮次号是给人看的 1 基计数
    expect(view.container.querySelector('.chat-pinned-question__turn')?.textContent).toBe('#1');
    fireEvent.click(view.getByLabelText('下一条提问'));

    expect(onJumpToTurn.mock.calls).toEqual([[1]]);
  });

  it('只有一条提问时不渲染轮次号与上下跳（无效控件）', () => {
    const { view } = bar({ turns: [TWO_TURNS[0]!], activeIndex: 0 });

    expect(view.container.querySelector('.chat-pinned-question__turn')).toBeNull();
    expect(view.queryByLabelText('上一条提问')).toBeNull();
    expect(view.queryByLabelText('下一条提问')).toBeNull();
  });

  it('首条时 ↑ 禁用、末条时 ↓ 禁用', () => {
    const first = bar({ activeIndex: 0 });
    expect((first.view.getByLabelText('上一条提问') as HTMLButtonElement).disabled).toBe(true);
    expect((first.view.getByLabelText('下一条提问') as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    const last = bar({ activeIndex: TWO_TURNS.length - 1 });
    expect((last.view.getByLabelText('下一条提问') as HTMLButtonElement).disabled).toBe(true);
  });

  it('摘要为空白的轮次不激活（不渲染一条只有框架的浮层）', () => {
    const { root } = bar({ turns: [{ id: 'q1', text: '   ' }, TWO_TURNS[1]!], activeIndex: 0 });

    expect(root.getAttribute('data-active')).toBe('false');
  });
});

describe('ChatPinnedQuestionBar · 台账序号与翻页', () => {
  it('有条目 ordinal 时显示真实轮次号，而不是窗口内序号', () => {
    const { view } = bar({
      turns: [
        { id: 'q7', text: '第七问', ordinal: 7 },
        { id: 'q8', text: '第八问', ordinal: 8 },
      ],
      activeIndex: 1,
    });

    // 窗口内它是第 2 条，但真实轮次号是 #8
    expect(view.container.querySelector('.chat-pinned-question__turn')?.textContent).toBe('#8');
  });

  it('还有更早轮次时首条的 ↑ 可点，点击触发载入更早而不是跳转', () => {
    const onJumpToTurn = vi.fn();
    const onLoadOlder = vi.fn();
    const { view } = bar({
      turns: [{ id: 'q9', text: '第九问', ordinal: 9 }],
      activeIndex: 0,
      hasOlder: true,
      onLoadOlder,
    });

    const up = view.getByLabelText('载入更早提问') as HTMLButtonElement;
    expect(up.disabled).toBe(false);

    fireEvent.click(up);

    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    expect(onJumpToTurn).not.toHaveBeenCalled();
  });

  it('没有更早轮次时首条的 ↑ 仍禁用，标签回到「上一条提问」', () => {
    const { view } = bar({ activeIndex: 1 });

    const up = view.getByLabelText('上一条提问') as HTMLButtonElement;
    expect(up.disabled).toBe(false);
    cleanup();

    const first = bar({ activeIndex: 0 });
    expect((first.view.getByLabelText('上一条提问') as HTMLButtonElement).disabled).toBe(true);
  });
});
