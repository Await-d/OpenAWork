import { describe, expect, it } from 'vitest';

import { formatToolInputValidationOutput } from '../../tools/sandbox/whitelist.js';

const issue = (path: Array<string | number>, message: string) => ({ path, message });

describe('formatToolInputValidationOutput', () => {
  it('把同一字段的连续索引聚合成区间与计数', () => {
    // 回归 2026-11-27：模型往 questions 数组塞了 21 个字符串，展开后每个元素
    // 报 3 条 Required，旧的逐条拼接产出 2.5KB 错误串。聚合后应稳定在百字节。
    const issues = Array.from({ length: 21 }, (_, offset) => 9 + offset).flatMap((index) => [
      issue(['questions', index, 'question'], 'Required'),
      issue(['questions', index, 'header'], 'Required'),
      issue(['questions', index, 'options'], 'Array must contain at least 1 element(s)'),
    ]);

    const output = formatToolInputValidationOutput('question', issues);

    expect(output).toBe(
      '工具 "question" 参数校验失败：' +
        'questions.9-29.question: Required（21 项）; ' +
        'questions.9-29.header: Required（21 项）; ' +
        'questions.9-29.options: Array must contain at least 1 element(s)（21 项）',
    );
    expect(output.length).toBeLessThan(300);
  });

  it('类型错误同样聚合（元素本该是对象但收到字符串）', () => {
    const issues = Array.from({ length: 5 }, (_, offset) =>
      issue(['questions', 9 + offset], 'Invalid input: expected object, received string'),
    );

    const output = formatToolInputValidationOutput('question', issues);

    expect(output).toContain(
      'questions.9-13: Invalid input: expected object, received string（5 项）',
    );
  });

  it('离散索引按列表渲染', () => {
    const issues = [
      issue(['questions', 9, 'header'], 'Required'),
      issue(['questions', 11, 'header'], 'Required'),
      issue(['questions', 13, 'header'], 'Required'),
    ];

    expect(formatToolInputValidationOutput('question', issues)).toContain(
      'questions.9,11,13.header: Required（3 项）',
    );
  });

  it('非连续且过长时省略多余索引', () => {
    const indexes = [1, 3, 5, 7, 9, 11, 13, 15];
    const issues = indexes.map((index) => issue(['items', index, 'label'], 'Required'));

    const output = formatToolInputValidationOutput('demo', issues);

    expect(output).toContain('items.1,3,5,7,9,11,….label: Required（8 项）');
  });

  it('多数字段路径不做区间合并，逐条保留语义', () => {
    const issues = [
      issue(['questions', 0, 'options', 0, 'label'], 'Required'),
      issue(['questions', 0, 'options', 1, 'label'], 'Required'),
    ];

    const output = formatToolInputValidationOutput('question', issues);

    expect(output).toContain('questions.0.options.0.label: Required');
    expect(output).toContain('questions.0.options.1.label: Required');
  });

  it('无路径的 issue 只输出消息', () => {
    expect(formatToolInputValidationOutput('edit', [issue([], 'Unknown input')])).toBe(
      '工具 "edit" 参数校验失败：Unknown input',
    );
  });

  it('没有任何 issue 时给出兜底文案，不留空尾巴', () => {
    expect(formatToolInputValidationOutput('edit', [])).toBe(
      '工具 "edit" 参数校验失败：参数不合法',
    );
  });

  it('分组超过上限时截断并标注剩余条数', () => {
    const issues = Array.from({ length: 15 }, (_, index) =>
      issue(['field' + String(index)], 'Required'),
    );

    const output = formatToolInputValidationOutput('demo', issues);

    expect(output).toContain('field0: Required');
    expect(output).toContain('field11: Required');
    expect(output).not.toContain('field12: Required');
    expect(output).toContain('另有 3 条校验错误');
  });
});
