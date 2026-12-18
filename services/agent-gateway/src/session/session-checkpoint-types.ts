/** 会话检查点的阶段枚举（叶子模块：metadata、工具参数、前端共享同一份词表）。 */
export const SESSION_CHECKPOINT_PHASES = [
  'todo',
  'in-progress',
  'in-review',
  'completed',
  'blocked',
] as const;

export type SessionCheckpointPhase = (typeof SESSION_CHECKPOINT_PHASES)[number];
