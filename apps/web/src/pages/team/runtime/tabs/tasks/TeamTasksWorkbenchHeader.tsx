import type { CSSProperties } from 'react';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import { ChromeBadge } from '../../shell/team-runtime-shell-primitives.js';
import { Icon, PlusIcon } from '../../shared/TeamIcons.js';
import { formatSidebarTeamStatus } from '../../data/team-runtime-status.js';

export type TaskBoardFilterMode = 'all' | 'active' | 'done';

export interface TaskBoardStats {
  readonly todo: number;
  readonly doing: number;
  readonly review: number;
  readonly total: number;
  readonly done: number;
  readonly active: number;
  readonly progress: number;
}

interface TeamTasksWorkbenchHeaderProps {
  readonly selectedTeam: AgentTeamsSidebarTeam;
  readonly statusSubtitle: string | null;
  readonly canManageSessionEntries: boolean;
  readonly stats: TaskBoardStats;
  readonly filter: TaskBoardFilterMode;
  readonly onFilterChange: (filter: TaskBoardFilterMode) => void;
}

interface TeamTasksEmptyBoardStateProps {
  readonly canManageSessionEntries: boolean;
  /** 已有失败摘要在上方时收成单行提示：避免「失败卡 + 大虚线空态」把首屏全占满。 */
  readonly compact?: boolean;
  readonly onAddTask: () => void;
}

const HERO_STYLE: CSSProperties = {
  display: 'grid',
  gap: 8,
  padding: '8px 12px',
  borderRadius: 12,
  border: '1px solid var(--border-default)',
  background:
    'linear-gradient(180deg, color-mix(in oklch, var(--bg-overlay) 94%, var(--accent) 6%), var(--bg-raised))',
  boxShadow: 'var(--shadow-sm)',
};

const HERO_TOP_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 12,
  minWidth: 0,
};

const HERO_HEADING_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  gap: 8,
  flex: '1 1 220px',
  minWidth: 0,
};

const HERO_BADGES_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  minWidth: 0,
  maxWidth: '100%',
};

const COMPACT_HERO_STYLE: CSSProperties = {
  ...HERO_STYLE,
  gap: 0,
  padding: '8px 12px',
};

const COMPACT_HERO_TOP_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
};

const COMPACT_HERO_HEADING_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  gap: 8,
  flex: '1 1 200px',
  minWidth: 0,
};

const COMPACT_HERO_BADGES_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  justifyContent: 'flex-start',
  minWidth: 0,
  maxWidth: '100%',
};

const COMPACT_EMPTY_BOARD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  padding: '8px 12px',
  borderRadius: 12,
  border: '1px dashed color-mix(in oklch, var(--border-default) 56%, transparent)',
  color: 'var(--fg-muted)',
  fontSize: 12,
};

const COMPACT_EMPTY_BOARD_TEXT_STYLE: CSSProperties = {
  minWidth: 0,
  flex: '1 1 220px',
  lineHeight: 1.5,
  overflowWrap: 'anywhere',
};

const ADD_TASK_BUTTON_BASE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  borderRadius: 8,
  borderWidth: 1,
  borderStyle: 'solid',
  color: 'var(--accent)',
  fontWeight: 700,
  cursor: 'pointer',
  flexShrink: 0,
};

const COMPACT_ADD_TASK_BUTTON_STYLE: CSSProperties = {
  ...ADD_TASK_BUTTON_BASE_STYLE,
  gap: 4,
  minHeight: 28,
  padding: '4px 12px',
  fontSize: 11,
};

const EMPTY_ADD_TASK_BUTTON_STYLE: CSSProperties = {
  ...ADD_TASK_BUTTON_BASE_STYLE,
  gap: 8,
  minHeight: 30,
  padding: '8px 16px',
  fontSize: 12,
};

const ICON_FRAME_STYLE: CSSProperties = {
  width: 38,
  height: 38,
  borderRadius: 8,
  display: 'grid',
  placeItems: 'center',
  border: '1px solid var(--accent-border)',
  background: 'var(--accent-subtle)',
  color: 'var(--accent)',
  flexShrink: 0,
};

const EYEBROW_STYLE: CSSProperties = {
  fontSize: 10,
  fontWeight: 800,
  color: 'var(--fg-muted)',
  letterSpacing: '0.08em',
  textTransform: 'uppercase',
};

const TITLE_STYLE: CSSProperties = {
  fontSize: 16,
  fontWeight: 800,
  color: 'var(--fg-strong)',
  lineHeight: 1.25,
  minWidth: 0,
  overflowWrap: 'anywhere',
};

const DESCRIPTION_STYLE: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.55,
  color: 'var(--fg-muted)',
  minWidth: 0,
  overflowWrap: 'anywhere',
  textWrap: 'pretty',
};

const STATS_ROW_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
};

const SUMMARY_GRID_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
  flex: '1 1 320px',
  minWidth: 0,
};

const SUMMARY_CARD_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'baseline',
  gap: 4,
  padding: '4px 8px',
  borderRadius: 8,
  border: '1px solid var(--border-subtle)',
  background: 'color-mix(in oklch, var(--bg-overlay) 72%, transparent)',
  minWidth: 0,
  maxWidth: '100%',
};

const SUMMARY_LABEL_STYLE: CSSProperties = {
  fontSize: 10,
  fontWeight: 700,
  color: 'var(--fg-muted)',
  whiteSpace: 'nowrap',
};

const SUMMARY_VALUE_STYLE: CSSProperties = {
  fontSize: 12,
  fontWeight: 700,
  lineHeight: 1.3,
  fontVariantNumeric: 'tabular-nums',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const PROGRESS_ROW_STYLE: CSSProperties = {
  display: 'grid',
  gap: 8,
  flex: '1 1 160px',
  minWidth: 140,
};

const PROGRESS_TRACK_STYLE: CSSProperties = {
  position: 'relative',
  height: 6,
  borderRadius: 999,
  background: 'color-mix(in oklch, var(--border-default) 40%, transparent)',
  overflow: 'hidden',
};

const FILTER_GROUP_STYLE: CSSProperties = {
  display: 'flex',
  gap: 4,
  alignItems: 'center',
  flexWrap: 'wrap',
};

const FILTER_BTN_BASE: CSSProperties = {
  minHeight: 24,
  padding: '4px 12px',
  borderRadius: 8,
  border: 'none',
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

const READ_ONLY_NOTICE_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minHeight: 30,
  padding: '8px 12px',
  borderRadius: 8,
  border: '1px solid var(--warning-border)',
  background: 'var(--warning-muted)',
  color: 'var(--warning)',
  fontSize: 11,
  fontWeight: 600,
  lineHeight: 1.45,
};

const EMPTY_STATE_STYLE: CSSProperties = {
  display: 'grid',
  placeItems: 'center',
  gap: 8,
  padding: 32,
  borderRadius: 12,
  border: '1px dashed color-mix(in oklch, var(--border-default) 56%, transparent)',
  color: 'var(--fg-muted)',
  fontSize: 13,
  textAlign: 'center',
};

function ProgressBar({ progress }: { readonly progress: number }) {
  const progressPercent = Math.round(progress * 100);
  const progressColor =
    progress === 1 ? 'var(--success)' : progress > 0.5 ? 'var(--accent)' : 'var(--warning)';

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--fg-muted)' }}>完成度</span>
        <span
          style={{
            marginLeft: 'auto',
            fontSize: 10,
            fontWeight: 800,
            color: 'var(--fg-default)',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {progressPercent}%
        </span>
      </div>
      <div style={PROGRESS_TRACK_STYLE} aria-label={`任务完成度 ${progressPercent}%`}>
        <div
          style={{
            position: 'absolute',
            inset: '0 auto 0 0',
            width: `${progressPercent}%`,
            borderRadius: 999,
            background: progressColor,
            transition: 'width 200ms ease',
          }}
        />
      </div>
    </div>
  );
}

function FilterButton({
  active,
  label,
  onClick,
  tone,
}: {
  readonly active: boolean;
  readonly label: string;
  readonly onClick: () => void;
  readonly tone: 'accent' | 'warning';
}) {
  const toneColor = tone === 'warning' ? 'var(--warning)' : 'var(--accent)';
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={
        active
          ? 'team-v2-control team-hover-surface'
          : 'team-v2-control team-v2-control--transparent team-hover-surface'
      }
      style={{
        ...FILTER_BTN_BASE,
        ...(active
          ? {
              background: `color-mix(in oklch, ${toneColor} 14%, transparent)`,
              color: toneColor,
              fontWeight: 700,
            }
          : { color: 'var(--fg-muted)' }),
      }}
    >
      {label}
    </button>
  );
}

export function TeamTasksWorkbenchHeader({
  selectedTeam,
  statusSubtitle,
  canManageSessionEntries,
  stats,
  filter,
  onFilterChange,
}: TeamTasksWorkbenchHeaderProps) {
  const totalLabel = stats.total > 0 ? `${stats.done}/${stats.total}` : '0/0';
  // 没有任何任务时，五行统计全是 0，再加上标题 / 说明两段文字会占掉首屏近 150px。
  // 此时收成一行：图标 + 标题 + 状态徽标，把高度让给失败摘要与看板。
  const isEmptyBoard = stats.total === 0;

  if (isEmptyBoard) {
    return (
      <section aria-label="任务工作台摘要" style={COMPACT_HERO_STYLE}>
        <div style={COMPACT_HERO_TOP_STYLE}>
          <span style={ICON_FRAME_STYLE} aria-hidden>
            <Icon name="tasks" size={16} color="currentColor" />
          </span>
          <div style={COMPACT_HERO_HEADING_STYLE}>
            <span style={TITLE_STYLE}>任务编排面板</span>
            <span style={DESCRIPTION_STYLE}>当前会话还没有任务图。</span>
          </div>
          <div style={COMPACT_HERO_BADGES_STYLE}>
            <ChromeBadge>{formatSidebarTeamStatus(selectedTeam.status)}</ChromeBadge>
            {statusSubtitle ? <ChromeBadge>{statusSubtitle}</ChromeBadge> : null}
            {!canManageSessionEntries ? <ChromeBadge>只读</ChromeBadge> : null}
          </div>
        </div>
        {!canManageSessionEntries ? (
          <div style={{ ...READ_ONLY_NOTICE_STYLE, marginTop: 8 }}>
            <span aria-hidden="true" style={{ fontSize: 10 }}>
              ●
            </span>
            <span>当前工作区只读，无法新增或推进任务。</span>
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <section aria-label="任务工作台摘要" style={HERO_STYLE}>
      <div style={HERO_TOP_STYLE}>
        <span style={ICON_FRAME_STYLE} aria-hidden>
          <Icon name="tasks" size={16} color="currentColor" />
        </span>
        <div style={HERO_HEADING_STYLE}>
          <span style={TITLE_STYLE}>任务编排面板</span>
          <span style={EYEBROW_STYLE}>Team tasks</span>
          <span style={DESCRIPTION_STYLE}>
            按会话子树追踪待办、执行与评审，让任务流和产物状态在同一首屏对齐。
          </span>
        </div>
        <div style={HERO_BADGES_STYLE}>
          <ChromeBadge>{formatSidebarTeamStatus(selectedTeam.status)}</ChromeBadge>
          {statusSubtitle ? <ChromeBadge>{statusSubtitle}</ChromeBadge> : null}
          {!canManageSessionEntries ? <ChromeBadge>只读</ChromeBadge> : null}
        </div>
      </div>

      <div style={STATS_ROW_STYLE}>
        <div style={SUMMARY_GRID_STYLE}>
          <SummaryCard label="当前会话" value={selectedTeam.title} compact />
          <SummaryCard label="完成/总数" value={totalLabel} color="var(--fg-strong)" compact />
          <SummaryCard label="进行中" value={String(stats.doing)} color="var(--accent)" compact />
          <SummaryCard label="待办" value={String(stats.todo)} color="var(--fg-muted)" compact />
          <SummaryCard label="待评审" value={String(stats.review)} color="var(--warning)" compact />
        </div>

        {stats.total > 0 ? (
          <>
            <div style={PROGRESS_ROW_STYLE}>
              <ProgressBar progress={stats.progress} />
            </div>
            <div style={FILTER_GROUP_STYLE} role="group" aria-label="任务筛选">
              <FilterButton
                active={filter === 'all'}
                label={`全部 ${stats.total}`}
                onClick={() => onFilterChange('all')}
                tone="accent"
              />
              <FilterButton
                active={filter === 'active'}
                label={`活跃 ${stats.active}`}
                onClick={() => onFilterChange('active')}
                tone="accent"
              />
              <FilterButton
                active={filter === 'done'}
                label={`完成 ${stats.done}`}
                onClick={() => onFilterChange('done')}
                tone="warning"
              />
            </div>
          </>
        ) : null}
      </div>

      {!canManageSessionEntries ? (
        <div style={READ_ONLY_NOTICE_STYLE}>
          <span aria-hidden="true" style={{ fontSize: 10 }}>
            ●
          </span>
          <span>当前工作区只读，无法新增或推进任务。</span>
        </div>
      ) : null}
    </section>
  );
}

function SummaryCard({
  compact = false,
  color = 'var(--fg-strong)',
  label,
  value,
}: {
  readonly compact?: boolean;
  readonly color?: string;
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div style={SUMMARY_CARD_STYLE}>
      <span style={SUMMARY_LABEL_STYLE}>{label}</span>
      <span
        style={{
          ...SUMMARY_VALUE_STYLE,
          color,
          fontSize: compact ? 12 : 20,
          maxWidth: compact ? 200 : undefined,
        }}
        title={compact ? value : undefined}
      >
        {value}
      </span>
    </div>
  );
}

export function TeamTasksNoSessionState() {
  return (
    <div style={EMPTY_STATE_STYLE}>
      <span style={ICON_FRAME_STYLE} aria-hidden>
        <Icon name="tasks" size={18} color="currentColor" />
      </span>
      <strong style={{ color: 'var(--fg-default)' }}>先选择一个团队会话</strong>
      <span style={{ maxWidth: 420, lineHeight: 1.5 }}>
        选中左侧会话后，这里会展示该会话下所有任务的看板视图。
      </span>
      <span style={{ color: 'var(--fg-muted)', fontSize: 12 }}>任务状态会实时同步运行时。</span>
    </div>
  );
}

export function TeamTasksEmptyBoardState({
  canManageSessionEntries,
  compact = false,
  onAddTask,
}: TeamTasksEmptyBoardStateProps) {
  if (compact) {
    return (
      <div style={COMPACT_EMPTY_BOARD_STYLE}>
        <span style={{ color: 'var(--fg-default)', fontWeight: 700, flexShrink: 0 }}>暂无任务</span>
        <span style={COMPACT_EMPTY_BOARD_TEXT_STYLE}>
          任务图还没建立；失败项在上方，处理后可回到对话区重新发送需求。
        </span>
        {canManageSessionEntries ? (
          <button
            type="button"
            onClick={onAddTask}
            className="team-v2-control team-v2-control--accent-soft team-dashed-add-accent"
            style={COMPACT_ADD_TASK_BUTTON_STYLE}
          >
            <PlusIcon size={11} color="currentColor" />
            添加任务
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div style={EMPTY_STATE_STYLE}>
      <span style={ICON_FRAME_STYLE} aria-hidden>
        <Icon name="tasks" size={18} color="currentColor" />
      </span>
      <strong style={{ color: 'var(--fg-default)' }}>暂无任务</strong>
      <span style={{ maxWidth: 420, lineHeight: 1.5 }}>
        {canManageSessionEntries
          ? '添加第一个任务后，看板会同步待办、执行与评审状态。'
          : '当前会话还没有任务数据。'}
      </span>
      {canManageSessionEntries ? (
        <button
          type="button"
          onClick={onAddTask}
          className="team-v2-control team-v2-control--accent-soft team-dashed-add-accent"
          style={EMPTY_ADD_TASK_BUTTON_STYLE}
        >
          <PlusIcon size={12} color="currentColor" />
          添加任务
        </button>
      ) : null}
    </div>
  );
}
