import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_TEXT_PREVIEW_MAX_CHARS,
  clipArtifactPreviewText,
  extractArtifactContent,
  resolveArtifactPreviewKind,
} from './artifact-preview';

describe('resolveArtifactPreviewKind', () => {
  it('图片走 image 预览，代码 / HTML 走文本预览', () => {
    expect(resolveArtifactPreviewKind('image')).toBe('image');
    expect(resolveArtifactPreviewKind('code')).toBe('text');
    expect(resolveArtifactPreviewKind('html')).toBe('text');
  });

  it('其余类型标记为不支持预览', () => {
    expect(resolveArtifactPreviewKind('file')).toBe('unsupported');
    expect(resolveArtifactPreviewKind('')).toBe('unsupported');
  });
});

describe('extractArtifactContent', () => {
  it('读取对象里的字符串 content', () => {
    expect(extractArtifactContent({ content: 'hello' })).toBe('hello');
    expect(extractArtifactContent({ content: '' })).toBe('');
  });

  it('非对象与非字符串 content 返回 null', () => {
    expect(extractArtifactContent(null)).toBeNull();
    expect(extractArtifactContent([])).toBeNull();
    expect(extractArtifactContent({ content: 42 })).toBeNull();
    expect(extractArtifactContent('raw')).toBeNull();
  });
});

describe('clipArtifactPreviewText', () => {
  it('未超限时原样返回', () => {
    expect(clipArtifactPreviewText('abc')).toEqual({ text: 'abc', truncated: false });
  });

  it('超限时截断并标记 truncated', () => {
    const longText = 'x'.repeat(ARTIFACT_TEXT_PREVIEW_MAX_CHARS + 5);
    const result = clipArtifactPreviewText(longText);
    expect(result.truncated).toBe(true);
    expect(result.text).toHaveLength(ARTIFACT_TEXT_PREVIEW_MAX_CHARS);
  });
});
