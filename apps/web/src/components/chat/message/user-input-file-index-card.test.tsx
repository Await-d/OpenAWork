// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { UserInputFileIndexCard } from './user-input-file-index-card.js';

const META = {
  path: '.openAwork/user-input/user-input-0123456789abcdef.md',
  chars: 55043,
  bytes: 65418,
  lines: 1094,
  sha256: '0123456789abcdef'.repeat(4),
  preview: '开头摘录',
  outline: ['# 标题一', '## 小节'],
};

afterEach(() => {
  cleanup();
});

describe('UserInputFileIndexCard', () => {
  it('展示文件路径 / 体量 / 章节，默认不展开原文', () => {
    render(<UserInputFileIndexCard meta={META} content={'原始正文'.repeat(100)} />);

    expect(screen.getByTestId('user-input-file-index')).toBeTruthy();
    expect(screen.getByText(META.path)).toBeTruthy();
    expect(screen.getByText('# 标题一')).toBeTruthy();
    expect(screen.getByText(/55,043|55043/)).toBeTruthy();
    expect(screen.queryByText(/原始正文/)).toBeNull();
  });

  it('点击「查看原文」后展开原文，再次点击收起', () => {
    render(<UserInputFileIndexCard meta={META} content="原文内容" />);

    fireEvent.click(screen.getByRole('button', { name: '查看原文' }));
    expect(screen.getByText('原文内容')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '收起原文' }));
    expect(screen.queryByText('原文内容')).toBeNull();
  });
});
