import { describe, expect, it } from 'vitest';
import { resolveStreamErrorBarActions } from './stream-error-bar-actions';

function resolve(input: {
  hasRetryDraft?: boolean;
  imageGenerationBusy?: boolean;
  sending?: boolean;
}) {
  return resolveStreamErrorBarActions({
    hasRetryDraft: input.hasRetryDraft ?? false,
    imageGenerationBusy: input.imageGenerationBusy ?? false,
    sending: input.sending ?? false,
  });
}

describe('resolveStreamErrorBarActions', () => {
  it('空闲时两个动作都可用（「继续对话」不依赖重试草稿）', () => {
    expect(resolve({ hasRetryDraft: true })).toEqual({
      continueDisabled: false,
      retryDisabled: false,
    });
  });

  it('没有可重试草稿时只有「重试」被禁用，「继续对话」仍可点', () => {
    // 「继续对话」发的是固定文本「继续」，不需要上一次请求的草稿——
    // 这正是它相对「重试」存在的意义：错误发生在首轮（还没有草稿）时也能继续。
    expect(resolve({ hasRetryDraft: false })).toEqual({
      continueDisabled: false,
      retryDisabled: true,
    });
  });

  it('正在发送时两个动作都禁用', () => {
    expect(resolve({ hasRetryDraft: true, sending: true })).toEqual({
      continueDisabled: true,
      retryDisabled: true,
    });
  });

  it('图片生成中两个动作都禁用（与对话轮次互斥）', () => {
    expect(resolve({ hasRetryDraft: true, imageGenerationBusy: true })).toEqual({
      continueDisabled: true,
      retryDisabled: true,
    });
  });
});
