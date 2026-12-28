// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceEditorOverlayProps } from '../../../components/file-editor/WorkspaceEditorOverlay.js';
import type { TeamEditorOverlayControls } from '../hooks/use-team-editor-overlay.js';
import { TeamPageEditorOverlay } from './TeamPageEditorOverlay.js';

const captured = vi.hoisted(() => ({
  props: null as WorkspaceEditorOverlayProps | null,
}));

vi.mock('../../../components/file-editor/WorkspaceEditorOverlay.js', () => ({
  WorkspaceEditorOverlay: (props: WorkspaceEditorOverlayProps) => {
    captured.props = props;
    return <div data-testid="workspace-editor-overlay" />;
  },
}));

function baseControls(
  overrides: Partial<TeamEditorOverlayControls> = {},
): TeamEditorOverlayControls {
  return {
    workspacePath: '/repo/demo',
    open: true,
    closeOverlay: vi.fn(),
    paneTab: 'browser',
    setPaneTab: vi.fn(),
    browserPreviewUrl: 'http://localhost:3000',
    browserScopeKey: '__team__:sess-1',
    onBrowserPreviewUrlChange: vi.fn(),
    mode: 'overlay',
    splitPos: 50,
    setSplitPos: vi.fn(),
    setMode: vi.fn(),
    fileEditor: {} as never,
    savingFile: false,
    openFile: vi.fn(),
    saveFile: vi.fn(async () => undefined),
    openBrowserPreview: vi.fn(),
    toggleBrowserPreview: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  captured.props = null;
});

afterEach(cleanup);

describe('TeamPageEditorOverlay · 浏览器专用面板', () => {
  it('浏览器 pane 只启用浏览器模式，不暴露代码 / 预览切换', () => {
    render(<TeamPageEditorOverlay controls={baseControls({ paneTab: 'browser' })} />);

    expect(captured.props?.browserOnly).toBe(true);
    expect(captured.props?.title).toBe('浏览器预览');
    expect(captured.props?.browserPreviewUrl).toBe('http://localhost:3000');
    expect(captured.props?.onBrowserPreviewUrlChange).toBeTypeOf('function');
  });

  it('文件 pane 不传浏览器地址 / 写回回调，避免文件浮层出现重复的浏览器入口', () => {
    render(<TeamPageEditorOverlay controls={baseControls({ paneTab: 'code' })} />);

    expect(captured.props?.browserOnly).toBe(false);
    expect(captured.props?.title).toBe('文件编辑器');
    expect(captured.props?.browserPreviewUrl).toBeNull();
    expect(captured.props?.onBrowserPreviewUrlChange).toBeUndefined();
  });
});
