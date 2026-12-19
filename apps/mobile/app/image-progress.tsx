import { useEffect, useState } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, TouchableOpacity, Image } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../src/store/auth';
import { takePendingImageGenerationTask } from '../src/image/image-generation-progress';
import {
  getImageGenerationRunner,
  type ImageGenerationRunSnapshot,
} from '../src/image/image-generation-runner';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';

const STAGES = [
  { label: '解析提示词', icon: 'document-text-outline' as const },
  { label: '生成图片', icon: 'sparkles-outline' as const },
  { label: '后处理', icon: 'color-wand-outline' as const },
  { label: '保存结果', icon: 'save-outline' as const },
];

type ProgressState = { status: 'empty' } | ImageGenerationRunSnapshot;

/** S14: 图片生成进度 — 独立进度指示组件/页面 */
export default function ImageGenerationProgressScreen() {
  const { taskId } = useLocalSearchParams<{ taskId?: string }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [state, setState] = useState<ProgressState>({ status: 'empty' });

  useEffect(() => {
    if (!taskId) {
      setState({ status: 'empty' });
      return;
    }

    const runner = getImageGenerationRunner();

    // 重新进入：附加到已有的进行中 / 已完成运行，避免重复发起。
    if (runner.hasRun(taskId)) {
      return runner.subscribe(taskId, (snapshot) => setState(snapshot));
    }

    if (!accessToken || !gatewayUrl) {
      setState({ status: 'error', message: '请先登录并连接网关' });
      return;
    }

    const task = takePendingImageGenerationTask(taskId);
    if (!task) {
      setState({ status: 'empty' });
      return;
    }

    runner.startRun(task, { accessToken, gatewayUrl });
    // 卸载仅取消订阅，后台运行会继续，直到显式取消失败或任务结束。
    return runner.subscribe(taskId, (snapshot) => setState(snapshot));
  }, [accessToken, gatewayUrl, taskId]);

  function handleCancel() {
    if (!taskId) return;
    getImageGenerationRunner().cancel(taskId);
  }

  function handleRetry() {
    if (!taskId) return;
    if (!accessToken || !gatewayUrl) {
      setState({ status: 'error', message: '请先登录并连接网关' });
      return;
    }
    getImageGenerationRunner().retry(taskId, { accessToken, gatewayUrl });
  }

  const isRunning = state.status === 'running';
  const isDone = state.status === 'done';
  const isError = state.status === 'error';
  const isCancelled = state.status === 'cancelled';
  const stage = isRunning ? state.stage : isDone ? STAGES.length : isError ? 1 : 0;

  const title =
    state.status === 'empty'
      ? '暂无生成任务'
      : state.status === 'running'
        ? '图片生成中'
        : state.status === 'done'
          ? '生成完成'
          : state.status === 'cancelled'
            ? '已取消生成'
            : '生成失败';

  const subtitle =
    state.status === 'empty'
      ? '从图片工作台提交生成后，这里会显示实时进度。'
      : state.status === 'running'
        ? state.previewUri
          ? `正在生成，已收到第 ${(state.previewIndex ?? 0) + 1} 稿中间结果`
          : '正在请求模型生成图片…'
        : state.status === 'done'
          ? `图片已保存：${state.title}${state.count > 1 ? `（共 ${state.count} 张）` : ''}`
          : state.status === 'cancelled'
            ? '本次生成已取消，可重试或返回图片工作台。'
            : state.message;

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader title="生成进度" />
      <View style={styles.container}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.subtitle}>{subtitle}</Text>

        {/* Progress visualization */}
        <View style={styles.progressArea}>
          {state.status === 'running' && state.previewUri ? (
            <Image
              source={{ uri: state.previewUri }}
              style={styles.previewImage}
              resizeMode="contain"
              accessibilityLabel="图片生成中间稿"
            />
          ) : isDone ? (
            <Ionicons name="checkmark-circle" size={48} color={colors.success} />
          ) : isError ? (
            <Ionicons name="alert-circle-outline" size={48} color={colors.danger} />
          ) : isCancelled ? (
            <Ionicons name="close-circle-outline" size={48} color={colors.textMuted} />
          ) : state.status === 'empty' ? (
            <Ionicons name="images-outline" size={48} color={colors.textSubtle} />
          ) : (
            <View style={styles.spinnerWrap}>
              <ActivityIndicator size="large" color={colors.accent} />
              <Ionicons
                name="sparkles"
                size={24}
                color={colors.accent}
                style={styles.sparkleIcon}
              />
            </View>
          )}
        </View>

        {/* Stage indicators */}
        {state.status !== 'empty' ? (
          <View style={styles.stageList}>
            {STAGES.map((s, i) => {
              const stageDone = isDone || i < stage;
              const stageCurrent = isRunning && i === stage;
              const stagePending = !isDone && !stageCurrent && i > stage;
              return (
                <View key={i} style={styles.stageRow}>
                  <View style={styles.stageTimeline}>
                    <View
                      style={[
                        styles.stageDot,
                        stageDone && { backgroundColor: colors.success },
                        stageCurrent && { backgroundColor: colors.accent },
                        stagePending && { backgroundColor: colors.lineDefault },
                      ]}
                    />
                    {i < STAGES.length - 1 ? (
                      <View
                        style={[styles.stageLine, stageDone && { backgroundColor: colors.success }]}
                      />
                    ) : null}
                  </View>
                  <Ionicons
                    name={stageDone ? 'checkmark-circle' : s.icon}
                    size={18}
                    color={
                      stageDone ? colors.success : stageCurrent ? colors.accent : colors.textSubtle
                    }
                  />
                  <Text
                    style={[
                      styles.stageLabel,
                      stageDone && { color: colors.success },
                      stageCurrent && { color: colors.accent, fontWeight: '700' },
                      stagePending && { color: colors.textSubtle },
                    ]}
                  >
                    {s.label}
                  </Text>
                  {stageCurrent ? <ActivityIndicator size="small" color={colors.accent} /> : null}
                  {stageDone ? (
                    <Ionicons name="checkmark" size={14} color={colors.success} />
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Action buttons */}
        {isDone ? (
          <View style={styles.actionRow}>
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => router.push('/artifacts')}>
              <Ionicons name="cube-outline" size={16} color={colors.accent} />
              <Text style={styles.secondaryBtnText}>查看产物</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={() => router.replace('/image-workspace')}
            >
              <Text style={styles.primaryBtnText}>返回图片工作台</Text>
            </TouchableOpacity>
          </View>
        ) : isError || isCancelled ? (
          <View style={styles.actionRow}>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={() => router.replace('/image-workspace')}
            >
              <Ionicons name="arrow-back" size={16} color={colors.accent} />
              <Text style={styles.secondaryBtnText}>返回工作台</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.primaryBtn} onPress={handleRetry}>
              <Ionicons name="refresh" size={16} color={colors.white} />
              <Text style={styles.primaryBtnText}>重试生成</Text>
            </TouchableOpacity>
          </View>
        ) : state.status === 'empty' ? (
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => router.replace('/image-workspace')}
          >
            <Ionicons name="image-outline" size={16} color={colors.white} />
            <Text style={styles.primaryBtnText}>前往图片工作台</Text>
          </TouchableOpacity>
        ) : (
          <View style={styles.runningActions}>
            <TouchableOpacity style={styles.cancelBtn} onPress={handleCancel}>
              <Ionicons name="close-circle-outline" size={16} color={colors.danger} />
              <Text style={styles.cancelBtnText}>取消生成</Text>
            </TouchableOpacity>
            <Text style={styles.liveHint}>
              {state.previewUri ? '实时预览中，最终结果以保存的产物为准' : '等待模型返回首个结果…'}
            </Text>
          </View>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase, padding: 16, justifyContent: 'center' },
  title: { ...textPresets.title, color: colors.textStrong, textAlign: 'center' },
  subtitle: {
    ...textPresets.body,
    color: colors.textMuted,
    textAlign: 'center',
    marginTop: 6,
    marginBottom: 32,
  },

  progressArea: { alignItems: 'center', marginBottom: 32, minHeight: 80 },
  previewImage: {
    width: 220,
    height: 220,
    borderRadius: radii.lg,
    backgroundColor: colors.surface2,
  },
  spinnerWrap: {
    position: 'relative',
    width: 80,
    height: 80,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sparkleIcon: { position: 'absolute' },

  stageList: { gap: 0, marginBottom: 24 },
  stageRow: { flexDirection: 'row', alignItems: 'center', gap: 10, height: 40 },
  stageTimeline: { alignItems: 'center', width: 20 },
  stageDot: { width: 10, height: 10, borderRadius: 5 },
  stageLine: { width: 2, flex: 1, backgroundColor: colors.lineDefault, minHeight: 16 },
  stageLabel: { ...textPresets.body, flex: 1 },

  liveHint: { ...textPresets.caption, color: colors.textSubtle, textAlign: 'center' },

  runningActions: { gap: 12 },
  cancelBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 44,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.danger,
    backgroundColor: colors.surface2,
  },
  cancelBtnText: { ...textPresets.body, color: colors.danger, fontWeight: '700' },

  actionRow: { flexDirection: 'row', gap: 10, marginTop: 16 },
  secondaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 48,
    backgroundColor: colors.surface2,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  secondaryBtnText: { ...textPresets.body, color: colors.accent, fontWeight: '600' },
  primaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 48,
    backgroundColor: colors.accent,
    borderRadius: radii.lg,
  },
  primaryBtnText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
});
