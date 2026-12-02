import { describe, expect, it } from 'vitest';

import { buildResultFieldShape, MAX_FIELD_ROWS } from './result-fields.js';

/**
 * 字段列表形状的判据。
 *
 * 这里守的是「什么样的对象该一行一个字段」，因为判错的两个方向都有代价：
 * 该进的没进 → 退回 JSON 树，用户又得穿过花括号读结论（这次要修的现象）；
 * 不该进的进了 → 数组/对象被 `String()` 成 `[object Object]`，那是**丢信息**。
 */
describe('buildResultFieldShape', () => {
  it('tool return 的对象一行一个字段（含内容字段）', () => {
    const fields = buildResultFieldShape({
      before: 'a\nb\nc',
      after: 'a\nB\nc',
      path: 'apps/web/src/a.tsx',
      ok: true,
    });

    expect(fields).toHaveLength(4);
    expect(fields?.[2]).toMatchObject({ key: 'path', kind: 'text', value: 'apps/web/src/a.tsx' });
    expect(fields?.[3]).toMatchObject({ key: 'ok', kind: 'text', value: '是' });
  });

  it('多行字符串折叠成首行摘要，并报出体量', () => {
    const fields = buildResultFieldShape({ before: 'line1\nline2\nline3', ok: true });

    const before = fields?.[0];
    expect(before?.kind).toBe('content');
    expect(before?.value).toBe('line1');
    expect(before?.lineCount).toBe(3);
    expect(before?.charCount).toBe(17);
    // 全文留着给展开用，它才是「点开能看到什么」。
    expect(before?.fullText).toBe('line1\nline2\nline3');
  });

  it('单行短字符串不折叠（点开只多一次点击）', () => {
    const fields = buildResultFieldShape({ path: 'a.tsx' });
    expect(fields?.[0]).toMatchObject({ kind: 'text', value: 'a.tsx' });
  });

  it('超长的单行字符串也折叠（一行 3000 字符同样会撑破版面）', () => {
    const fields = buildResultFieldShape({ blob: 'x'.repeat(200) });
    expect(fields?.[0]?.kind).toBe('content');
  });

  it('末尾换行不凭空多算一行', () => {
    // 几乎所有源文件都以换行结尾。用「1 + 换行数」会报 4 行，而用户数的是 3 行。
    const fields = buildResultFieldShape({ before: 'a\nb\nc\n' });
    expect(fields?.[0]?.lineCount).toBe(4);
    expect(fields?.[0]?.charCount).toBe(6);
  });

  it('全是容器值的对象不进字段列表（每行都只是「数组 · N 项」，没有可读的值）', () => {
    expect(buildResultFieldShape({ files: ['a.ts'], matches: ['b.ts'] })).toBeNull();
  });

  it('嵌套对象一律不进（它会把内层键整个藏起来）', () => {
    // 这条是实测抓出来的：`{ alpha: 1, nested: { beta: 2 } }` 与
    // `{ count: 2, sample: [...] }` 字段数完全相同，靠数量比区分不了——
    // 但前者进 fields 会显示成 `nested · 对象 · 1 个字段`，把 `beta: 2`
    // 藏起来，而那就是这份结论的全部内容。键值树能直接展开看到。
    expect(buildResultFieldShape({ alpha: 1, nested: { beta: 2 } })).toBeNull();
  });

  it('数组容器可以进，但只报条数不铺内容', () => {
    const fields = buildResultFieldShape({ count: 2, sample: ['a', 'b'] });
    expect(fields).not.toBeNull();
    expect(fields?.[1]).toMatchObject({ key: 'sample', kind: 'grouped', value: '数组 · 2 项' });
  });

  it('多段内容字符串仍然进（字符串是标量，不该因此退回 JSON 树）', () => {
    // 之前这里误加了「内容字段配额」，把 3 段文本的对象判成「该交给 JSON 树」。
    // 但多行字符串**也是标量**，折叠足以承载它；把它退回树只是让用户多点一次。
    const shape = buildResultFieldShape({ before: 'a\nb', after: 'a\nc', extra: 'x\ny', ok: true });
    expect(shape).not.toBeNull();
    expect(shape?.filter((field) => field.kind === 'content')).toHaveLength(3);
  });

  it('edit 的真实形状（2 段内容 + 2 个标量）进字段列表', () => {
    const shape = buildResultFieldShape({ before: 'a\nb', after: 'a\nc', path: 'x.tsx', ok: true });
    expect(shape).toHaveLength(4);
  });

  it('空对象与超多字段都不进（空结论另有文案，多了该用键值树）', () => {
    expect(buildResultFieldShape({})).toBeNull();
    const many = Object.fromEntries(
      Array.from({ length: MAX_FIELD_ROWS + 1 }, (_, i) => [`k${i}`, i]),
    );
    expect(buildResultFieldShape(many)).toBeNull();
  });

  it('数组与标量本身不是字段列表', () => {
    expect(buildResultFieldShape([1, 2])).toBeNull();
    expect(buildResultFieldShape(42)).toBeNull();
    expect(buildResultFieldShape(null)).toBeNull();
  });

  it('null 值显示为破折号而不是字符串 null', () => {
    const fields = buildResultFieldShape({ result: null, ok: true });
    expect(fields?.[0]).toMatchObject({ key: 'result', value: '—' });
  });

  it('首行为空时给出「（空）」而不是一片空白', () => {
    const fields = buildResultFieldShape({ before: '\n\ncontent' });
    expect(fields?.[0]?.value).toBe('（空）');
  });
});
