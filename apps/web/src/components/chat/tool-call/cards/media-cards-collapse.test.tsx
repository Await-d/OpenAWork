// @vitest-environment jsdom
/**
 * 媒体生成类卡片（`generate_audio` / `convert_media`）的一级折叠契约。
 *
 * 这四张卡（含 `generate_image` / `extract_video_frame`）曾经**根本没有折叠层**：
 * `{visualState !== 'running' && (...)}` 把媒体直接铺出来，标题行 `cursor: default`
 * 不可点。于是「简洁」/「折叠」各档对它们完全无效——执行完一律整卡撑开，
 * 这正是「设置管不到工具卡」在 PTC 之外的残留。
 *
 * 这里只断言折叠契约本身（标题行可点、正文随偏好出现/消失），不涉及媒体渲染：
 * 用一没有 `artifactId` 的 output，展开体只会渲染 summary 一行文本。
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useDisplayPreferencesStore } from '../../../../stores/settings/display-preferences.js';
import { ConvertMediaToolCard } from './convert-media-tool-card.js';
import { GenerateAudioToolCard } from './generate-audio-tool-card.js';

const SUMMARY = '已完成：输出 1 个文件';

/** 没有 artifactId 的 output：展开体只渲染 summary，不触达媒体加载。 */
const OUTPUT = JSON.stringify({ success: true, summary: SUMMARY });

function setPrefs(collapsed: boolean): void {
  useDisplayPreferencesStore.setState({
    executionTraceMode: 'collapse-after-answer',
    toolCallsExpandedByDefault: !collapsed,
    toolExpandedOverrides: {
      bash: false,
      fileEdit: false,
      fileRead: false,
      mcp: false,
      skill: false,
      web: false,
      batch: false,
      other: !collapsed,
    },
  });
}

function header(container: HTMLElement): HTMLElement {
  const node = container.querySelector<HTMLElement>('.tool-call-block-header');
  if (!node) throw new Error('卡片标题行未渲染');
  return node;
}

const CARDS = [
  {
    name: 'generate_audio',
    render: () => <GenerateAudioToolCard input={{ text: '你好' }} output={OUTPUT} />,
  },
  {
    name: 'convert_media',
    render: () => <ConvertMediaToolCard input={{ targetFormat: 'mp3' }} output={OUTPUT} />,
  },
] as const;

beforeEach(() => {
  setPrefs(true);
});

afterEach(() => {
  cleanup();
});

describe.each(CARDS)('$name 一级折叠跟偏好走', ({ render: renderCard }) => {
  it('偏好折叠时只渲染标题行，展开体不进 DOM', () => {
    const { container } = render(renderCard());

    expect(header(container).getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.tool-call-block-chevron')?.textContent).toBe('▸');
    expect(container.textContent).not.toContain(SUMMARY);
  });

  it('点标题行展开后渲染展开体，再点收回', () => {
    const { container } = render(renderCard());

    fireEvent.click(header(container));
    expect(container.textContent).toContain(SUMMARY);
    expect(header(container).getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(header(container));
    expect(container.textContent).not.toContain(SUMMARY);
  });

  it('偏好为展开时首屏即展开（无需点击）', () => {
    setPrefs(false);
    const { container } = render(renderCard());

    expect(header(container).getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain(SUMMARY);
  });

  it('切到「完全不折叠」档时已挂载的卡片立即展开', () => {
    const { container } = render(renderCard());
    expect(container.textContent).not.toContain(SUMMARY);

    act(() => {
      useDisplayPreferencesStore.setState({ executionTraceMode: 'never-collapse' });
    });

    expect(container.textContent).toContain(SUMMARY);
  });
});
