import { describe, expect, it } from 'vitest';
import { createCharacterRig } from './character-rig.js';

function createFakeGl(): WebGLRenderingContext {
  return {
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    createBuffer: () => ({}) as WebGLBuffer,
    bindBuffer: () => undefined,
    bufferData: () => undefined,
    deleteBuffer: () => undefined,
  } as unknown as WebGLRenderingContext;
}

describe('team-studio character rig', () => {
  it('姿态交叉淡化时保留旧姿态，供工作态桌沿笔电同步淡出', () => {
    const rig = createCharacterRig(createFakeGl());
    rig.setPose('pm1:0', 'work', 0, { animate: false, walking: false });
    const initial = rig.getDrawState('pm1:0', 'work');
    expect(initial?.previousPose).toBeNull();

    rig.setPose('pm1:0', 'discuss', 0, { animate: true, walking: false });
    const fading = rig.getDrawState('pm1:0', 'discuss');
    expect(fading?.previousKind).toBe('pose');
    expect(fading?.previousPose).toBe('work');

    rig.advance(1);
    const settled = rig.getDrawState('pm1:0', 'discuss');
    expect(settled?.previous).toBeNull();
    expect(settled?.previousPose).toBeNull();
    rig.destroy();
  });

  it('行走到达淡入时旧姿态为 walk，不触发工作态笔电淡出', () => {
    const rig = createCharacterRig(createFakeGl());
    rig.setPose('pm1:0', 'work', 0, { animate: false, walking: false });
    rig.ensureWalk('pm1:0', 0);
    rig.markArrival('pm1:0');
    const state = rig.getDrawState('pm1:0', 'work');
    expect(state?.previousKind).toBe('walk');
    expect(state?.previousPose).toBe('walk');
    rig.destroy();
  });
});
