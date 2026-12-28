// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamBrowserToggle } from './TeamBrowserToggle.js';

afterEach(cleanup);

describe('TeamBrowserToggle', () => {
  it('关闭态渲染「浏览器」入口，点击触发切换', () => {
    const onToggle = vi.fn();
    render(<TeamBrowserToggle open={false} onToggle={onToggle} />);

    const button = screen.getByRole('button', { name: '打开浏览器预览' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.textContent).toContain('浏览器');

    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('打开态 aria-pressed 为 true 且文案切换为收起', () => {
    render(<TeamBrowserToggle open onToggle={vi.fn()} />);

    const button = screen.getByRole('button', { name: '收起浏览器预览' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.title).toContain('收起浏览器预览');
  });

  it('disabled 时不可点击', () => {
    const onToggle = vi.fn();
    render(<TeamBrowserToggle open={false} onToggle={onToggle} disabled />);

    const button = screen.getByRole('button', { name: '打开浏览器预览' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onToggle).not.toHaveBeenCalled();
  });
});
