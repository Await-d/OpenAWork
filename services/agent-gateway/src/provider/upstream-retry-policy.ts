import { z } from 'zod';

/** 默认基础重试次数（零可见输出时外层还会额外补一次）。 */
export const DEFAULT_UPSTREAM_RETRY_MAX_RETRIES = 5;
/** 设置项允许的最大基础重试次数；配合固定 2s 间隔，最坏等待约 (10 + 1) × 2s = 22s。 */
export const MAX_UPSTREAM_RETRY_MAX_RETRIES = 10;
export const UPSTREAM_RETRY_MAX_RETRIES_KEY = 'upstreamRetryMaxRetries';
export const UPSTREAM_RETRY_SETTINGS_KEY = 'upstream_retry_policy_v1';

export const upstreamRetryMaxRetriesSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_UPSTREAM_RETRY_MAX_RETRIES);

export const upstreamRetrySettingsSchema = z.object({
  maxRetries: upstreamRetryMaxRetriesSchema.default(DEFAULT_UPSTREAM_RETRY_MAX_RETRIES),
});

export type UpstreamRetrySettings = z.infer<typeof upstreamRetrySettingsSchema>;

export function normalizeUpstreamRetryMaxRetries(value: unknown): number | undefined {
  const parsed = upstreamRetryMaxRetriesSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readUpstreamRetrySettings(value: unknown): UpstreamRetrySettings {
  const parsed = upstreamRetrySettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : { maxRetries: DEFAULT_UPSTREAM_RETRY_MAX_RETRIES };
}
