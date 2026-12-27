import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createCronClient, type CronJobRecord } from '@openAwork/web-client';
import { useAuthStore } from '../src/store/auth';
import { listSessions, type LocalSession } from '../src/db/session-store';
import {
  buildCreateCronJobInput,
  buildUpdateCronJobInput,
  emptyMobileScheduleDraft,
  scheduleDraftFromJob,
  type MobileScheduleDraft,
  type ScheduleDeliveryMode,
} from '../src/automation/schedule-form';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';

const KIND_OPTIONS: Array<{ key: MobileScheduleDraft['kind']; label: string; hint: string }> = [
  { key: 'cron', label: '周期表达式', hint: '5 段 cron：分 时 日 月 周' },
  { key: 'every', label: '固定间隔', hint: '按分钟 / 小时 / 天重复' },
  { key: 'at', label: '一次性', hint: '在指定本地时间触发一次' },
];

const UNIT_OPTIONS: Array<{ key: MobileScheduleDraft['everyUnit']; label: string }> = [
  { key: 'minutes', label: '分钟' },
  { key: 'hours', label: '小时' },
  { key: 'days', label: '天' },
];

const DELIVERY_OPTIONS: Array<{ key: ScheduleDeliveryMode; label: string }> = [
  { key: 'desktop', label: '桌面通知' },
  { key: 'session', label: '指定会话' },
  { key: 'none', label: '不投递' },
];

/** 新建 / 编辑定时任务 */
export default function NewScheduleScreen() {
  const { jobId: jobIdParam } = useLocalSearchParams<{ jobId?: string }>();
  const jobId = typeof jobIdParam === 'string' && jobIdParam.trim() ? jobIdParam.trim() : undefined;
  const isEditMode = jobId !== undefined;
  const { accessToken, gatewayUrl } = useAuthStore();
  const [draft, setDraft] = useState<MobileScheduleDraft>(() => emptyMobileScheduleDraft());
  const [originalJob, setOriginalJob] = useState<CronJobRecord | null>(null);
  const [loading, setLoading] = useState(isEditMode);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [recentSessions, setRecentSessions] = useState<LocalSession[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const loadJob = useCallback(async () => {
    if (!jobId) {
      setLoading(false);
      return;
    }
    if (!accessToken || !gatewayUrl) {
      setLoadError('请先登录并连接网关');
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const jobs = await createCronClient(gatewayUrl).list(accessToken);
      const found = jobs.find((item) => item.id === jobId) ?? null;
      if (!found) {
        setOriginalJob(null);
        setLoadError('未找到该定时任务，可能已被删除');
        return;
      }
      setOriginalJob(found);
      setDraft(scheduleDraftFromJob(found));
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '加载定时任务失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, gatewayUrl, jobId]);

  useEffect(() => {
    if (!isEditMode) {
      setOriginalJob(null);
      setLoadError(null);
      setLoading(false);
      return;
    }
    void loadJob();
  }, [isEditMode, loadJob]);

  useEffect(() => {
    if (draft.deliveryMode !== 'session') return;
    let cancelled = false;
    void listSessions()
      .then((rows) => {
        if (!cancelled) setRecentSessions(rows.slice(0, 8));
      })
      .catch(() => {
        if (!cancelled) setRecentSessions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [draft.deliveryMode]);

  function updateDraft(patch: Partial<MobileScheduleDraft>) {
    setDraft((previous) => ({ ...previous, ...patch }));
  }

  function openHistory() {
    const targetJobId = originalJob?.id ?? jobId;
    if (!targetJobId) return;
    const name = draft.name.trim() || originalJob?.name || '';
    router.push({
      pathname: '/schedule-history',
      params: { jobId: targetJobId, ...(name.length > 0 ? { name } : {}) },
    });
  }

  async function handleSubmit() {
    if (!accessToken || !gatewayUrl) {
      Alert.alert('错误', '请先登录并连接网关');
      return;
    }

    if (isEditMode) {
      if (!originalJob) {
        Alert.alert('错误', '定时任务尚未加载完成');
        return;
      }
      let patch;
      try {
        patch = buildUpdateCronJobInput(draft, originalJob);
      } catch (error) {
        Alert.alert('请检查输入', error instanceof Error ? error.message : '请检查任务配置');
        return;
      }
      if (Object.keys(patch).length === 0) {
        Alert.alert('未修改', '没有需要保存的改动。');
        return;
      }
      setSubmitting(true);
      try {
        const updated = await createCronClient(gatewayUrl).update(
          accessToken,
          originalJob.id,
          patch,
        );
        if (!updated) {
          Alert.alert('保存失败', '目标定时任务可能已被删除。');
          return;
        }
        setOriginalJob(updated);
        setDraft(scheduleDraftFromJob(updated));
        Alert.alert('已保存', `定时任务「${updated.name}」已更新。`, [
          {
            text: '查看执行历史',
            onPress: () =>
              router.push({
                pathname: '/schedule-history',
                params: { jobId: updated.id, name: updated.name },
              }),
          },
          { text: '返回列表', onPress: () => router.replace('/settings/automation') },
        ]);
      } catch (error) {
        Alert.alert('保存失败', error instanceof Error ? error.message : '请稍后重试');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    let input;
    try {
      input = buildCreateCronJobInput(draft);
    } catch (error) {
      Alert.alert('请检查输入', error instanceof Error ? error.message : '请检查任务配置');
      return;
    }
    setSubmitting(true);
    try {
      await createCronClient(gatewayUrl).create(accessToken, input);
      Alert.alert('已创建', `定时任务「${draft.name.trim()}」已保存。`, [
        { text: '查看定时任务', onPress: () => router.replace('/settings/automation') },
      ]);
    } catch (error) {
      Alert.alert('创建失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  const activeKindHint = KIND_OPTIONS.find((option) => option.key === draft.kind)?.hint ?? '';
  const showForm = !isEditMode || (!loading && !loadError && originalJob !== null);
  const isChannelDelivery = draft.deliveryMode === 'channel';

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader title={isEditMode ? '编辑定时任务' : '新建定时任务'} />
      {isEditMode && loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.centerText}>加载中…</Text>
        </View>
      ) : null}
      {isEditMode && !loading && loadError ? (
        <View style={styles.centerBox}>
          <Text style={styles.errorText}>{loadError}</Text>
          <TouchableOpacity
            style={styles.retryBtn}
            onPress={() => {
              setLoading(true);
              void loadJob();
            }}
          >
            <Text style={styles.retryText}>重试</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {showForm ? (
        <ScrollView
          style={styles.container}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={styles.title}>{isEditMode ? '调整调度与提示词' : '到点自动执行'}</Text>
          <Text style={styles.subtitle}>
            {isEditMode
              ? '修改后保存会同步更新网关调度；已执行记录与产出摘要可在执行历史中查看。'
              : '任务由网关调度并按投递方式回传结果；创建后可在「工作流与定时」中启停或立即运行。'}
          </Text>

          {isEditMode ? (
            <TouchableOpacity style={styles.historyBtn} onPress={openHistory} activeOpacity={0.75}>
              <Ionicons name="list-outline" size={16} color={colors.accent} />
              <Text style={styles.historyBtnText}>查看执行历史</Text>
            </TouchableOpacity>
          ) : null}

          <Text style={styles.fieldLabel}>任务名称 *</Text>
          <TextInput
            style={styles.input}
            placeholder="例如：每日站会摘要"
            placeholderTextColor={colors.textSubtle}
            value={draft.name}
            onChangeText={(name) => updateDraft({ name })}
            maxLength={80}
          />

          <Text style={styles.fieldLabel}>触发方式</Text>
          <View style={styles.chipRow}>
            {KIND_OPTIONS.map((option) => {
              const active = draft.kind === option.key;
              return (
                <TouchableOpacity
                  key={option.key}
                  style={[styles.chip, active && styles.chipActive]}
                  onPress={() => updateDraft({ kind: option.key })}
                  activeOpacity={0.75}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>
                    {option.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
          <Text style={styles.hint}>{activeKindHint}</Text>

          {draft.kind === 'cron' ? (
            <>
              <Text style={styles.fieldLabel}>Cron 表达式 *</Text>
              <TextInput
                style={styles.input}
                placeholder="0 9 * * *"
                placeholderTextColor={colors.textSubtle}
                value={draft.cronExpr}
                onChangeText={(cronExpr) => updateDraft({ cronExpr })}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </>
          ) : null}

          {draft.kind === 'every' ? (
            <>
              <Text style={styles.fieldLabel}>重复间隔 *</Text>
              <View style={styles.inlineRow}>
                <TextInput
                  style={[styles.input, styles.inlineInput]}
                  placeholder="30"
                  placeholderTextColor={colors.textSubtle}
                  value={draft.everyValue}
                  onChangeText={(everyValue) => updateDraft({ everyValue })}
                  keyboardType="numeric"
                />
                <View style={styles.chipRow}>
                  {UNIT_OPTIONS.map((option) => {
                    const active = draft.everyUnit === option.key;
                    return (
                      <TouchableOpacity
                        key={option.key}
                        style={[styles.chip, active && styles.chipActive]}
                        onPress={() => updateDraft({ everyUnit: option.key })}
                        activeOpacity={0.75}
                      >
                        <Text style={[styles.chipText, active && styles.chipTextActive]}>
                          {option.label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            </>
          ) : null}

          {draft.kind === 'at' ? (
            <>
              <Text style={styles.fieldLabel}>触发时间（本地时间）*</Text>
              <TextInput
                style={styles.input}
                placeholder="2026-12-20 09:00"
                placeholderTextColor={colors.textSubtle}
                value={draft.atLocal}
                onChangeText={(atLocal) => updateDraft({ atLocal })}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </>
          ) : null}

          <Text style={styles.fieldLabel}>时区</Text>
          <TextInput
            style={styles.input}
            placeholder="Asia/Shanghai"
            placeholderTextColor={colors.textSubtle}
            value={draft.tz}
            onChangeText={(tz) => updateDraft({ tz })}
            autoCapitalize="none"
            autoCorrect={false}
          />

          <Text style={styles.fieldLabel}>任务提示词 *</Text>
          <TextInput
            style={[styles.input, styles.promptInput]}
            placeholder="到点后要执行什么？例如：汇总昨天所有会话的待办并输出清单。"
            placeholderTextColor={colors.textSubtle}
            value={draft.prompt}
            onChangeText={(prompt) => updateDraft({ prompt })}
            multiline
            textAlignVertical="top"
          />

          <Text style={styles.fieldLabel}>工作区（可选）</Text>
          <TextInput
            style={styles.input}
            placeholder="/abs/path/to/workspace"
            placeholderTextColor={colors.textSubtle}
            value={draft.workingFolder}
            onChangeText={(workingFolder) => updateDraft({ workingFolder })}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Text style={styles.hint}>任务将在该工作区中执行；留空使用网关默认工作区。</Text>

          <Text style={styles.fieldLabel}>结果投递</Text>
          {isChannelDelivery ? (
            <View style={styles.channelCard}>
              <Ionicons name="git-network-outline" size={16} color={colors.accent} />
              <Text style={styles.channelText}>
                渠道回发：该任务的投递方式由渠道配置维护，保存时会保持原投递设置不变。
              </Text>
            </View>
          ) : (
            <View style={styles.chipRow}>
              {DELIVERY_OPTIONS.map((option) => {
                const active = draft.deliveryMode === option.key;
                return (
                  <TouchableOpacity
                    key={option.key}
                    style={[styles.chip, active && styles.chipActive]}
                    onPress={() => updateDraft({ deliveryMode: option.key })}
                    activeOpacity={0.75}
                  >
                    <Text style={[styles.chipText, active && styles.chipTextActive]}>
                      {option.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          )}

          {draft.deliveryMode === 'session' ? (
            <>
              <Text style={styles.fieldLabel}>目标会话 ID *</Text>
              <TextInput
                style={styles.input}
                placeholder="输入会话 ID，或从下方最近会话选择"
                placeholderTextColor={colors.textSubtle}
                value={draft.deliveryTarget}
                onChangeText={(deliveryTarget) => updateDraft({ deliveryTarget })}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {recentSessions.length > 0 ? (
                <View style={styles.sessionList}>
                  {recentSessions.map((session) => {
                    const active = draft.deliveryTarget.trim() === session.id;
                    return (
                      <TouchableOpacity
                        key={session.id}
                        style={[styles.sessionItem, active && styles.sessionItemActive]}
                        onPress={() => updateDraft({ deliveryTarget: session.id })}
                        activeOpacity={0.75}
                      >
                        <Text style={styles.sessionTitle} numberOfLines={1}>
                          {session.title?.trim() || '未命名会话'}
                        </Text>
                        <Text style={styles.sessionId} numberOfLines={1}>
                          {session.id}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              ) : null}
            </>
          ) : null}

          {isEditMode ? (
            <>
              <View style={styles.switchRow}>
                <View style={styles.switchText}>
                  <Text style={styles.switchTitle}>启用任务</Text>
                  <Text style={styles.switchDesc}>关闭后保留配置，但不再自动触发</Text>
                </View>
                <Switch
                  value={draft.enabled}
                  onValueChange={(enabled) => updateDraft({ enabled })}
                  trackColor={{ true: colors.accent, false: colors.lineDefault }}
                  thumbColor={draft.enabled ? colors.white : colors.surface1}
                />
              </View>
              <View style={styles.switchRow}>
                <View style={styles.switchText}>
                  <Text style={styles.switchTitle}>运行后删除</Text>
                  <Text style={styles.switchDesc}>单次执行完成后由网关清理该任务</Text>
                </View>
                <Switch
                  value={draft.deleteAfterRun}
                  onValueChange={(deleteAfterRun) => updateDraft({ deleteAfterRun })}
                  trackColor={{ true: colors.accent, false: colors.lineDefault }}
                  thumbColor={draft.deleteAfterRun ? colors.white : colors.surface1}
                />
              </View>
            </>
          ) : null}

          <TouchableOpacity
            style={[styles.submitBtn, submitting && styles.submitBtnDisabled]}
            onPress={() => void handleSubmit()}
            disabled={submitting}
            activeOpacity={0.8}
          >
            <Ionicons
              name={isEditMode ? 'checkmark-circle-outline' : 'time-outline'}
              size={18}
              color={colors.white}
            />
            <Text style={styles.submitText}>
              {isEditMode
                ? submitting
                  ? '保存中…'
                  : '保存修改'
                : submitting
                  ? '创建中…'
                  : '创建定时任务'}
            </Text>
          </TouchableOpacity>
        </ScrollView>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32 },
  title: { ...textPresets.title, color: colors.textStrong, marginTop: 8 },
  subtitle: { ...textPresets.body, color: colors.textMuted, marginTop: 6, marginBottom: 16 },
  centerBox: { alignItems: 'center', justifyContent: 'center', paddingVertical: 48, gap: 10 },
  centerText: { ...textPresets.caption, color: colors.textMuted },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.md,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  retryText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },
  historyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 44,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
    marginBottom: 16,
  },
  historyBtnText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },
  fieldLabel: { ...textPresets.label, color: colors.textMuted, marginBottom: 6 },
  input: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 14,
    color: colors.textStrong,
    fontSize: 15,
    marginBottom: 16,
  },
  promptInput: { minHeight: 120 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface1,
  },
  chipActive: { backgroundColor: colors.accentMuted, borderColor: colors.accentBorder },
  chipText: { ...textPresets.caption, color: colors.textMuted, fontWeight: '600' },
  chipTextActive: { color: colors.accent },
  hint: { ...textPresets.caption, color: colors.textSubtle, marginBottom: 16 },
  inlineRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  inlineInput: { flex: 1 },
  sessionList: { gap: 8, marginBottom: 16 },
  sessionItem: {
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 2,
  },
  sessionItemActive: { borderColor: colors.accentBorder, backgroundColor: colors.accentMuted },
  sessionTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  sessionId: { ...textPresets.caption, color: colors.textSubtle },
  channelCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: colors.accentMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 16,
  },
  channelText: { ...textPresets.caption, color: colors.textDefault, flex: 1, lineHeight: 17 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    marginBottom: 12,
  },
  switchText: { flex: 1, gap: 2 },
  switchTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  switchDesc: { ...textPresets.caption, color: colors.textMuted },
  submitBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 52,
    backgroundColor: colors.accent,
    borderRadius: radii.lg,
    marginTop: 4,
  },
  submitBtnDisabled: { opacity: 0.5 },
  submitText: { ...textPresets.body, color: colors.white, fontWeight: '700', fontSize: 15 },
});
