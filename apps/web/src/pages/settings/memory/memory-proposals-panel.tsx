import type { CSSProperties } from 'react';
import { useMemo, useState } from 'react';
import type {
  DecideProposalInput,
  MemoryProposal,
  MemoryProposalPayload,
  MemoryProposalRelation,
  MemoryRevisionRecord,
} from '@openAwork/web-client';
import { BP, BS, IS, SS, ST } from '../shared/settings-section-styles.js';
import {
  PROPOSAL_ACTION_LABELS,
  PROPOSAL_ORIGIN_LABELS,
  RELATION_KIND_LABELS,
  SCOPE_TYPE_LABELS,
  describeAutoAppliedLine,
  describeExpiry,
  describeProposalPayload,
  formatRelativeTime,
  getExpiryRisk,
  summarizeProposals,
} from './memory-proposal-presentation.js';
import { MemoryRevisionsPanel } from './memory-revisions-panel.js';
import type { MemoryActionFeedback, MemoryMaintenanceReport } from './memory-types.js';
import type { MemoryProposalStatusFilter } from './use-memory-proposals.js';

/** 两个筛选页签的文案（同一份真相，避免两处各写一份）。 */
const FILTER_TABS: readonly { id: MemoryProposalStatusFilter; label: string }[] = [
  { id: 'pending', label: '待确认' },
  { id: 'deferred', label: '候选池' },
];

const EMPTY_TEXT: Record<MemoryProposalStatusFilter, string> = {
  pending: '暂无待确认',
  deferred: '候选池暂无候选',
};

const DEFERRED_HINT = '来自渠道会话、定时任务或子任务的候选，不会被推送提醒，也不会出现在对话里。';

/** 面板所需的最小依赖契约，便于测试注入桩实现。 */
export interface MemoryProposalsPanelProps {
  proposals: MemoryProposal[];
  /** 待确认全量计数（角标、页签文案与「已显示 N / 共 M 条」同源）。 */
  pendingCount: number;
  /** 候选池全量计数；缺省按 0 处理（测试桩可只传需要的字段）。 */
  deferredCount?: number;
  /** 当前页签是否还有更多（由 hook 依据「已加载条数 < 全量计数」判定）。 */
  hasMore?: boolean;
  loadMoreStatus?: 'idle' | 'loading';
  loadMoreError?: string | null;
  onLoadMore?: () => void;
  listStatus: 'idle' | 'loading' | 'loaded' | 'error';
  listError: string | null;
  /** 当前筛选：`pending` = 待确认（主动推送），`deferred` = 候选池（只在这里可见）。 */
  statusFilter: MemoryProposalStatusFilter;
  onStatusFilterChange: (next: MemoryProposalStatusFilter) => void;
  feedback: MemoryActionFeedback;
  onClearFeedback: () => void;
  onRefresh: () => Promise<void>;
  decide: (
    proposalId: string,
    decision: DecideProposalInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  listRevisions: (memoryId: string) => Promise<MemoryRevisionRecord[]>;
  rollback: (revisionId: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 最近一次周期整理的报告摘要（可选）。
   *
   * 缺省 / `null` / 缺 `autoApplied` 都按「没有可展示的自动应用」处理——历史报告本来
   * 就没有这个字段，不能因此报错或渲染出 `undefined 条`。
   */
  maintenanceReport?: MemoryMaintenanceReport | null;
}

const BADGE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '2px 8px',
  borderRadius: 9999,
  fontSize: 10,
  fontWeight: 600,
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
};

const CARD: CSSProperties = {
  borderRadius: 12,
  border: '1px solid var(--border-default)',
  background: 'color-mix(in srgb, var(--bg-overlay) 94%, var(--bg-base))',
  padding: '12px 16px',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
};

const BTN_GHOST: CSSProperties = {
  background: 'transparent',
  border: '1px solid var(--border-default)',
  borderRadius: 8,
  padding: '6px 12px',
  fontSize: 11,
  fontWeight: 500,
  color: 'var(--fg-default)',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

const BTN_DANGER: CSSProperties = {
  background: 'transparent',
  border: '1px solid color-mix(in srgb, var(--danger) 40%, var(--border-default))',
  borderRadius: 8,
  padding: '6px 12px',
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--danger)',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

const VALUE_BOX: CSSProperties = {
  fontSize: 12,
  color: 'var(--fg-strong)',
  margin: 0,
  lineHeight: 1.6,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  padding: '8px 10px',
  borderRadius: 8,
  background: 'color-mix(in srgb, var(--bg-overlay) 75%, var(--bg-base))',
  border: '1px solid var(--border-subtle)',
};

const LINK_BTN: CSSProperties = {
  background: 'none',
  border: 'none',
  padding: 0,
  color: 'var(--accent)',
  cursor: 'pointer',
  fontSize: 10,
  fontWeight: 600,
};

const LONG_VALUE_THRESHOLD = 160;

function ProposalValue({ value }: { value: string }) {
  const [expanded, setExpanded] = useState(false);
  const isLong = value.length > LONG_VALUE_THRESHOLD;
  const shown = isLong && !expanded ? `${value.slice(0, LONG_VALUE_THRESHOLD)}…` : value;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <pre style={VALUE_BOX}>{shown}</pre>
      {isLong && (
        <button
          type="button"
          style={LINK_BTN}
          onClick={() => setExpanded((prev) => !prev)}
          aria-label={expanded ? '收起完整内容' : '展开完整内容'}
        >
          {expanded ? '收起' : '展开完整内容'}
        </button>
      )}
    </div>
  );
}

function ScopeLine({ proposal }: { proposal: MemoryProposal }) {
  const scope = proposal.scope;
  const label = SCOPE_TYPE_LABELS[scope?.type ?? 'user'];
  const id = scope?.id ?? '';
  return (
    <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
      影响范围：{label}
      {id ? ` · ${id}` : ''}
    </span>
  );
}

function ExpiryLine({ proposal }: { proposal: MemoryProposal }) {
  const risk = getExpiryRisk(proposal.expiresAt);
  const color = risk === 'expired' || risk === 'soon' ? 'var(--danger)' : 'var(--fg-muted)';
  return (
    <span style={{ fontSize: 10, color }}>
      有效期：{formatRelativeTime(proposal.expiresAt)} · {describeExpiry(risk)}
    </span>
  );
}

function RelationRow({ relation }: { relation: MemoryProposalRelation }) {
  return (
    <div
      style={{
        borderRadius: 8,
        border:
          '1px solid color-mix(in srgb, var(--warning, var(--accent)) 30%, var(--border-default))',
        background: 'color-mix(in srgb, var(--accent) 5%, var(--bg-overlay))',
        padding: '8px 10px',
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      }}
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <span
          style={{
            ...BADGE,
            color: 'var(--accent)',
            background: 'var(--accent-muted)',
          }}
        >
          与既有记忆{RELATION_KIND_LABELS[relation.kind]}
        </span>
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-strong)' }}>
          {relation.key}
        </span>
      </div>
      <pre style={{ ...VALUE_BOX, fontSize: 11 }}>{relation.value}</pre>
    </div>
  );
}

function ProposalCard({
  proposal,
  selected,
  onToggleSelected,
  decide,
  listRevisions,
  rollback,
}: {
  proposal: MemoryProposal;
  selected: boolean;
  onToggleSelected: (id: string, next: boolean) => void;
  decide: MemoryProposalsPanelProps['decide'];
  listRevisions: MemoryProposalsPanelProps['listRevisions'];
  rollback: MemoryProposalsPanelProps['rollback'];
}) {
  const [editing, setEditing] = useState(false);
  const [editKey, setEditKey] = useState(proposal.payload.key ?? proposal.payload.name ?? '');
  const [editValue, setEditValue] = useState(proposal.payload.value ?? proposal.payload.body ?? '');
  const [showRevisions, setShowRevisions] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const payload = describeProposalPayload(proposal.payload);
  const relations = proposal.relations ?? [];
  const hasConflict = relations.some((relation) => relation.kind === 'conflict');
  // 版本历史落在 `memory_revisions.memory_id`：普通记忆取 `targetMemoryId`；规则取
  // `payload.ruleId`（规则提议**不写** `targetMemoryId`，ruleId 携带在载荷里；规则提示
  // 的 targetMemoryId 即便被误填也不能信）。服务端回滚端点已支持规则 revision（按
  // `memory_rule_entries` 重放 before 快照），故这里放开守卫。
  // 新建规则的提议尚无 ruleId（规则还不存在）→ 无历史可看，保持不显示。
  const revisionsMemoryId =
    proposal.action === 'rule' ? proposal.payload.ruleId : proposal.targetMemoryId;
  const canShowRevisions =
    revisionsMemoryId !== null && revisionsMemoryId !== undefined && revisionsMemoryId !== '';

  const runDecide = (decision: DecideProposalInput) => {
    setLocalError(null);
    void decide(proposal.id, decision).then((result) => {
      if (!result.ok) {
        setLocalError(result.error ?? '操作失败');
      }
    });
  };

  const editedPayload: MemoryProposalPayload = {
    ...proposal.payload,
    ...(proposal.action === 'rule'
      ? { name: editKey.trim(), body: editValue.trim() }
      : { key: editKey.trim(), value: editValue.trim() }),
  };
  const submitEdited = () => {
    runDecide({ decision: 'approve', payload: editedPayload });
  };

  return (
    <div style={CARD} role="article" aria-label={`待确认提议 ${proposal.id}`}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <input
          type="checkbox"
          checked={selected}
          onChange={(event) => onToggleSelected(proposal.id, event.target.checked)}
          aria-label={`选择提议 ${payload.key}`}
        />
        <span style={{ ...BADGE, color: 'var(--accent)', background: 'var(--accent-muted)' }}>
          {PROPOSAL_ACTION_LABELS[proposal.action]}
        </span>
        <ScopeLine proposal={proposal} />
        <span style={{ fontSize: 10, color: 'var(--fg-muted)', marginLeft: 'auto' }}>
          来源：{PROPOSAL_ORIGIN_LABELS[proposal.origin]} · 置信度{' '}
          {String(Math.round(proposal.confidence * 100))}%
        </span>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>当前记录</span>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-strong)' }}>
          {payload.key}
        </span>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>问题或理由</span>
        <span style={{ fontSize: 12, color: 'var(--fg-default)' }}>{proposal.reason}</span>
      </div>

      {proposal.action === 'merge' && (
        <p style={{ fontSize: 12, color: 'var(--fg-default)', margin: 0 }}>
          保留指定条目，归档重复项。目标 ID 为重复项，mergeIntoId 为保留条目 ID；保留条目内容不变。
        </p>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>修改结果</span>
        {editing ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <input
              type="text"
              value={editKey}
              readOnly={proposal.action === 'rule'}
              onChange={(event) => setEditKey(event.target.value)}
              style={IS}
              aria-label="编辑提议键"
            />
            <textarea
              value={editValue}
              onChange={(event) => setEditValue(event.target.value)}
              rows={4}
              style={{ ...IS, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
              aria-label="编辑提议内容"
            />
          </div>
        ) : (
          <ProposalValue value={payload.value} />
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
          目标 ID：{proposal.targetMemoryId ?? '新建记录'} · expectedRevision：
          {proposal.expectedRevision ?? '无（新建）'}
        </span>
        <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
          接受 / 批量接受的完整载荷（JSON）
        </span>
        <pre style={VALUE_BOX} aria-label="批准完整载荷">
          {JSON.stringify(proposal.payload, null, 2)}
        </pre>
        {editing && (
          <>
            <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
              提交修改后的完整载荷（JSON）
            </span>
            <pre style={VALUE_BOX} aria-label="编辑后完整载荷">
              {JSON.stringify(editedPayload, null, 2)}
            </pre>
          </>
        )}
      </div>

      <ExpiryLine proposal={proposal} />

      {relations.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {relations.map((relation) => (
            <RelationRow key={`${relation.kind}-${relation.memoryId}`} relation={relation} />
          ))}
          {hasConflict && proposal.action !== 'merge' && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                style={BP}
                onClick={() => runDecide({ decision: 'approve' })}
                aria-label="用新内容替代"
              >
                用新内容替代
              </button>
              <button
                type="button"
                style={BTN_GHOST}
                onClick={() => runDecide({ decision: 'reject', keepOriginal: true })}
                aria-label="暂不处理"
              >
                暂不处理
              </button>
            </div>
          )}
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button
          type="button"
          style={BP}
          onClick={() => runDecide({ decision: 'approve' })}
          aria-label="接受"
        >
          接受
        </button>
        {proposal.action !== 'merge' && (
          <button
            type="button"
            style={BTN_GHOST}
            onClick={() => setEditing((prev) => !prev)}
            aria-label="修改后接受"
          >
            {editing ? '取消修改' : '修改后接受'}
          </button>
        )}
        {editing && (
          <button type="button" style={BP} onClick={submitEdited} aria-label="提交修改后的内容">
            提交修改后的内容
          </button>
        )}
        <button
          type="button"
          style={BTN_GHOST}
          onClick={() => runDecide({ decision: 'reject', keepOriginal: true })}
          aria-label="保留原状"
        >
          保留原状
        </button>
        <button
          type="button"
          style={BTN_DANGER}
          onClick={() => runDecide({ decision: 'reject' })}
          aria-label="拒绝"
        >
          拒绝
        </button>
        {canShowRevisions && (
          <button
            type="button"
            style={{ ...LINK_BTN, marginLeft: 'auto' }}
            onClick={() => setShowRevisions((prev) => !prev)}
            aria-label="查看历史版本"
          >
            {showRevisions ? '收起历史版本' : '查看历史版本'}
          </button>
        )}
      </div>

      {localError && (
        <div role="alert" style={{ fontSize: 11, color: 'var(--danger)', fontWeight: 600 }}>
          {localError}
        </div>
      )}

      {showRevisions && canShowRevisions && revisionsMemoryId && (
        <MemoryRevisionsPanel
          memoryId={revisionsMemoryId}
          listRevisions={listRevisions}
          rollback={rollback}
        />
      )}
    </div>
  );
}

export function MemoryProposalsPanel({
  proposals,
  pendingCount,
  deferredCount = 0,
  hasMore = false,
  loadMoreStatus = 'idle',
  loadMoreError = null,
  onLoadMore,
  listStatus,
  listError,
  statusFilter,
  onStatusFilterChange,
  feedback,
  onClearFeedback,
  onRefresh,
  decide,
  listRevisions,
  rollback,
  maintenanceReport,
}: MemoryProposalsPanelProps) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());

  const toggleSelected = (id: string, next: boolean) => {
    setSelectedIds((previous) => {
      const copy = new Set(previous);
      if (next) {
        copy.add(id);
      } else {
        copy.delete(id);
      }
      return copy;
    });
  };

  const summary = useMemo(() => summarizeProposals(proposals), [proposals]);
  // 当前页签的全量计数：角标、页签文案与页脚「已显示 / 共」都读它，避免三处各算一份。
  const activeCount = statusFilter === 'pending' ? pendingCount : deferredCount;
  // 自动应用条数：`autoApplied > 0` 才有一行文案，否则为 `null`（不渲染，避免噪音）。
  const autoAppliedLine = describeAutoAppliedLine(maintenanceReport);
  const selectedProposals = useMemo(
    () => proposals.filter((proposal) => selectedIds.has(proposal.id)),
    [proposals, selectedIds],
  );
  const batchEnabled = selectedProposals.length > 0;

  const runBatch = (decision: DecideProposalInput) => {
    for (const proposal of selectedProposals) {
      void decide(proposal.id, decision);
    }
    setSelectedIds(new Set());
  };

  const feedbackScheme =
    feedback.status === 'success'
      ? { bg: 'color-mix(in srgb, var(--success) 10%, var(--bg-overlay))', color: 'var(--success)' }
      : { bg: 'color-mix(in srgb, var(--danger) 10%, var(--bg-overlay))', color: 'var(--danger)' };

  return (
    <>
      <section style={SS}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h3 style={{ ...ST, margin: 0 }}>
            {statusFilter === 'pending' ? '待确认记忆' : '候选池'}
          </h3>
          <span
            style={{
              ...BADGE,
              color: 'var(--accent)',
              background: 'var(--accent-muted)',
              fontVariantNumeric: 'tabular-nums',
            }}
            aria-label={`${statusFilter === 'pending' ? '待确认' : '候选池'} ${String(activeCount)} 条`}
          >
            {activeCount}
          </span>
          <button
            type="button"
            style={{ ...BTN_GHOST, marginLeft: 'auto' }}
            onClick={() => void onRefresh()}
            aria-label="刷新列表"
          >
            刷新
          </button>
        </div>

        {/* 两档筛选：待确认会被主动推送；候选池只在这里可见，不打扰用户。 */}
        <div role="tablist" aria-label="记忆提议筛选" style={{ display: 'flex', gap: 6 }}>
          {FILTER_TABS.map((tab) => {
            const active = tab.id === statusFilter;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onStatusFilterChange(tab.id)}
                style={{
                  ...BTN_GHOST,
                  padding: '4px 10px',
                  fontSize: 11,
                  ...(active
                    ? {
                        border:
                          '1px solid color-mix(in srgb, var(--accent) 45%, var(--border-default))',
                        background: 'var(--accent-muted)',
                        color: 'var(--accent)',
                        fontWeight: 600,
                      }
                    : {}),
                }}
              >
                {tab.id === 'pending'
                  ? `${tab.label}（${String(pendingCount)}）`
                  : `${tab.label}（${String(deferredCount)}）`}
              </button>
            );
          })}
        </div>

        {statusFilter === 'deferred' && (
          <p style={{ fontSize: 11, color: 'var(--fg-muted)', margin: 0, lineHeight: 1.6 }}>
            {DEFERRED_HINT}
          </p>
        )}

        {feedback.status !== 'idle' && feedback.message && (
          <div
            role="status"
            aria-live="polite"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              borderRadius: 8,
              padding: '8px 12px',
              background:
                feedback.status === 'pending'
                  ? 'color-mix(in srgb, var(--accent) 10%, var(--bg-overlay))'
                  : feedbackScheme.bg,
              color: feedback.status === 'pending' ? 'var(--accent)' : feedbackScheme.color,
              fontSize: 11,
              fontWeight: 600,
            }}
          >
            <span>{feedback.message}</span>
            <button
              type="button"
              onClick={onClearFeedback}
              aria-label="关闭提示"
              style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer' }}
            >
              ×
            </button>
          </div>
        )}

        {listStatus === 'loading' && (
          <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
            {statusFilter === 'pending' ? '正在加载待确认提议…' : '正在加载候选池…'}
          </div>
        )}
        {listStatus === 'error' && (
          <div role="alert" style={{ fontSize: 11, color: 'var(--danger)' }}>
            {statusFilter === 'pending' ? '待确认提议' : '候选池'}加载失败：
            {listError ?? '未知错误'}
          </div>
        )}
        {listStatus === 'loaded' && proposals.length === 0 && (
          <div
            style={{
              borderRadius: 12,
              border: '1px dashed var(--border-emphasis)',
              padding: '28px 20px',
              textAlign: 'center',
              fontSize: 12,
              color: 'var(--fg-muted)',
            }}
          >
            {EMPTY_TEXT[statusFilter]}
          </div>
        )}

        {proposals.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              style={{ ...BS, opacity: batchEnabled ? 1 : 0.5 }}
              disabled={!batchEnabled}
              onClick={() => runBatch({ decision: 'approve' })}
              aria-label="批量接受已勾选项"
            >
              接受已勾选（{selectedProposals.length}）
            </button>
            <button
              type="button"
              style={{ ...BTN_DANGER, opacity: batchEnabled ? 1 : 0.5 }}
              disabled={!batchEnabled}
              onClick={() => runBatch({ decision: 'reject' })}
              aria-label="批量拒绝已勾选项"
            >
              拒绝已勾选（{selectedProposals.length}）
            </button>
            <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>需逐个勾选后才可批量操作</span>
          </div>
        )}

        {proposals.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {proposals.map((proposal) => (
              <ProposalCard
                key={proposal.id}
                proposal={proposal}
                selected={selectedIds.has(proposal.id)}
                onToggleSelected={toggleSelected}
                decide={decide}
                listRevisions={listRevisions}
                rollback={rollback}
              />
            ))}
          </div>
        )}

        {/* 分页页脚：与页签角标同源的全量计数 + 追加式加载更多 */}
        {proposals.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span
              style={{ fontSize: 11, color: 'var(--fg-muted)', fontVariantNumeric: 'tabular-nums' }}
            >
              已显示 {proposals.length} / 共 {activeCount} 条
            </span>
            {hasMore && proposals.length < activeCount && (
              <button
                type="button"
                style={{ ...BTN_GHOST, opacity: loadMoreStatus === 'loading' ? 0.6 : 1 }}
                disabled={loadMoreStatus === 'loading' || onLoadMore === undefined}
                onClick={() => onLoadMore?.()}
                aria-label="加载更多提议"
              >
                {loadMoreStatus === 'loading' ? '加载中…' : '加载更多'}
              </button>
            )}
          </div>
        )}

        {loadMoreError !== null && (
          <div role="alert" style={{ fontSize: 11, color: 'var(--danger)' }}>
            加载更多失败：{loadMoreError}（已加载的内容保持不变）
          </div>
        )}
      </section>

      <section style={SS}>
        <h3 style={ST}>整理报告</h3>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          {/*
            「待确认」恒取 hook 的 `pendingCount`（全量待确认，与角标 / 页签「待确认（N）」同源），
            **不用**当前筛选列表里的 `status === 'pending'` 条数：切到「候选池」页签时那份列表里
            根本没有 pending，旧写法会把它显示成「待确认 0 条」，与同屏页签自相矛盾。
          */}
          <span style={{ fontSize: 12, color: 'var(--fg-strong)' }}>待确认 {pendingCount} 条</span>
          {/*
            重复 / 冲突只统计「当前页签这份列表」，因此按页签换措辞：候选池页签下若仍写
            「其中重复 M」，会被读成「上面那 N 条待确认里有 M 条重复」——那是另一个集合。
          */}
          <span style={{ fontSize: 12, color: 'var(--fg-default)' }}>
            {statusFilter === 'pending'
              ? `其中重复 ${String(summary.duplicates)}`
              : `候选池重复 ${String(summary.duplicates)}`}
          </span>
          <span style={{ fontSize: 12, color: 'var(--fg-default)' }}>
            {statusFilter === 'pending'
              ? `冲突 ${String(summary.conflicts)}`
              : `候选池冲突 ${String(summary.conflicts)}`}
          </span>
          {autoAppliedLine !== null && (
            <span
              style={{
                fontSize: 12,
                color: 'var(--warning)',
                minWidth: 0,
                wordBreak: 'break-word',
              }}
            >
              {autoAppliedLine}
            </span>
          )}
        </div>
        <p style={{ fontSize: 11, color: 'var(--fg-muted)', margin: 0, lineHeight: 1.6 }}>
          {autoAppliedLine !== null
            ? '除上面已自动生效的条目外，系统只提出建议，不修改其他正式记忆；其余建议需要你逐条确认后才会写入。'
            : '系统只提出建议，未修改任何正式记忆。只有在你逐条确认后，才会写入正式记忆。'}
        </p>
      </section>
    </>
  );
}
