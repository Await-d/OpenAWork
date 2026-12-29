import { describe, expect, it, vi } from 'vitest';
import {
  DISCUSSION_MODE_SYSTEM_PROMPT,
  DISCUSSION_MODE_TOOL_NAME,
  classifyDiscussionModeByAi,
} from '../../handoff/capability/discussion-intent.js';

describe('discussion-intent（AI 结构化判定）', () => {
  it('把「讨论方案」交给 AI 判定并读取 discussOnly 字段', async () => {
    const callDecision = vi.fn(
      async (input: { system: string; prompt: string; toolName: string }) => {
        expect(input.system).toBe(DISCUSSION_MODE_SYSTEM_PROMPT);
        expect(input.toolName).toBe(DISCUSSION_MODE_TOOL_NAME);
        expect(input.prompt).toContain('我们讨论一下这个方案');
        return { discussOnly: true, reason: '用户明确只讨论方案' };
      },
    );
    const result = await classifyDiscussionModeByAi({
      message: '我们讨论一下这个方案',
      callDecision,
    });
    expect(result).toEqual({ discussOnly: true, reason: '用户明确只讨论方案' });
    expect(callDecision).toHaveBeenCalledTimes(1);
  });

  it('明确实施指令由 AI 判为非讨论（discussOnly=false）', async () => {
    const result = await classifyDiscussionModeByAi({
      message: '帮我实现登录页面，不要修改现有接口',
      callDecision: async () => ({ discussOnly: false, reason: '明确实施指令' }),
    });
    expect(result.discussOnly).toBe(false);
  });

  it('输出格式不匹配 / 调用抛错时安全回落为保持原模式（false）', async () => {
    await expect(
      classifyDiscussionModeByAi({
        message: '先讨论一下方案',
        callDecision: async () => 'not-an-object',
      }),
    ).resolves.toMatchObject({ discussOnly: false });

    await expect(
      classifyDiscussionModeByAi({
        message: '先讨论一下方案',
        callDecision: async () => {
          throw new Error('upstream unavailable');
        },
      }),
    ).resolves.toMatchObject({ discussOnly: false });
  });
});
