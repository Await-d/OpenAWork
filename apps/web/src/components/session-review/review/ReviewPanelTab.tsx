import { useEffect, useMemo, useState } from 'react';
import { createComposerQueueClient, createRandomUuid } from '@openAwork/web-client';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { ReviewPanelArtifactSection } from './ReviewPanelArtifactSection.js';
import { ReviewPanelCommentDialog } from './ReviewPanelCommentDialog.js';
import { ReviewPanelCommentList } from './ReviewPanelCommentList.js';
import { ReviewPanelDiffPreview } from './ReviewPanelDiffPreview.js';
import './ReviewPanelContent.css';
import './ReviewPanelLayout.css';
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
import {
  useReviewPanelBlockRevert,
  type ReviewPanelRevertFileContent,
} from './use-review-panel-block-revert.js';
import {
  useReviewPanelFileActions,
  type ReviewPanelReviewFileChange,
} from './use-review-panel-file-actions.js';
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
import {
  CHAT_REVIEW_PANEL_CAPABILITIES,
  type ReviewPanelCapabilities,
} from './review-panel-capabilities.js';

export interface ReviewPanelTabProps {
  /** 面板是否处于激活态；非激活时不拉取产物 / 评论。默认 true。 */
  readonly active?: boolean;
  readonly capabilities?: ReviewPanelCapabilities;
  readonly changeScope: ChangeScope;
  readonly diffViewMode: DiffViewMode;
  readonly gatewayUrl: string;
  readonly onChangeScope: (scope: ChangeScope) => void;
  readonly onChangeViewMode: (mode: DiffViewMode) => void;
  /** 收起面板；不传（或能力关闭）时头部不渲染收起按钮。 */
  readonly onClose?: () => void;
  readonly onReviewMutated: () => void;
  /** 提交审查决定的实现；缺省走会话 owner 端点。共享会话的 `operate` 注入 shared 端点。 */
  readonly reviewFileChange?: ReviewPanelReviewFileChange;
  /** 块级回滚的实现；缺省走会话 owner 端点。共享会话的 `operate` 注入 shared 端点。 */
  readonly revertFileContent?: ReviewPanelRevertFileContent;
  readonly revision: number;
  readonly sessionId: string | null;
  readonly state: ReviewPanelContentState;
  readonly token: string | null;
}

function noop(): void {}

export function ReviewPanelTab({
  active = true,
  capabilities = CHAT_REVIEW_PANEL_CAPABILITIES,
  changeScope,
  diffViewMode,
  gatewayUrl,
  onChangeScope,
  onChangeViewMode,
  onClose,
  onReviewMutated,
  reviewFileChange,
  revertFileContent,
  revision,
  sessionId,
  state,
  token,
}: ReviewPanelTabProps) {
  const canDecide = capabilities.decide;
  /**
   * 列表按**文件**聚合：同一文件被改 N 次只出现一行。
   *
   * 聚合放在数据入口而不是渲染层，是为了让计数（分区徽标、批量按钮、状态栏）与
   * 列表行数天然一致——三处各算一遍必然出现「显示 1 个文件，却提示有 3 个待审查」。
   */
  const groups = useMemo(
    () =>
      state.kind === 'ready'
        ? groupReviewPanelFiles(selectReviewPanelFiles(state.projection, changeScope))
        : [],
    [state, changeScope],
  );
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [reviewSection, setReviewSection] = useState<ReviewPanelSection>('files');
  const activeSection: ReviewPanelSection = capabilities.artifacts ? reviewSection : 'files';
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
    ...(reviewFileChange ? { reviewFileChange } : {}),
    revision,
    sessionId,
    token,
  });

  const artifacts = useReviewPanelArtifacts({
    gatewayUrl,
    opened: active && capabilities.artifacts,
    revision,
    sessionId,
    token,
  });

  /** 块级回滚：只撤销 diff 里的某一处变更，不写审查决定。 */
  const blockRevert = useReviewPanelBlockRevert({
    gatewayUrl,
    onRefetch: onReviewMutated,
    ...(revertFileContent ? { revertFileContent } : {}),
    sessionId,
    token,
  });

  /** 行级审查评论：列表随面板/revision 拉取，增删改本地回写。 */
  const reviewComments = useReviewComments({
    enabled: active && capabilities.reviewComments && activeSection === 'files',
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
    if (state.kind !== 'ready') {
      return new Map<string, ReviewCommentFileContent>();
    }
    const allGroups = groupReviewPanelFiles(selectReviewPanelFiles(state.projection, 'all'));
    return new Map<string, ReviewCommentFileContent>(
      allGroups.map((group) => [
        group.file,
        { afterText: group.merged.after ?? '', beforeText: group.merged.before ?? '' },
      ]),
    );
  }, [state]);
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
    activeSection === 'artifacts'
      ? formatReviewPanelArtifactsStatus(artifacts.artifactsState)
      : state.kind === 'ready'
        ? formatReviewPanelGroupStatus(groups)
        : formatReviewPanelStatus(state, changeScope);
  const actionableCount = selectReviewPanelPendingGroups(groups).length;

  function requestComment(target: ReviewPanelCommentTarget): void {
    if (!capabilities.reviewComments) {
      return;
    }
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
    if (!capabilities.sendComments) {
      return;
    }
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
    files: state.kind === 'ready' ? groups.length : null,
  };
  const sectionOptions = capabilities.artifacts
    ? REVIEW_PANEL_SECTION_OPTIONS
    : REVIEW_PANEL_SECTION_OPTIONS.filter((option) => option.value === 'files');
  const sectionSwitcher =
    sectionOptions.length > 1 ? (
      <div role="group" aria-label="审查分区" className="review-panel-header__segmented-group">
        {sectionOptions.map((option) => {
          const activeOption = activeSection === option.value;
          const className = activeOption
            ? 'review-panel-header__segmented-button review-panel-header__segmented-button--active'
            : 'review-panel-header__segmented-button';

          return (
            <button
              key={option.value}
              aria-pressed={activeOption}
              className={className}
              onClick={() => setReviewSection(option.value)}
              type="button"
            >
              {formatReviewPanelSectionLabel(option.label, sectionCounts[option.value])}
            </button>
          );
        })}
      </div>
    ) : undefined;
  const headerOnClose = capabilities.close ? onClose : undefined;

  return (
    <>
      <ReviewPanelHeader
        bulkActionableCount={canDecide ? actionableCount : 0}
        bulkPending={canDecide ? actions.bulkPending : null}
        changeScope={changeScope}
        onAcceptAll={canDecide ? actions.acceptAll : noop}
        onChangeScope={onChangeScope}
        onRejectAll={canDecide ? actions.rejectAll : noop}
        sectionSwitcher={sectionSwitcher}
        showDiffControls={activeSection === 'files'}
        status={status}
        {...(headerOnClose !== undefined ? { onClose: headerOnClose } : {})}
      />
      <div className="fusion-side-panel__review-body">
        {activeSection === 'artifacts' ? (
          <ReviewPanelArtifactSection
            artifactsState={artifacts.artifactsState}
            onReload={artifacts.reload}
            onSelectArtifact={artifacts.selectArtifact}
            preview={artifacts.preview}
            selectedArtifact={artifacts.selectedArtifact}
            sessionId={sessionId}
          />
        ) : state.kind === 'ready' ? (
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
                actionsDisabled={reviewBusy || !canDecide}
                changeScope={changeScope}
                groups={groups}
                isGroupPending={actions.isGroupPending}
                onAcceptGroup={actions.acceptGroup}
                onRejectGroup={actions.rejectGroup}
                onSelectFilePath={setSelectedFilePath}
                readOnly={!canDecide}
                selectedFile={selectedGroup?.merged ?? null}
              />
              <ReviewPanelDiffPreview
                busy={reviewBusy}
                canAccept={
                  canDecide && selectedActionState !== null && !selectedActionState.acceptDisabled
                }
                canReject={
                  canDecide && selectedActionState !== null && !selectedActionState.rejectDisabled
                }
                diffViewMode={diffViewMode}
                fileGroups={groups}
                lineComments={
                  capabilities.reviewComments && selectedGroup !== null && commentRequestId !== null
                    ? {
                        counts: selectedFileCommentCounts,
                        disabled: reviewBusy,
                        onRequestComment: requestComment,
                      }
                    : undefined
                }
                onAccept={
                  canDecide
                    ? () => {
                        if (selectedGroup !== null) {
                          actions.acceptGroup(selectedGroup);
                        }
                      }
                    : noop
                }
                onChangeViewMode={onChangeViewMode}
                onReject={
                  canDecide
                    ? () => {
                        if (selectedGroup !== null) {
                          actions.rejectGroup(selectedGroup);
                        }
                      }
                    : noop
                }
                onRevertBlock={capabilities.revertBlock ? blockRevert.revertBlock : undefined}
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
            {capabilities.reviewComments ? (
              <ReviewPanelCommentList
                busy={reviewComments.mutating || sendingComments}
                canSend={capabilities.sendComments}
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
            ) : null}
          </>
        ) : (
          <ReviewPanelEmptyState>
            {state.kind === 'loading' ? '正在加载文件变更...' : state.message}
          </ReviewPanelEmptyState>
        )}
      </div>
      {capabilities.reviewComments && commentTarget !== null && selectedGroup !== null ? (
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
