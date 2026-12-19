/**
 * 渠道配置页可编辑字段的纯逻辑：从网关返回的渠道记录读取当前值，
 * 并构造 `PUT /channels/:id` 需要的完整更新载荷。
 *
 * 网关 `channelUpdateSchema` 要求提交完整基础字段（type / name / config /
 * features / permissions 等），不能只发被改动的单个开关——否则未提交的字段会被
 * 默认值覆盖。因此这里始终基于原始记录构造完整 payload。
 */

export interface ChannelConfigSnapshot {
  autoReply: boolean;
  requireMentionInGroup: boolean;
  allowReadHome: boolean;
  allowWriteOutside: boolean;
  allowShell: boolean;
  allowSubAgents: boolean;
}

export interface ChannelConfigPatch {
  autoReply?: boolean;
  requireMentionInGroup?: boolean;
  allowReadHome?: boolean;
  allowWriteOutside?: boolean;
  allowShell?: boolean;
  allowSubAgents?: boolean;
}

export const EMPTY_CHANNEL_CONFIG_SNAPSHOT: ChannelConfigSnapshot = {
  autoReply: false,
  requireMentionInGroup: false,
  allowReadHome: false,
  allowWriteOutside: false,
  allowShell: false,
  allowSubAgents: false,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** 与 Web 端 `parseBooleanConfig` 同口径：字符串 '1' / 'true' / 'yes' / 'on' 为真。 */
export function isTruthyChannelConfigFlag(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value !== 'string') {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

export function readChannelConfigSnapshot(raw: Record<string, unknown>): ChannelConfigSnapshot {
  const features = asRecord(raw['features']);
  const permissions = asRecord(raw['permissions']);
  const config = asRecord(raw['config']);

  return {
    autoReply: asBoolean(features?.['autoReply']),
    requireMentionInGroup: isTruthyChannelConfigFlag(config?.['requireMentionInGroup']),
    allowReadHome: asBoolean(permissions?.['allowReadHome']),
    allowWriteOutside: asBoolean(permissions?.['allowWriteOutside']),
    allowShell: asBoolean(permissions?.['allowShell']),
    allowSubAgents: asBoolean(permissions?.['allowSubAgents']),
  };
}

function copyStringRecord(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (!record) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return result;
}

function copyStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === 'string');
}

const OPTIONAL_CHANNEL_KEYS = [
  'replyLanguage',
  'channelLlmToolsEnabled',
  'channelExtensionManagementEnabled',
  'tools',
  'providerId',
  'model',
  'persona',
  'promptInjections',
  'subscriptions',
] as const;

export function buildChannelUpdatePayload(
  raw: Record<string, unknown>,
  patch: ChannelConfigPatch,
): Record<string, unknown> {
  const rawConfig = copyStringRecord(raw['config']);
  const rawFeatures = asRecord(raw['features']);
  const rawPermissions = asRecord(raw['permissions']);

  const config: Record<string, string> = { ...rawConfig };
  if (patch.requireMentionInGroup !== undefined) {
    if (patch.requireMentionInGroup) {
      config['requireMentionInGroup'] = 'true';
    } else {
      delete config['requireMentionInGroup'];
    }
  }

  const features = {
    autoReply: patch.autoReply ?? asBoolean(rawFeatures?.['autoReply']),
    streamingReply: asBoolean(rawFeatures?.['streamingReply']),
    autoStart: asBoolean(rawFeatures?.['autoStart']),
  };

  const permissions = {
    allowReadHome: patch.allowReadHome ?? asBoolean(rawPermissions?.['allowReadHome']),
    readablePathPrefixes: copyStringArray(rawPermissions?.['readablePathPrefixes']),
    allowWriteOutside: patch.allowWriteOutside ?? asBoolean(rawPermissions?.['allowWriteOutside']),
    allowShell: patch.allowShell ?? asBoolean(rawPermissions?.['allowShell']),
    allowSubAgents: patch.allowSubAgents ?? asBoolean(rawPermissions?.['allowSubAgents']),
  };

  const payload: Record<string, unknown> = {
    type: raw['type'],
    name: raw['name'],
    enabled: asBoolean(raw['enabled'], true),
    config,
    features,
    permissions,
  };

  for (const key of OPTIONAL_CHANNEL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
      payload[key] = raw[key];
    }
  }

  return payload;
}
