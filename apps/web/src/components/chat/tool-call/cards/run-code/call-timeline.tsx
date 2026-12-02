import { formatElapsed } from '../../shared/format.js';
import type { RunCodeTimelineSegment } from './view-model.js';

/**
 * 子调用耗时条。
 *
 * ## 它回答的问题
 *
 * 子调用是**顺序**执行的（`batch` 才是并发），所以一次 PTC 调用慢，几乎总是慢在
 * 某一步。原先只有一列「工具 | 状态 | 12ms」，用户得自己在心里把 20 行数字加起来
 * 才知道时间花在哪。这里把同一组数字画成占比条：谁占了多半条，一眼就看到。
 *
 * ## 两条硬约束
 *
 * 1. **缺耗时的行不隐藏**。历史数据 / 实时行可能没有 `durationMs`，它们仍占一段
 *    （最小宽度 + 斜纹底），否则「时间线里少一步」会被误读成「这一步没执行」。
 * 2. **只有 1 步时不画**。一条 100% 的色块没有任何信息量，反而多占一行高度。
 */

function shareLabel(ratio: number): string {
  if (ratio <= 0) return '耗时未知';
  const percent = Math.round(ratio * 100);
  return `${percent}%`;
}

/** 最慢的一步（只在确实有耗时数据时返回）。 */
function resolveBottleneck(
  segments: readonly RunCodeTimelineSegment[],
): RunCodeTimelineSegment | undefined {
  let slowest: RunCodeTimelineSegment | undefined;
  for (const segment of segments) {
    if (segment.durationMs <= 0) continue;
    if (!slowest || segment.durationMs > slowest.durationMs) slowest = segment;
  }
  return slowest;
}

export function RunCodeCallTimeline({
  segments,
  totalMs,
}: {
  segments: readonly RunCodeTimelineSegment[];
  totalMs: number;
}) {
  if (segments.length < 2 || totalMs <= 0) return null;
  const bottleneck = resolveBottleneck(segments);
  // 只有一步有耗时数据时，「最慢」等于「唯一测到的」，说出来没有意义。
  const measured = segments.filter((segment) => segment.durationMs > 0).length;

  return (
    <div className="tool-call-run-code-timeline">
      <div
        className="tool-call-run-code-timeline-bar"
        role="img"
        aria-label={`${segments.length} 次子调用的耗时占比`}
      >
        {segments.map((segment) => (
          <span
            className="tool-call-run-code-timeline-segment"
            data-status={segment.status}
            key={`${segment.index}-${segment.tool}`}
            style={{ flexGrow: segment.durationMs > 0 ? segment.durationMs : 0 }}
            title={`${segment.tool} · ${segment.statusLabel} · ${
              segment.durationMs > 0 ? formatElapsed(segment.durationMs) : '耗时未知'
            }（${shareLabel(segment.ratio)}）`}
          />
        ))}
      </div>
      <div className="tool-call-run-code-timeline-meta">
        <span>总计 {formatElapsed(totalMs)}</span>
        {bottleneck && measured >= 2 ? (
          <span className="tool-call-run-code-timeline-bottleneck">
            最慢 {bottleneck.tool} · {formatElapsed(bottleneck.durationMs)}（
            {shareLabel(bottleneck.ratio)}）
          </span>
        ) : null}
      </div>
    </div>
  );
}
