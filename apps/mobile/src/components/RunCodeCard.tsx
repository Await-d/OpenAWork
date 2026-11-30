import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { MobileRunCodeCall } from '../chat/chat-message-content';
import { describeRunCodeCall } from '../chat/run-code-display';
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
export function RunCodeCard({ call }: { call: MobileRunCodeCall }) {
  const [showDetails, setShowDetails] = useState(false);
  const display = describeRunCodeCall(call);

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
        <Text style={styles.title}>run_code</Text>
        <Text style={styles.meta}>{display.headerMeta}</Text>
      </View>

      {display.resultText.length > 0 ? (
        <Text
          style={[styles.result, display.failed ? styles.resultFailed : null]}
          numberOfLines={12}
        >
          {display.resultText}
        </Text>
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
          {display.calls.map((row, index) => (
            <View key={`${row.tool}-${index}`} style={styles.callRow}>
              <View style={styles.callHeader}>
                <Text style={styles.callTool}>{row.tool}</Text>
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
              {row.preview.length > 0 ? (
                <Text style={styles.callPreview} numberOfLines={3}>
                  {row.preview}
                </Text>
              ) : null}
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
  callRow: {
    borderTopColor: colors.lineSubtle,
    borderTopWidth: 1,
    paddingTop: 6,
  },
  callHeader: {
    alignItems: 'baseline',
    flexDirection: 'row',
    gap: 6,
    justifyContent: 'space-between',
  },
  callTool: {
    color: colors.textStrong,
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
