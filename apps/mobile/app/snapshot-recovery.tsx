import { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import {
  createSessionsClient,
  createSnapshotTreesClient,
  type RestorePreviewFile,
} from '@openAwork/web-client';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';
import { listSessions } from '../src/db/session-store';
import {
  buildRestoreSelectionInput,
  describeRestoreFileAction,
  formatSnapshotTime,
  isAllRestoreFilesSelected,
  mapSnapshotTreeEntries,
  normalizeRestorePreview,
  selectableRestoreFiles,
  summarizeSelectedRestoreFiles,
  toggleAllRestoreFileSelection,
  toggleRestoreFileSelection,
  type RestoreFileAction,
  type SnapshotItemModel,
  type SnapshotRestorePreviewModel,
} from '../src/snapshots/snapshot-recovery';

interface SessionChoice {
  id: string;
  title: string | null;
  updatedAt: number;
}

const TYPE_MAP = {
  auto: { icon: 'time-outline' as const, color: colors.textMuted },
  manual: { icon: 'bookmark-outline' as const, color: colors.aux },
  checkpoint: { icon: 'flag-outline' as const, color: colors.accent },
};

const RESTORE_ACTION_META: Record<
  RestoreFileAction,
  { label: string; color: string; icon: keyof typeof Ionicons.glyphMap }
> = {
  create: { label: '新增', color: colors.success, icon: 'add-circle-outline' },
  modify: { label: '修改', color: colors.warning, icon: 'create-outline' },
  delete: { label: '删除', color: colors.danger, icon: 'trash-outline' },
  noop: { label: '无变化', color: colors.textMuted, icon: 'remove-circle-outline' },
};

/** S29: 快照恢复预览 */
export default function SnapshotRecoveryScreen() {
  const { sessionId } = useLocalSearchParams<{ sessionId?: string }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [snapshots, setSnapshots] = useState<SnapshotItemModel[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [preview, setPreviewState] = useState<SnapshotRestorePreviewModel | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [sessionChoices, setSessionChoices] = useState<SessionChoice[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const selectedIdRef = useRef<string | null>(null);
  const snapshotRequestIdRef = useRef(0);
  const previewRequestIdRef = useRef(0);

  const loadSessionChoices = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setSessionChoices([]);
      return;
    }
    setSessionsLoading(true);
    try {
      const local = await listSessions();
      let choices: SessionChoice[] = local.map((session) => ({
        id: session.id,
        title: session.title,
        updatedAt: session.updated_at,
      }));
      if (choices.length === 0) {
        const remote = await createSessionsClient(gatewayUrl).list(accessToken, {
          excludeTeam: true,
        });
        choices = remote.map((session) => ({
          id: session.id,
          title: session.title ?? null,
          updatedAt: session.updatedAt ?? 0,
        }));
      }
      setSessionChoices(choices);
    } catch {
      setSessionChoices([]);
    } finally {
      setSessionsLoading(false);
    }
  }, [accessToken, gatewayUrl]);

  useEffect(() => {
    if (!sessionId) {
      void loadSessionChoices();
    }
  }, [loadSessionChoices, sessionId]);

  const applySnapshots = useCallback((mapped: SnapshotItemModel[]) => {
    setSnapshots(mapped);
    const current = selectedIdRef.current;
    if (current && !mapped.some((item) => item.id === current)) {
      selectedIdRef.current = null;
      previewRequestIdRef.current += 1;
      setSelectedId(null);
      setPreviewState(null);
      setPreviewError(null);
      setPreviewLoading(false);
      setSelectedFiles(new Set());
      setDetailsExpanded(false);
    }
  }, []);

  const loadSnapshots = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      setRefreshing(false);
      return;
    }
    if (!sessionId) {
      setError(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    setError(null);
    const requestId = ++snapshotRequestIdRef.current;
    try {
      const snapshotClient = createSnapshotTreesClient(gatewayUrl);
      const resp = await snapshotClient.list(accessToken, sessionId);
      if (requestId !== snapshotRequestIdRef.current) return;
      applySnapshots(mapSnapshotTreeEntries(resp.trees ?? []));
    } catch {
      // 兼容旧网关：回退到 sessions API 的 listSnapshots
      try {
        const sessionsClient = createSessionsClient(gatewayUrl);
        const sessionSnapshots = await sessionsClient.listSnapshots(accessToken, sessionId);
        if (requestId !== snapshotRequestIdRef.current) return;
        const mapped: SnapshotItemModel[] = sessionSnapshots.map((snapshot) => {
          const type: SnapshotItemModel['type'] =
            snapshot.scopeKind === 'backup' ? 'auto' : 'manual';
          const label =
            snapshot.scopeKind === 'backup'
              ? '自动备份'
              : snapshot.scopeKind === 'scope'
                ? '范围快照'
                : '请求快照';
          return {
            id: snapshot.snapshotRef,
            treeHash: snapshot.snapshotRef,
            label,
            time: formatSnapshotTime(snapshot.createdAt),
            changes: snapshot.summary.files,
            additions: snapshot.summary.additions,
            deletions: snapshot.summary.deletions,
            type,
          };
        });
        applySnapshots(mapped);
      } catch (fallbackError) {
        if (requestId === snapshotRequestIdRef.current) {
          setError(fallbackError instanceof Error ? fallbackError.message : '加载快照列表失败');
        }
      }
    } finally {
      if (requestId === snapshotRequestIdRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [accessToken, applySnapshots, gatewayUrl, sessionId]);

  useFocusEffect(
    useCallback(() => {
      void loadSnapshots();
    }, [loadSnapshots]),
  );

  const loadPreview = useCallback(
    async (snapshot: SnapshotItemModel, preserveSelection = false) => {
      if (!accessToken || !gatewayUrl || !sessionId) return;
      const requestId = ++previewRequestIdRef.current;
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const snapshotClient = createSnapshotTreesClient(gatewayUrl);
        const result = await snapshotClient.restoreToTree(accessToken, sessionId, {
          treeHash: snapshot.treeHash,
          mode: 'preview',
        });
        if (requestId !== previewRequestIdRef.current || selectedIdRef.current !== snapshot.id) {
          return;
        }
        if (result.mode !== 'preview') return;
        const normalized = normalizeRestorePreview(
          result.treeHash ?? snapshot.treeHash,
          result.files,
          result.summary,
        );
        setPreviewState(normalized);
        setSelectedFiles((previous) => {
          const selectable = selectableRestoreFiles(normalized.files).map((file) => file.filePath);
          if (preserveSelection && previous.size > 0) {
            const kept = selectable.filter((filePath) => previous.has(filePath));
            return new Set(kept.length > 0 ? kept : selectable);
          }
          return new Set(selectable);
        });
      } catch (previewLoadError) {
        if (requestId !== previewRequestIdRef.current || selectedIdRef.current !== snapshot.id) {
          return;
        }
        setPreviewState(null);
        setSelectedFiles(new Set());
        setPreviewError(
          previewLoadError instanceof Error ? previewLoadError.message : '预览恢复差异失败',
        );
      } finally {
        if (requestId === previewRequestIdRef.current) {
          setPreviewLoading(false);
        }
      }
    },
    [accessToken, gatewayUrl, sessionId],
  );

  function handleSelectSnapshot(snapshot: SnapshotItemModel) {
    selectedIdRef.current = snapshot.id;
    setSelectedId(snapshot.id);
    setPreviewState(null);
    setPreviewError(null);
    setSelectedFiles(new Set());
    setDetailsExpanded(false);
    void loadPreview(snapshot, false);
  }

  function handlePreview() {
    const snapshot = snapshots.find((item) => item.id === selectedIdRef.current);
    if (!snapshot) {
      Alert.alert('提示', '请先选择一个快照');
      return;
    }
    void loadPreview(snapshot, true);
  }

  async function performRestore(
    snapshot: SnapshotItemModel,
    input: { treeHash: string; files: string[]; deleteMissing: boolean },
  ) {
    if (!accessToken || !gatewayUrl || !sessionId) return;
    setRestoring(true);
    try {
      const snapshotClient = createSnapshotTreesClient(gatewayUrl);
      const result = await snapshotClient.restoreToTree(accessToken, sessionId, {
        treeHash: input.treeHash,
        mode: 'apply',
        files: input.files,
        deleteMissing: input.deleteMissing,
      });
      if (result.mode === 'apply') {
        Alert.alert('恢复成功', `已恢复 ${result.changed} 个文件`, [
          {
            text: '继续查看',
            style: 'cancel',
          },
          {
            text: '返回聊天',
            onPress: () => router.replace(`/chat/${sessionId}`),
          },
        ]);
        setSelectedFiles(new Set());
        setPreviewState(null);
        setDetailsExpanded(false);
        setRefreshing(true);
        void loadSnapshots();
        void loadPreview(snapshot, false);
      }
    } catch (restoreError) {
      Alert.alert('恢复失败', restoreError instanceof Error ? restoreError.message : '请稍后重试');
    } finally {
      setRestoring(false);
    }
  }

  function handleRestore() {
    const snapshot = snapshots.find((item) => item.id === selectedIdRef.current);
    if (!snapshot) {
      Alert.alert('提示', '请先选择一个快照');
      return;
    }
    if (!preview || preview.treeHash !== snapshot.treeHash) {
      Alert.alert('提示', '请先等待恢复预览完成');
      return;
    }
    const summary = summarizeSelectedRestoreFiles(preview.files, selectedFiles);
    if (summary.selectedCount === 0) {
      Alert.alert('提示', '请先选择要恢复的文件');
      return;
    }
    const input = buildRestoreSelectionInput(preview, selectedFiles);
    Alert.alert(
      '确认恢复',
      `将恢复「${snapshot.label}」中的 ${input.files.length} 个文件？${
        summary.requiresDeleteMissing ? '其中包含会删除当前文件的变更。' : ''
      }恢复会覆盖当前未提交的所选变更。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: `恢复 ${input.files.length} 个文件`,
          style: 'destructive',
          onPress: () => void performRestore(snapshot, input),
        },
      ],
    );
  }

  if (!sessionId) {
    return (
      <Screen>
        <ScreenHeader
          title="快照恢复"
          right={
            <TouchableOpacity
              style={styles.headerAction}
              onPress={() => void loadSessionChoices()}
              accessibilityLabel="刷新会话列表"
            >
              <Ionicons name="refresh-outline" size={18} color={colors.aux} />
            </TouchableOpacity>
          }
        />
        <Text style={styles.title}>选择会话</Text>
        <Text style={styles.subtitle}>快照按会话记录，请选择要查看或恢复快照的会话。</Text>

        {sessionsLoading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>加载中…</Text>
          </View>
        ) : (
          <FlatList
            data={sessionChoices}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Ionicons name="camera-outline" size={40} color={colors.textSubtle} />
                <Text style={styles.emptyTitle}>暂无会话</Text>
                <Text style={styles.emptyDesc}>先创建或同步一个会话，再查看它的快照。</Text>
                <TouchableOpacity
                  style={styles.sessionLinkBtn}
                  onPress={() => router.push('/sessions')}
                >
                  <Text style={styles.sessionLinkText}>打开会话列表</Text>
                </TouchableOpacity>
              </View>
            }
            renderItem={({ item }) => (
              <TouchableOpacity
                style={styles.sessionCard}
                activeOpacity={0.7}
                onPress={() =>
                  router.replace({
                    pathname: '/snapshot-recovery',
                    params: { sessionId: item.id },
                  })
                }
              >
                <View style={styles.sessionIconWrap}>
                  <Ionicons name="chatbubble-ellipses-outline" size={16} color={colors.accent} />
                </View>
                <View style={styles.sessionInfo}>
                  <Text style={styles.sessionTitle} numberOfLines={1}>
                    {item.title?.trim() || '未命名会话'}
                  </Text>
                  <Text style={styles.sessionMeta} numberOfLines={1}>
                    {item.id}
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

  const selectedSnapshot = selectedId
    ? (snapshots.find((item) => item.id === selectedId) ?? null)
    : null;
  const selectedSummary = preview
    ? summarizeSelectedRestoreFiles(preview.files, selectedFiles)
    : null;
  const previewSelectableCount = preview ? selectableRestoreFiles(preview.files).length : 0;
  const allSelected = preview ? isAllRestoreFilesSelected(preview.files, selectedFiles) : false;
  const selectedPreviewDetails: RestorePreviewFile[] =
    preview && detailsExpanded
      ? preview.files.filter((file) => file.changed && selectedFiles.has(file.filePath))
      : [];
  const selectedFileCount = selectedSummary?.selectedCount ?? 0;

  const previewPanel = selectedSnapshot ? (
    <View style={styles.previewCard}>
      <View style={styles.previewHeaderRow}>
        <Ionicons name="layers-outline" size={16} color={colors.accent} />
        <Text style={styles.previewTitle} numberOfLines={1}>
          恢复范围 · {selectedSnapshot.label}
        </Text>
      </View>

      {previewLoading ? (
        <View style={styles.previewStateRow}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text style={styles.previewHint}>正在计算恢复差异…</Text>
        </View>
      ) : previewError ? (
        <View style={styles.previewStateRow}>
          <Text style={styles.previewErrorText}>{previewError}</Text>
          <TouchableOpacity
            onPress={() => void loadPreview(selectedSnapshot, false)}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={styles.previewLink}>重试</Text>
          </TouchableOpacity>
        </View>
      ) : preview ? (
        <>
          <View style={styles.previewSummaryRow}>
            <Text style={styles.previewSummaryText}>
              已选 {selectedFileCount} / {previewSelectableCount} 个可恢复文件
            </Text>
            {previewSelectableCount > 0 ? (
              <TouchableOpacity
                onPress={() =>
                  setSelectedFiles((previous) =>
                    toggleAllRestoreFileSelection(preview.files, previous),
                  )
                }
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Text style={styles.previewLink}>{allSelected ? '取消全选' : '全选'}</Text>
              </TouchableOpacity>
            ) : null}
          </View>

          <Text style={styles.previewSummarySub}>
            {selectedSummary && selectedSummary.selectedCount > 0
              ? `将撤销 +${selectedSummary.additions} 行 / -${selectedSummary.deletions} 行${
                  selectedSummary.requiresDeleteMissing ? ' · 包含删除文件' : ''
                }`
              : preview.summary.changed === 0
                ? '当前工作区内容与该快照一致，无需恢复'
                : '请选择要恢复的文件'}
          </Text>
          <Text style={styles.previewWarning}>恢复会覆盖当前未提交的所选变更。</Text>

          {preview.summary.changed > 0 ? (
            <>
              <TouchableOpacity
                style={styles.previewDetailsToggle}
                onPress={() => setDetailsExpanded((value) => !value)}
              >
                <Text style={styles.previewDetailsTitle}>预览恢复差异</Text>
                <Text style={styles.previewDetailsSummary}>
                  {selectedSummary
                    ? `${selectedSummary.additions} 行新增 · ${selectedSummary.deletions} 行删除`
                    : ''}
                </Text>
                <Ionicons
                  name={detailsExpanded ? 'chevron-up' : 'chevron-down'}
                  size={14}
                  color={colors.textSubtle}
                />
              </TouchableOpacity>
              {detailsExpanded ? (
                <View style={styles.previewDetailsBox}>
                  {selectedPreviewDetails.length === 0 ? (
                    <Text style={styles.previewHint}>已选 0 个文件</Text>
                  ) : (
                    selectedPreviewDetails.map((file) => {
                      const action = describeRestoreFileAction(file);
                      const meta = RESTORE_ACTION_META[action];
                      return (
                        <View key={file.filePath} style={styles.previewDetailRow}>
                          <Text style={styles.previewDetailPath} numberOfLines={1}>
                            {file.filePath}
                          </Text>
                          <Text style={[styles.previewDetailAction, { color: meta.color }]}>
                            {meta.label}
                          </Text>
                          <Text style={styles.additions}>+{file.additions ?? 0}</Text>
                          <Text style={styles.deletions}>-{file.deletions ?? 0}</Text>
                        </View>
                      );
                    })
                  )}
                </View>
              ) : null}
            </>
          ) : null}

          <Text style={styles.fileSectionTitle}>选择恢复内容</Text>
          {preview.files.length === 0 ? (
            <Text style={styles.previewHint}>快照中暂无可恢复文件</Text>
          ) : (
            preview.files.map((file) => {
              const action = describeRestoreFileAction(file);
              const meta = RESTORE_ACTION_META[action];
              const isSelected = file.changed && selectedFiles.has(file.filePath);
              return (
                <TouchableOpacity
                  key={file.filePath}
                  style={[styles.fileRow, !file.changed && styles.fileRowDisabled]}
                  onPress={() =>
                    setSelectedFiles((previous) =>
                      toggleRestoreFileSelection(preview.files, previous, file.filePath),
                    )
                  }
                  disabled={!file.changed}
                  activeOpacity={0.7}
                >
                  <Ionicons
                    name={isSelected ? 'checkbox' : 'square-outline'}
                    size={19}
                    color={isSelected ? colors.accent : colors.textSubtle}
                  />
                  <View style={styles.fileInfo}>
                    <Text
                      style={[styles.filePath, !file.changed && styles.filePathMuted]}
                      numberOfLines={2}
                    >
                      {file.filePath}
                    </Text>
                    <View style={styles.fileMetaRow}>
                      <View
                        style={[
                          styles.fileActionBadge,
                          {
                            backgroundColor: `${meta.color}1A`,
                            borderColor: `${meta.color}52`,
                          },
                        ]}
                      >
                        <Ionicons name={meta.icon} size={11} color={meta.color} />
                        <Text style={[styles.fileActionText, { color: meta.color }]}>
                          {meta.label}
                        </Text>
                      </View>
                      {file.changed ? (
                        <Text style={styles.fileStats}>
                          <Text style={styles.additions}>+{file.additions ?? 0}</Text>{' '}
                          <Text style={styles.deletions}>-{file.deletions ?? 0}</Text>
                        </Text>
                      ) : null}
                    </View>
                  </View>
                </TouchableOpacity>
              );
            })
          )}
        </>
      ) : null}
    </View>
  ) : null;

  return (
    <Screen>
      <ScreenHeader
        title="快照恢复"
        right={
          <TouchableOpacity
            style={styles.headerAction}
            onPress={() => {
              setRefreshing(true);
              void loadSnapshots();
            }}
            accessibilityLabel="刷新快照列表"
          >
            <Ionicons name="refresh-outline" size={18} color={colors.aux} />
          </TouchableOpacity>
        }
      />

      <Text style={styles.title}>选择恢复点</Text>
      <Text style={styles.subtitle}>将工作区恢复到某个历史快照状态，可逐文件选择恢复内容。</Text>

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryLink}
            onPress={() => {
              setLoading(true);
              void loadSnapshots();
            }}
          >
            <Text style={styles.retryLinkText}>重试</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.loadingText}>加载中…</Text>
        </View>
      ) : null}

      {!loading && !error ? (
        <>
          <FlatList
            style={styles.snapshotList}
            data={snapshots}
            keyExtractor={(snapshot) => snapshot.id}
            contentContainerStyle={styles.listContent}
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void loadSnapshots();
            }}
            ListHeaderComponent={previewPanel}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Ionicons name="camera-outline" size={40} color={colors.textSubtle} />
                <Text style={styles.emptyTitle}>暂无快照</Text>
                <Text style={styles.emptyDesc}>在会话中产生文件变更后将自动创建快照</Text>
              </View>
            }
            renderItem={({ item, index }) => {
              const isSelected = selectedId === item.id;
              const typeInfo = TYPE_MAP[item.type];
              return (
                <TouchableOpacity
                  style={[styles.snapshotCard, isSelected && styles.snapshotCardActive]}
                  onPress={() => handleSelectSnapshot(item)}
                  activeOpacity={0.7}
                >
                  <View style={styles.timelineCol}>
                    <View style={[styles.timelineDot, { backgroundColor: typeInfo.color }]} />
                    {index < snapshots.length - 1 ? <View style={styles.timelineLine} /> : null}
                  </View>

                  <View style={styles.snapshotContent}>
                    <View style={styles.snapshotHeader}>
                      <Ionicons name={typeInfo.icon} size={16} color={typeInfo.color} />
                      <Text style={styles.snapshotLabel}>{item.label}</Text>
                    </View>
                    <Text style={styles.snapshotMeta}>
                      {item.time} · {item.changes} 个文件变更
                      {item.additions > 0 ? ` · +${item.additions}` : ''}
                      {item.deletions > 0 ? ` · -${item.deletions}` : ''}
                    </Text>
                  </View>

                  {isSelected ? (
                    <Ionicons name="checkmark-circle" size={20} color={colors.accent} />
                  ) : null}
                </TouchableOpacity>
              );
            }}
          />

          <View style={styles.actionBar}>
            <TouchableOpacity
              style={[
                styles.previewBtn,
                (!selectedSnapshot || previewLoading || restoring) && styles.disabledBtn,
              ]}
              onPress={handlePreview}
              disabled={!selectedSnapshot || previewLoading || restoring}
            >
              {previewLoading ? (
                <ActivityIndicator color={colors.accent} size="small" />
              ) : (
                <>
                  <Ionicons name="eye-outline" size={16} color={colors.accent} />
                  <Text style={styles.previewText}>预览差异</Text>
                </>
              )}
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.restoreBtn,
                (!selectedSnapshot || previewLoading || restoring || selectedFileCount === 0) &&
                  styles.disabledBtn,
              ]}
              onPress={handleRestore}
              disabled={!selectedSnapshot || previewLoading || restoring || selectedFileCount === 0}
            >
              {restoring ? (
                <ActivityIndicator color={colors.white} size="small" />
              ) : (
                <>
                  <Ionicons name="arrow-undo-outline" size={16} color={colors.white} />
                  <Text style={styles.restoreText}>
                    {selectedFileCount > 0 ? `恢复 ${selectedFileCount} 个文件` : '恢复快照'}
                  </Text>
                </>
              )}
            </TouchableOpacity>
          </View>
        </>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  headerAction: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },

  title: {
    ...textPresets.title,
    color: colors.textStrong,
    paddingHorizontal: 16,
    fontSize: 22,
  },
  subtitle: {
    ...textPresets.body,
    color: colors.textMuted,
    paddingHorizontal: 16,
    marginTop: 4,
    marginBottom: 16,
  },

  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },

  errorBox: { marginHorizontal: 16, marginBottom: 12, gap: 8, alignItems: 'center' },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryLink: { paddingHorizontal: 12, paddingVertical: 6 },
  retryLinkText: { ...textPresets.label, color: colors.accent },

  emptyBox: { alignItems: 'center', gap: 8, paddingTop: 40 },
  emptyTitle: { ...textPresets.subheading, color: colors.textStrong },
  emptyDesc: { ...textPresets.body, color: colors.textMuted, textAlign: 'center' },

  snapshotList: { flex: 1 },
  listContent: { paddingHorizontal: 16, paddingBottom: 32 },
  sessionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    marginBottom: 8,
  },
  sessionIconWrap: {
    width: 34,
    height: 34,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentMuted,
  },
  sessionInfo: { flex: 1, gap: 2, minWidth: 0 },
  sessionTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  sessionMeta: { ...textPresets.caption, color: colors.textMuted },
  sessionLinkBtn: {
    marginTop: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
  },
  sessionLinkText: { ...textPresets.label, color: colors.white, fontWeight: '700' },

  previewCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    padding: 12,
    marginBottom: 14,
    gap: 8,
  },
  previewHeaderRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  previewTitle: {
    ...textPresets.cardTitle,
    color: colors.textStrong,
    flex: 1,
  },
  previewStateRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  previewErrorText: { ...textPresets.caption, color: colors.danger, flex: 1 },
  previewLink: { ...textPresets.label, color: colors.accent },
  previewHint: { ...textPresets.caption, color: colors.textMuted },
  previewSummaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  previewSummaryText: { ...textPresets.label, color: colors.textDefault, flex: 1 },
  previewSummarySub: { ...textPresets.caption, color: colors.textMuted },
  previewWarning: { ...textPresets.caption, color: colors.warning },
  previewDetailsToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSoft,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
  },
  previewDetailsTitle: { ...textPresets.caption, color: colors.textStrong, fontWeight: '700' },
  previewDetailsSummary: { ...textPresets.caption, color: colors.textMuted, flex: 1 },
  previewDetailsBox: {
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSoft,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
    padding: 8,
    gap: 6,
  },
  previewDetailRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  previewDetailPath: {
    ...textPresets.caption,
    color: colors.textDefault,
    flex: 1,
    fontFamily: 'monospace',
  },
  previewDetailAction: { ...textPresets.caption, fontWeight: '600' },
  fileSectionTitle: {
    ...textPresets.caption,
    color: colors.textStrong,
    fontWeight: '700',
    marginTop: 4,
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSoft,
  },
  fileRowDisabled: { opacity: 0.55 },
  fileInfo: { flex: 1, gap: 4, minWidth: 0 },
  filePath: {
    ...textPresets.bodySmall,
    color: colors.textStrong,
    fontWeight: '600',
    fontFamily: 'monospace',
  },
  filePathMuted: { color: colors.textMuted },
  fileMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  fileActionBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  fileActionText: { ...textPresets.caption, fontWeight: '600' },
  fileStats: { ...textPresets.caption },
  additions: { ...textPresets.caption, color: colors.success, fontWeight: '700' },
  deletions: { ...textPresets.caption, color: colors.danger, fontWeight: '700' },

  snapshotCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 6,
    borderRadius: radii.md,
  },
  snapshotCardActive: { backgroundColor: colors.accentMuted },
  timelineCol: { alignItems: 'center', width: 20 },
  timelineDot: { width: 12, height: 12, borderRadius: 6, marginTop: 4 },
  timelineLine: {
    width: 2,
    flex: 1,
    backgroundColor: colors.lineDefault,
    marginTop: 4,
    minHeight: 20,
  },
  snapshotContent: { flex: 1, gap: 4 },
  snapshotHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  snapshotLabel: { ...textPresets.body, color: colors.textStrong, fontWeight: '600', flex: 1 },
  snapshotMeta: { ...textPresets.caption, color: colors.textMuted },

  actionBar: {
    flexDirection: 'row',
    gap: 10,
    padding: 16,
    borderTopWidth: 1,
    borderTopColor: colors.lineDefault,
    backgroundColor: colors.surface1,
  },
  previewBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 48,
    flex: 1,
    backgroundColor: colors.surface2,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  previewText: { ...textPresets.body, color: colors.accent, fontWeight: '600' },
  restoreBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 48,
    flex: 1,
    backgroundColor: colors.accent,
    borderRadius: radii.lg,
  },
  restoreText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
  disabledBtn: { opacity: 0.45 },
});
