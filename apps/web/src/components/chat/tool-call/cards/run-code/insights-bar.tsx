import { RUN_CODE_KIND_LABELS, type RunCodeCallKind, type RunCodeToolGroup } from './insights.js';

/**
 * 执行概览：把「N 次子调用」压成几条可扫读的指标 + 一条工具分布条。
 *
 * ## 它回答的问题
 *
 * 101 行子调用平铺时，用户看不出**这批调用是什么构成**——而「读了 100 个文件」
 * 与「写了 3 个文件」的风险完全不同，在列表里却长得一模一样。这里把构成画成
 * 占比条：谁占多数、有没有写操作，一眼可见。
 *
 * ## 两条取舍
 *
 * 1. **分布条只在 ≥2 个工具时画**。单一工具占 100% 的色块没有信息量，反而多占
 *    一行高度（与耗时条同一口径）。
 * 2. **只展示前 6 个工具**，其余合并成「其余 N 个」。真实会话里工具种类可能有十几
 *    种，全画出来每段不足 1px，等于一条灰线。
 *
 * ## 这里**只**回答「这批调用是什么性质」
 *
 * 「耗时」归标题行（收起态也要看见）、「结论体量」归结论区标题（它描述的是结论，
 * 不是调用构成）。两者曾经也被塞进这行 chips，结果一张卡上 `1.9s` 与 `736 字符`
 * 各出现两次，读者要在两处相同信息之间反复确认「这是不是同一件事」。calls 构成与
 * 失败数则相反：它们在收起态看不到，只有展开后才有意义，属于本行。
 */

/** 分布条最多画几段（其余合并）。 */
const MAX_DISTRIBUTION_SEGMENTS = 6;

export function RunCodeInsights({
  kindCounts,
  toolGroups,
  errorCount,
}: {
  kindCounts: Array<{ kind: RunCodeCallKind; count: number }>;
  toolGroups: RunCodeToolGroup[];
  errorCount: number;
}) {
  const totalCalls = kindCounts.reduce((sum, entry) => sum + entry.count, 0);
  // 没有子调用时整块不渲染：此时「这批调用是什么性质」无从谈起，而耗时与结论体量
  // 各有自己的落点（标题行 / 结论区标题），不靠这里兜底。
  if (totalCalls === 0 && errorCount === 0) return null;

  const distribution = buildDistribution(toolGroups);

  return (
    <div className="tool-call-run-code-insights">
      <div className="tool-call-run-code-insights-chips">
        {kindCounts.map((entry) => (
          <span
            className="tool-call-run-code-chip"
            data-kind={entry.kind}
            key={entry.kind}
            title={`${RUN_CODE_KIND_LABELS[entry.kind]}类工具调用 ${entry.count} 次`}
          >
            {RUN_CODE_KIND_LABELS[entry.kind]} {entry.count}
          </span>
        ))}
        {errorCount > 0 && (
          <span className="tool-call-run-code-chip" data-tone="danger">
            失败 {errorCount}
          </span>
        )}
      </div>

      {distribution.length >= 2 && (
        <div
          className="tool-call-run-code-distribution"
          role="img"
          aria-label={`${totalCalls} 次调用按工具分布`}
        >
          {distribution.map((segment) => (
            <span
              className="tool-call-run-code-distribution-segment"
              data-kind={segment.kind}
              key={segment.key}
              style={{ flexGrow: segment.count }}
              title={`${segment.label} · ${segment.count} 次`}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface DistributionSegment {
  key: string;
  label: string;
  kind: RunCodeCallKind;
  count: number;
}

/**
 * 分布条的分段。
 *
 * 输入已经是「按失败数 / 数量」排过序的聚合结果，这里只做**截断 + 合并**：
 * 前 6 个工具各占一段，剩余合成一段「其余 N 个」。合并段的 `kind` 取 `other`，
 * 避免把一堆不同类别的调用染成某一种语义色（那会误导「这次主要是写操作」）。
 */
function buildDistribution(groups: readonly RunCodeToolGroup[]): DistributionSegment[] {
  if (groups.length === 0) return [];
  const visible = groups.slice(0, MAX_DISTRIBUTION_SEGMENTS);
  const segments: DistributionSegment[] = visible.map((group) => ({
    key: group.tool,
    label: group.tool,
    kind: group.kind,
    count: group.count,
  }));
  const rest = groups.slice(MAX_DISTRIBUTION_SEGMENTS);
  if (rest.length > 0) {
    segments.push({
      key: '__rest__',
      label: `其余 ${rest.length} 个工具`,
      kind: 'other',
      count: rest.reduce((sum, group) => sum + group.count, 0),
    });
  }
  return segments;
}
