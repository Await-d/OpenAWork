// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BuildCodeBadge from './build-code-badge.js';

/**
 * 右下角构建角标：把「版本号 + 构建码」同时渲染出来，并保证构建码可复制。
 *
 * `__APP_*__` 由 vite define 在构建期替换；测试里用 `vi.stubGlobal` 把它们挂到 globalThis，
 * 组件按 `typeof` 读取，因此同样生效。
 */
describe('BuildCodeBadge', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '1.3.3');
    vi.stubGlobal('__APP_BUILD_CODE__', 'b260321-a1b2c3d');
    vi.stubGlobal('__APP_BUILD_TIME__', '2026-03-21T10:00:00.000Z');
    vi.stubGlobal('__APP_GIT_HASH__', 'a1b2c3d');
    vi.stubGlobal('__APP_GIT_BRANCH__', 'main');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(() => Promise.resolve()) },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(document, 'execCommand');
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  });

  it('同时展示版本号与构建码', () => {
    render(<BuildCodeBadge />);

    expect(screen.getByText('v1.3.3')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: '构建码 b260321-a1b2c3d，点击复制完整构建信息' }),
    ).toBeTruthy();
  });

  it('点击构建码复制版本、构建码与构建时间', async () => {
    render(<BuildCodeBadge />);

    fireEvent.click(
      screen.getByRole('button', { name: '构建码 b260321-a1b2c3d，点击复制完整构建信息' }),
    );

    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1);
    });

    const payload = vi.mocked(navigator.clipboard.writeText).mock.calls[0]?.[0] ?? '';
    expect(payload).toContain('OpenAWork v1.3.3');
    expect(payload).toContain('构建码 b260321-a1b2c3d');
    expect(payload).toContain('提交 main@a1b2c3d');
  });

  it('非安全上下文（无 navigator.clipboard）时回落 execCommand，不把整页打崩', async () => {
    // 复现线上场景：通过 `http://<内网 IP>` 访问，`navigator.clipboard` 为 undefined。
    // 旧实现直接取 `.writeText` 会在事件处理器里同步抛 TypeError（`.catch()` 接不住）。
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });

    render(<BuildCodeBadge />);
    const chip = screen.getByRole('button', {
      name: '构建码 b260321-a1b2c3d，点击复制完整构建信息',
    });

    expect(() => fireEvent.click(chip)).not.toThrow();
    await waitFor(() => {
      expect(execCommand).toHaveBeenCalledWith('copy');
    });
    // 回退路径成功同样给出复制成功反馈
    await waitFor(() => {
      expect(chip.getAttribute('data-copied')).toBe('true');
    });
  });

  it('没有构建码时只渲染版本号（不出现无效按钮）', () => {
    vi.stubGlobal('__APP_BUILD_CODE__', '');
    render(<BuildCodeBadge />);

    expect(screen.getByText('v1.3.3')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('定位类挂在角标根节点上（`bottom` 由 CSS 变量控制，禁止内联）', () => {
    const { container } = render(<BuildCodeBadge />);

    const footer = container.querySelector('footer');
    expect(footer?.className).toBe('build-code-badge');
    // 内联 bottom 会压死「存在贴底状态条时上移」的规则（--build-badge-bottom）
    expect(footer?.getAttribute('style')).toBeNull();
  });

  it('版本号为兜底值 dev 时整体不渲染', () => {
    vi.stubGlobal('__APP_VERSION__', 'dev');
    const { container } = render(<BuildCodeBadge />);

    expect(container.firstChild).toBeNull();
  });
});
