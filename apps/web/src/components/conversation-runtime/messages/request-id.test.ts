import { describe, expect, it } from 'vitest';
import { canAdoptSnapshotRound, isDerivedAssistantRequestId } from './request-id.js';

describe('isDerivedAssistantRequestId', () => {
  it('接受 `<base>:assistant:<纯数字>`', () => {
    expect(isDerivedAssistantRequestId('req-1:assistant:4', 'req-1')).toBe(true);
    expect(isDerivedAssistantRequestId('req-1:assistant:12', 'req-1')).toBe(true);
  });

  it('拒绝空轮次 / 非数字轮次 / 不同 base / 缺值', () => {
    expect(isDerivedAssistantRequestId('req-1:assistant:', 'req-1')).toBe(false);
    expect(isDerivedAssistantRequestId('req-1:assistant:x', 'req-1')).toBe(false);
    expect(isDerivedAssistantRequestId('req-2:assistant:4', 'req-1')).toBe(false);
    expect(isDerivedAssistantRequestId('req-1', 'req-1')).toBe(false);
    expect(isDerivedAssistantRequestId(undefined, 'req-1')).toBe(false);
  });
});

describe('canAdoptSnapshotRound', () => {
  it('本地 base id 可以对齐到快照的中间轮派生 id', () => {
    expect(canAdoptSnapshotRound('req-1', 'req-1:assistant:4')).toBe(true);
    expect(canAdoptSnapshotRound('req-1', 'req-1')).toBe(true);
  });

  it('反方向（本地派生 vs 快照 base）不得对齐：那是中间轮 vs 终轮', () => {
    expect(canAdoptSnapshotRound('req-1:assistant:1', 'req-1')).toBe(false);
  });

  it('同一请求的不同中间轮不互认', () => {
    expect(canAdoptSnapshotRound('req-1:assistant:4', 'req-1:assistant:5')).toBe(false);
    expect(canAdoptSnapshotRound('req-1:assistant:1', 'req-1:assistant:1')).toBe(true);
  });

  it('不同请求互不认，任一侧缺失不构成冲突', () => {
    expect(canAdoptSnapshotRound('req-1', 'req-2:assistant:1')).toBe(false);
    expect(canAdoptSnapshotRound('req-1:assistant:1', 'req-2:assistant:1')).toBe(false);
    expect(canAdoptSnapshotRound(undefined, 'req-1:assistant:1')).toBe(true);
    expect(canAdoptSnapshotRound('req-1', undefined)).toBe(true);
  });
});
