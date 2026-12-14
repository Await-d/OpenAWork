/**
 * ComposerStatsBar — 输入框下方统计信息栏。
 *
 * 信息架构（C + D）：
 *   单行 = 一条 token 构成堆叠条 + 图例 + 尾部指标 + 「详情」入口；
 *   详情 = 向上展开的面板，承载完整 Token 用量与会话统计账单。
 *
 * 布局契约：恒定单行。宽度不足时按优先级裁项（见 composer-stats-bar-fit.ts），
 * 仍不足则进入紧凑模式——隐藏文字标签、收窄堆叠条，完整数值仍可悬停查看 tooltip。
 *
 * 详情面板用 `createPortal` 挂到 body：统计条自身带 `overflow-x: auto`，
 * 面板若留在原地会被裁掉，且 composer 外壳的圆角与 `overflow: hidden` 同样会切边。
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  buildComposerStatEntries,
  buildComposerStatsDetailGroups,
  buildComposerStatsStack,
  buildContextTitle,
  formatDuration,
  formatDurationLong,
  type ComposerStatEntry,
  type ComposerStatsData,
  type ComposerStatsDetailGroup,
  type ComposerStatsStack,
} from './composer-stats-bar-entries.js';
import { useStatsBarFit } from './use-stats-bar-fit.js';

export type { ComposerStatsData } from './composer-stats-bar-entries.js';

/** 详情按钮占位宽度：参与单行预算预留，否则它会把最后一项挤出容器。 */
const DETAIL_BUTTON_RESERVED_WIDTH = 52;
/** 详情面板宽度 / 最大高度 / 与触发按钮的间距，与 `ChatComposer.css` 保持一致。 */
const DETAIL_PANEL_WIDTH = 286;
const DETAIL_PANEL_MAX_HEIGHT = 380;
const DETAIL_PANEL_OFFSET = 8;

// ─── 单项渲染 ────────────────────────────────────────────────────────────────

const StackBar = ({ stack, compact }: { stack: ComposerStatsStack; compact: boolean }) => (
  <span
    className={`composer-stats-bar__stack${compact ? ' composer-stats-bar__stack--compact' : ''}`}
    title={stack.title}
    aria-hidden="true"
  >
    {stack.segments.map((segment) => (
      <span
        key={segment.key}
        className="composer-stats-bar__stack-seg"
        style={{ width: `${segment.pct}%`, background: segment.color }}
        title={segment.title}
      />
    ))}
  </span>
);

const LegendItem = ({ entry, compact }: { entry: ComposerStatEntry; compact: boolean }) => (
  <span className="composer-stats-bar__legend" title={entry.title}>
    <span
      aria-hidden="true"
      className="composer-stats-bar__swatch"
      style={{ background: entry.swatchColor ?? 'var(--fg-muted)' }}
    />
    {!compact && entry.label ? (
      <span className="composer-stats-bar__legend-label">{entry.label}</span>
    ) : null}
    <span
      className="composer-stats-bar__legend-value"
      style={{ color: entry.valueColor ?? 'var(--fg-default)' }}
    >
      {entry.value}
    </span>
  </span>
);

const TailItem = ({ entry, compact }: { entry: ComposerStatEntry; compact: boolean }) => (
  <span className="composer-stats-bar__tail" title={entry.title}>
    {entry.meterPct != null && !compact ? (
      <span className="composer-stats-bar__meter">
        <span className="composer-stats-bar__meter-track">
          <span
            className="composer-stats-bar__meter-fill"
            style={{
              width: `${Math.min(100, Math.max(0, entry.meterPct))}%`,
              background: entry.meterColor ?? 'var(--accent)',
            }}
          />
        </span>
      </span>
    ) : null}
    <span
      className="composer-stats-bar__tail-value"
      style={{ color: entry.valueColor ?? 'var(--fg-muted)' }}
    >
      {entry.value}
    </span>
  </span>
);

const Note = ({ entry }: { entry: ComposerStatEntry }) => (
  <span className="composer-stats-bar__note" title={entry.title}>
    {entry.value}
  </span>
);

// ─── 详情面板 ────────────────────────────────────────────────────────────────

const DetailGroup = ({ group }: { group: ComposerStatsDetailGroup }) => (
  <section className="composer-stats-detail__group">
    <h4 className="composer-stats-detail__title">
      <span>{group.title}</span>
      <span className="composer-stats-detail__summary">{group.summary}</span>
    </h4>
    <dl className="composer-stats-detail__rows">
      {group.rows.map((row) => (
        <div key={row.key} className="composer-stats-detail__row" data-tone={row.tone ?? 'default'}>
          <dt>{row.label}</dt>
          <dd>
            <span className="composer-stats-detail__value">{row.value}</span>
            {row.hint ? <span className="composer-stats-detail__hint">{row.hint}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  </section>
);

type DetailPanelPosition = { left: number; top: number; maxHeight: number };

interface StatsDetailProps {
  groups: readonly ComposerStatsDetailGroup[];
}

const StatsDetail = ({ groups }: StatsDetailProps) => {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<DetailPanelPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const closePanel = useCallback(() => {
    setOpen(false);
    setPosition(null);
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const measuredHeight = panel.offsetHeight;
    // 统计条位于输入框下方、贴近视口底部，因此默认上翻；下方确实更宽裕时才下翻。
    const spaceAbove = rect.top - DETAIL_PANEL_OFFSET * 2;
    const spaceBelow = window.innerHeight - rect.bottom - DETAIL_PANEL_OFFSET * 2;
    const belowFits = spaceBelow >= measuredHeight;
    const placeAbove = belowFits ? spaceAbove > spaceBelow : spaceAbove >= spaceBelow;
    const maxHeight = Math.max(
      DETAIL_PANEL_OFFSET * 4,
      Math.min(DETAIL_PANEL_MAX_HEIGHT, placeAbove ? spaceAbove : spaceBelow),
    );
    const height = Math.min(measuredHeight, maxHeight);
    // 右对齐触发按钮，并做视口钳制，保证面板完整可见。
    const left = Math.max(
      DETAIL_PANEL_OFFSET,
      Math.min(
        rect.right - DETAIL_PANEL_WIDTH,
        window.innerWidth - DETAIL_PANEL_WIDTH - DETAIL_PANEL_OFFSET,
      ),
    );
    const anchorTop = placeAbove
      ? rect.top - DETAIL_PANEL_OFFSET - height
      : rect.bottom + DETAIL_PANEL_OFFSET;
    const top = Math.max(
      DETAIL_PANEL_OFFSET,
      Math.min(anchorTop, window.innerHeight - DETAIL_PANEL_OFFSET - height),
    );

    setPosition((previous) =>
      previous &&
      Math.abs(previous.left - left) < 1 &&
      Math.abs(previous.top - top) < 1 &&
      previous.maxHeight === maxHeight
        ? previous
        : { left, top, maxHeight },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return undefined;
    updatePosition();
    panelRef.current?.focus();

    const handleViewportChange = () => updatePosition();
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && !panelRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
        // 焦点还在面板内时先还给触发按钮，避免关闭后焦点掉到 body。
        if (panelRef.current?.contains(document.activeElement)) {
          triggerRef.current?.focus();
        }
        closePanel();
      }
    };
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    document.addEventListener('mousedown', handlePointerDown, true);
    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
      document.removeEventListener('mousedown', handlePointerDown, true);
    };
  }, [closePanel, open, updatePosition]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      triggerRef.current?.focus();
      closePanel();
    },
    [closePanel],
  );

  if (groups.length === 0) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="composer-stats-bar__detail-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        title="查看完整 Token 用量与会话统计"
        onClick={() => {
          if (open) {
            closePanel();
            return;
          }
          setOpen(true);
        }}
      >
        详情
        <svg
          aria-hidden="true"
          width="9"
          height="9"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M6 15l6-6 6 6" />
        </svg>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label="Token 用量与会话统计"
            tabIndex={-1}
            className="composer-stats-detail"
            onKeyDown={handleKeyDown}
            style={
              position
                ? {
                    left: position.left,
                    top: position.top,
                    maxHeight: position.maxHeight,
                    opacity: 1,
                  }
                : { left: 0, top: 0, opacity: 0, pointerEvents: 'none' }
            }
          >
            {groups.map((group) => (
              <DetailGroup key={group.key} group={group} />
            ))}
          </div>,
          document.body,
        )}
    </>
  );
};

// ─── 紧凑摘要（统计栏关闭时的降级形态） ─────────────────────────────────────

export interface ComposerStatsBarProps {
  data: ComposerStatsData | null;
  variant?: 'home' | 'session';
}

export const CompactComposerStatsSummary = ({ data }: ComposerStatsBarProps) => {
  const contextPct = useMemo(() => {
    if (!data || data.contextMaxTokens <= 0) return null;
    return Math.min(100, Math.round((data.contextUsedTokens / data.contextMaxTokens) * 100));
  }, [data]);

  const contextColor = useMemo(() => {
    if (contextPct == null) return 'var(--fg-muted)';
    if (contextPct >= 90) return 'var(--danger)';
    if (contextPct >= 70) return 'var(--warning)';
    return 'var(--accent)';
  }, [contextPct]);

  if (!data || (data.messageTurns === 0 && !data.streaming)) return null;

  const summaryItems: Array<{
    readonly label: string;
    readonly value: string;
    readonly valueColor: string;
    /**
     * 悬停补查通道。降级形态只显示一个百分比 / 一个计数，绝对值、窗口上限、
     * 可信度（估算 / 本轮增量拆分）全部收在这里——不挂 `title` 就等于把
     * 「上下文 4.9%」变成一句无从追问的结论。
     */
    readonly title: string;
  }> = [];

  if (contextPct != null) {
    summaryItems.push({
      label: '上下文',
      value: `${contextPct}%`,
      valueColor: contextColor,
      title: buildContextTitle(data, contextPct),
    });
  }

  if (data.latestCompactionRepresentedMessages && data.latestCompactionRepresentedMessages > 0) {
    summaryItems.push({
      label: '摘要',
      value: `${data.latestCompactionRepresentedMessages} 条`,
      valueColor: 'var(--warning)',
      title: `最近一次压缩后，摘要覆盖 ${data.latestCompactionRepresentedMessages} 条历史消息`,
    });
  } else if (data.compactionCount > 0) {
    summaryItems.push({
      label: '压缩',
      value: data.latestCompactionTrigger === 'manual' ? '手动' : '已生效',
      valueColor: 'var(--warning)',
      title: `当前会话已发生 ${data.compactionCount} 次上下文压缩`,
    });
  }

  if (data.currentRoundDurationMs != null && data.currentRoundDurationMs > 0) {
    summaryItems.push({
      label: data.streaming ? '本轮' : '耗时',
      value: formatDuration(data.currentRoundDurationMs),
      valueColor: data.streaming ? 'var(--accent)' : 'var(--fg-default)',
      title: `本轮耗时：${formatDuration(data.currentRoundDurationMs)}`,
    });
  } else if (data.totalDurationMs > 0) {
    summaryItems.push({
      label: '总耗时',
      value: formatDurationLong(data.totalDurationMs),
      valueColor: 'var(--fg-default)',
      title: `会话累计耗时：${formatDurationLong(data.totalDurationMs)}`,
    });
  }

  if (summaryItems.length === 0) {
    summaryItems.push({
      label: '轮数',
      value: String(data.messageTurns),
      valueColor: 'var(--aux)',
      title: `助手回复轮数：${data.messageTurns}`,
    });
  }

  return (
    <div className="composer-stats-summary">
      {summaryItems.map((item) => (
        <span
          key={`${item.label}-${item.value}`}
          className="composer-stats-summary__item"
          title={item.title}
        >
          <span>{item.label}</span>
          <span style={{ color: item.valueColor, fontWeight: 600 }}>{item.value}</span>
        </span>
      ))}
      {data.contextIsEstimated && <span className="composer-stats-bar__note">* 估算</span>}
    </div>
  );
};

// ─── 主组件 ────────────────────────────────────────────────────────────────

export const ComposerStatsBar = ({ data }: ComposerStatsBarProps) => {
  const contextPct = useMemo(() => {
    if (!data || data.contextMaxTokens <= 0) return null;
    return Math.min(100, Math.round((data.contextUsedTokens / data.contextMaxTokens) * 100));
  }, [data]);

  const contextColor = useMemo(() => {
    if (contextPct == null) return undefined;
    if (contextPct >= 90) return 'var(--danger)';
    if (contextPct >= 70) return 'var(--warning)';
    return 'var(--accent)';
  }, [contextPct]);

  const entries = useMemo(
    () => buildComposerStatEntries(data, { contextPct, contextColor }),
    [data, contextPct, contextColor],
  );

  const stack = useMemo(() => (data ? buildComposerStatsStack(data) : null), [data]);

  const detailGroups = useMemo(
    () => buildComposerStatsDetailGroups(data, contextPct),
    [data, contextPct],
  );

  const { containerRef, fit } = useStatsBarFit(
    entries.map((entry) => ({
      kind: entry.kind,
      label: entry.label,
      value: entry.value,
      hasMeter: entry.meterPct != null,
      priority: entry.priority,
    })),
    { reservedWidth: DETAIL_BUTTON_RESERVED_WIDTH },
  );

  if (!data || (data.messageTurns === 0 && !data.streaming)) return null;

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label="会话统计"
      className={`composer-stats-bar${fit.compact ? ' composer-stats-bar--compact' : ''}`}
    >
      {entries.map((entry, index) => {
        if (fit.visible[index] === false) return null;
        switch (entry.kind) {
          case 'stack':
            return stack ? <StackBar key={entry.key} stack={stack} compact={fit.compact} /> : null;
          case 'legend':
            return <LegendItem key={entry.key} entry={entry} compact={fit.compact} />;
          case 'tail':
            return <TailItem key={entry.key} entry={entry} compact={fit.compact} />;
          case 'note':
            return <Note key={entry.key} entry={entry} />;
          default:
            return null;
        }
      })}
      <StatsDetail groups={detailGroups} />
    </div>
  );
};
