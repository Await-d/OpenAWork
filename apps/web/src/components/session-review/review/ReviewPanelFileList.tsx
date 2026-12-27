import type { SessionFileDiffEntry } from '@openAwork/web-client';
import { ReviewPanelDecisionBadge, ReviewPanelFileRowActions } from './ReviewPanelFileActions.js';
import {
  resolveReviewPanelGroupActionState,
  type ReviewPanelFileGroup,
} from './review-panel-file-groups.js';
import { formatFileStatus, type ChangeScope } from './review-panel-model.js';
import { ReviewPanelEmptyState } from './ReviewPanelEmptyState.js';

function formatScopeLabel(changeScope: ChangeScope): string {
  return changeScope === 'all' ? '全部轮次' : '当前轮次';
}

/**
 * 目录前缀最多保留的段数。
 *
 * 侧栏左列固定约 380px，扣掉列表内边距、两个操作按钮和卡片自身内边距后，
 * 路径行只剩 ~290px：一个 30+ 字符的文件名本身就吃掉 200px 以上，
 * 目录再保留 2 段就注定把文件名截断。这里只保留最后 1 段，更浅的层级用「…」
 * 代替——文件名优先完整，完整路径仍可通过 title 悬停查看。
 */
const MAX_DIR_SEGMENTS = 1;

const SOURCE_KIND_LABELS: Record<string, string> = {
  structured_tool_diff: '工具记录',
  session_snapshot: '会话快照',
  restore_replay: '恢复记录',
  workspace_reconcile: '工作区扫描',
  manual_revert: '手动回滚',
};

function splitFilePath(filePath: string): { readonly dir: string; readonly name: string } {
  const segments = filePath.split(/[/\\]+/).filter((segment) => segment.length > 0);
  const name = segments.at(-1);
  if (name === undefined) {
    return { dir: '', name: filePath };
  }
  const dirSegments = segments.slice(0, -1);
  const keptDirSegments = dirSegments.slice(-MAX_DIR_SEGMENTS);
  const separator = filePath.includes('\\') ? '\\' : '/';
  const elided = keptDirSegments.length === 0 ? '' : `…${separator}`;
  return {
    dir: elided + keptDirSegments.join(separator) + (keptDirSegments.length > 0 ? separator : ''),
    name,
  };
}

function ReviewPanelFileButton({
  group,
  onSelect,
  selected,
}: {
  readonly group: ReviewPanelFileGroup;
  readonly onSelect: () => void;
  readonly selected: boolean;
}) {
  const merged = group.merged;
  const statusLabel = formatFileStatus(merged.status);
  const className = selected
    ? 'review-panel-file-button review-panel-file-button--selected'
    : 'review-panel-file-button';
  const { dir, name } = splitFilePath(group.file);
  const editsLabel = group.editCount > 1 ? `${group.editCount} 次` : null;
  // 「无净变更」= 文件当前内容与会话开始时逐字相同（改动被全部回滚，或一来一回抵消）。
  const noNetChange = (merged.before ?? '') === (merged.after ?? '');
  // 「已回滚」= 该文件只剩回滚记录、没有任何可审查的 Agent 变更。
  const reverted = group.reviewableEntries.length === 0 && group.entries.length > 0;

  return (
    <button
      aria-current={selected ? 'true' : undefined}
      aria-label={`${group.file}，${statusLabel}，新增 ${merged.additions} 行，删除 ${merged.deletions} 行${
        editsLabel ? `，共 ${group.editCount} 次修改` : ''
      }`}
      aria-pressed={selected}
      className={className}
      onClick={onSelect}
      type="button"
    >
      <span className="review-panel-file-button__path" title={group.file}>
        {dir ? <span className="review-panel-file-button__dir">{dir}</span> : null}
        <span className="review-panel-file-button__name">{name}</span>
      </span>
      <span className="review-panel-file-button__meta">
        <ReviewPanelDecisionBadge
          noNetChange={noNetChange}
          reverted={reverted}
          reviewStatus={merged.reviewStatus}
        />
        <span className="review-panel-file-button__status">{statusLabel}</span>
        <span className="review-panel-file-button__additions">+{merged.additions}</span>
        <span className="review-panel-file-button__deletions">-{merged.deletions}</span>
        {editsLabel ? (
          <span
            className="review-panel-file-button__edits"
            title={`该文件在本次会话里被修改了 ${group.editCount} 次，列表已合并为一条`}
          >
            {editsLabel}
          </span>
        ) : null}
        {merged.toolName ? (
          <span className="review-panel-file-button__tool">{merged.toolName}</span>
        ) : null}
        {group.sourceKinds.length > 0 ? (
          <span
            className="review-panel-file-button__source"
            title="变更记录来源类别，不代表最终 diff 块的归属"
          >
            {group.sourceKinds
              .map((sourceKind) => SOURCE_KIND_LABELS[sourceKind] ?? sourceKind)
              .join(' · ')}
          </span>
        ) : null}
      </span>
    </button>
  );
}

export function ReviewPanelFileList({
  actionsDisabled,
  changeScope,
  groups,
  isGroupPending,
  onAcceptGroup,
  onRejectGroup,
  onSelectFilePath,
  readOnly = false,
  selectedFile,
}: {
  readonly actionsDisabled: boolean;
  readonly changeScope: ChangeScope;
  readonly groups: readonly ReviewPanelFileGroup[];
  readonly isGroupPending: (group: ReviewPanelFileGroup) => boolean;
  readonly onAcceptGroup: (group: ReviewPanelFileGroup) => void;
  readonly onRejectGroup: (group: ReviewPanelFileGroup) => void;
  readonly onSelectFilePath: (filePath: string) => void;
  /** 只读模式：行内审查操作全部禁用，并把原因写进 title。 */
  readonly readOnly?: boolean;
  readonly selectedFile: SessionFileDiffEntry | null;
}) {
  return (
    <section aria-label="文件变更" className="review-panel-file-list">
      <div className="review-panel-file-list__header">
        <span className="review-panel-file-list__title">文件变更</span>
        <span className="review-panel-file-list__scope">{formatScopeLabel(changeScope)}</span>
      </div>
      {groups.length === 0 ? (
        <ReviewPanelEmptyState>
          暂无文件变更
          <br />
          <span className="review-panel-file-list__empty-hint">
            Agent 修改文件后会在这里显示 Diff
          </span>
        </ReviewPanelEmptyState>
      ) : (
        <ul aria-label="文件变更列表" className="review-panel-file-list__items">
          {groups.map((group) => {
            const actionState = resolveReviewPanelGroupActionState(group);
            return (
              <li className="review-panel-file-list__item" key={group.file}>
                <ReviewPanelFileButton
                  group={group}
                  selected={group.file === selectedFile?.file}
                  onSelect={() => onSelectFilePath(group.file)}
                />
                <ReviewPanelFileRowActions
                  acceptDisabled={actionState.acceptDisabled}
                  acceptTitle={readOnly ? '只读' : actionState.acceptTitle}
                  busy={actionsDisabled || readOnly}
                  file={group.merged}
                  onAccept={() => onAcceptGroup(group)}
                  onReject={() => onRejectGroup(group)}
                  pending={isGroupPending(group)}
                  rejectDisabled={actionState.rejectDisabled}
                  rejectTitle={readOnly ? '只读' : actionState.rejectTitle}
                />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
