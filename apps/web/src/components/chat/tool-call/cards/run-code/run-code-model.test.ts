import { describe, expect, it } from 'vitest';

import {
  buildRunCodeResultView,
  buildRunCodeView,
  buildTimeline,
  formatRunCodeElapsed,
  looksLikeMarkdown,
  readErrorEnvelopeText,
  readProgress,
  resolveRunCodeHeadline,
  summarizeJsonValue,
} from './view-model.js';
import {
  DEFAULT_JSON_PREVIEW_OPTIONS,
  EXPANDED_JSON_PREVIEW_OPTIONS,
  buildJsonPreview,
  hasMoreJsonPreview,
} from './json-preview.js';

/**
 * 展示模型的判定全部收在这里。
 *
 * 这些用例钉的是「该显示成什么」，与 DOM 无关——比在组件测试里断言 class 名更稳，
 * 也更容易覆盖边界（空结论 / 纯 JSON 字符串 / 失败信封 / 缺耗时）。
 */
describe('buildRunCodeResultView 结论形态', () => {
  it('对象走 json 形态，摘要取前三个键', () => {
    const view = buildRunCodeResultView({ count: 2, files: ['a', 'b'], nested: { x: 1 } });
    expect(view.kind).toBe('json');
    expect(view.summary).toContain('count: 2');
    expect(view.summary).toContain('files: [2]');
    expect(view.summary).toContain('nested: {…}');
  });

  it('序列化后的 JSON 字符串也能拿到 json 形态（模型常先 stringify 再 return）', () => {
    const view = buildRunCodeResultView('{"ok":true,"n":3}');
    expect(view.kind).toBe('json');
    expect(view.value).toEqual({ ok: true, n: 3 });
  });

  it('markdown 报告走 markdown 形态', () => {
    const view = buildRunCodeResultView('## 结论\n\n- 第一项\n- 第二项');
    expect(view.kind).toBe('markdown');
  });

  it('普通多行日志保持 text 形态（markdown 会吞掉逐行结构）', () => {
    const view = buildRunCodeResultView('line one\nline two\nline three');
    expect(view.kind).toBe('text');
    expect(view.text).toContain('\n');
  });

  it('空结论是 empty，且没有摘要', () => {
    expect(buildRunCodeResultView(null).kind).toBe('empty');
    expect(buildRunCodeResultView('   ').kind).toBe('empty');
    expect(buildRunCodeResultView(undefined).summary).toBe('');
  });

  it('单个标量结论也能给出摘要', () => {
    expect(buildRunCodeResultView(42).summary).toBe('42');
    expect(buildRunCodeResultView('done').summary).toBe('done');
  });

  /**
   * 断串结论：出口已会修一次并写 `resultRecovered`，但老数据与绕过出口的读取
   * 路径（直接读 `part_v2`）拿到的仍是断串。前端必须自己再修一次，否则整份结论
   * 退化成 `<pre>` 里的一坨半截 JSON —— 这正是「很多 PTC 内容直接是原始报文」的来源。
   */
  it('被截断的 JSON 字符串修复成 json 形态并标记 recovered', () => {
    const full = JSON.stringify({ rows: [{ a: 1 }, { b: 2 }, { c: 3 }], total: 3 });
    const view = buildRunCodeResultView(full.slice(0, 20));

    expect(view.kind).toBe('json');
    expect(view.recovered).toBe(true);
    // 结构可读：至少拿到 rows 的前几项，而不是纯文本。
    expect(Array.isArray((view.value as { rows?: unknown }).rows)).toBe(true);
    expect(view.summary.length).toBeGreaterThan(0);
  });

  it('修不回来的断串仍退化成纯文本（不假装是结构）', () => {
    const view = buildRunCodeResultView(`not a container ${'x'.repeat(200)}`);

    expect(view.kind).toBe('text');
    expect(view.recovered).toBeUndefined();
  });

  it('正常 JSON 不带 recovered 标记（不误报「内容不完整」）', () => {
    expect(buildRunCodeResultView('{"a":1}').recovered).toBeUndefined();
  });
});

describe('looksLikeMarkdown 判据', () => {
  it('代码围栏单行也认', () => {
    expect(looksLikeMarkdown('```js\nconst a = 1;\n```')).toBe(true);
  });

  it('单行文本不判 markdown，避免把普通结论渲染成段落', () => {
    expect(looksLikeMarkdown('全部通过')).toBe(false);
  });

  it('表格 / 标题 / 列表都认', () => {
    expect(looksLikeMarkdown('a | b\n--- | ---\n1 | 2')).toBe(true);
    expect(looksLikeMarkdown('# 标题\n正文')).toBe(true);
    expect(looksLikeMarkdown('1. 第一步\n2. 第二步')).toBe(true);
  });
});

describe('summarizeJsonValue', () => {
  it('数组给长度与首项', () => {
    expect(summarizeJsonValue(['a.ts', 'b.ts'])).toBe('[2 项] a.ts');
  });

  it('空对象与空数组都有可读文案', () => {
    expect(summarizeJsonValue({})).toBe('{}');
    expect(summarizeJsonValue([])).toBe('[0 项]');
  });
});

describe('readErrorEnvelopeText', () => {
  it('只认单键 error 信封', () => {
    expect(readErrorEnvelopeText({ error: 'boom' })).toBe('boom');
  });

  it('多键对象不当信封（可能真是一份结构化结论）', () => {
    expect(readErrorEnvelopeText({ error: 'boom', code: 500 })).toBe('');
  });

  it('非字符串 / 数组 / 空值都返回空串', () => {
    expect(readErrorEnvelopeText({ error: { nested: true } })).toBe('');
    expect(readErrorEnvelopeText(['error'])).toBe('');
    expect(readErrorEnvelopeText(null)).toBe('');
  });
});

describe('buildRunCodeView', () => {
  const completed = {
    ok: true,
    result: { count: 1 },
    logs: ['a'],
    calls: [
      { tool: 'glob', status: 'completed', preview: 'a.ts', durationMs: 30 },
      { tool: 'grep', status: 'error', isError: true, preview: 'boom', durationMs: 10 },
    ],
    totalCalls: 2,
    degradedCalls: 0,
  };

  it('子调用状态中文化，失败数与未重跑数分开统计', () => {
    const view = buildRunCodeView({
      input: {},
      output: completed,
      visualState: 'completed',
    });
    expect(view.calls.map((call) => call.statusLabel)).toEqual(['完成', '失败']);
    expect(view.errorCount).toBe(1);
    expect(view.resumedCount).toBe(0);
    expect(view.headerMeta).toBe('2 个子调用 · 1 失败');
  });

  it('撞审批的 run_code 走「等待批准」而不是失败：pending 不计失败数、结论为空', () => {
    // 网关 `handlers/code.ts` 撞审批时的真实形状：整份 output 是对象，
    // 且 `ok: false` + `isError: true` 都是**控制流信号**而不是失败。
    const pendingOutput = {
      ok: false,
      result: { error: 'bash 需要用户批准，run_code 已暂停。' },
      logs: [],
      calls: [
        { tool: 'glob', status: 'completed', preview: 'a.ts', durationMs: 30 },
        { tool: 'bash', status: 'pending', isError: true, preview: '等待用户批准。' },
      ],
      totalCalls: 2,
      degradedCalls: 0,
      failure: { kind: 'pending-approval', message: 'bash 需要用户批准，run_code 已暂停。' },
    };
    const view = buildRunCodeView({
      input: {},
      output: pendingOutput,
      // trace-codec 对 isError:true 的 pending 结果算出 status='failed'；
      // 「是否在等批准」必须由 output 里的 pending 信号纠正回来。
      visualState: 'failed',
    });
    expect(view.pendingApproval).toBe(true);
    expect(view.pendingCount).toBe(1);
    expect(view.pendingTools).toEqual(['bash']);
    // 「待审批」不是失败：失败数必须为 0，否则头部会自相矛盾
    // （「1 失败」配同一行的「待审批」）。
    expect(view.errorCount).toBe(0);
    expect(view.failed).toBe(false);
    expect(view.headerMeta).toBe('2 个子调用 · 1 待审批');
    // 等批准时没有结论：`{ error }` 是流程提示，铺成键值树会让人以为脚本返回了错误对象。
    expect(view.result.kind).toBe('empty');
    expect(resolveRunCodeHeadline(view)).toBe('等待批准：bash');
  });

  it('没有 output 时退回实时快照，且不重复渲染', () => {
    const view = buildRunCodeView({
      input: { _batchProgress: { subTools: [{ tool: 'read', status: 'running' }] } },
      output: undefined,
      visualState: 'running',
    });
    expect(view.calls).toHaveLength(1);
    expect(view.calls[0]?.statusLabel).toBe('进行中');
  });

  it('落库结果优先于实时快照', () => {
    const view = buildRunCodeView({
      input: { _batchProgress: { subTools: [{ tool: 'live-only', status: 'running' }] } },
      output: completed,
      visualState: 'completed',
    });
    expect(view.calls.map((call) => call.tool)).toEqual(['glob', 'grep']);
  });

  it('明细被封顶时头部取真实总数', () => {
    const view = buildRunCodeView({
      input: {},
      output: { ...completed, totalCalls: 210, callsTruncated: 209 },
      visualState: 'completed',
    });
    expect(view.totalCalls).toBe(210);
    expect(view.callsTruncated).toBe(209);
  });

  it('失败信封降级成纯文本结论（失败时用户只想看原因）', () => {
    const view = buildRunCodeView({
      input: {},
      output: {
        ok: false,
        result: { error: 'boom' },
        failure: { kind: 'exception', message: 'boom' },
      },
      visualState: 'failed',
    });
    expect(view.failed).toBe(true);
    expect(view.result.kind).toBe('text');
    expect(view.result.text).toBe('boom');
    expect(view.failureKindLabel).toBe('代码抛错');
  });

  it('未知 failure kind 原样保留', () => {
    const view = buildRunCodeView({
      input: {},
      output: { ok: false, result: null, failure: { kind: 'future', message: 'x' } },
      visualState: 'failed',
    });
    expect(view.failureKindLabel).toBe('future');
  });

  it('无子调用时耗时退回工具级 durationMs', () => {
    const view = buildRunCodeView({
      input: { code: 'return 1;' },
      output: { ok: true, result: 1 },
      visualState: 'completed',
      durationMs: 1500,
    });
    expect(view.timelineTotalMs).toBe(0);
    expect(view.elapsedMs).toBe(1500);
    expect(formatRunCodeElapsed(view.elapsedMs)).toBe('1.5s');
  });

  it('运行中读出进度，结算后不再显示进度（改用真实总数）', () => {
    const running = buildRunCodeView({
      input: { _batchProgress: { completedCount: 2, totalCount: 5, subTools: [] } },
      output: undefined,
      visualState: 'running',
    });
    expect(running.progress).toEqual({ completed: 2, total: 5 });
    // 「子调用 2/5」而不是「已完成 2/5」：后者读起来像「整个任务完成」，而卡片
    // 此刻仍在执行（代码块正标着「执行中」），两个标签并排会自相矛盾。
    expect(running.headerMeta).toBe('子调用 2/5');

    const settled = buildRunCodeView({
      input: {},
      output: completed,
      visualState: 'completed',
    });
    expect(settled.progress).toBeNull();
  });
});

describe('readProgress', () => {
  it('缺 totalCount 或非正数时返回 null', () => {
    expect(readProgress({ completedCount: 1 })).toBeNull();
    expect(readProgress({ completedCount: 1, totalCount: 0 })).toBeNull();
    expect(readProgress(undefined)).toBeNull();
  });

  it('completed 被夹在 [0, total] 内', () => {
    expect(readProgress({ completedCount: 9, totalCount: 4 })).toEqual({ completed: 4, total: 4 });
    expect(readProgress({ completedCount: -3, totalCount: 4 })).toEqual({ completed: 0, total: 4 });
  });
});

describe('buildTimeline', () => {
  it('按耗时算占比，缺耗时的段保留但占比为 0', () => {
    const view = buildRunCodeView({
      input: {},
      output: {
        ok: true,
        result: 1,
        calls: [
          { tool: 'slow', status: 'completed', durationMs: 75 },
          { tool: 'unknown', status: 'completed' },
          { tool: 'fast', status: 'completed', durationMs: 25 },
        ],
      },
      visualState: 'completed',
    });
    expect(view.timelineTotalMs).toBe(100);
    expect(view.timeline.map((segment) => segment.ratio)).toEqual([0.75, 0, 0.25]);
    expect(view.timeline).toHaveLength(3);
  });

  it('全都没有耗时时总耗时为 0（调用方据此不画耗时条）', () => {
    const { segments, totalMs } = buildTimeline([]);
    expect(segments).toHaveLength(0);
    expect(totalMs).toBe(0);
  });
});

describe('resolveRunCodeHeadline', () => {
  it('优先用结论摘要', () => {
    const view = buildRunCodeView({
      input: {},
      output: { ok: true, result: { file: 'a.ts' } },
      visualState: 'completed',
    });
    expect(resolveRunCodeHeadline(view)).toContain('file: a.ts');
  });

  it('结论为空时给明确文案，而不是空串（空串会让收起态什么都不显示）', () => {
    const view = buildRunCodeView({
      input: {},
      output: { ok: true, result: null },
      visualState: 'completed',
    });
    expect(resolveRunCodeHeadline(view)).toBe('（没有返回结论）');
  });
});

describe('buildJsonPreview', () => {
  it('普通对象按原结构展开', () => {
    const node = buildJsonPreview({ a: 1, b: 'x', c: [true, null] });
    expect(node.kind).toBe('object');
    if (node.kind !== 'object') return;
    expect(node.entries.map((entry) => entry.key)).toEqual(['a', 'b', 'c']);
    const c = node.entries[2]?.value;
    expect(c?.kind).toBe('array');
    if (c?.kind === 'array') expect(c.items).toHaveLength(2);
  });

  it('超过深度上限的容器标成省略，而不是静默截断', () => {
    const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } };
    const node = buildJsonPreview(deep, { ...DEFAULT_JSON_PREVIEW_OPTIONS, maxDepth: 2 });
    expect(hasMoreJsonPreview(node)).toBe(true);
    const json = JSON.stringify(node);
    expect(json).toContain('"reason":"depth"');
  });

  it('超过条目上限时记录 omitted 数量', () => {
    const wide = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, i]));
    const node = buildJsonPreview(wide, { ...DEFAULT_JSON_PREVIEW_OPTIONS, maxEntries: 3 });
    if (node.kind !== 'object') throw new Error('expected object');
    expect(node.entries).toHaveLength(3);
    expect(node.omitted).toBe(7);
  });

  it('长字符串保留完整原文，只标 truncated（展开时才能拿回来）', () => {
    const long = 'x'.repeat(500);
    const node = buildJsonPreview(long, { ...DEFAULT_JSON_PREVIEW_OPTIONS, maxStringLength: 10 });
    if (node.kind !== 'string') throw new Error('expected string');
    expect(node.truncated).toBe(true);
    expect(node.value).toHaveLength(500);
  });

  it('节点预算耗尽后剩余节点降级为省略', () => {
    const huge = Array.from({ length: 200 }, (_, i) => ({ i }));
    const node = buildJsonPreview(huge, { ...DEFAULT_JSON_PREVIEW_OPTIONS, maxNodes: 10 });
    expect(hasMoreJsonPreview(node)).toBe(true);
    expect(JSON.stringify(node)).toContain('"reason":"budget"');
  });

  it('展开档能显示更多内容', () => {
    const wide = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i]));
    const compact = buildJsonPreview(wide);
    const expanded = buildJsonPreview(wide, EXPANDED_JSON_PREVIEW_OPTIONS);
    if (compact.kind !== 'object' || expanded.kind !== 'object') throw new Error('expected object');
    expect(compact.omitted).toBe(30);
    expect(expanded.omitted).toBe(0);
  });

  it('标量根节点也能处理（不因不是容器而抛错）', () => {
    expect(buildJsonPreview(1).kind).toBe('number');
    expect(buildJsonPreview(null).kind).toBe('null');
    expect(buildJsonPreview(true).kind).toBe('boolean');
  });
});
