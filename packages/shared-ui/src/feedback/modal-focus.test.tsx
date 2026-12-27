// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useModalFocusManagement } from './modal-focus.js';

/** 模拟「始终挂载、关闭时 return null」的自建 dialog（如 session-host-dialog）。 */
function TestDialog({ open }: { open: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useModalFocusManagement(ref, open);
  if (!open) return null;
  return (
    <div ref={ref} role="dialog" tabIndex={-1}>
      <button type="button">第一个</button>
      <button type="button">第二个</button>
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe('useModalFocusManagement', () => {
  it('active=false 时不抢焦点；打开后聚焦第一个可聚焦元素，关闭后归还', () => {
    const trigger = document.createElement('button');
    trigger.textContent = '触发';
    document.body.appendChild(trigger);
    trigger.focus();

    const view = render(<TestDialog open={false} />);
    expect(document.activeElement).toBe(trigger);

    view.rerender(<TestDialog open />);
    expect(document.activeElement).toBe(screen.getByText('第一个'));

    view.rerender(<TestDialog open={false} />);
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('Tab 在弹窗内首尾循环', () => {
    render(<TestDialog open />);
    const first = screen.getByText('第一个');
    const second = screen.getByText('第二个');
    expect(document.activeElement).toBe(first);

    second.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(second);
  });
});
