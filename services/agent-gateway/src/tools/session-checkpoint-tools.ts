import { z } from 'zod';
import { SESSION_CHECKPOINT_PHASES } from '../session/session-checkpoint-types.js';

export const sessionCheckpointInputSchema = z
  .object({
    phase: z.enum(SESSION_CHECKPOINT_PHASES),
    note: z.string().trim().min(1).max(2000),
    nextStep: z.string().trim().max(500).optional(),
    blockedReason: z.string().trim().max(500).optional(),
  })
  .strict();

export type SessionCheckpointInput = z.infer<typeof sessionCheckpointInputSchema>;

export const sessionCheckpointTool = {
  name: 'session_checkpoint',
  description: `更新当前会话的进度检查点，让用户在多端 / 长任务里不用翻聊天就知道「做到哪、下一步、卡在哪」。

## 何时使用
- 完成一个有意义的切片（实现、验证、评审）后；
- 确认或推翻一个关键假设后；
- 遇到阻塞（等待外部输入、上游故障、缺少访问权限）时；
- 从调查转入修复、或从修复转入验证时。

## 何时不要使用
- 每一轮都写；只在阶段真的变化时更新。
- 不要用它代替正常回复；它是进度快照，不是结论。

## 字段
- phase：todo / in-progress / in-review / completed / blocked
- note：当前进展（一句话，写清「做了什么、在哪」）
- nextStep：下一步（可选）
- blockedReason：阻塞原因（phase=blocked 时建议填写）`,
} as const;
