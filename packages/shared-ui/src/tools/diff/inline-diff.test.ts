import { describe, expect, it } from 'vitest';

import { computeInlineDiff, tokenizeInline } from './inline-diff.js';

/** 把片段序列折叠成「带标记的文本」，方便断言「哪一段被标成改写」。 */
function flatten(segments: { changed: boolean; text: string }[]): string {
  return segments.map((segment) => (segment.changed ? `[${segment.text}]` : segment.text)).join('');
}

describe('tokenizeInline', () => {
  it('标识符 / 空白 / 符号各自成组，拼回去与原文逐字相同', () => {
    const source = "import { a } from './x.js';";
    const tokens = tokenizeInline(source);

    expect(tokens[0]).toBe('import');
    expect(tokens[1]).toBe(' ');
    expect(tokens).toContain('a');
    // 分词必须无损：任何丢字符都会让高亮渲染和原文不再逐字对应。
    expect(tokens.join('')).toBe(source);
  });
});

describe('computeInlineDiff', () => {
  it('只把真正改写的词标成 changed，共用前后缀保持中性', () => {
    const result = computeInlineDiff("const name = 'old-value';", "const name = 'new-value';");

    expect(result).toBeDefined();
    expect(flatten(result?.before ?? [])).toBe("const name = '[old]-value';");
    expect(flatten(result?.after ?? [])).toBe("const name = '[new]-value';");
  });

  it('两行内容一致时返回 undefined（没有可高亮之处）', () => {
    expect(computeInlineDiff('const a = 1;', 'const a = 1;')).toBeUndefined();
  });

  it('只有缩进差异时返回 undefined（用底色表达空白没有意义）', () => {
    expect(computeInlineDiff('  const a = 1;', '\tconst a = 1;')).toBeUndefined();
  });

  it('相似度过低的两行不做词级高亮，交给整行标色', () => {
    // 两行除了 `;` 之外没有任何共同 token，硬凑高亮只会制造噪声。
    expect(computeInlineDiff('const a = computeOne();', 'return 42;')).toBeUndefined();
  });

  it('超长行跳过词级分析（避免在一次渲染里跑大 LCS）', () => {
    const long = 'x'.repeat(2500);
    expect(computeInlineDiff(`const a = '${long}';`, `const b = '${long}';`)).toBeUndefined();
  });
});
