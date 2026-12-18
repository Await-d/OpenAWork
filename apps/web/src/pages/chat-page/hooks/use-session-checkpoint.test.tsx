// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { SessionCheckpointFrameValue } from '@openAwork/web-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessionCheckpointsStore } from '../../../stores/session-checkpoints.js';
import { useSessionCheckpoint } from './use-session-checkpoint.js';

const getCheckpointMock = vi.fn();

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createSessionsClient: () => ({ getSessionCheckpoint: getCheckpointMock }),
  };
});

const CHECKPOINT: SessionCheckpointFrameValue = {
  note: '实现完成',
  phase: 'in-progress',
  updatedAt: 1,
  updatedBy: 'agent',
};

beforeEach(() => {
  getCheckpointMock.mockReset();
  useSessionCheckpointsStore.setState({ bySession: {} });
});

afterEach(() => {
  cleanup();
});

describe('useSessionCheckpoint', () => {
  it('初始从轻量端点读取 checkpoint', async () => {
    getCheckpointMock.mockResolvedValue(CHECKPOINT);
    const { result } = renderHook(() =>
      useSessionCheckpoint({
        gatewayUrl: 'http://localhost:3000',
        sessionId: 's-1',
        token: 'token-1',
      }),
    );

    await waitFor(() => {
      expect(result.current).toEqual(CHECKPOINT);
    });
    expect(getCheckpointMock).toHaveBeenCalledWith(
      'token-1',
      's-1',
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it('store 的实时覆盖优先于初始值', async () => {
    getCheckpointMock.mockResolvedValue(CHECKPOINT);
    const { result } = renderHook(() =>
      useSessionCheckpoint({
        gatewayUrl: 'http://localhost:3000',
        sessionId: 's-1',
        token: 'token-1',
      }),
    );
    await waitFor(() => {
      expect(result.current).toEqual(CHECKPOINT);
    });

    const live: SessionCheckpointFrameValue = {
      note: '开始评审',
      phase: 'in-review',
      updatedAt: 2,
      updatedBy: 'user',
    };
    act(() => {
      useSessionCheckpointsStore.getState().applyCheckpoint('s-1', live);
    });
    expect(result.current).toEqual(live);

    act(() => {
      useSessionCheckpointsStore.getState().applyCheckpoint('s-1', null);
    });
    expect(result.current).toBeNull();
  });

  it('缺少 sessionId / token 时不请求', () => {
    const { result } = renderHook(() =>
      useSessionCheckpoint({
        gatewayUrl: 'http://localhost:3000',
        sessionId: null,
        token: null,
      }),
    );
    expect(result.current).toBeNull();
    expect(getCheckpointMock).not.toHaveBeenCalled();
  });

  it('请求失败按无 checkpoint 处理', async () => {
    getCheckpointMock.mockRejectedValue(new Error('网络异常'));
    const { result } = renderHook(() =>
      useSessionCheckpoint({
        gatewayUrl: 'http://localhost:3000',
        sessionId: 's-1',
        token: 'token-1',
      }),
    );
    await waitFor(() => {
      expect(getCheckpointMock).toHaveBeenCalled();
    });
    expect(result.current).toBeNull();
  });
});
