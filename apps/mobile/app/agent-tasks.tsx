import { useCallback, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createArtifactsClient, createSessionsClient } from '@openAwork/web-client';
import {
  extractSessionArtifacts,
  type SessionArtifactRecord,
} from '../src/artifacts/session-artifacts';
import {
  buildAgentTaskForest,
  describeAgentTaskArtifactKind,
  describeAgentTaskPriority,
  filterAgentTaskForest,
  flattenAgentTaskDescendants,
  flattenAgentTaskForest,
  formatAgentTaskBytes,
  formatAgentTaskRelativeTime,
  isAgentTaskCancellable,
  resolveAgentTaskProgress,
  summarizeAgentTaskForest,
  type AgentTaskFilterKey,
  type AgentTaskItem,
  type AgentTaskSourceGroup,
  type AgentTaskStatus,
} from '../src/tasks/agent-task-model';
import { ConfirmDialog } from '../src/components/ActionSheet';
import { Screen } from '../src/components/Screen';
import {
  Chip,
  ScreenHeader,
  StatusBadge,
  type ChipTone,
  type StatusBadgeProps,
} from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';

const TASK_SOURCE_SESSION_LIMIT = 20;
const ARTIFACT_PREVIEW_TYPE_ICONS: Record<string, keyof typeof Ionicons.glyphMap> = {
  code: 'code-slash-outline',
  document: 'document-text-outline',
  file: 'document-outline',
  html: 'globe-outline',
  image: 'image-outline',
};

const STATUS_META: Record<
  AgentTaskStatus,
  {
    label: string;
    tone: NonNullable<StatusBadgeProps['tone']>;
    color: string;
    icon: keyof typeof Ionicons.glyphMap;
  }
> = {
  pending: {
    label: '等待中',
    tone: 'warning',
    color: colors.warning,
    icon: 'time-outline',
  },
  running: {
    label: '运行中',
    tone: 'running',
    color: colors.success,
    icon: 'sync-outline',
  },
  completed: {
    label: '已完成',
    tone: 'done',
    color: colors.aux,
    icon: 'checkmark-circle-outline',
  },
  failed: {
    label: '失败',
    tone: 'danger',
    color: colors.danger,
    icon: 'alert-circle-outline',
  },
  cancelled: {
    label: '已取消',
    tone: 'muted',
    color: colors.textMuted,
    icon: 'ban-outline',
  },
};

const FILTERS: Array<{ key: AgentTaskFilterKey; label: string; tone: ChipTone }> = [
  { key: 'all', label: '全部', tone: 'accent' },
  { key: 'active', label: '进行中', tone: 'success' },
  { key: 'done', label: '已完成', tone: 'aux' },
  { key: 'failed', label: '失败/取消', tone: 'danger' },
];

type TaskArtifactState =
  | { status: 'loading' }
  | { status: 'ready'; items: SessionArtifactRecord[] }
  | { status: 'error'; message: string };

function artifactIconKey(artifact: SessionArtifactRecord): string {
  const type = artifact.type.toLowerCase();
  if (type.includes('image')) return 'image';
  if (type.includes('html')) return 'html';
  if (type.includes('code') || type.includes('snippet')) return 'code';
  if (type.includes('document') || type.includes('markdown')) return 'document';
  return 'file';
}

/** S08: Agent 任务与产物 */
export default function AgentTasksScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();
  const [forest, setForest] = useState<AgentTaskItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeFilter, setActiveFilter] = useState<AgentTaskFilterKey>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [artifactsBySession, setArtifactsBySession] = useState<Record<string, TaskArtifactState>>(
    {},
  );
  const [cancelTarget, setCancelTarget] = useState<AgentTaskItem | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const loadTaskArtifacts = useCallback(
    async (sessionId: string) => {
      if (!accessToken || !gatewayUrl) return;
      setArtifactsBySession((previous) => ({
        ...previous,
        [sessionId]: { status: 'loading' },
      }));
      try {
        const response = await createArtifactsClient(gatewayUrl).listForSession(
          accessToken,
          sessionId,
        );
        setArtifactsBySession((previous) => ({
          ...previous,
          [sessionId]: { status: 'ready', items: extractSessionArtifacts(response) },
        }));
      } catch (artifactError) {
        setArtifactsBySession((previous) => ({
          ...previous,
          [sessionId]: {
            status: 'error',
            message: artifactError instanceof Error ? artifactError.message : '加载任务产物失败',
          },
        }));
      }
    },
    [accessToken, gatewayUrl],
  );

  const loadTasks = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      setRefreshing(false);
      return;
    }
    setError(null);
    try {
      const sessionsClient = createSessionsClient(gatewayUrl);
      const sessions = await sessionsClient.list(accessToken, { excludeTeam: true });
      const recentSessions = sessions.slice(0, TASK_SOURCE_SESSION_LIMIT);
      const failures: unknown[] = [];
      const groups: AgentTaskSourceGroup[] = await Promise.all(
        recentSessions.map(async (session) => {
          try {
            const tasks = await sessionsClient.getTasks(accessToken, session.id);
            return { sourceSessionId: session.id, tasks };
          } catch (taskError) {
            failures.push(taskError);
            return { sourceSessionId: session.id, tasks: [] };
          }
        }),
      );
      if (recentSessions.length > 0 && failures.length >= recentSessions.length) {
        throw failures[0];
      }
      setForest(buildAgentTaskForest(groups));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '加载任务列表失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [accessToken, gatewayUrl]);

  useFocusEffect(
    useCallback(() => {
      void loadTasks();
    }, [loadTasks]),
  );

  function toggleExpanded(task: AgentTaskItem) {
    const nextExpandedId = expandedId === task.id ? null : task.id;
    setExpandedId(nextExpandedId);
    if (nextExpandedId && task.taskSessionId && !artifactsBySession[task.taskSessionId]) {
      void loadTaskArtifacts(task.taskSessionId);
    }
  }

  async function handleCancelTask() {
    if (!cancelTarget || !accessToken || !gatewayUrl) return;
    const target = cancelTarget;
    // 有独立子会话的任务从子会话取消最稳定（父会话/祖先图都会被路由解析到）；
    // 没有子会话的图任务则使用抓取它的源会话作为入口。
    const cancelSessionId = target.taskSessionId ?? target.sourceSessionId;
    setCancellingId(target.id);
    try {
      const result = await createSessionsClient(gatewayUrl).cancelTask(
        accessToken,
        cancelSessionId,
        target.id,
      );
      setCancelTarget(null);
      if (!result.cancelled && !result.stopped) {
        Alert.alert('停止失败', '网关未确认任务已停止，请刷新后重试');
      }
      await loadTasks();
    } catch (cancelError) {
      Alert.alert('停止失败', cancelError instanceof Error ? cancelError.message : '请稍后重试');
    } finally {
      setCancellingId(null);
    }
  }

  const filteredForest = filterAgentTaskForest(forest, activeFilter);
  const summary = summarizeAgentTaskForest(forest);
  const flatTasks = flattenAgentTaskForest(forest);
  const taskLookup = new Map(flatTasks.map((task) => [task.id, task] as const));

  const emptyTitle =
    activeFilter === 'all'
      ? '暂无任务'
      : `暂无${FILTERS.find((filter) => filter.key === activeFilter)?.label ?? ''}任务`;
  const emptyDescription =
    activeFilter === 'all'
      ? '在会话中派发 Agent 任务后，进度、产物与停止入口会出现在这里'
      : '切换筛选查看其他状态的任务';

  return (
    <Screen>
      <ScreenHeader
        title="任务与产物"
        right={
          <TouchableOpacity
            style={styles.headerAction}
            onPress={() => {
              setRefreshing(true);
              void loadTasks();
            }}
            accessibilityRole="button"
            accessibilityLabel="刷新任务列表"
          >
            <Ionicons name="refresh-outline" size={18} color={colors.accent} />
          </TouchableOpacity>
        }
      />

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryLink}
            onPress={() => {
              setLoading(true);
              void loadTasks();
            }}
          >
            <Text style={styles.retryLinkText}>重试</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.loadingText}>加载任务…</Text>
        </View>
      ) : null}

      {!loading && !error ? (
        <>
          <View style={styles.summaryRow}>
            <View style={styles.summaryCard}>
              <Ionicons name="sync-outline" size={16} color={colors.success} />
              <Text style={styles.summaryValue}>{summary.active}</Text>
              <Text style={styles.summaryLabel}>进行中</Text>
            </View>
            <View style={styles.summaryCard}>
              <Ionicons name="checkmark-circle-outline" size={16} color={colors.aux} />
              <Text style={styles.summaryValue}>{summary.completed}</Text>
              <Text style={styles.summaryLabel}>已完成</Text>
            </View>
            <View style={styles.summaryCard}>
              <Ionicons name="cube-outline" size={16} color={colors.contrast} />
              <Text style={styles.summaryValue}>{summary.total}</Text>
              <Text style={styles.summaryLabel}>总计</Text>
            </View>
          </View>

          <View style={styles.filterRow}>
            {FILTERS.map((filter) => {
              const selected = activeFilter === filter.key;
              return (
                <Chip
                  key={filter.key}
                  label={filter.label}
                  tone={filter.tone}
                  selected={selected}
                  onPress={() => setActiveFilter(selected ? 'all' : filter.key)}
                />
              );
            })}
          </View>

          <FlatList
            data={filteredForest}
            keyExtractor={(task) => task.id}
            contentContainerStyle={styles.listContent}
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void loadTasks();
            }}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Ionicons name="hardware-chip-outline" size={40} color={colors.textSubtle} />
                <Text style={styles.emptyTitle}>{emptyTitle}</Text>
                <Text style={styles.emptyDesc}>{emptyDescription}</Text>
              </View>
            }
            renderItem={({ item }) => {
              const status = STATUS_META[item.status];
              const isExpanded = expandedId === item.id;
              const progress = resolveAgentTaskProgress(item);
              const descendants = flattenAgentTaskDescendants(item);
              const artifactState = item.taskSessionId
                ? artifactsBySession[item.taskSessionId]
                : undefined;
              const dependencyLabels = item.blockedBy.map((dependencyId) => {
                const dependency = taskLookup.get(dependencyId);
                return dependency
                  ? `「${dependency.title}」（${STATUS_META[dependency.status].label}）`
                  : dependencyId;
              });
              const agentLabel = item.assignedAgent
                ? `由 @${item.assignedAgent} 调度`
                : '由主 Agent 调度';
              const relativeTime = formatAgentTaskRelativeTime(item.updatedAt);
              const isCancellable = isAgentTaskCancellable(item.status);

              return (
                <TouchableOpacity
                  style={[styles.taskCard, isExpanded && styles.taskCardExpanded]}
                  onPress={() => toggleExpanded(item)}
                  activeOpacity={0.75}
                >
                  <View style={styles.taskHeader}>
                    <Ionicons name={status.icon} size={18} color={status.color} />
                    <View style={styles.taskInfo}>
                      <Text style={styles.taskName} numberOfLines={2}>
                        {item.title}
                      </Text>
                      <Text style={styles.taskMeta} numberOfLines={1}>
                        {agentLabel}
                        {relativeTime ? ` · ${relativeTime}` : ''}
                      </Text>
                    </View>
                    <StatusBadge tone={status.tone} label={status.label} />
                  </View>

                  {progress ? (
                    <View style={styles.progressBlock}>
                      <View style={styles.progressHeader}>
                        <Text style={styles.progressLabel}>子任务进度</Text>
                        <Text style={styles.progressValue}>{progress.label}</Text>
                      </View>
                      <View style={styles.progressTrack}>
                        <View style={[styles.progressFill, { width: `${progress.percent}%` }]} />
                      </View>
                    </View>
                  ) : null}

                  {isExpanded ? (
                    <View style={styles.expandedBlock}>
                      {item.description ? (
                        <Text style={styles.descriptionText} selectable>
                          {item.description}
                        </Text>
                      ) : null}

                      <View style={styles.metaGrid}>
                        <Text style={styles.metaItem}>
                          优先级：{describeAgentTaskPriority(item.priority)}
                        </Text>
                        {item.unmetDependencyCount > 0 ? (
                          <Text style={styles.metaWarning}>
                            等待 {item.unmetDependencyCount} 个前置任务
                          </Text>
                        ) : null}
                        {item.readySubtaskCount > 0 ? (
                          <Text style={styles.metaInfo}>
                            {item.readySubtaskCount} 个子任务可开始
                          </Text>
                        ) : null}
                      </View>

                      {dependencyLabels.length > 0 ? (
                        <View style={styles.dependencyBox}>
                          <Text style={styles.sectionTitle}>阻塞依赖</Text>
                          {dependencyLabels.map((label, index) => (
                            <Text
                              key={`${item.id}-dependency-${index}`}
                              style={styles.dependencyText}
                              numberOfLines={2}
                            >
                              · {label}
                            </Text>
                          ))}
                        </View>
                      ) : null}

                      {item.errorMessage ? (
                        <View style={styles.errorResultBox}>
                          <Text style={styles.errorResultText} selectable>
                            {item.errorMessage}
                          </Text>
                          {item.terminalReason || item.timeoutSource ? (
                            <Text style={styles.terminalMeta}>
                              终止原因：
                              {[
                                item.terminalReason,
                                item.timeoutSource === 'first_response' ? '首响应超时' : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}

                      {item.result ? (
                        <View style={styles.resultBox}>
                          <Text style={styles.sectionTitle}>输出结果</Text>
                          <Text style={styles.resultText} selectable>
                            {item.result}
                          </Text>
                        </View>
                      ) : null}

                      {descendants.length > 0 ? (
                        <View style={styles.subtaskSection}>
                          <Text style={styles.sectionTitle}>子任务 · {descendants.length}</Text>
                          {descendants.map((child) => {
                            const childStatus = STATUS_META[child.status];
                            const childCancellable = isAgentTaskCancellable(child.status);
                            return (
                              <View
                                key={`${item.id}:${child.id}`}
                                style={[
                                  styles.subtaskRow,
                                  {
                                    marginLeft: Math.min(
                                      24,
                                      Math.max(0, child.depth - item.depth) * 12,
                                    ),
                                  },
                                ]}
                              >
                                <Ionicons
                                  name={childStatus.icon}
                                  size={14}
                                  color={childStatus.color}
                                />
                                <View style={styles.subtaskInfo}>
                                  <Text style={styles.subtaskName} numberOfLines={1}>
                                    {child.title}
                                  </Text>
                                  <Text style={styles.subtaskMeta}>
                                    {childStatus.label}
                                    {child.assignedAgent ? ` · @${child.assignedAgent}` : ''}
                                  </Text>
                                </View>
                                {childCancellable ? (
                                  <TouchableOpacity
                                    style={styles.subtaskStopBtn}
                                    onPress={(event) => {
                                      event.stopPropagation();
                                      setCancelTarget(child);
                                    }}
                                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                    accessibilityRole="button"
                                    accessibilityLabel={`停止子任务 ${child.title}`}
                                  >
                                    <Text style={styles.subtaskStopText}>停止</Text>
                                  </TouchableOpacity>
                                ) : null}
                              </View>
                            );
                          })}
                        </View>
                      ) : null}

                      <View style={styles.artifactSection}>
                        <View style={styles.artifactHeader}>
                          <Text style={styles.sectionTitle}>任务产物</Text>
                          {item.taskSessionId ? (
                            <TouchableOpacity
                              onPress={(event) => {
                                event.stopPropagation();
                                void loadTaskArtifacts(item.taskSessionId as string);
                              }}
                              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                              accessibilityRole="button"
                              accessibilityLabel="刷新任务产物"
                            >
                              <Text style={styles.refreshArtifactsText}>刷新</Text>
                            </TouchableOpacity>
                          ) : null}
                        </View>
                        {!item.taskSessionId ? (
                          <Text style={styles.artifactHint}>
                            该任务没有独立子会话，暂无任务产物或日志。
                          </Text>
                        ) : artifactState?.status === 'loading' ? (
                          <View style={styles.artifactLoadingRow}>
                            <ActivityIndicator size="small" color={colors.accent} />
                            <Text style={styles.artifactHint}>正在加载产物…</Text>
                          </View>
                        ) : artifactState?.status === 'error' ? (
                          <View style={styles.artifactErrorRow}>
                            <Text style={styles.artifactErrorText}>{artifactState.message}</Text>
                            <TouchableOpacity
                              onPress={(event) => {
                                event.stopPropagation();
                                if (item.taskSessionId) {
                                  void loadTaskArtifacts(item.taskSessionId);
                                }
                              }}
                            >
                              <Text style={styles.refreshArtifactsText}>重试</Text>
                            </TouchableOpacity>
                          </View>
                        ) : artifactState?.status === 'ready' ? (
                          artifactState.items.length > 0 ? (
                            artifactState.items.map((artifact) => {
                              const iconKey = artifactIconKey(artifact);
                              return (
                                <TouchableOpacity
                                  key={artifact.id}
                                  style={styles.artifactRow}
                                  onPress={(event) => {
                                    event.stopPropagation();
                                    if (!item.taskSessionId) return;
                                    router.push(
                                      `/artifacts?sessionId=${encodeURIComponent(
                                        item.taskSessionId,
                                      )}&artifactId=${encodeURIComponent(artifact.id)}` as never,
                                    );
                                  }}
                                >
                                  <Ionicons
                                    name={
                                      ARTIFACT_PREVIEW_TYPE_ICONS[iconKey] ?? 'document-outline'
                                    }
                                    size={15}
                                    color={colors.accent}
                                  />
                                  <View style={styles.artifactInfo}>
                                    <Text style={styles.artifactName} numberOfLines={1}>
                                      {artifact.name}
                                    </Text>
                                    <Text style={styles.artifactMeta}>
                                      {describeAgentTaskArtifactKind(artifact.type)} ·{' '}
                                      {formatAgentTaskBytes(artifact.sizeBytes)}
                                    </Text>
                                  </View>
                                  <Ionicons
                                    name="chevron-forward"
                                    size={14}
                                    color={colors.textSubtle}
                                  />
                                </TouchableOpacity>
                              );
                            })
                          ) : (
                            <Text style={styles.artifactHint}>暂无任务产物</Text>
                          )
                        ) : (
                          <Text style={styles.artifactHint}>展开后加载该任务的产物。</Text>
                        )}
                      </View>

                      <View style={styles.actionRow}>
                        {item.taskSessionId ? (
                          <TouchableOpacity
                            style={styles.secondaryAction}
                            onPress={(event) => {
                              event.stopPropagation();
                              router.push(`/chat/${item.taskSessionId}` as never);
                            }}
                          >
                            <Ionicons
                              name="document-text-outline"
                              size={15}
                              color={colors.accent}
                            />
                            <Text style={styles.secondaryActionText}>查看日志</Text>
                          </TouchableOpacity>
                        ) : null}
                        {isCancellable ? (
                          <TouchableOpacity
                            style={styles.dangerAction}
                            onPress={(event) => {
                              event.stopPropagation();
                              setCancelTarget(item);
                            }}
                          >
                            <Ionicons name="stop-circle-outline" size={15} color={colors.danger} />
                            <Text style={styles.dangerActionText}>停止任务</Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    </View>
                  ) : (
                    <View style={styles.collapsedHintRow}>
                      <Text style={styles.collapsedHint}>
                        {item.subtaskCount > 0
                          ? `${item.completedSubtaskCount}/${item.subtaskCount} 子任务`
                          : '点击查看详情、产物与日志'}
                      </Text>
                      <Ionicons name="chevron-down" size={14} color={colors.textSubtle} />
                    </View>
                  )}
                </TouchableOpacity>
              );
            }}
          />
        </>
      ) : null}

      <ConfirmDialog
        visible={Boolean(cancelTarget)}
        title="停止任务"
        message={
          cancelTarget
            ? `确认停止「${cancelTarget.title}」？子会话会立即中止并保留已产生的输出。`
            : undefined
        }
        confirmLabel="停止任务"
        confirmVariant="destructive"
        confirmLoading={cancellingId !== null}
        onConfirm={() => void handleCancelTask()}
        onCancel={() => {
          if (!cancellingId) setCancelTarget(null);
        }}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  headerAction: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },
  errorBox: { marginHorizontal: 16, marginBottom: 12, gap: 8, alignItems: 'center' },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryLink: { paddingHorizontal: 12, paddingVertical: 6 },
  retryLinkText: { ...textPresets.label, color: colors.accent },

  summaryRow: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, marginBottom: 12 },
  summaryCard: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 10,
  },
  summaryValue: { ...textPresets.subheading, color: colors.textStrong },
  summaryLabel: { ...textPresets.caption, color: colors.textMuted },

  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    marginBottom: 12,
  },

  emptyBox: { alignItems: 'center', gap: 8, paddingTop: 40 },
  emptyTitle: { ...textPresets.subheading, color: colors.textStrong },
  emptyDesc: { ...textPresets.body, color: colors.textMuted, textAlign: 'center' },

  listContent: { paddingHorizontal: 16, gap: 8, paddingBottom: 32 },
  taskCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    gap: 8,
  },
  taskCardExpanded: { borderColor: colors.accentBorder },
  taskHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  taskInfo: { flex: 1, gap: 2, minWidth: 0 },
  taskName: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  taskMeta: { ...textPresets.caption, color: colors.textMuted },

  progressBlock: { gap: 4 },
  progressHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  progressLabel: { ...textPresets.caption, color: colors.textMuted },
  progressValue: { ...textPresets.caption, color: colors.textDefault, fontWeight: '600' },
  progressTrack: {
    height: 6,
    borderRadius: radii.pill,
    backgroundColor: colors.surface2,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: radii.pill,
    backgroundColor: colors.accent,
  },

  collapsedHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    paddingTop: 2,
  },
  collapsedHint: { ...textPresets.caption, color: colors.textSubtle, flex: 1 },

  expandedBlock: {
    gap: 10,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: colors.lineSubtle,
  },
  descriptionText: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 19 },
  metaGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  metaItem: { ...textPresets.caption, color: colors.textMuted },
  metaWarning: { ...textPresets.caption, color: colors.warning, fontWeight: '600' },
  metaInfo: { ...textPresets.caption, color: colors.aux, fontWeight: '600' },
  sectionTitle: { ...textPresets.caption, color: colors.textStrong, fontWeight: '700' },
  dependencyBox: { gap: 4 },
  dependencyText: { ...textPresets.caption, color: colors.textMuted },
  resultBox: {
    backgroundColor: colors.surfaceSoft,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
    padding: 10,
    gap: 4,
  },
  resultText: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 19 },
  errorResultBox: {
    backgroundColor: colors.dangerMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    padding: 10,
    gap: 4,
  },
  errorResultText: { ...textPresets.bodySmall, color: colors.danger, lineHeight: 19 },
  terminalMeta: { ...textPresets.caption, color: colors.textMuted },
  subtaskSection: { gap: 6 },
  subtaskRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSoft,
  },
  subtaskInfo: { flex: 1, gap: 1, minWidth: 0 },
  subtaskName: { ...textPresets.bodySmall, color: colors.textStrong, fontWeight: '600' },
  subtaskMeta: { ...textPresets.caption, color: colors.textMuted },
  subtaskStopBtn: { paddingHorizontal: 8, paddingVertical: 4 },
  subtaskStopText: { ...textPresets.caption, color: colors.danger, fontWeight: '600' },

  artifactSection: { gap: 6 },
  artifactHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  refreshArtifactsText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },
  artifactLoadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  artifactErrorRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  artifactErrorText: { ...textPresets.caption, color: colors.danger, flex: 1 },
  artifactHint: { ...textPresets.caption, color: colors.textMuted },
  artifactRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    paddingHorizontal: 10,
    backgroundColor: colors.surfaceSoft,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
  },
  artifactInfo: { flex: 1, gap: 1, minWidth: 0 },
  artifactName: { ...textPresets.bodySmall, color: colors.textStrong, fontWeight: '600' },
  artifactMeta: { ...textPresets.caption, color: colors.textMuted },

  actionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingTop: 2 },
  secondaryAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  secondaryActionText: { ...textPresets.label, color: colors.accent },
  dangerAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerMuted,
  },
  dangerActionText: { ...textPresets.label, color: colors.danger },
});
