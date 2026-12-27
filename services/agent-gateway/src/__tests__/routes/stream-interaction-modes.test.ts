import { beforeAll, describe, expect, it } from 'vitest';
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

describe('resolveStreamInteractionModes：普通对话的方案讨论保护', () => {
  it('coding / programmer 模式下，讨论方案的提问本轮自动切为 clarify 只读', () => {
    for (const dialogueMode of ['coding', 'programmer'] as const) {
      expect(
        stream.resolveStreamInteractionModes({
          metadataJson: JSON.stringify({ dialogueMode }),
          requestData: request('我们讨论一下这个方案', { dialogueMode }),
        }).dialogueMode,
      ).toBe('clarify');
    }
    expect(
      stream.resolveStreamInteractionModes({
        metadataJson: JSON.stringify({ dialogueMode: 'coding' }),
        requestData: request('如何设计这个模块？'),
      }).dialogueMode,
    ).toBe('clarify');
    expect(
      stream.resolveStreamInteractionModes({
        metadataJson: JSON.stringify({ dialogueMode: 'coding' }),
        requestData: request('先聊聊思路，不要改代码'),
      }).dialogueMode,
    ).toBe('clarify');
  });

  it('明确实施指令保持原模式，讨论保护不影响正常编程', () => {
    expect(
      stream.resolveStreamInteractionModes({
        metadataJson: JSON.stringify({ dialogueMode: 'coding' }),
        requestData: request('帮我实现这个方案', { dialogueMode: 'coding' }),
      }).dialogueMode,
    ).toBe('coding');
    expect(
      stream.resolveStreamInteractionModes({
        metadataJson: JSON.stringify({ dialogueMode: 'programmer' }),
        requestData: request('修复这个 bug', { dialogueMode: 'programmer' }),
      }).dialogueMode,
    ).toBe('programmer');
  });

  it('团队 / 子代理 / 来源会话不触发普通对话自动覆盖', () => {
    expect(
      stream.resolveStreamInteractionModes({
        metadataJson: JSON.stringify({ teamWorkspaceId: 'tw-1', dialogueMode: 'coding' }),
        requestData: request('我们讨论一下这个方案', { dialogueMode: 'coding' }),
      }).dialogueMode,
    ).toBe('coding');
    expect(
      stream.resolveStreamInteractionModes({
        metadataJson: JSON.stringify({ createdByTool: 'task', dialogueMode: 'coding' }),
        requestData: request('我们讨论一下这个方案', { dialogueMode: 'coding' }),
      }).dialogueMode,
    ).toBe('coding');
    expect(
      stream.resolveStreamInteractionModes({
        metadataJson: JSON.stringify({ source: 'channel', dialogueMode: 'clarify' }),
        requestData: request('我们讨论一下这个方案'),
      }).dialogueMode,
    ).toBeUndefined();
  });
});
