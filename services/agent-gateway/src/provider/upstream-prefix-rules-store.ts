import type { UpstreamPrefixRule } from '@openAwork/agent-core';
import { cloneUpstreamPrefixRules, RECOMMENDED_UPSTREAM_PREFIX_RULES } from '@openAwork/agent-core';
import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { parseStoredGlobalUpstreamPrefixRules } from './provider-config.js';

/** `user_settings` 中保存全局前缀规则的 key。 */
export const UPSTREAM_PREFIX_RULES_SETTING_KEY = 'upstream_prefix_rules';

interface UserSettingRow {
  value: string;
}

/**
 * 读取用户的全局前缀规则。数据库异常 / 损坏 JSON 时回落默认规则，避免
 * 单条设置损坏把聊天主链路打挂。
 */
export function loadGlobalUpstreamPrefixRules(userId: string): UpstreamPrefixRule[] {
  let row: UserSettingRow | undefined;
  try {
    row = sqliteGet<UserSettingRow>(
      `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`,
      [userId, UPSTREAM_PREFIX_RULES_SETTING_KEY],
    );
  } catch (error) {
    logGatewayWarn(
      '[upstream-prefix-rules] 读取全局前缀规则失败，使用默认规则：',
      error instanceof Error ? error.message : String(error),
    );
    return cloneUpstreamPrefixRules(RECOMMENDED_UPSTREAM_PREFIX_RULES);
  }
  if (!row?.value) {
    return cloneUpstreamPrefixRules(RECOMMENDED_UPSTREAM_PREFIX_RULES);
  }
  try {
    return parseStoredGlobalUpstreamPrefixRules(JSON.parse(row.value) as unknown);
  } catch (error) {
    logGatewayWarn(
      '[upstream-prefix-rules] 全局前缀规则 JSON 解析失败，使用默认规则：',
      error instanceof Error ? error.message : String(error),
    );
    return cloneUpstreamPrefixRules(RECOMMENDED_UPSTREAM_PREFIX_RULES);
  }
}
