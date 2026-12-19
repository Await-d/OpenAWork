import { describe, expect, it } from 'vitest';
import {
  buildMemorySettingsUpdate,
  extractMemorySettings,
  type MemorySettingsSnapshot,
} from './memory-settings';

const FULL: MemorySettingsSnapshot = {
  enabled: true,
  autoExtract: false,
  maxTokenBudget: 4096,
  minConfidence: 0.4,
  autoWriteMinConfidence: 0.75,
  reviewLowConfidence: false,
  semanticMaintenance: true,
  autoApplySafeMaintenance: true,
};

describe('memory settings', () => {
  it('解包 { settings } 并保留全部字段', () => {
    expect(extractMemorySettings({ settings: FULL })).toEqual(FULL);
    expect(extractMemorySettings(FULL)).toEqual(FULL);
  });

  it('缺失字段补默认值，空对象与非法响应返回 null', () => {
    expect(extractMemorySettings({ settings: { enabled: false } })).toEqual({
      enabled: false,
      autoExtract: true,
      maxTokenBudget: 2000,
      minConfidence: 0.3,
      autoWriteMinConfidence: 0.65,
      reviewLowConfidence: true,
      semanticMaintenance: false,
      autoApplySafeMaintenance: false,
    });
    expect(extractMemorySettings({})).toBeNull();
    expect(extractMemorySettings({ settings: {} })).toBeNull();
    expect(extractMemorySettings(null)).toBeNull();
  });

  it('切换单个开关时保留其它设置（PUT 需要完整对象）', () => {
    expect(buildMemorySettingsUpdate(FULL, { autoExtract: true })).toEqual({
      ...FULL,
      autoExtract: true,
    });
    expect(buildMemorySettingsUpdate(FULL, { enabled: false })).toEqual({
      ...FULL,
      enabled: false,
    });
    expect(buildMemorySettingsUpdate(FULL, { semanticMaintenance: false })).toEqual({
      ...FULL,
      semanticMaintenance: false,
    });
  });
});
