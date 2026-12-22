import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import {
  createSessionsClient,
  type SessionFileChangesProjection,
  type SessionFileReviewDecision,
} from '@openAwork/web-client';
import { listSessions } from '../src/db/session-store';
import { Screen } from '../src/components/Screen';
import { ScreenHeader, SurfaceCard } from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import {
  collectSessionReviewTargets,
  executeSessionReviewDecision,
  groupSessionReviewFiles,
  summarizeSessionReviewGroups,
  type SessionReviewGroup,
} from '../src/changes/session-review';
import { buildSessionReviewDiff, sliceSessionReviewDiff } from '../src/changes/session-diff';
import type { ReviewDiffLine } from '../src/changes/change-review';

interface SessionChoice {
  id: string;
  title: string | null;
  updatedAt: number;
}

function formatUpdatedAt(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '未知时间';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未知时间';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day} ${hour}:${minute}`;
}

function fileStatusLabel(status?: SessionReviewGroup['status']): string {
  if (status === 'added') return '新增';
  if (status === 'deleted') return '删除';
  return '修改';
}

function reviewBadgeStyle(group: SessionReviewGroup): {
  label: string;
  backgroundColor: string;
  borderColor: string;
  color: string;
} {
  if (group.reviewStatus === 'accepted') {
    return {
      label: '已接受',
      backgroundColor: colors.successMuted,
      borderColor: colors.successBorder,
      color: colors.success,
    };
  }
  if (group.reviewStatus === 'rejected') {
    return {
      label: '已拒绝',
      backgroundColor: colors.dangerMuted,
      borderColor: colors.dangerBorder,
      color: colors.danger,
    };
  }
  if (group.reviewableEntries.length === 0) {
    return {
      label: '不可审查',
      backgroundColor: colors.surface2,
      borderColor: colors.lineDefault,
      color: colors.textMuted,
    };
  }
  if (group.mixedReviewStatus) {
    return {
      label: '部分接受',
      backgroundColor: colors.auxMuted,
      borderColor: colors.auxBorder,
      color: colors.aux,
    };
  }
  return {
    label:
      group.pendingCount > 0 && group.reviewableEntries.some((entry) => entry.reviewStatus)
        ? '部分待审'
        : '待审查',
    backgroundColor: colors.warningMuted,
    borderColor: colors.warningBorder,
    color: colors.warning,
  };
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

/** 会话级变更审阅：按文件聚合多条写入记录，支持接受或拒绝并还原。 */
export default function SessionReviewScreen() {
  const params = useLocalSearchParams<{ sessionId?: string }>();
  const paramSessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
  const { accessToken, gatewayUrl } = useAuthStore();
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    paramSessionId.length > 0 ? paramSessionId : null,
  );
  const [sessionChoices, setSessionChoices] = useState<SessionChoice[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [groups, setGroups] = useState<SessionReviewGroup[]>([]);
  const [serverSummary, setServerSummary] = useState<
    SessionFileChangesProjection['summary'] | null
  >(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [diffs, setDiffs] = useState<Record<string, ReviewDiffLine[]>>({});
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyDecision, setBusyDecision] = useState<SessionFileReviewDecision | null>(null);
  const requestIdRef = useRef(0);

  const sessionsClient = useMemo(
    () => (gatewayUrl ? createSessionsClient(gatewayUrl) : null),
    [gatewayUrl],
  );

  useEffect(() => {
    if (paramSessionId.length > 0) {
      setActiveSessionId(paramSessionId);
    }
  }, [paramSessionId]);

  const loadSessionChoices = useCallback(async () => {
    setSessionsLoading(true);
    setSessionsError(null);
    try {
      const local = await listSessions();
      let choices: SessionChoice[] = local.map((session) => ({
        id: session.id,
        title: session.title,
        updatedAt: session.updated_at,
      }));
      if (choices.length === 0 && accessToken && sessionsClient) {
        const remote = await sessionsClient.list(accessToken);
        choices = remote.map((session) => ({
          id: session.id,
          title: session.title ?? null,
          updatedAt: session.updatedAt ?? 0,
        }));
      }
      setSessionChoices(choices.slice(0, 30));
    } catch (loadError) {
      setSessionChoices([]);
      setSessionsError(errorMessage(loadError, '加载会话列表失败'));
    } finally {
      setSessionsLoading(false);
    }
  }, [accessToken, sessionsClient]);

  const loadChanges = useCallback(
    async (targetSessionId: string, mode: 'refresh' | 'initial' = 'initial') => {
      if (!accessToken || !sessionsClient) {
        setError('请先登录并连接网关');
        setLoading(false);
        setRefreshing(false);
        return;
      }
      const requestId = ++requestIdRef.current;
      if (mode === 'refresh') setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const projection = await sessionsClient.getFileChanges(accessToken, targetSessionId, {
          includeText: true,
        });
        if (requestId !== requestIdRef.current) return;
        const nextGroups = groupSessionReviewFiles(projection.fileDiffs ?? []);
        setGroups(nextGroups);
        setServerSummary(projection.summary ?? null);
        setExpanded(new Set());
        setDiffs({});
        setSelected((previous) => {
          const next = new Set<string>();
          for (const group of nextGroups) {
            if (
              previous.has(group.file) &&
              (group.acceptTargets.length > 0 || group.rejectTargets.length > 0)
            ) {
              next.add(group.file);
            }
          }
          return next;
        });
      } catch (loadError) {
        if (requestId !== requestIdRef.current) return;
        setError(errorMessage(loadError, '加载会话文件变更失败'));
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [accessToken, sessionsClient],
  );

  useFocusEffect(
    useCallback(() => {
      if (activeSessionId) {
        void loadChanges(activeSessionId);
      } else {
        void loadSessionChoices();
      }
    }, [activeSessionId, loadChanges, loadSessionChoices]),
  );

  function openSession(sessionId: string) {
    requestIdRef.current += 1;
    setActiveSessionId(sessionId);
    setGroups([]);
    setServerSummary(null);
    setSelected(new Set());
    setExpanded(new Set());
    setDiffs({});
    setError(null);
    setLoading(true);
  }

  function switchSession() {
    requestIdRef.current += 1;
    setActiveSessionId(null);
    setGroups([]);
    setServerSummary(null);
    setSelected(new Set());
    setExpanded(new Set());
    setDiffs({});
    setError(null);
    setLoading(false);
  }

  function toggleExpanded(group: SessionReviewGroup) {
    const willOpen = !expanded.has(group.file);
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(group.file)) next.delete(group.file);
      else next.add(group.file);
      return next;
    });
    if (willOpen) {
      setDiffs((previous) => {
        if (previous[group.file]) return previous;
        return {
          ...previous,
          [group.file]: group.hasText ? buildSessionReviewDiff(group.before, group.after) : [],
        };
      });
    }
  }

  function toggleSelect(file: string) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(file)) next.delete(file);
      else next.add(file);
      return next;
    });
  }

  const summary = summarizeSessionReviewGroups(groups);
  const actionableGroups = groups.filter(
    (group) => group.acceptTargets.length > 0 || group.rejectTargets.length > 0,
  );
  const allActionableSelected =
    actionableGroups.length > 0 && actionableGroups.every((group) => selected.has(group.file));
  const selectedAcceptFiles = groups.filter(
    (group) => selected.has(group.file) && group.acceptTargets.length > 0,
  ).length;
  const selectedRejectFiles = groups.filter(
    (group) => selected.has(group.file) && group.rejectTargets.length > 0,
  ).length;

  function toggleSelectAll() {
    setSelected((previous) => {
      if (allActionableSelected) return new Set();
      const next = new Set(previous);
      for (const group of actionableGroups) next.add(group.file);
      return next;
    });
  }

  async function runDecision(decision: SessionFileReviewDecision) {
    if (!accessToken || !sessionsClient || !activeSessionId) return;
    const targets = collectSessionReviewTargets(groups, selected, decision);
    if (targets.length === 0) {
      Alert.alert(
        '提示',
        decision === 'accepted' ? '没有可接受的已选文件' : '没有可还原的已选文件',
      );
      return;
    }
    setBusyDecision(decision);
    try {
      const result = await executeSessionReviewDecision({
        token: accessToken,
        sessionId: activeSessionId,
        client: sessionsClient,
        groups,
        selectedFiles: selected,
        decision,
      });
      if (result.failed) {
        Alert.alert(
          decision === 'accepted' ? '部分接受失败' : '部分还原失败',
          `已处理 ${result.applied.length} 条，失败于 ${result.failed.target.filePath}：${errorMessage(result.failed.error, '请稍后重试')}`,
        );
      } else {
        Alert.alert(
          '成功',
          decision === 'accepted'
            ? `已接受 ${result.applied.length} 条变更`
            : `已还原 ${result.applied.length} 条变更`,
        );
      }
      setSelected(new Set());
      await loadChanges(activeSessionId, 'refresh');
    } catch (decisionError) {
      Alert.alert(
        decision === 'accepted' ? '接受失败' : '还原失败',
        errorMessage(decisionError, '请稍后重试'),
      );
    } finally {
      setBusyDecision(null);
    }
  }

  function handleAccept() {
    if (selectedAcceptFiles === 0) {
      Alert.alert('提示', '请先选择待接受的变更文件');
      return;
    }
    void runDecision('accepted');
  }

  function handleReject() {
    if (selectedRejectFiles === 0) {
      Alert.alert('提示', '请先选择要还原的变更文件');
      return;
    }
    Alert.alert(
      '确认还原',
      `将拒绝并还原 ${selectedRejectFiles} 个文件的会话变更？对应文件会回滚到本次会话开始前的内容，操作完成后生成新的审查决定。`,
      [
        { text: '取消', style: 'cancel' },
        { text: '还原', style: 'destructive', onPress: () => void runDecision('rejected') },
      ],
    );
  }

  if (!activeSessionId) {
    return (
      <Screen>
        <ScreenHeader title="会话审阅" />
        {sessionsError ? (
          <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
            <Text style={styles.errorText}>{sessionsError}</Text>
            <TouchableOpacity style={styles.retryLink} onPress={() => void loadSessionChoices()}>
              <Text style={styles.retryLinkText}>重试</Text>
            </TouchableOpacity>
          </SurfaceCard>
        ) : null}
        {sessionsLoading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>正在加载会话…</Text>
          </View>
        ) : (
          <FlatList
            data={sessionChoices}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.listContent}
            ListHeaderComponent={
              <Text style={styles.hintText}>
                选择要审阅文件变更的会话；也可从聊天页顶部直接进入。
              </Text>
            }
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Text style={styles.emptyTitle}>暂无会话</Text>
                <Text style={styles.emptyDesc}>请先在聊天页创建或打开一个会话。</Text>
              </View>
            }
            renderItem={({ item }) => (
              <TouchableOpacity
                style={styles.sessionRow}
                onPress={() => openSession(item.id)}
                activeOpacity={0.7}
              >
                <View style={styles.sessionText}>
                  <Text style={styles.sessionTitle} numberOfLines={1}>
                    {item.title?.trim() || '未命名会话'}
                  </Text>
                  <Text style={styles.sessionMeta} numberOfLines={1}>
                    {formatUpdatedAt(item.updatedAt)} · {item.id}
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
              </TouchableOpacity>
            )}
          />
        )}
      </Screen>
    );
  }

  const badgeFor = (group: SessionReviewGroup) => reviewBadgeStyle(group);
  const additions = serverSummary?.totalAdditions ?? summary.additions;
  const deletions = serverSummary?.totalDeletions ?? summary.deletions;

  return (
    <Screen>
      <ScreenHeader
        title="会话审阅"
        right={
          <TouchableOpacity
            onPress={switchSession}
            accessibilityRole="button"
            accessibilityLabel="切换会话"
          >
            <Text style={styles.switchLink}>切换会话</Text>
          </TouchableOpacity>
        }
      />

      {error ? (
        <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryLink}
            onPress={() => void loadChanges(activeSessionId, 'initial')}
          >
            <Text style={styles.retryLinkText}>重试</Text>
          </TouchableOpacity>
        </SurfaceCard>
      ) : null}

      {loading ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.loadingText}>加载中…</Text>
        </View>
      ) : null}

      {!loading && !error ? (
        <>
          <View style={styles.summaryWrap}>
            <SurfaceCard variant="soft" radius="lg" style={styles.summaryCard}>
              <View style={styles.summaryTitleRow}>
                <Text style={styles.summaryTitle}>
                  {summary.files} 文件 · {summary.edits} 次修改
                </Text>
                {actionableGroups.length > 0 ? (
                  <TouchableOpacity
                    onPress={toggleSelectAll}
                    accessibilityRole="button"
                    accessibilityLabel={allActionableSelected ? '取消全选' : '全选'}
                  >
                    <Text style={styles.selectAllLink}>
                      {allActionableSelected ? '取消全选' : '全选'}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              <Text style={styles.summaryMeta}>
                +{additions} / -{deletions} · 待审 {summary.pendingFiles} · 已接受{' '}
                {summary.acceptedFiles} · 已拒绝 {summary.rejectedFiles}
              </Text>
              <Text style={styles.summarySession} numberOfLines={1}>
                会话 {activeSessionId}
              </Text>
            </SurfaceCard>
          </View>

          <FlatList
            data={groups}
            keyExtractor={(item) => item.file}
            contentContainerStyle={styles.listContent}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={() => void loadChanges(activeSessionId, 'refresh')}
                tintColor={colors.accent}
                colors={[colors.accent]}
              />
            }
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Text style={styles.emptyTitle}>暂无可审阅的变更</Text>
                <Text style={styles.emptyDesc}>
                  该会话尚未产生可审查的文件变更，或变更已全部回滚。
                </Text>
              </View>
            }
            renderItem={({ item }) => {
              const badge = badgeFor(item);
              const actionable = item.acceptTargets.length > 0 || item.rejectTargets.length > 0;
              const isSelected = selected.has(item.file);
              const isExpanded = expanded.has(item.file);
              const preview = sliceSessionReviewDiff(diffs[item.file] ?? []);
              return (
                <View style={[styles.fileCard, isSelected && styles.fileCardSelected]}>
                  <TouchableOpacity
                    style={[styles.fileHeader, !actionable && styles.fileCardDisabled]}
                    onPress={() => {
                      if (actionable) toggleSelect(item.file);
                    }}
                    disabled={!actionable}
                    activeOpacity={0.7}
                  >
                    <Ionicons
                      name={isSelected ? 'checkmark-circle' : 'ellipse-outline'}
                      size={20}
                      color={isSelected ? colors.accent : colors.textSubtle}
                    />
                    <View style={styles.fileMain}>
                      <Text style={styles.filePath} numberOfLines={2}>
                        {item.file}
                      </Text>
                      <Text style={styles.fileMeta}>
                        {fileStatusLabel(item.status)} · {item.editCount} 次修改 · +{item.additions}{' '}
                        / -{item.deletions} · 待审 {item.pendingCount}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.badge,
                        { backgroundColor: badge.backgroundColor, borderColor: badge.borderColor },
                      ]}
                    >
                      <Text style={[styles.badgeText, { color: badge.color }]}>{badge.label}</Text>
                    </View>
                  </TouchableOpacity>

                  <View style={styles.fileFooterRow}>
                    <TouchableOpacity
                      style={styles.diffToggleBtn}
                      onPress={() => toggleExpanded(item)}
                      accessibilityRole="button"
                      accessibilityLabel={isExpanded ? '收起差异' : '查看差异'}
                    >
                      <Ionicons
                        name={isExpanded ? 'chevron-up' : 'chevron-down'}
                        size={14}
                        color={colors.accent}
                      />
                      <Text style={styles.diffToggleText}>
                        {isExpanded ? '收起差异' : '查看差异'}
                      </Text>
                    </TouchableOpacity>
                    <Text style={styles.diffHint}>
                      {item.hasText ? '文件级差异预览' : '无文本内容'}
                    </Text>
                  </View>

                  {isExpanded ? (
                    <View style={styles.diffPanel}>
                      {!item.hasText ? (
                        <Text style={styles.diffEmptyText}>该记录未返回文件文本内容。</Text>
                      ) : preview.total === 0 ? (
                        <Text style={styles.diffEmptyText}>文件内容没有行级差异。</Text>
                      ) : (
                        <>
                          <ScrollView
                            horizontal
                            showsHorizontalScrollIndicator={false}
                            contentContainerStyle={styles.diffScrollContent}
                          >
                            <View>
                              {preview.lines.map((line, index) => (
                                <View
                                  key={`${item.file}-${index}`}
                                  style={[
                                    styles.diffLine,
                                    line.kind === 'add' && styles.diffLineAdd,
                                    line.kind === 'remove' && styles.diffLineRemove,
                                    line.kind === 'hunk' && styles.diffLineHunk,
                                  ]}
                                >
                                  <Text style={styles.diffLineNo}>{line.oldLine ?? ''}</Text>
                                  <Text style={styles.diffLineNo}>{line.newLine ?? ''}</Text>
                                  <Text
                                    style={[
                                      styles.diffMarker,
                                      line.kind === 'add' && styles.diffAddText,
                                      line.kind === 'remove' && styles.diffRemoveText,
                                      line.kind === 'hunk' && styles.diffHunkText,
                                    ]}
                                  >
                                    {line.kind === 'add'
                                      ? '+'
                                      : line.kind === 'remove'
                                        ? '-'
                                        : line.kind === 'hunk'
                                          ? '…'
                                          : ' '}
                                  </Text>
                                  <Text
                                    style={[
                                      styles.diffText,
                                      line.kind === 'add' && styles.diffAddText,
                                      line.kind === 'remove' && styles.diffRemoveText,
                                      line.kind === 'hunk' && styles.diffHunkText,
                                    ]}
                                  >
                                    {line.text}
                                  </Text>
                                </View>
                              ))}
                            </View>
                          </ScrollView>
                          {preview.truncated ? (
                            <Text style={styles.diffTruncatedText}>
                              仅显示前 {preview.lines.length} 行，共 {preview.total} 行差异。
                            </Text>
                          ) : null}
                        </>
                      )}
                    </View>
                  ) : null}
                </View>
              );
            }}
          />

          <View style={styles.actionBar}>
            <TouchableOpacity
              style={[
                styles.acceptBtn,
                (selectedAcceptFiles === 0 || busyDecision !== null) && styles.disabledButton,
              ]}
              disabled={busyDecision !== null || selectedAcceptFiles === 0}
              onPress={handleAccept}
            >
              {busyDecision === 'accepted' ? (
                <ActivityIndicator size="small" color={colors.white} />
              ) : (
                <Text style={styles.acceptText}>接受已选 {selectedAcceptFiles}</Text>
              )}
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.rejectBtn,
                (selectedRejectFiles === 0 || busyDecision !== null) && styles.disabledButton,
              ]}
              disabled={busyDecision !== null || selectedRejectFiles === 0}
              onPress={handleReject}
            >
              {busyDecision === 'rejected' ? (
                <ActivityIndicator size="small" color={colors.white} />
              ) : (
                <Text style={styles.rejectText}>还原已选 {selectedRejectFiles}</Text>
              )}
            </TouchableOpacity>
          </View>
        </>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loadingBox: { alignItems: 'center', paddingVertical: 40, gap: 8 },
  loadingText: { ...textPresets.bodySmall, color: colors.textMuted },
  errorCard: { marginHorizontal: 16, marginBottom: 10, gap: 8 },
  errorText: { ...textPresets.bodySmall, color: colors.danger },
  retryLink: { alignSelf: 'flex-start' },
  retryLinkText: { ...textPresets.bodySmall, color: colors.accent, fontWeight: '600' },
  hintText: { ...textPresets.bodySmall, color: colors.textMuted, marginBottom: 4 },
  listContent: { paddingHorizontal: 16, paddingBottom: 24, gap: 8 },
  emptyBox: { alignItems: 'center', gap: 8, paddingTop: 40, paddingHorizontal: 16 },
  emptyTitle: { ...textPresets.subheading, color: colors.textStrong },
  emptyDesc: { ...textPresets.body, color: colors.textMuted, textAlign: 'center' },
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface1,
  },
  sessionText: { flex: 1, gap: 3 },
  sessionTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  sessionMeta: { ...textPresets.caption, color: colors.textMuted },
  switchLink: { ...textPresets.bodySmall, color: colors.accent, fontWeight: '600' },
  summaryWrap: { paddingHorizontal: 16, paddingBottom: 10 },
  summaryCard: { gap: 4 },
  summaryTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  summaryTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  selectAllLink: { ...textPresets.bodySmall, color: colors.accent, fontWeight: '600' },
  summaryMeta: { ...textPresets.bodySmall, color: colors.textMuted },
  summarySession: { ...textPresets.caption, color: colors.textSubtle },
  fileCard: {
    gap: 8,
    padding: 12,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface1,
  },
  fileCardSelected: {
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  fileCardDisabled: { opacity: 0.7 },
  fileHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  fileMain: { flex: 1, gap: 4, minWidth: 0 },
  filePath: {
    ...textPresets.bodySmall,
    color: colors.textStrong,
    fontWeight: '600',
    fontFamily: 'monospace',
  },
  fileMeta: { ...textPresets.caption, color: colors.textMuted },
  badge: {
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  badgeText: { ...textPresets.caption, fontWeight: '600' },
  fileFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 30,
  },
  diffToggleBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  diffToggleText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },
  diffHint: { ...textPresets.caption, color: colors.textSubtle },
  diffPanel: {
    marginLeft: 30,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
    backgroundColor: colors.surfaceSoft,
    padding: 6,
    gap: 4,
  },
  diffScrollContent: { paddingRight: 8 },
  diffLine: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 20,
    paddingVertical: 1,
    borderRadius: 3,
  },
  diffLineAdd: { backgroundColor: colors.successMuted },
  diffLineRemove: { backgroundColor: colors.dangerMuted },
  diffLineHunk: { backgroundColor: colors.auxMuted },
  diffLineNo: {
    width: 32,
    textAlign: 'right',
    paddingRight: 4,
    fontSize: 10,
    lineHeight: 16,
    color: colors.textSubtle,
    fontFamily: 'monospace',
  },
  diffMarker: {
    width: 12,
    textAlign: 'center',
    fontSize: 12,
    lineHeight: 16,
    color: colors.textMuted,
    fontFamily: 'monospace',
  },
  diffText: {
    fontSize: 12,
    lineHeight: 16,
    color: colors.textDefault,
    fontFamily: 'monospace',
  },
  diffAddText: { color: colors.success },
  diffRemoveText: { color: colors.danger },
  diffHunkText: { color: colors.aux, fontWeight: '600' },
  diffEmptyText: { ...textPresets.caption, color: colors.textMuted, padding: 4 },
  diffTruncatedText: { ...textPresets.caption, color: colors.textMuted, paddingHorizontal: 4 },
  actionBar: {
    flexDirection: 'row',
    gap: 10,
    padding: 16,
    borderTopWidth: 1,
    borderTopColor: colors.lineDefault,
    backgroundColor: colors.surface1,
  },
  acceptBtn: {
    flex: 1,
    height: 46,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.lg,
    backgroundColor: colors.success,
  },
  acceptText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
  rejectBtn: {
    flex: 1,
    height: 46,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.lg,
    backgroundColor: colors.danger,
  },
  rejectText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
  disabledButton: { opacity: 0.5 },
});
