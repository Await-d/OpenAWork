import { describe, expect, it } from 'vitest';
import {
  buildProfileUpdateInput,
  describeExecutionTraceDisplayMode,
  DISPLAY_BOOLEAN_PREFERENCE_DEFAULTS,
  isThemeMode,
  mergeDisplayPreference,
  NICKNAME_MAX_LENGTH,
  nextExecutionTraceDisplayMode,
  nextMessageLayoutMode,
  nextThemeMode,
  resolveDisplayBooleanPreference,
  resolveThemeMode,
  THEME_MODE_LABELS,
  THEME_MODES,
} from './display-settings';

describe('buildProfileUpdateInput', () => {
  it('trim 昵称并保留非空值', () => {
    expect(buildProfileUpdateInput('  小助手  ')).toEqual({
      ok: true,
      payload: { nickname: '小助手' },
    });
  });

  it('空字符串与纯空白归一化为 null（清除昵称）', () => {
    expect(buildProfileUpdateInput('')).toEqual({ ok: true, payload: { nickname: null } });
    expect(buildProfileUpdateInput('   \n\t ')).toEqual({ ok: true, payload: { nickname: null } });
  });

  it('超过长度上限时返回可展示的错误', () => {
    const max = 'a'.repeat(NICKNAME_MAX_LENGTH);
    expect(buildProfileUpdateInput(max)).toEqual({ ok: true, payload: { nickname: max } });

    const tooLong = 'a'.repeat(NICKNAME_MAX_LENGTH + 1);
    const result = buildProfileUpdateInput(tooLong);
    expect(result).toEqual({
      ok: false,
      error: `昵称最多 ${NICKNAME_MAX_LENGTH} 个字符`,
    });
  });
});

describe('display preference helpers', () => {
  it('合并更新只覆盖目标键并保留未知键，且不修改原对象', () => {
    const current = {
      futureKey: { nested: true },
      showMessageTimestamps: true,
      themeMode: 'dark',
    };

    const next = mergeDisplayPreference(current, 'showMessageTimestamps', false);

    expect(next).toEqual({
      futureKey: { nested: true },
      showMessageTimestamps: false,
      themeMode: 'dark',
    });
    expect(current.showMessageTimestamps).toBe(true);
    expect(mergeDisplayPreference(null, 'messageLayout', 'split')).toEqual({
      messageLayout: 'split',
    });
  });

  it('布尔偏好缺失或类型非法时回落到 web 默认值', () => {
    expect(DISPLAY_BOOLEAN_PREFERENCE_DEFAULTS.showMessageTimestamps).toBe(true);
    expect(resolveDisplayBooleanPreference(null, 'showMessageTimestamps')).toBe(true);
    expect(
      resolveDisplayBooleanPreference({ showMessageTimestamps: 'false' }, 'showMessageTimestamps'),
    ).toBe(true);
    expect(
      resolveDisplayBooleanPreference({ showMessageTimestamps: false }, 'showMessageTimestamps'),
    ).toBe(false);
    expect(resolveDisplayBooleanPreference({}, 'showReasoningBlock')).toBe(true);
  });

  it('消息布局与执行过程档位在已知值间循环，未知值从默认档继续', () => {
    expect(nextMessageLayoutMode('unified')).toBe('split');
    expect(nextMessageLayoutMode('split')).toBe('unified');
    expect(nextMessageLayoutMode(undefined)).toBe('split');
    expect(nextMessageLayoutMode('bogus')).toBe('split');

    expect(nextExecutionTraceDisplayMode('never-collapse')).toBe('collapse-after-answer');
    expect(nextExecutionTraceDisplayMode('collapse-after-answer')).toBe('collapse-always');
    expect(nextExecutionTraceDisplayMode('collapse-always')).toBe('minimal');
    expect(nextExecutionTraceDisplayMode('minimal')).toBe('never-collapse');
    expect(nextExecutionTraceDisplayMode(undefined)).toBe('collapse-always');
    expect(nextExecutionTraceDisplayMode(42)).toBe('collapse-always');

    expect(describeExecutionTraceDisplayMode('collapse-after-answer')).toBe('回答完成后折叠');
    expect(describeExecutionTraceDisplayMode('minimal')).toBe('简洁');
  });

  it('主题模式只接受 system / light / dark，并在三档间循环', () => {
    expect(THEME_MODES).toEqual(['system', 'light', 'dark']);
    expect(THEME_MODE_LABELS).toEqual({ system: '跟随系统', light: '浅色', dark: '深色' });
    expect(isThemeMode('system')).toBe(true);
    expect(isThemeMode('light')).toBe(true);
    expect(isThemeMode('dark')).toBe(true);
    expect(isThemeMode('neon')).toBe(false);
    expect(isThemeMode(undefined)).toBe(false);

    expect(resolveThemeMode('dark')).toBe('dark');
    expect(resolveThemeMode('neon')).toBe('system');
    expect(resolveThemeMode(undefined, 'light')).toBe('light');

    expect(nextThemeMode('system')).toBe('light');
    expect(nextThemeMode('light')).toBe('dark');
    expect(nextThemeMode('dark')).toBe('system');
    expect(nextThemeMode(undefined)).toBe('light');
    expect(nextThemeMode('bogus')).toBe('light');

    const current = { themeMode: 'dark', futureKey: 1 };
    const next = mergeDisplayPreference(current, 'themeMode', nextThemeMode(current.themeMode));
    expect(next).toEqual({ themeMode: 'system', futureKey: 1 });
    expect(current.themeMode).toBe('dark');
  });
});
