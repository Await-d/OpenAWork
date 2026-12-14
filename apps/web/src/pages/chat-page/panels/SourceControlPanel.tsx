/**
 * 源代码管理面板（仓库真相轴）
 * ────────────────────────────
 *
 * 单入口、三段式：**合并更改（冲突）→ 暂存的更改 → 更改**，下方是选中文件的 diff 与
 * 提交区。设计约束（与方案 §3.1 / §3.7 一致）：
 *
 *  - 只表达**仓库真相**（index / worktree / HEAD）。会话归属轴（accept/reject）与
 *    逐轮快照轴不在这里出现 —— 三个概念并列会让用户分不清「撤销到哪一层」。
 *  - 术语固定：未暂存 / 已暂存 / 已提交。不出现「接受 / 拒绝」。
 *  - 破坏性动作（丢弃）走应用内 `confirmAction`，不用 `window.confirm`（原生确认会
 *    阻塞主线程，流式输出与终端都会被冻住）。
 *  - 冲突条目**不可暂存/丢弃**：它需要先解决冲突，按钮置灰并给出 tooltip。
 */

import { useEffect, useState } from 'react';
import { UnifiedCodeDiff, confirmAction } from '@openAwork/shared-ui';
import type { GitChangeEntryView, GitConflictSideView } from '@openAwork/web-client';
import { BranchDrawer } from './BranchDrawer.js';
import { SourceControlHistory } from './SourceControlHistory.js';
import { FileTreeView } from '../../../components/layout/file-tree/FileTreeView.js';
import { PanelResizeHandle } from '../../../components/layout/shared/PanelResizeHandle.js';
import {
  canDiscard,
  canStage,
  canUnstage,
  describeConflictOperation,
  describeStatus,
  formatAheadBehind,
  formatBranchLabel,
  formatConflictSideAction,
  formatEntryBadge,
  formatIgnoreAction,
  buildEntryTree,
  buildEntryTreeNodes,
  formatLineStats,
  formatStatusCode,
  groupGitEntries,
  mergeConflictRows,
  summarizeEntries,
  type SourceControlConflictRow,
} from './source-control-model.js';
import { useSourceControl } from './use-source-control.js';
import './SourceControlPanel.css';

/**
 * 左列（文件树 / 提交列表）的宽度约束。
 *
 * 默认值从 260 提到 320：树形结构每层缩进 16px，再放徽标 + 行数 + 最多 4 个
 * 行内按钮，260px 下深层文件名会被截成 `26120...`（截图实测）。320px 能容纳
 * 常见的三层路径，更深的由用户自己拖宽。
 */
const TREE_PANE_MIN_WIDTH = 220;
const TREE_PANE_MAX_WIDTH = 640;
const TREE_PANE_DEFAULT_WIDTH = 320;

/** 把宽度夹到合法区间（拖拽与默认值共用，避免两处各写一遍边界）。 */
function clampTreePaneWidth(width: number): number {
  return Math.min(TREE_PANE_MAX_WIDTH, Math.max(TREE_PANE_MIN_WIDTH, width));
}

export interface SourceControlPanelProps {
  readonly gatewayUrl: string;
  readonly token: string | null;
  /** 会话绑定的工作区根；为 null 时面板只显示空态（不去猜默认目录）。 */
  readonly workspacePath: string | null;
  /** 面板可见时才轮询（隐藏 pane 常驻挂载，但后台不该持续打网关）。 */
  readonly enabled: boolean;
}

export function SourceControlPanel({
  gatewayUrl,
  token,
  workspacePath,
  enabled,
}: SourceControlPanelProps) {
  const controller = useSourceControl({ gatewayUrl, token, workspacePath, enabled });
  const [amend, setAmend] = useState(false);
  /** 主体区在「更改」与「历史」之间切换；分支走抽屉，不占这个开关。 */
  const [view, setView] = useState<'changes' | 'history'>('changes');
  const [branchDrawerOpen, setBranchDrawerOpen] = useState(false);
  /**
   * 左列宽度（px）。只存在组件内，不落 localStorage：
   * 侧栏本身可拖拽、宽度随视口变，记住一个绝对像素值反而会在窄侧栏里溢出。
   */
  const [treePaneWidth, setTreePaneWidth] = useState(TREE_PANE_DEFAULT_WIDTH);
  const { status } = controller;

  // 切到「历史」时才拉第一页：不切就一直不读（历史在仓库里通常是「偶尔看一眼」）。
  const { loadHistory, loadBranches } = controller;
  useEffect(() => {
    if (view !== 'history') return;
    loadHistory();
  }, [loadHistory, view]);

  useEffect(() => {
    if (branchDrawerOpen) loadBranches();
  }, [branchDrawerOpen, loadBranches]);

  if (!workspacePath) {
    return (
      <PanelEmpty title="未绑定工作区" detail="在会话设置里选择一个工作区后即可查看仓库改动。" />
    );
  }
  if (!token) {
    return <PanelEmpty title="未登录" detail="登录后可以查看并提交仓库改动。" />;
  }
  if (controller.statusError !== null) {
    return (
      <PanelEmpty
        title="读取仓库状态失败"
        detail={controller.statusError}
        action={{ label: '重试', onClick: controller.refresh }}
      />
    );
  }
  if (status === null) {
    return <PanelEmpty title="正在读取仓库状态…" detail="首次加载通常只需几十毫秒。" />;
  }
  if (!status.available) {
    return (
      <PanelEmpty
        title="无法读取仓库"
        detail={status.message}
        action={{ label: '重试', onClick: controller.refresh }}
      />
    );
  }

  const groups = groupGitEntries(status.entries);
  const summary = summarizeEntries(status.entries);
  // 冲突行需要「两侧是否有内容」才能决定按钮文案（那一侧删了文件时说「接受删除」）。
  const conflictRows = mergeConflictRows(groups.conflicted, controller.conflict);
  const conflictHint = describeConflictOperation(controller.conflict?.operation ?? 'none');
  const branch = formatBranchLabel(status);
  const aheadBehind = formatAheadBehind(status);
  const preflight = controller.preflight;
  const missingIdentity = preflight !== null && (!preflight.hasUserEmail || !preflight.hasUserName);
  const commitDisabled = summary.staged === 0 || controller.busyAction !== null;

  /**
   * 中止合并 / 变基前确认。
   *
   * 它会把仓库恢复到操作前：已经解决的冲突结果**全部丢失**，且不可撤销。所以走
   * 应用内确认，不用 `window.confirm`（后者会冻住流式输出与终端）。
   */
  const handleAbortConflict = (): void => {
    void confirmAction({
      title: '中止当前操作？',
      description: '仓库会恢复到操作前的状态，已经解决的冲突结果会全部丢失。',
      confirmLabel: '中止',
      tone: 'danger',
    }).then((confirmed) => {
      if (confirmed) controller.abortConflict();
    });
  };

  const handleDiscard = (paths: readonly string[]): void => {
    void confirmAction({
      title: paths.length === 1 ? '丢弃该文件的改动？' : `丢弃 ${paths.length} 个文件的改动？`,
      description: '丢弃会把工作区内容回退到索引中的样子，未暂存的修改将无法恢复。',
      confirmLabel: '丢弃改动',
      tone: 'danger',
    }).then((confirmed) => {
      if (confirmed) controller.discard(paths);
    });
  };

  return (
    <div className="sc-panel" data-testid="source-control-panel">
      <header className="sc-panel__header">
        <div className="sc-panel__branch">
          {/* 分支名本身就是入口：点它开抽屉。不做独立「切换分支」按钮，
              因为那会让头部出现两个都跟分支有关的控件。 */}
          <button
            type="button"
            className="sc-panel__branch-name"
            onClick={() => setBranchDrawerOpen((open) => !open)}
            title={`${status.repo.workTree}\n点击查看 / 切换分支`}
            aria-expanded={branchDrawerOpen}
            data-testid="source-control-branch-button"
          >
            {branch}
          </button>
          {aheadBehind !== null ? (
            <span className="sc-panel__branch-track">{aheadBehind}</span>
          ) : null}
          {status.branch.upstream !== undefined ? (
            <span className="sc-panel__branch-upstream">{status.branch.upstream}</span>
          ) : null}
        </div>
        <div className="sc-panel__header-actions">
          {/*
           * 「获取」只在仓库真的配了远端时出现 —— 没有远端时它必然失败，
           * 摆一个点了就报错的按钮比不摆更糟。
           *
           * 它只动 refs/remotes/*：工作区一个字节都不变，所以不走确认弹窗。
           */}
          {controller.remotes !== null && controller.remotes.remotes.length > 0 ? (
            <button
              type="button"
              className="sc-panel__icon-button"
              onClick={controller.fetchRemote}
              disabled={controller.busyAction !== null}
              title={`从 ${controller.remotes.remotes.map((r) => r.name).join('、')} 获取（只更新远端跟踪引用，不改工作区）`}
              aria-label="从远端获取"
              data-testid="source-control-fetch"
            >
              ⟳
            </button>
          ) : null}
          {/* 分段切换而不是 checkbox：两个视图互斥，checkbox 的「未选中」语义含糊。 */}
          <div className="sc-panel__segment" role="tablist" aria-label="视图">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'changes'}
              className="sc-panel__segment-item"
              onClick={() => setView('changes')}
            >
              更改
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'history'}
              className="sc-panel__segment-item"
              onClick={() => setView('history')}
            >
              历史
            </button>
          </div>
          <span
            className="sc-panel__count"
            data-testid="source-control-count"
            title={`共 ${summary.total} 项改动`}
          >
            {summary.total}
          </span>
          <button
            type="button"
            className="sc-panel__icon-button"
            onClick={controller.refresh}
            title="刷新仓库状态"
            aria-label="刷新仓库状态"
            disabled={controller.statusLoading}
          >
            ↻
          </button>
        </div>
      </header>

      {status.truncated === true ? (
        <p className="sc-panel__notice" role="status">
          改动条目过多，仅显示前一部分；可在终端里查看完整列表。
        </p>
      ) : null}

      {controller.feedback !== null ? (
        <div
          className="sc-panel__feedback"
          data-tone={controller.feedback.tone}
          role={controller.feedback.tone === 'error' ? 'alert' : 'status'}
        >
          <span className="sc-panel__feedback-text">{controller.feedback.text}</span>
          <div className="sc-panel__feedback-actions">
            {/* 撤销只挂在「刚丢弃」的提示上：它是这次丢弃的补救入口，不是一个常驻按钮。 */}
            {controller.discardUndo !== null ? (
              <button
                type="button"
                className="sc-panel__feedback-action"
                onClick={controller.undoDiscard}
                disabled={controller.busyAction !== null}
              >
                撤销
              </button>
            ) : null}
            <button
              type="button"
              className="sc-panel__feedback-close"
              onClick={controller.dismissFeedback}
              aria-label="关闭提示"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {/* 分支抽屉覆盖在主体之上而不是替换它：关掉抽屉要回到原来的滚动位置。 */}
      <BranchDrawer
        open={branchDrawerOpen}
        branches={controller.branches}
        loading={controller.branchesLoading}
        busy={controller.busyAction !== null}
        onClose={() => setBranchDrawerOpen(false)}
        onRefresh={controller.loadBranches}
        onSwitch={(name) => {
          setBranchDrawerOpen(false);
          controller.switchBranch(name);
        }}
        onCreate={(name) => {
          setBranchDrawerOpen(false);
          controller.createBranch(name);
        }}
      />

      {/*
       * 冲突操作说明横跨全宽，不进左列。
       *
       * 它讲的是「当前在合并还是变基」——那是整个仓库的状态，不是某个文件的状态。
       * 放进左列会被挤成窄条，而左右分栏后左列只有 260px。
       */}
      {view === 'changes' && conflictHint !== null ? (
        <p className="sc-panel__conflict-hint" role="status">
          {conflictHint}
        </p>
      ) : null}

      {view === 'history' ? (
        // 历史视图也用左右分栏：左提交列表、右该提交改了什么。
        <div className="sc-panel__body" data-view="changes">
          <div className="sc-panel__lists" style={{ width: treePaneWidth }}>
            <SourceControlHistory
              commits={controller.commits}
              hasMore={controller.hasMoreHistory}
              loading={controller.historyLoading}
              onLoadMore={controller.loadMoreHistory}
              onSelectCommit={controller.selectCommit}
              selectedHash={controller.selectedCommit?.hash ?? null}
            />
          </div>
          <PanelResizeHandle
            direction="horizontal"
            ariaLabel="调整文件列表宽度"
            onResize={(delta) => setTreePaneWidth((current) => clampTreePaneWidth(current + delta))}
          />
          <div className="sc-panel__diff" data-testid="source-control-commit-files">
            {controller.selectedCommitFile !== null ? (
              // 二级：这个提交对单个文件做了什么。
              <>
                <div className="sc-panel__diff-header">
                  <button
                    type="button"
                    className="sc-panel__icon-button"
                    onClick={() => controller.selectCommitFile(null)}
                    title="返回文件列表"
                    aria-label="返回文件列表"
                    data-testid="source-control-commit-file-back"
                  >
                    ←
                  </button>
                  <span className="sc-panel__diff-path" title={controller.selectedCommitFile.path}>
                    {controller.selectedCommitFile.path}
                  </span>
                </div>
                <div className="sc-panel__diff-body">
                  {controller.commitFileDiff.kind === 'loading' ? (
                    <p className="sc-panel__diff-hint">正在读取差异…</p>
                  ) : controller.commitFileDiff.kind === 'error' ? (
                    <p className="sc-panel__diff-hint" role="alert">
                      {controller.commitFileDiff.message}
                    </p>
                  ) : controller.commitFileDiff.binary ? (
                    <p className="sc-panel__diff-hint">二进制文件，无法显示文本差异。</p>
                  ) : controller.commitFileDiff.patch.trim().length === 0 ? (
                    <p className="sc-panel__diff-hint">该文件在这个提交里没有文本差异。</p>
                  ) : (
                    <UnifiedCodeDiff
                      diffText={controller.commitFileDiff.patch}
                      filePath={controller.selectedCommitFile.path}
                      hideHeader
                      maxHeight="fill"
                      viewMode="unified"
                    />
                  )}
                </div>
              </>
            ) : controller.selectedCommit === null ? (
              <p className="sc-panel__diff-hint">选择左侧任意提交，查看它改动了哪些文件。</p>
            ) : controller.commitFilesLoading ? (
              <p className="sc-panel__diff-hint">正在读取提交内容…</p>
            ) : controller.commitFiles === null ? (
              <p className="sc-panel__diff-hint" role="alert">
                没有读到该提交的内容。
              </p>
            ) : (
              <>
                <div className="sc-panel__diff-header">
                  <span className="sc-panel__diff-path" title={controller.selectedCommit.subject}>
                    {controller.selectedCommit.shortHash} {controller.selectedCommit.subject}
                  </span>
                  <span className="sc-panel__count">{controller.commitFiles.files.length}</span>
                </div>
                <div className="sc-panel__diff-body">
                  {controller.commitFiles.files.length === 0 ? (
                    <p className="sc-panel__diff-hint">
                      这个提交没有改动文件（空提交或合并提交）。
                    </p>
                  ) : (
                    <ul className="sc-section__list">
                      {controller.commitFiles.files.map((file) => (
                        <li key={file.path} className="sc-row">
                          <button
                            type="button"
                            className="sc-row__main sc-row__main--action"
                            onClick={() => controller.selectCommitFile(file)}
                            data-active={controller.selectedCommitFile?.path === file.path}
                            title={`查看 ${file.path} 在这个提交里的差异`}
                          >
                            <span className="sc-row__badge" aria-hidden="true">
                              {formatStatusCode(file.status)}
                            </span>
                            <span className="sc-row__path" title={file.path}>
                              {file.oldPath !== undefined ? (
                                <span className="sc-row__old-path">{file.oldPath} → </span>
                              ) : null}
                              {file.path}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {controller.commitFiles.truncated ? (
                    <p className="sc-panel__diff-hint">文件较多，只显示前一部分。</p>
                  ) : null}
                </div>
              </>
            )}
          </div>
        </div>
      ) : (
        // data-view 决定分栏方向：更改视图左右分，历史视图单列。
        <div className="sc-panel__body" data-view="changes">
          <div className="sc-panel__lists" style={{ width: treePaneWidth }}>
            {summary.total === 0 ? (
              <p className="sc-panel__clean">工作区干净，没有未提交的改动。</p>
            ) : null}

            <ChangeSection
              title="合并更改"
              tone="conflict"
              entries={groups.conflicted}
              busy={controller.busyAction !== null}
              selectedPath={controller.selectedPath}
              onSelect={controller.selectFile}
              onStage={controller.stage}
              onUnstage={controller.unstage}
              onDiscard={handleDiscard}
              conflictRows={conflictRows}
              onResolveConflict={controller.resolveConflict}
              sectionAction={
                controller.conflict !== null && controller.conflict.operation !== 'none'
                  ? { label: '中止', onClick: handleAbortConflict }
                  : null
              }
            />
            <ChangeSection
              title="暂存的更改"
              tone="staged"
              entries={groups.staged}
              busy={controller.busyAction !== null}
              selectedPath={controller.selectedPath}
              onSelect={controller.selectFile}
              onStage={controller.stage}
              onUnstage={controller.unstage}
              onDiscard={handleDiscard}
              sectionAction={
                groups.staged.length > 0
                  ? {
                      label: '全部取消暂存',
                      onClick: () => controller.unstage(groups.staged.map((entry) => entry.path)),
                    }
                  : null
              }
            />
            <ChangeSection
              title="更改"
              tone="unstaged"
              entries={groups.unstaged}
              busy={controller.busyAction !== null}
              selectedPath={controller.selectedPath}
              onSelect={controller.selectFile}
              onStage={controller.stage}
              onUnstage={controller.unstage}
              onDiscard={handleDiscard}
              onIgnore={controller.ignoreFiles}
              sectionAction={
                groups.unstaged.length > 0
                  ? {
                      label: '全部暂存',
                      onClick: () => controller.stage(groups.unstaged.map((entry) => entry.path)),
                    }
                  : null
              }
            />
          </div>
          <PanelResizeHandle
            direction="horizontal"
            ariaLabel="调整文件列表宽度"
            onResize={(delta) => setTreePaneWidth((current) => clampTreePaneWidth(current + delta))}
          />

          <div className="sc-panel__diff" data-testid="source-control-diff">
            {controller.selectedPath === null ? (
              <p className="sc-panel__diff-hint">选择上方任意文件查看相对上次提交的改动。</p>
            ) : (
              <>
                <div className="sc-panel__diff-header">
                  <span className="sc-panel__diff-path" title={controller.selectedPath}>
                    {controller.selectedPath}
                  </span>
                  <button
                    type="button"
                    className="sc-panel__icon-button"
                    onClick={() => controller.selectFile(null)}
                    aria-label="关闭差异"
                    title="关闭差异"
                  >
                    ×
                  </button>
                </div>
                {controller.diff.kind === 'loading' ? (
                  <p className="sc-panel__diff-hint">正在读取差异…</p>
                ) : null}
                {controller.diff.kind === 'error' ? (
                  <p className="sc-panel__diff-hint" role="alert">
                    {controller.diff.message}
                  </p>
                ) : null}
                {controller.diff.kind === 'ready' && controller.diff.binary ? (
                  <p className="sc-panel__diff-hint">二进制文件没有可展示的文本差异。</p>
                ) : null}
                {controller.diff.kind === 'ready' && !controller.diff.binary ? (
                  controller.diff.patch.trim().length === 0 ? (
                    <p className="sc-panel__diff-hint">该文件相对 HEAD 没有文本差异。</p>
                  ) : (
                    <div className="sc-panel__diff-body">
                      <UnifiedCodeDiff
                        diffText={controller.diff.patch}
                        filePath={controller.selectedPath}
                        hideHeader
                        maxHeight="fill"
                        viewMode="unified"
                      />
                    </div>
                  )
                ) : null}
                {controller.diff.truncated ? (
                  <p className="sc-panel__notice" role="status">
                    差异过大，仅显示前一部分；完整内容请在编辑器里查看。
                  </p>
                ) : null}
              </>
            )}
          </div>
        </div>
      )}

      {/* 提交区只在「更改」视图出现：历史视图里没有可提交的内容，留着一个灰按钮是噪声。 */}
      {view === 'changes' ? (
        <footer className="sc-panel__commit">
          <textarea
            className="sc-panel__commit-input"
            aria-label="提交信息"
            placeholder="提交信息（支持多行；提交时会执行仓库自带的 hooks）"
            value={controller.commitMessage}
            rows={3}
            onChange={(event) => controller.setCommitMessage(event.target.value)}
          />
          <div className="sc-panel__commit-row">
            <label className="sc-panel__amend">
              <input
                type="checkbox"
                checked={amend}
                onChange={(event) => setAmend(event.target.checked)}
              />
              <span>改写上次提交</span>
            </label>
            <button
              type="button"
              className="sc-panel__primary"
              onClick={() => controller.commit({ amend })}
              disabled={commitDisabled}
              title={
                summary.staged === 0
                  ? '先暂存至少一个文件才能提交'
                  : '提交已暂存的内容（会执行 hooks）'
              }
            >
              {controller.busyAction === 'commit' ? '提交中…' : '提交'}
            </button>
          </div>
          {missingIdentity ? (
            <p className="sc-panel__notice" role="alert">
              仓库未配置 user.name / user.email，提交会失败；请先在终端里执行 `git config`。
            </p>
          ) : null}
          {preflight !== null && preflight.gpgSignEnabled ? (
            <p className="sc-panel__notice" role="status">
              该仓库开启了提交签名（commit.gpgsign）。若本机没有可用密钥，提交会失败并给出原始错误。
            </p>
          ) : null}
        </footer>
      ) : null}
    </div>
  );
}

interface ChangeSectionProps {
  readonly title: string;
  readonly tone: 'conflict' | 'staged' | 'unstaged';
  readonly entries: readonly GitChangeEntryView[];
  readonly busy: boolean;
  readonly selectedPath: string | null;
  readonly onSelect: (path: string) => void;
  readonly onStage: (paths: readonly string[]) => void;
  readonly onUnstage: (paths: readonly string[]) => void;
  readonly onDiscard: (paths: readonly string[]) => void;
  readonly sectionAction?: { readonly label: string; readonly onClick: () => void } | null;
  /**
   * 冲突段的「两侧是否有内容」清单（来自 `GET /conflict`）。
   *
   * 只有 `tone === 'conflict'` 时使用：冲突行给的是「保留我的 / 保留对方的」两个
   * 按钮，而不是暂存 / 丢弃 —— 后者对未解决的冲突没有意义（网关会拒绝）。
   */
  readonly conflictRows?: readonly SourceControlConflictRow[];
  readonly onResolveConflict?: (path: string, side: GitConflictSideView) => void;
  /** 把未跟踪文件加入 `.gitignore`。只对未跟踪条目显示入口。 */
  readonly onIgnore?: (paths: readonly string[]) => void;
}

function ChangeSection({
  title,
  tone,
  entries,
  busy,
  selectedPath,
  onSelect,
  onStage,
  onUnstage,
  onDiscard,
  sectionAction,
  conflictRows,
  onResolveConflict,
  onIgnore,
}: ChangeSectionProps) {
  // 折叠态是**纯展示**状态：留在组件里而不是提到 hook，因为它与仓库无关，
  // 刷新后消失也无所谓（不像选中项那样需要跨刷新保持）。
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const toggleDir = (path: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  if (entries.length === 0) return null;

  //
  // 折叠态在 FileTreeView 里叫 `expandedDirs`（语义相反：那边存「展开的」）。
  // 面板的 `collapsed` 存「折叠的」，这里转一次 —— 为什么不直接把状态改成 expanded：
  // 默认全展开时 `collapsed` 是空集，`expanded` 需要显式列出全部目录，
  // 每次 status 刷新都要重算一遍，且新增目录会默认折叠（用户会以为树坏了）。
  //
  const allDirs = buildEntryTree(entries, new Set())
    .filter((row) => row.kind === 'dir')
    .map((row) => row.path);
  const expandedDirs = new Set(allDirs.filter((path) => !collapsed.has(path)));
  /**
   * 行尾内容：徽标 + 行数 + 行内按钮。
   *
   * 这是变更树与文件目录树**唯一**的差异面 —— 树结构、缩进、引导线、展开箭头、
   * 图标全部由 `FileTreeView` 提供，这里只补 git 特有的信息。
   */
  const renderTrailing = (entry: GitChangeEntryView): React.ReactNode => {
    const badge = formatEntryBadge(entry);
    const stats = formatLineStats(entry);
    const stageable = canStage(entry);
    const unstageable = canUnstage(entry);
    const discardable = canDiscard(entry);
    const showUnstage = tone === 'staged' && unstageable;
    const showStage = tone !== 'staged' && stageable;
    const showDiscard = tone !== 'staged';
    const conflictFlags =
      tone === 'conflict' ? conflictRows?.find((row) => row.entry.path === entry.path) : undefined;

    return (
      <>
        <span className="sc-row__badge" data-tone={tone} aria-hidden="true">
          {badge}
        </span>
        {stats !== null ? <span className="sc-row__stats">{stats}</span> : null}
        <span className="sc-row__actions">
          {tone === 'conflict' && onResolveConflict !== undefined && conflictFlags !== undefined ? (
            <>
              <button
                type="button"
                className="sc-row__action sc-row__action--text"
                onClick={() => onResolveConflict(entry.path, 'current')}
                disabled={busy}
                title={formatConflictSideAction('current', conflictFlags.hasCurrent)}
                aria-label={`${formatConflictSideAction('current', conflictFlags.hasCurrent)} ${entry.path}`}
              >
                我的
              </button>
              <button
                type="button"
                className="sc-row__action sc-row__action--text"
                onClick={() => onResolveConflict(entry.path, 'incoming')}
                disabled={busy}
                title={formatConflictSideAction('incoming', conflictFlags.hasIncoming)}
                aria-label={`${formatConflictSideAction('incoming', conflictFlags.hasIncoming)} ${entry.path}`}
              >
                对方
              </button>
            </>
          ) : null}
          {tone !== 'conflict' && showUnstage ? (
            <button
              type="button"
              className="sc-row__action"
              onClick={() => onUnstage([entry.path])}
              disabled={busy}
              title="取消暂存（工作区内容保留）"
              aria-label={`取消暂存 ${entry.path}`}
            >
              −
            </button>
          ) : null}
          {tone === 'unstaged' && entry.worktree === 'untracked' && onIgnore !== undefined ? (
            <button
              type="button"
              className="sc-row__action sc-row__action--text"
              onClick={() => onIgnore([entry.path])}
              disabled={busy}
              title={formatIgnoreAction(entry).title}
              aria-label={`${formatIgnoreAction(entry).label} ${entry.path}`}
            >
              {formatIgnoreAction(entry).label}
            </button>
          ) : null}
          {tone !== 'conflict' && showStage ? (
            <button
              type="button"
              className="sc-row__action"
              onClick={() => onStage([entry.path])}
              disabled={busy}
              title="暂存该文件"
              aria-label={`暂存 ${entry.path}`}
            >
              +
            </button>
          ) : null}
          {tone !== 'conflict' && showDiscard ? (
            <button
              type="button"
              className="sc-row__action sc-row__action--danger"
              onClick={() => onDiscard([entry.path])}
              disabled={busy || !discardable}
              title={
                discardable
                  ? '丢弃工作区改动（不可撤销）'
                  : '该条目没有可丢弃的工作区改动（冲突需先解决）'
              }
              aria-label={`丢弃 ${entry.path} 的改动`}
            >
              ⟲
            </button>
          ) : null}
        </span>
      </>
    );
  };

  const treeNodes = buildEntryTreeNodes(entries, renderTrailing);

  return (
    <section className="sc-section" data-tone={tone} aria-label={title}>
      <div className="sc-section__header">
        <span className="sc-section__title">{title}</span>
        <span className="sc-section__count">{entries.length}</span>
        {sectionAction !== null && sectionAction !== undefined ? (
          <button
            type="button"
            className="sc-section__action"
            onClick={sectionAction.onClick}
            disabled={busy}
          >
            {sectionAction.label}
          </button>
        ) : null}
      </div>
      {/*
       * 用文件目录面板同一套 `FileTreeView` 渲染 —— 缩进、引导线、展开箭头、
       * 图标、行高全部复用，不再自己维护一份。
       *
       * 徽标 / 行数 / 暂存按钮通过节点的 `trailing` 注入：树组件不知道 git 的存在，
       * 变更树也不知道树的渲染细节。
       */}
      <div className="sc-section__tree">
        <FileTreeView
          nodes={treeNodes}
          expandedDirs={expandedDirs}
          onToggleDir={toggleDir}
          onOpenFile={onSelect}
          activeFilePath={selectedPath}
        />
      </div>
    </section>
  );
}

interface PanelEmptyProps {
  readonly title: string;
  readonly detail: string;
  readonly action?: { readonly label: string; readonly onClick: () => void };
}

function PanelEmpty({ title, detail, action }: PanelEmptyProps) {
  return (
    <div className="sc-panel sc-panel--empty" data-testid="source-control-empty">
      <p className="sc-empty__title">{title}</p>
      <p className="sc-empty__detail">{detail}</p>
      {action !== undefined ? (
        <button type="button" className="sc-panel__primary" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}
