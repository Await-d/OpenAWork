import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { DiffSideCell, UnifiedRowCell } from './diff-row-cells.js';
import { computeInlineDiff, tokenizeInline } from './inline-diff.js';
import { composeLineDecorations } from './line-decoration.js';
import { parseSnapshotDiffRows } from './parse-diff.js';
import { computeRowInlineSegments, toUnifiedDisplayRows } from './unified-rows.js';

/**
 * 这些用例锁的是「渲染层到底把什么交给了浏览器」——
 * 前面几个模块的单测只保证数据形状，能不能正确画出来要看这里。
 */

const BEFORE = ['head', '  sum += item.price;', 'tail'].join('\n');
const AFTER = ['head', '  sum += item.price * (1 + rate);', 'tail'].join('\n');

describe('符号逐字切分（防回归）', () => {
  it('行尾 `);` 不会被粘成一个 token', () => {
    // 粘成 `);` 后它与 `;` 不相等，LCS 就无法把两侧的分号配对。
    expect(tokenizeInline('f();')).toEqual(['f', '(', ')', ';']);
    expect(tokenizeInline('g(1 + r);')).toEqual(['g', '(', '1', ' ', '+', ' ', 'r', ')', ';']);
  });

  it('两侧完全相同的分号不会被标成改写', () => {
    const inline = computeInlineDiff('  sum += item.price;', '  sum += item.price * (1 + rate);');

    // 曾经的缺陷：`);` 与 `;` 不相等 → 两边的分号都被标成 changed，
    // 观感上等于宣称「分号被改了」。
    expect(inline).toBeDefined();
    expect(inline?.before).toEqual([{ text: '  sum += item.price;', changed: false }]);
    expect(
      inline?.after.filter((segment) => segment.changed).map((segment) => segment.text),
    ).toEqual([' * (1 + rate)']);
    expect(
      inline?.after
        .filter((segment) => segment.changed)
        .some((segment) => segment.text.endsWith(';')),
    ).toBe(false);
  });
});

describe('composeLineDecorations', () => {
  it('语法着色与词级差异共存，不再互相覆盖', () => {
    const text = '  sum += item.price * (1 + rate);';
    const tokens = [
      { text: '  ' },
      { className: 'hljs-variable', text: 'sum' },
      { text: ' += ' },
      { className: 'hljs-variable', text: 'item' },
      { text: '.price * (1 + rate);' },
    ];
    const segments = [
      { text: '  sum += item.price', changed: false },
      { text: ' * (1 + rate)', changed: true },
      { text: ';', changed: false },
    ];

    const decorations = composeLineDecorations(text, tokens, segments);

    expect(decorations.map((item) => item.text).join('')).toBe(text);
    expect(decorations.filter((item) => item.changed).map((item) => item.text)).toEqual([
      ' * (1 + rate)',
    ]);
    // 关键字着色必须仍然在：被改的行同样需要看出语法结构。
    expect(decorations.some((item) => item.className === 'hljs-variable')).toBe(true);
  });

  it('语法 token 与原文对不上时退回只画片段（宁可少着色也不能错位）', () => {
    const decorations = composeLineDecorations(
      'abcdef',
      [{ className: 'hljs-x', text: 'zzz' }],
      [
        { text: 'abc', changed: false },
        { text: 'def', changed: true },
      ],
    );

    expect(decorations.map((item) => item.text).join('')).toBe('abcdef');
    expect(decorations.every((item) => item.className === undefined)).toBe(true);
    expect(decorations.filter((item) => item.changed)).toHaveLength(1);
  });

  it('没有片段时保持纯语法着色', () => {
    const decorations = composeLineDecorations(
      'const a = 1;',
      [{ className: 'hljs-keyword', text: 'const' }, { text: ' a = 1;' }],
      undefined,
    );

    expect(decorations).toHaveLength(2);
    expect(decorations[0]?.className).toBe('hljs-keyword');
    expect(decorations.every((item) => item.changed === false)).toBe(true);
  });

  it('片段与原文不对齐时被忽略，不得把别的行的文字画到这一行', () => {
    // 模拟「相邻行的片段被误传进来」：若不校验而是直接按字符位置铺出去，
    // 界面会显示 `  total += x;` 这行原文里根本不存在的文字，
    // 而且看起来完全正常、不报任何错。
    const decorations = composeLineDecorations('  sum += y;', undefined, [
      { text: '  total += x', changed: false },
      { text: ';', changed: true },
    ]);

    expect(decorations.map((item) => item.text).join('')).toBe('  sum += y;');
    expect(decorations.every((item) => item.changed === false)).toBe(true);
  });

  it('片段不对齐但语法 token 对齐时，退回语法着色', () => {
    const decorations = composeLineDecorations(
      'const b = 2;',
      [{ className: 'hljs-keyword', text: 'const' }, { text: ' b = 2;' }],
      [{ text: '完全不同的一行', changed: true }],
    );

    expect(decorations.map((item) => item.text).join('')).toBe('const b = 2;');
    expect(decorations[0]?.className).toBe('hljs-keyword');
    expect(decorations.every((item) => item.changed === false)).toBe(true);
  });
});

describe('渲染层叠加效果', () => {
  it('unified 行同时输出 hljs 类名与改写片段底色', () => {
    const rows = toUnifiedDisplayRows(parseSnapshotDiffRows(BEFORE, AFTER));
    const added = rows.find((row) => row.kind === 'added' && row.segments !== undefined);
    expect(added).toBeDefined();

    const markup = renderToStaticMarkup(
      <UnifiedRowCell
        row={added!}
        minimal
        tokens={[
          { className: 'hljs-variable', text: '  sum += item.price' },
          { text: ' * (1 + rate);' },
        ]}
      />,
    );

    expect(markup).toContain('hljs-variable');
    expect(markup).toContain('background:');
  });

  it('split 单元格也能拿到同一份词级片段', () => {
    const rows = parseSnapshotDiffRows(BEFORE, AFTER);
    const segments = computeRowInlineSegments(rows);
    const addedRow = rows.find((row) => row.right.kind === 'added');

    expect(addedRow).toBeDefined();
    const sideSegments = segments.get(`${addedRow!.key}:right`);
    expect(sideSegments).toBeDefined();
    expect(sideSegments?.some((segment) => segment.changed)).toBe(true);

    const markup = renderToStaticMarkup(
      <DiffSideCell side={addedRow!.right} segments={sideSegments} showRightBorder={false} />,
    );
    expect(markup).toContain('background:');
  });
});
