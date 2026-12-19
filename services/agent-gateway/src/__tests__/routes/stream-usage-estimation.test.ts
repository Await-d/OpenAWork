/**
 * 流式用量兜底估算：当 provider 流式响应不回 usage（token 全 0）时，
 * stream-model-round 用 ~4 字符/token 的粗略口径从入参消息 / 助手文本估算，
 * 保证 executor/reviewer 这类走完整 stream 协议的层不会「用了却统计为 0」。
 */

import { describe, expect, it } from 'vitest';
import {
  estimateTokensFromText,
  estimateModelMessagesTokens,
  estimateProviderRequestTokens,
  estimateTokensWithCjkWeight,
  createMessagePrefixFingerprints,
  createRequestShapeFingerprint,
  estimateRequestTokensFromMeasuredAnchor,
  resolveModelRoundOverflowUsage,
  resolveModelRoundOverflow,
} from '../../routes/stream-model-round.js';
import type { StreamUsageSummary } from '../../routes/stream-usage.js';
import { resolveMeasuredRequestContext } from '../../routes/stream-model-request.js';

describe('estimateTokensFromText', () => {
  it('拉丁文本按 ~4 字符/token 估算，中文按近似每字一个 token 估算', () => {
    expect(estimateTokensFromText('x'.repeat(40))).toBe(10);
    expect(estimateTokensFromText('abc')).toBe(1); // ceil(3/4)
    expect(estimateTokensFromText('中'.repeat(40))).toBe(40);
    expect(estimateTokensWithCjkWeight('abc中文')).toBe(3);
  });

  it('空 / null / undefined 返回 0', () => {
    expect(estimateTokensFromText('')).toBe(0);
    expect(estimateTokensFromText(null)).toBe(0);
    expect(estimateTokensFromText(undefined)).toBe(0);
  });
});

describe('estimateModelMessagesTokens', () => {
  it('累加各消息 content（字符串）长度后估算', () => {
    const messages = [
      { role: 'user', content: 'a'.repeat(40) }, // 40 chars
      { role: 'assistant', content: 'b'.repeat(40) }, // 40 chars
    ];
    // 总 80 chars → 20 tokens
    expect(estimateModelMessagesTokens(messages)).toBe(20);
  });

  it('content 为结构化 parts 时按 JSON 序列化长度估算', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];
    const expected = Math.ceil(JSON.stringify(messages[0]!.content).length / 4);
    expect(estimateModelMessagesTokens(messages)).toBe(expected);
  });

  it('空数组返回 0', () => {
    expect(estimateModelMessagesTokens([])).toBe(0);
  });
});

describe('estimateProviderRequestTokens', () => {
  it('估算完整 system + messages + tools 请求且可正常超过 50K', () => {
    const input = {
      system: [{ role: 'system', content: 's'.repeat(80_000) }],
      messages: [{ role: 'user', content: 'm'.repeat(120_000) }],
      tools: [{ name: 'tool', schema: { description: 't'.repeat(40_000) } }],
    };

    expect(estimateProviderRequestTokens(input)).toBe(Math.ceil(JSON.stringify(input).length / 4));
    expect(estimateProviderRequestTokens(input)).toBeGreaterThan(50_000);
  });

  it('完整请求估算不会把中文按四分之一权重低估', () => {
    const input = {
      system: [],
      messages: [{ role: 'user', content: '中'.repeat(40) }],
      tools: [],
    };

    expect(estimateProviderRequestTokens(input)).toBeGreaterThanOrEqual(40);
  });
});

describe('measured usage anchor', () => {
  const prefix = [{ role: 'user', content: '已发送历史' }];
  const requestShape = createRequestShapeFingerprint({ system: ['system'], tools: [] });
  const prefixShape = createMessagePrefixFingerprints(prefix)[0]!;
  const current = {
    providerId: 'openai',
    modelId: 'model-a',
    requestShape,
    messagePrefixShapes: createMessagePrefixFingerprints([
      ...prefix,
      { role: 'user', content: '新增中文' },
    ]),
  };
  const anchor = {
    source: 'provider' as const,
    status: 'final' as const,
    providerId: 'openai',
    modelId: 'model-a',
    inputTokens: 500,
    inputMessageCount: 1,
    requestShape,
    messagePrefixShape: prefixShape,
  };

  it('只对已确认的同身份实测锚点估算其后新增消息', () => {
    expect(
      estimateRequestTokensFromMeasuredAnchor({
        anchors: [anchor],
        current,
        system: ['system'],
        messages: [...prefix, { role: 'user', content: '新增中文' }],
        tools: [],
      }),
    ).toBe(
      500 +
        estimateProviderRequestTokens({
          system: [],
          messages: [{ role: 'user', content: '新增中文' }],
          tools: [],
        }),
    );
  });

  it('选择匹配候选中覆盖历史最长的有效实测锚点', () => {
    const longerPrefix = [...prefix, { role: 'assistant', content: '上轮回复' }];
    const longerShape = createMessagePrefixFingerprints(longerPrefix).at(-1);
    expect(longerShape).toBeDefined();
    expect(
      estimateRequestTokensFromMeasuredAnchor({
        anchors: [
          anchor,
          { ...anchor, inputTokens: 900, inputMessageCount: 2, messagePrefixShape: longerShape },
        ],
        current: {
          ...current,
          messagePrefixShapes: createMessagePrefixFingerprints([
            ...longerPrefix,
            { role: 'user', content: '新增中文' },
          ]),
        },
        system: ['system'],
        messages: [...longerPrefix, { role: 'user', content: '新增中文' }],
        tools: [],
      }),
    ).toBe(
      900 +
        estimateProviderRequestTokens({
          system: [],
          messages: [{ role: 'user', content: '新增中文' }],
          tools: [],
        }),
    );
  });

  it('初始实测量与最近可复用响应时间取自匹配前缀', () => {
    const result = resolveMeasuredRequestContext({
      anchors: [
        { ...anchor, inputTokens: 300, modelId: 'other-model' },
        { ...anchor, createdAt: 100 },
        { ...anchor, inputTokens: 600, createdAt: 200 },
        { ...anchor, inputTokens: 800, createdAt: 300, messagePrefixShape: 'different-history' },
      ],
      current,
      system: ['system'],
      messages: [...prefix, { role: 'user', content: '新增中文' }],
      tools: [],
    });
    expect(result).toMatchObject({ cycleStartTokens: 500, anchorCreatedAt: 200 });
  });

  it.each([
    { source: 'estimated' as const },
    { status: 'error' as const },
    { modelId: 'model-b' },
    { variant: 'reasoning-high' },
    { agentId: 'different-agent' },
    { requestShape: 'different-system-or-tools' },
    { messagePrefixShape: 'different-history' },
  ])('锚点无效时回退，不返回估算结果 %#', (override) => {
    expect(
      estimateRequestTokensFromMeasuredAnchor({
        anchors: [{ ...anchor, ...override }],
        current,
        system: ['system'],
        messages: [...prefix, { role: 'user', content: '新增中文' }],
        tools: [],
      }),
    ).toBeUndefined();
  });
});

describe('轮末 overflow usage anchor', () => {
  it('只用 anchor 填补缺失输入，并明确标记估算且不重复计入 cache', () => {
    const usage: StreamUsageSummary = {
      inputTokens: 0,
      outputTokens: 120,
      totalTokens: 120,
      cacheReadTokens: 700,
      cacheWriteTokens: 30,
    };

    expect(resolveModelRoundOverflowUsage(usage, 1_400)).toEqual({
      inputTokens: 1_400,
      outputTokens: 120,
      totalTokens: 1_520,
      source: 'estimated',
      cacheTokensAreSeparate: false,
    });
  });

  it('轮末 overflow 判定使用 anchor 补齐的估算输入，而不把低报 usage 当成实测', () => {
    const incompleteUsage: StreamUsageSummary = {
      inputTokens: 0,
      outputTokens: 100,
      totalTokens: 100,
      source: 'provider',
    };
    const overflowUsage = resolveModelRoundOverflowUsage(incompleteUsage, 9_000);

    expect(
      resolveModelRoundOverflow({
        usage: incompleteUsage,
        effectiveContextWindow: 10_000,
        modelMaxOutputTokens: 1_000,
        contextLimitError: null,
      }),
    ).toBe(false);
    expect(
      resolveModelRoundOverflow({
        usage: overflowUsage,
        effectiveContextWindow: 10_000,
        modelMaxOutputTokens: 1_000,
        contextLimitError: null,
      }),
    ).toBe(true);
    expect(overflowUsage?.source).toBe('estimated');
  });

  it('保留 provider 已报告的正输入用量，不让 anchor 覆盖 measured usage', () => {
    const measured: StreamUsageSummary = {
      inputTokens: 900,
      outputTokens: 100,
      totalTokens: 1_000,
      source: 'provider',
      cacheReadTokens: 400,
    };

    expect(resolveModelRoundOverflowUsage(measured, 2_000)).toBe(measured);
  });

  it('没有可用 anchor 时原样保留既有估算', () => {
    const estimated: StreamUsageSummary = {
      inputTokens: 250,
      outputTokens: 20,
      totalTokens: 270,
      source: 'estimated',
    };

    expect(resolveModelRoundOverflowUsage(estimated, undefined)).toBe(estimated);
  });
});
