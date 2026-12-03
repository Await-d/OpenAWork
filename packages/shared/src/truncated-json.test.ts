import { describe, expect, it } from 'vitest';

import { parseJsonTolerant, repairTruncatedJson } from './truncated-json.js';

/**
 * 截断 JSON 的结构修复。
 *
 * 锁四件事：能救的救得回来（对象 / 数组 / 字符串内截断）、救不回来的老实返回 null
 * （单值超限 / 标量）、修复结果一定是**合法容器**（调用方可以直接铺键值树）、
 * 以及「先直通再修复」的两档语义（`truncated` 标记）。
 */
describe('repairTruncatedJson', () => {
  it('对象截断在数组中间时救回切点之前的字段', () => {
    const full = { rows: [1, 2, 3, 4, 5], total: 5 };
    const cut = JSON.stringify(full).slice(0, 20);

    const repaired = repairTruncatedJson(cut);

    expect(repaired).not.toBeNull();
    // 结构可读：是一个对象，`rows` 至少拿到前几项。
    expect(typeof repaired).toBe('object');
    expect(Array.isArray(repaired)).toBe(false);
    const rows = (repaired as { rows?: unknown }).rows;
    expect(Array.isArray(rows)).toBe(true);
    expect((rows as unknown[]).length).toBeGreaterThan(0);
    // 尾部字段丢失是物理事实，不能凭空出现。
    expect((repaired as { total?: unknown }).total).toBeUndefined();
  });

  it('顶层数组同样能救（旧实现只处理对象）', () => {
    const cut = JSON.stringify(Array.from({ length: 50 }, (_unused, i) => i)).slice(0, 20);

    const repaired = repairTruncatedJson(cut);

    expect(Array.isArray(repaired)).toBe(true);
    expect((repaired as unknown[]).length).toBeGreaterThan(0);
  });

  it('截断在值字符串中间时补上收尾引号，保住已收到的正文', () => {
    const cut = '{"name":"这是一段很长';

    const repaired = repairTruncatedJson(cut) as { name?: string } | null;

    // 丢掉整个字段会让「已收到的正文」白费，补引号更诚实。
    expect(repaired?.name).toBe('这是一段很长');
  });

  it('截断在半个 \\u 转义里时丢弃该转义，不产生非法 JSON', () => {
    const cut = '{"a":1,"b":"\\u4e2';

    const repaired = repairTruncatedJson(cut) as Record<string, unknown> | null;

    expect(repaired).toEqual({ a: 1, b: '' });
  });

  it('截断在键中间时回退到最后一个完整值', () => {
    // 停在键里时不能补引号（`{"a":1,"blo"` 仍非法），只能退回上一个值边界。
    expect(repairTruncatedJson('{"a":1,"blo')).toEqual({ a: 1 });
  });

  it('超过修复上限的输入直接返回 null（不为垃圾串付扫描成本）', () => {
    const huge = `{"a":${'1'.repeat(400_001)}`;

    expect(repairTruncatedJson(huge)).toBeNull();
  });

  it('顶层是标量时返回 null（无从补闭合）', () => {
    expect(repairTruncatedJson('12345')).toBeNull();
    expect(repairTruncatedJson('"just a string"')).toBeNull();
    expect(repairTruncatedJson('tru')).toBeNull();
  });

  it('本来就是合法 JSON 时原样返回（修复是幂等的）', () => {
    expect(repairTruncatedJson('{"a":1}')).toEqual({ a: 1 });
    expect(repairTruncatedJson('[1,2]')).toEqual([1, 2]);
  });

  it('修复结果一定可再次 JSON 序列化（调用方据此铺键值树）', () => {
    const cut = JSON.stringify({ rows: Array.from({ length: 200 }, (_unused, i) => ({ i })) });

    const repaired = repairTruncatedJson(cut.slice(0, 120));

    expect(repaired).not.toBeNull();
    expect(() => JSON.stringify(repaired)).not.toThrow();
  });
});

describe('parseJsonTolerant', () => {
  it('合法 JSON 走直通，truncated 为 false', () => {
    expect(parseJsonTolerant('{"a":1}')).toEqual({ value: { a: 1 }, truncated: false });
  });

  it('非法但可修复时 truncated 为 true（调用方必须据此提示内容不完整）', () => {
    const parsed = parseJsonTolerant('{"a":1,"b":');

    expect(parsed?.truncated).toBe(true);
    expect(parsed?.value).toEqual({ a: 1 });
  });

  it('剥一层 JSON 字符串信封后按容器解析', () => {
    const envelope = JSON.stringify(JSON.stringify({ a: 1 }));

    expect(parseJsonTolerant(envelope)).toEqual({ value: { a: 1 }, truncated: false });
  });

  it('裸文本 / 修复不出容器时返回 null（bash 输出不该进 JSON 解析）', () => {
    expect(parseJsonTolerant('No files found')).toBeNull();
    expect(parseJsonTolerant('')).toBeNull();
    expect(parseJsonTolerant('{"blob":"' + 'x'.repeat(400_000))).toBeNull();
  });
});
