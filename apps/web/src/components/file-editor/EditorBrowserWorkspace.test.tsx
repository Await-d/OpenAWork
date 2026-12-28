// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorBrowserWorkspaceProps } from './EditorBrowserWorkspace.js';
import { EditorBrowserWorkspace } from './EditorBrowserWorkspace.js';
import { useUIStateStore } from '../../stores/ui/uiState.js';
import { useState } from 'react';

vi.mock('./editor/FileEditorPanel.js', () => ({
  FileEditorPanel: () => <div data-testid="file-editor-panel-mock" />,
}));

vi.mock('../chat/misc/BuiltInBrowser.js', () => ({
  BuiltInBrowser: (props: { readonly hidden?: boolean }) => (
    <div data-hidden={props.hidden ? 'true' : 'false'} data-testid="built-in-browser-mock" />
  ),
}));

/**
 * 一次性打开请求：与 `/open <url>` 同一条通道。
 *
 * 组件里它只是「提交地址」这一动作的第二个出口，端到端行为（覆盖持久化旧标签）
 * 由 `BuiltInBrowser.test.tsx` 覆盖，这里只锁「确实下发了请求」。
 */
const browserOpenMocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock('../chat/misc/browser/browser-open-request.js', () => ({
  requestBrowserOpen: browserOpenMocks.request,
  useBrowserOpenRequest: () => undefined,
}));

/**
 * vitest 的 `css: false` 会把 `.css?raw` 也替换成空串，因此直读源文本
 * （cwd = apps/web）。
 */
const workspaceCss = readFileSync(
  `${process.cwd()}/src/components/file-editor/editor-browser-workspace.css`,
  'utf8',
);

const WORKSPACE_PATH = '/home/await/project/OpenAWork';
const PREVIEW_URL = 'http://localhost:3000';

function createFileEditor(): EditorBrowserWorkspaceProps['fileEditor'] {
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

function renderWorkspace(props: Partial<EditorBrowserWorkspaceProps> = {}) {
  return render(
    <EditorBrowserWorkspace
      fileEditor={createFileEditor()}
      handleSaveFile={async () => undefined}
      saving={false}
      workspacePath={WORKSPACE_PATH}
      {...props}
    />,
  );
}

beforeEach(() => {
  cleanup();
  useUIStateStore.setState({ browserPreviewSurface: 'editor' });
});

afterEach(() => {
  cleanup();
  useUIStateStore.setState({ browserPreviewSurface: 'editor' });
});

describe('EditorBrowserWorkspace 预览关闭入口', () => {
  it('有地址 + 提供写回回调时，浏览器 tab 工具条出现「关闭预览」', () => {
    renderWorkspace({
      activeTab: 'browser',
      alwaysShowBrowserTab: true,
      browserPreviewUrl: PREVIEW_URL,
      onBrowserPreviewUrlChange: vi.fn(),
      onTabChange: vi.fn(),
    });

    expect(screen.getByRole('button', { name: '关闭预览' })).not.toBeNull();
  });

  it('点击关闭预览把 null 写回宿主（清空当前工作区地址桶）', () => {
    const onBrowserPreviewUrlChange = vi.fn();

    renderWorkspace({
      activeTab: 'browser',
      alwaysShowBrowserTab: true,
      browserPreviewUrl: PREVIEW_URL,
      onBrowserPreviewUrlChange,
      onTabChange: vi.fn(),
    });

    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }));

    expect(onBrowserPreviewUrlChange).toHaveBeenCalledWith(null);
  });

  it('未提供写回回调时不渲染（不给出无法生效的空操作）', () => {
    renderWorkspace({
      activeTab: 'browser',
      alwaysShowBrowserTab: true,
      browserPreviewUrl: PREVIEW_URL,
      onTabChange: vi.fn(),
    });

    expect(screen.queryByRole('button', { name: '关闭预览' })).toBeNull();
  });

  it('停在代码 tab 时不渲染关闭入口', () => {
    renderWorkspace({
      activeTab: 'code',
      alwaysShowBrowserTab: true,
      browserPreviewUrl: PREVIEW_URL,
      onBrowserPreviewUrlChange: vi.fn(),
      onTabChange: vi.fn(),
    });

    expect(screen.queryByRole('button', { name: '关闭预览' })).toBeNull();
  });

  it('无地址时不渲染关闭入口（此时只有地址输入空态）', () => {
    renderWorkspace({
      activeTab: 'browser',
      alwaysShowBrowserTab: true,
      browserPreviewUrl: null,
      onBrowserPreviewUrlChange: vi.fn(),
      onTabChange: vi.fn(),
    });

    expect(screen.queryByRole('button', { name: '关闭预览' })).toBeNull();
  });
});

describe('EditorBrowserWorkspace 浏览器入口', () => {
  it('缺省不改变既有行为：无地址时没有预览子 tab，地址到达后自动挂到唯一浏览器', () => {
    const view = renderWorkspace();

    expect(screen.queryByRole('button', { name: '预览' })).toBeNull();
    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();

    view.rerender(
      <EditorBrowserWorkspace
        browserPreviewUrl={PREVIEW_URL}
        fileEditor={createFileEditor()}
        handleSaveFile={async () => undefined}
        saving={false}
        workspacePath={WORKSPACE_PATH}
      />,
    );

    expect(screen.getByRole('button', { name: '预览' })).not.toBeNull();
    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
    expect(screen.getByTestId('built-in-browser-mock').getAttribute('data-hidden')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: '代码' }));

    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
    expect(screen.getByTestId('built-in-browser-mock').getAttribute('data-hidden')).toBe('true');
  });

  it('alwaysShowBrowserTab：无地址时也提供预览入口，开始页输入地址后回调规范化 URL', () => {
    const onBrowserPreviewUrlChange = vi.fn();
    renderWorkspace({ alwaysShowBrowserTab: true, onBrowserPreviewUrlChange });

    fireEvent.click(screen.getByRole('button', { name: '预览' }));

    expect(screen.getByTestId('editor-browser-empty-state')).not.toBeNull();
    expect(screen.getByTestId('browser-start-page')).not.toBeNull();
    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();

    const input = screen.getByLabelText('预览地址');
    const submit = screen.getByRole('button', { name: '前往' });
    expect(submit.hasAttribute('disabled')).toBe(true);

    fireEvent.change(input, { target: { value: 'localhost:5173' } });
    expect(submit.hasAttribute('disabled')).toBe(false);

    fireEvent.click(submit);

    expect(onBrowserPreviewUrlChange).toHaveBeenCalledTimes(1);
    expect(onBrowserPreviewUrlChange).toHaveBeenCalledWith('http://localhost:5173');
    // 写回地址桶之外还必须下发一次性打开请求：`BuiltInBrowser` 挂载时会恢复该
    // workspace 的持久化旧标签，缺这条请求时新地址会被旧标签顶掉（看起来像重定向）。
    expect(browserOpenMocks.request).toHaveBeenCalledWith(
      WORKSPACE_PATH,
      'http://localhost:5173',
      'currentTab',
    );
    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();
  });

  it('传入 browserScopeKey 时一次性打开请求按会话作用域下发，而不是 workspace', () => {
    const onBrowserPreviewUrlChange = vi.fn();
    browserOpenMocks.request.mockClear();

    renderWorkspace({
      alwaysShowBrowserTab: true,
      browserScopeKey: '__session__:session-a',
      onBrowserPreviewUrlChange,
    });

    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    fireEvent.change(screen.getByLabelText('预览地址'), { target: { value: 'localhost:5173' } });
    fireEvent.click(screen.getByRole('button', { name: '前往' }));

    expect(browserOpenMocks.request).toHaveBeenCalledWith(
      '__session__:session-a',
      'http://localhost:5173',
      'currentTab',
    );
  });

  it('未提供写回回调时不渲染地址输入（主内容区 / 移动端空态保持原样）', () => {
    renderWorkspace({ alwaysShowBrowserTab: true });

    fireEvent.click(screen.getByRole('button', { name: '预览' }));

    expect(screen.queryByTestId('editor-browser-empty-state')).toBeNull();
    expect(screen.queryByLabelText('预览地址')).toBeNull();
    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();
  });

  it('hidePaneTabs：不渲染内部工具条（无空行容器），浏览器照常挂载', () => {
    renderWorkspace({
      activeTab: 'browser',
      alwaysShowBrowserTab: true,
      browserPreviewUrl: PREVIEW_URL,
      hidePaneTabs: true,
      onTabChange: vi.fn(),
      onToggleFullScreen: vi.fn(),
    });

    expect(screen.queryByTestId('editor-browser-workspace-toolbar')).toBeNull();
    expect(screen.queryByRole('button', { name: '代码', hidden: true })).toBeNull();
    expect(screen.queryByRole('button', { name: '预览', hidden: true })).toBeNull();
    expect(screen.queryByRole('button', { name: '全屏', hidden: true })).toBeNull();

    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
    expect(screen.getByTestId('built-in-browser-mock').getAttribute('data-hidden')).toBe('false');
  });

  it('hidePaneTabs：无地址时保留空态地址输入，输入后回调规范化 URL', () => {
    const onBrowserPreviewUrlChange = vi.fn();

    renderWorkspace({
      activeTab: 'browser',
      alwaysShowBrowserTab: true,
      hidePaneTabs: true,
      onBrowserPreviewUrlChange,
      onTabChange: vi.fn(),
      onToggleFullScreen: vi.fn(),
    });

    expect(screen.queryByTestId('editor-browser-workspace-toolbar')).toBeNull();
    expect(screen.getByTestId('editor-browser-empty-state')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '代码', hidden: true })).toBeNull();
    expect(screen.queryByRole('button', { name: '预览', hidden: true })).toBeNull();

    fireEvent.change(screen.getByLabelText('预览地址'), { target: { value: 'localhost:5173' } });
    fireEvent.click(screen.getByRole('button', { name: '前往' }));

    expect(onBrowserPreviewUrlChange).toHaveBeenCalledWith('http://localhost:5173');
  });

  it('缺省（主内容区 / 移动端）仍渲染内建工具条与全屏按钮', () => {
    const onToggleFullScreen = vi.fn();

    renderWorkspace({ browserPreviewUrl: PREVIEW_URL, onToggleFullScreen });

    expect(screen.getByTestId('editor-browser-workspace-toolbar')).not.toBeNull();
    expect(screen.getByRole('button', { name: '代码' })).not.toBeNull();
    expect(screen.getByRole('button', { name: '预览' })).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '全屏' }));
    expect(onToggleFullScreen).toHaveBeenCalledTimes(1);
  });

  it('地址写入后浏览器恰好挂载一次，并被内建自动切换带到预览', () => {
    function Harness() {
      const [url, setUrl] = useState<string | null>(null);
      return (
        <EditorBrowserWorkspace
          alwaysShowBrowserTab
          browserPreviewUrl={url}
          fileEditor={createFileEditor()}
          handleSaveFile={async () => undefined}
          onBrowserPreviewUrlChange={setUrl}
          saving={false}
          workspacePath={WORKSPACE_PATH}
        />
      );
    }

    render(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    fireEvent.change(screen.getByLabelText('预览地址'), { target: { value: 'localhost:4173' } });
    fireEvent.click(screen.getByRole('button', { name: '前往' }));

    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
    expect(screen.getByTestId('built-in-browser-mock').getAttribute('data-hidden')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: '代码' }));

    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
    expect(screen.getByTestId('built-in-browser-mock').getAttribute('data-hidden')).toBe('true');
  });

  it('已有地址被清空时回到空态，而不是留下没有地址来源的空白浏览器', () => {
    const onBrowserPreviewUrlChange = vi.fn();
    const sharedProps = {
      activeTab: 'browser' as const,
      alwaysShowBrowserTab: true,
      onBrowserPreviewUrlChange,
      onTabChange: vi.fn(),
    };
    const view = renderWorkspace({ ...sharedProps, browserPreviewUrl: PREVIEW_URL });

    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);

    view.rerender(
      <EditorBrowserWorkspace
        {...sharedProps}
        browserPreviewUrl={null}
        fileEditor={createFileEditor()}
        handleSaveFile={async () => undefined}
        saving={false}
        workspacePath={WORKSPACE_PATH}
      />,
    );

    expect(screen.queryByTestId('built-in-browser-mock')).toBeNull();
    expect(screen.getByTestId('editor-browser-empty-state')).not.toBeNull();
    expect(screen.getByLabelText('预览地址')).not.toBeNull();
  });

  it('空态样式契约：开始页宿主铺满剩余高度，窄面板也不塌陷', () => {
    const rule = workspaceCss.match(/\.editor-browser-workspace__start\s*\{([^}]*)\}/)?.[1];

    expect(rule).toBeTruthy();
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/flex:\s*1/);
    expect(rule).toMatch(/min-height:\s*0/);
    expect(rule).toMatch(/min-width:\s*0/);
  });
});

describe('EditorBrowserWorkspace browserOnly（浏览器专用面板）', () => {
  it('只渲染浏览器：不渲染代码编辑器与「代码 / 预览」切换条', () => {
    renderWorkspace({
      activeTab: 'browser',
      browserOnly: true,
      browserPreviewUrl: PREVIEW_URL,
      onTabChange: vi.fn(),
    });

    expect(screen.queryByTestId('editor-browser-workspace-toolbar')).toBeNull();
    expect(screen.queryByRole('button', { name: '代码' })).toBeNull();
    expect(screen.queryByRole('button', { name: '预览' })).toBeNull();
    expect(screen.queryByTestId('file-editor-panel-mock')).toBeNull();

    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
    expect(screen.getByTestId('built-in-browser-mock').getAttribute('data-hidden')).toBe('false');
  });

  it('无地址时展示开始页，提交地址后挂载浏览器且不出现代码视图', () => {
    function Harness() {
      const [url, setUrl] = useState<string | null>(null);
      return (
        <EditorBrowserWorkspace
          activeTab="browser"
          browserOnly
          browserPreviewUrl={url}
          fileEditor={createFileEditor()}
          handleSaveFile={async () => undefined}
          onBrowserPreviewUrlChange={setUrl}
          saving={false}
          workspacePath={WORKSPACE_PATH}
        />
      );
    }

    render(<Harness />);

    expect(screen.queryByTestId('editor-browser-workspace-toolbar')).toBeNull();
    expect(screen.queryByTestId('file-editor-panel-mock')).toBeNull();
    expect(screen.getByTestId('editor-browser-empty-state')).not.toBeNull();

    fireEvent.change(screen.getByLabelText('预览地址'), { target: { value: 'localhost:4173' } });
    fireEvent.click(screen.getByRole('button', { name: '前往' }));

    expect(screen.queryByTestId('file-editor-panel-mock')).toBeNull();
    expect(screen.queryByRole('button', { name: '代码' })).toBeNull();
    expect(screen.getAllByTestId('built-in-browser-mock')).toHaveLength(1);
    expect(screen.getByTestId('built-in-browser-mock').getAttribute('data-hidden')).toBe('false');
  });
});
