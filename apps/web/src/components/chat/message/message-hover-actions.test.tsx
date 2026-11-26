import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MessageHoverActions } from './message-hover-actions.js';

// 未开启 vitest globals，Testing Library 的自动清理不会生效，必须手动 cleanup。
afterEach(cleanup);

/**
 * 复制按钮的三种结果都必须可见：成功 / 失败 / 无可复制文本。
 *
 * 回归背景：失败路径写的是 `.catch(() => undefined)`，剪贴板写入被拒时
 * 按钮既不写入也不提示，用户看到的就是「点了完全没反应」。
 */

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

function stubExecCommand(result: boolean): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => result);
  Object.defineProperty(document, 'execCommand', { configurable: true, value: spy });
  return spy;
}

describe('MessageHoverActions 复制反馈', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  it('写入成功后展示「✓ 已复制」并写入原文', async () => {
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);
    stubExecCommand(false);

    render(<MessageHoverActions getCopyText={() => '消息正文'} />);
    fireEvent.click(screen.getByRole('button', { name: '复制消息' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('消息正文'));
    expect(await screen.findByRole('button', { name: '已复制' })).toBeTruthy();
  });

  it('Clipboard API 被拒时回退 execCommand 并报告成功', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('Document is not focused');
    });
    stubClipboard(writeText);
    const execCommand = stubExecCommand(true);

    render(<MessageHoverActions getCopyText={() => '回退复制'} />);
    fireEvent.click(screen.getByRole('button', { name: '复制消息' }));

    await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'));
    expect(await screen.findByRole('button', { name: '已复制' })).toBeTruthy();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('两条路径都失败时展示失败态，而不是静默无反应', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('NotAllowedError');
    });
    stubClipboard(writeText);
    stubExecCommand(false);

    render(<MessageHoverActions getCopyText={() => '复制不了'} />);
    fireEvent.click(screen.getByRole('button', { name: '复制消息' }));

    const failed = await screen.findByRole('button', { name: '复制失败' });
    expect(failed.getAttribute('data-copy-state')).toBe('failed');
    expect(failed.getAttribute('title')).toContain('剪贴板权限');
  });

  it('反馈 1.5s 后复位为默认文案', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);
    stubExecCommand(false);

    render(<MessageHoverActions getCopyText={() => '短暂回执'} />);
    fireEvent.click(screen.getByRole('button', { name: '复制消息' }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: '已复制' })).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByRole('button', { name: '复制消息' })).toBeTruthy();
  });

  it('没有可复制文本时给出可见提示，而不是静默无反应', async () => {
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);
    const execCommand = stubExecCommand(true);

    render(<MessageHoverActions getCopyText={() => '   '} />);
    fireEvent.click(screen.getByRole('button', { name: '复制消息' }));

    expect(writeText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();

    const empty = await screen.findByRole('button', { name: '无可复制内容' });
    expect(empty.getAttribute('data-copy-state')).toBe('empty');
    expect(empty.getAttribute('title')).toContain('没有可复制的文本');
  });
});
