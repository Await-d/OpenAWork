import { describe, expect, it } from 'vitest';
import { __testing } from '../../routes/commands.js';

describe('commands compaction boundary', () => {
  it('does not propagate an in-progress compaction as a completed command', () => {
    let thrown: unknown;

    try {
      __testing.requireCompactionSummary({
        durableSummary: null,
        llmErrorMessage: 'compaction request is in progress; retry this request',
        metadata: {},
        metadataJson: '{}',
        retryable: true,
      });
    } catch (error: unknown) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      statusCode: 409,
      response: {
        data: {
          message: 'compaction request is in progress; retry this request',
        },
      },
    });
  });

  describe('describeCompactionFailure', () => {
    it('把「用户点了停止」与「压缩真的失败」分开', () => {
      // `throwIfCancelled` 抛的是 `DOMException('compaction aborted', 'AbortError')`。
      // 直接透传 message 会让转录里出现英文技术串，而那是用户刚点的动作。
      const abortError = new DOMException('compaction aborted', 'AbortError');
      expect(__testing.describeCompactionFailure(abortError)).toBe('压缩已停止。');
    });

    it('非 Error 形态的 abort 载荷同样识别', () => {
      // 判据是 `name`，不是 `instanceof Error`：`AbortSignal.reason` 允许是任意值，
      // 不同 fetch 实现 / polyfill 抛出的 abort 不一定是 Error 实例。
      expect(__testing.describeCompactionFailure({ name: 'AbortError' })).toBe('压缩已停止。');
    });

    it('普通错误保留原始信息', () => {
      expect(__testing.describeCompactionFailure(new Error('upstream 502'))).toBe('upstream 502');
    });

    it('非 Error 输入回退到通用文案', () => {
      expect(__testing.describeCompactionFailure('boom')).toBe('压缩失败。');
      expect(__testing.describeCompactionFailure(undefined)).toBe('压缩失败。');
    });
  });
});
