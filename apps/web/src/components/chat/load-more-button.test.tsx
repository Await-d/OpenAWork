import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoadMoreButton, LoadMoreChevronIcon } from './load-more-button.js';

afterEach(cleanup);

describe('加载更多按钮', () => {
  it('动作名与剩余量分两段渲染，剩余量只出现一次', () => {
    const view = render(
      <LoadMoreButton
        label="加载更多子代理"
        remaining={7}
        onClick={vi.fn()}
        icon={<LoadMoreChevronIcon />}
      />,
    );
    const button = screen.getByRole('button', { name: /加载更多子代理/ });
    expect(button.className).toBe('load-more-button');
    expect(button.getAttribute('data-remaining')).toBe('7');
    expect(button.querySelector('.load-more-button__label')?.textContent).toBe('加载更多子代理');
    expect(button.querySelector('.load-more-button__count')?.textContent).toBe('剩余 7 个');
    // 旧实现写的是「加载更多子代理（5 个，剩余 7 个）」：本次量与剩余量并列，
    // 窄面板下折成两行。回归点是「同一份数量信息只出现一次」。
    expect(button.textContent).not.toContain('个，剩余');
    expect(button.textContent).not.toContain('（');
    expect(view.container.querySelectorAll('.load-more-button__count')).toHaveLength(1);
  });

  it('剩余量为 1 时仍渲染按钮（只有 0 才由调用方卸载）', () => {
    render(<LoadMoreButton label="加载更多子代理" remaining={1} onClick={vi.fn()} />);
    expect(screen.getByRole('button', { name: /剩余 1 个/ })).toBeTruthy();
  });

  it('点击回传加载动作', () => {
    const onClick = vi.fn();
    render(<LoadMoreButton label="加载更多后台命令" remaining={3} onClick={onClick} />);
    fireEvent.click(screen.getByRole('button', { name: /加载更多后台命令/ }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('未传图标时不渲染图标槽位（装饰图标不进可访问名称）', () => {
    const view = render(
      <LoadMoreButton
        label="加载更多子代理"
        remaining={2}
        onClick={vi.fn()}
        icon={<LoadMoreChevronIcon />}
      />,
    );
    const icon = view.container.querySelector('.load-more-button__icon');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    // 可访问名称只由「动作名 + 剩余量」构成，装饰图标不参与朗读。
    expect(screen.getByRole('button', { name: /加载更多子代理\s*剩余 2 个/ })).toBeTruthy();

    cleanup();
    const plain = render(<LoadMoreButton label="加载更多子代理" remaining={2} onClick={vi.fn()} />);
    expect(plain.container.querySelector('.load-more-button__icon')).toBeNull();
  });
});
