import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatComposerQueue } from './ChatComposerQueue.js';

afterEach(cleanup);

it('队首超限显示可访问暂停提示，保留恢复和移除操作，上限提升或移除后消失', () => {
  const restore = vi.fn();
  const remove = vi.fn();
  const item = { id: 'head', label: '待发正文', exceedsMessageLimit: true };
  const props = { onRestoreQueuedMessage: restore, onRemoveQueuedMessage: remove };
  const view = render(<ChatComposerQueue {...props} queuedMessages={[item]} />);
  expect(view.getByRole('alert').textContent).toBe(
    '队首消息超过最大可发送字符数，队列已暂停。请恢复编辑或移除该消息。',
  );
  fireEvent.click(view.getByLabelText('恢复到输入框'));
  fireEvent.click(view.getByLabelText('移出队列'));
  expect(restore).toHaveBeenCalledWith('head');
  expect(remove).toHaveBeenCalledWith('head');
  view.rerender(
    <ChatComposerQueue {...props} queuedMessages={[{ ...item, exceedsMessageLimit: false }]} />,
  );
  expect(view.queryByRole('alert')).toBeNull();
  view.rerender(<ChatComposerQueue {...props} queuedMessages={[]} />);
  expect(view.queryByRole('alert')).toBeNull();
});

it('折叠头显示队列条数，点击可收起与展开', () => {
  const view = render(
    <ChatComposerQueue
      queuedMessages={[
        { id: 'a', label: '第一条' },
        { id: 'b', label: '第二条' },
      ]}
      onRemoveQueuedMessage={() => undefined}
    />,
  );

  // 折叠头是收起态下唯一的 button；行内操作按钮只在展开时出现。
  const toggle = view.getByRole('button', { name: '队列 (2)' });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(view.getByText('第一条')).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  // 收起只保留折叠头：列表整体从 DOM 移除，不给屏幕阅读器念一堆隐藏行。
  expect(view.queryByText('第一条')).toBeNull();

  fireEvent.click(toggle);
  expect(view.getByText('第一条')).toBeTruthy();
});

it('「立刻发送」只在未进入 steering 时出现，且点击回调携带条目 id', () => {
  const steer = vi.fn();
  const view = render(
    <ChatComposerQueue
      queuedMessages={[
        { id: 'queued-1', label: '排队中' },
        { deliveryMode: 'steering', id: 'steering-1', label: '已插队' },
      ]}
      onRemoveQueuedMessage={() => undefined}
      onSteerQueuedMessage={steer}
    />,
  );

  // 两条都在，但只有排队那条有「立刻发送」入口。
  expect(view.getAllByLabelText('立刻发送')).toHaveLength(1);
  expect(view.getByText('下一步发送')).toBeTruthy();

  fireEvent.click(view.getByLabelText('立刻发送'));
  expect(steer).toHaveBeenCalledWith('queued-1');
});

it('会话等待审批 / 回答时按钮仍在，但点击不触发回调且 aria-disabled', () => {
  // 「点了没反应」和「明确告诉你为什么不能点」是两种体验：这里锁定后者。
  const steer = vi.fn();
  const view = render(
    <ChatComposerQueue
      queuedMessages={[{ id: 'a', label: '排队中' }]}
      onRemoveQueuedMessage={() => undefined}
      onSteerQueuedMessage={steer}
      steerDisabledHint="会话正在等待你的审批 / 回答，处理完后会在下一个步骤发出"
    />,
  );

  const button = view.getByLabelText('立刻发送');
  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect(button.getAttribute('title')).toContain('等待你的审批');
  // 用 aria-disabled 而非 disabled：真 disabled 在部分浏览器不触发 hover，提示就看不到了。
  expect((button as HTMLButtonElement).disabled).toBe(false);

  fireEvent.click(button);
  expect(steer).not.toHaveBeenCalled();
});

it('上移 / 下移在队首队尾外可用，点击回调携带条目 id 与方向', () => {
  const move = vi.fn();
  const view = render(
    <ChatComposerQueue
      queuedMessages={[
        { id: 'a', label: '第一条' },
        { id: 'b', label: '第二条' },
      ]}
      onMoveQueuedMessage={move}
      onRemoveQueuedMessage={() => undefined}
    />,
  );

  const ups = view.getAllByLabelText('上移一位');
  const downs = view.getAllByLabelText('下移一位');
  expect(ups).toHaveLength(2);
  expect(downs).toHaveLength(2);

  // 队首不可上移、队尾不可下移：按钮仍在（保留 hover 提示），但 aria-disabled 且吞点击。
  expect(ups[0]?.getAttribute('aria-disabled')).toBe('true');
  expect((ups[0] as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(ups[0] as HTMLElement);
  expect(downs[1]?.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(downs[1] as HTMLElement);
  expect(move).not.toHaveBeenCalled();

  fireEvent.click(ups[1] as HTMLElement);
  expect(move).toHaveBeenCalledWith('b', 'up');
  fireEvent.click(downs[0] as HTMLElement);
  expect(move).toHaveBeenCalledWith('a', 'down');
});

it('单条队列不渲染移位操作（无「一位」可移）', () => {
  const view = render(
    <ChatComposerQueue
      queuedMessages={[{ id: 'only', label: '唯一一条' }]}
      onMoveQueuedMessage={() => undefined}
      onRemoveQueuedMessage={() => undefined}
    />,
  );

  expect(view.queryByLabelText('上移一位')).toBeNull();
  expect(view.queryByLabelText('下移一位')).toBeNull();
});

it('未注入移位回调时不渲染（team 端等未接入的宿主）', () => {
  const view = render(
    <ChatComposerQueue
      queuedMessages={[
        { id: 'a', label: '第一条' },
        { id: 'b', label: '第二条' },
      ]}
      onRemoveQueuedMessage={() => undefined}
    />,
  );

  expect(view.queryByLabelText('上移一位')).toBeNull();
});

it('未注入立刻发送回调时不渲染该操作（team 端等纯排队宿主）', () => {
  const view = render(
    <ChatComposerQueue
      queuedMessages={[{ id: 'a', label: '第一条' }]}
      onRemoveQueuedMessage={() => undefined}
    />,
  );

  expect(view.queryByLabelText('立刻发送')).toBeNull();
});
