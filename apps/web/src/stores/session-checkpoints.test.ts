import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionCheckpointFrameValue } from '@openAwork/web-client';
import { useSessionCheckpointsStore } from './session-checkpoints.js';

const CHECKPOINT: SessionCheckpointFrameValue = {
  note: '实现完成',
  phase: 'in-progress',
  updatedAt: 1,
  updatedBy: 'agent',
};

beforeEach(() => {
  useSessionCheckpointsStore.setState({ bySession: {} });
});

describe('useSessionCheckpointsStore', () => {
  it('按 sessionId 写入 / 覆盖 / 清空', () => {
    useSessionCheckpointsStore.getState().applyCheckpoint('s-1', CHECKPOINT);
    expect(useSessionCheckpointsStore.getState().bySession['s-1']).toEqual(CHECKPOINT);

    useSessionCheckpointsStore.getState().applyCheckpoint('s-1', null);
    expect(useSessionCheckpointsStore.getState().bySession['s-1']).toBeNull();

    useSessionCheckpointsStore.getState().clearSession('s-1');
    expect(useSessionCheckpointsStore.getState().bySession).toEqual({});
  });

  it('清空不存在的会话时保持原对象引用', () => {
    useSessionCheckpointsStore.getState().applyCheckpoint('s-1', CHECKPOINT);
    const before = useSessionCheckpointsStore.getState().bySession;

    useSessionCheckpointsStore.getState().clearSession('missing');

    expect(useSessionCheckpointsStore.getState().bySession).toBe(before);
  });
});
