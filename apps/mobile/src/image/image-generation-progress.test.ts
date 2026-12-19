import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildImagePartialDataUri,
  clearPendingImageGenerationTask,
  createPendingImageGenerationTask,
  readGeneratedImageResult,
  takePendingImageGenerationTask,
  type MobileImageGenerationRequest,
} from './image-generation-progress';

const REQUEST: MobileImageGenerationRequest = {
  prompt: '一只猫',
  size: '1024x1024',
  quality: 'medium',
  outputFormat: 'png',
  background: 'auto',
  moderation: 'auto',
  count: 1,
};

beforeEach(() => {
  clearPendingImageGenerationTask();
});

describe('buildImagePartialDataUri', () => {
  it('拼接 data URI 并保留合法 mime', () => {
    expect(buildImagePartialDataUri({ mimeType: 'image/webp', partialImageBase64: 'QUJD' })).toBe(
      'data:image/webp;base64,QUJD',
    );
  });

  it('已带 data:image 前缀时原样返回', () => {
    expect(
      buildImagePartialDataUri({
        mimeType: 'image/png',
        partialImageBase64: 'data:image/png;base64,QUJD',
      }),
    ).toBe('data:image/png;base64,QUJD');
  });

  it('空载荷返回 null，非法 mime 回退 png', () => {
    expect(
      buildImagePartialDataUri({ mimeType: 'image/png', partialImageBase64: '  ' }),
    ).toBeNull();
    expect(buildImagePartialDataUri({ mimeType: 'text/html', partialImageBase64: 'QUJD' })).toBe(
      'data:image/png;base64,QUJD',
    );
  });
});

describe('readGeneratedImageResult', () => {
  it('优先读取首张 artifact 标题与全量张数', () => {
    expect(
      readGeneratedImageResult({
        artifact: { title: '猫' },
        artifacts: [{ title: '猫' }, { title: '猫 2' }],
      }),
    ).toEqual({ count: 2, title: '猫' });
  });

  it('缺少标题时给出稳定兜底', () => {
    expect(readGeneratedImageResult(null)).toEqual({ count: 0, title: '图片已保存' });
    expect(readGeneratedImageResult({ artifact: { title: '  ' } })).toEqual({
      count: 1,
      title: '图片已保存',
    });
  });
});

describe('pending image generation task', () => {
  it('创建后可按 taskId 取出并消费一次', () => {
    const task = createPendingImageGenerationTask({ request: REQUEST, sessionId: 's-1' });
    expect(task.sessionId).toBe('s-1');
    expect(takePendingImageGenerationTask('other-id')).toBeNull();
    expect(takePendingImageGenerationTask(task.id)).toEqual(task);
    expect(takePendingImageGenerationTask(task.id)).toBeNull();
  });

  it('不传 taskId 时直接消费', () => {
    const task = createPendingImageGenerationTask({ request: REQUEST });
    expect(task.sessionId).toBe('current');
    expect(takePendingImageGenerationTask()).toEqual(task);
  });
});
