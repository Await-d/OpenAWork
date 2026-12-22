import type { AgentTeamsFooterStat } from '../runtime/data/team-runtime-types.js';

export interface TeamFusionSuperbarSummaryProps {
  readonly description: string;
  readonly footerLead: string;
  readonly footerStats: readonly AgentTeamsFooterStat[];
}

/**
 * 融合超级栏 trailing 描述过滤：leading 已展示当前会话标题，
 * 「当前会话：<title> · <status>」会与 leading 重复（状态由 TeamStatusBar 承担），
 * 这里只保留非会话类描述，避免同一行里标题出现两次。
 */
export function resolveFusionSummaryDescription(description: string): string {
  return description.startsWith('当前会话：') ? '' : description;
}

export function TeamFusionSuperbarSummary({
  description,
  footerLead,
  footerStats,
}: TeamFusionSuperbarSummaryProps) {
  // 0 值统计在待命 / 空闲态没有信息量：隐藏后顶部状态行只留真正有数的项
  //（例如「总 1」），避免一排「运行 0 / 等待 0」把关键信息淹没。
  const visibleStats = footerStats.filter((stat) => stat.value !== '0').slice(0, 3);
  const leadParts = splitFooterLead(footerLead);

  return (
    <section className="team-fusion-superbar-summary" aria-label="团队运行摘要">
      {footerLead ? (
        <span
          className="team-fusion-superbar-summary__lead"
          aria-label={footerLead}
          title={footerLead}
        >
          {leadParts ? (
            <>
              <span className="team-fusion-superbar-summary__lead-prefix">{leadParts.prefix}</span>
              <span className="team-fusion-superbar-summary__lead-separator" aria-hidden="true">
                {' / '}
              </span>
              <span className="team-fusion-superbar-summary__lead-core">{leadParts.core}</span>
            </>
          ) : (
            footerLead
          )}
        </span>
      ) : null}
      {visibleStats.map((stat) => (
        <span
          key={stat.label}
          className="team-fusion-superbar-summary__stat"
          title={`${stat.label} ${stat.value}`}
        >
          <span>{stat.label}</span>
          <strong>{stat.value}</strong>
        </span>
      ))}
      {description ? (
        <span className="team-fusion-superbar-summary__description" title={description}>
          {description}
        </span>
      ) : null}
    </section>
  );
}

function splitFooterLead(footerLead: string) {
  const separator = ' / ';
  const separatorIndex = footerLead.indexOf(separator);
  if (separatorIndex < 0) {
    return null;
  }

  const prefix = footerLead.slice(0, separatorIndex).trim();
  const core = footerLead.slice(separatorIndex + separator.length).trim();
  if (!prefix || !core) {
    return null;
  }

  return { core, prefix };
}
