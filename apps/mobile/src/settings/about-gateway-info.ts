/**
 * 「关于」分区读取网关版本与遥测同意状态的纯解析 / 文案逻辑。
 *
 * 网关 `/settings/version` 返回：
 * `{ currentVersion, latestVersion, updateAvailable, checkError, checkedAt, channel, source }`；
 * `/settings/telemetry/consent` 返回：
 * `{ status: 'accepted' | 'declined' | null, updatedAt }`。
 * 这里对未知字段 / 包装形态做安全读取，避免设置页因为单个字段缺失整块报错。
 */

export interface GatewayVersionInfo {
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  checkError: string | null;
  checkedAt: string | null;
  channel: string | null;
  source: string | null;
  commit: string | null;
  build: string | null;
}

export type TelemetryConsentStatus = 'accepted' | 'declined' | 'unset';

export interface TelemetryConsentInfo {
  status: TelemetryConsentStatus;
  updatedAt: string | null;
}

export interface TelemetryToggleOption {
  label: string;
  nextStatus: 'accepted' | 'declined';
  successMessage: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function extractGatewayVersionInfo(payload: unknown): GatewayVersionInfo | null {
  const record = asRecord(payload);
  if (!record) return null;
  return {
    currentVersion:
      readNonEmptyString(record['currentVersion']) ?? readNonEmptyString(record['version']),
    latestVersion:
      readNonEmptyString(record['latestVersion']) ?? readNonEmptyString(record['latest']),
    updateAvailable: record['updateAvailable'] === true,
    checkError: readNonEmptyString(record['checkError']) ?? readNonEmptyString(record['error']),
    checkedAt: readNonEmptyString(record['checkedAt']) ?? readNonEmptyString(record['updatedAt']),
    channel: readNonEmptyString(record['channel']),
    source: readNonEmptyString(record['source']),
    commit:
      readNonEmptyString(record['commit']) ??
      readNonEmptyString(record['gitHash']) ??
      readNonEmptyString(record['sha']),
    build: readNonEmptyString(record['build']) ?? readNonEmptyString(record['buildVersion']),
  };
}

export function extractTelemetryConsent(payload: unknown): TelemetryConsentInfo | null {
  const record = asRecord(payload);
  if (!record) return null;
  const source = asRecord(record['consent']) ?? record;
  const rawStatus = readNonEmptyString(source['status']);
  const status: TelemetryConsentStatus =
    rawStatus === 'accepted' || rawStatus === 'declined' ? rawStatus : 'unset';
  return {
    status,
    updatedAt: readNonEmptyString(source['updatedAt']),
  };
}

export function telemetryConsentLabel(status: TelemetryConsentStatus): string {
  switch (status) {
    case 'accepted':
      return '已同意';
    case 'declined':
      return '已拒绝';
    default:
      return '未设置';
  }
}

export function resolveTelemetryToggle(status: TelemetryConsentStatus): TelemetryToggleOption {
  if (status === 'accepted') {
    return {
      label: '拒绝遥测',
      nextStatus: 'declined',
      successMessage: '已拒绝遥测上报。',
    };
  }
  return {
    label: '同意遥测',
    nextStatus: 'accepted',
    successMessage: '已同意遥测上报。',
  };
}

export function formatVersionCheckedAt(value: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}
