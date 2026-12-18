/**
 * ComposerStatsBar 的数据组装层：把统计快照摊平成有序的渲染项 + 详情面板分组。
 *
 * 组装与渲染分离的理由：优先级表、格式化、颜色语义、命中率推导都属于数据决策，
 * 留在组件里会让渲染逻辑被大量条件分支淹没。
 *
 * 信息架构（与产品设计稿 C + D 对齐）：
 *   单行 = 一条 token 构成堆叠条 + 图例 + 尾部指标 + 「详情」入口；
 *   详情 = 展开面板，承载完整的 Token 用量与会话统计账单。
 *
 * 优先级约定：数值越大越先被裁掉，0 表示永不隐藏（详见 composer-stats-bar-fit.ts）。
 */

import type { StatsBarItemKind } from './composer-stats-bar-fit.js';

// ─── 裁剪优先级 ──────────────────────────────────────────────────────────────

const PRIORITY = {
  /** 堆叠条与上下文占用是「一眼判断成本 / 容量」的锚点，永不隐藏。 */
  anchor: 0,
  /**
   * 上下文绝对用量（`44.8K/128K`）。比图例更晚被裁：容量还剩多少是「能不能继续
   * 聊下去」的判断依据，比省钱读数更硬；但窄屏下仍优先保百分比与占用条。
   */
  contextSize: 4,
  /** 图例三项按「省钱 > 全价 > 产出」的价值序排列，靠后的先掉。 */
  legendCache: 6,
  legendMiss: 10,
  legendOutput: 14,
  /** 尾部指标：轮数比速度更常被读，先掉速度。 */
  turns: 22,
  speed: 28,
  /** 「* 估算」脚注——对应信息已写进各项 tooltip。 */
  note: 80,
} as const;

// ─── 语义色彩 ────────────────────────────────────────────────────────────────

/**
 * 堆叠条的三段语义色。刻意只有三种：绿=命中缓存（省钱）、蓝=未命中（全价）、
 * 靛=产出。缓存写入复用未命中的蓝色系（同为「新进入上下文」的 token）。
 */
const COLOR_CACHE_READ = 'var(--success)';
const COLOR_CACHE_WRITE = 'var(--contrast)';
const COLOR_MISS = 'var(--aux)';
const COLOR_OUTPUT = 'var(--accent)';

// ─── 格式化 ──────────────────────────────────────────────────────────────────

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/**
 * 更紧凑的 token 读数：整数不带小数位（`200K` / `1M`），非整数保留一位（`44.8K`）。
 *
 * 专供「已用 / 上限」并排显示的场合。窗口上限几乎总是整齐值，用
 * {@link formatTokenCount} 会渲染成 `1.00M` / `200.0K`，零尾白白吃掉单行预算。
 */
export function formatTokenCountCompact(n: number): string {
  const trimDecimal = (value: number): string => {
    if (Number.isInteger(value)) return String(value);
    const fixed = value.toFixed(1);
    return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed;
  };
  if (n >= 1_000_000) return `${trimDecimal(n / 1_000_000)}M`;
  if (n >= 1_000) return `${trimDecimal(n / 1_000)}K`;
  return String(n);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

export function formatDurationLong(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem}s`;
}

/** 详情面板用的人类可读时长：`6 分 23 秒` / `4.0 秒`。 */
export function formatDurationHuman(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)} 秒`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  if (min < 60) return `${min} 分 ${rem} 秒`;
  const hour = Math.floor(min / 60);
  return `${hour} 小时 ${min % 60} 分`;
}

// ─── 类型 ────────────────────────────────────────────────────────────────────

export interface ComposerStatsData {
  /** 累计估算费用（美元）。 */
  totalCostUsd: number;
  /** 当前/最近一轮估算费用（美元）。 */
  currentRoundCostUsd: number;
  /**
   * 累计**未命中缓存**的输入 token。
   *
   * 口径：provider 上报的 `input_tokens` 本身就不含缓存部分（Anthropic 语义下
   * `cache_read_input_tokens` / `cache_creation_input_tokens` 是并列字段），
   * 因此这里直接就是「按全价计费的那部分输入」。
   */
  totalInputTokens: number;
  totalOutputTokens: number;
  /** 累计推理 token（思维链），是 `totalOutputTokens` 的子集。 */
  reasoningTokens?: number;
  /** 累计缓存读取 token（命中缓存、按折扣价计费）。 */
  cacheReadTokens?: number;
  /** 累计缓存写入 token。 */
  cacheWriteTokens?: number;
  contextUsedTokens: number;
  contextMaxTokens: number;
  contextIsEstimated: boolean;
  /**
   * `contextUsedTokens` 中「本轮已生成、但还不包含在最近一次 usage 上报里」的估算增量。
   *
   * 大于 0 时 `contextUsedTokens` = 上报值 + 该增量，是一个**下界**；tooltip 据此把
   * 数字拆成两段展示，不让用户把下界当成精确值。
   */
  contextInflightTokens?: number;
  messageTurns: number;
  hiddenMessageCount: number;
  serverTotalTurnCount: number | null;
  compactionCount: number;
  latestCompactionTrigger?: 'manual' | 'automatic';
  latestCompactionRepresentedMessages?: number;
  latestCompactionCompactedMessages?: number;
  childSessionCount: number;
  sessionTaskCount: number;
  /** 流式期间当前轮的实时输出速率。 */
  tokensPerSecond?: number;
  /** 全会话平均输出速率（输出 token / 累计模型用时）。 */
  averageTokensPerSecond?: number;
  /** 最近一轮的首 token 延迟。 */
  firstTokenLatencyMs?: number;
  /** 各轮首 token 延迟的算术平均。 */
  averageFirstTokenLatencyMs?: number;
  currentRoundDurationMs?: number;
  totalDurationMs: number;
  streaming: boolean;
}

export interface ComposerStatEntry {
  readonly key: string;
  readonly kind: StatsBarItemKind;
  readonly label: string;
  readonly value: string;
  readonly title: string;
  /** 图例色块颜色（`kind: 'legend'`）。 */
  readonly swatchColor?: string;
  readonly valueColor?: string;
  readonly highlight?: boolean;
  readonly meterPct?: number;
  readonly meterColor?: string;
  readonly priority: number;
}

export interface ComposerStatsContext {
  /** 上下文占用百分比（未取模时为 null）。 */
  readonly contextPct: number | null;
  /** 上下文占用的语义色。 */
  readonly contextColor: string | undefined;
}

/** 堆叠条的一段。`pct` 为占「输入 + 缓存 + 输出」总量的百分比。 */
export interface ComposerStatsStackSegment {
  readonly key: string;
  readonly color: string;
  readonly pct: number;
  readonly title: string;
}

export interface ComposerStatsStack {
  readonly segments: readonly ComposerStatsStackSegment[];
  /** 堆叠条总标题（悬停展示完整构成）。 */
  readonly title: string;
}

export interface ComposerStatsDetailRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  /** 右侧灰色注解（如 `TTFT` / `337.3K`）。 */
  readonly hint?: string;
  readonly tone?: 'default' | 'success' | 'warning';
}

export interface ComposerStatsDetailGroup {
  readonly key: string;
  readonly title: string;
  /** 标题右侧的总量摘要。 */
  readonly summary: string;
  readonly rows: readonly ComposerStatsDetailRow[];
}

/**
 * 缓存命中率（0..1）：命中读取 / (命中读取 + 未命中输入)。
 *
 * 刻意不把 `cacheWriteTokens` 算进分母：写入缓存的那批 token 本次仍按写入价
 * 计费，算进命中率会让「刚开的会话」显示出一个虚高的命中率。
 * 分母为 0（还没有任何输入）时返回 `null`，由调用方决定隐藏。
 */
export function resolveCacheHitRate(data: ComposerStatsData): number | null {
  const cacheRead = data.cacheReadTokens ?? 0;
  const miss = data.totalInputTokens;
  const total = cacheRead + miss;
  if (total <= 0) return null;
  return cacheRead / total;
}

/**
 * 堆叠条构成。返回 null 表示没有任何可用数据（新会话首轮之前），
 * 此时不渲染堆叠条，避免出现一条全空的灰条。
 */
export function buildComposerStatsStack(data: ComposerStatsData): ComposerStatsStack | null {
  const cacheRead = data.cacheReadTokens ?? 0;
  const cacheWrite = data.cacheWriteTokens ?? 0;
  const miss = Math.max(0, data.totalInputTokens);
  const output = Math.max(0, data.totalOutputTokens);
  const total = cacheRead + cacheWrite + miss + output;
  if (total <= 0) return null;

  const pct = (value: number): number => (value / total) * 100;
  const segments: ComposerStatsStackSegment[] = [];
  if (cacheRead > 0) {
    segments.push({
      key: 'cache-read',
      color: COLOR_CACHE_READ,
      pct: pct(cacheRead),
      title: `缓存读取 ${cacheRead.toLocaleString()} tokens（命中缓存，按折扣价计费）`,
    });
  }
  if (cacheWrite > 0) {
    segments.push({
      key: 'cache-write',
      color: COLOR_CACHE_WRITE,
      pct: pct(cacheWrite),
      title: `缓存写入 ${cacheWrite.toLocaleString()} tokens`,
    });
  }
  if (miss > 0) {
    segments.push({
      key: 'miss',
      color: COLOR_MISS,
      pct: pct(miss),
      title: `未命中 ${miss.toLocaleString()} tokens（按全价计费）`,
    });
  }
  if (output > 0) {
    segments.push({
      key: 'output',
      color: COLOR_OUTPUT,
      pct: pct(output),
      title: `输出 ${output.toLocaleString()} tokens`,
    });
  }

  return {
    segments,
    title: `Token 构成：缓存 ${formatTokenCount(cacheRead)} · 未命中 ${formatTokenCount(miss)} · 输出 ${formatTokenCount(output)}（共 ${total.toLocaleString()}）`,
  };
}

/**
 * 上下文 tooltip 分三档，区分「数字到底有多可信」：
 *
 * 1. `contextInflightTokens > 0`：上报值 **+** 本轮已生成的估算增量。此时 `usedTokens`
 *    是真实占用的下界（本轮输出还没被任何 `usage` 覆盖），必须把两段拆开写，否则
 *    用户会把一个正在增长的下界当成精确值。
 * 2. `contextIsEstimated`：整段都是估算（还没有上报值，或压缩后改用历史估算）。
 * 3. 其余：单一来源的上报值，可以直接给全量数字。
 */
export function buildContextTitle(data: ComposerStatsData, contextPct: number): string {
  const maxText = data.contextMaxTokens.toLocaleString();
  const inflight = data.contextInflightTokens ?? 0;
  if (inflight > 0) {
    const reported = Math.max(0, data.contextUsedTokens - inflight);
    return `上下文：${reported.toLocaleString()} + 本轮已生成 ${inflight.toLocaleString()}（估算） / ${maxText} (${contextPct}%)`;
  }
  const usedText = data.contextUsedTokens.toLocaleString();
  return data.contextIsEstimated
    ? `估算上下文：${usedText} / ${maxText} (${contextPct}%)`
    : `上下文：${usedText} / ${maxText} (${contextPct}%)`;
}

export function buildComposerStatEntries(
  data: ComposerStatsData | null,
  { contextPct, contextColor }: ComposerStatsContext,
): ComposerStatEntry[] {
  if (!data) return [];

  const entries: ComposerStatEntry[] = [];
  const cacheRead = data.cacheReadTokens ?? 0;
  const miss = Math.max(0, data.totalInputTokens);
  const output = Math.max(0, data.totalOutputTokens);
  const hitRate = resolveCacheHitRate(data);

  // 堆叠条：整条会话 token 构成的唯一可视化锚点，永不隐藏。
  if (buildComposerStatsStack(data) !== null) {
    entries.push({
      key: 'stack',
      kind: 'stack',
      label: '',
      value: '',
      title: `Token 构成：缓存 ${formatTokenCount(cacheRead)} · 未命中 ${formatTokenCount(miss)} · 输出 ${formatTokenCount(output)}`,
      priority: PRIORITY.anchor,
    });
  }

  if (cacheRead > 0) {
    entries.push({
      key: 'legend-cache',
      kind: 'legend',
      label: '缓存',
      value: hitRate !== null ? `${Math.round(hitRate * 100)}%` : formatTokenCount(cacheRead),
      swatchColor: COLOR_CACHE_READ,
      valueColor: 'var(--success)',
      title:
        hitRate !== null
          ? `缓存命中 ${Math.round(hitRate * 100)}%：读取 ${cacheRead.toLocaleString()} tokens，按折扣价计费`
          : `缓存读取 ${cacheRead.toLocaleString()} tokens`,
      highlight: data.streaming,
      priority: PRIORITY.legendCache,
    });
  }

  if (miss > 0) {
    entries.push({
      key: 'legend-miss',
      kind: 'legend',
      label: '未命中',
      value: formatTokenCount(miss),
      swatchColor: COLOR_MISS,
      title: `未命中 ${miss.toLocaleString()} tokens（按全价计费）`,
      priority: PRIORITY.legendMiss,
    });
  }

  if (output > 0) {
    entries.push({
      key: 'legend-output',
      kind: 'legend',
      label: '输出',
      value: formatTokenCount(output),
      swatchColor: COLOR_OUTPUT,
      valueColor: 'var(--accent)',
      title: `输出 ${output.toLocaleString()} tokens${data.reasoningTokens ? `（其中推理 ${data.reasoningTokens.toLocaleString()}）` : ''}`,
      priority: PRIORITY.legendOutput,
    });
  }

  if (contextPct != null) {
    entries.push({
      key: 'tail-context',
      kind: 'tail',
      label: '',
      value: `${contextPct}%`,
      valueColor: contextColor,
      meterPct: contextPct,
      meterColor: contextColor,
      title: buildContextTitle(data, contextPct),
      highlight: contextPct >= 70,
      priority: PRIORITY.anchor,
    });

    // 绝对用量：百分比只说「还剩多少余地」，看不出「已经占了多少」——两者
    // 一起才是可判断的容量读数（`65% · 4.33M/6.5M`）。
    // 前导 `·` 挂在这一项上：宽度不够时整项淡出，分隔符跟着消失，不会留下
    // 一个悬空的间隔点。已用量为 0（新会话首轮之前）时不加，避免出现 `0/128K`。
    const usedTokens = Math.max(0, data.contextUsedTokens);
    if (usedTokens > 0 && data.contextMaxTokens > 0) {
      const inflightTokens = data.contextInflightTokens ?? 0;
      // 可信度声明与主项 tooltip 同口径：本轮增量在场时，这个合计是下界，
      // 不能让它以精确值的语气出现。
      const contextSizeNote =
        inflightTokens > 0
          ? `，其中本轮已生成 ${inflightTokens.toLocaleString()} 为估算增量`
          : data.contextIsEstimated
            ? '，为估算值'
            : '';
      entries.push({
        key: 'tail-context-size',
        kind: 'tail',
        label: '',
        value: `· ${formatTokenCountCompact(usedTokens)}/${formatTokenCountCompact(data.contextMaxTokens)}`,
        valueColor: 'var(--fg-muted)',
        // 刻意不复用 buildContextTitle：两项并排时同一段 tooltip 重复出现，
        // 既会撞上按 title 查询的断言，也让用户在两个热区里读到一模一样的话。
        title: `${usedTokens.toLocaleString()} / ${data.contextMaxTokens.toLocaleString()} tokens（窗口已用 ${contextPct}%）${contextSizeNote}`,
        priority: PRIORITY.contextSize,
      });
    }
  }

  entries.push({
    key: 'tail-turns',
    kind: 'tail',
    label: '',
    value: `${data.messageTurns} 轮`,
    title: `助手回复轮数：${data.messageTurns}`,
    priority: PRIORITY.turns,
  });

  // 流式期间优先显示实时速率，非流式回落到会话平均值——否则「速度」这一项
  // 会在收流瞬间整段消失，用户无法回看这次会话到底跑多快。
  const speed = data.streaming ? data.tokensPerSecond : data.averageTokensPerSecond;
  if (speed != null && speed > 0 && Number.isFinite(speed)) {
    entries.push({
      key: 'tail-speed',
      kind: 'tail',
      label: '',
      value: `${speed.toFixed(0)} tok/s`,
      valueColor: data.streaming ? 'var(--accent)' : undefined,
      title: data.streaming
        ? `当前输出速率：${speed.toFixed(1)} tokens/s`
        : `会话平均输出速率：${speed.toFixed(1)} tokens/s`,
      highlight: data.streaming,
      priority: PRIORITY.speed,
    });
  }

  if (data.contextIsEstimated) {
    entries.push({
      key: 'estimated-note',
      kind: 'note',
      label: '',
      value: '* 估算',
      title: '上下文占用基于当前会话消息与流式输出估算',
      priority: PRIORITY.note,
    });
  }

  return entries;
}

// ─── 详情面板 ────────────────────────────────────────────────────────────────

/**
 * 详情面板的两组数据：Token 用量（成本账）与会话统计（性能账）。
 *
 * 只列**当前确实有数据**的行：缓存写入为 0、没有子会话、没发生压缩时都不渲染
 * 对应行，避免面板被一串「0 / —」撑成空表。
 */
export function buildComposerStatsDetailGroups(
  data: ComposerStatsData | null,
  contextPct: number | null,
): ComposerStatsDetailGroup[] {
  if (!data) return [];

  const cacheRead = data.cacheReadTokens ?? 0;
  const cacheWrite = data.cacheWriteTokens ?? 0;
  const miss = Math.max(0, data.totalInputTokens);
  const output = Math.max(0, data.totalOutputTokens);
  const totalTokens = cacheRead + cacheWrite + miss + output;
  const hitRate = resolveCacheHitRate(data);

  const tokenRows: ComposerStatsDetailRow[] = [];
  if (contextPct != null) {
    tokenRows.push({
      key: 'context',
      label: '上下文',
      value:
        data.contextMaxTokens > 0
          ? `${formatTokenCount(data.contextUsedTokens)} / ${formatTokenCount(data.contextMaxTokens)}`
          : formatTokenCount(data.contextUsedTokens),
      hint: `${contextPct}%`,
    });
  }
  // 命中率只在**确实读到过缓存**时才有意义：0% 对用户没有信息量，
  // 还会让「没开缓存的会话」看起来像缓存失效。
  if (hitRate !== null && cacheRead > 0) {
    tokenRows.push({
      key: 'cache-hit',
      label: '缓存命中',
      value: `${Math.round(hitRate * 100)}%`,
      hint: formatTokenCount(cacheRead),
      tone: 'success',
    });
  }
  if (miss > 0) {
    tokenRows.push({ key: 'cache-miss', label: '未命中', value: formatTokenCount(miss) });
  }
  if (cacheWrite > 0) {
    tokenRows.push({
      key: 'cache-write',
      label: '缓存写入',
      value: formatTokenCount(cacheWrite),
    });
  }
  if (output > 0) {
    tokenRows.push({
      key: 'output',
      label: '输出',
      value: formatTokenCount(output),
      ...(data.reasoningTokens ? { hint: `推理 ${formatTokenCount(data.reasoningTokens)}` } : {}),
    });
  }
  if (data.totalCostUsd > 0) {
    tokenRows.push({
      key: 'cost',
      label: '估算费用',
      value: `$${data.totalCostUsd.toFixed(4)}`,
    });
  }

  const sessionRows: ComposerStatsDetailRow[] = [];
  /**
   * 服务端的「用户回合」计数。
   *
   * 与 group.summary 里的助手轮数是**两个维度**：后者数 `role === 'assistant'`
   * 的消息（含压缩标记的排除逻辑），这里数 `role === 'user'` 的消息。
   * 只有客户端带 `messageLimit` 请求转录时网关才计算，因此可能为 null。
   */
  if (data.serverTotalTurnCount != null && data.serverTotalTurnCount > 0) {
    sessionRows.push({
      key: 'user-turns',
      label: '用户回合',
      value: String(data.serverTotalTurnCount),
      hint: '服务端',
    });
  }
  if (data.totalDurationMs > 0) {
    sessionRows.push({
      key: 'model-time',
      label: '模型用时',
      value: formatDurationHuman(data.totalDurationMs),
    });
  }
  if (data.averageFirstTokenLatencyMs != null && data.averageFirstTokenLatencyMs > 0) {
    sessionRows.push({
      key: 'ttft',
      label: '首 token 平均',
      value: formatDurationHuman(data.averageFirstTokenLatencyMs),
      hint: 'TTFT',
    });
  }
  const averageSpeed = data.averageTokensPerSecond;
  if (averageSpeed != null && averageSpeed > 0 && Number.isFinite(averageSpeed)) {
    sessionRows.push({
      key: 'tps',
      label: '输出速度',
      value: `${averageSpeed.toFixed(0)} tok/s`,
      hint: 'TPS',
    });
  }
  if (data.contextMaxTokens > 0) {
    sessionRows.push({
      key: 'window',
      label: '上下文窗口',
      value: formatTokenCount(data.contextMaxTokens),
    });
  }
  if (data.childSessionCount > 0) {
    sessionRows.push({
      key: 'child-sessions',
      label: '子会话',
      value: String(data.childSessionCount),
    });
  }
  if (data.compactionCount > 0) {
    const represented = data.latestCompactionRepresentedMessages ?? 0;
    sessionRows.push({
      key: 'compaction',
      label: '上下文压缩',
      value: represented > 0 ? `覆盖 ${represented} 条` : `${data.compactionCount} 次`,
      tone: 'warning',
    });
  }
  if (data.hiddenMessageCount > 0) {
    sessionRows.push({
      key: 'hidden',
      label: '折叠消息',
      value: String(data.hiddenMessageCount),
    });
  }

  const groups: ComposerStatsDetailGroup[] = [];
  if (tokenRows.length > 0) {
    groups.push({
      key: 'tokens',
      title: 'Token 用量',
      summary: totalTokens > 0 ? totalTokens.toLocaleString() : '—',
      rows: tokenRows,
    });
  }
  if (sessionRows.length > 0) {
    groups.push({
      key: 'session',
      title: '会话统计',
      summary: `${data.messageTurns} 轮`,
      rows: sessionRows,
    });
  }
  return groups;
}
