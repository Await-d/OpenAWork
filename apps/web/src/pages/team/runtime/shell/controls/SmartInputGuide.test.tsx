// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SmartSuggestionBubble } from './SmartInputGuide.js';

afterEach(() => {
  cleanup();
});

describe('SmartSuggestionBubble', () => {
  it('空闲态优先展示按工作区推导的建议并标记来源', () => {
    const onSelectSuggestion = vi.fn();
    render(
      <SmartSuggestionBubble
        context="idle"
        workspaceGrounded
        idleSuggestions={[
          { label: '补充测试', text: '为 acme-web 补充 Vitest 单元测试' },
          { label: '完善文档', text: '阅读 README.md，整理快速上手步骤' },
        ]}
        onSelectSuggestion={onSelectSuggestion}
      />,
    );

    expect(screen.getByRole('status').textContent).toContain('已按当前工作区推荐');
    const chip = screen.getByRole('button', { name: '补充测试' });
    fireEvent.click(chip);
    expect(onSelectSuggestion).toHaveBeenCalledWith('为 acme-web 补充 Vitest 单元测试');
    expect(screen.queryByRole('button', { name: '登录功能' })).toBeNull();
  });

  it('没有工作区建议时回退内置示例且不标记工作区来源', () => {
    render(<SmartSuggestionBubble context="idle" idleSuggestions={[]} />);
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('支持 / 命令与 @ 文件引用');
    expect(status.textContent).not.toContain('当前工作区推荐');
    expect(screen.getByRole('button', { name: '登录功能' })).toBeTruthy();
  });

  it('失败态不使用空闲态工作区建议', () => {
    render(
      <SmartSuggestionBubble
        context="failure"
        failedCount={2}
        workspaceGrounded
        idleSuggestions={[{ label: '补充测试', text: '不该出现' }]}
      />,
    );

    expect(screen.getByRole('status').textContent).toContain('2 个任务失败');
    expect(screen.queryByRole('button', { name: '补充测试' })).toBeNull();
    expect(screen.getByRole('button', { name: '针对性修复' })).toBeTruthy();
  });
});
