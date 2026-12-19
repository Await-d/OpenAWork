function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export interface InstalledSkillView {
  description: string;
  enabled: boolean;
  name: string;
  skillId: string;
  sourceId: string;
}

/**
 * 解析 `GET /skills/installed` 的 `{ skills: InstalledSkillRecord[] }`。
 * 展示名与描述位于 `manifest` 内；顶层 `name` / `description` 只作为兼容回退。
 */
export function parseInstalledSkills(raw: unknown): InstalledSkillView[] {
  const container = asRecord(raw);
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray(container?.['skills'])
      ? container['skills']
      : Array.isArray(container?.['items'])
        ? container['items']
        : [];
  const views: InstalledSkillView[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const skillId = readNonEmptyString(record['skillId']) ?? readNonEmptyString(record['id']);
    if (!skillId) continue;
    const manifest = asRecord(record['manifest']) ?? {};
    const sourceId = readNonEmptyString(record['sourceId']) ?? '';
    const name =
      readNonEmptyString(manifest['displayName']) ??
      readNonEmptyString(manifest['name']) ??
      readNonEmptyString(record['name']) ??
      skillId;
    const description =
      readNonEmptyString(manifest['description']) ??
      readNonEmptyString(record['description']) ??
      (sourceId.length > 0 ? `来源：${sourceId}` : '已安装技能');
    views.push({
      description,
      enabled: record['enabled'] !== false,
      name,
      skillId,
      sourceId,
    });
  }
  return views;
}

export type PluginSettingKey = 'imageGeneration' | 'desktopControl' | 'desktopAutomation';

export interface PluginSettingView {
  description: string;
  enabled: boolean;
  key: PluginSettingKey;
  label: string;
}

const PLUGIN_META: Record<PluginSettingKey, { description: string; label: string }> = {
  imageGeneration: { description: 'imageGeneration 插件', label: '图片生成' },
  desktopControl: { description: 'desktopControl 插件', label: '桌面控制' },
  desktopAutomation: { description: 'desktopAutomation 插件', label: '桌面自动化' },
};

const PLUGIN_KEYS: PluginSettingKey[] = ['imageGeneration', 'desktopControl', 'desktopAutomation'];

/** 解析 `GET /settings/plugins`：返回三个内置插件的开关与说明。 */
export function parsePluginSettings(raw: unknown): PluginSettingView[] {
  const record = asRecord(raw) ?? {};
  return PLUGIN_KEYS.map((key) => {
    const section = asRecord(record[key]) ?? {};
    const meta = PLUGIN_META[key];
    const modelSource =
      key === 'imageGeneration' ? readNonEmptyString(section['modelSource']) : null;
    return {
      description: modelSource ? `${meta.description} · 模型源：${modelSource}` : meta.description,
      enabled: section['enabled'] === true,
      key,
      label: meta.label,
    };
  });
}

/**
 * 构造 `PUT /settings/plugins` 的完整 payload：保留已有合法字段（如
 * `imageGeneration.modelSource`），只切换目标插件的 `enabled`，避免严格 schema
 * 因缺字段或夹带未知键而 400。
 */
export function buildPluginSettingsPayload(
  current: unknown,
  key: PluginSettingKey,
  enabled: boolean,
): Record<string, unknown> {
  const record = asRecord(current) ?? {};
  const next: Record<string, unknown> = {};
  for (const settingKey of PLUGIN_KEYS) {
    const existing = asRecord(record[settingKey]);
    if (existing) {
      next[settingKey] = { ...existing };
    }
  }
  const target = asRecord(next[key]) ?? {};
  next[key] = { ...target, enabled };
  return next;
}
