import { describe, expect, it } from 'vitest';

import { countPromptChars, parsePromptSections } from './prompt-preview-sections.js';

describe('parsePromptSections', () => {
  it('把 LangGPT 结构切成「标题 + 段落 + 列表」', () => {
    const raw = [
      '## Role',
      '你是一名后端工程师。',
      '',
      '## Constraints',
      '- 必须使用参数化查询',
      '- 禁止拼接 SQL',
      '',
      '## Workflow',
      '1. 校验入参',
      '2. 执行查询',
    ].join('\n');

    expect(parsePromptSections(raw)).toEqual([
      { kind: 'heading', text: 'Role' },
      { kind: 'paragraph', text: '你是一名后端工程师。' },
      { kind: 'heading', text: 'Constraints' },
      { kind: 'list', ordered: false, items: ['必须使用参数化查询', '禁止拼接 SQL'] },
      { kind: 'heading', text: 'Workflow' },
      { kind: 'list', ordered: true, items: ['校验入参', '执行查询'] },
    ]);
  });

  it('整行加粗也当标题（模型常用 `**Role**` 而非 `## Role`）', () => {
    const raw = ['**Role：**', '后端工程师', '', '**Skills**', '- 索引设计'].join('\n');

    expect(parsePromptSections(raw)).toEqual([
      { kind: 'heading', text: 'Role' },
      { kind: 'paragraph', text: '后端工程师' },
      { kind: 'heading', text: 'Skills' },
      { kind: 'list', ordered: false, items: ['索引设计'] },
    ]);
  });

  it('连续行合并成一段（保留原换行）', () => {
    const raw = ['第一行说明', '第二行继续', '第三行收尾'].join('\n');

    expect(parsePromptSections(raw)).toEqual([
      { kind: 'paragraph', text: '第一行说明\n第二行继续\n第三行收尾' },
    ]);
  });

  it('无序 / 有序列表类型切换时断开成两个 list', () => {
    const raw = ['- 项目一', '1. 步骤一'].join('\n');

    expect(parsePromptSections(raw)).toEqual([
      { kind: 'list', ordered: false, items: ['项目一'] },
      { kind: 'list', ordered: true, items: ['步骤一'] },
    ]);
  });

  it('空行强制断块（同类型列表也会分成两段）', () => {
    const raw = ['- 甲', '', '- 乙'].join('\n');

    expect(parsePromptSections(raw)).toEqual([
      { kind: 'list', ordered: false, items: ['甲'] },
      { kind: 'list', ordered: false, items: ['乙'] },
    ]);
  });

  it('没有任何结构标记的纯提示词整体是一段', () => {
    const raw = '帮我写一个函数，从数据库里拿用户，要快一点，别出错';
    expect(parsePromptSections(raw)).toEqual([{ kind: 'paragraph', text: raw }]);
  });

  it('不误伤行内的 `**` 与 `#`（只认整行标记）', () => {
    const raw = '请用 **加粗** 强调重点，不要用 # 号做注释';
    expect(parsePromptSections(raw)).toEqual([{ kind: 'paragraph', text: raw }]);
  });

  it('空输入返回空数组', () => {
    expect(parsePromptSections('')).toEqual([]);
    expect(parsePromptSections('   \n  ')).toEqual([]);
  });
});

describe('countPromptChars', () => {
  it('中文按字计数（不是 UTF-16 码元）', () => {
    expect(countPromptChars('优化提示词')).toBe(5);
  });

  it('忽略首尾空白', () => {
    expect(countPromptChars('  ok  ')).toBe(2);
  });

  it('emoji 记 1 个字', () => {
    expect(countPromptChars('🎯')).toBe(1);
  });
});
