import { afterEach, describe, expect, it } from 'vitest';
import {
  clearAllDiscoveredContextWindows,
  recordDiscoveredContextWindow,
  resolveEffectiveContextWindow,
} from '../../compaction/context-window-resolver.js';
import {
  hasReachedAutoCompactionThreshold,
  isCompactionThresholdReached,
  normalizeCompactionUsage,
  parsePercentageOverride,
  parsePositiveOverride,
  resolveCompactionBufferTokens,
  resolveCompactionThreshold,
  type CompactionTokenUsage,
} from '../../compaction/compaction-parity-contract.js';

afterEach(() => {
  clearAllDiscoveredContextWindows();
});

describe('auto compaction parity contract baseline', () => {
  it('keeps the lower runtime-discovered context window', () => {
    // Given
    recordDiscoveredContextWindow('user-1', 'model-1', 100_000, 128_000);

    // When
    const contextWindow = resolveEffectiveContextWindow('user-1', 'model-1', 128_000);

    // Then
    expect(contextWindow).toBe(100_000);
  });

  it('resolves the user override as the effective window when the preset is missing', () => {
    // Given / When
    const contextWindow = resolveEffectiveContextWindow(
      'user-relay',
      'relay-model',
      undefined,
      272_000,
    );

    // Then
    expect(contextWindow).toBe(272_000);
  });

  it('探底值按挡位分桶：无挡位上下文的探底值不压过显式挡位', () => {
    // Given：一次「无挡位」上下文里的探底（preset 缺失）
    recordDiscoveredContextWindow('user-relay-2', 'relay-model', 100_000, undefined);

    // When：另一个设了 400K 挡位的上下文解析窗口
    const contextWindow = resolveEffectiveContextWindow(
      'user-relay-2',
      'relay-model',
      undefined,
      400_000,
    );

    // Then：两个上下文互不污染 —— 挡位是用户显式声明的上限，不能被别的上下文的
    // 探底值压过去（历史实现按 `userId:modelId` 共享，这里会拿到 100_000，进而让
    // 「压缩过一次之后，别的对话莫名开始频繁触发压缩」）。
    // 代价是「未知 preset + 显式挡位」要多付一轮溢出：那一轮溢出后
    // `recordDiscoveredContextWindow` 会把 100K 记进**本挡位桶**，之后即正确。
    expect(contextWindow).toBe(400_000);

    // 同挡位下探底值照常生效（即自愈后的形态）
    recordDiscoveredContextWindow('user-relay-2', 'relay-model', 100_000, undefined, 400_000);
    expect(resolveEffectiveContextWindow('user-relay-2', 'relay-model', undefined, 400_000)).toBe(
      100_000,
    );
  });

  it('counts the normalized cache breakdown once when checking the threshold', () => {
    // Given
    const usage = {
      inputTokens: 60_000,
      outputTokens: 5_000,
      cacheReadTokens: 20_000,
      cacheWriteTokens: 5_000,
    };

    // When
    const normalized = normalizeCompactionUsage(usage);

    // Then
    expect(normalized).toEqual({
      inputTokens: 85_000,
      outputTokens: 5_000,
      totalTokens: 90_000,
    });
  });
});

describe('auto compaction reference threshold', () => {
  it('让 V2 stream gate 在 108K 进入 overflow recovery，而 107,999 保持当前 round', () => {
    // Given
    const input = {
      modelContextWindow: 128_000,
      modelMaxOutputTokens: 32_000,
    };

    // When
    const belowThreshold = isCompactionThresholdReached({ inputTokens: 107_999 }, input);
    const atThreshold = isCompactionThresholdReached({ inputTokens: 108_000 }, input);

    // Then
    expect(belowThreshold).toBe(false);
    expect(atThreshold).toBe(true);
  });

  it('V2 stream gate 不让 legacy reserved 设置改写 108K 阈值', () => {
    // Given
    const usage = { inputTokens: 108_000 };

    // When
    const reached = isCompactionThresholdReached(usage, {
      modelContextWindow: 128_000,
      modelMaxOutputTokens: 32_000,
    });

    // Then
    expect(reached).toBe(true);
  });

  it('triggers at exactly 85% for a 128K context', () => {
    // Given
    const threshold = resolveCompactionThreshold({
      modelContextWindow: 128_000,
      modelMaxOutputTokens: 32_000,
    });
    const belowThreshold = { inputTokens: 107_999 };
    const atThreshold = { inputTokens: 108_000 };

    // When
    const belowTriggers = hasReachedAutoCompactionThreshold(belowThreshold, threshold);
    const atThresholdTriggers = hasReachedAutoCompactionThreshold(atThreshold, threshold);

    // Then
    expect(threshold).toEqual({
      contextWindow: 128_000,
      effectiveContextWindow: 108_000,
      autoCompactThreshold: 108_000,
      autoCompactBuffer: 20_000,
    });
    expect(belowTriggers).toBe(false);
    expect(atThresholdTriggers).toBe(true);
  });

  it('honors model threshold ratio and context window override', () => {
    // 倍率必须真的比默认余量更严才会生效（reserve 是安全下限，只能被收紧）：
    // 400K 窗口 / 20K 输出 → 默认余量 120K（窗口 30%），reference = 280K；
    // ratio 0.6 → 380K × 0.6 = 228K < 280K，因此倍率生效。
    const threshold = resolveCompactionThreshold({
      modelContextWindow: 1_000_000,
      contextWindowOverride: 400_000,
      modelMaxOutputTokens: 20_000,
      autoCompactThresholdRatio: 0.6,
    });
    expect(threshold.contextWindow).toBe(400_000);
    expect(threshold.autoCompactThreshold).toBe(228_000);
  });

  it('uses the user override as the base window when the model preset is unknown', () => {
    // Given：从上游 /models 拉取、本地无同名元数据的模型没有 contextWindow 预设，
    // 此时用户挡位（如 272K/400K/1M）必须直接生效，而不是被 128K 兜底值压回。
    // When
    const threshold = resolveCompactionThreshold({
      contextWindowOverride: 272_000,
      modelMaxOutputTokens: 32_000,
    });

    // Then
    expect(threshold).toEqual({
      contextWindow: 272_000,
      effectiveContextWindow: 252_000,
      autoCompactThreshold: 231_200,
      autoCompactBuffer: 40_800,
    });
  });

  it('still lets a runtime-discovered limit tighten the override when the preset is unknown', () => {
    // Given / When
    const threshold = resolveCompactionThreshold({
      contextWindowOverride: 400_000,
      discoveredContextWindow: 150_000,
      modelMaxOutputTokens: 32_000,
    });

    // Then
    expect(threshold.contextWindow).toBe(150_000);
  });

  it('does not let the legacy reserved setting rewrite the automatic threshold', () => {
    // Given
    const input = {
      modelContextWindow: 128_000,
      modelMaxOutputTokens: 32_000,
      reservedTokens: 50_000,
    };

    // When
    const threshold = resolveCompactionThreshold(input);

    // Then
    expect(threshold.autoCompactThreshold).toBe(108_000);
  });

  it('user contextWindowOverride replaces the model preset; runtime discovery can still tighten it', () => {
    // Given：挡位是权威值——配置后直接作为有效窗口（可高于模型预设，
    // 预设只是 models.dev / 内置目录的估计）；运行时发现的真实上游
    // 限制仍然只能向下收紧。
    const raiseOverride = {
      modelContextWindow: 128_000,
      discoveredContextWindow: 256_000,
      contextWindowOverride: 200_000,
      modelMaxOutputTokens: 32_000,
      autoCompactPercentOverride: 99,
    };
    const lowerOverride = {
      modelContextWindow: 200_000,
      discoveredContextWindow: 150_000,
      contextWindowOverride: 160_000,
      modelMaxOutputTokens: 32_000,
      autoCompactPercentOverride: 80,
    };

    // When
    const raised = resolveCompactionThreshold(raiseOverride);
    const lowered = resolveCompactionThreshold(lowerOverride);

    // Then
    expect(raised).toEqual({
      contextWindow: 200_000,
      effectiveContextWindow: 180_000,
      autoCompactThreshold: 170_000,
      autoCompactBuffer: 30_000,
    });
    expect(lowered).toEqual({
      contextWindow: 150_000,
      effectiveContextWindow: 130_000,
      autoCompactThreshold: 104_000,
      autoCompactBuffer: 22_500,
    });
  });

  it('falls back safely when windows and overrides are missing or malformed', () => {
    // Given
    const input = {
      modelContextWindow: Number.NaN,
      discoveredContextWindow: -1,
      contextWindowOverride: 0,
      modelMaxOutputTokens: Number.POSITIVE_INFINITY,
      autoCompactPercentOverride: 101,
    };

    // When
    const threshold = resolveCompactionThreshold(input);

    // Then
    expect(threshold).toEqual({
      contextWindow: 128_000,
      effectiveContextWindow: 108_000,
      autoCompactThreshold: 108_000,
      autoCompactBuffer: 20_000,
    });
    expect(parsePositiveOverride('invalid')).toBeUndefined();
    expect(parsePercentageOverride('-10')).toBeUndefined();
  });

  it('triggers at 85% of the window by default instead of waiting for the output reserve', () => {
    // Given：200K 窗口 / 8K 输出预留。旧公式把「输出预留」当成触发余量，触发点落在
    // 192K（96%）——现场表现就是「快爆满才压缩」。现按产品要求对齐 grok 预留窗口 15%，
    // 触发点落在 170K（85%）。
    const threshold = resolveCompactionThreshold({
      modelContextWindow: 200_000,
      modelMaxOutputTokens: 8_000,
    });

    // Then
    expect(threshold.autoCompactBuffer).toBe(30_000);
    expect(threshold.autoCompactThreshold).toBe(170_000);
    expect(threshold.effectiveContextWindow).toBe(192_000);
    expect(threshold.autoCompactThreshold / threshold.contextWindow).toBeCloseTo(0.85, 2);
  });

  it('lets the reserve win over a high threshold ratio instead of stacking both', () => {
    // 倍率乘在「可用请求预算」（窗口 − 输出预留）上，再与「窗口 − 余量」取 min。
    // 把倍率直接乘在 reference 上会让高倍率反而把触发点推到窗口边缘。
    const threshold = resolveCompactionThreshold({
      modelContextWindow: 200_000,
      modelMaxOutputTokens: 8_000,
      autoCompactThresholdRatio: 0.95,
    });

    // reference = 200K − max(30K, 16K) = 170K；倍率阈值 = 192K × 0.95 = 182.4K。
    expect(threshold.autoCompactBuffer).toBe(30_000);
    expect(threshold.autoCompactThreshold).toBe(170_000);
  });

  it('accepts a percentage buffer that overrides the default share', () => {
    const threshold = resolveCompactionThreshold({
      modelContextWindow: 200_000,
      modelMaxOutputTokens: 8_000,
      autoCompactBuffer: '20%',
    });

    expect(threshold.autoCompactBuffer).toBe(40_000);
    expect(threshold.autoCompactThreshold).toBe(160_000);
  });

  it('accepts an absolute token buffer', () => {
    const threshold = resolveCompactionThreshold({
      modelContextWindow: 200_000,
      modelMaxOutputTokens: 8_000,
      autoCompactBuffer: 50_000,
    });

    expect(threshold.autoCompactBuffer).toBe(50_000);
    expect(threshold.autoCompactThreshold).toBe(150_000);
  });

  it('ignores a buffer that would leave no room, and never goes below the output reserve', () => {
    // 余量 >= 窗口等价于「永不触发」，回落默认值而不是静默停掉压缩。
    const tooLarge = resolveCompactionThreshold({
      modelContextWindow: 200_000,
      modelMaxOutputTokens: 8_000,
      autoCompactBuffer: 200_000,
    });
    expect(tooLarge.autoCompactBuffer).toBe(30_000);

    // 余量小于输出预留时抬到输出预留，否则提前压缩会把回复空间吃掉。
    const tooSmall = resolveCompactionThreshold({
      modelContextWindow: 200_000,
      modelMaxOutputTokens: 8_000,
      autoCompactBuffer: 1_000,
    });
    expect(tooSmall.autoCompactBuffer).toBe(8_000);
    expect(tooSmall.autoCompactThreshold).toBe(192_000);
  });

  it('applies the 16K floor at exactly 32K and only the share below it', () => {
    // 32K 窗口命中 2×16K 的下限判定 → 余量 16K，触发点落在 50%。
    const atFloor = resolveCompactionThreshold({
      modelContextWindow: 32_000,
      modelMaxOutputTokens: 4_000,
    });
    expect(atFloor.autoCompactBuffer).toBe(16_000);
    expect(atFloor.autoCompactThreshold).toBe(16_000);

    // 24K 窗口低于 2×16K → 只按 15% 份额算（3600）。
    const belowFloor = resolveCompactionThreshold({
      modelContextWindow: 24_000,
      modelMaxOutputTokens: 1_000,
    });
    expect(belowFloor.autoCompactBuffer).toBe(3_600);
    expect(belowFloor.autoCompactThreshold).toBe(20_400);
  });

  it('rejects malformed or degenerate buffer settings', () => {
    expect(resolveCompactionBufferTokens('20%', 200_000)).toBe(40_000);
    expect(resolveCompactionBufferTokens('12.5%', 200_000)).toBe(25_000);
    expect(resolveCompactionBufferTokens(' 20% ', 200_000)).toBe(40_000);
    expect(resolveCompactionBufferTokens('0%', 200_000)).toBeUndefined();
    expect(resolveCompactionBufferTokens('100%', 200_000)).toBeUndefined();
    expect(resolveCompactionBufferTokens('abc', 200_000)).toBeUndefined();
    expect(resolveCompactionBufferTokens(0, 200_000)).toBeUndefined();
    expect(resolveCompactionBufferTokens(-1, 200_000)).toBeUndefined();
    expect(resolveCompactionBufferTokens(200_000, 200_000)).toBeUndefined();
    expect(resolveCompactionBufferTokens(undefined, 200_000)).toBeUndefined();
  });
});

describe('provider usage normalization parity', () => {
  it.each([
    [
      'anthropic',
      {
        inputTokens: 98_000,
        outputTokens: 10_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 5_000,
        cacheTokensAreSeparate: false,
      },
    ],
    [
      'openai',
      {
        inputTokens: 73_000,
        outputTokens: 10_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 5_000,
      },
    ],
    ['gemini', { inputTokens: 73_000, outputTokens: 10_000, cacheReadTokens: 25_000 }],
    [
      'bedrock',
      {
        inputTokens: 98_000,
        outputTokens: 10_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 5_000,
        cacheTokensAreSeparate: false,
      },
    ],
  ] satisfies ReadonlyArray<readonly [string, CompactionTokenUsage]>)(
    'normalizes %s usage to the same threshold decision',
    (_provider, usage) => {
      // Given
      const threshold = resolveCompactionThreshold({
        modelContextWindow: 128_000,
        modelMaxOutputTokens: 32_000,
      });

      // When
      const normalized = normalizeCompactionUsage(usage);

      // Then
      expect(normalized.totalTokens).toBe(108_000);
      expect(hasReachedAutoCompactionThreshold(usage, threshold)).toBe(true);
    },
  );

  it('treats absent cache fields as zero without fabricating usage', () => {
    // Given
    const usage = { inputTokens: 94_999 };

    // When
    const normalized = normalizeCompactionUsage(usage);

    // Then
    expect(normalized).toEqual({
      inputTokens: 94_999,
      outputTokens: 0,
      totalTokens: 94_999,
    });
  });
});
