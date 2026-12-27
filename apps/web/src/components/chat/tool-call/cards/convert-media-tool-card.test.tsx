// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDisplayPreferencesStore } from '../../../../stores/settings/display-preferences.js';

const { useMediaArtifactMock } = vi.hoisted(() => ({ useMediaArtifactMock: vi.fn() }));
vi.mock('../../media/use-media-artifact.js', () => ({ useMediaArtifact: useMediaArtifactMock }));

import { ConvertMediaToolCard } from './convert-media-tool-card.js';

function stubArtifact(overrides: Record<string, unknown> = {}): void {
  useMediaArtifactMock.mockReturnValue({
    mediaSrc: 'data:image/png;base64,AAAA',
    loading: false,
    error: null,
    fileName: '转换结果-png.png',
    mimeType: 'image/png',
    duration: undefined,
    width: 1440,
    height: 900,
    thumbnailUrl: undefined,
    retry: () => undefined,
    ...overrides,
  });
}

/**
 * 与截图一致的真实输出：convert_media 把图片转成 png，生成内容型产物。
 */
const IMAGE_OUTPUT = JSON.stringify({
  success: true,
  artifactId: 'cc61ba49-1f7c-491b-993a-6f844b2b5b56',
  fileName: '转换结果-png.png',
  mimeType: 'image/png',
  targetFormat: 'png',
  originalMimeType: 'image/png',
  sizeBytes: 340785,
  width: 1440,
  height: 900,
  summary: '✅ 已将 image/png 转换为 image/png（333KB）',
});

const INPUT = { source: 'http://127.0.0.1:8765/xianyu-login.png?t=2', targetFormat: 'png' };

beforeEach(() => {
  stubArtifact();
  useDisplayPreferencesStore.setState({
    executionTraceMode: 'never-collapse',
    toolCallsExpandedByDefault: true,
    toolExpandedOverrides: {
      bash: false,
      fileEdit: true,
      fileRead: false,
      mcp: false,
      skill: false,
      web: false,
      batch: false,
      other: true,
    },
  });
});

afterEach(() => {
  cleanup();
  useMediaArtifactMock.mockReset();
});

describe('ConvertMediaToolCard 图片输出预览', () => {
  it('image/* 输出按 artifactId 加载并渲染图片内容块（含尺寸标注）', () => {
    render(<ConvertMediaToolCard input={INPUT} output={IMAGE_OUTPUT} status="completed" />);

    expect(useMediaArtifactMock).toHaveBeenCalledWith('cc61ba49-1f7c-491b-993a-6f844b2b5b56');
    const image = screen.getByAltText('转换结果-png.png') as HTMLImageElement;
    expect(image.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(screen.getByText('1440 × 900')).toBeTruthy();
    // 图片块渲染后不再需要只靠 summary 交代结果。
    expect(screen.getByText('✅ 已将 image/png 转换为 image/png（333KB）')).toBeTruthy();
  });

  it('点击图片可打开灯箱放大查看', () => {
    render(<ConvertMediaToolCard input={INPUT} output={IMAGE_OUTPUT} status="completed" />);

    fireEvent.click(screen.getByRole('button', { name: '放大查看图片：转换结果-png.png' }));

    const lightboxImage = document.querySelector<HTMLImageElement>('.image-lightbox__image');
    expect(lightboxImage?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  });

  it('图片取流失败时走统一错误卡，并可重试', () => {
    const retry = vi.fn();
    stubArtifact({ mediaSrc: null, error: '网络异常', retry });

    render(<ConvertMediaToolCard input={INPUT} output={IMAGE_OUTPUT} status="completed" />);

    expect(document.querySelector('.media-card-status[data-kind="error"]')?.textContent).toContain(
      '加载失败：网络异常',
    );
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
