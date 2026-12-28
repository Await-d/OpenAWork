import { describe, expect, it } from 'vitest';
import { computeAgentAnimation, STUDIO_POSES } from './agent-animation.js';

function range(values: number[]): number {
  return Math.max(...values) - Math.min(...values);
}

const SAMPLES = Array.from({ length: 49 }, (_, i) => i * 0.2);

describe('team-studio agent animation', () => {
  it('每个状态在时间推进下都有全景镜头可辨的身体 / 头部动画', () => {
    for (const pose of STUDIO_POSES) {
      const frames = SAMPLES.map((t) => computeAgentAnimation(pose, t, 1, 0.4, 0.2));
      expect(range(frames.map((f) => f.bob))).toBeGreaterThan(0.04);
      expect(range(frames.map((f) => f.leanX))).toBeGreaterThan(0.1);
      expect(range(frames.map((f) => f.headYaw))).toBeGreaterThan(0.35);
      expect(range(frames.map((f) => f.headNod))).toBeGreaterThan(0.15);
      for (const frame of frames) {
        expect(Number.isFinite(frame.leanZ)).toBe(true);
      }
    }
  });

  it('工作 / 讨论 / 行走状态带动双臂大幅动作，休息态保持捧杯稳定', () => {
    const work = SAMPLES.map((t) => computeAgentAnimation('work', t, 1, 0.4, 0.2));
    expect(
      Math.max(range(work.map((f) => f.armLeftX)), range(work.map((f) => f.armRightX))),
    ).toBeGreaterThan(0.25);
    const discuss = SAMPLES.map((t) => computeAgentAnimation('discuss', t, 1, 0.4, 0.2));
    expect(range(discuss.map((f) => f.armRightZ))).toBeGreaterThan(0.7);
    const walk = SAMPLES.map((t) => computeAgentAnimation('walk', t, 1, 0.4, 0.2));
    expect(range(walk.map((f) => f.armLeftX))).toBeGreaterThan(1.4);
    expect(range(walk.map((f) => f.legLeftX))).toBeGreaterThan(0.9);
    expect(range(walk.map((f) => f.legRightX))).toBeGreaterThan(0.9);
    for (const frame of walk) {
      expect(Math.sign(frame.legLeftX)).toBe(-Math.sign(frame.legRightX));
    }

    const rest = SAMPLES.map((t) => computeAgentAnimation('rest', t, 1, 0.4, 0.2));
    expect(rest.every((f) => f.armLeftX === 0 && f.armLeftZ === 0)).toBe(true);
    expect(rest.every((f) => f.armRightX === 0 && f.armRightZ === 0)).toBe(true);
    expect(range(rest.map((f) => f.breath))).toBeGreaterThan(1.5);
  });

  it('工作态双手交替敲击（一只手按下时另一只手抬起）', () => {
    const phase = 0.2;
    const downLeft = computeAgentAnimation('work', (Math.PI / 2 - phase) / 8, 1, phase, 0);
    expect(Math.abs(downLeft.armLeftX)).toBeLessThan(0.01);
    expect(downLeft.armRightX).toBeLessThan(-0.25);
    const downRight = computeAgentAnimation('work', (Math.PI * 1.5 - phase) / 8, 1, phase, 0);
    expect(downRight.armLeftX).toBeLessThan(-0.25);
    expect(Math.abs(downRight.armRightX)).toBeLessThan(0.01);
  });
});
