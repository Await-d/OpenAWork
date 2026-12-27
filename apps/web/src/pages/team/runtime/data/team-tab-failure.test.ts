import { describe, expect, it } from 'vitest';
import {
  buildTeamTabFailureItems,
  mergeTeamTabFailureHandoffs,
  type TeamTabFailureHandoffSnapshot,
} from './team-tab-failure.js';

function failedHandoff(
  overrides: Partial<TeamTabFailureHandoffSnapshot> = {},
): TeamTabFailureHandoffSnapshot {
  return {
    failureReason: 'planning-generation-failed: 生成超时；需要用户介入',
    fromRoleLayer: 'reception',
    fromSessionId: 'session-reception',
    id: 'handoff-failed',
    recoverableFailure: true,
    retryCount: 1,
    state: 'failed',
    toRoleLayer: 'pm1',
    toSessionId: 'session-pm1',
    updatedAt: 2_000,
    ...overrides,
  };
}

describe('team-tab-failure', () => {
  it('把失败 handoff 转成带层级与用户化原因的可展示项', () => {
    const items = buildTeamTabFailureItems({ handoffs: [failedHandoff()] });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      handoffId: 'handoff-failed',
      layerLabel: '规划层',
      reason: '生成超时',
      recoverable: true,
      retryCount: 1,
      transitionLabel: '接待层 → 规划层',
    });
  });

  it('已确认处置的失败项不再展示', () => {
    const items = buildTeamTabFailureItems({
      handoffs: [failedHandoff({ reviewDispositionHandled: true })],
    });

    expect(items).toEqual([]);
  });

  it('新一轮已有活跃 handoff 时，上一轮遗留失败不再算当前卡点', () => {
    const items = buildTeamTabFailureItems({
      handoffs: [
        failedHandoff({ id: 'old-failed', updatedAt: 1_000 }),
        failedHandoff({
          failureReason: null,
          id: 'new-running',
          recoverableFailure: false,
          state: 'running',
          updatedAt: 3_000,
        }),
      ],
    });

    expect(items).toEqual([]);
  });

  it('活跃之后产生的新失败仍然展示，并按时间倒序排列', () => {
    const items = buildTeamTabFailureItems({
      handoffs: [
        failedHandoff({ id: 'older-failed', updatedAt: 2_000 }),
        failedHandoff({
          failureReason: 'planning-generation-failed: 新失败；需要用户介入',
          id: 'newer-failed',
          updatedAt: 4_000,
        }),
        failedHandoff({
          id: 'active',
          recoverableFailure: false,
          state: 'running',
          updatedAt: 1_000,
        }),
      ],
    });

    expect(items.map((item) => item.id)).toEqual(['newer-failed', 'older-failed']);
  });

  it('没有 handoff 但会话报告失败任务数时给出会话级兜底项', () => {
    const items = buildTeamTabFailureItems({ handoffs: [], taskFailedCount: 2 });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      handoffId: null,
      layerLabel: '会话',
      recoverable: false,
    });
    expect(items[0]?.reason).toContain('2 个失败任务');
  });

  it('合并多来源 handoff 时按 id 去重并保留先出现的实时快照', () => {
    const merged = mergeTeamTabFailureHandoffs(
      [failedHandoff({ id: 'shared', retryCount: 2 })],
      [
        failedHandoff({ id: 'shared', retryCount: 0 }),
        failedHandoff({ id: 'rest-only', retryCount: 1 }),
      ],
    );

    expect(merged).toHaveLength(2);
    expect(merged.find((item) => item.id === 'shared')?.retryCount).toBe(2);
    expect(merged.find((item) => item.id === 'rest-only')?.retryCount).toBe(1);
  });
});
