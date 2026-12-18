import { create } from 'zustand';
import type { SessionCheckpointFrameValue } from '@openAwork/web-client';

interface SessionCheckpointsState {
  /**
   * `sessionId → checkpoint`。
   *
   * `undefined`（键不存在）= 本端没收到过实时更新，消费方回退到 `metadata_json`；
   * `null` = 服务端明确清空（当前没有 checkpoint）。
   */
  bySession: Record<string, SessionCheckpointFrameValue | null>;
  applyCheckpoint: (sessionId: string, checkpoint: SessionCheckpointFrameValue | null) => void;
  clearSession: (sessionId: string) => void;
}

export const useSessionCheckpointsStore = create<SessionCheckpointsState>((set) => ({
  bySession: {},
  applyCheckpoint: (sessionId, checkpoint) =>
    set((state) => ({
      bySession: { ...state.bySession, [sessionId]: checkpoint },
    })),
  clearSession: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.bySession)) {
        return state;
      }
      const next = { ...state.bySession };
      delete next[sessionId];
      return { bySession: next };
    }),
}));
