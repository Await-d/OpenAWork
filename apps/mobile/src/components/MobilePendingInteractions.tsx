import { useState } from 'react';
import { ActivityIndicator, Text, TextInput, TouchableOpacity, View } from 'react-native';
import type { PendingPermissionRequest, PendingQuestionRequest } from '@openAwork/web-client';
import { colors } from '../theme/colors';

export interface MobilePendingInteractionsProps {
  /** 正在提交的 requestId；其余卡片按钮一并禁用，避免双端 / 双击重复提交。 */
  readonly busyRequestId: string | null;
  readonly onAnswerQuestion: (request: PendingQuestionRequest, answers: string[][]) => void;
  readonly onDismissQuestion: (request: PendingQuestionRequest) => void;
  readonly onReplyPermission: (
    request: PendingPermissionRequest,
    decision: 'once' | 'session' | 'reject',
  ) => void;
  readonly permissions: readonly PendingPermissionRequest[];
  readonly questions: readonly PendingQuestionRequest[];
}

function riskColor(riskLevel: PendingPermissionRequest['riskLevel']): string {
  if (riskLevel === 'high') return colors.danger;
  if (riskLevel === 'medium') return colors.warning;
  return colors.success;
}

function PermissionCard({
  busy,
  onReply,
  request,
}: {
  readonly busy: boolean;
  readonly onReply: (
    request: PendingPermissionRequest,
    decision: 'once' | 'session' | 'reject',
  ) => void;
  readonly request: PendingPermissionRequest;
}) {
  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderColor: colors.warningBorder,
        borderRadius: 12,
        borderWidth: 1,
        gap: 8,
        padding: 12,
      }}
    >
      <View style={{ alignItems: 'center', flexDirection: 'row', gap: 8 }}>
        <Text style={{ color: colors.textStrong, flex: 1, fontSize: 13, fontWeight: '700' }}>
          需要批准：{request.toolName}
        </Text>
        <Text
          style={{
            backgroundColor: colors.warningMuted,
            borderRadius: 99,
            color: riskColor(request.riskLevel),
            fontSize: 10,
            fontWeight: '700',
            paddingHorizontal: 7,
            paddingVertical: 2,
          }}
        >
          {request.riskLevel === 'high'
            ? '高风险'
            : request.riskLevel === 'medium'
              ? '中风险'
              : '低风险'}
        </Text>
      </View>
      <Text style={{ color: colors.textDefault, fontSize: 12, lineHeight: 18 }}>
        {request.reason}
      </Text>
      {request.previewAction ? (
        <Text style={{ color: colors.textMuted, fontSize: 11 }}>{request.previewAction}</Text>
      ) : null}
      {request.scope ? (
        <Text
          numberOfLines={2}
          style={{
            backgroundColor: colors.surface2,
            borderRadius: 6,
            color: colors.textMuted,
            fontFamily: 'monospace',
            fontSize: 10,
            paddingHorizontal: 8,
            paddingVertical: 5,
          }}
        >
          {request.scope}
        </Text>
      ) : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <TouchableOpacity
          accessibilityRole="button"
          disabled={busy}
          onPress={() => onReply(request, 'reject')}
          style={{
            borderColor: colors.dangerBorder,
            borderRadius: 8,
            borderWidth: 1,
            opacity: busy ? 0.5 : 1,
            paddingHorizontal: 12,
            paddingVertical: 7,
          }}
        >
          <Text style={{ color: colors.danger, fontSize: 12, fontWeight: '600' }}>拒绝</Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          disabled={busy}
          onPress={() => onReply(request, 'once')}
          style={{
            backgroundColor: colors.accent,
            borderRadius: 8,
            opacity: busy ? 0.5 : 1,
            paddingHorizontal: 12,
            paddingVertical: 7,
          }}
        >
          <Text style={{ color: colors.white, fontSize: 12, fontWeight: '700' }}>允许一次</Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          disabled={busy}
          onPress={() => onReply(request, 'session')}
          style={{
            backgroundColor: colors.accentMuted,
            borderColor: colors.accentBorder,
            borderRadius: 8,
            borderWidth: 1,
            opacity: busy ? 0.5 : 1,
            paddingHorizontal: 12,
            paddingVertical: 7,
          }}
        >
          <Text style={{ color: colors.accent, fontSize: 12, fontWeight: '600' }}>本会话允许</Text>
        </TouchableOpacity>
        {busy ? <ActivityIndicator color={colors.accent} size="small" /> : null}
      </View>
    </View>
  );
}

function QuestionCard({
  busy,
  onAnswer,
  onDismiss,
  request,
}: {
  readonly busy: boolean;
  readonly onAnswer: (request: PendingQuestionRequest, answers: string[][]) => void;
  readonly onDismiss: (request: PendingQuestionRequest) => void;
  readonly request: PendingQuestionRequest;
}) {
  const [answers, setAnswers] = useState<string[][]>(() =>
    request.questions.map((question) => (question.options.length === 0 ? [''] : [])),
  );

  function toggleOption(questionIndex: number, label: string): void {
    setAnswers((previous) => {
      const next = previous.map((answer) => [...answer]);
      const question = request.questions[questionIndex];
      if (!question) return previous;
      if (question.multiple) {
        const current = next[questionIndex] ?? [];
        next[questionIndex] = current.includes(label)
          ? current.filter((value) => value !== label)
          : [...current, label];
        return next;
      }
      next[questionIndex] = [label];
      return next;
    });
  }

  function updateText(questionIndex: number, value: string): void {
    setAnswers((previous) => {
      const next = previous.map((answer) => [...answer]);
      next[questionIndex] = [value];
      return next;
    });
  }

  const canSubmit = answers.every((answer) => answer.some((value) => value.trim().length > 0));

  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderColor: colors.auxBorder,
        borderRadius: 12,
        borderWidth: 1,
        gap: 10,
        padding: 12,
      }}
    >
      <View style={{ alignItems: 'center', flexDirection: 'row', gap: 8 }}>
        <Text style={{ color: colors.textStrong, flex: 1, fontSize: 13, fontWeight: '700' }}>
          {request.title || '需要你的回答'}
        </Text>
        <TouchableOpacity
          accessibilityRole="button"
          disabled={busy}
          onPress={() => onDismiss(request)}
          style={{ opacity: busy ? 0.5 : 1 }}
        >
          <Text style={{ color: colors.textMuted, fontSize: 11 }}>跳过</Text>
        </TouchableOpacity>
      </View>

      {request.questions.map((question, questionIndex) => {
        const selected = answers[questionIndex] ?? [];
        return (
          <View key={`${request.requestId}:${questionIndex}`} style={{ gap: 6 }}>
            {question.header ? (
              <Text style={{ color: colors.textMuted, fontSize: 10, fontWeight: '600' }}>
                {question.header}
              </Text>
            ) : null}
            <Text style={{ color: colors.textDefault, fontSize: 12, lineHeight: 18 }}>
              {question.question}
            </Text>
            {question.options.length > 0 ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {question.options.map((option) => {
                  const active = selected.includes(option.label);
                  return (
                    <TouchableOpacity
                      accessibilityRole="button"
                      disabled={busy}
                      key={option.label}
                      onPress={() => toggleOption(questionIndex, option.label)}
                      style={{
                        backgroundColor: active ? colors.accent : colors.surface2,
                        borderColor: active ? colors.accent : colors.lineDefault,
                        borderRadius: 8,
                        borderWidth: 1,
                        opacity: busy ? 0.5 : 1,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                      }}
                    >
                      <Text
                        style={{
                          color: active ? colors.white : colors.textDefault,
                          fontSize: 12,
                          fontWeight: active ? '700' : '500',
                        }}
                      >
                        {option.label}
                        {option.recommended ? ' · 推荐' : ''}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            ) : (
              <TextInput
                editable={!busy}
                onChangeText={(value) => updateText(questionIndex, value)}
                placeholder="输入回答"
                placeholderTextColor={colors.textSubtle}
                style={{
                  backgroundColor: colors.surface2,
                  borderColor: colors.lineDefault,
                  borderRadius: 8,
                  borderWidth: 1,
                  color: colors.textStrong,
                  fontSize: 12,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                }}
                value={selected[0] ?? ''}
              />
            )}
          </View>
        );
      })}

      <TouchableOpacity
        accessibilityRole="button"
        disabled={busy || !canSubmit}
        onPress={() => onAnswer(request, answers)}
        style={{
          alignItems: 'center',
          backgroundColor: colors.accent,
          borderRadius: 8,
          opacity: busy || !canSubmit ? 0.5 : 1,
          paddingVertical: 9,
        }}
      >
        <Text style={{ color: colors.white, fontSize: 12, fontWeight: '700' }}>
          {busy ? '提交中…' : '提交回答'}
        </Text>
      </TouchableOpacity>
    </View>
  );
}

/**
 * 移动端的待处理交互卡片（权限审批 + 提问回答）。
 *
 * 排列在输入框上方：`paused` 期间输入框本身会被禁用 / 改为排队，用户唯一的
 * 前进动作就是这里。权限只提供「拒绝 / 允许一次 / 本会话允许」——「永久允许」
 * 需要权限作用域提取与跨端规则同步，移动端先不做，避免与桌面端规则分叉。
 */
export function MobilePendingInteractions({
  busyRequestId,
  onAnswerQuestion,
  onDismissQuestion,
  onReplyPermission,
  permissions,
  questions,
}: MobilePendingInteractionsProps) {
  if (permissions.length === 0 && questions.length === 0) {
    return null;
  }

  return (
    <View style={{ gap: 8, paddingHorizontal: 12 }}>
      {permissions.map((request) => (
        <PermissionCard
          busy={busyRequestId === request.requestId}
          key={request.requestId}
          onReply={onReplyPermission}
          request={request}
        />
      ))}
      {questions.map((request) => (
        <QuestionCard
          busy={busyRequestId === request.requestId}
          key={request.requestId}
          onAnswer={onAnswerQuestion}
          onDismiss={onDismissQuestion}
          request={request}
        />
      ))}
    </View>
  );
}
