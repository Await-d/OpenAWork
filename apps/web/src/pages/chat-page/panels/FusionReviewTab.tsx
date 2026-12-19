import { useEffect, useMemo, useState } from 'react';
import { createComposerQueueClient, createRandomUuid } from '@openAwork/web-client';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { ReviewPanelArtifactSection } from './ReviewPanelArtifactSection.js';
import { ReviewPanelCommentDialog } from './ReviewPanelCommentDialog.js';
import { ReviewPanelCommentList } from './ReviewPanelCommentList.js';
import { ReviewPanelDiffPreview } from './ReviewPanelDiffPreview.js';
import './ReviewPanelContent.css';
import { ReviewPanelEmptyState } from './ReviewPanelEmptyState.js';
import {
  formatReviewPanelGroupStatus,
  groupReviewPanelFiles,
  resolveReviewPanelGroupActionState,
  selectReviewPanelPendingGroups,
  type ReviewPanelFileGroup,
} from './review-panel-file-groups.js';
import { ReviewPanelFileList } from './ReviewPanelFileList.js';
import { ReviewPanelHeader } from './ReviewPanelHeader.js';
import { ReviewPanelMutationFeedback } from './ReviewPanelMutationFeedback.js';
import {
  REVIEW_PANEL_SECTION_OPTIONS,
  formatReviewPanelArtifactsStatus,
  formatReviewPanelSectionLabel,
  type ReviewPanelSection,
} from './review-panel-artifact-model.js';
import {
  type ChangeScope,
  type DiffViewMode,
  type ReviewPanelContentState,
  formatReviewPanelStatus,
  getReviewPanelActionErrorMessage,
  selectReviewPanelFiles,
} from './review-panel-model.js';
import { useReviewPanelArtifacts } from './useReviewPanelArtifacts.js';
import { useReviewPanelBlockRevert } from './use-review-panel-block-revert.js';
import { useReviewPanelFileActions } from './use-review-panel-file-actions.js';
import {
  buildReviewCommentCounts,
  computeReviewCommentAnchorHash,
  reanchorReviewCommentsAcrossFiles,
  selectCommentsForTarget,
  type ReviewCommentFileContent,
  type ReviewPanelCommentTarget,
} from './review-comment-anchor.js';
import { sendReviewComments } from './review-comment-send.js';
import { useReviewComments } from './use-review-comments.js';

export interface FusionReviewTabProps {
  readonly changeScope: ChangeScope;
  readonly diffViewMode: DiffViewMode;
  readonly gatewayUrl: string;
  readonly onChangeScope: (scope: ChangeScope) => void;
  readonly onChangeViewMode: (mode: DiffViewMode) => void;
  readonly onReviewMutated: () => void;
  readonly revision: number;
  readonly sessionId: string | null;
  readonly state: ReviewPanelContentState;
  readonly token: string | null;
}

export function FusionReviewTab({
  changeScope,
  diffViewMode,
  gatewayUrl,
  onChangeScope,
  onChangeViewMode,
  onReviewMutated,
  revision,
  sessionId,
  state,
  token,
}: FusionReviewTabProps) {
  const reviewPanelOpened = useUIStateStore((s) => s.reviewPanelOpened);
  const toggleReviewPanelOpened = useUIStateStore((s) => s.toggleReviewPanelOpened);
  const activeState: ReviewPanelContentState = reviewPanelOpened
    ? state
    : { kind: 'waiting', message: '等待会话上下文' };
  /**
   * 列表按**文件**聚合：同一文件被改 N 次只出现一行。
   *
   * 聚合放在数据入口而不是渲染层，是为了让计数（分区徽标、批量按钮、状态栏）与
   * 列表行数天然一致——三处各算一遍必然出现「显示 1 个文件，却提示有 3 个待审查」。
   */
  const groups = useMemo(
    () =>
      activeState.kind === 'ready'
        ? groupReviewPanelFiles(selectReviewPanelFiles(activeState.projection, changeScope))
        : [],
    [activeState, changeScope],
  );
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [reviewSection, setReviewSection] = useState<ReviewPanelSection>('files');
  const [commentTarget, setCommentTarget] = useState<ReviewPanelCommentTarget | null>(null);
  const [sendingComments, setSendingComments] = useState(false);

  useEffect(() => {
    setSelectedFilePath((previous) =>
      previous && groups.some((group) => group.file === previous)
        ? previous
        : (groups[0]?.file ?? null),
    );
  }, [groups]);

  const actions = useReviewPanelFileActions({
    gatewayUrl,
    groups,
    onRefetch: onReviewMutated,
    revision,
    sessionId,
    token,
  });

  const artifacts = useReviewPanelArtifacts({
    gatewayUrl,
    opened: reviewPanelOpened,
    revision,
    sessionId,
    token,
  });

  /** 块级回滚：只撤销 diff 里的某一处变更，不写审查决定。 */
  const blockRevert = useReviewPanelBlockRevert({
    gatewayUrl,
    onRefetch: onReviewMutated,
    sessionId,
    token,
  });

  /** 行级审查评论：列表随面板/revision 拉取，增删改本地回写。 */
  const reviewComments = useReviewComments({
    enabled: reviewPanelOpened && reviewSection === 'files',
    gatewayUrl,
    revision,
    sessionId,
    token,
  });

  /**
   * 审查操作与块回滚都会写盘，必须互斥。
   *
   * 两边各自只看自己的 pending 时，块回滚进行中仍能点「拒绝」：两个请求读到同一份
   * 磁盘内容、各自通过内容门，后写的一方把前者覆盖掉（用户会看到「回滚了但文件没变」）。
   */
  const reviewBusy = actions.busy || blockRevert.pendingTarget !== null;

  const selectedGroup: ReviewPanelFileGroup | null =
    groups.find((group) => group.file === selectedFilePath) ?? groups[0] ?? null;
  useEffect(() => {
    setCommentTarget(null);
  }, [selectedGroup?.file]);
  /**
   * 全部文件的当前 diff 内容（不按 changeScope 过滤）。
   *
   * 批量发送包含所有未解决评论，因此重锚定必须覆盖所有文件，而不能只看当前选中的
   * 文件；否则其它文件在被再次修改后会以过期的 `ok` 行号发回会话。
   */
  const allFileCommentContents = useMemo(() => {
    if (activeState.kind !== 'ready') {
      return new Map<string, ReviewCommentFileContent>();
    }
    const allGroups = groupReviewPanelFiles(selectReviewPanelFiles(activeState.projection, 'all'));
    return new Map<string, ReviewCommentFileContent>(
      allGroups.map((group) => [
        group.file,
        { afterText: group.merged.after ?? '', beforeText: group.merged.before ?? '' },
      ]),
    );
  }, [activeState]);
  const displayedComments = useMemo(
    () =>
      reanchorReviewCommentsAcrossFiles({
        comments: reviewComments.comments,
        files: allFileCommentContents,
      }),
    [allFileCommentContents, reviewComments.comments],
  );
  const selectedFileCommentCounts = useMemo(
    () => buildReviewCommentCounts(displayedComments, selectedGroup?.file ?? null),
    [displayedComments, selectedGroup],
  );
  const commentRequestId = selectedGroup?.entries.at(-1)?.requestId ?? null;
  /**
   * 当前文件的「保留 / 撤销」可用性。
   *
   * 与列表行共用 `resolveReviewPanelGroupActionState`：两处各写一份必然漂移，
   * 而漂移的形态（浮条可点、列表里同一个文件却是灰的）用户会当成随机失效。
   */
  const selectedActionState =
    selectedGroup === null ? null : resolveReviewPanelGroupActionState(selectedGroup);
  const status =
    reviewSection === 'artifacts'
      ? formatReviewPanelArtifactsStatus(artifacts.artifactsState)
      : activeState.kind === 'ready'
        ? formatReviewPanelGroupStatus(groups)
        : formatReviewPanelStatus(activeState, changeScope);
  const actionableCount = selectReviewPanelPendingGroups(groups).length;

  function requestComment(target: ReviewPanelCommentTarget): void {
    if (commentRequestId === null) {
      toast('当前文件还没有可锚定的变更记录，暂时无法评论。', 'warning');
      return;
    }
    setCommentTarget(target);
  }

  async function createComment(body: string): Promise<void> {
    if (selectedGroup === null || commentTarget === null || commentRequestId === null) {
      return;
    }
    try {
      await reviewComments.createComment({
        anchorHash: computeReviewCommentAnchorHash({
          side: commentTarget.side,
          text: commentTarget.text,
        }),
        anchorText: commentTarget.text,
        body,
        filePath: selectedGroup.file,
        lineEnd: commentTarget.lineNumber,
        lineStart: commentTarget.lineNumber,
        requestId: commentRequestId,
        side: commentTarget.side,
      });
      setCommentTarget(null);
      toast('已添加审查评论。', 'success');
    } catch (error) {
      toast(`保存评论失败：${getReviewPanelActionErrorMessage(error, '请稍后重试')}`, 'error');
    }
  }

  async function updateCommentStatus(
    commentId: string,
    status: 'open' | 'resolved',
  ): Promise<void> {
    try {
      await reviewComments.updateComment(commentId, { status });
    } catch (error) {
      toast(
        `${status === 'resolved' ? '解决' : '重新打开'}评论失败：${getReviewPanelActionErrorMessage(error, '请稍后重试')}`,
        'error',
      );
    }
  }

  async function deleteComment(commentId: string): Promise<void> {
    try {
      await reviewComments.deleteComment(commentId);
    } catch (error) {
      toast(`删除评论失败：${getReviewPanelActionErrorMessage(error, '请稍后重试')}`, 'error');
    }
  }

  async function sendCommentsToSession(): Promise<void> {
    if (!token || !sessionId) {
      toast('会话上下文缺失，无法发送审查意见。', 'warning');
      return;
    }
    setSendingComments(true);
    try {
      const client = createComposerQueueClient(gatewayUrl);
      const sent = await sendReviewComments({
        comments: displayedComments,
        enqueue: async (text) => {
          await client.enqueue(token, sessionId, {
            attachmentItems: [],
            itemId: createRandomUuid(),
            requiresAttachmentRebind: false,
            text,
          });
        },
        markSent: (commentIds) => reviewComments.markSent(commentIds),
      });
      setSendingComments(false);
      if (sent > 0) {
        toast(`已发送 ${sent} 条审查意见到会话。`, 'success');
      }
    } catch (error) {
      setSendingComments(false);
      toast(`发送审查意见失败：${getReviewPanelActionErrorMessage(error, '请稍后重试')}`, 'error');
    }
  }

  const targetComments =
    selectedGroup !== null && commentTarget !== null
      ? selectCommentsForTarget(displayedComments, selectedGroup.file, commentTarget)
      : [];

  const sectionCounts: Record<ReviewPanelSection, number | null> = {
    artifacts:
      artifacts.artifactsState.kind === 'ready' ? artifacts.artifactsState.artifacts.length : null,
    files: activeState.kind === 'ready' ? groups.length : null,
  };
  const sectionSwitcher = (
    <div role="group" aria-label="审查分区" className="review-panel-header__segmented-group">
      {REVIEW_PANEL_SECTION_OPTIONS.map((option) => {
        const active = reviewSection === option.value;
        const className = active
          ? 'review-panel-header__segmented-button review-panel-header__segmented-button--active'
          : 'review-panel-header__segmented-button';

        return (
          <button
            key={option.value}
            aria-pressed={active}
            className={className}
            onClick={() => setReviewSection(option.value)}
            type="button"
          >
            {formatReviewPanelSectionLabel(option.label, sectionCounts[option.value])}
          </button>
        );
      })}
    </div>
  );

  return (
    <>
      <ReviewPanelHeader
        bulkActionableCount={actionableCount}
        bulkPending={actions.bulkPending}
        changeScope={changeScope}
        onAcceptAll={actions.acceptAll}
        onChangeScope={onChangeScope}
        onClose={toggleReviewPanelOpened}
        onRejectAll={actions.rejectAll}
        sectionSwitcher={sectionSwitcher}
        showDiffControls={reviewSection === 'files'}
        status={status}
      />
      <div className="fusion-side-panel__review-body">
        {reviewSection === 'artifacts' ? (
          <ReviewPanelArtifactSection
            artifactsState={artifacts.artifactsState}
            onReload={artifacts.reload}
            onSelectArtifact={artifacts.selectArtifact}
            preview={artifacts.preview}
            selectedArtifact={artifacts.selectedArtifact}
            sessionId={sessionId}
          />
        ) : activeState.kind === 'ready' ? (
          <>
            {actions.feedback ? (
              <ReviewPanelMutationFeedback
                busy={actions.busy}
                feedback={actions.feedback}
                onDismiss={actions.dismissFeedback}
                onRetryWithForce={actions.retryWithForce}
              />
            ) : null}
            <div className="fusion-side-panel__review-split">
              <ReviewPanelFileList
                actionsDisabled={reviewBusy}
                changeScope={changeScope}
                groups={groups}
                isGroupPending={actions.isGroupPending}
                onAcceptGroup={actions.acceptGroup}
                onRejectGroup={actions.rejectGroup}
                onSelectFilePath={setSelectedFilePath}
                selectedFile={selectedGroup?.merged ?? null}
              />
              <ReviewPanelDiffPreview
                busy={reviewBusy}
                canAccept={selectedActionState !== null && !selectedActionState.acceptDisabled}
                canReject={selectedActionState !== null && !selectedActionState.rejectDisabled}
                diffViewMode={diffViewMode}
                fileGroups={groups}
                lineComments={
                  selectedGroup !== null && commentRequestId !== null
                    ? {
                        counts: selectedFileCommentCounts,
                        disabled: reviewBusy,
                        onRequestComment: requestComment,
                      }
                    : undefined
                }
                onAccept={() => {
                  if (selectedGroup !== null) {
                    actions.acceptGroup(selectedGroup);
                  }
                }}
                onChangeViewMode={onChangeViewMode}
                onReject={() => {
                  if (selectedGroup !== null) {
                    actions.rejectGroup(selectedGroup);
                  }
                }}
                onRevertBlock={blockRevert.revertBlock}
                pending={selectedGroup !== null && actions.isGroupPending(selectedGroup)}
                pendingDecision={
                  selectedGroup === null
                    ? null
                    : actions.getGroupPendingDecision(selectedGroup.file)
                }
                revertDisabled={reviewBusy}
                revertPending={blockRevert.pendingTarget}
                selectedGroup={selectedGroup}
              />
            </div>
            <ReviewPanelCommentList
              busy={reviewComments.mutating || sendingComments}
              comments={displayedComments}
              onDelete={(commentId) => {
                void deleteComment(commentId);
              }}
              onReopen={(commentId) => {
                void updateCommentStatus(commentId, 'open');
              }}
              onResolve={(commentId) => {
                void updateCommentStatus(commentId, 'resolved');
              }}
              onSend={() => {
                void sendCommentsToSession();
              }}
              sending={sendingComments}
            />
          </>
        ) : (
          <ReviewPanelEmptyState>
            {activeState.kind === 'loading' ? '正在加载文件变更...' : activeState.message}
          </ReviewPanelEmptyState>
        )}
      </div>
      {commentTarget !== null && selectedGroup !== null ? (
        <ReviewPanelCommentDialog
          busy={reviewComments.mutating}
          comments={targetComments}
          filePath={selectedGroup.file}
          onClose={() => setCommentTarget(null)}
          onCreate={(body) => {
            void createComment(body);
          }}
          onDelete={(commentId) => {
            void deleteComment(commentId);
          }}
          onReopen={(commentId) => {
            void updateCommentStatus(commentId, 'open');
          }}
          onResolve={(commentId) => {
            void updateCommentStatus(commentId, 'resolved');
          }}
          target={commentTarget}
        />
      ) : null}
    </>
  );
}
