/**
 * 移动端设置分区对网关响应的归一化工具。
 *
 * 网关放回的对象有些是包装形态（`{ skills }` / `{ plugins }` / `{ workers }`），
 * 有些字段嵌套在 `manifest` / `state` 里；设置页只关心展示与操作所需的稳定字段，
 * 统一在这里收敛，避免在 JSX 里反复做 `asRecord` 与类型守卫。
 */

export interface InstalledSkillView {
  description: string;
  enabled: boolean;
  name: string;
  skillId: string;
  sourceId: string;
  version: string | null;
}

export type GatewayPluginStatus = 'active' | 'disabled' | 'failed';

export interface GatewayPluginView {
  error: string | null;
  guarded: boolean;
  id: string;
  installId: string | null;
  source: string | null;
  status: GatewayPluginStatus;
}

export interface PluginFeatureImageGeneration {
  dedicatedModelId?: string;
  dedicatedProviderId?: string;
  enabled: boolean;
  modelSource?: 'dedicated' | 'global';
}

export interface PluginFeatureToggle {
  enabled: boolean;
}

export interface PluginFeatureSettings {
  desktopAutomation: PluginFeatureToggle | null;
  desktopControl: PluginFeatureToggle | null;
  imageGeneration: PluginFeatureImageGeneration | null;
}

export type PluginFeatureKey = 'desktopAutomation' | 'desktopControl' | 'imageGeneration';

export interface DevLogEntry {
  createdAt: string;
  id: string;
  level: 'error' | 'info';
  message: string;
  toolName: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function extractInstalledSkills(payload: unknown): InstalledSkillView[] {
  const record = asRecord(payload);
  const rawList = Array.isArray(payload)
    ? payload
    : asArray(record?.['skills'] ?? record?.['items']);

  const skills: InstalledSkillView[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) continue;

    const skillId = readNonEmptyString(rec['skillId']) ?? readNonEmptyString(rec['id']);
    if (!skillId) continue;

    const manifest = asRecord(rec['manifest']) ?? {};
    const name =
      readNonEmptyString(manifest['displayName']) ??
      readNonEmptyString(manifest['name']) ??
      readNonEmptyString(rec['name']) ??
      skillId;
    const description =
      readNonEmptyString(manifest['description']) ?? readNonEmptyString(rec['description']) ?? '';
    const version = readNonEmptyString(manifest['version']);
    const sourceId =
      readNonEmptyString(rec['sourceId']) ?? readNonEmptyString(rec['source']) ?? 'unknown';
    const enabled = rec['enabled'] !== false && rec['enabled'] !== 0;

    skills.push({
      description,
      enabled,
      name,
      skillId,
      sourceId,
      version,
    });
  }
  return skills;
}

export function extractGatewayPlugins(payload: unknown): GatewayPluginView[] {
  const record = asRecord(payload);
  const rawList = Array.isArray(payload) ? payload : asArray(record?.['plugins']);

  const plugins: GatewayPluginView[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = readNonEmptyString(rec['id']);
    if (!id) continue;

    const state = asRecord(rec['state']) ?? {};
    const rawStatus = state['status'];
    const status: GatewayPluginStatus =
      rawStatus === 'active' || rawStatus === 'disabled' || rawStatus === 'failed'
        ? rawStatus
        : 'failed';

    plugins.push({
      error: readNonEmptyString(state['error']),
      guarded: rec['guarded'] === true,
      id,
      installId: readNonEmptyString(rec['installId']),
      source: readNonEmptyString(rec['source']),
      status,
    });
  }
  return plugins;
}

export function describeGatewayPluginStatus(plugin: GatewayPluginView): string {
  if (plugin.status === 'active') return '运行中';
  if (plugin.status === 'disabled') return '已停用';
  return plugin.error ? `失败：${plugin.error}` : '失败';
}

function sanitizeImageGeneration(raw: unknown): PluginFeatureImageGeneration | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec['enabled'] !== 'boolean') return null;
  const next: PluginFeatureImageGeneration = { enabled: rec['enabled'] };
  if (rec['modelSource'] === 'global' || rec['modelSource'] === 'dedicated') {
    next.modelSource = rec['modelSource'];
  }
  const providerId = readNonEmptyString(rec['dedicatedProviderId']);
  if (providerId) next.dedicatedProviderId = providerId;
  const modelId = readNonEmptyString(rec['dedicatedModelId']);
  if (modelId) next.dedicatedModelId = modelId;
  return next;
}

function sanitizeToggle(raw: unknown): PluginFeatureToggle | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec['enabled'] !== 'boolean') return null;
  return { enabled: rec['enabled'] };
}

export function extractPluginFeatureSettings(payload: unknown): PluginFeatureSettings {
  const rec = asRecord(payload) ?? {};
  return {
    desktopAutomation: sanitizeToggle(rec['desktopAutomation']),
    desktopControl: sanitizeToggle(rec['desktopControl']),
    imageGeneration: sanitizeImageGeneration(rec['imageGeneration']),
  };
}

/**
 * 合并单个能力开关并产出可提交给 `PUT /settings/plugins` 的载荷。
 *
 * 网关对该接口用 `.strict()` 校验且整包覆盖落库，提交时必须保留其它已有开关，
 * 只改目标项；未知字段已被 `extractPluginFeatureSettings` 过滤掉。
 */
export function buildPluginFeatureSettingsPayload(
  current: PluginFeatureSettings,
  key: PluginFeatureKey,
  enabled: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (current.imageGeneration) payload['imageGeneration'] = { ...current.imageGeneration };
  if (current.desktopControl) payload['desktopControl'] = { ...current.desktopControl };
  if (current.desktopAutomation) payload['desktopAutomation'] = { ...current.desktopAutomation };
  const existing = current[key];
  payload[key] = { ...(existing ?? {}), enabled };
  return payload;
}

export function extractFilePatterns(payload: unknown): string[] {
  const record = asRecord(payload);
  const rawList = Array.isArray(payload) ? payload : asArray(record?.['patterns']);
  return rawList.filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  );
}

export function extractWorkers(payload: unknown): unknown[] {
  const record = asRecord(payload);
  return Array.isArray(payload) ? payload : asArray(record?.['workers']);
}

export function extractDevLogs(payload: unknown): DevLogEntry[] {
  const record = asRecord(payload);
  const rawList = Array.isArray(payload) ? payload : asArray(record?.['logs']);

  const logs: DevLogEntry[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = readNonEmptyString(rec['id']);
    const message = readNonEmptyString(rec['message']);
    if (!id || !message) continue;
    logs.push({
      createdAt: readNonEmptyString(rec['createdAt']) ?? '',
      id,
      level: rec['level'] === 'error' ? 'error' : 'info',
      message,
      toolName: readNonEmptyString(rec['toolName']) ?? 'unknown',
    });
  }
  return logs;
}
