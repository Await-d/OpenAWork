// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { useMediaArtifactMock } = vi.hoisted(() => ({ useMediaArtifactMock: vi.fn() }));
vi.mock('./use-media-artifact.js', () => ({ useMediaArtifact: useMediaArtifactMock }));

import { ImageContentBlock } from './image-content-block.js';

function stubArtifact(overrides: Record<string, unknown>): void {
  useMediaArtifactMock.mockReturnValue({
    mediaSrc: null,
    loading: false,
    error: null,
    fileName: 'media',
    mimeType: undefined,
    duration: undefined,
    width: undefined,
    height: undefined,
    thumbnailUrl: undefined,
    retry: () => undefined,
    ...overrides,
  });
}

afterEach(() => {
  cleanup();
  useMediaArtifactMock.mockReset();
});

describe('ImageContentBlock', () => {
  it('取流中走统一占位卡', () => {
    stubArtifact({ loading: true });

    render(<ImageContentBlock artifactId="art-1" fileName="result.png" />);

    const status = document.querySelector('.media-card-status[data-kind="pending"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toContain('result.png');
  });

  it('取流失败走统一错误卡，并能触发重试', () => {
    const retry = vi.fn();
    stubArtifact({ error: '网络异常', retry });

    render(<ImageContentBlock artifactId="art-1" fileName="result.png" />);

    expect(document.querySelector('.media-card-status[data-kind="error"]')?.textContent).toContain(
      '加载失败：网络异常',
    );
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('取流成功渲染图片，点击打开灯箱', () => {
    stubArtifact({ mediaSrc: 'data:image/png;base64,AAAA' });

    render(
      <ImageContentBlock
        artifactId="art-1"
        fileName="result.png"
        mimeType="image/png"
        width={1440}
        height={900}
      />,
    );

    const image = screen.getByAltText('result.png') as HTMLImageElement;
    expect(image.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(screen.getByText('1440 × 900')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '放大查看图片：result.png' }));
    const lightboxImage = document.querySelector<HTMLImageElement>('.image-lightbox__image');
    expect(lightboxImage?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  });

  it('既无内联 url 也无取流结果时不渲染空壳', () => {
    stubArtifact({ mediaSrc: null });

    const { container } = render(<ImageContentBlock artifactId="art-1" />);

    expect(container.querySelector('.image-content-block')).toBeNull();
  });
});
