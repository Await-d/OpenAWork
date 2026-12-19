import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COMPACTION_SETTINGS,
  compactionSettingsSchema,
  readCompactionSettings,
} from '../../compaction/compaction-policy.js';
import {
  hasReachedAutoCompactionThreshold,
  resolveCompactionThreshold,
} from '../../compaction/compaction-parity-contract.js';

describe('自动压缩阈值', () => {
  it.each([
    [31_999, 4_799],
    [32_000, 16_000],
    [128_000, 19_200],
    [200_000, 30_000],
  ])('窗口 %i 保留 %i token', (modelContextWindow, autoCompactBuffer) => {
    const threshold = resolveCompactionThreshold({
      modelContextWindow,
      modelMaxOutputTokens: 1_000,
    });
    const limit = modelContextWindow - autoCompactBuffer;
    expect(threshold).toMatchObject({ autoCompactBuffer, autoCompactThreshold: limit });
    expect(hasReachedAutoCompactionThreshold({ inputTokens: limit - 1 }, threshold)).toBe(false);
    expect(hasReachedAutoCompactionThreshold({ inputTokens: limit }, threshold)).toBe(true);
  });

  it('有效 buffer 替换默认余量；比例只能进一步收紧，并保留输出预算下界', () => {
    const model = { modelContextWindow: 200_000, modelMaxOutputTokens: 6_000 };
    expect(resolveCompactionThreshold({ ...model, autoCompactBuffer: '2%' })).toMatchObject({
      autoCompactBuffer: 6_000,
      autoCompactThreshold: 194_000,
    });
    expect(
      resolveCompactionThreshold({ ...model, autoCompactThresholdRatio: 0.99 })
        .autoCompactThreshold,
    ).toBe(170_000);
    expect(
      resolveCompactionThreshold({
        ...model,
        autoCompactBuffer: '2%',
        autoCompactThresholdRatio: 0.8,
        autoCompactPercentOverride: 75,
      }).autoCompactThreshold,
    ).toBe(145_500);
    expect(
      resolveCompactionThreshold({ ...model, autoCompactBuffer: 250_000 }).autoCompactThreshold,
    ).toBe(170_000);
  });
});

describe('compaction_policy_v1 的预留余量（buffer）', () => {
  it('accepts a percentage string as the compaction buffer', () => {
    const parsed = compactionSettingsSchema.safeParse({ buffer: '20%' });

    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.buffer : undefined).toBe('20%');
  });

  it('accepts an absolute token count as the compaction buffer', () => {
    const parsed = compactionSettingsSchema.safeParse({ buffer: 32_000 });

    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.buffer : undefined).toBe(32_000);
  });

  it('rejects degenerate percentages so auto compaction cannot be silently disabled', () => {
    // `"100%"` 意味着「永不触发」，那是 `auto: false` 的语义，不该伪装成一个余量配置。
    expect(compactionSettingsSchema.safeParse({ buffer: '100%' }).success).toBe(false);
    expect(compactionSettingsSchema.safeParse({ buffer: '0%' }).success).toBe(false);
    expect(compactionSettingsSchema.safeParse({ buffer: 'abc' }).success).toBe(false);
    expect(compactionSettingsSchema.safeParse({ buffer: '20' }).success).toBe(false);
    // 0 在 resolver 里等于「未配置」，在 schema 层就拒绝，避免静默回落默认值。
    expect(compactionSettingsSchema.safeParse({ buffer: 0 }).success).toBe(false);
  });

  it('falls back to the deprecated reserved value when buffer is absent', () => {
    // 历史行只写了 reserved：它以前声明出来却从未被消费，现在当作 buffer 读取。
    const settings = readCompactionSettings({ reserved: 50_000 });

    expect(settings.buffer).toBe(50_000);
  });

  it('prefers buffer over the deprecated reserved value', () => {
    const settings = readCompactionSettings({ buffer: '20%', reserved: 50_000 });

    expect(settings.buffer).toBe('20%');
  });

  it('treats reserved: 0 as unset rather than a zero buffer', () => {
    // 0 在 resolveCompactionBufferTokens 里同样被视为无效；读成「余量 0」会让
    // 触发点回到窗口上限，与「没配置」表现一致但语义误导。
    const settings = readCompactionSettings({ reserved: 0 });

    expect(settings.buffer).toBeUndefined();
  });

  it('keeps the default settings free of any buffer override', () => {
    expect(DEFAULT_COMPACTION_SETTINGS.buffer).toBeUndefined();
    expect(readCompactionSettings(undefined)).toEqual(DEFAULT_COMPACTION_SETTINGS);
  });
});
