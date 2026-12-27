import { describe, expect, it } from 'vitest';
import { createStudioSharedState } from './shared-state.js';

describe('createStudioSharedState', () => {
  it('参数按范围归一化并向订阅者广播，相同值不重复通知', () => {
    const state = createStudioSharedState();
    const received: number[] = [];
    const unsubscribe = state.subscribeParams((params) => received.push(params.exposure));
    state.setParams({ exposure: 1.4 });
    state.setParams({ exposure: 1.4 });
    state.setParams({ exposure: 99 });
    expect(received).toEqual([1.4, 1.8]);
    expect(state.getParams().exposure).toBe(1.8);
    unsubscribe();
    state.setParams({ exposure: 0.8 });
    expect(received).toEqual([1.4, 1.8]);
  });

  it('订阅者可通过 source 忽略自身回写', () => {
    const state = createStudioSharedState();
    const self = {};
    const other = {};
    const seen: Array<{ exposure: number; fromSelf: boolean }> = [];
    state.subscribeParams((params, source) => {
      seen.push({ exposure: params.exposure, fromSelf: source === self });
    });
    state.setParams({ exposure: 1.2 }, self);
    state.setParams({ exposure: 1.3 }, other);
    expect(seen).toEqual([
      { exposure: 1.2, fromSelf: true },
      { exposure: 1.3, fromSelf: false },
    ]);
  });

  it('相机快照共享并忽略相同快照的重复写入', () => {
    const state = createStudioSharedState();
    const received: string[] = [];
    state.subscribeCamera((camera) => {
      if (camera) received.push(`${camera.preset}:${camera.radius.toFixed(1)}`);
    });
    const snapshot = {
      preset: 'stage' as const,
      yaw: 0.2,
      pitch: 0.3,
      radius: 8.4,
      target: [0, 2, 0] as [number, number, number],
      eye: [1, 2, 3] as [number, number, number],
    };
    state.setCamera(snapshot);
    state.setCamera({ ...snapshot });
    state.setCamera({ ...snapshot, preset: 'top', radius: 21 });
    expect(received).toEqual(['stage:8.4', 'top:21.0']);
    expect(state.getCamera()?.preset).toBe('top');
  });
});
