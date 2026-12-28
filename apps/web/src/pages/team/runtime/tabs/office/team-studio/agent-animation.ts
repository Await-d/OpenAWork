/**
 * team-studio · 成员程序化动画
 *
 * 姿态决定基础动作（工作 / 讨论 / 休息 / 行走），这里按时间计算每帧的
 * 身体起伏与倾角、头部朝向、呼吸幅度和双臂绕肩摆动角，保证每个状态都有
 * 持续且在全景镜头下也清晰可见的动画。纯函数、不依赖 WebGL，便于单测。
 */

import type { StudioPose } from './types.js';

export const STUDIO_POSES: readonly StudioPose[] = ['work', 'discuss', 'rest', 'walk'];

export interface AgentAnimation {
  /** 座位原点处的上下起伏。 */
  bob: number;
  /** 前倾（+）/ 后靠（-）角度。 */
  leanX: number;
  /** 左右摇摆角度。 */
  leanZ: number;
  /** 头部偏航（含座位基准 headTurn 偏移）。 */
  headYaw: number;
  headNod: number;
  headTilt: number;
  /** 呼吸起伏（-1..1），仅休息态使用；其余状态为 0。 */
  breath: number;
  /** 双臂绕肩关节的旋转角（弧度）：X 前后摆，Z 左右摆。 */
  armLeftX: number;
  armLeftZ: number;
  armRightX: number;
  armRightZ: number;
  /** 行走步态：双腿绕髋关节前后摆动角（弧度），其余姿态为 0。 */
  legLeftX: number;
  legRightX: number;
}

export function computeAgentAnimation(
  pose: StudioPose,
  t: number,
  speed: number,
  phase: number,
  headTurn: number,
): AgentAnimation {
  if (pose === 'work') {
    // 工作：明显的打字弹跳、身体前倾摇摆、双手大幅交替抬起敲击键盘、头部扫视 + 点头。
    const typing = t * 8 * speed + phase;
    const tap = -0.14 + Math.sin(typing) * 0.14;
    return {
      bob: Math.abs(Math.sin(t * 5 * speed + phase)) * 0.05,
      leanX: 0.1 + Math.sin(t * 2.4 * speed + phase + 0.8) * 0.07,
      leanZ: Math.sin(t * 2.2 * speed + phase) * 0.09,
      headYaw: headTurn + Math.sin(t * 1.1 * speed + phase) * 0.55,
      headNod: 0.16 + Math.sin(t * 4.5 * speed + phase) * 0.18,
      headTilt: Math.sin(t * 1.8 * speed + phase) * 0.14,
      breath: 0,
      armLeftX: tap,
      armLeftZ: 0,
      armRightX: -0.14 + Math.sin(typing + Math.PI) * 0.14,
      armRightZ: 0,
      legLeftX: 0,
      legRightX: 0,
    };
  }
  if (pose === 'discuss') {
    // 讨论：大幅左右摇摆 + 右手抬起大幅挥手势 + 头部跟随转动。
    const gesture = t * 3.2 * speed + phase;
    return {
      bob: Math.sin(t * 2.6 * speed + phase) * 0.06,
      leanX: 0.05 + Math.sin(t * 2.2 * speed + phase) * 0.08,
      leanZ: Math.sin(t * 2.0 * speed + phase) * 0.2,
      headYaw: headTurn + Math.sin(t * 1.7 * speed + phase) * 0.65,
      headNod: Math.sin(t * 2.8 * speed + phase) * 0.2,
      headTilt: Math.sin(t * 1.4 * speed + phase) * 0.24,
      breath: 0,
      armLeftX: Math.sin(t * 1.6 * speed + phase) * 0.12,
      armLeftZ: Math.sin(t * 1.6 * speed + phase) * 0.05,
      armRightX: Math.sin(gesture + 0.5) * 0.2,
      armRightZ: Math.sin(gesture) * 0.4,
      legLeftX: 0,
      legRightX: 0,
    };
  }
  if (pose === 'walk') {
    // 行走：明显的步频弹跳、身体侧摆、双臂前后交替摆动 + 双腿反向迈步。
    const swing = Math.sin(t * 7 * speed + phase);
    return {
      bob: Math.abs(swing) * 0.06,
      leanX: 0.08 + swing * 0.06,
      leanZ: Math.sin(t * 3.5 * speed + phase) * 0.2,
      headYaw: headTurn + Math.sin(t * 1.5 + phase) * 0.2,
      headNod: Math.sin(t * 4.5 * speed + phase) * 0.08,
      headTilt: 0,
      breath: 0,
      armLeftX: swing * 0.75,
      armLeftZ: 0,
      armRightX: -swing * 0.75,
      armRightZ: 0,
      legLeftX: -swing * 0.55,
      legRightX: swing * 0.55,
    };
  }
  // 休息：明显呼吸起伏 + 后靠摇摆 + 歪头，双手捧杯保持稳定（不摆动肩关节）。
  const breath = Math.sin(t * 1.8 * speed + phase);
  return {
    bob: breath * 0.03,
    leanX: -0.15 + Math.sin(t * 1.0 * speed + phase) * 0.09,
    leanZ: Math.sin(t * 0.8 * speed + phase) * 0.1,
    headYaw: headTurn + Math.sin(t * 0.9 * speed + phase) * 0.22,
    headNod: 0.16 + breath * 0.14,
    headTilt: 0.26 + Math.sin(t * 1.1 * speed + phase) * 0.18,
    breath,
    armLeftX: 0,
    armLeftZ: 0,
    armRightX: 0,
    armRightZ: 0,
    legLeftX: 0,
    legRightX: 0,
  };
}
