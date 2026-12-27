// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { HandoffEntry } from '../../../../../stores/team/team-events.js';
import { LayerFlowHandoffHeader } from './LayerFlowHandoffHeader.js';

afterEach(() => {
  cleanup();
});

const LONG_SUMMARY = '需要跨层交接的长摘要内容。'.repeat(12);

function makeEntry(overrides: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    fromRoleLayer: 'pm2',
    id: 'abcdef123456',
    state: 'completed',
    summary: LONG_SUMMARY,
    toRoleLayer: 'executor',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('LayerFlowHandoffHeader', () => {
  it('长摘要默认折叠为三行，可展开并收起', () => {
    render(<LayerFlowHandoffHeader entry={makeEntry()} />);

    const summary = screen.getByText(LONG_SUMMARY);
    expect(summary.style.webkitLineClamp).toBe('3');

    fireEvent.click(screen.getByRole('button', { name: '展开全文' }));
    expect(summary.style.webkitLineClamp).toBe('');
    expect(screen.getByRole('button', { name: '收起摘要' }).getAttribute('aria-expanded')).toBe(
      'true',
    );

    fireEvent.click(screen.getByRole('button', { name: '收起摘要' }));
    expect(summary.style.webkitLineClamp).toBe('3');
  });

  it('短摘要不显示展开按钮，交接元信息以内联徽标展示', () => {
    render(<LayerFlowHandoffHeader entry={makeEntry({ retryCount: 2, summary: '短摘要' })} />);

    expect(screen.getByText('短摘要')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '展开全文' })).toBeNull();
    expect(screen.getByText('handoff · abcdef12')).toBeTruthy();
    expect(screen.getByText('retry · 2')).toBeTruthy();
  });
});
