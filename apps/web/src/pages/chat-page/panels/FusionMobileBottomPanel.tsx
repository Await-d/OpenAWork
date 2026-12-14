/**
 * FusionMobileBottomPanel — 移动端（< 768px）底部 Tab 侧面板。
 *
 * 包含两部分：
 *   1. 固定底部条（48px）：「会话」导航项 + 四个面板 Tab + 关闭按钮
 *   2. 底部抽屉（65vh），在 isOpen 时从底部滑入，展示对应 Tab 内容
 *
 * ## 「会话」为什么不是第五个 tab
 *
 * 那四个 tab 切换的是**同一块侧面板的内容**（文件 / 浏览器 / 审查 / 会话概览），
 * 共享 `activeTab` 与 `reviewPanelOpened`；而「会话」打开的是独立的
 * `MobileSessionSwitcherSheet`（导航，不是面板）。把它写进 tablist 会让屏幕阅读器
 * 读出一个不存在的第 5 个 tab，也让 `resolveMobilePanelTab` 的收敛表凭空多一个
 * 永远不会命中的分支。因此它渲染在 tablist **之外**：`role=button` +
 * `aria-haspopup=dialog` + `aria-expanded`。
 *
 * 参照 T-F4-07 移动端适配要求。
 */

import { useState } from 'react';
import type { WorkspaceFileTreePanelProps } from '../../../components/layout/sidebar/WorkspaceFileTreePanel.js';
import type { WorkspaceFileMentionItem } from '../../../components/conversation-runtime/messages/support.js';
import { FusionContextTab } from './FusionContextTab.js';
import type {
  FusionContextOverviewProps,
  FusionContextRuntimeSummary,
} from './FusionContextTab.js';
import { FusionBrowserTab } from './FusionBrowserTab.js';
import { FusionFilesTab } from './FusionFilesTab.js';
import type { FusionFilesEditorState } from './FusionFilesTab.js';
import { FusionReviewTab } from './FusionReviewTab.js';
import type { SidePanelTabId } from './SessionSidePanel.js';
import type { ChangeScope, DiffViewMode } from './review-panel-model.js';
import { useReviewPanelFileChanges } from './use-review-panel-file-changes.js';
import './FusionMobileBottomPanel.css';

export interface FusionMobileBottomPanelProps {
  readonly activeEditorFilePath: string | null;
  readonly activeTab: SidePanelTabId;
  readonly currentSessionId: string | null;
  readonly editorMode: boolean;
  readonly editorFileState: FusionFilesEditorState;
  readonly editorOpenFilePaths: readonly string[];
  readonly effectiveWorkingDirectory: string | null;
  /** 文件浏览根：已绑定时同 effectiveWorkingDirectory，未绑定时为默认工作区。 */
  readonly fileBrowseRoot: string | null;
  readonly fetchTree: WorkspaceFileTreePanelProps['fetchTree'];
  readonly gatewayUrl: string;
  readonly handleSaveFile: (path: string) => Promise<void>;
  /** 面板内容是否展开（对应 reviewPanelOpened） */
  readonly isOpen: boolean;
  /** 关闭面板内容（但保留 Tab 条） */
  readonly onClose: () => void;
  /** 打开面板内容 */
  readonly onOpen: () => void;
  /**
   * 打开「会话」切换面板（导航，不是侧面板内容）。
   *
   * 宿主在打开它的同时必须关掉侧面板（`onClose`），否则两块浮层会叠在一起。
   */
  readonly onOpenSessionSwitcher: () => void;
  /** 「会话」面板当前是否展开（只用于按钮的高亮与 aria-expanded）。 */
  readonly sessionSwitcherOpen: boolean;
  readonly onOpenFileInEditor: (path: string) => void;
  readonly onOpenWorkspace: () => void;
  readonly onShowEditor: () => void;
  readonly onTabChange: (tab: SidePanelTabId) => void;
  /** 会话概览正文数据（必填）：用量、压缩入口、指标、诊断全部由它承载。 */
  readonly overview: FusionContextOverviewProps;
  readonly reviewRevision?: number;
  readonly runtimeSummary?: FusionContextRuntimeSummary;
  readonly saving: boolean;
  readonly token: string | null;
  readonly workspaceFileItems: readonly WorkspaceFileMentionItem[];
}

function ReviewIcon() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="16" y1="13" x2="8" y2="13" />
      <line x1="16" y1="17" x2="8" y2="17" />
    </svg>
  );
}

function FilesIcon() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
    </svg>
  );
}

function ContextIcon() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );
}

function BrowserIcon() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="2" y1="12" x2="22" y2="12" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  );
}

function SessionsIcon() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.4 9.4 0 0 1-3.3-.6L3 21l1.8-5.1A8.3 8.3 0 0 1 4 11.5a8.4 8.4 0 0 1 9-8.4 8.4 8.4 0 0 1 8 8.4Z" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

interface TabDef {
  readonly id: SidePanelTabId;
  readonly label: string;
  readonly icon: React.ReactElement;
  readonly badge?: number;
}

const MOBILE_PANEL_TAB_IDS: readonly SidePanelTabId[] = ['files', 'browser', 'review', 'context'];

/**
 * 桌面 tab → 移动端 tab 的收敛表。
 *
 * 共享 store 在跨断点 / 布局切换后会残留桌面 tab，渲染前必须收敛，否则面板内容
 * 与底部 tab 条高亮不一致（甚至渲染出一块没有对应 tab 的空白面板）。
 *
 * `code` / `preview` 有明确的移动端承载，不能一律丢给审查：
 *   - `code` → `files`：代码面板在移动端由文件 tab 承接（点文件再进编辑器）；
 *   - `preview` → `browser`：浏览器预览由浏览器 tab 承接。
 *
 * 少了这两条映射，「命令面板里打开代码 / 预览」在手机上会跳到审查面板——用户看到
 * 的就是「点了没反应，还弹出一堆 diff」。
 */
export function resolveMobilePanelTab(tab: SidePanelTabId): SidePanelTabId {
  if (MOBILE_PANEL_TAB_IDS.includes(tab)) return tab;
  if (tab === 'code') return 'files';
  if (tab === 'preview') return 'browser';
  return 'review';
}

export function FusionMobileBottomPanel({
  activeEditorFilePath,
  activeTab,
  currentSessionId,
  editorMode,
  editorFileState,
  editorOpenFilePaths,
  effectiveWorkingDirectory,
  fileBrowseRoot,
  fetchTree,
  gatewayUrl,
  handleSaveFile,
  isOpen,
  onClose,
  onOpen,
  onOpenSessionSwitcher,
  sessionSwitcherOpen,
  onOpenFileInEditor,
  onOpenWorkspace,
  onShowEditor,
  onTabChange,
  overview,
  reviewRevision,
  runtimeSummary,
  saving,
  token,
  workspaceFileItems,
}: FusionMobileBottomPanelProps) {
  const [mutationRefetchTick, setMutationRefetchTick] = useState(0);
  const externalReviewRevision = reviewRevision ?? 0;
  const mobileTab = resolveMobilePanelTab(activeTab);
  const reviewState = useReviewPanelFileChanges({
    gatewayUrl,
    opened: isOpen,
    revision: externalReviewRevision + mutationRefetchTick,
    sessionId: currentSessionId,
    token,
  });
  const reviewCount = reviewState.kind === 'ready' ? reviewState.projection.fileDiffs.length : 0;
  const [changeScope, setChangeScope] = useState<ChangeScope>('all');
  const [diffViewMode, setDiffViewMode] = useState<DiffViewMode>('unified');

  const tabs: readonly TabDef[] = [
    { id: 'files', label: '文件', icon: <FilesIcon /> },
    { id: 'browser', label: '浏览器', icon: <BrowserIcon /> },
    { id: 'review', label: '审查', icon: <ReviewIcon />, badge: reviewCount || undefined },
    { id: 'context', label: '会话概览', icon: <ContextIcon /> },
  ];

  const handleTabClick = (tabId: SidePanelTabId) => {
    if (isOpen && mobileTab === tabId) {
      onClose();
    } else if (isOpen) {
      onTabChange(tabId);
    } else {
      onTabChange(tabId);
      onOpen();
    }
  };

  return (
    <>
      {isOpen && (
        <>
          <button
            type="button"
            className="fusion-mobile-bottom__backdrop"
            aria-label="关闭侧面板"
            onClick={onClose}
          />
          <div
            className="fusion-mobile-bottom__sheet"
            role="dialog"
            aria-label="会话侧面板"
            aria-modal="true"
            data-testid="fusion-mobile-bottom-sheet"
          >
            <div className="fusion-mobile-bottom__sheet-drag-handle" />
            <div className="fusion-mobile-bottom__sheet-content">
              {mobileTab === 'review' ? (
                <FusionReviewTab
                  changeScope={changeScope}
                  diffViewMode={diffViewMode}
                  gatewayUrl={gatewayUrl}
                  onChangeScope={setChangeScope}
                  onChangeViewMode={setDiffViewMode}
                  onReviewMutated={() => setMutationRefetchTick((tick) => tick + 1)}
                  revision={externalReviewRevision + mutationRefetchTick}
                  sessionId={currentSessionId}
                  state={reviewState}
                  token={token}
                />
              ) : mobileTab === 'files' ? (
                <FusionFilesTab
                  activeEditorFilePath={activeEditorFilePath}
                  currentSessionId={currentSessionId}
                  editorMode={editorMode}
                  editorFileState={editorFileState}
                  editorOpenFilePaths={editorOpenFilePaths}
                  effectiveWorkingDirectory={effectiveWorkingDirectory}
                  fileBrowseRoot={fileBrowseRoot}
                  fetchTree={fetchTree}
                  handleSaveFile={handleSaveFile}
                  onOpenFileInEditor={onOpenFileInEditor}
                  onOpenWorkspace={onOpenWorkspace}
                  onShowEditor={onShowEditor}
                  saving={saving}
                  workspaceFileItems={workspaceFileItems}
                />
              ) : mobileTab === 'browser' ? (
                <FusionBrowserTab
                  currentSessionId={currentSessionId}
                  effectiveWorkingDirectory={effectiveWorkingDirectory}
                />
              ) : (
                <FusionContextTab overview={overview} runtimeSummary={runtimeSummary} />
              )}
            </div>
          </div>
        </>
      )}

      <div className="fusion-mobile-bottom__strip" data-testid="fusion-mobile-bottom-strip">
        {/* 导航项：打开独立的会话面板，不是侧面板内容，所以**不进 tablist**。
            角色保持 button —— tablist 里混非 tab 元素会让屏幕阅读器读出一个
            不存在的第 5 个 tab；开合状态用 aria-expanded 表达。 */}
        <button
          type="button"
          className="fusion-mobile-bottom__tab fusion-mobile-bottom__tab--nav"
          aria-label="切换会话"
          aria-haspopup="dialog"
          aria-expanded={sessionSwitcherOpen}
          data-active={sessionSwitcherOpen ? 'true' : 'false'}
          data-testid="fusion-mobile-session-switcher-trigger"
          onClick={onOpenSessionSwitcher}
        >
          <SessionsIcon />
          <span className="fusion-mobile-bottom__tab-label">会话</span>
        </button>

        <div className="fusion-mobile-bottom__tablist" role="tablist" aria-label="会话侧面板标签">
          {tabs.map((tab) => {
            const isActive = isOpen && mobileTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                data-active={isActive ? 'true' : 'false'}
                className="fusion-mobile-bottom__tab"
                onClick={() => {
                  handleTabClick(tab.id);
                }}
              >
                {tab.icon}
                <span className="fusion-mobile-bottom__tab-label">{tab.label}</span>
                {tab.badge !== undefined && (
                  <span className="fusion-mobile-bottom__tab-badge">{tab.badge}</span>
                )}
              </button>
            );
          })}
        </div>

        {isOpen && (
          <button
            type="button"
            className="fusion-mobile-bottom__close"
            aria-label="关闭侧面板"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        )}
      </div>
    </>
  );
}
