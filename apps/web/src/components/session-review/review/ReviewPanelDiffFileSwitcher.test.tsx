import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReviewPanelDiffFileSwitcher } from './ReviewPanelDiffFileSwitcher.js';

afterEach(cleanup);

const FILES = ['src/chat/a.ts', 'src/chat/b.ts', 'src/panel/c.tsx'];

function renderSwitcher(
  overrides: Partial<React.ComponentProps<typeof ReviewPanelDiffFileSwitcher>> = {},
) {
  const props: React.ComponentProps<typeof ReviewPanelDiffFileSwitcher> = {
    activeFile: 'src/chat/a.ts',
    additions: 3,
    deletions: 1,
    files: FILES,
    onSelect: vi.fn(),
    ...overrides,
  };
  render(<ReviewPanelDiffFileSwitcher {...props} />);
  return props;
}

describe('ReviewPanelDiffFileSwitcher', () => {
  it('显示路径末两段与增删行数', () => {
    renderSwitcher();

    expect(screen.getByText('chat/a.ts')).toBeTruthy();
    expect(screen.getByText('+3')).toBeTruthy();
    expect(screen.getByText('-1')).toBeTruthy();
  });

  it('首个文件时「上一个」禁用，点「下一个」切到第二个', () => {
    const props = renderSwitcher();

    const previous = screen.getByRole('button', { name: '上一个文件' }) as HTMLButtonElement;
    expect(previous.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '下一个文件' }));

    expect(props.onSelect).toHaveBeenCalledWith('src/chat/b.ts');
  });

  it('末个文件时「下一个」禁用', () => {
    renderSwitcher({ activeFile: 'src/panel/c.tsx' });

    const next = screen.getByRole('button', { name: '下一个文件' }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
  });

  it('点文件名展开全部文件，当前项被标记且带计数', () => {
    renderSwitcher();

    fireEvent.click(screen.getByRole('button', { name: /点击切换/ }));

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(3);
    expect(options[0]?.getAttribute('aria-selected')).toBe('true');
    expect(options[1]?.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByText(/共 3 个文件 · 第 1 个/)).toBeTruthy();
  });

  it('从列表里选另一个文件会回调', () => {
    const props = renderSwitcher();

    fireEvent.click(screen.getByRole('button', { name: /点击切换/ }));
    const target = screen
      .getAllByRole('option')
      .map((option) => option.querySelector('button'))
      .find((button) => button?.textContent?.includes('src/panel/c.tsx'));
    if (!target) {
      throw new Error('未找到目标文件选项');
    }

    fireEvent.click(target);

    expect(props.onSelect).toHaveBeenCalledWith('src/panel/c.tsx');
  });

  it('按 Esc 关闭列表', () => {
    renderSwitcher();

    fireEvent.click(screen.getByRole('button', { name: /点击切换/ }));
    expect(screen.getAllByRole('option')).toHaveLength(3);

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('切换文件后列表自动收起（否则会以为没生效）', () => {
    const { rerender } = render(
      <ReviewPanelDiffFileSwitcher
        activeFile="src/chat/a.ts"
        additions={3}
        deletions={1}
        files={FILES}
        onSelect={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /点击切换/ }));
    expect(screen.getAllByRole('option')).toHaveLength(3);

    rerender(
      <ReviewPanelDiffFileSwitcher
        activeFile="src/chat/b.ts"
        additions={3}
        deletions={1}
        files={FILES}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('只有一个文件时不显示切换入口', () => {
    renderSwitcher({ activeFile: 'src/chat/a.ts', files: ['src/chat/a.ts'] });

    const trigger = screen.getByRole('button', { name: 'src/chat/a.ts' }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute('aria-haspopup')).toBeNull();
    const previous = screen.getByRole('button', { name: '上一个文件' }) as HTMLButtonElement;
    const next = screen.getByRole('button', { name: '下一个文件' }) as HTMLButtonElement;
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(true);
  });
});
