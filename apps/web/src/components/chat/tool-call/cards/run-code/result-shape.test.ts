import { describe, expect, it } from 'vitest';

import {
  MAX_METRIC_FIELDS,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  buildMetricsShape,
  buildPathListShape,
  buildRowCardsShape,
  buildTableShape,
  describeRunCodeResultShape,
  detectRunCodeResultShape,
  looksLikeDiff,
  looksLikePath,
  resolveMetricTone,
} from './result-shape.js';

/**
 * 形状识别的判定全部收在这里。
 *
 * 与组件测试的分工：这里钉「认成什么形状、构造出什么视图数据」，组件测试只钉
 * 「形状怎么画」。形状识别是启发式的，所以**误判防护用例比正例更重要**——
 * 一个猜错的表格比一份键值树更难发现问题。
 */

describe('looksLikePath', () => {
  it('认相对路径与绝对路径', () => {
    expect(looksLikePath('src/a.ts')).toBe(true);
    expect(looksLikePath('/home/user/project/a.ts')).toBe(true);
    expect(looksLikePath('packages\\shared\\index.ts')).toBe(true);
  });

  it('URL 不是文件路径', () => {
    expect(looksLikePath('https://example.com/a/b')).toBe(false);
    expect(looksLikePath('http://example.com')).toBe(false);
  });

  it('一句话不是文件路径（即使含斜杠）', () => {
    expect(looksLikePath('已检查 12 个文件，确认 3 处 import 路径需要更新；')).toBe(false);
    expect(looksLikePath('a/b 是一条说明文字。')).toBe(false);
    expect(looksLikePath('')).toBe(false);
    expect(looksLikePath('a\nb/c')).toBe(false);
  });
});

describe('resolveMetricTone', () => {
  it('按词判定，不做子串匹配', () => {
    // `token` 含 `ok`，子串匹配会把它涂成成功色。
    expect(resolveMetricTone('token', 5)).toBeUndefined();
    expect(resolveMetricTone('okCount', 3)).toBe('ok');
    expect(resolveMetricTone('totalOk', 3)).toBe('ok');
    expect(resolveMetricTone('failedFiles', 2)).toBe('error');
  });

  it('零值计数不着色：`failed: 0` 是最需要一眼确认「没挂」的场景', () => {
    expect(resolveMetricTone('failed', 0)).toBeUndefined();
    expect(resolveMetricTone('errors', 0)).toBeUndefined();
    expect(resolveMetricTone('passed', 0)).toBeUndefined();
  });

  it('布尔只看真假，false 是「未发生」而不是「失败」', () => {
    expect(resolveMetricTone('verified', true)).toBe('ok');
    expect(resolveMetricTone('verified', false)).toBe('off');
  });

  it('字符串值不着色（语义不可推断）', () => {
    expect(resolveMetricTone('failed', 'yes')).toBeUndefined();
  });
});

describe('looksLikeDiff', () => {
  const unified = [
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,4 @@',
    ' const a = 1;',
    '+const b = 2;',
  ].join('\n');

  it('认 unified diff 的文件头', () => {
    expect(looksLikeDiff(unified)).toBe(true);
  });

  it('只有 hunk 头也算（缺文件头的片段）', () => {
    expect(looksLikeDiff('@@ -1,3 +1,4 @@\n a\n+b\n c')).toBe(true);
  });

  it('普通加号列表不是 diff', () => {
    expect(looksLikeDiff('+ 第一项\n+ 第二项\n+ 第三项')).toBe(false);
  });

  it('太短不判', () => {
    expect(looksLikeDiff('--- a\n+++ b')).toBe(false);
  });
});

describe('buildTableShape', () => {
  it('同构对象数组 → 表格', () => {
    const shape = buildTableShape([
      { file: 'src/a.ts', status: 'modified', additions: 12 },
      { file: 'src/b.ts', status: 'added', additions: 3 },
    ]);
    expect(shape?.kind).toBe('table');
    if (shape?.kind !== 'table') return;
    expect(shape.table.columns).toEqual(['file', 'status', 'additions']);
    expect(shape.rowCount).toBe(2);
    expect(shape.truncated).toBe(0);
    // 路径单元格走等宽；数字也走等宽。
    expect(shape.table.rows[0]?.[0]).toMatchObject({ text: 'src/a.ts', mono: true });
    expect(shape.table.rows[0]?.[2]).toMatchObject({ text: '12', mono: true });
  });

  it('布尔单元格渲染成徽章', () => {
    const shape = buildTableShape([
      { name: 'a', ok: true },
      { name: 'b', ok: false },
    ]);
    if (shape?.kind !== 'table') throw new Error('expected table');
    expect(shape.table.rows[0]?.[1]?.badge).toEqual({ label: '是', tone: 'ok' });
    expect(shape.table.rows[1]?.[1]?.badge).toEqual({ label: '否', tone: 'off' });
  });

  it('键集合不一致时降级（失败项多一个字段）', () => {
    expect(buildTableShape([{ path: 'a.ts' }, { path: 'b.ts', error: 'boom' }])).toBeNull();
  });

  it('值里有容器时降级', () => {
    expect(buildTableShape([{ a: [1, 2] }, { a: [3] }])).toBeNull();
  });

  it('单项数组不判表格（单行表格不如行卡）', () => {
    expect(buildTableShape([{ a: 1, b: 2 }])).toBeNull();
  });

  it('列数超上限时降级', () => {
    const wide: Record<string, number> = {};
    for (let index = 0; index <= MAX_TABLE_COLUMNS; index += 1) wide[`c${index}`] = index;
    expect(buildTableShape([wide, wide])).toBeNull();
  });

  it('行数超上限时截断并标注', () => {
    const rows = Array.from({ length: MAX_TABLE_ROWS + 5 }, (_, index) => ({
      index,
      name: `row-${index}`,
    }));
    const shape = buildTableShape(rows);
    if (shape?.kind !== 'table') throw new Error('expected table');
    expect(shape.rowCount).toBe(MAX_TABLE_ROWS + 5);
    expect(shape.truncated).toBe(5);
    expect(shape.table.rows).toHaveLength(MAX_TABLE_ROWS);
  });
});

describe('buildRowCardsShape', () => {
  it('以键为标识的映射对象 → 行卡', () => {
    const shape = buildRowCardsShape({
      'src/a.ts': { status: 'modified', additions: 12, verified: true },
      'src/b.ts': { status: 'added', additions: 3 },
    });
    if (shape?.kind !== 'rows') throw new Error('expected rows');
    expect(shape.rowCount).toBe(2);
    const first = shape.view.groups?.[0]?.rows[0];
    expect(first?.title).toBe('src/a.ts');
    // status 字段做成徽章；布尔同样做成徽章。
    // `modified` 是**事实陈述**而不是成功，所以落在中性档 `soft`；
    // `verified: true` 才是真正的成功信号。
    expect(first?.badges?.map((badge) => badge.tone)).toEqual(['soft', 'ok']);
    expect(first?.meta).toContain('additions: 12');
  });

  it('认不出的 status 用中性档，不涂成功色', () => {
    const shape = buildRowCardsShape({
      a: { status: 'modified' },
      b: { status: 'unknown-thing' },
    });
    if (shape?.kind !== 'rows') throw new Error('expected rows');
    expect(shape.view.groups?.[0]?.rows[0]?.badges?.[0]?.tone).toBe('soft');
    expect(shape.view.groups?.[0]?.rows[1]?.badges?.[0]?.tone).toBe('soft');
  });

  it('混进标量值时降级', () => {
    expect(buildRowCardsShape({ total: 12, files: { a: 1 } })).toBeNull();
  });

  it('单键不判行卡', () => {
    expect(buildRowCardsShape({ a: { x: 1 } })).toBeNull();
  });

  it('对象数组也走行卡（PTC 里最常见的形态）', () => {
    // `files.map(f => ({ path, meta }))`：表格判据要求「所有值都是标量」，
    // 嵌套字段会让它落空；行卡把嵌套值折成「字段: N 个字段」。
    const shape = buildRowCardsShape([
      { path: 'src/a.ts', meta: { size: 12 } },
      { path: 'src/b.ts', meta: { size: 34 } },
    ]);
    if (shape?.kind !== 'rows') throw new Error('expected rows');

    const rows = shape.view.groups?.[0]?.rows ?? [];
    expect(rows.map((row) => row.title)).toEqual(['src/a.ts', 'src/b.ts']);
    // 取作标题的字段不再在 meta 里重复一遍。
    expect(rows[0]?.meta?.some((line) => line.startsWith('path:'))).toBe(false);
    expect(rows[0]?.meta?.some((line) => line.startsWith('meta:'))).toBe(true);
  });

  it('对象数组没有标识字段时用序号兜底', () => {
    const shape = buildRowCardsShape([{ meta: { a: 1 } }, { meta: { b: 2 } }]);
    if (shape?.kind !== 'rows') throw new Error('expected rows');

    const rows = shape.view.groups?.[0]?.rows ?? [];
    expect(rows.map((row) => row.title)).toEqual(['#1', '#2']);
  });

  it('对象数组里混进非对象时降级', () => {
    expect(buildRowCardsShape([{ a: 1 }, 'oops'])).toBeNull();
  });
});

describe('buildPathListShape', () => {
  it('顶层字符串数组', () => {
    const shape = buildPathListShape(['src/a.ts', 'src/b.ts']);
    if (shape?.kind !== 'paths') throw new Error('expected paths');
    expect(shape.paths).toEqual(['src/a.ts', 'src/b.ts']);
    expect(shape.label).toBe('路径');
  });

  it('单键对象的数组值继承键名作为标签', () => {
    const shape = buildPathListShape({ files: ['src/a.ts', 'src/b.ts'] });
    if (shape?.kind !== 'paths') throw new Error('expected paths');
    expect(shape.label).toBe('files');
  });

  it('混进非路径字符串时降级（不静默丢条目）', () => {
    expect(buildPathListShape(['src/a.ts', '没有匹配结果'])).toBeNull();
  });

  it('多键对象不判路径（会丢掉其它键）', () => {
    expect(buildPathListShape({ files: ['a/b.ts'], total: 1 })).toBeNull();
  });

  it('空数组不判', () => {
    expect(buildPathListShape([])).toBeNull();
  });
});

describe('buildMetricsShape', () => {
  it('标量对象 → 指标条', () => {
    const shape = buildMetricsShape({ total: 12, passed: 10, failed: 0, verified: true });
    if (shape?.kind !== 'metrics') throw new Error('expected metrics');
    expect(shape.metrics.map((metric) => metric.key)).toEqual([
      'total',
      'passed',
      'failed',
      'verified',
    ]);
    expect(shape.metrics[1]?.tone).toBe('ok');
    // `failed: 0` 不着色。
    expect(shape.metrics[2]?.tone).toBeUndefined();
    expect(shape.metrics[3]?.value).toBe('是');
  });

  it('全是字符串时降级（指标条没有视觉收益）', () => {
    expect(buildMetricsShape({ note: 'a', hint: 'b' })).toBeNull();
  });

  it('含容器值时降级', () => {
    expect(buildMetricsShape({ total: 1, files: ['a.ts'] })).toBeNull();
  });

  it('含大段文本时降级（指标条把值放大，多行内容放不进去）', () => {
    // `{ before: '整份文件', path: 'a.tsx', applied: true }` 有 boolean，按原判据
    // 会被指标条接走——于是几百行内容被压进一个等宽小方块，换行还会被压平。
    // 这类必须让给 `fields`（一行一个字段 + 内容折叠）。
    expect(buildMetricsShape({ before: 'a\nb', path: 'x.tsx', applied: true })).toBeNull();
    expect(buildMetricsShape({ blob: 'x'.repeat(200), path: 'x.tsx', applied: true })).toBeNull();
  });

  it('字段数超上限时降级', () => {
    const wide: Record<string, number> = {};
    for (let index = 0; index <= MAX_METRIC_FIELDS; index += 1) wide[`k${index}`] = index;
    expect(buildMetricsShape(wide)).toBeNull();
  });
});

describe('detectRunCodeResultShape 分派顺序', () => {
  it('同构对象数组走表格', () => {
    expect(
      detectRunCodeResultShape([
        { a: 1, b: 2 },
        { a: 3, b: 4 },
      ]).kind,
    ).toBe('table');
  });

  it('映射对象走行卡', () => {
    expect(detectRunCodeResultShape({ a: { x: 1 }, b: { x: 2 } }).kind).toBe('rows');
  });

  it('单键路径数组走路径清单', () => {
    expect(detectRunCodeResultShape({ files: ['a/b.ts'] }).kind).toBe('paths');
  });

  it('标量对象走指标', () => {
    expect(detectRunCodeResultShape({ total: 1, passed: 1 }).kind).toBe('metrics');
  });

  it('认不出时退回键值树', () => {
    // 含容器值 → 既不是表格/行卡/路径/指标，也不是字段列表（容器会被 String()
    // 成 [object Object]，那是丢信息）。这类只能交给键值树。
    expect(detectRunCodeResultShape({ rows_: [[1, 2]], meta: { a: 1 } }).kind).toBe('json');
    expect(detectRunCodeResultShape('一段文本').kind).toBe('json');
    expect(detectRunCodeResultShape(42).kind).toBe('json');
    expect(detectRunCodeResultShape(null).kind).toBe('json');
  });

  it('单键标量对象走字段列表（一行一个字段比一层树更直接）', () => {
    expect(detectRunCodeResultShape({ report: '一段报告' }).kind).toBe('fields');
  });

  it('空对象 / 空数组走键值树（没有可结构化的内容）', () => {
    expect(detectRunCodeResultShape({}).kind).toBe('json');
    expect(detectRunCodeResultShape([]).kind).toBe('json');
  });
});

describe('describeRunCodeResultShape', () => {
  it('表格标注行列数', () => {
    const shape = detectRunCodeResultShape([
      { a: 1, b: 2 },
      { a: 3, b: 4 },
    ]);
    expect(describeRunCodeResultShape(shape)).toBe('表格 · 2 行 × 2 列');
  });

  it('截断时说明「显示前 N 行」', () => {
    const rows = Array.from({ length: MAX_TABLE_ROWS + 2 }, (_, index) => ({
      index,
      name: `n${index}`,
    }));
    expect(describeRunCodeResultShape(detectRunCodeResultShape(rows))).toContain('显示前 50 行');
  });

  it('键值树没有标签', () => {
    expect(describeRunCodeResultShape({ kind: 'json' })).toBe('');
  });
});
