import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { MobileRunCodeCall } from '../chat/chat-message-content';
import { colors } from '../theme/colors';
import { radii } from '../theme/radii';

/**
 * 移动端的 `run_code` 结果卡。
 *
 * 移动端此前把工具调用渲染成一行 `工具：run_code`，看不出它跑了几次、结论是什么、
 * 为什么失败 —— 而 `run_code` 恰恰是最需要这些信息的一个（它自己编排了多次子调用）。
 *
 * 信息层级与 Web 卡片一致，但按手机屏幕收窄：**结论与失败原因常驻**（这是要用来看的），
 * 代码折叠（这是要用来核的）。两者不能都常驻，否则一屏放不下任何对话。
 */

const FAILURE_LABELS: Record<string, string> = {
  exception: '执行异常',
  timeout: '执行超时',
  'pending-approval': '等待审批',
  'call-limit': '子调用次数超限',
  'blocked-tool': '调用了禁止的工具',
  'invalid-output': '返回值无法序列化',
  'replay-divergence': '重放不一致，副作用可能重复',
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function RunCodeCard({ call }: { call: MobileRunCodeCall }) {
  const [showCode, setShowCode] = useState(false);

  const output = asRecord(call.output);
  const code = readString(call.input['code']);

  const rawResult = output?.['result'];
  const resultText =
    typeof rawResult === 'string'
      ? rawResult
      : rawResult === undefined || rawResult === null
        ? ''
        : JSON.stringify(rawResult, null, 2);

  const failure = asRecord(output?.['failure']);
  const failureKind = readString(failure?.['kind']);
  const failureMessage = readString(failure?.['message']);
  const totalCalls = typeof output?.['totalCalls'] === 'number' ? output['totalCalls'] : 0;
  const failed = output?.['ok'] === false || call.isError;

  const headerMeta = [
    totalCalls > 0 ? `${totalCalls} 次子调用` : '无子调用',
    failureKind.length > 0 ? (FAILURE_LABELS[failureKind] ?? failureKind) : '',
  ]
    .filter((item) => item.length > 0)
    .join(' · ');

  return (
    <View style={[styles.card, failed ? styles.cardFailed : null]}>
      <View style={styles.header}>
        <Text style={styles.title}>run_code</Text>
        <Text style={styles.meta}>{headerMeta}</Text>
      </View>

      {/* 结论常驻：模型与用户的共同依据，藏在折叠区里等于没有。 */}
      {resultText.length > 0 ? (
        <Text style={[styles.result, failed ? styles.resultFailed : null]} numberOfLines={12}>
          {resultText}
        </Text>
      ) : null}

      {/* 失败说明常驻：只说「哪一类」不够，必须说清发生了什么、该改什么。 */}
      {failureMessage.length > 0 ? (
        <View style={styles.failureBox}>
          <Text style={styles.failureText}>{failureMessage}</Text>
        </View>
      ) : null}

      {code.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showCode }}
          onPress={() => setShowCode((value) => !value)}
          style={styles.toggle}
        >
          <Text style={styles.toggleText}>{showCode ? '收起代码' : '查看代码'}</Text>
        </Pressable>
      ) : null}

      {showCode && code.length > 0 ? <Text style={styles.code}>{code}</Text> : null}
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
