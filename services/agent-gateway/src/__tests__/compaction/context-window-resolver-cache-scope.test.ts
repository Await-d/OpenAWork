import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearAllDiscoveredContextWindows,
  clearDiscoveredContextWindow,
  recordDiscoveredContextWindow,
  resolveEffectiveContextWindow,
} from '../../compaction/context-window-resolver.js';

const USER = 'context-window-scope-user';
const MODEL = 'context-window-scope-model';
const PRESET = 200_000;

beforeEach(() => {
  clearAllDiscoveredContextWindows();
});

describe('探底窗口缓存按挡位隔离', () => {
  it('不同挡位互不污染：无挡位会话的探底值不得压过显式挡位', () => {
    // 会话 A（未设挡位）撞到中转渠道限额，探到 100k。
    recordDiscoveredContextWindow(USER, MODEL, 100_000, PRESET);
    expect(resolveEffectiveContextWindow(USER, MODEL, PRESET)).toBe(100_000);

    // 会话 B 显式挡位 180k —— 历史实现按 `userId:modelId` 共享，会在这里拿到 100k。
    expect(resolveEffectiveContextWindow(USER, MODEL, PRESET, 180_000)).toBe(180_000);
  });

  it('同挡位仍然共享（探底收益保留）', () => {
    recordDiscoveredContextWindow(USER, MODEL, 100_000, PRESET, 180_000);
    expect(resolveEffectiveContextWindow(USER, MODEL, PRESET, 180_000)).toBe(100_000);
    // 未设挡位的会话是另一个桶，不受影响。
    expect(resolveEffectiveContextWindow(USER, MODEL, PRESET)).toBe(PRESET);
  });

  it('清理配置会清掉该 user+model 的全部挡位桶', () => {
    recordDiscoveredContextWindow(USER, MODEL, 100_000, PRESET);
    recordDiscoveredContextWindow(USER, MODEL, 120_000, PRESET, 180_000);

    clearDiscoveredContextWindow(USER, MODEL);

    expect(resolveEffectiveContextWindow(USER, MODEL, PRESET)).toBe(PRESET);
    expect(resolveEffectiveContextWindow(USER, MODEL, PRESET, 180_000)).toBe(180_000);
  });
});
