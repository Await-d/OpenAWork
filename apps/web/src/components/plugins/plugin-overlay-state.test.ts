/**
 * 插件挂件状态机（`plugin-overlay-state.ts`）。
 *
 * Pins down:
 *   1. Priority: waiting > thinking > error > idle.
 *   2. `paused` maps to `waiting` (its real meaning is "waiting for a human").
 *   3. Missing state assets fall back to `idle`.
 */

import { describe, expect, it } from 'vitest';
import {
  pickStateAssetKey,
  resolveOverlayPhase,
  type OverlaySessionFacts,
} from './plugin-overlay-state.js';

function sessions(
  ...entries: Array<[string, OverlaySessionFacts]>
): Map<string, OverlaySessionFacts> {
  return new Map(entries);
}

describe('resolveOverlayPhase', () => {
  it('is idle with no sessions', () => {
    expect(resolveOverlayPhase({ sessions: sessions(), hasPendingInteraction: false })).toBe(
      'idle',
    );
  });

  it('is thinking while any session runs', () => {
    const map = sessions(['a', { state: 'running' }]);
    expect(resolveOverlayPhase({ sessions: map, hasPendingInteraction: false })).toBe('thinking');
  });

  it('treats paused as waiting, even when another session runs', () => {
    const map = sessions(['a', { state: 'running' }], ['b', { state: 'paused' }]);
    expect(resolveOverlayPhase({ sessions: map, hasPendingInteraction: false })).toBe('waiting');
  });

  it('prioritises pending interaction over running', () => {
    const map = sessions(['a', { state: 'running' }]);
    expect(resolveOverlayPhase({ sessions: map, hasPendingInteraction: true })).toBe('waiting');
  });

  it('reports error only when nothing is running or waiting', () => {
    const map = sessions(['a', { state: 'idle', lastTurnStatus: 'error' }]);
    expect(resolveOverlayPhase({ sessions: map, hasPendingInteraction: false })).toBe('error');

    const mixed = sessions(
      ['a', { state: 'idle', lastTurnStatus: 'error' }],
      ['b', { state: 'running' }],
    );
    expect(resolveOverlayPhase({ sessions: mixed, hasPendingInteraction: false })).toBe('thinking');
  });

  it('ignores non-error terminal outcomes', () => {
    const map = sessions(
      ['a', { state: 'idle', lastTurnStatus: 'completed' }],
      ['b', { state: 'idle', lastTurnStatus: 'cancelled' }],
    );
    expect(resolveOverlayPhase({ sessions: map, hasPendingInteraction: false })).toBe('idle');
  });
});

describe('pickStateAssetKey', () => {
  it('uses the phase asset when declared', () => {
    expect(pickStateAssetKey('thinking', ['idle', 'thinking'])).toBe('thinking');
  });

  it('falls back to idle when the phase has no asset', () => {
    expect(pickStateAssetKey('tool', ['idle', 'thinking'])).toBe('idle');
    expect(pickStateAssetKey('error', ['idle'])).toBe('idle');
  });

  /**
   * 只声明 `thinking` / `waiting` 而不声明 `idle` 是**合法写法**（插件可能只想在
   * 忙的时候出现）。此时若仍返回 `'idle'`，调用方查表拿到 `undefined`，
   * `OverlayView` 直接 `return null` —— 挂件整块消失且没有任何报错。
   */
  it('falls back to any loaded asset when neither the phase nor idle exists', () => {
    expect(pickStateAssetKey('idle', ['thinking'])).toBe('thinking');
    expect(pickStateAssetKey('error', ['waiting', 'thinking'])).toBe('waiting');
  });

  it('returns an empty key when nothing loaded, so the caller skips rendering', () => {
    expect(pickStateAssetKey('idle', [])).toBe('');
  });
});
