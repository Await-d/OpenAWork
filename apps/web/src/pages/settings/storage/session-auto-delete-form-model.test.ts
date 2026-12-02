import { describe, expect, it } from 'vitest';
import type { SessionAutoDeleteBounds, SessionAutoDeleteSettings } from '@openAwork/web-client';
import {
  ADVANCED_FIELDS,
  PRIMARY_FIELD,
  isDraftDirty,
  resolveDisplayBounds,
  toDisplayValue,
  toStoredValue,
  validateDraft,
} from './session-auto-delete-form-model.js';

const BOUNDS: SessionAutoDeleteBounds = {
  idleDays: { min: 1, max: 3650, default: 30 },
  maxRootsPerSweep: { min: 1, max: 10_000, default: 100 },
  maxSessionsPerSweep: { min: 1, max: 50_000, default: 500 },
  maxScannedRootsPerSweep: { min: 1, max: 50_000, default: 2000 },
  batchSize: { min: 1, max: 500, default: 20 },
  intervalHours: { min: 1, max: 720, default: 6 },
  startDelayMs: { min: 1_000, max: 86_400_000, default: 600_000 },
};

const VALID: SessionAutoDeleteSettings = {
  enabled: true,
  idleDays: 30,
  dryRun: false,
  maxRootsPerSweep: 100,
  maxSessionsPerSweep: 500,
  maxScannedRootsPerSweep: 2000,
  batchSize: 20,
  intervalHours: 6,
  startDelayMs: 600_000,
};

describe('会话自动清理表单模型', () => {
  it('startDelayMs 用秒展示、毫秒存储', () => {
    const spec = ADVANCED_FIELDS.find((field) => field.key === 'startDelayMs');
    expect(spec).toBeDefined();
    if (!spec) return;

    // 存储值 600000ms → 展示 600s。
    expect(toDisplayValue(spec, 600_000)).toBe(600);
    // 用户填 600s → 存 600000ms。
    expect(toStoredValue(spec, 600)).toBe(600_000);
    // 区间同口径换算，不能把毫秒的 min/max 直接塞给秒输入框。
    expect(resolveDisplayBounds(spec, BOUNDS)).toEqual({ min: 1, max: 86_400 });
  });

  it('无 scale 的字段原样透传', () => {
    expect(toDisplayValue(PRIMARY_FIELD, 30)).toBe(30);
    expect(toStoredValue(PRIMARY_FIELD, 30)).toBe(30);
    expect(resolveDisplayBounds(PRIMARY_FIELD, BOUNDS)).toEqual({ min: 1, max: 3650 });
  });

  it('合法草稿没有错误', () => {
    expect(validateDraft(VALID, BOUNDS)).toEqual({});
  });

  it('越界与非法值逐个报错，且按存储值判定', () => {
    const errors = validateDraft(
      {
        ...VALID,
        idleDays: 0,
        batchSize: 501,
        startDelayMs: 500, // 低于 1000ms 下限（= 0.5 秒）
        intervalHours: 1.5,
      },
      BOUNDS,
    );
    expect(Object.keys(errors).sort()).toEqual(
      ['batchSize', 'idleDays', 'intervalHours', 'startDelayMs'].sort(),
    );
  });

  it('全部字段都在校验范围内（漏一个字段等于允许保存越界值）', () => {
    const keys = [PRIMARY_FIELD, ...ADVANCED_FIELDS].map((field) => field.key);
    expect(new Set(keys).size).toBe(keys.length);
    const errors = validateDraft({ ...VALID, maxRootsPerSweep: 0, maxSessionsPerSweep: 0 }, BOUNDS);
    expect(errors.maxRootsPerSweep).toBeDefined();
    expect(errors.maxSessionsPerSweep).toBeDefined();
  });

  it('dirty 判定覆盖布尔字段', () => {
    expect(isDraftDirty(VALID, VALID)).toBe(false);
    expect(isDraftDirty({ ...VALID, dryRun: true }, VALID)).toBe(true);
    expect(isDraftDirty({ ...VALID, enabled: false }, VALID)).toBe(true);
    expect(isDraftDirty({ ...VALID, idleDays: 31 }, VALID)).toBe(true);
  });
});
