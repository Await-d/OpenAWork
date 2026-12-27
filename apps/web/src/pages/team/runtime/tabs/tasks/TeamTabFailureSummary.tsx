/**
 * 任务 / 产物 / 评审 tab 的失败摘要卡。
 *
 * 当当前会话作用域内存在失败 handoff 时，即使任务图、产物、评审报告都还没生成，
 * 也要在这几个 tab 里给出失败层级、用户化后的原因与重试入口，避免用户切 tab
 * 只看到一片空白。
 */

import { useMemo, useState, type CSSProperties } from 'react';
import {
  buildTeamTabFailureItems,
  type TeamTabFailureHandoffSnapshot,
  type TeamTabFailureItem,
} from '../../data/team-tab-failure.js';

const ROOT_STYLE: CSSProperties = {
  display: 'grid',
  gap: 8,
  padding: '8px 12px',
  borderRadius: 12,
  border: '1px solid color-mix(in srgb, var(--danger) 32%, transparent)',
  background: 'color-mix(in srgb, var(--danger) 8%, var(--bg-overlay))',
};

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
};

const HEADER_ICON_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 20,
  height: 20,
  borderRadius: 8,
  background: 'color-mix(in srgb, var(--danger) 18%, transparent)',
  color: 'var(--danger)',
  fontSize: 12,
  fontWeight: 800,
  flexShrink: 0,
};

const HEADER_TITLE_STYLE: CSSProperties = {
  fontSize: 12,
  fontWeight: 700,
  color: 'var(--fg-strong)',
};

const HEADER_COUNT_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  minHeight: 16,
  padding: '0 8px',
  borderRadius: 999,
  background: 'color-mix(in srgb, var(--danger) 18%, transparent)',
  color: 'var(--danger)',
  fontSize: 10,
  fontWeight: 700,
  fontVariantNumeric: 'tabular-nums',
};

const LIST_STYLE: CSSProperties = {
  display: 'grid',
  gap: 8,
};

const ITEM_STYLE: CSSProperties = {
  display: 'grid',
  gap: 4,
  padding: '8px 12px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--border-default) 45%, transparent)',
  background: 'color-mix(in srgb, var(--bg-base) 60%, transparent)',
};

const ITEM_TOP_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
};

const ITEM_LAYER_STYLE: CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  color: 'var(--fg-strong)',
};

const ITEM_META_STYLE: CSSProperties = {
  fontSize: 10,
  color: 'var(--fg-muted)',
};

const ITEM_REASON_STYLE: CSSProperties = {
  margin: 0,
  fontSize: 12,
  color: 'var(--fg-default)',
  lineHeight: 1.55,
  wordBreak: 'break-word',
};

/**
 * 失败原因常是两条并排的校验串（T005…；T009…），整段展开会把卡片撑到 200px+。
 * 默认折两行，完整内容留在 title 与 `errors` 的展开按钮里。
 */
const ITEM_REASON_CLAMPED_STYLE: CSSProperties = {
  ...ITEM_REASON_STYLE,
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
};

const ITEM_REASON_TOGGLE_STYLE: CSSProperties = {
  appearance: 'none',
  border: 'none',
  padding: 0,
  color: 'var(--accent)',
  fontSize: 11,
  fontWeight: 600,
  lineHeight: 1.4,
  cursor: 'pointer',
  justifySelf: 'start',
};

const ITEM_RETRY_ERROR_STYLE: CSSProperties = {
  margin: 0,
  padding: '4px 8px',
  borderRadius: 8,
  background: 'color-mix(in srgb, var(--danger) 10%, transparent)',
  color: 'var(--danger)',
  fontSize: 11,
  lineHeight: 1.5,
  overflowWrap: 'anywhere',
};

const ITEM_FOOTER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
};

const ITEM_HINT_STYLE: CSSProperties = {
  fontSize: 10,
  color: 'var(--fg-muted)',
  lineHeight: 1.5,
};

const RETRY_BTN_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '4px 12px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--accent) 40%, transparent)',
  color: 'var(--accent)',
  fontSize: 11,
  fontWeight: 700,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

interface RetryFailureState {
  itemId: string;
  message: string;
}

function formatRetryErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0) {
      return `重试失败：${message}`;
    }
  } else if (typeof error === 'string' && error.trim().length > 0) {
    return `重试失败：${error.trim()}`;
  }
  return '重试失败，请稍后再试。';
}

async function runTabFailureRetryOnce(ctx: {
  item: TeamTabFailureItem;
  setRetryingId: (id: string | null) => void;
  setRetryError: (state: RetryFailureState | null) => void;
  run: () => Promise<unknown>;
}): Promise<void> {
  ctx.setRetryError(null);
  ctx.setRetryingId(ctx.item.id);
  try {
    await ctx.run();
  } catch (error) {
    ctx.setRetryError({
      itemId: ctx.item.id,
      message: formatRetryErrorMessage(error),
    });
  } finally {
    ctx.setRetryingId(null);
  }
}

export interface TeamTabFailureSummaryProps {
  handoffs: readonly TeamTabFailureHandoffSnapshot[];
  taskFailedCount?: number;
  /** 重试单个失败 handoff；不传时只展示失败信息，不渲染重试按钮。 */
  onRetryHandoff?: (item: TeamTabFailureItem) => Promise<unknown> | unknown;
  style?: CSSProperties;
}

export function TeamTabFailureSummary({
  handoffs,
  taskFailedCount = 0,
  onRetryHandoff,
  style,
}: TeamTabFailureSummaryProps) {
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<RetryFailureState | null>(null);
  const [expandedIds, setExpandedIds] = useState<readonly string[]>([]);
  const items = useMemo(
    () => buildTeamTabFailureItems({ handoffs, taskFailedCount }),
    [handoffs, taskFailedCount],
  );

  if (items.length === 0) {
    return null;
  }

  const handleRetry = (item: TeamTabFailureItem) => {
    if (!onRetryHandoff || retryingId !== null) return;
    void runTabFailureRetryOnce({
      item,
      setRetryingId,
      setRetryError,
      run: async () => onRetryHandoff(item),
    });
  };

  return (
    <section
      data-testid="team-tab-failure-summary"
      role="region"
      aria-label="当前任务失败摘要"
      style={{ ...ROOT_STYLE, ...style }}
    >
      <div style={HEADER_STYLE}>
        <span style={HEADER_ICON_STYLE} aria-hidden>
          !
        </span>
        <span style={HEADER_TITLE_STYLE}>当前有任务执行失败</span>
        <span style={HEADER_COUNT_STYLE}>{items.length}</span>
      </div>
      <div style={LIST_STYLE}>
        {items.map((item) => {
          const retrying = retryingId === item.id;
          const reasonExpanded = expandedIds.includes(item.id);
          const reasonIsLong = item.reason.length > 90 || item.reason.includes('\n');
          return (
            <div key={item.id} style={ITEM_STYLE}>
              <div style={ITEM_TOP_ROW_STYLE}>
                <span style={ITEM_LAYER_STYLE}>{item.transitionLabel}</span>
                {item.retryCount > 0 ? (
                  <span style={ITEM_META_STYLE}>已重试 {item.retryCount} 次</span>
                ) : null}
              </div>
              <p
                style={
                  reasonIsLong && !reasonExpanded ? ITEM_REASON_CLAMPED_STYLE : ITEM_REASON_STYLE
                }
                title={reasonIsLong ? item.reason : undefined}
              >
                {item.reason}
              </p>
              {reasonIsLong ? (
                <button
                  type="button"
                  className="team-v2-control team-v2-control--transparent"
                  style={ITEM_REASON_TOGGLE_STYLE}
                  onClick={() =>
                    setExpandedIds((ids) =>
                      ids.includes(item.id)
                        ? ids.filter((id) => id !== item.id)
                        : [...ids, item.id],
                    )
                  }
                  aria-expanded={reasonExpanded}
                >
                  {reasonExpanded ? '收起完整原因' : '展开完整原因'}
                </button>
              ) : null}
              <div style={ITEM_FOOTER_STYLE}>
                <span style={ITEM_HINT_STYLE}>
                  {item.recoverable
                    ? '可重试失败：会自动续接未完成的任务。'
                    : '可回到对话区回复「继续」，团队会按原任务目标续接。'}
                </span>
                {item.recoverable && item.handoffId && onRetryHandoff ? (
                  <button
                    type="button"
                    className="team-v2-control team-v2-control--accent-soft"
                    onClick={() => handleRetry(item)}
                    disabled={retryingId !== null}
                    aria-label={`重试失败任务 ${item.handoffId}`}
                    style={{
                      ...RETRY_BTN_STYLE,
                      opacity: retryingId !== null ? 0.6 : 1,
                      cursor: retryingId !== null ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {retrying ? '重试中…' : '↻ 重试'}
                  </button>
                ) : null}
              </div>
              {retryError && retryError.itemId === item.id ? (
                <p role="alert" style={ITEM_RETRY_ERROR_STYLE}>
                  {retryError.message}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
