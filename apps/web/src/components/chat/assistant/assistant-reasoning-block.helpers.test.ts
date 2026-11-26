import { describe, expect, it } from 'vitest';
import { resolveReasoningPreviewLine } from './assistant-reasoning-block.helpers.js';

/**
 * 折叠占位行（关闭「显示 AI 的思考过程」后的「思考过程」）只留一行，
 * 右侧那句预览必须是**最新**的思考，且适合单行展示——这是「思考过程」
 * 不再独自占一行空转的全部依据，所以逐条锁住。
 */
describe('resolveReasoningPreviewLine', () => {
  it('多行思考取最后一个非空行（流式期间跟随最新一句）', () => {
    expect(resolveReasoningPreviewLine('先读入口。\n再确认分支。\n\n')).toBe('再确认分支。');
  });

  it('行内连续空白折成单空格，首尾空白不计', () => {
    expect(resolveReasoningPreviewLine('  先看  一下   调用方\t再改  ')).toBe(
      '先看 一下 调用方 再改',
    );
  });

  it('剥离行首 markdown 标记：标题 / 列表 / 引用 / 代码围栏', () => {
    expect(resolveReasoningPreviewLine('## 结论')).toBe('结论');
    expect(resolveReasoningPreviewLine('- 先读入口')).toBe('先读入口');
    expect(resolveReasoningPreviewLine('1. 再确认分支')).toBe('再确认分支');
    expect(resolveReasoningPreviewLine('> 最后再改')).toBe('最后再改');
    expect(resolveReasoningPreviewLine('```ts')).toBe('```ts');
  });

  it('只有标记没有正文时回落为原始行，不产出空预览', () => {
    expect(resolveReasoningPreviewLine('# ')).toBe('#');
  });

  it('空内容 / 纯空白没有预览', () => {
    expect(resolveReasoningPreviewLine('')).toBe('');
    expect(resolveReasoningPreviewLine('\n\n   \n')).toBe('');
  });

  it('超长一句不在这里裁切：视觉上一行由 CSS 省略号收尾，title 可看全文', () => {
    const long = '这是一个很长很长'.repeat(40);
    expect(resolveReasoningPreviewLine(long)).toBe(long);
  });
});
