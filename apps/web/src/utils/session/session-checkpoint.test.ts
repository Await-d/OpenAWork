import { describe, expect, it } from 'vitest';
import {
  formatSessionCheckpointPhase,
  parseSessionCheckpointMetadata,
} from './session-checkpoint.js';

describe('parseSessionCheckpointMetadata', () => {
  it('解析合法 checkpoint', () => {
    const checkpoint = parseSessionCheckpointMetadata(
      JSON.stringify({
        checkpoint: {
          blockedReason: '等接口',
          note: '卡在鉴权',
          phase: 'blocked',
          updatedAt: 1,
          updatedBy: 'agent',
        },
        modelId: 'keep',
      }),
    );
    expect(checkpoint).toMatchObject({
      blockedReason: '等接口',
      note: '卡在鉴权',
      phase: 'blocked',
      updatedBy: 'agent',
    });
  });

  it('缺字段 / 未知 phase / 坏 JSON 返回 null', () => {
    expect(parseSessionCheckpointMetadata(null)).toBeNull();
    expect(parseSessionCheckpointMetadata('not-json')).toBeNull();
    expect(parseSessionCheckpointMetadata('{}')).toBeNull();
    expect(
      parseSessionCheckpointMetadata(
        JSON.stringify({
          checkpoint: { note: 'x', phase: 'unknown', updatedAt: 1, updatedBy: 'agent' },
        }),
      ),
    ).toBeNull();
    expect(
      parseSessionCheckpointMetadata(
        JSON.stringify({ checkpoint: { note: 'x', phase: 'todo', updatedAt: 1 } }),
      ),
    ).toBeNull();
  });
});

describe('formatSessionCheckpointPhase', () => {
  it('返回中文标签', () => {
    expect(formatSessionCheckpointPhase('todo')).toBe('待开始');
    expect(formatSessionCheckpointPhase('blocked')).toBe('受阻');
  });
});
