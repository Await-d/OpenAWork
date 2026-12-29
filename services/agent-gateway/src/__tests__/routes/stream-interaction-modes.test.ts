import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as StreamModule from '../../routes/stream.js';
import type { StreamRequest } from '../../routes/stream.js';

process.env['DATABASE_URL'] = ':memory:';
delete process.env['OPENAWORK_DATABASE_PATH'];

let stream: typeof StreamModule;

function request(message: string, extra: Record<string, unknown> = {}): StreamRequest {
  return {
    message,
    clientRequestId: 'req-discussion-guard',
    model: 'default',
    ...extra,
  } as StreamRequest;
}

beforeAll(async () => {
  stream = await import('../../routes/stream.js');
});

describe('resolveStreamInteractionModes：方案讨论保护由 AI 结构化判定', () => {
  it('AI 判定 discussOnly=true 时，coding / programmer 本轮自动切为 clarify 只读', async () => {
    const classify = vi.fn(async () => ({ discussOnly: true }));
    for (const dialogueMode of ['coding', 'programmer'] as const) {
      const modes = await stream.resolveStreamInteractionModes({
        metadataJson: JSON.stringify({ dialogueMode }),
        requestData: request('我们讨论一下这个方案', { dialogueMode }),
        classifyDiscussionMode: classify,
      });
      expect(modes.dialogueMode).toBe('clarify');
    }
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it('AI 判定 discussOnly=false 时保持原模式（明确实施 / 普通问答）', async () => {
    const alreadyCoding = await stream.resolveStreamInteractionModes({
      metadataJson: JSON.stringify({ dialogueMode: 'coding' }),
      requestData: request('帮我实现这个方案', { dialogueMode: 'coding' }),
      classifyDiscussionMode: async () => ({ discussOnly: false }),
    });
    expect(alreadyCoding.dialogueMode).toBe('coding');

    const programmer = await stream.resolveStreamInteractionModes({
      metadataJson: JSON.stringify({ dialogueMode: 'programmer' }),
      requestData: request('修复这个 bug', { dialogueMode: 'programmer' }),
      classifyDiscussionMode: async () => ({ discussOnly: false }),
    });
    expect(programmer.dialogueMode).toBe('programmer');
  });

  it('AI 判定不可用/抛错时保持原模式，不阻断发送（fail-open）', async () => {
    const modes = await stream.resolveStreamInteractionModes({
      metadataJson: JSON.stringify({ dialogueMode: 'coding' }),
      requestData: request('讨论一下方案', { dialogueMode: 'coding' }),
      classifyDiscussionMode: async () => {
        throw new Error('ai unavailable');
      },
    });
    expect(modes.dialogueMode).toBe('coding');
  });

  it('团队 / 子代理 / 来源会话不触发普通对话自动覆盖，也不调用 AI 判定', async () => {
    const classify = vi.fn(async () => ({ discussOnly: true }));
    const team = await stream.resolveStreamInteractionModes({
      metadataJson: JSON.stringify({ teamWorkspaceId: 'tw-1', dialogueMode: 'coding' }),
      requestData: request('我们讨论一下这个方案', { dialogueMode: 'coding' }),
      classifyDiscussionMode: classify,
    });
    expect(team.dialogueMode).toBe('coding');

    const subagent = await stream.resolveStreamInteractionModes({
      metadataJson: JSON.stringify({ createdByTool: 'task', dialogueMode: 'coding' }),
      requestData: request('我们讨论一下这个方案', { dialogueMode: 'coding' }),
      classifyDiscussionMode: classify,
    });
    expect(subagent.dialogueMode).toBe('coding');

    const channel = await stream.resolveStreamInteractionModes({
      metadataJson: JSON.stringify({ source: 'channel', dialogueMode: 'clarify' }),
      requestData: request('我们讨论一下这个方案'),
      classifyDiscussionMode: classify,
    });
    expect(channel.dialogueMode).toBeUndefined();
    expect(classify).not.toHaveBeenCalled();
  });
});
