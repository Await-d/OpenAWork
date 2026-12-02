import { CopyBtn } from './copy-btn.js';
import { usePreferenceDrivenExpanded } from './use-preference-driven-expanded.js';
import { useIsInsideExpandedToolCard } from './tool-card-expansion.js';

/**
 * Generic monospace output block with line-count + copy button + truncation
 * fallback. Used as the universal last-resort renderer when no domain-aware
 * preview matches.
 *
 * Outputs longer than `maxChars` are collapsed by default with a gradient
 * fade-out and an expand button. This prevents long shell outputs or JSON
 * dumps from dominating the chat viewport. Inside an expanded tool card the
 * output renders in full — no secondary expand step.
 */
export function ExpandableOutput({
  text,
  maxChars = 400,
  maxLines = 12,
  defaultExpanded = false,
  compact = false,
}: {
  text: string;
  maxChars?: number;
  maxLines?: number;
  defaultExpanded?: boolean;
  compact?: boolean;
}) {
  const lines = text.split('\n');
  const lineCount = lines.length;
  const charCount = text.length;
  const isLongByChars = charCount > maxChars;
  const isLongByLines = lineCount > maxLines;
  const isLong = isLongByChars || isLongByLines;

  // 必须随偏好变化（`usePreferenceDrivenExpanded`，与 `useState` 签名一致）：
  // 切到「完全不折叠」后，已挂载的输出块也要跟着展开。
  const [expanded, setExpanded] = usePreferenceDrivenExpanded(defaultExpanded);
  const isInsideExpandedCard = useIsInsideExpandedToolCard();
  const effectiveExpanded = expanded || isInsideExpandedCard;

  const displayed = (() => {
    if (!isLong || effectiveExpanded) return text;
    // Truncate by lines first (more readable), then by chars as fallback
    if (isLongByLines) {
      const truncated = lines.slice(0, maxLines).join('\n');
      return truncated.length > maxChars ? `${truncated.slice(0, maxChars)}` : truncated;
    }
    return text.slice(0, maxChars);
  })();

  return (
    <div className={compact ? 'tool-output-compact' : 'tool-output'}>
      <div className="tool-output-header">
        <span className="tool-output-meta">
          {lineCount} 行 · {formatSize(charCount)}
        </span>
        <CopyBtn text={text} />
      </div>
      <div style={{ position: 'relative', overflow: 'hidden' }}>
        <pre className={compact ? 'tool-output-pre-compact' : 'tool-output-pre'}>{displayed}</pre>
        {/* Gradient fade when collapsed */}
        {isLong && !effectiveExpanded && (
          <div
            aria-hidden="true"
            className="tool-output-fade"
            style={{
              position: 'absolute',
              bottom: 0,
              left: 0,
              right: 0,
              background: 'linear-gradient(transparent, var(--bg-overlay)',
              pointerEvents: 'none',
            }}
          />
        )}
      </div>
      {isLong && !isInsideExpandedCard && (
        <button type="button" className="tool-output-toggle" onClick={() => setExpanded((v) => !v)}>
          {effectiveExpanded ? '收起' : `展开全部 (${lineCount} 行, ${formatSize(charCount)})`}
        </button>
      )}
    </div>
  );
}

function formatSize(chars: number): string {
  if (chars >= 1_000_000) return `${(chars / 1_000_000).toFixed(1)}M`;
  if (chars >= 1_000) return `${(chars / 1_000).toFixed(1)}K`;
  return `${chars} 字符`;
}
