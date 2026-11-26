import type { DispatchAttempt, DispatchDetail, DispatchItem } from '@openAwork/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { DispatchEntry } from './dispatch-entry.js';
import { DispatchDraftEditor } from './dispatch-draft-forms.js';

/**
 * 本文件没有开启 globals，RTL 的自动 cleanup 不会生效——不显式清理时，
 * 前一个用例渲染的 DOM 会留在 document 上，`getByRole` 因此报「匹配到多个元素」。
 * 这不是组件重复渲染，是测试隔离问题。
 */
afterEach(() => {
  cleanup();
});

const draft: DispatchDetail = {
  id: 'batch',
  title: '会议纪要',
  status: 'draft',
  revision: 2,
  request: '总结',
  excerpt: '',
  total: 1,
  succeeded: 0,
  updatedAt: 0,
  selection: { providerId: 'provider', modelId: 'model' },
  draftItems: [{ title: '摘要', objective: '提炼要点', acceptance: '列出三点', role: 'summarize' }],
  items: [],
};

function attempt(overrides: Partial<DispatchAttempt> = {}): DispatchAttempt {
  return {
    id: 'attempt-1',
    number: 1,
    threadId: 'thread',
    kind: 'initial',
    status: 'succeeded',
    question: null,
    result: '旧结果',
    error: null,
    stopRequested: false,
    createdAt: 0,
    finishedAt: 1,
    ...overrides,
  };
}

function item(attempts: DispatchAttempt[], overrides: Partial<DispatchItem> = {}): DispatchItem {
  return {
    id: 'item-1',
    title: '摘要',
    objective: '提炼要点',
    acceptance: '列出三点',
    role: 'summarize',
    hasEarlierAttempts: false,
    attempts,
    ...overrides,
  };
}

function detailWith(items: DispatchItem[]): DispatchDetail {
  return { ...draft, status: 'succeeded', total: items.length, succeeded: 1, items };
}

/** `DispatchEntry` 通过 `Link` 连回原会话，必须放在 Router 里。 */
function renderEntry(ui: React.ReactNode) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

it('saves edits without enqueueing, then explicitly confirms the saved revision', async () => {
  const updated = { ...draft, revision: 3, title: '更新后的标题' };
  const save = vi.fn().mockResolvedValue(updated);
  const confirm = vi.fn().mockResolvedValue({ ...updated, status: 'queued' });
  const editor = (detail: DispatchDetail) => (
    <DispatchDraftEditor detail={detail} busy={false} enabled save={save} confirm={confirm} />
  );
  const { rerender } = render(editor(draft));
  fireEvent.change(screen.getByLabelText('派工标题'), { target: { value: updated.title } });
  const confirmButton = screen.getByRole('button', { name: '确认并派工' });
  expect(confirmButton).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({
      revision: 2,
      title: updated.title,
      items: draft.draftItems,
    }),
  );
  expect(confirm).not.toHaveBeenCalled();
  rerender(editor(updated));
  await waitFor(() => expect(confirmButton).toHaveProperty('disabled', false));
  fireEvent.click(confirmButton);
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(3));
});

it('renders every item with its latest result and lets the host inject per-item actions', async () => {
  const older = attempt({ id: 'older', number: 1, result: '旧结果' });
  const latest = attempt({ id: 'latest', number: 2, kind: 'follow-up', result: '新结果' });
  const act = vi.fn().mockResolvedValue(undefined);
  const detail = detailWith([item([older, latest])]);

  renderEntry(
    <DispatchEntry
      detail={detail}
      expanded
      onToggle={() => undefined}
      renderItemActions={(target) =>
        target.attempts.some((each) => each.status === 'succeeded') ? (
          <button type="button" onClick={() => act({ ...latest, expectedAttemptId: latest.id })}>
            追问
          </button>
        ) : null
      }
    />,
  );

  // 展开态必须显示**最新**一次的结果，旧结果不再占据正文位置。
  expect(screen.getByText('新结果')).toBeTruthy();
  expect(screen.queryByText('旧结果')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '追问' }));
  await waitFor(() => expect(act).toHaveBeenCalledTimes(1));
});

it('collapses to the title row plus progress rail and reports the item count', () => {
  const detail = detailWith([item([attempt()]), item([attempt({ id: 'a2' })], { id: 'item-2' })]);

  renderEntry(<DispatchEntry detail={detail} expanded={false} onToggle={() => undefined} />);

  // 折叠态不渲染事项，但必须告知「里面有几条」，否则收起后信息全丢。
  expect(screen.getByRole('button', { name: '展开 2 项' })).toBeTruthy();
  expect(screen.queryByText('旧结果')).toBeNull();
  expect(screen.getByText('1/2')).toBeTruthy();
});

it('switches the toggle label when expanded', () => {
  const detail = detailWith([item([attempt()])]);
  const onToggle = vi.fn();

  renderEntry(<DispatchEntry detail={detail} expanded onToggle={onToggle} />);

  const button = screen.getByRole('button', { name: '收起' });
  fireEvent.click(button);
  expect(onToggle).toHaveBeenCalledTimes(1);
});
