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
