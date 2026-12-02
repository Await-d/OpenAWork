import { describe, expect, it } from 'vitest';

import type { MobileRunCodeCall } from '../chat/chat-message-content';
import { describeRunCodeCall, formatRunCodeResult } from '../chat/run-code-display';

/**
 * `run_code` 卡片的展示模型。
 *
 * 这些判据以前埋在 JSX 里，只能靠人眼看手机才知道对不对（本包没有组件测试设施）。
 * 抽成纯函数后，容易错的那几处 —— 失败该不该标红、结论取哪个字段、
 * 未知归类要不要吞掉 —— 都能被直接钉住。
 */
function makeCall(overrides: Partial<MobileRunCodeCall> = {}): MobileRunCodeCall {
  return {
    toolCallId: 'call-1',
    input: { code: 'return 1;' },
    isError: false,
    ...overrides,
  };
}

describe('run_code 展示模型', () => {
  it('成功时给出次数与缩进后的结论，且不标失败', () => {
    const display = describeRunCodeCall(
      makeCall({
        output: { ok: true, result: { a: 1 }, totalCalls: 3 },
      }),
    );

    expect(display.headerMeta).toBe('3 次子调用');
    expect(display.resultText).toBe('{\n  "a": 1\n}');
    expect(display.failed).toBe(false);
    expect(display.failureMessage).toBe('');
  });

  it('失败时标红，归类译成中文，说明原样保留', () => {
    const display = describeRunCodeCall(
      makeCall({
        output: {
          ok: false,
          totalCalls: 2,
          failure: {
            kind: 'replay-divergence',
            message: '上次已完成的 1 个副作用子调用在本次重放中没有被取回。',
          },
        },
      }),
    );

    expect(display.failed).toBe(true);
    // 这一句是用户唯一能知道「副作用可能已重复」的地方，不能丢。
    expect(display.failureMessage).toContain('没有被取回');
    expect(display.headerMeta).toBe('2 次子调用 · 重放不一致，副作用可能重复');
  });

  it('工具级 isError 也算失败（网关可能没给 ok 字段）', () => {
    const display = describeRunCodeCall(makeCall({ isError: true, output: { totalCalls: 0 } }));
    expect(display.failed).toBe(true);
  });

  it('未知归类原样展示，不吞掉线索', () => {
    const display = describeRunCodeCall(
      makeCall({ output: { ok: false, failure: { kind: 'brand-new-kind', message: 'x' } } }),
    );
    expect(display.failureKindLabel).toBe('brand-new-kind');
    expect(display.headerMeta).toContain('brand-new-kind');
  });

  it('字符串结论原样输出，不会被套上 JSON 引号', () => {
    expect(formatRunCodeResult('已经改好了')).toBe('已经改好了');
  });

  it('结论缺失时不产出占位文本（否则卡片会多出一块空白）', () => {
    expect(formatRunCodeResult(undefined)).toBe('');
    expect(formatRunCodeResult(null)).toBe('');
  });

  it('结论不可序列化时不抛错，给可读占位', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    // 不能是 [object Object]：那是把「结构化结果」显示成一句废话。
    expect(formatRunCodeResult(circular)).toBe('（结论无法序列化，已省略）');
  });

  it('代码从输入里取；缺字段时为空串', () => {
    expect(describeRunCodeCall(makeCall()).code).toBe('return 1;');
    expect(describeRunCodeCall(makeCall({ input: {} })).code).toBe('');
  });
});

describe('run_code 展示模型：明细与提示', () => {
  it('子调用明细中文化状态，并带上耗时与「已复用」标记', () => {
    const display = describeRunCodeCall(
      makeCall({
        output: {
          ok: true,
          totalCalls: 2,
          calls: [
            { tool: 'read', status: 'completed', preview: 'head…', durationMs: 12, resumed: true },
            { tool: 'write', status: 'error', preview: '失败原因', isError: true },
          ],
        },
      }),
    );

    expect(display.calls).toHaveLength(2);
    expect(display.calls[0]).toMatchObject({
      tool: 'read',
      statusLabel: '完成',
      durationMs: 12,
      resumed: true,
    });
    expect(display.calls[1]).toMatchObject({ tool: 'write', statusLabel: '失败' });
    // 头部要能一眼看出有几条失败。
    expect(display.headerMeta).toContain('1 失败');
  });

  it('明细被封顶时头部显示真实总数，而不是列表长度', () => {
    const display = describeRunCodeCall(
      makeCall({
        output: {
          ok: true,
          totalCalls: 210,
          calls: [{ tool: 'read', status: 'completed', preview: 'x' }],
          callsTruncated: 209,
        },
      }),
    );

    // 「210 次」配 1 行明细是对的（另一处有截断提示），不能显示成「1 次」。
    expect(display.headerMeta).toContain('210 次子调用');
  });

  it('日志与明细的截断分开说，不合成一句含糊的「部分省略」', () => {
    const display = describeRunCodeCall(
      makeCall({
        output: { ok: true, logsTruncated: 40, callsTruncated: 7 },
      }),
    );

    expect(display.truncatedNotice).toContain('40 条日志');
    expect(display.truncatedNotice).toContain('7 条子调用明细');
  });

  it('没有截断时不产出提示（否则每条正常结果都挂一句废话）', () => {
    const display = describeRunCodeCall(makeCall({ output: { ok: true } }));
    expect(display.truncatedNotice).toBe('');
  });

  it('有降级时提示结论基于预览，没有降级时不提示', () => {
    const degraded = describeRunCodeCall(makeCall({ output: { ok: true, degradedCalls: 2 } }));
    expect(degraded.degradedNotice).toContain('2 次');
    expect(degraded.degradedNotice).toContain('预览');

    const clean = describeRunCodeCall(makeCall({ output: { ok: true, degradedCalls: 0 } }));
    expect(clean.degradedNotice).toBe('');
  });

  it('日志只收非空字符串，非数组不炸', () => {
    const display = describeRunCodeCall(
      makeCall({ output: { ok: true, logs: ['[info] a', '', 42, null, '[warn] b'] } }),
    );
    expect(display.logs).toEqual(['[info] a', '[warn] b']);
  });
});

describe('子调用行的 index 口径', () => {
  it('保留原始数组下标，跳过脏数据后不整体前移', () => {
    const display = describeRunCodeCall(
      makeCall({
        output: {
          ok: true,
          calls: [
            { tool: 'read', status: 'completed', preview: 'a' },
            null,
            { tool: 'write', status: 'completed', preview: 'c' },
          ],
        },
      }),
    );

    // 第二条是脏数据被跳过，但 write 仍必须报 2（它在 calls[] 里的真实位置）。
    expect(display.calls.map((row) => row.index)).toEqual([0, 2]);
  });
});

/**
 * 结论的三种形态。
 *
 * 卡片靠这三个字段决定「默认折叠多长、要不要显式说『没有结论』」——
 * 判断错了，用户看到的就是一片空白（被读成还在跑）或者一个被硬截断的 JSON。
 */
describe('结论形态', () => {
  it('跑完没有结论时 resultEmpty 为 true', () => {
    expect(describeRunCodeCall(makeCall({ output: { ok: true, result: null } })).resultEmpty).toBe(
      true,
    );
    expect(describeRunCodeCall(makeCall({ output: { ok: true } })).resultEmpty).toBe(true);
  });

  it('有结论时给出首行摘要', () => {
    const display = describeRunCodeCall(
      makeCall({ output: { ok: true, result: '第一行结论\n第二行细节' } }),
    );
    expect(display.resultEmpty).toBe(false);
    expect(display.resultSummary).toBe('第一行结论');
  });

  it('超过 12 行的结论标记为长结论（默认折叠，可展开）', () => {
    const longResult = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    expect(
      describeRunCodeCall(makeCall({ output: { ok: true, result: longResult } })).resultLong,
    ).toBe(true);
    expect(
      describeRunCodeCall(makeCall({ output: { ok: true, result: '短结论' } })).resultLong,
    ).toBe(false);
  });
});

describe('原始输出兜底与解析', () => {
  it('output 是 JSON 字符串时剥壳解析，不把整份报文当成原始输出', () => {
    const display = describeRunCodeCall(
      makeCall({ output: JSON.stringify({ ok: true, result: { fileCount: 100 }, totalCalls: 3 }) }),
    );
    expect(display.parsedFromString).toBe(true);
    expect(display.rawOutputText).toBe('');
    expect(display.resultText).toContain('fileCount');
    expect(display.headerMeta).toContain('3 次子调用');
  });

  it('解析失败时给出原始输出，而不是假装「没有结论」', () => {
    const display = describeRunCodeCall(makeCall({ output: '{not-json' }));
    expect(display.rawOutputText).toBe('{not-json');
    // 关键：解析失败 ≠ 跑完没 return。两者的界面文案完全不同。
    expect(display.resultEmpty).toBe(true);
    expect(display.parsedFromString).toBe(false);
  });

  it('没有 output 时不产出原始输出（避免空卡片多一块空白）', () => {
    const display = describeRunCodeCall(makeCall());
    expect(display.rawOutputText).toBe('');
  });
});

describe('执行概览 chips', () => {
  it('按读/写/命令归类计数，零计数不出现', () => {
    const display = describeRunCodeCall(
      makeCall({
        output: {
          ok: true,
          result: '全部完成',
          calls: [
            { tool: 'glob', status: 'completed' },
            { tool: 'read', status: 'completed' },
            { tool: 'write', status: 'completed' },
            { tool: 'bash', status: 'error' },
          ],
        },
      }),
    );
    // 与卡片渲染同口径：`count > 0` 才拼数字，「结论」这类占位 chip 只显示标签。
    expect(
      display.insightChips.map((chip) =>
        chip.count > 0 ? `${chip.label} ${chip.count}` : chip.label,
      ),
    ).toEqual(['读 2', '写 1', '命令 1', '失败 1', '结论']);
  });

  it('结论体量与 Web 同口径（不足 1000 字符显示字符数）', () => {
    const display = describeRunCodeCall(makeCall({ output: { ok: true, result: 'abc' } }));
    expect(display.resultSizeLabel).toBe('3 字符');
  });

  it('没有子调用也没有结论时不产出任何 chip', () => {
    const display = describeRunCodeCall(makeCall({ output: { ok: true } }));
    expect(display.insightChips).toEqual([]);
  });
});
