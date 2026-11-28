// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { QuestionAnswerPreview } from './question-answer-preview.js';

afterEach(cleanup);

describe('QuestionAnswerPreview — 多题', () => {
  it('每题一行：问题 + 选中答案 chip（带 ✓）', () => {
    const { container } = render(
      <QuestionAnswerPreview
        items={[
          { question: '终端 PTY 的修复方向选哪个？', answers: ['网关改用 Bun 运行时（推荐）'] },
          { question: '降级终端的可见性要不要一起加强？', answers: ['加强提示（推荐）'] },
        ]}
      />,
    );

    expect(container.querySelectorAll('.question-answer-item')).toHaveLength(2);
    expect(container.textContent).toContain('终端 PTY 的修复方向选哪个？');
    expect(container.textContent).toContain('网关改用 Bun 运行时（推荐）');
    expect(container.textContent).toContain('降级终端的可见性要不要一起加强？');
    expect(container.textContent).toContain('加强提示（推荐）');
    // 选中语义必须显式标出：只有底色时容易被读成普通标签。
    expect(container.querySelectorAll('.question-answer-check')).toHaveLength(2);
  });

  it('多题时给序号，便于跨题对照', () => {
    const { container } = render(
      <QuestionAnswerPreview
        items={[
          { question: '问题一', answers: ['A'] },
          { question: '问题二', answers: ['B'] },
        ]}
      />,
    );

    const indexes = [...container.querySelectorAll('.question-answer-index')].map(
      (node) => node.textContent,
    );
    expect(indexes).toEqual(['1', '2']);
  });
});

describe('QuestionAnswerPreview — 单题', () => {
  it('单题不渲染序号（一个「1」只是噪声）', () => {
    const { container } = render(
      <QuestionAnswerPreview items={[{ question: '只有一个问题', answers: ['好'] }]} />,
    );

    expect(container.querySelectorAll('.question-answer-index')).toHaveLength(0);
    expect(container.textContent).toContain('只有一个问题');
  });

  it('多选答案逐项成 chip', () => {
    const { container } = render(
      <QuestionAnswerPreview
        items={[{ question: '要清理哪些？', answers: ['缓存', '日志', '临时文件'] }]}
      />,
    );

    expect(container.querySelectorAll('.question-answer-chip')).toHaveLength(3);
    expect(container.textContent).toContain('临时文件');
  });

  it('未作答时给「（未作答）」而不是留空', () => {
    const { container } = render(
      <QuestionAnswerPreview items={[{ question: '这道题没答', answers: [] }]} />,
    );

    expect(container.textContent).toContain('（未作答）');
    expect(container.querySelectorAll('.question-answer-chip')).toHaveLength(0);
  });
});
