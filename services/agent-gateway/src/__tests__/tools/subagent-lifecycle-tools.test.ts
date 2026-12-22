/**
 * 子代理生命周期相关工具契约：
 *   - `background_cancel` / `background_output` 接受子会话 ID 别名（session_id / sessionId），
 *     让模型可以直接用子会话 ID 停止 / 读取子代理，而不必先记住 task.id。
 */
import { describe, expect, it } from 'vitest';
import {
  backgroundCancelToolDefinition,
  backgroundOutputToolDefinition,
} from '../../tools/background-task-tools.js';

describe('background_cancel — 子会话引用别名', () => {
  it('session_id / sessionId 映射为 taskId', () => {
    for (const input of [{ session_id: 'child-1' }, { sessionId: 'child-1' }]) {
      const parsed = backgroundCancelToolDefinition.inputSchema.safeParse(input);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.taskId).toBe('child-1');
        expect(parsed.data.all).toBe(false);
      }
    }
  });

  it('all=true 时无需任何引用', () => {
    const parsed = backgroundCancelToolDefinition.inputSchema.safeParse({ all: true });
    expect(parsed.success).toBe(true);
  });

  it('既无引用也未传 all=true 时拒绝', () => {
    const parsed = backgroundCancelToolDefinition.inputSchema.safeParse({});
    expect(parsed.success).toBe(false);
  });
});

describe('background_output — 子会话引用别名', () => {
  it('session_id / sessionId 映射为 task_id', () => {
    for (const input of [{ session_id: 'child-1' }, { sessionId: 'child-1' }]) {
      const parsed = backgroundOutputToolDefinition.inputSchema.safeParse(input);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.task_id).toBe('child-1');
      }
    }
  });

  it('既无 task 引用也无子会话引用时拒绝', () => {
    const parsed = backgroundOutputToolDefinition.inputSchema.safeParse({});
    expect(parsed.success).toBe(false);
  });
});
