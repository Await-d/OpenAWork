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
 * 手机上必须做取舍：**结论与失败说明常驻**（要用来看），代码折叠（要用来核）。
 * 两者都常驻会让一屏放不下任何对话。
 */
export function RunCodeCard({ call }: { call: MobileRunCodeCall }) {
  const [showCode, setShowCode] = useState(false);
  const display = describeRunCodeCall(call);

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

      {display.code.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showCode }}
          onPress={() => setShowCode((value) => !value)}
          style={styles.toggle}
        >
          <Text style={styles.toggleText}>{showCode ? '收起代码' : '查看代码'}</Text>
        </Pressable>
      ) : null}

      {showCode && display.code.length > 0 ? <Text style={styles.code}>{display.code}</Text> : null}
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
  toggle: {
    alignSelf: 'flex-start',
    paddingVertical: 2,
  },
  toggleText: {
    color: colors.accent,
    fontSize: 11,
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
