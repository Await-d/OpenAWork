// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FusionMobileBottomPanel } from './FusionMobileBottomPanel.js';
import type { FusionMobileBottomPanelProps } from './FusionMobileBottomPanel.js';

vi.mock('./FusionReviewTab.js', () => ({
  FusionReviewTab: () => <div data-testid="review-tab-stub" />,
}));

vi.mock('./FusionFilesTab.js', () => ({
  FusionFilesTab: () => <div data-testid="files-tab-stub" />,
}));

vi.mock('./FusionBrowserTab.js', () => ({
  FusionBrowserTab: () => <div data-testid="browser-tab-stub" />,
}));

vi.mock('./FusionContextTab.js', () => ({
  FusionContextTab: () => <div data-testid="context-tab-stub" />,
}));

vi.mock('./use-review-panel-file-changes.js', () => ({
  useReviewPanelFileChanges: () => ({ kind: 'loading' }),
}));

afterEach(() => {
  cleanup();
});

function createMobileProps(): Omit<FusionMobileBottomPanelProps, 'activeTab'> {
  return {
    activeEditorFilePath: null,
    currentSessionId: 'session-1',
    editorMode: false,
    editorFileState: {
      activeFile: null,
      activeFilePath: null,
      closeFile: () => undefined,
      isDirty: () => false,
      openFiles: [],
      saveError: null,
      setActiveFilePath: () => undefined,
      updateContent: () => undefined,
    },
    editorOpenFilePaths: [],
    effectiveWorkingDirectory: '/home/await/project/OpenAWork',
    fileBrowseRoot: '/home/await/project/OpenAWork',
    fetchTree: async () => [],
    gatewayUrl: 'http://localhost:3000',
    handleSaveFile: async () => undefined,
    isOpen: false,
    onClose: () => undefined,
    onOpen: () => undefined,
    onOpenSessionSwitcher: () => undefined,
    sessionSwitcherOpen: false,
    onOpenFileInEditor: () => undefined,
    onOpenWorkspace: () => undefined,
    onShowEditor: () => undefined,
    onTabChange: () => undefined,
    overview: {
      attachmentItems: [],
      artifactsWorkspaceHref: null,
      childSessions: [],
      compactions: [],
      contextUsageSnapshot: null,
      contentArtifactCount: 0,
      contentArtifactCountStatus: 'ready',
      currentSessionId: 'session-1',
      dialogueMode: 'coding',
      effectiveWorkingDirectory: '/home/await/project/OpenAWork',
      messages: [],
      onCompactSession: () => undefined,
      onOpenRecoveryStrategy: () => undefined,
      pendingPermissions: [],
      pendingQuestionsCount: 0,
      sessionStateStatus: 'running',
      sessionTasks: [],
      sessionTodos: [],
      upstreamSummaries: [],
      workspaceFileItems: [],
      yoloMode: false,
    },
    saving: false,
    token: 'token',
    workspaceFileItems: [],
  };
}

describe('FusionMobileBottomPanel', () => {
  it('移动端底部面板保留四个 tab：文件 / 浏览器 / 审查 / 会话概览', () => {
    render(<FusionMobileBottomPanel {...createMobileProps()} activeTab="review" />);

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      '文件',
      '浏览器',
      '审查',
      '会话概览',
    ]);
  });

  it('移动端仍可切换到已从桌面移除的文件与浏览器 tab', () => {
    const onTabChange = vi.fn();
    const onOpen = vi.fn();

    render(
      <FusionMobileBottomPanel
        {...createMobileProps()}
        activeTab="review"
        onOpen={onOpen}
        onTabChange={onTabChange}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '文件' }));

    expect(onTabChange).toHaveBeenCalledWith('files');
    expect(onOpen).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: '浏览器' }));

    expect(onTabChange).toHaveBeenCalledWith('browser');
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('移动端 files / browser tab 展开时仍渲染对应内容', () => {
    const view = render(
      <FusionMobileBottomPanel {...createMobileProps()} activeTab="files" isOpen />,
    );

    expect(screen.getByTestId('files-tab-stub')).not.toBeNull();

    view.rerender(<FusionMobileBottomPanel {...createMobileProps()} activeTab="browser" isOpen />);

    expect(screen.getByTestId('browser-tab-stub')).not.toBeNull();
  });

  it('桌面专属 tab 落到移动端时收敛到对应承载，移动端 tab 清单不变', () => {
    // `code` → 文件：代码面板在移动端由文件 tab 承接，不是审查。
    // 少了这条映射，命令面板里「打开代码」在手机上会弹出一堆 diff（点了没反应）。
    render(<FusionMobileBottomPanel {...createMobileProps()} activeTab="code" isOpen />);

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      '文件',
      '浏览器',
      '审查',
      '会话概览',
    ]);
    expect(screen.getByTestId('files-tab-stub')).not.toBeNull();
    expect(screen.getByRole('tab', { name: '文件' }).getAttribute('aria-selected')).toBe('true');
    cleanup();

    // `preview` → 浏览器：预览由浏览器 tab 承接。
    render(<FusionMobileBottomPanel {...createMobileProps()} activeTab="preview" isOpen />);
    expect(screen.getByTestId('browser-tab-stub')).not.toBeNull();
    expect(screen.getByRole('tab', { name: '浏览器' }).getAttribute('aria-selected')).toBe('true');
    cleanup();

    // 其余桌面专属 tab（`agent` / `background` / `source`）没有移动端承载，仍落到审查。
    render(<FusionMobileBottomPanel {...createMobileProps()} activeTab="agent" isOpen />);
    expect(screen.getByTestId('review-tab-stub')).not.toBeNull();
    expect(screen.getByRole('tab', { name: '审查' }).getAttribute('aria-selected')).toBe('true');
  });

  /**
   * 「会话」是导航项，不是第五个 tab。
   *
   * 这条用例锁住两件事：① tablist 里仍然只有四个面板 tab（`getAllByRole('tab')`
   * 不会把它算进去）；② 它的开合语义用 `aria-expanded` / `aria-haspopup` 表达，
   * 而不是 `aria-selected`。一旦有人「顺手」把它加进 `tabs` 数组，这两条会同时红。
   */
  it('底部条前置「会话」导航项，但它不属于 tablist', () => {
    render(<FusionMobileBottomPanel {...createMobileProps()} activeTab="review" />);

    const trigger = screen.getByTestId('fusion-mobile-session-switcher-trigger');
    expect(trigger.textContent).toContain('会话');
    expect(trigger.getAttribute('role')).toBeNull();
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(screen.getAllByRole('tab')).toHaveLength(4);
  });

  it('点「会话」触发 onOpenSessionSwitcher，展开态经 aria-expanded 反映', () => {
    const onOpenSessionSwitcher = vi.fn();
    const view = render(
      <FusionMobileBottomPanel
        {...createMobileProps()}
        activeTab="review"
        onOpenSessionSwitcher={onOpenSessionSwitcher}
        sessionSwitcherOpen={false}
      />,
    );

    const trigger = screen.getByTestId('fusion-mobile-session-switcher-trigger');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);
    expect(onOpenSessionSwitcher).toHaveBeenCalledTimes(1);

    view.rerender(
      <FusionMobileBottomPanel
        {...createMobileProps()}
        activeTab="review"
        onOpenSessionSwitcher={onOpenSessionSwitcher}
        sessionSwitcherOpen
      />,
    );

    expect(
      screen.getByTestId('fusion-mobile-session-switcher-trigger').getAttribute('aria-expanded'),
    ).toBe('true');
  });
});
