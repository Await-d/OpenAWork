/**
 * 显示设置分区的纯逻辑：昵称归一化 / 校验与桌面端显示偏好更新载荷合并。
 *
 * 偏好字段名与形状对齐：
 * - `services/agent-gateway/src/user/user-display-preferences.ts`
 *   （`userDisplayPreferencesPayloadSchema`）
 * - `apps/web/src/stores/settings/display-preferences.ts`（默认值与档位文案）
 *
 * PUT /settings/display-preferences 在服务端是 `.partial()` 读旧合并；这里仍把
 * 当前 preferences 展开后再覆盖目标键，保证客户端不会丢弃未知键，也不修改入参。
 */

export const NICKNAME_MAX_LENGTH = 40;

export type ProfileUpdateInput = {
  nickname: string | null;
};

export type ProfileNicknameValidation =
  { ok: true; payload: ProfileUpdateInput } | { ok: false; error: string };

/** 把编辑框输入归一化为 PUT /settings/profile 载荷：trim；空串回落 null 清除昵称。 */
export function buildProfileUpdateInput(raw: string): ProfileNicknameValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, payload: { nickname: null } };
  }
  if (trimmed.length > NICKNAME_MAX_LENGTH) {
    return { ok: false, error: `昵称最多 ${NICKNAME_MAX_LENGTH} 个字符` };
  }
  return { ok: true, payload: { nickname: trimmed } };
}

export const MESSAGE_LAYOUT_MODES = ['unified', 'split'] as const;
export type MessageLayoutMode = (typeof MESSAGE_LAYOUT_MODES)[number];

export const EXECUTION_TRACE_DISPLAY_MODES = [
  'never-collapse',
  'collapse-after-answer',
  'collapse-always',
  'minimal',
] as const;
export type ExecutionTraceDisplayMode = (typeof EXECUTION_TRACE_DISPLAY_MODES)[number];

export const EXECUTION_TRACE_DISPLAY_MODE_LABELS: Record<ExecutionTraceDisplayMode, string> = {
  'never-collapse': '完全不折叠',
  'collapse-after-answer': '回答完成后折叠',
  'collapse-always': '过程折叠',
  minimal: '简洁',
};

export type DisplayBooleanPreferenceKey =
  | 'showMessageTimestamps'
  | 'showDuration'
  | 'showTokenBreakdown'
  | 'showReasoningBlock'
  | 'showPinnedQuestion';

export const THEME_MODES = ['system', 'light', 'dark'] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

export const THEME_MODE_LABELS: Record<ThemeMode, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

export type EditableDisplayPreferenceKey =
  'themeMode' | 'messageLayout' | 'executionTraceMode' | DisplayBooleanPreferenceKey;

export const DISPLAY_BOOLEAN_PREFERENCE_DEFAULTS: Record<DisplayBooleanPreferenceKey, boolean> = {
  showMessageTimestamps: true,
  showDuration: true,
  showTokenBreakdown: true,
  showReasoningBlock: true,
  showPinnedQuestion: true,
};

export function isMessageLayoutMode(value: unknown): value is MessageLayoutMode {
  return value === 'unified' || value === 'split';
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function resolveThemeMode(value: unknown, fallback: ThemeMode = 'system'): ThemeMode {
  return isThemeMode(value) ? value : fallback;
}

export function nextThemeMode(current: unknown): ThemeMode {
  const effective = resolveThemeMode(current, 'system');
  const index = THEME_MODES.indexOf(effective);
  return THEME_MODES[(index + 1) % THEME_MODES.length] ?? 'system';
}

export function isExecutionTraceDisplayMode(value: unknown): value is ExecutionTraceDisplayMode {
  return (
    value === 'never-collapse' ||
    value === 'collapse-after-answer' ||
    value === 'collapse-always' ||
    value === 'minimal'
  );
}

export function resolveDisplayBooleanPreference(
  preferences: Record<string, unknown> | null | undefined,
  key: DisplayBooleanPreferenceKey,
): boolean {
  const value = preferences?.[key];
  return typeof value === 'boolean' ? value : DISPLAY_BOOLEAN_PREFERENCE_DEFAULTS[key];
}

export function nextMessageLayoutMode(current: unknown): MessageLayoutMode {
  const effective = isMessageLayoutMode(current) ? current : 'unified';
  return effective === 'unified' ? 'split' : 'unified';
}

export function nextExecutionTraceDisplayMode(current: unknown): ExecutionTraceDisplayMode {
  const effective: ExecutionTraceDisplayMode = isExecutionTraceDisplayMode(current)
    ? current
    : 'collapse-after-answer';
  const index = EXECUTION_TRACE_DISPLAY_MODES.indexOf(effective);
  return (
    EXECUTION_TRACE_DISPLAY_MODES[(index + 1) % EXECUTION_TRACE_DISPLAY_MODES.length] ??
    'collapse-after-answer'
  );
}

export function describeExecutionTraceDisplayMode(mode: ExecutionTraceDisplayMode): string {
  return EXECUTION_TRACE_DISPLAY_MODE_LABELS[mode];
}

/**
 * 生成显示偏好更新载荷：保留当前对象里的其它键（含未知键），只覆盖目标键。
 * 不修改入参。
 */
export function mergeDisplayPreference(
  preferences: Record<string, unknown> | null | undefined,
  key: EditableDisplayPreferenceKey,
  value: boolean | MessageLayoutMode | ExecutionTraceDisplayMode | ThemeMode,
): Record<string, unknown> {
  return { ...(preferences ?? {}), [key]: value };
}
