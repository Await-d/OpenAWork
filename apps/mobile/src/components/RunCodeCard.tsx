import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { RUN_CODE_DISPLAY_NAME } from '../chat/activity-labels';
import type { MobileRunCodeCall } from '../chat/chat-message-content';
import { describeRunCodeCall } from '../chat/run-code-display';
import {
  canLoadSubCallOutput,
  formatFullOutputForMobile,
  shouldOfferRetry,
  type SubCallOutputState,
} from '../chat/sub-call-output-state';
import { useSubCallOutputLoader } from '../chat/use-sub-call-output-loader';
import { colors } from '../theme/colors';
import { radii } from '../theme/radii';

/**
 * 移动端的 `run_code` 结果卡。
 *
 * 移动端此前把工具调用渲染成一行 `工具：run_code`，看不出它跑了几次、结论是什么、
 * 为什么失败 —— 而 `run_code` 恰恰最需要这些信息（它自己编排了多次子调用）。
 *
 * 这里只负责「怎么画」；「显示什么」全在 `run-code-display.ts` 的纯函数里，
 * 那份可以被直接测到（本包没有组件测试设施）。
 *
 * 屏幕有限，所以分两层：
 *   - **常驻**：结论、失败说明、降级提示、截断提示。前两个是「发生了什么」，
 *     后两个是「我看到的是不是全部 / 能不能信」—— 这四条藏起来就等于信息丢失。
 *   - **折叠**：子调用明细、日志、代码。这些是核查用的，需要时再展开。
 */
export function RunCodeCard({
  call,
  sessionId,
}: {
  call: MobileRunCodeCall;
  /** 取全文必需：落盘目录按会话隔离。缺省时「完整输出」入口不出现。 */
  sessionId?: string;
}) {
  const [showDetails, setShowDetails] = useState(false);
  // 长结论默认折叠：手机屏窄，一段 40 行的 JSON 会把下面的失败说明 / 日志全顶出屏外。
  const [resultExpanded, setResultExpanded] = useState(false);
  const display = describeRunCodeCall(call);
  const subCallOutput = useSubCallOutputLoader({
    ...(sessionId === undefined ? {} : { sessionId }),
    toolCallId: call.toolCallId,
  });

  const hasDetails = display.calls.length > 0 || display.logs.length > 0 || display.code.length > 0;
  const detailsHint = [
    display.calls.length > 0 ? `${display.calls.length} 次子调用` : '',
    display.logs.length > 0 ? `${display.logs.length} 行日志` : '',
  ]
    .filter((item) => item.length > 0)
    .join(' · ');

  return (
    <View style={[styles.card, display.failed ? styles.cardFailed : null]}>
      <View style={styles.header}>
        {/* 与 Web 卡片、活动面板同口径：对外一律叫「运行代码」，不摊内部工具名。 */}
        <Text style={styles.title}>{RUN_CODE_DISPLAY_NAME}</Text>
        <Text style={styles.meta}>{display.headerMeta}</Text>
      </View>

      {/* 执行概览：读/写/命令构成 + 失败数 + 结论体量。
          100 次 read 与 3 次 write 在平铺列表里长得一样，风险却完全不同——
          手机屏幕更窄，更需要先把「这批调用是什么性质」压成一行。 */}
      {display.insightChips.length > 0 ? (
        <View style={styles.insightsRow}>
          {display.insightChips.map((chip) => (
            <View key={`${chip.tone}-${chip.label}`} style={styles.chip}>
              <Text
                style={[
                  styles.chipText,
                  chip.tone === 'read' ? styles.chipTextRead : null,
                  chip.tone === 'write' ? styles.chipTextWrite : null,
                  chip.tone === 'bash' ? styles.chipTextBash : null,
                  chip.tone === 'failed' ? styles.chipTextFailed : null,
                ]}
              >
                {chip.count > 0 ? `${chip.label} ${chip.count}` : chip.label}
                {chip.tone === 'muted' && display.resultSizeLabel.length > 0
                  ? ` ${display.resultSizeLabel}`
                  : ''}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {/* 解析失败：只有这一种情况允许铺原始报文。
          「跑完了但没 return」不是解析失败，把它铺成 JSON 是最刺眼的那一坨。 */}
      {display.rawOutputText.length > 0 ? (
        <View style={styles.rawOutputBox}>
          <Text style={styles.rawOutputLabel}>原始输出</Text>
          <Text style={styles.rawOutputHint}>
            这份输出没能解析出结论字段，下面原样展示。常见原因是落库时被体积上限截断。
          </Text>
          <Text style={styles.result} numberOfLines={12}>
            {display.rawOutputText}
          </Text>
        </View>
      ) : display.resultEmpty && !display.failed ? (
        // 跑完却没有结论：空白会被读成「还没跑完」，必须显式说出来。
        <Text style={styles.resultEmpty}>脚本执行完毕，但没有 return 任何结论。</Text>
      ) : display.resultText.length > 0 ? (
        <Pressable
          accessibilityRole={display.resultLong ? 'button' : undefined}
          accessibilityState={display.resultLong ? { expanded: resultExpanded } : undefined}
          disabled={!display.resultLong}
          onPress={() => setResultExpanded((value) => !value)}
        >
          <Text
            style={[styles.result, display.failed ? styles.resultFailed : null]}
            numberOfLines={resultExpanded ? undefined : 12}
          >
            {display.resultText}
          </Text>
          {display.resultLong ? (
            <Text style={styles.resultToggle}>{resultExpanded ? '收起结论' : '展开完整结论'}</Text>
          ) : null}
        </Pressable>
      ) : null}

      {/* 失败说明常驻：只说「哪一类」不够，必须说清发生了什么、该改什么。 */}
      {display.failureMessage.length > 0 ? (
        <View style={styles.failureBox}>
          <Text style={styles.failureText}>{display.failureMessage}</Text>
        </View>
      ) : null}

      {/* 降级常驻：它决定「这份结论能不能直接信」，藏起来等于让用户误信。 */}
      {display.degradedNotice.length > 0 ? (
        <Text style={styles.degraded}>{display.degradedNotice}</Text>
      ) : null}

      {/* 截断常驻：不提示截断，用户会以为看到的是全部。 */}
      {display.truncatedNotice.length > 0 ? (
        <Text style={styles.truncated}>{display.truncatedNotice}</Text>
      ) : null}

      {hasDetails ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showDetails }}
          onPress={() => setShowDetails((value) => !value)}
          style={styles.toggle}
        >
          <Text style={styles.toggleText}>{showDetails ? '收起详情' : '展开详情'}</Text>
          {detailsHint.length > 0 ? <Text style={styles.toggleHint}>{detailsHint}</Text> : null}
        </Pressable>
      ) : null}

      {showDetails ? (
        <View style={styles.details}>
          {display.calls.map((row) => (
            <View key={`${row.tool}-${row.index}`} style={styles.callRow}>
              <View style={styles.callHeader}>
                {/* 序号用原始下标：它与「完整输出」的落盘文件名同源。 */}
                <Text style={styles.callIndex}>{row.index + 1}</Text>
                <Text style={styles.callIcon}>
                  {row.isError ? '✗' : row.status === 'skipped' ? '⊘' : '✓'}
                </Text>
                <Text style={styles.callTool} numberOfLines={1}>
                  {row.tool}
                </Text>
                <Text
                  style={[
                    styles.callStatus,
                    row.statusLabel === '失败' ? styles.callStatusError : null,
                  ]}
                >
                  {row.statusLabel}
                  {row.resumed ? ' · 已复用上次结果' : ''}
                  {row.durationMs === undefined ? '' : ` · ${row.durationMs}ms`}
                </Text>
              </View>
              {row.previewInline.length > 0 ? (
                <Text style={styles.callPreview} numberOfLines={3}>
                  {row.previewInline}
                </Text>
              ) : null}

              <SubCallFullOutput
                state={subCallOutput.getState(row.index)}
                canLoad={canLoadSubCallOutput({
                  ...(sessionId === undefined ? {} : { sessionId }),
                  toolCallId: call.toolCallId,
                  index: row.index,
                })}
                onLoad={() => subCallOutput.load(row.index)}
              />
            </View>
          ))}

          {display.logs.length > 0 ? (
            <Text style={styles.logs}>{display.logs.join('\n')}</Text>
          ) : null}

          {display.code.length > 0 ? <Text style={styles.code}>{display.code}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * 子调用行尾的全文入口。
 *
 * 四态分开是刻意的：「没有这份全文」（过保留期）与「取失败」必须长得不一样 ——
 * 前者给重试只会让用户对不存在的东西反复点。
 */
function SubCallFullOutput({
  state,
  canLoad,
  onLoad,
}: {
  state: SubCallOutputState;
  canLoad: boolean;
  onLoad: () => void;
}) {
  if (!canLoad) return null;

  if (state.status === 'ready') {
    const preview = formatFullOutputForMobile(state.text);
    return (
      <View style={styles.fullOutputBox}>
        <Text style={styles.fullOutputLabel}>完整输出</Text>
        <Text style={styles.fullOutputText}>{preview.visible}</Text>
        {preview.truncated ? (
          <Text style={styles.fullOutputHint}>
            仅显示前 {preview.visible.length} 个字符，全文共 {preview.totalChars} 个字符。
          </Text>
        ) : null}
      </View>
    );
  }

  if (state.status === 'missing') {
    return <Text style={styles.fullOutputHint}>完整输出已过保留期，无法查看。</Text>;
  }

  if (state.status === 'loading') {
    return <Text style={styles.fullOutputHint}>正在取回完整输出…</Text>;
  }

  return (
    <Pressable accessibilityRole="button" onPress={onLoad} style={styles.fullOutputToggle}>
      <Text style={styles.fullOutputLink}>
        {shouldOfferRetry(state) ? '取回失败，重试' : '完整输出'}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surfaceSoft,
    borderColor: colors.lineSubtle,
    borderLeftWidth: 2,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 6,
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  cardFailed: {
    borderLeftColor: colors.danger,
  },
  header: {
    alignItems: 'baseline',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between',
  },
  title: {
    color: colors.textStrong,
    fontSize: 12,
    fontWeight: '600',
  },
  meta: {
    color: colors.textSubtle,
    fontSize: 11,
    flexShrink: 1,
    textAlign: 'right',
  },
  result: {
    color: colors.textDefault,
    fontFamily: 'monospace',
    fontSize: 11,
    lineHeight: 16,
  },
  resultFailed: {
    color: colors.danger,
  },
  resultEmpty: {
    color: colors.textMuted,
    fontSize: 11,
    lineHeight: 16,
  },
  resultToggle: {
    color: colors.aux,
    fontSize: 10.5,
    marginTop: 2,
    textDecorationLine: 'underline',
  },
  failureBox: {
    borderLeftColor: colors.dangerBorder,
    borderLeftWidth: 2,
    paddingLeft: 8,
  },
  failureText: {
    color: colors.danger,
    fontSize: 11,
    lineHeight: 16,
  },
  degraded: {
    color: colors.warning,
    fontSize: 11,
    lineHeight: 16,
  },
  truncated: {
    color: colors.textSubtle,
    fontSize: 10.5,
    lineHeight: 15,
  },
  toggle: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    flexDirection: 'row',
    gap: 6,
    paddingVertical: 2,
  },
  toggleText: {
    color: colors.accent,
    fontSize: 11,
  },
  toggleHint: {
    color: colors.textSubtle,
    fontSize: 10.5,
  },
  details: {
    gap: 8,
  },
  insightsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
  },
  chip: {
    backgroundColor: colors.bgBase,
    borderColor: colors.lineSubtle,
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  chipText: {
    color: colors.textMuted,
    fontSize: 10,
  },
  chipTextRead: {
    color: colors.aux,
  },
  chipTextWrite: {
    color: colors.warning,
  },
  chipTextBash: {
    color: colors.accent,
  },
  chipTextFailed: {
    color: colors.danger,
  },
  rawOutputBox: {
    borderLeftColor: colors.warningBorder,
    borderLeftWidth: 2,
    gap: 3,
    paddingLeft: 8,
  },
  rawOutputLabel: {
    color: colors.textStrong,
    fontSize: 10.5,
    fontWeight: '600',
  },
  rawOutputHint: {
    color: colors.textSubtle,
    fontSize: 10,
    lineHeight: 14,
  },
  callRow: {
    borderTopColor: colors.lineSubtle,
    borderTopWidth: 1,
    paddingTop: 6,
  },
  callHeader: {
    alignItems: 'baseline',
    flexDirection: 'row',
    /* 允许换行：窄屏下 `index + 图标 + 长工具名 + 状态` 拼起来会超过一行宽度。 */
    flexWrap: 'wrap',
    gap: 5,
  },
  callIndex: {
    color: colors.textSubtle,
    fontFamily: 'monospace',
    fontSize: 9.5,
    minWidth: 16,
    textAlign: 'right',
  },
  callIcon: {
    color: colors.textSubtle,
    fontSize: 9.5,
    width: 10,
  },
  callTool: {
    color: colors.textStrong,
    /* RN 默认 `flexShrink: 0`，长工具名（如 `team_workspace_manage`）会把
       同一行的状态文本顶出屏幕。 */
    flexShrink: 1,
    fontFamily: 'monospace',
    fontSize: 11,
  },
  callStatus: {
    color: colors.textSubtle,
    flexShrink: 1,
    fontSize: 10.5,
    textAlign: 'right',
  },
  callStatusError: {
    color: colors.danger,
  },
  callPreview: {
    color: colors.textMuted,
    fontFamily: 'monospace',
    fontSize: 10.5,
    lineHeight: 15,
    marginTop: 2,
  },
  logs: {
    backgroundColor: colors.bgBase,
    borderRadius: radii.sm,
    color: colors.textMuted,
    fontFamily: 'monospace',
    fontSize: 10,
    lineHeight: 15,
    padding: 8,
  },
  fullOutputToggle: {
    alignSelf: 'flex-start',
    paddingVertical: 2,
  },
  fullOutputLink: {
    color: colors.aux,
    fontSize: 10.5,
    textDecorationLine: 'underline',
  },
  fullOutputHint: {
    color: colors.textSubtle,
    fontSize: 10.5,
    marginTop: 2,
  },
  fullOutputBox: {
    backgroundColor: colors.bgBase,
    borderRadius: radii.sm,
    marginTop: 4,
    padding: 8,
  },
  fullOutputLabel: {
    color: colors.textSubtle,
    fontSize: 10,
    marginBottom: 2,
  },
  fullOutputText: {
    color: colors.textMuted,
    fontFamily: 'monospace',
    fontSize: 10,
    lineHeight: 15,
  },
  code: {
    backgroundColor: colors.bgBase,
    borderRadius: radii.sm,
    color: colors.textMuted,
    fontFamily: 'monospace',
    fontSize: 10,
    lineHeight: 15,
    padding: 8,
  },
});
