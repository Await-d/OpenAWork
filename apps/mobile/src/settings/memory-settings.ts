export interface MemorySettingsSnapshot {
  enabled: boolean;
  autoExtract: boolean;
  maxTokenBudget: number;
  minConfidence: number;
  autoWriteMinConfidence: number;
  reviewLowConfidence: boolean;
  semanticMaintenance: boolean;
  autoApplySafeMaintenance: boolean;
}

export type MemorySettingsToggleKey =
  | 'enabled'
  | 'autoExtract'
  | 'reviewLowConfidence'
  | 'semanticMaintenance'
  | 'autoApplySafeMaintenance';

export const DEFAULT_MEMORY_SETTINGS_SNAPSHOT: MemorySettingsSnapshot = {
  enabled: true,
  autoExtract: true,
  maxTokenBudget: 2000,
  minConfidence: 0.3,
  autoWriteMinConfidence: 0.65,
  reviewLowConfidence: true,
  semanticMaintenance: false,
  autoApplySafeMaintenance: false,
};

const KNOWN_KEYS: Array<keyof MemorySettingsSnapshot> = [
  'enabled',
  'autoExtract',
  'maxTokenBudget',
  'minConfidence',
  'autoWriteMinConfidence',
  'reviewLowConfidence',
  'semanticMaintenance',
  'autoApplySafeMaintenance',
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 归一化 GET/PUT /memories/settings 的响应。
 *
 * 服务端返回 `{ settings }` 包装；PUT 的 schema 要求完整对象（八个字段），
 * 缺少字段就整包写入会触发 400，因此统一补齐默认值后再回写。
 */
export function extractMemorySettings(payload: unknown): MemorySettingsSnapshot | null {
  const outer = asRecord(payload);
  const inner = asRecord(outer?.['settings']) ?? outer;
  if (!inner) return null;
  if (!KNOWN_KEYS.some((key) => key in inner)) return null;
  const defaults = DEFAULT_MEMORY_SETTINGS_SNAPSHOT;
  return {
    autoApplySafeMaintenance: readBoolean(
      inner['autoApplySafeMaintenance'],
      defaults.autoApplySafeMaintenance,
    ),
    autoExtract: readBoolean(inner['autoExtract'], defaults.autoExtract),
    autoWriteMinConfidence: readNumber(
      inner['autoWriteMinConfidence'],
      defaults.autoWriteMinConfidence,
    ),
    enabled: readBoolean(inner['enabled'], defaults.enabled),
    maxTokenBudget: readNumber(inner['maxTokenBudget'], defaults.maxTokenBudget),
    minConfidence: readNumber(inner['minConfidence'], defaults.minConfidence),
    reviewLowConfidence: readBoolean(inner['reviewLowConfidence'], defaults.reviewLowConfidence),
    semanticMaintenance: readBoolean(inner['semanticMaintenance'], defaults.semanticMaintenance),
  };
}

/** 合并局部修改并构造完整 PUT 载荷（保留其余设置不被默认值覆盖）。 */
export function buildMemorySettingsUpdate(
  current: MemorySettingsSnapshot,
  patch: Partial<Pick<MemorySettingsSnapshot, MemorySettingsToggleKey>>,
): MemorySettingsSnapshot {
  return {
    autoApplySafeMaintenance: patch.autoApplySafeMaintenance ?? current.autoApplySafeMaintenance,
    autoExtract: patch.autoExtract ?? current.autoExtract,
    autoWriteMinConfidence: current.autoWriteMinConfidence,
    enabled: patch.enabled ?? current.enabled,
    maxTokenBudget: current.maxTokenBudget,
    minConfidence: current.minConfidence,
    reviewLowConfidence: patch.reviewLowConfidence ?? current.reviewLowConfidence,
    semanticMaintenance: patch.semanticMaintenance ?? current.semanticMaintenance,
  };
}
