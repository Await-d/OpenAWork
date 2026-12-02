import { describe, expect, it } from 'vitest';

import { joinCodeLines, tokenizeCodeLines } from './tokenize-code.js';

/**
 * 着色器唯一必须守住的事：**文本无损**。
 *
 * 词法猜错只是颜色不对，可以接受；丢字符、改空白、吞掉换行不可接受——那会让用户
 * 复制到的代码与模型实际执行的代码不一致。因此每条用例都先断言拼接结果与原文相等。
 */
function expectLossless(code: string): void {
  expect(joinCodeLines(tokenizeCodeLines(code))).toBe(code);
}

describe('tokenizeCodeLines 文本无损', () => {
  const samples: string[] = [
    '',
    'const a = 1;',
    '// 单行注释\nconst a = "str";',
    '/* 块注释\n   跨两行 */\nconst a = 1;',
    'const s = `模板 ${x} 字符串`;',
    'const s = "含 \\" 转义";',
    'const s = "未闭合\n后续代码";',
    'a\r\nb\r\nc',
    '\n\n\n',
    'const 中文标识符 = 1;',
    'const re = /a\\/b/g;',
  ];

  for (const code of samples) {
    it(`不变形：${JSON.stringify(code).slice(0, 40)}`, () => {
      expectLossless(code);
    });
  }

  it('行数与 split(\\n) 一致（编辑器行号口径）', () => {
    const code = 'a\nb\nc\n';
    expect(tokenizeCodeLines(code)).toHaveLength(code.split('\n').length);
  });

  it('空串是一行空内容，而不是零行', () => {
    expect(tokenizeCodeLines('')).toHaveLength(1);
  });
});

describe('tokenizeCodeLines 着色分类', () => {
  function kindsOf(code: string): string[] {
    return tokenizeCodeLines(code).flatMap((line) => line.map((token) => token.kind));
  }

  it('关键字被识别', () => {
    expect(kindsOf('const a = 1;')).toContain('keyword');
  });

  it('标识符不当下划线关键字（`constant` 不是 `const`）', () => {
    const tokens = tokenizeCodeLines('constant').flat();
    expect(tokens.every((token) => token.kind === 'plain')).toBe(true);
  });

  it('字符串与注释分开着色', () => {
    const kinds = kindsOf('const a = "x"; // 注释');
    expect(kinds).toContain('string');
    expect(kinds).toContain('comment');
  });

  it('数字被识别', () => {
    expect(kindsOf('return 42;')).toContain('number');
  });

  it('模板字符串整段按字符串处理（不追求 `${}` 内部词法，只要文本不变形）', () => {
    const tokens = tokenizeCodeLines('const s = `a${b}c`;').flat();
    expect(tokens.some((token) => token.kind === 'string')).toBe(true);
  });

  it('块注释跨行时每行都带 comment 片段', () => {
    const lines = tokenizeCodeLines('/* a\nb */\nconst c = 1;');
    expect(lines[0]?.some((token) => token.kind === 'comment')).toBe(true);
    expect(lines[1]?.some((token) => token.kind === 'comment')).toBe(true);
  });
});
