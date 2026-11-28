import { describe, expect, it } from 'vitest';

import { truncateLabel, truncateQuestionLabels } from '../../tools/question-label-truncator.js';

describe('truncateQuestionLabels', () => {
  it('按长度截断过长的选项 label', () => {
    const longLabel = '一'.repeat(40);

    const result = truncateQuestionLabels({
      questions: [
        {
          question: '选择环境？',
          header: '环境',
          options: [{ label: longLabel, description: '说明' }],
        },
      ],
    });

    const questions = result.questions as Array<Record<string, unknown>>;
    const options = questions[0]?.['options'] as Array<Record<string, unknown>>;
    expect(options[0]?.['label']).toBe(`${'一'.repeat(27)}...`);
    expect(String(options[0]?.['label']).length).toBe(30);
  });

  it('非对象元素原样透传，不把字符串展开成字符索引对象', () => {
    // 回归 2026-11-27：模型把字符串塞进 questions 数组时，旧实现执行
    // `{ ...'annotations' }` 得到 `{"0":"a","1":"n",…,"options":[]}`，审计里
    // 看到的 input 与模型真实输出完全不一致，zod 也只报 Required。
    const sneaked = 'annotations":{"round":1}Junkdata 1 Here:';

    const result = truncateQuestionLabels({ questions: [sneaked] });

    const questions = result.questions as unknown[];
    expect(typeof questions[0]).toBe('string');
    expect(questions[0]).toBe(sneaked);
  });

  it('数组 / null 元素同样原样透传', () => {
    const nested: unknown[] = ['inner'];
    const result = truncateQuestionLabels({ questions: [nested, null] });

    const questions = result.questions as unknown[];
    expect(questions[0]).toBe(nested);
    expect(questions[1]).toBeNull();
  });

  it('options 不是数组时不注入空数组，保留原始形状', () => {
    const result = truncateQuestionLabels({
      questions: [{ question: '选择环境？', header: '环境' }],
    });

    const questions = result.questions as Array<Record<string, unknown>>;
    expect(questions[0]).not.toHaveProperty('options');
  });

  it('options 里的非对象选项原样透传', () => {
    const result = truncateQuestionLabels({
      questions: [{ question: '选择环境？', header: '环境', options: ['预览'] }],
    });

    const questions = result.questions as Array<Record<string, unknown>>;
    const options = questions[0]?.['options'] as unknown[];
    expect(options[0]).toBe('预览');
  });

  it('questions 不是数组时原样返回入参', () => {
    const args = { questions: 'not-an-array' };
    expect(truncateQuestionLabels(args)).toBe(args);
  });

  it('truncateLabel 在边界长度上不做改动', () => {
    const exact = '一'.repeat(30);
    expect(truncateLabel(exact)).toBe(exact);
    expect(truncateLabel('短标签')).toBe('短标签');
  });
});
