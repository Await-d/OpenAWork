import { describe, expect, it } from 'vitest';
import {
  isInlineInputImage,
  validateInlineInputImages,
} from '../../message/input-image-resolver.js';
import {
  MAX_INPUT_IMAGE_BYTES,
  inputImageContentSchema,
} from '../../message/input-image-content.js';

describe('模型图片输入边界', () => {
  it('严格同步检查只解析规范且在预算内的图片数据URL', () => {
    const image = {
      type: 'input_image' as const,
      imageUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    };
    expect(inputImageContentSchema.safeParse(image).success).toBe(true);
    expect(isInlineInputImage(image)).toBe(true);
  });

  it('FFmpeg完成像素解码后才接受新内联图片', async () => {
    const image = {
      type: 'input_image' as const,
      imageUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    };
    await expect(validateInlineInputImages([image, image, image])).resolves.toBe(true);
  });

  it('schema仍接受预算内数据URL，格式检查拒绝伪造的大图片内容', () => {
    const image = {
      type: 'input_image' as const,
      imageUrl: `data:image/png;base64,${Buffer.alloc(1024 * 1024).toString('base64')}`,
    };
    expect(inputImageContentSchema.safeParse(image).success).toBe(true);
    expect(isInlineInputImage(image)).toBe(false);
  });

  it('PNG 魔数后缺少完整签名时同步拒绝', () => {
    const image = {
      type: 'input_image' as const,
      imageUrl: `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]).toString('base64')}`,
    };
    expect(isInlineInputImage(image)).toBe(false);
  });

  it('PNG 魔数匹配但缺少 chunk、CRC 和 IEND 时拒绝发送', async () => {
    const image = {
      type: 'input_image' as const,
      imageUrl: `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(16)]).toString('base64')}`,
    };
    expect(isInlineInputImage(image)).toBe(false);
    await expect(validateInlineInputImages([image])).resolves.toBe(false);
  });

  it('上游解码预算之外的图片拒绝', () => {
    const image = {
      type: 'input_image' as const,
      imageUrl: `data:image/png;base64,${Buffer.alloc(MAX_INPUT_IMAGE_BYTES + 1).toString('base64')}`,
    };
    expect(isInlineInputImage(image)).toBe(false);
  });

  it.each([
    'data:image/png;base64,a===',
    'data:image/png;base64,',
    'data:image/svg+xml;base64,aW1hZ2U=',
    'https://example.test/image.png',
  ])('不可发送来源明确无效：%s', (imageUrl) => {
    expect(isInlineInputImage({ type: 'input_image', imageUrl })).toBe(false);
  });

  it('MIME必须与图片data URL一致', () => {
    const image = {
      type: 'input_image' as const,
      imageUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    };
    expect(isInlineInputImage({ ...image, mimeType: 'image/png' })).toBe(true);
    expect(isInlineInputImage({ ...image, mimeType: 'image/jpeg' })).toBe(false);
  });
});
