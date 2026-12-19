// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { TaskPoolItemView, TaskPoolPageView } from '@openAwork/web-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import TaskPoolPage from './TaskPoolPage.js';

const listMock = vi.fn();

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createTaskPoolClient: () => ({ list: listMock }),
  };
});

function makeItem(overrides: Partial<TaskPoolItemView> = {}): TaskPoolItemView {
  return {
    dependsOn: [],
    id: 'h-1',
    kind: 'handoff',
    ownedPaths: [],
    parentSessionId: null,
    rawStatus: 'running',
    sessionId: null,
    status: 'running',
    title: '旧标题',
    updatedAt: '2026-12-15T10:00:00.000Z',
    updatedAtMs: 1_797_000_000_000,
    ...overrides,
  };
}

function page(items: TaskPoolItemView[], nextCursor: string | null = null): TaskPoolPageView {
  return { counts: { dispatch: 0, handoff: items.length, subagent: 0 }, items, nextCursor };
}

beforeEach(() => {
  listMock.mockReset();
  useAuthStore.setState({
    accessToken: 'token-1',
    gatewayUrl: 'http://localhost:3000',
  });
});

afterEach(() => {
  cleanup();
});

describe('TaskPoolPage detail selection', () => {
  it('刷新后详情按 key 展示最新条目，条目消失后关闭详情', async () => {
    listMock.mockResolvedValueOnce(page([makeItem()], null));
    render(
      <MemoryRouter>
        <TaskPoolPage />
      </MemoryRouter>,
    );

    const row = await screen.findByRole('button', { name: /旧标题/ });
    fireEvent.click(row);

    const detail = screen.getByLabelText('任务详情');
    expect(within(detail).getByText('旧标题')).toBeTruthy();

    listMock.mockResolvedValueOnce(
      page(
        [
          makeItem({
            rawStatus: 'completed',
            resultPreview: '完成结果',
            status: 'completed',
            title: '新标题',
          }),
        ],
        null,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));

    await waitFor(() => {
      const refreshedDetail = screen.getByLabelText('任务详情');
      expect(within(refreshedDetail).getByText('新标题')).toBeTruthy();
      expect(within(refreshedDetail).getByText('已完成')).toBeTruthy();
      expect(within(refreshedDetail).queryByText('旧标题')).toBeNull();
    });

    listMock.mockResolvedValueOnce(page([], null));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));

    await waitFor(() => {
      const emptyDetail = screen.getByLabelText('任务详情');
      expect(within(emptyDetail).getByText('选择左侧任务查看详情。')).toBeTruthy();
      expect(within(emptyDetail).queryByText('新标题')).toBeNull();
    });
  });
});
