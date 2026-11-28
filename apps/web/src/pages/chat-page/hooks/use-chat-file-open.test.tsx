import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OpenFileOptions } from '../../../hooks/editor/useFileEditor.js';
import { useChatFileOpen } from './use-chat-file-open.js';

describe('useChatFileOpen', () => {
  it.each([
    { layout: 'Fusion 桌面', dockOwnsWorkspacePanels: true },
    { layout: '经典布局或移动端', dockOwnsWorkspacePanels: false },
  ])('$layout：先切到代码页签，再按原路径和行范围打开文件', ({ dockOwnsWorkspacePanels }) => {
    const openFileRef: { current: ((path: string, options?: OpenFileOptions) => void) | null } = {
      current: null,
    };
    const openFile = vi.fn(async () => undefined);
    const setFileEditorAvailable = vi.fn();
    const setSidePanelActiveTab = vi.fn();
    const setReviewPanelOpened = vi.fn();
    const setEditorMode = vi.fn();
    const setEditorPaneTab = vi.fn();

    const { unmount } = renderHook(() =>
      useChatFileOpen({
        dockOwnsWorkspacePanels,
        openFile,
        openFileRef,
        setFileEditorAvailable,
        setSidePanelActiveTab,
        setReviewPanelOpened,
        setEditorMode,
        setEditorPaneTab,
      }),
    );

    expect(setFileEditorAvailable).toHaveBeenLastCalledWith(true);
    openFileRef.current?.('src/example.ts', { line: 3, endLine: 7 });
    expect(openFile).toHaveBeenCalledExactlyOnceWith('src/example.ts', { line: 3, endLine: 7 });
    const setCodeTab = dockOwnsWorkspacePanels ? setSidePanelActiveTab : setEditorPaneTab;
    const showEditor = dockOwnsWorkspacePanels ? setReviewPanelOpened : setEditorMode;
    expect(setCodeTab).toHaveBeenCalledExactlyOnceWith('code');
    expect(showEditor).toHaveBeenCalledExactlyOnceWith(true);
    expect(setCodeTab).toHaveBeenCalledBefore(openFile);
    expect(showEditor).toHaveBeenCalledBefore(openFile);
    expect(
      dockOwnsWorkspacePanels ? setEditorPaneTab : setSidePanelActiveTab,
    ).not.toHaveBeenCalled();
    expect(dockOwnsWorkspacePanels ? setEditorMode : setReviewPanelOpened).not.toHaveBeenCalled();

    unmount();
    expect(openFileRef.current).toBeNull();
    expect(setFileEditorAvailable).toHaveBeenLastCalledWith(false);
  });
});
