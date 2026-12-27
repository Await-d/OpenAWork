import { describe, expect, it } from 'vitest';
import { formatOfficeRuntimeStatus, resolveOfficeRuntimeStatus } from './office-canvas-textures.js';
import texturesSource from './office-canvas-textures.ts?raw';
import canvasSource from './OfficeThreeCanvas.tsx?raw';
import studioDataSource from './team-studio/studio-data.ts?raw';

describe('office runtime helpers', () => {
  it('会从旧状态文案回退解析实时状态', () => {
    expect(resolveOfficeRuntimeStatus({ statusLabel: '已暂停' })).toBe('paused');
    expect(resolveOfficeRuntimeStatus({ statusLabel: '已空闲' })).toBe('idle');
    expect(resolveOfficeRuntimeStatus({ statusLabel: '运行中' })).toBe('running');
    expect(resolveOfficeRuntimeStatus({ runtimeStatus: 'failed', statusLabel: '运行中' })).toBe(
      'failed',
    );
  });

  it('格式化运行态文案', () => {
    expect(formatOfficeRuntimeStatus('paused')).toBe('已暂停');
    expect(formatOfficeRuntimeStatus('running')).toBe('运行中');
  });
});

// 台账 TB-022 的判据口径包含「该目录 grep 旧金色常量零命中」，
// 因此这里**不写字面量**：拼出来只是为了不把自己的断言变成那处命中。
const LEGACY_CROWN_COLOR = ['ffd', '700'].join('');

describe('3D 场景王冠颜色', () => {
  it('3D 场景的王冠由真实数据 crown 字段驱动，且不再出现旧金色常量', () => {
    expect(canvasSource).toContain('buildStudioAgents');
    expect(texturesSource).not.toContain(LEGACY_CROWN_COLOR);
    expect(canvasSource).not.toContain(LEGACY_CROWN_COLOR);
    expect(studioDataSource).not.toContain(LEGACY_CROWN_COLOR);
  });
});
