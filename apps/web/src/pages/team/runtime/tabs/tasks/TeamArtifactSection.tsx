import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import type {
  HandoffRecord,
  PendingPermissionRequest,
  SessionFileChangesSummary,
  SharedSessionDetailRecord,
  SharedSessionSummaryRecord,
} from '@openAwork/web-client';
import { useTeamRuntimeReferenceViewData } from '../../data/team-runtime-reference-data.js';
import {
  buildTeamTabFailureItems,
  mergeTeamTabFailureHandoffs,
  type TeamTabFailureItem,
} from '../../data/team-tab-failure.js';
import {
  resolveMatchedSharedSessionDetail,
  resolveMatchedSharedSummary,
} from '../../data/team-runtime-shared-context.js';
import {
  findLatestAssistantMessage,
  formatSnapshotScopeKind,
  formatWorkspaceLabel,
  getSharedSessionStateLabel,
} from '../../data/team-runtime-model.js';
import {
  useClarificationStore,
  useLayerStore,
  type HandoffEntry,
} from '../../../../../stores/team/team-events.js';
import { resolveSupersededClarificationIds } from '../../../../../stores/team/clarification-identity.js';
import { useReviewDisposition } from '../../hooks/use-review-disposition.js';
import { useSessionHandoffs } from '../../hooks/use-session-handoffs.js';
import { FailureFlowIndicator } from '../../shell/controls/FailureFlowIndicator.js';
import { TabContainer, TabSection } from '../TabContainer.js';
import { EmptyState } from '../../shared/content-kit/EmptyState.js';
import { ArtifactChainWizard } from './ArtifactChainWizard.js';
import { ClarificationsPanel } from './ClarificationsPanel.js';
import { parseConstitutionCheck, readConstitutionWarnings } from './constitution-check.js';
import {
  formatDispatchStats,
  formatOrchestrationDepth,
  readDispatchStats,
  readOrchestrationDepth,
} from './orchestration-summary.js';
import { DispatchPackageView } from './DispatchPackageView.js';
import { ReviewReportView } from './ReviewReportView.js';
import { SessionTreeView } from './SessionTreeView.js';
import { RunningHandoffCancelList } from './RunningHandoffCancelList.js';
import { TeamTabFailureSummary } from './TeamTabFailureSummary.js';
import { useTeamArtifactData } from './use-team-artifact-data.js';
import { ArtifactPreview } from './ArtifactPreview.js';
import {
  extractReviewReport,
  parseDispatchPackage,
  resolveTeamArtifactContext,
} from './team-artifact-context.js';

const CONTEXT_CARD_STYLE: CSSProperties = {
  display: 'grid',
  gap: 8,
  padding: '10px 12px',
  borderRadius: 12,
  border: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)',
  background: 'color-mix(in srgb, var(--accent) 8%, var(--bg-overlay))',
};

const CONTEXT_META_ROW_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 8,
};

const CONTEXT_BADGE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 8px',
  borderRadius: 999,
  background: 'color-mix(in srgb, var(--bg-overlay) 84%, var(--bg-base))',
  color: 'var(--fg-default)',
  fontSize: 10,
  fontWeight: 700,
};

const ACTION_BTN_STYLE: CSSProperties = {
  padding: '4px 10px',
  borderRadius: 6,
  border: '1px solid color-mix(in srgb, var(--border-default) 50%, transparent)',
  background: 'transparent',
  color: 'var(--fg-default)',
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
};

const PRIMARY_ACTION_BTN_STYLE: CSSProperties = {
  ...ACTION_BTN_STYLE,
  border: '1px solid color-mix(in srgb, var(--accent) 40%, transparent)',
  background: 'color-mix(in srgb, var(--accent) 10%, transparent)',
  color: 'var(--accent)',
};

const ERROR_BANNER_STYLE: CSSProperties = {
  padding: '8px 12px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--danger) 32%, transparent)',
  background: 'color-mix(in srgb, var(--danger) 8%, var(--bg-overlay))',
  color: 'var(--danger)',
  fontSize: 12,
};

const SHARED_SUMMARY_GRID_STYLE: CSSProperties = {
  display: 'grid',
  gap: 10,
  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
};

const SHARED_SUMMARY_CARD_STYLE: CSSProperties = {
  display: 'grid',
  gap: 4,
  padding: '10px 12px',
  borderRadius: 10,
  border: '1px solid color-mix(in srgb, var(--border-default) 48%, transparent)',
  background: 'color-mix(in srgb, var(--bg-overlay) 78%, var(--bg-base))',
};

const SHARED_EMPTY_NOTE_STYLE: CSSProperties = {
  padding: '10px 12px',
  borderRadius: 8,
  border: '1px dashed color-mix(in srgb, var(--border-default) 54%, transparent)',
  color: 'var(--fg-muted)',
  fontSize: 12,
  lineHeight: 1.6,
};

const SHARED_LIST_STYLE: CSSProperties = {
  display: 'grid',
  gap: 8,
};

const SHARED_LIST_ITEM_STYLE: CSSProperties = {
  display: 'grid',
  gap: 5,
  padding: '10px 12px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--border-default) 45%, transparent)',
  background: 'color-mix(in srgb, var(--bg-overlay) 72%, var(--bg-base))',
};

const SHARED_SOURCE_BADGES_STYLE: CSSProperties = {
  display: 'flex',
  gap: 6,
  flexWrap: 'wrap',
};

const SHARED_SOURCE_BADGE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '2px 8px',
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 700,
  color: 'var(--fg-default)',
  border: '1px solid color-mix(in srgb, var(--border-default) 55%, transparent)',
  background: 'color-mix(in srgb, var(--bg-overlay) 80%, var(--bg-base))',
};

type WizardStep = 'spec_draft' | 'clarifying' | 'plan_ready' | 'tasks_ready';

/** 未传入实时 scoped handoff 快照时的稳定空引用。 */
const EMPTY_SCOPED_HANDOFFS: readonly HandoffEntry[] = [];

interface TeamArtifactSectionProps {
  focusHandoffId?: string | null;
  onClearFocus?: () => void;
  selectedTeamId: string;
  /** 全量 handoff（用于运行中任务取消列表）。 */
  handoffs?: Map<string, HandoffEntry>;
  /** 当前会话作用域内的实时 handoff 快照（用于失败摘要，避免空态无信息）。 */
  scopedHandoffs?: readonly HandoffEntry[];
  onCancelHandoff?: (handoffId: string) => void;
}

function buildWizardStep(input: {
  hasPlan: boolean;
  hasSpec: boolean;
  hasTasks: boolean;
  pendingClarificationCount: number;
}): WizardStep {
  if (input.hasTasks) {
    return 'tasks_ready';
  }
  if (input.hasPlan) {
    return 'plan_ready';
  }
  if (input.hasSpec && input.pendingClarificationCount > 0) {
    return 'clarifying';
  }
  return 'spec_draft';
}

function mergeHandoffRecords(groups: HandoffRecord[][]): HandoffRecord[] {
  const records = new Map<string, HandoffRecord>();
  for (const group of groups) {
    for (const record of group) {
      records.set(record.id, record);
    }
  }
  return Array.from(records.values());
}

function formatShortTimestamp(value: string | undefined): string {
  if (!value) {
    return '未记录';
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return parsed.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatPermissionRiskLabel(riskLevel: PendingPermissionRequest['riskLevel']): string {
  if (riskLevel === 'high') {
    return '高风险';
  }
  if (riskLevel === 'medium') {
    return '中风险';
  }
  return '低风险';
}

function SharedSessionArtifactView({
  selectedTeamId,
  sharedSession,
  sharedSessionLoading,
  sharedSummary,
}: {
  selectedTeamId: string;
  sharedSession: SharedSessionDetailRecord | null;
  sharedSessionLoading: boolean;
  sharedSummary: SharedSessionSummaryRecord | null;
}) {
  const effectiveSummary = sharedSession?.share ?? sharedSummary;
  const latestAssistantOutput = findLatestAssistantMessage(sharedSession);
  const fileChangesSummary = sharedSession?.session.fileChangesSummary;
  const pendingPermissions = sharedSession?.pendingPermissions ?? [];
  const pendingQuestions = sharedSession?.pendingQuestions ?? [];
  const sessionTitle =
    effectiveSummary?.title?.trim() || effectiveSummary?.sessionId || selectedTeamId;

  return (
    <TabContainer
      title="任务与产物"
      subtitle="共享会话没有本地规划 / 管控 handoff 树，这里直接展示共享输出、协作待处理项和变更快照。"
      scroll={false}
    >
      <div data-testid="shared-artifact-view" style={{ display: 'grid', gap: 12 }}>
        <TabSection title="共享上下文" hint="当前选中的是共享会话。">
          <div style={SHARED_SUMMARY_GRID_STYLE}>
            <div style={SHARED_SUMMARY_CARD_STYLE}>
              <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>共享会话</span>
              <strong style={{ fontSize: 14, color: 'var(--fg-strong)' }}>{sessionTitle}</strong>
            </div>
            <div style={SHARED_SUMMARY_CARD_STYLE}>
              <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>状态</span>
              <strong style={{ fontSize: 14, color: 'var(--fg-strong)' }}>
                {effectiveSummary
                  ? getSharedSessionStateLabel(effectiveSummary.stateStatus)
                  : '待同步'}
              </strong>
            </div>
            <div style={SHARED_SUMMARY_CARD_STYLE}>
              <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>共享者</span>
              <strong style={{ fontSize: 14, color: 'var(--fg-strong)' }}>
                {effectiveSummary?.sharedByEmail ?? '待同步'}
              </strong>
            </div>
            <div style={SHARED_SUMMARY_CARD_STYLE}>
              <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>权限</span>
              <strong style={{ fontSize: 14, color: 'var(--fg-strong)' }}>
                {effectiveSummary?.permission === 'operate'
                  ? '可操作'
                  : effectiveSummary?.permission === 'comment'
                    ? '评论'
                    : effectiveSummary?.permission === 'view'
                      ? '只读'
                      : '待同步'}
              </strong>
            </div>
            <div style={SHARED_SUMMARY_CARD_STYLE}>
              <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>工作区</span>
              <strong style={{ fontSize: 14, color: 'var(--fg-strong)' }}>
                {formatWorkspaceLabel(effectiveSummary?.workspacePath)}
              </strong>
            </div>
            <div style={SHARED_SUMMARY_CARD_STYLE}>
              <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>协作态</span>
              <strong style={{ fontSize: 14, color: 'var(--fg-strong)' }}>
                评论 {sharedSession?.comments.length ?? 0} · 在线{' '}
                {sharedSession?.presence.length ?? 0}
              </strong>
            </div>
          </div>
        </TabSection>

        <TabSection
          title="最新助手输出"
          hint={
            sharedSession
              ? `消息 ${sharedSession.session.messages?.length ?? 0} 条`
              : '等待共享详情同步'
          }
        >
          {sharedSessionLoading ? (
            <div style={SHARED_EMPTY_NOTE_STYLE}>正在同步共享会话详情…</div>
          ) : latestAssistantOutput ? (
            <div data-testid="shared-artifact-output">
              <ArtifactPreview
                title="共享输出摘要"
                content={latestAssistantOutput}
                phase="shared"
              />
            </div>
          ) : (
            <div style={SHARED_EMPTY_NOTE_STYLE}>
              {sharedSession
                ? '当前共享会话还没有可展示的助手文本输出。'
                : '共享摘要已加载，但详细消息尚未同步到本地。'}
            </div>
          )}
        </TabSection>

        <TabSection title="协作待处理项" hint="这些请求会同步出现在评审和共享治理视图。">
          <div
            style={{
              display: 'grid',
              gap: 12,
              gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
            }}
          >
            <section style={SHARED_LIST_STYLE}>
              <strong style={{ fontSize: 12, color: 'var(--fg-strong)' }}>
                待审批权限 {pendingPermissions.length}
              </strong>
              {pendingPermissions.length > 0 ? (
                pendingPermissions.map((request) => (
                  <div key={request.requestId} style={SHARED_LIST_ITEM_STYLE}>
                    <strong style={{ fontSize: 12, color: 'var(--fg-strong)' }}>
                      {request.previewAction ?? request.toolName}
                    </strong>
                    <span style={{ fontSize: 11, color: 'var(--fg-default)' }}>
                      {request.scope} · {formatPermissionRiskLabel(request.riskLevel)}
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
                      {request.reason}
                    </span>
                    <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
                      创建于 {formatShortTimestamp(request.createdAt)}
                    </span>
                  </div>
                ))
              ) : (
                <div style={SHARED_EMPTY_NOTE_STYLE}>当前没有待处理的权限申请。</div>
              )}
            </section>

            <section style={SHARED_LIST_STYLE}>
              <strong style={{ fontSize: 12, color: 'var(--fg-strong)' }}>
                待回答问题 {pendingQuestions.length}
              </strong>
              {pendingQuestions.length > 0 ? (
                pendingQuestions.map((request) => (
                  <div key={request.requestId} style={SHARED_LIST_ITEM_STYLE}>
                    <strong style={{ fontSize: 12, color: 'var(--fg-strong)' }}>
                      {request.title}
                    </strong>
                    <span style={{ fontSize: 11, color: 'var(--fg-default)' }}>
                      {request.toolName} · {request.questions.length} 个问题
                    </span>
                    <div style={{ display: 'grid', gap: 4 }}>
                      {request.questions.map((question, index) => (
                        <span
                          key={`${request.requestId}-${index}`}
                          style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6 }}
                        >
                          {question.header}：{question.question}
                        </span>
                      ))}
                    </div>
                    <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
                      创建于 {formatShortTimestamp(request.createdAt)}
                    </span>
                  </div>
                ))
              ) : (
                <div style={SHARED_EMPTY_NOTE_STYLE}>当前没有待回答的问题请求。</div>
              )}
            </section>
          </div>
        </TabSection>

        <TabSection title="变更快照" hint="基于共享会话同步过来的文件变更摘要。">
          {fileChangesSummary ? (
            <div style={{ display: 'grid', gap: 10 }}>
              <div style={SHARED_SUMMARY_GRID_STYLE}>
                {buildSharedChangeMetricCards(fileChangesSummary).map((item) => (
                  <div key={item.label} style={SHARED_SUMMARY_CARD_STYLE}>
                    <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>{item.label}</span>
                    <strong style={{ fontSize: 14, color: 'var(--fg-strong)' }}>
                      {item.value}
                    </strong>
                    <span style={{ fontSize: 10, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
                      {item.hint}
                    </span>
                  </div>
                ))}
              </div>
              {fileChangesSummary.sourceKinds.length > 0 ? (
                <div style={SHARED_SOURCE_BADGES_STYLE}>
                  {fileChangesSummary.sourceKinds.map((sourceKind) => (
                    <span key={sourceKind} style={SHARED_SOURCE_BADGE_STYLE}>
                      {sourceKind}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <div style={SHARED_EMPTY_NOTE_STYLE}>当前共享会话还没有同步到文件变更快照。</div>
          )}
        </TabSection>
      </div>
    </TabContainer>
  );
}

function buildSharedChangeMetricCards(fileChangesSummary: SessionFileChangesSummary) {
  return [
    {
      label: '变更文件',
      value: fileChangesSummary.totalFileDiffs,
      hint: '本次共享运行累计同步的文件 diff 数量',
    },
    {
      label: '快照数',
      value: fileChangesSummary.snapshotCount,
      hint: '当前共享运行已经保存的快照数量',
    },
    {
      label: '最近快照',
      value: formatShortTimestamp(fileChangesSummary.latestSnapshotAt),
      hint: formatSnapshotScopeKind(fileChangesSummary.latestSnapshotScopeKind),
    },
  ];
}

/**
 * 重试 handoff 的统一包装：置 busy → try → finally 清 busy（**无 catch**：异常上抛）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持「无 catch 的 try」与 finally 子句，本组件
 * 这处 try 会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runRetryHandoffOnce(ctx: {
  setBusy: (handoffId: string | null) => void;
  handoffId: string;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setBusy(ctx.handoffId);
  try {
    await ctx.run();
  } finally {
    ctx.setBusy(null);
  }
}

export function TeamArtifactSection({
  focusHandoffId = null,
  onClearFocus,
  selectedTeamId,
  handoffs,
  scopedHandoffs = EMPTY_SCOPED_HANDOFFS,
  onCancelHandoff,
}: TeamArtifactSectionProps) {
  const nodes = useLayerStore((state) => state.nodes);
  const clarificationItems = useClarificationStore((state) => state.items);
  const {
    activeSharedSession,
    runRuntimeAlertRemediation,
    selectedSharedSession,
    sharedSessionLoading,
    sharedSessions,
    workspaceGroups = [],
  } = useTeamRuntimeReferenceViewData();
  const selectedTeamRecord = useMemo(
    () =>
      workspaceGroups
        .flatMap((group) => group.sessions)
        .find((session) => session.id === selectedTeamId) ?? null,
    [selectedTeamId, workspaceGroups],
  );
  const isSharedSessionSelected = useMemo(
    () =>
      selectedTeamRecord?.isSharedSession === true ||
      sharedSessions.some((session) => session.sessionId === selectedTeamId),
    [selectedTeamRecord, selectedTeamId, sharedSessions],
  );
  const selectedSharedSummary = useMemo(
    () =>
      resolveMatchedSharedSummary({
        selectedTeamId,
        activeSharedSession,
        selectedSharedSession,
        sharedSessions,
      }),
    [activeSharedSession, selectedSharedSession, selectedTeamId, sharedSessions],
  );
  const matchedSharedSession = useMemo(
    () =>
      resolveMatchedSharedSessionDetail({
        selectedTeamId,
        activeSharedSession,
        selectedSharedSession,
      }),
    [activeSharedSession, selectedSharedSession, selectedTeamId],
  );
  const selectedSessionRoleLayer = selectedTeamId
    ? isSharedSessionSelected
      ? null
      : (nodes.get(selectedTeamId)?.roleLayer ?? null)
    : null;
  const selectedSessionHandoffs = useSessionHandoffs(
    isSharedSessionSelected ? null : selectedTeamId || null,
  );

  const initialContext = useMemo(
    () =>
      resolveTeamArtifactContext({
        focusHandoffId,
        handoffs: selectedSessionHandoffs.handoffs,
        selectedSessionId: selectedTeamId || null,
        selectedSessionRoleLayer,
      }),
    [focusHandoffId, selectedSessionHandoffs.handoffs, selectedSessionRoleLayer, selectedTeamId],
  );

  const pm1DetailSessionId =
    initialContext.pm1ArtifactSessionId && initialContext.pm1ArtifactSessionId !== selectedTeamId
      ? initialContext.pm1ArtifactSessionId
      : null;
  const pm1SessionHandoffs = useSessionHandoffs(pm1DetailSessionId);

  const upstreamCombinedHandoffs = useMemo(
    () => mergeHandoffRecords([selectedSessionHandoffs.handoffs, pm1SessionHandoffs.handoffs]),
    [pm1SessionHandoffs.handoffs, selectedSessionHandoffs.handoffs],
  );

  const intermediateContext = useMemo(
    () =>
      resolveTeamArtifactContext({
        focusHandoffId,
        handoffs: upstreamCombinedHandoffs,
        selectedSessionId: selectedTeamId || null,
        selectedSessionRoleLayer,
      }),
    [focusHandoffId, selectedSessionRoleLayer, selectedTeamId, upstreamCombinedHandoffs],
  );

  const pm2DetailSessionId =
    intermediateContext.pm2ArtifactSessionId &&
    intermediateContext.pm2ArtifactSessionId !== selectedTeamId &&
    intermediateContext.pm2ArtifactSessionId !== pm1DetailSessionId
      ? intermediateContext.pm2ArtifactSessionId
      : null;
  const pm2SessionHandoffs = useSessionHandoffs(pm2DetailSessionId);

  const combinedHandoffs = useMemo(
    () =>
      mergeHandoffRecords([
        selectedSessionHandoffs.handoffs,
        pm1SessionHandoffs.handoffs,
        pm2SessionHandoffs.handoffs,
      ]),
    [pm1SessionHandoffs.handoffs, pm2SessionHandoffs.handoffs, selectedSessionHandoffs.handoffs],
  );

  const artifactContext = useMemo(
    () =>
      resolveTeamArtifactContext({
        focusHandoffId,
        handoffs: combinedHandoffs,
        selectedSessionId: selectedTeamId || null,
        selectedSessionRoleLayer,
      }),
    [combinedHandoffs, focusHandoffId, selectedSessionRoleLayer, selectedTeamId],
  );

  // 失败摘要同时吃实时 store 快照与 REST 拉到的 handoff 链：规划阶段就失败时
  // 没有任何产物，但 failed handoff 必须在这里可见，不能只剩「当前还没有可读产物」。
  const failureHandoffs = useMemo(
    () => mergeTeamTabFailureHandoffs(scopedHandoffs, combinedHandoffs),
    [combinedHandoffs, scopedHandoffs],
  );
  const failureItemCount = useMemo(
    () =>
      buildTeamTabFailureItems({
        handoffs: failureHandoffs,
        taskFailedCount: selectedTeamRecord?.taskFailed ?? 0,
      }).length,
    [failureHandoffs, selectedTeamRecord?.taskFailed],
  );

  const reviewSessionId = artifactContext.pm2ArtifactSessionId ?? selectedTeamId;

  const [wizardStep, setWizardStep] = useState<WizardStep>('spec_draft');
  const reviewReportFromHandoffs = useMemo(
    () => extractReviewReport(combinedHandoffs, focusHandoffId),
    [combinedHandoffs, focusHandoffId],
  );
  const {
    artifactError,
    artifactLoading,
    planArtifact,
    refreshArtifacts,
    reviewArtifact,
    specArtifact,
    tasksArtifact,
  } = useTeamArtifactData({
    pm1ArtifactSessionId: isSharedSessionSelected ? null : artifactContext.pm1ArtifactSessionId,
    pm2ArtifactSessionId: isSharedSessionSelected ? null : artifactContext.pm2ArtifactSessionId,
    preferredReviewArtifactId: reviewReportFromHandoffs.reviewArtifactId,
  });

  const supersededClarificationIds = useMemo(
    () => resolveSupersededClarificationIds(clarificationItems),
    [clarificationItems],
  );

  useEffect(() => {
    const nextStep = buildWizardStep({
      hasPlan: Boolean(planArtifact?.content),
      hasSpec: Boolean(specArtifact?.content),
      hasTasks: Boolean(tasksArtifact?.content),
      pendingClarificationCount: clarificationItems.filter(
        (item) =>
          item.status === 'pending' &&
          !supersededClarificationIds.has(item.id) &&
          item.sessionId === artifactContext.pm1ArtifactSessionId,
      ).length,
    });
    setWizardStep(nextStep);
  }, [
    artifactContext.pm1ArtifactSessionId,
    clarificationItems,
    planArtifact?.content,
    specArtifact?.content,
    supersededClarificationIds,
    tasksArtifact?.content,
  ]);

  const runtimeLoading =
    selectedSessionHandoffs.loading || pm1SessionHandoffs.loading || pm2SessionHandoffs.loading;
  const runtimeError =
    selectedSessionHandoffs.error ?? pm1SessionHandoffs.error ?? pm2SessionHandoffs.error;
  const disposition = useReviewDisposition(
    isSharedSessionSelected ? null : reviewSessionId,
    focusHandoffId,
  );
  const [retryBusyHandoffId, setRetryBusyHandoffId] = useState<string | null>(null);

  const pendingClarifications = useMemo(
    () =>
      clarificationItems
        .filter(
          (item) =>
            item.status === 'pending' &&
            !supersededClarificationIds.has(item.id) &&
            item.sessionId === artifactContext.pm1ArtifactSessionId,
        )
        .map((item) => ({
          id: item.id,
          question: item.question,
        })),
    [artifactContext.pm1ArtifactSessionId, clarificationItems, supersededClarificationIds],
  );
  // ClarificationsPanel 无数据时直接 return null；外层 TabSection 的标题仍会留下一个
  // 空段落。提前算一遍同一过滤条件，空的时候给一行说明，避免看起来像渲染丢了。
  const clarificationFilterSessionId = artifactContext.pm1ArtifactSessionId ?? selectedTeamId;
  const hasVisibleClarifications = clarificationItems.some(
    (item) => !clarificationFilterSessionId || item.sessionId === clarificationFilterSessionId,
  );
  const retryFocusedHandoff = async (handoffId: string) => {
    // try/finally 下沉到模块级 `runRetryHandoffOnce`（见其注释）。
    await runRetryHandoffOnce({
      setBusy: setRetryBusyHandoffId,
      handoffId,
      run: async () => {
        await runRuntimeAlertRemediation('handoff-failure', {
          handoffId,
          ...(reviewSessionId ? { sessionId: reviewSessionId } : {}),
        });
      },
    });
  };
  const retrySummaryHandoff = async (item: TeamTabFailureItem) => {
    if (!item.handoffId) {
      return;
    }
    const sessionId = selectedTeamId || reviewSessionId || item.sessionId || null;
    await runRuntimeAlertRemediation('handoff-failure', {
      handoffId: item.handoffId,
      ...(sessionId ? { sessionId } : {}),
    });
    selectedSessionHandoffs.refresh();
    pm1SessionHandoffs.refresh();
    pm2SessionHandoffs.refresh();
    refreshArtifacts();
  };
  const constitutionWarnings = useMemo(() => {
    const pm1ResultWarnings = combinedHandoffs
      .filter((record) => record.toRoleLayer === 'pm1')
      .sort((left, right) =>
        (right.completedAt ?? right.updatedAt).localeCompare(left.completedAt ?? left.updatedAt),
      )
      .flatMap((record) => readConstitutionWarnings(record.resultJson))
      .filter((warning) => warning.status !== 'pass');

    if (pm1ResultWarnings.length > 0) {
      return pm1ResultWarnings;
    }

    return planArtifact?.content
      ? parseConstitutionCheck(planArtifact.content).filter((warning) => warning.status !== 'pass')
      : [];
    // 依赖写 `planArtifact` 而不是 `planArtifact?.content`：编译器推断的是前者
    // （"Inferred less specific property than source"，见 apps/web/AGENTS.md ②）。
  }, [combinedHandoffs, planArtifact]);

  const dispatchPackages = useMemo(() => {
    if (!artifactContext.pm2ArtifactSessionId) {
      return [];
    }
    return combinedHandoffs
      .filter(
        (record) =>
          record.fromSessionId === artifactContext.pm2ArtifactSessionId &&
          (record.toRoleLayer === 'executor' ||
            record.toRoleLayer === 'tester' ||
            record.toRoleLayer === 'reviewer'),
      )
      .sort((left, right) => {
        if (left.id === focusHandoffId) {
          return -1;
        }
        if (right.id === focusHandoffId) {
          return 1;
        }
        return (right.completedAt ?? right.updatedAt).localeCompare(
          left.completedAt ?? left.updatedAt,
        );
      })
      .map((record) => {
        const dispatch = parseDispatchPackage(record);
        if (!dispatch) {
          return null;
        }
        return {
          handoff: record,
          dispatch,
        };
      })
      .filter(
        (
          entry,
        ): entry is {
          handoff: HandoffRecord;
          dispatch: NonNullable<ReturnType<typeof parseDispatchPackage>>;
        } => entry !== null,
      );
  }, [artifactContext.pm2ArtifactSessionId, combinedHandoffs, focusHandoffId]);

  const reviewReport = useMemo(
    () =>
      reviewReportFromHandoffs.markdown
        ? reviewReportFromHandoffs
        : {
            markdown: reviewArtifact?.content ?? null,
            overallVerdict: reviewReportFromHandoffs.overallVerdict,
            specReviewPassed: reviewReportFromHandoffs.specReviewPassed,
            qualityReviewPassed: reviewReportFromHandoffs.qualityReviewPassed,
          },
    [reviewArtifact?.content, reviewReportFromHandoffs],
  );

  // T-18：把后端已落库的「本次编排深度」与「派发/截断统计」暴露到面板。
  // 深度取自 reception→pm1 的 payload，统计取自 PM2 的 resultJson；
  // 两者都可能缺失（旧任务），缺失时返回 null 让 UI 整块跳过。
  const orchestrationVisibility = useMemo(() => {
    // 优先取「当前聚焦的 handoff」自身的记录：链里可能有多次派发，只按最新取会把
    // 别的任务的深度/统计显示成当前任务的。取不到再回退到最新一条，并在文案里
    // 标注来源 handoff，避免误归属。
    const depthEntries = combinedHandoffs
      .filter((record) => record.fromRoleLayer === 'reception' && record.toRoleLayer === 'pm1')
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map((record) => ({ depth: readOrchestrationDepth(record.payload), handoffId: record.id }))
      .filter((entry) => entry.depth !== null);
    const depthEntry =
      depthEntries.find((entry) => entry.handoffId === focusHandoffId) ??
      depthEntries.at(0) ??
      null;

    const statsEntries = combinedHandoffs
      .map((record) => ({
        stats: readDispatchStats(record.resultJson),
        handoffId: record.id,
        updatedAt: record.updatedAt,
      }))
      .filter((entry) => entry.stats !== null)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    const statsEntry =
      statsEntries.find((entry) => entry.handoffId === focusHandoffId) ??
      statsEntries.at(0) ??
      null;

    return {
      depth: depthEntry?.depth ?? null,
      depthSourceId: depthEntry?.handoffId ?? null,
      stats: statsEntry?.stats ?? null,
      statsSourceId: statsEntry?.handoffId ?? null,
    };
  }, [combinedHandoffs, focusHandoffId]);

  /**
   * 只在「有聚焦、且数据来自别的 handoff」时标注来源。
   * 没有聚焦时整条产物链就是当前上下文，加标注只会变成噪音。
   */
  const describeSource = (sourceId: string | null): string =>
    focusHandoffId && sourceId && sourceId !== focusHandoffId
      ? `（来自 handoff #${sourceId.slice(0, 8)}）`
      : '';

  const hasAnyContent =
    Boolean(specArtifact?.content) ||
    Boolean(planArtifact?.content) ||
    Boolean(tasksArtifact?.content) ||
    dispatchPackages.length > 0 ||
    Boolean(reviewReport.markdown) ||
    pendingClarifications.length > 0 ||
    nodes.size > 0;

  if (!selectedTeamId) {
    return (
      <TabContainer
        title="任务与产物"
        subtitle="按当前会话和 handoff 上下文查看任务、派发与规划 / 管控层的产物。"
        scroll={false}
      >
        <EmptyState
          emoji="🧱"
          title="先选择一个团队会话"
          description="左侧选中会话后，这里会自动拼接 spec / plan / tasks / review 和 dispatch 上下文。"
          action={
            <span style={{ color: 'var(--fg-muted)', fontSize: 12 }}>
              选中会话后可继续查看待澄清、派发包和评审报告。
            </span>
          }
        />
      </TabContainer>
    );
  }

  if (isSharedSessionSelected) {
    return (
      <SharedSessionArtifactView
        selectedTeamId={selectedTeamId}
        sharedSession={matchedSharedSession}
        sharedSessionLoading={sharedSessionLoading}
        sharedSummary={selectedSharedSummary}
      />
    );
  }

  return (
    <TabContainer
      title="任务与产物"
      subtitle="会话树 / 待澄清 / 任务派发 / 产物链一体化：优先绑定当前会话与聚焦 handoff。"
      scroll={false}
      actions={
        <button
          type="button"
          onClick={() => {
            selectedSessionHandoffs.refresh();
            pm1SessionHandoffs.refresh();
            pm2SessionHandoffs.refresh();
            refreshArtifacts();
          }}
          style={ACTION_BTN_STYLE}
        >
          {runtimeLoading || artifactLoading ? '加载中…' : '刷新'}
        </button>
      }
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        {focusHandoffId && artifactContext.focusHandoff ? (
          <section style={CONTEXT_CARD_STYLE}>
            <strong style={{ color: 'var(--accent)', fontSize: 13 }}>
              已定位到 Handoff #{focusHandoffId.slice(0, 8)}
            </strong>
            <span style={{ color: 'var(--fg-strong)', fontSize: 12, fontWeight: 700 }}>
              {artifactContext.focusHandoff.fromRoleLayer} →{' '}
              {artifactContext.focusHandoff.toRoleLayer} · {artifactContext.focusHandoff.state}
            </span>
            <div style={CONTEXT_META_ROW_STYLE}>
              {artifactContext.pm1ArtifactSessionId ? (
                <span style={CONTEXT_BADGE_STYLE}>
                  规划层会话 #{artifactContext.pm1ArtifactSessionId.slice(0, 8)}
                </span>
              ) : null}
              {artifactContext.pm2ArtifactSessionId ? (
                <span style={CONTEXT_BADGE_STYLE}>
                  管控层会话 #{artifactContext.pm2ArtifactSessionId.slice(0, 8)}
                </span>
              ) : null}
              {artifactContext.pm2Handoff ? (
                <span style={CONTEXT_BADGE_STYLE}>
                  管控层 Handoff #{artifactContext.pm2Handoff.id.slice(0, 8)}
                </span>
              ) : null}
            </div>
            {artifactContext.focusHandoff.failureReason ? (
              <span style={{ color: 'var(--fg-muted)', fontSize: 11, lineHeight: 1.5 }}>
                {artifactContext.focusHandoff.failureReason}
              </span>
            ) : null}
            {onClearFocus || artifactContext.focusHandoff.recoverableFailure ? (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {onClearFocus ? (
                  <button type="button" onClick={onClearFocus} style={ACTION_BTN_STYLE}>
                    清除定位
                  </button>
                ) : null}
                {artifactContext.focusHandoff.recoverableFailure ? (
                  <button
                    type="button"
                    onClick={() => {
                      void retryFocusedHandoff(artifactContext.focusHandoff!.id);
                    }}
                    style={PRIMARY_ACTION_BTN_STYLE}
                    disabled={retryBusyHandoffId === artifactContext.focusHandoff.id}
                    aria-label={`重试失败 handoff ${artifactContext.focusHandoff.id}`}
                  >
                    {retryBusyHandoffId === artifactContext.focusHandoff.id
                      ? '重试中…'
                      : '重试失败 handoff'}
                  </button>
                ) : null}
              </div>
            ) : null}
          </section>
        ) : null}

        {runtimeError ? (
          <div style={ERROR_BANNER_STYLE}>handoff 上下文加载失败：{runtimeError}</div>
        ) : null}
        {artifactError ? <div style={ERROR_BANNER_STYLE}>{artifactError}</div> : null}

        <TeamTabFailureSummary
          handoffs={failureHandoffs}
          taskFailedCount={selectedTeamRecord?.taskFailed ?? 0}
          onRetryHandoff={retrySummaryHandoff}
        />

        {disposition.action ? (
          <FailureFlowIndicator
            action={disposition.action}
            reason={disposition.reason}
            escalationRound={disposition.escalationRound}
            pm2HandoffId={disposition.pm2HandoffId}
            onActionComplete={(result) => {
              selectedSessionHandoffs.applyPreview(result.handoffs);
              pm1SessionHandoffs.applyPreview(result.handoffs);
              pm2SessionHandoffs.applyPreview(result.handoffs);
              selectedSessionHandoffs.refresh();
              pm1SessionHandoffs.refresh();
              pm2SessionHandoffs.refresh();
              refreshArtifacts();
            }}
          />
        ) : null}

        {orchestrationVisibility.depth || orchestrationVisibility.stats ? (
          <TabSection
            title="编排深度"
            hint="后端记录的本次编排深度与派发上限；被截断的任务会列在这里。"
          >
            <div style={{ display: 'grid', gap: 6, fontSize: 12 }}>
              {orchestrationVisibility.depth ? (
                <span>{`本次按${formatOrchestrationDepth(orchestrationVisibility.depth)}执行${describeSource(orchestrationVisibility.depthSourceId)}`}</span>
              ) : null}
              {orchestrationVisibility.stats ? (
                <span style={{ color: 'var(--fg-muted)' }}>
                  {`派发统计：${formatDispatchStats(orchestrationVisibility.stats)}${describeSource(orchestrationVisibility.statsSourceId)}`}
                </span>
              ) : null}
              {orchestrationVisibility.stats &&
              orchestrationVisibility.stats.undispatched.length > 0 ? (
                <div>
                  <span style={{ color: 'var(--fg-muted)' }}>未派发任务：</span>
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    {orchestrationVisibility.stats.undispatched.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          </TabSection>
        ) : null}

        {nodes.size > 0 ? (
          <TabSection title="会话树" hint="帮助确认当前产物链所处的层级上下文。">
            <SessionTreeView />
          </TabSection>
        ) : null}

        {selectedTeamId ? (
          <TabSection title="待澄清" hint="规划层解析 spec 时产生的澄清问题。">
            {hasVisibleClarifications ? null : (
              <div style={SHARED_EMPTY_NOTE_STYLE}>当前没有待澄清问题。</div>
            )}
            <ClarificationsPanel filterSessionId={clarificationFilterSessionId} />
          </TabSection>
        ) : null}

        {handoffs && onCancelHandoff ? (
          <RunningHandoffCancelList
            focusHandoffId={focusHandoffId}
            handoffs={handoffs}
            onCancel={onCancelHandoff}
            {...(onClearFocus ? { onClearFocus } : {})}
          />
        ) : null}

        {hasAnyContent ? (
          <>
            <TabSection
              title="规划层规划链"
              hint={
                artifactContext.pm1ArtifactSessionId
                  ? `会话 #${artifactContext.pm1ArtifactSessionId.slice(0, 8)}`
                  : '等待规划层会话建立'
              }
            >
              <ArtifactChainWizard
                specContent={specArtifact?.content ?? null}
                planContent={planArtifact?.content ?? null}
                tasksContent={tasksArtifact?.content ?? null}
                clarifications={pendingClarifications}
                constitutionWarnings={constitutionWarnings}
                currentStep={wizardStep}
                onStepChange={setWizardStep}
              />
            </TabSection>

            <TabSection
              title="管控层派发包"
              hint={
                artifactContext.pm2ArtifactSessionId
                  ? `会话 #${artifactContext.pm2ArtifactSessionId.slice(0, 8)}`
                  : '等待管控层接手'
              }
            >
              <DispatchPackageView
                packages={dispatchPackages.map(({ dispatch, handoff }) => ({
                  goal: dispatch.goal ?? `任务 ${handoff.id.slice(0, 8)}`,
                  role: dispatch.role ?? handoff.toRoleLayer,
                  toolsets: dispatch.toolsets ?? [],
                  taskMarkers: {
                    taskId: dispatch.taskMarkers?.taskId ?? handoff.id.slice(0, 8),
                    parallel: dispatch.taskMarkers?.parallel ?? false,
                    story: dispatch.taskMarkers?.story,
                    priority: dispatch.taskMarkers?.priority ?? 'medium',
                  },
                  dependsOn: dispatch.dependsOn ?? [],
                }))}
              />
            </TabSection>

            <TabSection
              title="评审报告"
              hint={
                artifactContext.pm2ArtifactSessionId
                  ? `会话 #${artifactContext.pm2ArtifactSessionId.slice(0, 8)}`
                  : '等待管控层评审完成'
              }
            >
              <ReviewReportView
                reportMarkdown={reviewReport.markdown}
                overallVerdict={reviewReport.overallVerdict}
                specReviewPassed={reviewReport.specReviewPassed}
                qualityReviewPassed={reviewReport.qualityReviewPassed}
              />
            </TabSection>
          </>
        ) : (
          <EmptyState
            emoji={failureItemCount > 0 ? '⚠️' : '🪵'}
            title={failureItemCount > 0 ? '任务失败，暂无可读产物' : '当前还没有可读产物'}
            description={
              failureItemCount > 0
                ? '任务在执行过程中失败，还没有生成 spec / plan / tasks 等产物。先处理上方失败项，或回到对话区回复「继续」让团队按原任务目标续接。'
                : '这通常表示 handoff 仍在早期阶段，或当前聚焦节点还没进入规划 / 管控层的产物生成区。'
            }
            action={
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                <button
                  type="button"
                  onClick={() => {
                    selectedSessionHandoffs.refresh();
                    pm2SessionHandoffs.refresh();
                    refreshArtifacts();
                  }}
                  style={PRIMARY_ACTION_BTN_STYLE}
                >
                  重新拉取上下文
                </button>
                <button
                  type="button"
                  onClick={() => {
                    selectedSessionHandoffs.refresh();
                    pm1SessionHandoffs.refresh();
                    pm2SessionHandoffs.refresh();
                  }}
                  style={ACTION_BTN_STYLE}
                >
                  刷新 handoff 链
                </button>
              </div>
            }
          />
        )}
      </div>
    </TabContainer>
  );
}
