// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorBrowserWorkspace } from '../../../components/file-editor/EditorBrowserWorkspace.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { FusionBrowserTab } from './FusionBrowserTab.js';

/**
 * vitest 的 `css: false` 会把 `.css?raw` 也替换成空串（实测 length 0），
 * `import.meta.url` 在 jsdom 下又不是 file: 协议，因此直读源文本（cwd = apps/web）。
 */
const sidePanelCss = readFileSync(
  `${process.cwd()}/src/pages/chat-page/panels/FusionSessionSidePanel.css`,
  'utf8',
);

vi.mock('../../../components/chat/misc/BuiltInBrowser.js', () => ({
  BuiltInBrowser: (props: { readonly hidden?: boolean }) => (
    <div data-hidden={props.hidden ? 'true' : 'false'} data-testid="built-in-browser-mock" />
  ),
}));

/**
 * 一次性打开请求：与 `/open <url>` 同一条通道（`browser-open-request`）。
 *
 * 这里替身掉是为了能断言「提交地址时确实下发了请求」——真组件里它只是消费端，
 * 端到端行为由 `BuiltInBrowser.test.tsx` 的「一次性打开请求会覆盖持久化标签里的
 * 旧地址」覆盖。
 */
const browserOpenMocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock('../../../components/chat/misc/browser/browser-open-request.js', () => ({
  requestBrowserOpen: browserOpenMocks.request,
  useBrowserOpenRequest: () => undefined,
}));

vi.mock('../../../components/file-editor/editor/FileEditorPanel.js', () => ({
  FileEditorPanel: () => <div data-testid="file-editor-panel-mock" />,
}));

const WORKSPACE_PATH = '/home/await/project/OpenAWork';
const PREVIEW_URL = 'http://localhost:3000';
const SESSION_KEY = '__session__:session-1';

function resetUiState(): void {
  useUIStateStore.setState({
    browserPreviewSurface: 'editor',
    browserPreviewUrlBySession: {},
    editorMode: false,
    editorPaneTabByWorkspace: {},
  });
}

function createEditorFileState() {
  return {
    activeFile: null,
    activeFilePath: null,
    closeFile: () => undefined,
    isDirty: () => false,
    openFiles: [],
    saveError: null,
    setActiveFilePath: () => undefined,
    updateContent: () => undefined,
  };
}

beforeEach(() => {
  cleanup();
  resetUiState();
  browserOpenMocks.request.mockClear();
});

afterEach(() => {
  cleanup();
  resetUiState();
  browserOpenMocks.request.mockClear();
});

describe('FusionBrowserTab', () => {
  it('没有预览地址时展示开始页，提交地址后写入当前会话桶并挂载浏览器', () => {
    render(
      <FusionBrowserTab currentSessionId="session-1" effectiveWorkingDirectory={WORKSPACE_PATH} />,
    );

    // 空态与浏览器新标签页共用同一份开始页（而不是一行「还没有预览地址」）。
    expect(screen.getByTestId('browser-start-page')).not.toBeNull();
    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();

    fireEvent.change(screen.getByLabelText('预览地址'), {
      target: { value: 'localhost:5173' },
    });
    fireEvent.click(screen.getByRole('button', { name: '前往' }));

    expect(useUIStateStore.getState().browserPreviewUrlBySession[SESSION_KEY]).toBe(
      'http://localhost:5173',
    );
    expect(screen.getByTestId('built-in-browser-mock')).not.toBeNull();
    // 只写地址桶不够：`BuiltInBrowser` 挂载时会恢复该会话的持久化旧标签，
    // 必须同时下发一次性打开请求，用户输入的地址才不会被旧标签顶掉。
    expect(browserOpenMocks.request).toHaveBeenCalledWith(
      SESSION_KEY,
      'http://localhost:5173',
      'currentTab',
    );
  });

  it('同一工作区的两个会话各自持有独立预览地址与打开请求作用域', () => {
    useUIStateStore.setState({
      browserPreviewUrlBySession: { [SESSION_KEY]: PREVIEW_URL },
    });

    const view = render(
      <FusionBrowserTab currentSessionId="session-1" effectiveWorkingDirectory={WORKSPACE_PATH} />,
    );
    expect(screen.getByTestId('built-in-browser-mock')).not.toBeNull();

    // 切换到同工作区的另一个会话：不得读到 session-1 的预览地址。
    view.rerender(
      <FusionBrowserTab currentSessionId="session-2" effectiveWorkingDirectory={WORKSPACE_PATH} />,
    );
    expect(screen.getByTestId('browser-start-page')).not.toBeNull();
    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();

    fireEvent.change(screen.getByLabelText('预览地址'), {
      target: { value: 'localhost:4173' },
    });
    fireEvent.click(screen.getByRole('button', { name: '前往' }));

    const state = useUIStateStore.getState();
    expect(state.browserPreviewUrlBySession[SESSION_KEY]).toBe(PREVIEW_URL);
    expect(state.browserPreviewUrlBySession['__session__:session-2']).toBe('http://localhost:4173');
    expect(browserOpenMocks.request).toHaveBeenCalledWith(
      '__session__:session-2',
      'http://localhost:4173',
      'currentTab',
    );
  });

  it('已有预览地址时挂载 BuiltInBrowser 并传入 hidden=false', () => {
    useUIStateStore.setState({
      browserPreviewUrlBySession: { [SESSION_KEY]: PREVIEW_URL },
    });

    render(
      <FusionBrowserTab currentSessionId="session-1" effectiveWorkingDirectory={WORKSPACE_PATH} />,
    );

    const browser = screen.getByTestId('built-in-browser-mock');
    expect(browser.getAttribute('data-hidden')).toBe('false');
    expect(screen.getByTestId('fusion-browser-tab-host')).not.toBeNull();
  });

  it('提供显式关闭入口：清空当前会话地址并回到空态', () => {
    useUIStateStore.setState({
      browserPreviewUrlBySession: { [SESSION_KEY]: PREVIEW_URL },
    });

    render(
      <FusionBrowserTab currentSessionId="session-1" effectiveWorkingDirectory={WORKSPACE_PATH} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }));

    expect(useUIStateStore.getState().browserPreviewUrlBySession[SESSION_KEY]).toBeUndefined();
    expect(screen.getByTestId('browser-start-page')).not.toBeNull();
    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();
  });

  it('挂载时声明浏览器所有权，卸载时归还编辑器面板', () => {
    useUIStateStore.setState({
      browserPreviewUrlBySession: { [SESSION_KEY]: PREVIEW_URL },
    });

    const view = render(
      <FusionBrowserTab currentSessionId="session-1" effectiveWorkingDirectory={WORKSPACE_PATH} />,
    );

    expect(useUIStateStore.getState().browserPreviewSurface).toBe('dock');

    view.unmount();

    expect(useUIStateStore.getState().browserPreviewSurface).toBe('editor');
  });

  it('互斥：停靠面板持有浏览器时，编辑器面板不挂载第二个 BuiltInBrowser', () => {
    useUIStateStore.setState({
      browserPreviewUrlBySession: { [SESSION_KEY]: PREVIEW_URL },
    });

    render(
      <>
        <FusionBrowserTab currentSessionId="session-1" effectiveWorkingDirectory={WORKSPACE_PATH} />
        <EditorBrowserWorkspace
          browserPreviewUrl={PREVIEW_URL}
          fileEditor={createEditorFileState()}
          handleSaveFile={async () => undefined}
          saving={false}
          workspacePath={WORKSPACE_PATH}
        />
      </>,
    );

    // 停靠面板声明所有权后，全应用只剩一个实例，且属于停靠面板。
    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
    expect(screen.getByTestId('fusion-browser-tab-host')).not.toBeNull();

    // 归还所有权后实例回到编辑器面板，数量仍为 1。
    act(() => {
      useUIStateStore.getState().setBrowserPreviewSurface('editor');
    });

    expect(screen.queryByTestId('fusion-browser-tab-host')).toBeNull();
    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
  });

  it('互斥：停靠面板持有浏览器时，编辑器面板单独渲染也绝不挂载浏览器', () => {
    useUIStateStore.setState({
      browserPreviewSurface: 'dock',
      browserPreviewUrlBySession: { [SESSION_KEY]: PREVIEW_URL },
    });

    render(
      <EditorBrowserWorkspace
        browserPreviewUrl={PREVIEW_URL}
        fileEditor={createEditorFileState()}
        handleSaveFile={async () => undefined}
        saving={false}
        workspacePath={WORKSPACE_PATH}
      />,
    );

    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();
  });

  it('宿主类名与 CSS 契约一致：纵向 flex 且允许浏览器子节点增长', () => {
    useUIStateStore.setState({
      browserPreviewUrlBySession: { [SESSION_KEY]: PREVIEW_URL },
    });

    render(
      <FusionBrowserTab currentSessionId="session-1" effectiveWorkingDirectory={WORKSPACE_PATH} />,
    );

    const host = screen.getByTestId('fusion-browser-tab-host');
    expect(host.className).toBe('fusion-side-panel__browser-host');

    // jsdom 不应用样式表也不做布局，宿主能否让浏览器吃到剩余高度完全取决于这条
    // 真实 CSS 规则；直接对样式源文本断言，避免规则被改回 row 时测试仍然全绿。
    const rule = sidePanelCss.match(/\.fusion-side-panel__browser-host\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/flex-direction:\s*column/);
    expect(rule).toMatch(/flex:\s*1/);
    expect(rule).toMatch(/min-height:\s*320px/);
  });
});
