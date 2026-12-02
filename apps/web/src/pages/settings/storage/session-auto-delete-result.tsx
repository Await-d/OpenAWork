import type { SessionAutoDeleteSweepOutcome } from '@openAwork/web-client';
import { formatServerDateTime } from '@openAwork/shared';
import { buildSkipReasonRows, summarizeSweepResult } from './session-auto-delete-labels.js';

interface SessionAutoDeleteResultProps {
  outcome: SessionAutoDeleteSweepOutcome;
}

/**
 * 一轮 sweep 的结果面板。
 *
 * 结论常驻、明细折叠：用户点「预览」后唯一想立刻知道的是「会删多少」，
 * 跳过原因与 id 列表只有在他要追问「为什么这么少」时才需要。
 */
export function SessionAutoDeleteResult({ outcome }: SessionAutoDeleteResultProps) {
  const summary = summarizeSweepResult(outcome.result);
  const rows = buildSkipReasonRows(outcome.result.skipped);
  const skippedRoots = rows.reduce((total, row) => total + row.count, 0);
  const preview = outcome.result.previewSessionIds;
  return (
    <div className="session-auto-delete__result" role="status" aria-live="polite">
      <p
        className={
          summary.destructive
            ? 'session-auto-delete__headline session-auto-delete__headline--destructive'
            : 'session-auto-delete__headline'
        }
      >
        {outcome.result.dryRun ? '预览结果：' : '执行结果：'}
        {summary.headline}
      </p>
      <p className="session-auto-delete__detail">{summary.detail}</p>
      {rows.length > 0 ? (
        <details className="session-auto-delete__disclosure">
          <summary>跳过了 {skippedRoots} 个会话树</summary>
          <ul>
            {rows.map((row) => (
              <li key={row.key}>
                {row.label}
                <span className="session-auto-delete__count">{row.count}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {preview.length > 0 ? (
        <details className="session-auto-delete__disclosure">
          <summary>
            {outcome.result.dryRun ? '将要删除的会话 ID' : '已删除的会话 ID'}（{preview.length}）
          </summary>
          <ul>
            {preview.map((id) => (
              <li key={id}>
                <code>{id}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <p className="session-auto-delete__meta">
        保留天数 {outcome.idleDays} 天 · 完成于{' '}
        {formatServerDateTime(outcome.finishedAt, { fallback: outcome.finishedAt })}
      </p>
    </div>
  );
}
