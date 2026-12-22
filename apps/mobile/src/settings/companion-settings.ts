/**
 * Companion 设置分区的纯逻辑：GET 响应归一化、偏好/绑定表单校验与 PUT 载荷构造。
 *
 * 字段口径对齐：
 * - `services/agent-gateway/src/workspace/companion-settings.ts`
 *   （`companionPreferencesSchema` / `companionAgentBindingSchema`）
 * - `services/agent-gateway/src/routes/settings-user-routes.ts`
 *   （PUT /settings/companion 的 `preferences` 浅合并、`bindings` 整包替换语义）
 *
 * 关键约束：PUT 的 `bindings` 只要出现就会**替换全部绑定**，因此所有增删改都必须
 * 发送当前完整绑定表；`preferences` 是浅合并，可只发送被修改的键。
 */
import type {
  CompanionAgentBinding,
  CompanionBehaviorTone,
  CompanionInjectionMode,
  CompanionSpecies,
  CompanionThemeVariant,
  CompanionVerbosity,
  CompanionVoiceOutputMode,
  CompanionVoiceVariant,
} from '@openAwork/shared';

export type {
  CompanionAgentBinding,
  CompanionBehaviorTone,
  CompanionInjectionMode,
  CompanionSpecies,
  CompanionThemeVariant,
  CompanionVerbosity,
  CompanionVoiceOutputMode,
  CompanionVoiceVariant,
} from '@openAwork/shared';

export const COMPANION_INJECTION_MODES = [
  'off',
  'mention_only',
  'always',
] as const satisfies readonly CompanionInjectionMode[];
export const COMPANION_VERBOSITIES = [
  'minimal',
  'normal',
] as const satisfies readonly CompanionVerbosity[];
export const COMPANION_THEME_VARIANTS = [
  'default',
  'playful',
] as const satisfies readonly CompanionThemeVariant[];
export const COMPANION_BEHAVIOR_TONES = [
  'supportive',
  'focused',
  'playful',
] as const satisfies readonly CompanionBehaviorTone[];
export const COMPANION_VOICE_OUTPUT_MODES = [
  'off',
  'buddy_only',
  'important_only',
] as const satisfies readonly CompanionVoiceOutputMode[];
export const COMPANION_VOICE_VARIANTS = [
  'system',
  'bright',
  'calm',
] as const satisfies readonly CompanionVoiceVariant[];
export const COMPANION_SPECIES = [
  'duck',
  'goose',
  'blob',
  'cat',
  'dragon',
  'octopus',
  'owl',
  'penguin',
  'turtle',
  'snail',
  'ghost',
  'axolotl',
  'capybara',
  'cactus',
  'robot',
  'rabbit',
  'mushroom',
  'chonk',
] as const satisfies readonly CompanionSpecies[];

export const COMPANION_INJECTION_MODE_LABELS: Record<CompanionInjectionMode, string> = {
  off: '关闭注入',
  mention_only: '仅 /buddy 点名',
  always: '始终注入',
};

export const COMPANION_VERBOSITY_LABELS: Record<CompanionVerbosity, string> = {
  minimal: '极简',
  normal: '正常',
};

export const COMPANION_THEME_VARIANT_LABELS: Record<CompanionThemeVariant, string> = {
  default: '默认主题',
  playful: '活泼主题',
};

export const COMPANION_BEHAVIOR_TONE_LABELS: Record<CompanionBehaviorTone, string> = {
  supportive: '支持型',
  focused: '聚焦型',
  playful: '轻快型',
};

export const COMPANION_VOICE_OUTPUT_MODE_LABELS: Record<CompanionVoiceOutputMode, string> = {
  off: '关闭播报',
  buddy_only: '正常播报',
  important_only: '仅重点提醒',
};

export const COMPANION_VOICE_VARIANT_LABELS: Record<CompanionVoiceVariant, string> = {
  system: '系统默认',
  bright: '明亮',
  calm: '沉静',
};

export const COMPANION_SPECIES_LABELS: Record<CompanionSpecies, string> = {
  duck: '小鸭',
  goose: '白鹅',
  blob: '软团',
  cat: '夜猫',
  dragon: '幼龙',
  octopus: '章鱼',
  owl: '猫头鹰',
  penguin: '企鹅',
  turtle: '海龟',
  snail: '蜗牛',
  ghost: '幽灵',
  axolotl: '六角恐龙',
  capybara: '水豚',
  cactus: '仙人掌',
  robot: '机械体',
  rabbit: '兔子',
  mushroom: '蘑菇',
  chonk: '团子兽',
};

export const COMPANION_VOICE_RATE_MIN = 0.5;
export const COMPANION_VOICE_RATE_MAX = 2;
export const COMPANION_VOICE_RATE_STEP = 0.05;
export const COMPANION_VOICE_RATE_DEFAULT = 1.02;
export const COMPANION_DISPLAY_NAME_MAX_LENGTH = 40;
export const COMPANION_AGENT_ID_MAX_LENGTH = 120;

export interface CompanionPreferences {
  enabled: boolean;
  muted: boolean;
  reducedMotion: boolean;
  verbosity: CompanionVerbosity;
  injectionMode: CompanionInjectionMode;
  themeVariant: CompanionThemeVariant;
  voiceOutputEnabled: boolean;
  voiceOutputMode: CompanionVoiceOutputMode;
  voiceRate: number;
  voiceVariant: CompanionVoiceVariant;
}

export const DEFAULT_COMPANION_PREFERENCES: CompanionPreferences = {
  enabled: true,
  muted: false,
  reducedMotion: false,
  verbosity: 'normal',
  injectionMode: 'mention_only',
  themeVariant: 'default',
  voiceOutputEnabled: false,
  voiceOutputMode: 'buddy_only',
  voiceRate: COMPANION_VOICE_RATE_DEFAULT,
  voiceVariant: 'system',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isEnumValue<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

export function isCompanionInjectionMode(value: unknown): value is CompanionInjectionMode {
  return isEnumValue(COMPANION_INJECTION_MODES, value);
}

export function isCompanionVerbosity(value: unknown): value is CompanionVerbosity {
  return isEnumValue(COMPANION_VERBOSITIES, value);
}

export function isCompanionThemeVariant(value: unknown): value is CompanionThemeVariant {
  return isEnumValue(COMPANION_THEME_VARIANTS, value);
}

export function isCompanionBehaviorTone(value: unknown): value is CompanionBehaviorTone {
  return isEnumValue(COMPANION_BEHAVIOR_TONES, value);
}

export function isCompanionVoiceOutputMode(value: unknown): value is CompanionVoiceOutputMode {
  return isEnumValue(COMPANION_VOICE_OUTPUT_MODES, value);
}

export function isCompanionVoiceVariant(value: unknown): value is CompanionVoiceVariant {
  return isEnumValue(COMPANION_VOICE_VARIANTS, value);
}

export function isCompanionSpecies(value: unknown): value is CompanionSpecies {
  return isEnumValue(COMPANION_SPECIES, value);
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** 读取合法范围内的语速；非法/缺失返回 null，供调用方回落默认值。 */
export function parseCompanionVoiceRate(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < COMPANION_VOICE_RATE_MIN || value > COMPANION_VOICE_RATE_MAX) return null;
  return value;
}

/**
 * 归一化 GET /settings/companion 的 `preferences`：缺失或非法字段逐项回落到
 * gateway `companionPreferencesSchema` 默认值，避免渲染出空值或错误枚举。
 */
export function extractCompanionPreferences(input: unknown): CompanionPreferences {
  const record = asRecord(input) ?? {};
  const defaults = DEFAULT_COMPANION_PREFERENCES;
  return {
    enabled: readBoolean(record['enabled'], defaults.enabled),
    muted: readBoolean(record['muted'], defaults.muted),
    reducedMotion: readBoolean(record['reducedMotion'], defaults.reducedMotion),
    verbosity: isCompanionVerbosity(record['verbosity']) ? record['verbosity'] : defaults.verbosity,
    injectionMode: isCompanionInjectionMode(record['injectionMode'])
      ? record['injectionMode']
      : defaults.injectionMode,
    themeVariant: isCompanionThemeVariant(record['themeVariant'])
      ? record['themeVariant']
      : defaults.themeVariant,
    voiceOutputEnabled: readBoolean(record['voiceOutputEnabled'], defaults.voiceOutputEnabled),
    voiceOutputMode: isCompanionVoiceOutputMode(record['voiceOutputMode'])
      ? record['voiceOutputMode']
      : defaults.voiceOutputMode,
    voiceRate: parseCompanionVoiceRate(record['voiceRate']) ?? defaults.voiceRate,
    voiceVariant: isCompanionVoiceVariant(record['voiceVariant'])
      ? record['voiceVariant']
      : defaults.voiceVariant,
  };
}

/**
 * 解析单个绑定对象。`species` 必填且必须命中枚举；可选字段仅在类型/范围合法时保留，
 * 非法可选字段静默丢弃（不把整份记录变成非法值）。
 */
export function parseCompanionBinding(input: unknown): CompanionAgentBinding | null {
  const record = asRecord(input);
  if (!record) return null;
  if (!isCompanionSpecies(record['species'])) return null;

  const binding: CompanionAgentBinding = { species: record['species'] };

  if (typeof record['displayName'] === 'string') {
    const displayName = record['displayName'].trim();
    if (displayName.length >= 1 && displayName.length <= COMPANION_DISPLAY_NAME_MAX_LENGTH) {
      binding.displayName = displayName;
    }
  }
  if (isCompanionBehaviorTone(record['behaviorTone'])) {
    binding.behaviorTone = record['behaviorTone'];
  }
  if (isCompanionInjectionMode(record['injectionMode'])) {
    binding.injectionMode = record['injectionMode'];
  }
  if (isCompanionVerbosity(record['verbosity'])) {
    binding.verbosity = record['verbosity'];
  }
  if (isCompanionThemeVariant(record['themeVariant'])) {
    binding.themeVariant = record['themeVariant'];
  }
  if (isCompanionVoiceOutputMode(record['voiceOutputMode'])) {
    binding.voiceOutputMode = record['voiceOutputMode'];
  }
  const voiceRate = parseCompanionVoiceRate(record['voiceRate']);
  if (voiceRate !== null) {
    binding.voiceRate = voiceRate;
  }
  if (isCompanionVoiceVariant(record['voiceVariant'])) {
    binding.voiceVariant = record['voiceVariant'];
  }

  return binding;
}

/** 归一化 GET 响应的 `bindings`：trim agentId 键，跳过空键与非法绑定。 */
export function extractCompanionBindings(input: unknown): Record<string, CompanionAgentBinding> {
  const record = asRecord(input);
  if (!record) return {};
  const result: Record<string, CompanionAgentBinding> = {};
  for (const [rawAgentId, rawBinding] of Object.entries(record)) {
    const agentId = rawAgentId.trim();
    if (!agentId) continue;
    const binding = parseCompanionBinding(rawBinding);
    if (!binding) continue;
    result[agentId] = binding;
  }
  return result;
}

export interface CompanionProfileSummary {
  name: string;
  species: string;
  archetype: string;
  note: string;
  rarityStars: string;
  traits: string[];
}

/** 读取只读档案摘要（GET 返回的 `profile`；PUT 不接受 profile）。 */
export function extractCompanionProfileSummary(input: unknown): CompanionProfileSummary | null {
  const record = asRecord(input);
  if (!record) return null;
  const name = typeof record['name'] === 'string' ? record['name'] : '';
  const species = typeof record['species'] === 'string' ? record['species'] : '';
  if (!name && !species) return null;
  const traits = Array.isArray(record['traits'])
    ? record['traits'].filter((item): item is string => typeof item === 'string')
    : [];
  return {
    name: name || '—',
    species: species || '—',
    archetype: typeof record['archetype'] === 'string' ? record['archetype'] : '',
    note: typeof record['note'] === 'string' ? record['note'] : '',
    rarityStars: typeof record['rarityStars'] === 'string' ? record['rarityStars'] : '',
    traits,
  };
}

export function clampCompanionVoiceRate(value: number): number {
  if (!Number.isFinite(value)) return COMPANION_VOICE_RATE_DEFAULT;
  const clamped = Math.min(COMPANION_VOICE_RATE_MAX, Math.max(COMPANION_VOICE_RATE_MIN, value));
  return Math.round(clamped * 100) / 100;
}

export function stepCompanionVoiceRate(current: number, delta: number): number {
  const base = Number.isFinite(current) ? current : COMPANION_VOICE_RATE_DEFAULT;
  return clampCompanionVoiceRate(base + delta);
}

export type CompanionVoiceRateValidation =
  { ok: true; value: number } | { ok: false; error: string };

/** 校验语速输入框：必须是 0.50–2.00 范围内的数字。 */
export function validateCompanionVoiceRateInput(raw: string): CompanionVoiceRateValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: '请输入语速' };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: '语速必须是数字' };
  }
  if (parsed < COMPANION_VOICE_RATE_MIN || parsed > COMPANION_VOICE_RATE_MAX) {
    return {
      ok: false,
      error: `语速必须在 ${COMPANION_VOICE_RATE_MIN.toFixed(2)} 到 ${COMPANION_VOICE_RATE_MAX.toFixed(2)} 之间`,
    };
  }
  return { ok: true, value: parsed };
}

export interface CompanionBindingFormValues {
  agentId: string;
  species: CompanionSpecies;
  displayName: string;
  behaviorTone: '' | CompanionBehaviorTone;
  injectionMode: '' | CompanionInjectionMode;
  verbosity: '' | CompanionVerbosity;
  themeVariant: '' | CompanionThemeVariant;
  voiceOutputMode: '' | CompanionVoiceOutputMode;
  voiceRateInput: string;
  voiceVariant: '' | CompanionVoiceVariant;
}

export function createCompanionBindingForm(
  agentId = '',
  binding?: CompanionAgentBinding,
): CompanionBindingFormValues {
  return {
    agentId,
    species: binding?.species ?? 'duck',
    displayName: binding?.displayName ?? '',
    behaviorTone: binding?.behaviorTone ?? '',
    injectionMode: binding?.injectionMode ?? '',
    verbosity: binding?.verbosity ?? '',
    themeVariant: binding?.themeVariant ?? '',
    voiceOutputMode: binding?.voiceOutputMode ?? '',
    voiceRateInput: typeof binding?.voiceRate === 'number' ? String(binding.voiceRate) : '',
    voiceVariant: binding?.voiceVariant ?? '',
  };
}

export type CompanionBindingValidation =
  | { ok: true; payload: { agentId: string; binding: CompanionAgentBinding } }
  | { ok: false; error: string };

/**
 * 校验绑定表单并构造 gateway `companionAgentBindingSchema` 载荷：
 * `species` 必填；`displayName` trim 后 1–40 字符（空串省略）；其余覆盖项留空即省略。
 */
export function validateCompanionBindingForm(
  values: CompanionBindingFormValues,
): CompanionBindingValidation {
  const agentId = values.agentId.trim();
  if (agentId.length === 0) {
    return { ok: false, error: '请填写 Agent ID' };
  }
  if (agentId.length > COMPANION_AGENT_ID_MAX_LENGTH) {
    return {
      ok: false,
      error: `Agent ID 最多 ${COMPANION_AGENT_ID_MAX_LENGTH} 个字符`,
    };
  }
  if (!isCompanionSpecies(values.species)) {
    return { ok: false, error: '请选择有效的物种' };
  }

  const binding: CompanionAgentBinding = { species: values.species };

  const displayName = values.displayName.trim();
  if (displayName.length > 0) {
    if (displayName.length > COMPANION_DISPLAY_NAME_MAX_LENGTH) {
      return {
        ok: false,
        error: `显示名称最多 ${COMPANION_DISPLAY_NAME_MAX_LENGTH} 个字符`,
      };
    }
    binding.displayName = displayName;
  }

  if (values.behaviorTone !== '') {
    if (!isCompanionBehaviorTone(values.behaviorTone)) {
      return { ok: false, error: '行为语气无效' };
    }
    binding.behaviorTone = values.behaviorTone;
  }
  if (values.injectionMode !== '') {
    if (!isCompanionInjectionMode(values.injectionMode)) {
      return { ok: false, error: '注入策略无效' };
    }
    binding.injectionMode = values.injectionMode;
  }
  if (values.verbosity !== '') {
    if (!isCompanionVerbosity(values.verbosity)) {
      return { ok: false, error: '详细度无效' };
    }
    binding.verbosity = values.verbosity;
  }
  if (values.themeVariant !== '') {
    if (!isCompanionThemeVariant(values.themeVariant)) {
      return { ok: false, error: '主题变体无效' };
    }
    binding.themeVariant = values.themeVariant;
  }
  if (values.voiceOutputMode !== '') {
    if (!isCompanionVoiceOutputMode(values.voiceOutputMode)) {
      return { ok: false, error: '语音播报模式无效' };
    }
    binding.voiceOutputMode = values.voiceOutputMode;
  }
  if (values.voiceVariant !== '') {
    if (!isCompanionVoiceVariant(values.voiceVariant)) {
      return { ok: false, error: '语音变体无效' };
    }
    binding.voiceVariant = values.voiceVariant;
  }

  const voiceRateRaw = values.voiceRateInput.trim();
  if (voiceRateRaw.length > 0) {
    const parsed = Number(voiceRateRaw);
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: '语速覆盖必须是数字' };
    }
    if (parsed < COMPANION_VOICE_RATE_MIN || parsed > COMPANION_VOICE_RATE_MAX) {
      return {
        ok: false,
        error: `语速覆盖必须在 ${COMPANION_VOICE_RATE_MIN.toFixed(2)} 到 ${COMPANION_VOICE_RATE_MAX.toFixed(2)} 之间`,
      };
    }
    binding.voiceRate = parsed;
  }

  return { ok: true, payload: { agentId, binding } };
}

/**
 * 在当前完整绑定表上新增/更新单个 Agent，返回新的完整表（不修改入参）。
 * 发送给 PUT /settings/companion 的 `bindings` 必须是这个完整表。
 */
export function upsertCompanionBinding(
  bindings: Record<string, CompanionAgentBinding>,
  agentId: string,
  binding: CompanionAgentBinding,
): Record<string, CompanionAgentBinding> {
  const normalizedAgentId = agentId.trim();
  if (!normalizedAgentId) return { ...bindings };
  const normalizedBinding = parseCompanionBinding(binding);
  if (!normalizedBinding) return { ...bindings };
  return { ...bindings, [normalizedAgentId]: normalizedBinding };
}

/** 从完整绑定表移除指定 Agent，返回新的完整表（不修改入参）。 */
export function removeCompanionBinding(
  bindings: Record<string, CompanionAgentBinding>,
  agentId: string,
): Record<string, CompanionAgentBinding> {
  const normalizedAgentId = agentId.trim();
  const next = { ...bindings };
  if (!normalizedAgentId) return next;
  delete next[normalizedAgentId];
  return next;
}

export interface CompanionPutPayload {
  preferences?: Partial<CompanionPreferences>;
  bindings?: Record<string, CompanionAgentBinding>;
}

/**
 * 构造 PUT /settings/companion 载荷：只包含本次要提交的键；
 * `bindings` 必须是完整表（服务端整包替换），`preferences` 可只带变更键（浅合并）。
 */
export function buildCompanionPutPayload(input: {
  preferences?: Partial<CompanionPreferences>;
  bindings?: Record<string, CompanionAgentBinding>;
}): CompanionPutPayload {
  const payload: CompanionPutPayload = {};
  if (input.preferences !== undefined) {
    payload.preferences = { ...input.preferences };
  }
  if (input.bindings !== undefined) {
    payload.bindings = { ...input.bindings };
  }
  return payload;
}

/** 单行描述绑定的全部可配置字段，供移动端列表展示。 */
export function describeCompanionBinding(binding: CompanionAgentBinding): string {
  const parts = [
    `物种 ${COMPANION_SPECIES_LABELS[binding.species]}（${binding.species}）`,
    `显示名 ${binding.displayName?.trim() || '默认'}`,
    `注入 ${binding.injectionMode ? COMPANION_INJECTION_MODE_LABELS[binding.injectionMode] : '继承全局'}`,
    `语气 ${binding.behaviorTone ? COMPANION_BEHAVIOR_TONE_LABELS[binding.behaviorTone] : '继承全局'}`,
    `详细度 ${binding.verbosity ? COMPANION_VERBOSITY_LABELS[binding.verbosity] : '继承全局'}`,
    `主题 ${binding.themeVariant ? COMPANION_THEME_VARIANT_LABELS[binding.themeVariant] : '继承全局'}`,
    `播报 ${binding.voiceOutputMode ? COMPANION_VOICE_OUTPUT_MODE_LABELS[binding.voiceOutputMode] : '继承全局'}`,
    `语速 ${typeof binding.voiceRate === 'number' ? `${binding.voiceRate.toFixed(2)}x` : '继承全局'}`,
    `语音 ${binding.voiceVariant ? COMPANION_VOICE_VARIANT_LABELS[binding.voiceVariant] : '继承全局'}`,
  ];
  return parts.join(' · ');
}
