import { useEffect } from 'react';
import type { RefObject } from 'react';
import type { OpenFileOptions } from '../../../hooks/editor/useFileEditor.js';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';

interface ChatFileOpenOptions {
  dockOwnsWorkspacePanels: boolean;
  openFile: (path: string, options?: OpenFileOptions) => Promise<void>;
  openFileRef: RefObject<((path: string, options?: OpenFileOptions) => void) | null>;
  setFileEditorAvailable: (available: boolean) => void;
  setSidePanelActiveTab: (tab: 'code') => void;
  setReviewPanelOpened: (open: boolean) => void;
  setEditorMode: (enabled: boolean) => void;
  setEditorPaneTab: (tab: 'code') => void;
}

/**
 * 文件打开注册单独建闭包，只接编辑器动作与面板 setter。不要传 ChatPage 内联
 * 回调或并回命令卡 hook：共享词法环境会让命令卡回调把旧会话消息留在堆里。
 */
export function useChatFileOpen({
  dockOwnsWorkspacePanels,
  openFile,
  openFileRef,
  setFileEditorAvailable,
  setSidePanelActiveTab,
  setReviewPanelOpened,
  setEditorMode,
  setEditorPaneTab,
}: ChatFileOpenOptions): void {
  useEffect(() => {
    // 同时注册 ref 和可用性，让渲染方不用读 ref 就能决定路径是否可点。
    setFileEditorAvailable(true);
    writeRefCurrent(openFileRef, (path: string, options?: OpenFileOptions) => {
      // 即使上一页签是浏览器预览，也必须先切到可见的代码页签再打开文件。
      if (dockOwnsWorkspacePanels) {
        setSidePanelActiveTab('code');
        setReviewPanelOpened(true);
      } else {
        setEditorMode(true);
        setEditorPaneTab('code');
      }
      void openFile(path, options);
    });
    return () => {
      writeRefCurrent(openFileRef, null);
      setFileEditorAvailable(false);
    };
  }, [
    dockOwnsWorkspacePanels,
    openFile,
    openFileRef,
    setFileEditorAvailable,
    setSidePanelActiveTab,
    setReviewPanelOpened,
    setEditorMode,
    setEditorPaneTab,
  ]);
}
