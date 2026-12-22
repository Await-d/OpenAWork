import { describeError, logGatewayWarn } from '../infra/gateway-logger.js';
import { resolveSubagentLimitsForUser } from '../task/subagent-limits.js';
import {
  DEFAULT_SESSION_RUN_CONCURRENCY,
  resolveSessionRunConcurrencyLimit,
} from './session-run-concurrency.js';

/**
 * 后台回合并发上限（全局执行槽位）的唯一取值口径。
 *
 * 取值来自「设置 → 连接 → 子代理 → 同时活跃上限」
 * （`user_settings.subagent_limits.maxActivePerRoot`），每次调用都从 SQLite 读取：
 * - 设置页保存后立即生效，无需重启网关；
 * - **不再读取 `OPENAWORK_SESSION_MAX_CONCURRENT` 环境变量**。
 *
 * 缺失 / 读取失败回落默认值；数值归一与硬顶由 `resolveSessionRunConcurrencyLimit` 负责。
 */
export function resolveSessionRunConcurrencyLimitForUser(
  userId: string | null | undefined,
): number {
  if (typeof userId !== 'string' || userId.trim().length === 0) {
    return DEFAULT_SESSION_RUN_CONCURRENCY;
  }

  try {
    const { maxActivePerRoot } = resolveSubagentLimitsForUser(userId);
    return resolveSessionRunConcurrencyLimit(maxActivePerRoot);
  } catch (error) {
    logGatewayWarn('读取用户并发上限失败，回落到默认并发上限', {
      userId,
      ...describeError(error),
    });
    return DEFAULT_SESSION_RUN_CONCURRENCY;
  }
}
