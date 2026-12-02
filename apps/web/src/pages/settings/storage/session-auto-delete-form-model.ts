import type { SessionAutoDeleteBounds, SessionAutoDeleteSettings } from '@openAwork/web-client';

export type SessionAutoDeleteNumericKey = Exclude<
  keyof SessionAutoDeleteSettings,
  'enabled' | 'dryRun'
>;

export interface SessionAutoDeleteFieldSpec {
  key: SessionAutoDeleteNumericKey;
  label: string;
  hint: string;
  /** 对应的区间定义（`bounds` 里的一项）。 */
  boundsKey: keyof SessionAutoDeleteBounds;
  unit: string;
  /**
   * 显示值 × scale = 存储值。
   *
   * 只有 `startDelayMs` 用到（UI 用秒、存毫秒）：让用户填 `600000` 毫秒是在
   * 逼他自己做除法，而填错一个 0 就是「延迟 16 分钟」变成「延迟 11 天」。
   */
  scale?: number;
}

export const PRIMARY_FIELD: SessionAutoDeleteFieldSpec = {
  key: 'idleDays',
  label: '保留天数',
  hint: '超过该天数没有任何活动的会话会被清理。只清理已停止、无待审批、无活跃运行的会话树。',
  boundsKey: 'idleDays',
  unit: '天',
};

export const ADVANCED_FIELDS: readonly SessionAutoDeleteFieldSpec[] = [
  {
    key: 'intervalHours',
    label: '执行间隔',
    hint: '定时检查的周期。',
    boundsKey: 'intervalHours',
    unit: '小时',
  },
  {
    key: 'startDelayMs',
    label: '启动后首次执行延迟',
    hint: '避免网关刚启动就清理；保存后从此刻重新计时。',
    boundsKey: 'startDelayMs',
    unit: '秒',
    scale: 1000,
  },
  {
    key: 'maxRootsPerSweep',
    label: '单轮最多删除的会话树',
    hint: '积压很多时会被这道上限分成多轮，避免一次删太久。',
    boundsKey: 'maxRootsPerSweep',
    unit: '个',
  },
  {
    key: 'maxSessionsPerSweep',
    label: '单轮最多删除的会话',
    hint: '会话树内所有节点累计计入。',
    boundsKey: 'maxSessionsPerSweep',
    unit: '个',
  },
  {
    key: 'maxScannedRootsPerSweep',
    label: '单轮最多扫描的候选',
    hint: '候选大多会被整树判定跳过，这道上限防止「扫得完但删不动」的长跑。',
    boundsKey: 'maxScannedRootsPerSweep',
    unit: '个',
  },
  {
    key: 'batchSize',
    label: '每批处理数量',
    hint: '每批之间会让出事件循环，调小可以让清理对其它请求更温和。',
    boundsKey: 'batchSize',
    unit: '个',
  },
];

/** 显示值 → 存储值。 */
export function toStoredValue(spec: SessionAutoDeleteFieldSpec, displayValue: number): number {
  return spec.scale === undefined ? displayValue : displayValue * spec.scale;
}

/** 存储值 → 显示值。 */
export function toDisplayValue(spec: SessionAutoDeleteFieldSpec, storedValue: number): number {
  return spec.scale === undefined ? storedValue : Math.round(storedValue / spec.scale);
}

/** 显示值语境下的区间（与 `toDisplayValue` 同口径）。 */
export function resolveDisplayBounds(
  spec: SessionAutoDeleteFieldSpec,
  bounds: SessionAutoDeleteBounds,
): { min: number; max: number } {
  const range = bounds[spec.boundsKey];
  if (spec.scale === undefined) return { min: range.min, max: range.max };
  return { min: Math.ceil(range.min / spec.scale), max: Math.floor(range.max / spec.scale) };
}

/**
 * 校验整份草稿，返回 `字段 → 错误文案`。
 *
 * 按**存储值**校验（不是显示值）：网关的 schema 校验的也是存储值，
 * 两边口径一致才不会出现「前端说没问题、保存 400」。
 */
export function validateDraft(
  draft: SessionAutoDeleteSettings,
  bounds: SessionAutoDeleteBounds,
): Partial<Record<SessionAutoDeleteNumericKey, string>> {
  const errors: Partial<Record<SessionAutoDeleteNumericKey, string>> = {};
  for (const spec of [PRIMARY_FIELD, ...ADVANCED_FIELDS]) {
    const range = bounds[spec.boundsKey];
    const value = draft[spec.key];
    if (!Number.isInteger(value) || value < range.min || value > range.max) {
      errors[spec.key] = `请输入 ${range.min}–${range.max} 之间的整数。`;
    }
  }
  return errors;
}

export function isDraftDirty(
  draft: SessionAutoDeleteSettings,
  saved: SessionAutoDeleteSettings,
): boolean {
  return (Object.keys(draft) as Array<keyof SessionAutoDeleteSettings>).some(
    (key) => draft[key] !== saved[key],
  );
}
