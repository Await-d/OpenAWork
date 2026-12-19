import { z } from 'zod';

export const COMPACTION_SETTINGS_KEY = 'compaction_policy_v1';

/**
 * 自动压缩前预留的余量：百分比字符串（`"20%"`）或 token 数。
 *
 * 语义与 opencode `Config.Compaction.Info.buffer` 一致：从模型窗口里留出这么多空间，
 * 达到 `窗口 − 余量` 就触发自动压缩。缺省按 `max(15%, 16K)` 计算（窗口至少 32K 时约 85% 触发）。
 *
 * 百分比上限是 99（不含 100）：`"100%"` 意味着「永不触发」，那不是配置余量而是
 * 关掉自动压缩，应当走 `auto: false`，避免一个看起来像数值的配置静默停掉压缩。
 */
const compactionBufferSchema = z.union([
  // 0 在 `resolveCompactionBufferTokens` 里被视为「未配置」并回落默认值。
  // 在 schema 层就拒绝它，避免用户以为「不留余量」却被静默改回 15%。
  z.number().int().positive(),
  z
    .string()
    .regex(/^\d{1,3}(\.\d+)?%$/)
    .refine((value) => {
      const percent = Number(value.slice(0, -1));
      return Number.isFinite(percent) && percent > 0 && percent < 100;
    }, '压缩预留余量的百分比必须在 0 到 100 之间（不含两端）'),
]);

export const compactionSettingsSchema = z.object({
  auto: z.boolean().default(true),
  prune: z.boolean().default(true),
  recentMessagesKept: z.number().int().min(0).default(6),
  /**
   * 压缩边界策略。
   *
   * - `tail_keep`：边界由 preserve 预算决定，保留最近若干轮（可能多轮）。
   * - `full_replace`：边界 = **最后一条真实 user 消息**，只保留当前这一轮。
   *   对齐 grok-build 的 `assemble_compacted_history` 形态
   *   （system / 项目指令 / 当前提问 / 当前轮 recent 保留，中间历史换成摘要）。
   *
   * 默认使用 `tail_keep`，在自动压缩时按 15K 预算保留最近上下文。
   * 显式选择 `full_replace` 时，仍只保留当前轮。
   *
   * 配套硬约束：full_replace 下 **LLM 摘要失败即放弃整次压缩**，绝不回退到
   * `buildStructuredCompactionSummary` —— 那份流水账只有 5 段且硬截断
   * （userGoals 3 条 / assistantProgress 4 条），用它替换全部中间历史等于信息毁灭。
   */
  strategy: z.enum(['tail_keep', 'full_replace']).default('tail_keep'),
  buffer: compactionBufferSchema.optional(),
  /**
   * @deprecated 使用 `buffer`。保留仅为兼容既有 `user_settings` 行——
   * 早期版本把这个字段声明出来却从未消费（阈值只看输出预留），
   * `readCompactionSettings` 会在 `buffer` 缺省时把它当 buffer 读取。
   */
  reserved: z.number().int().min(0).optional(),
});

export type CompactionSettings = z.infer<typeof compactionSettingsSchema>;

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  auto: true,
  prune: true,
  recentMessagesKept: 6,
  strategy: 'tail_keep',
};

export function readCompactionSettings(value: unknown): CompactionSettings {
  const parsed = compactionSettingsSchema.safeParse(value);
  if (!parsed.success) {
    return DEFAULT_COMPACTION_SETTINGS;
  }
  // 历史行只有 `reserved`：`0` 表示「未配置」（`resolveCompactionBufferTokens`
  // 也把 0 当无效），因此只在正数时回退，避免把「没设」读成「余量为 0」。
  if (parsed.data.buffer === undefined && (parsed.data.reserved ?? 0) > 0) {
    return { ...parsed.data, buffer: parsed.data.reserved };
  }
  return parsed.data;
}
