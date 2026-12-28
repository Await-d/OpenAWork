/**
 * team 页编辑器浮层（纯展示组件）。
 *
 * 把 useTeamEditorOverlay 的控制结果接到通用 WorkspaceEditorOverlay 上；
 * TeamPageV2 只负责在树中摆放，不持有文件 / 浮层接线细节。
 */

import { WorkspaceEditorOverlay } from '../../../components/file-editor/WorkspaceEditorOverlay.js';
import type { TeamEditorOverlayControls } from '../hooks/use-team-editor-overlay.js';

export interface TeamPageEditorOverlayProps {
  /** useTeamEditorOverlay 的返回值（文件状态 / 浮层开关 / pane / 预览地址 / 布局模式）。 */
  readonly controls: TeamEditorOverlayControls;
}

export function TeamPageEditorOverlay({ controls }: TeamPageEditorOverlayProps) {
  const isBrowserPane = controls.paneTab === 'browser';
  return (
    <WorkspaceEditorOverlay
      // pane 切换时重置工作区内部状态（浏览器 / 代码视图互斥，不保留上一个 pane 的挂载态）。
      key={controls.paneTab}
      open={controls.open}
      onClose={controls.closeOverlay}
      workspacePath={controls.workspacePath}
      fileEditor={controls.fileEditor}
      saving={controls.savingFile}
      onSave={controls.saveFile}
      // 浏览器面板只渲染浏览器；文件浮层不渲染浏览器入口，避免与「文件」功能重复。
      browserOnly={isBrowserPane}
      browserPreviewUrl={isBrowserPane ? controls.browserPreviewUrl : null}
      browserScopeKey={controls.browserScopeKey}
      onBrowserPreviewUrlChange={isBrowserPane ? controls.onBrowserPreviewUrlChange : undefined}
      activeTab={controls.paneTab}
      onTabChange={controls.setPaneTab}
      title={isBrowserPane ? '浏览器预览' : '文件编辑器'}
      mode={controls.mode}
      splitPos={controls.splitPos}
      onSplitPosChange={controls.setSplitPos}
      onModeChange={controls.setMode}
    />
  );
}
