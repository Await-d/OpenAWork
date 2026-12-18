import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { formatActivityStatsText } from '@openAwork/shared';
import type { MobileToolCallSummary } from '../chat/chat-message-content.js';
import { groupMobileToolNames, summarizeMobileActivity } from '../chat/activity-summary.js';
import { colors } from '../theme/colors';
import { radii } from '../theme/radii';

/**
 * 移动端消息的「活动折叠行」—— 对齐 Web 的紧凑统计行（`ExecutionTraceSection` 的
 * `+ N 命令 · M 编辑 · K 思考` 形态）。
 *
 * 折叠态只显示一行统计摘要；点击展开后按首次出现序列出工具名（同名合并 `× N`）。
 * 默认语义与 Web 默认档「回答完成后折叠」一致：**流式期间展开、结算后折叠**；
 * 用户手动点过就覆盖自动态（与 Web `useExecutionTraceCollapse` 的 override 同精神）。
 *
 * 展开列表里没有 `run_code`（由 `RunCodeCard` 呈现）、也没有思考块正文（`ReasoningBlock`
 * 已独立渲染）——统计行只是给它们报数，不重复承载内容。
 */
export function MessageActivitySummary({
  tools,
  thoughtCount,
  streaming = false,
}: {
  tools: readonly MobileToolCallSummary[];
  thoughtCount: number;
  streaming?: boolean;
}) {
  /** `null` = 没有手动覆盖，跟随「进行中展开 / 结算后折叠」。 */
  const [override, setOverride] = useState<boolean | null>(null);

  const counts = useMemo(() => summarizeMobileActivity(tools, thoughtCount), [tools, thoughtCount]);
  const summaryText = useMemo(() => formatActivityStatsText(counts), [counts]);
  const groups = useMemo(() => groupMobileToolNames(tools), [tools]);

  if (summaryText.length === 0) return null;

  const expandable = groups.length > 0;
  const expanded = expandable ? (override ?? streaming) : false;
  const actionLabel = expandable
    ? expanded
      ? `收起过程明细（${summaryText}）`
      : `展开过程明细（${summaryText}）`
    : summaryText;

  return (
    <View style={styles.wrap}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={actionLabel}
        accessibilityState={{ expanded, disabled: !expandable }}
        disabled={!expandable}
        onPress={() => setOverride(!expanded)}
        style={({ pressed }) => [styles.header, pressed && styles.headerPressed]}
      >
        <Text style={styles.summaryText}>{summaryText}</Text>
        {expandable ? <Text style={styles.chevron}>{expanded ? '▾' : '▸'}</Text> : null}
      </Pressable>
      {expanded ? (
        <View style={styles.detailList}>
          {groups.map((group) => (
            <Text key={group.toolName} style={styles.toolLine} numberOfLines={1}>
              工具：{group.toolName}
              {group.count > 1 ? ` × ${group.count}` : ''}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginBottom: 6,
    gap: 2,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    paddingVertical: 3,
    paddingHorizontal: 4,
    marginLeft: -4,
    borderRadius: radii.sm,
  },
  headerPressed: {
    backgroundColor: colors.surface2,
  },
  summaryText: {
    color: colors.textMuted,
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  chevron: {
    color: colors.textSubtle,
    fontSize: 11,
  },
  detailList: {
    gap: 2,
    paddingLeft: 10,
    paddingTop: 2,
  },
  toolLine: {
    color: colors.textMuted,
    fontSize: 11,
  },
});
