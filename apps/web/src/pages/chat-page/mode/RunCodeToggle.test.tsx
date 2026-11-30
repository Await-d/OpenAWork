import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RunCodeToggle from './RunCodeToggle.js';

/**
 * 「PTC 模式」会话开关的契约。
 *
 * 这里只锁两件事，因为它是纯展示控件：
 *   1. **可访问性**：`aria-pressed` 必须与视觉状态一致——读屏用户只能靠它知道
 *      当前是开还是关；纯靠 CSS 变色对他们等于没有状态。
 *   2. **回调方向**：`onChange` 收的是**目标 disabled 值**（点击开启态 → 传 true，
 *      即「请把它关掉」）。传目标值和传当前值在类型上完全一样，写反不会有任何
 *      报错，但用户会看到「点一下没反应 / 点一下弹两下」。
 *
 * 注意 `afterEach(cleanup)`：本仓库的 vitest 没有开启 `@testing-library` 的自动
 * 清理（未设 `globals`），不显式清理时每次 `render` 都留在同一个 document 上，
 * 第二个用例起就会报 "Found multiple elements by: [data-testid=...]"。
 */
afterEach(cleanup);
describe('RunCodeToggle', () => {
  it('开启态：aria-pressed 为 true，文案为「PTC 模式」', () => {
    render(<RunCodeToggle disabled={false} onChange={() => undefined} />);

    const toggle = screen.getByTestId('run-code-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.getAttribute('data-on')).toBe('true');
    expect(toggle.textContent).toContain('PTC 模式');
  });

  it('关闭态：aria-pressed 为 false', () => {
    render(<RunCodeToggle disabled onChange={() => undefined} />);

    const toggle = screen.getByTestId('run-code-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.getAttribute('data-on')).toBe('false');
  });

  it('点击开启态 → 回调 true（目标值是「禁用」）', () => {
    const onChange = vi.fn();
    render(<RunCodeToggle disabled={false} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('run-code-toggle'));

    expect(onChange).toHaveBeenCalledTimes(1);
    // 回调参数是**目标 disabled**，不是「当前是否开启」：点开启态 = 要禁用 = true。
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('点击关闭态 → 回调 false（重新启用）', () => {
    const onChange = vi.fn();
    render(<RunCodeToggle disabled onChange={onChange} />);

    fireEvent.click(screen.getByTestId('run-code-toggle'));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(false);
  });
});
