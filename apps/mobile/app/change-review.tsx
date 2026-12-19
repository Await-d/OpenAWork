import { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  Alert,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createWorkspaceClient } from '@openAwork/web-client';
import { ActionSheet } from '../src/components/ActionSheet';
import { Screen } from '../src/components/Screen';
import { Chip, ScreenHeader, type ChipTone } from '../src/components/ui';
import {
  filterReviewChanges,
  normalizeWorkspaceReviewChanges,
  parseUnifiedDiff,
  sliceReviewDiffLines,
  summarizeReviewChanges,
  type ReviewDiffLine,
  type ReviewFileChange,
  type ReviewFileFilter,
  type ReviewFileStatus,
} from '../src/changes/change-review';
import { useAuthStore } from '../src/store/auth';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';

const REVIEW_DIFF_COLLAPSED_LIMIT = 160;

interface StatusMeta {
  label: string;
  color: string;
  icon: keyof typeof Ionicons.glyphMap;
}

const STATUS_MAP: Record<ReviewFileStatus, StatusMeta> = {
  added: { label: '新增', color: colors.success, icon: 'add-circle-outline' },
  modified: { label: '已修改', color: colors.warning, icon: 'create-outline' },
  deleted: { label: '删除', color: colors.danger, icon: 'trash-outline' },
  renamed: { label: '重命名', color: colors.aux, icon: 'swap-horizontal-outline' },
  conflicted: { label: '冲突', color: colors.danger, icon: 'warning-outline' },
};

const FILTERS: Array<{ key: ReviewFileFilter; label: string; tone: ChipTone }> = [
  { key: 'all', label: '全部', tone: 'accent' },
  { key: 'modified', label: '已修改', tone: 'contrast' },
  { key: 'added', label: '新增', tone: 'success' },
  { key: 'deleted', label: '删除', tone: 'danger' },
  { key: 'renamed', label: '重命名', tone: 'aux' },
  { key: 'conflicted', label: '冲突', tone: 'danger' },
];

type ReviewDiffState =
  | { status: 'loading' }
  | { status: 'ready'; lines: ReviewDiffLine[] }
  | { status: 'error'; message: string };

function diffMarker(kind: ReviewDiffLine['kind']): string {
  if (kind === 'add') return '+';
  if (kind === 'remove') return '-';
  if (kind === 'context') return ' ';
  return '';
}

/** S25: 变更审阅与还原 */
export default function ChangeReviewScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();
  const activeRootRef = useRef<string | null>(null);
  const loadRequestIdRef = useRef(0);
  const [roots, setRoots] = useState<string[]>([]);
  const [activeRoot, setActiveRoot] = useState<string | null>(null);
  const [rootPickerOpen, setRootPickerOpen] = useState(false);
  const [changes, setChanges] = useState<ReviewFileChange[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [activeFilter, setActiveFilter] = useState<ReviewFileFilter>('all');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [diffs, setDiffs] = useState<Record<string, ReviewDiffState>>({});
  const [showFullDiff, setShowFullDiff] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reverting, setReverting] = useState(false);

  const loadDiff = useCallback(
    async (filePath: string, rootOverride?: string) => {
      const rootPath = rootOverride ?? activeRootRef.current;
      if (!accessToken || !gatewayUrl || !rootPath) return;
      setDiffs((previous) => ({
        ...previous,
        [filePath]: { status: 'loading' },
      }));
      try {
        const diff = await createWorkspaceClient(gatewayUrl).reviewDiff(
          accessToken,
          rootPath,
          filePath,
        );
        if (activeRootRef.current !== rootPath) return;
        setDiffs((previous) => ({
          ...previous,
          [filePath]: { status: 'ready', lines: parseUnifiedDiff(diff) },
        }));
      } catch (diffError) {
        if (activeRootRef.current !== rootPath) return;
        setDiffs((previous) => ({
          ...previous,
          [filePath]: {
            status: 'error',
            message: diffError instanceof Error ? diffError.message : '加载文件差异失败',
          },
        }));
      }
    },
    [accessToken, gatewayUrl],
  );

  const loadChanges = useCallback(
    async (preferredRoot?: string | null) => {
      if (!accessToken || !gatewayUrl) {
        setError('请先登录并连接网关');
        setLoading(false);
        setRefreshing(false);
        return;
      }
      const requestId = ++loadRequestIdRef.current;
      setError(null);
      try {
        const workspaceClient = createWorkspaceClient(gatewayUrl);
        const availableRoots = await workspaceClient.listRoots(accessToken);
        if (requestId !== loadRequestIdRef.current) return;
        setRoots(availableRoots);
        const preferred = preferredRoot ?? activeRootRef.current;
        const rootPath =
          preferred && availableRoots.includes(preferred) ? preferred : (availableRoots[0] ?? null);
        activeRootRef.current = rootPath;
        setActiveRoot(rootPath);
        if (!rootPath) {
          setChanges([]);
          setSelected(new Set());
          setExpanded(new Set());
          return;
        }
        const rawChanges = await workspaceClient.reviewStatus(accessToken, rootPath);
        if (requestId !== loadRequestIdRef.current || activeRootRef.current !== rootPath) {
          return;
        }
        const normalized = normalizeWorkspaceReviewChanges(rawChanges);
        const nextIds = new Set(normalized.map((change) => change.id));
        setChanges(normalized);
        setSelected((previous) => new Set([...previous].filter((id) => nextIds.has(id))));
        setExpanded((previous) => new Set([...previous].filter((id) => nextIds.has(id))));
      } catch (loadError) {
        if (requestId !== loadRequestIdRef.current) return;
        setError(loadError instanceof Error ? loadError.message : '加载变更列表失败');
      } finally {
        if (requestId === loadRequestIdRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [accessToken, gatewayUrl],
  );

  useFocusEffect(
    useCallback(() => {
      void loadChanges();
    }, [loadChanges]),
  );

  function selectRoot(rootPath: string) {
    setRootPickerOpen(false);
    if (rootPath === activeRootRef.current) return;
    activeRootRef.current = rootPath;
    setActiveRoot(rootPath);
    setChanges([]);
    setSelected(new Set());
    setExpanded(new Set());
    setDiffs({});
    setShowFullDiff(new Set());
    setLoading(true);
    void loadChanges(rootPath);
  }

  function toggleSelect(id: string) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleExpanded(change: ReviewFileChange) {
    const isOpen = expanded.has(change.id);
    setExpanded((previous) => {
      const next = new Set(previous);
      if (isOpen) next.delete(change.id);
      else next.add(change.id);
      return next;
    });
    if (!isOpen) {
      const current = diffs[change.id];
      if (!current || current.status === 'error') {
        void loadDiff(change.path);
      }
    }
  }

  function toggleSelectAll(visibleChanges: ReviewFileChange[]) {
    const visibleIds = visibleChanges.map((change) => change.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of visibleIds) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  function toggleShowFullDiff(id: string) {
    setShowFullDiff((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function performRevert(rootPath: string, filePaths: string[]) {
    if (!accessToken || !gatewayUrl) return;
    setReverting(true);
    try {
      const workspaceClient = createWorkspaceClient(gatewayUrl);
      const results = await Promise.allSettled(
        filePaths.map((filePath) => workspaceClient.reviewRevert(accessToken, rootPath, filePath)),
      );
      const failures = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failures.length > 0) {
        const reason = failures[0]?.reason;
        const message = reason instanceof Error ? reason.message : '请稍后重试';
        Alert.alert(
          '部分还原失败',
          `${filePaths.length - failures.length} 个成功，${failures.length} 个失败：${message}`,
        );
      } else {
        Alert.alert('成功', `已还原 ${filePaths.length} 个文件`);
      }
      setSelected(new Set());
      setRefreshing(true);
      await loadChanges(rootPath);
    } catch (revertError) {
      Alert.alert('还原失败', revertError instanceof Error ? revertError.message : '请稍后重试');
    } finally {
      setReverting(false);
    }
  }

  function handleRevert() {
    const selectedPaths = changes
      .filter((change) => selected.has(change.id))
      .map((change) => change.path);
    if (selectedPaths.length === 0) {
      Alert.alert('提示', '请先选择要还原的文件');
      return;
    }
    const rootPath = activeRootRef.current;
    if (!rootPath) return;
    Alert.alert(
      '确认还原',
      `将还原 ${selectedPaths.length} 个文件的变更？工作区中未提交的内容会被丢弃。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '还原',
          style: 'destructive',
          onPress: () => void performRevert(rootPath, selectedPaths),
        },
      ],
    );
  }

  const availableFilters = FILTERS.filter(
    (filter) => filter.key === 'all' || changes.some((change) => change.status === filter.key),
  );
  const effectiveFilter = availableFilters.some((filter) => filter.key === activeFilter)
    ? activeFilter
    : 'all';
  const filteredChanges = filterReviewChanges(changes, effectiveFilter);
  const summary = summarizeReviewChanges(changes);
  const visibleIds = filteredChanges.map((change) => change.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));
  const selectedCount = changes.filter((change) => selected.has(change.id)).length;

  return (
    <Screen>
      <ScreenHeader
        title="变更审阅"
        right={
          <TouchableOpacity
            onPress={() => toggleSelectAll(filteredChanges)}
            disabled={filteredChanges.length === 0}
            accessibilityRole="button"
            accessibilityLabel={allVisibleSelected ? '取消全选' : '全选'}
          >
            <Text style={[styles.selectAll, filteredChanges.length === 0 && styles.disabledText]}>
              {allVisibleSelected ? '取消全选' : '全选'}
            </Text>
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
              void loadChanges();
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
          {activeRoot ? (
            <TouchableOpacity
              style={styles.rootSelector}
              onPress={() => {
                if (roots.length > 1) setRootPickerOpen(true);
              }}
              disabled={roots.length <= 1}
              activeOpacity={roots.length > 1 ? 0.7 : 1}
              accessibilityRole="button"
              accessibilityLabel="选择工作区"
            >
              <Ionicons name="folder-open-outline" size={16} color={colors.accent} />
              <Text style={styles.rootText} numberOfLines={1}>
                {activeRoot}
              </Text>
              {roots.length > 1 ? <Text style={styles.rootSwitchText}>切换</Text> : null}
            </TouchableOpacity>
          ) : null}

          <View style={styles.summaryBar}>
            <Ionicons name="git-compare-outline" size={16} color={colors.accent} />
            <Text style={styles.summaryText}>
              {summary.files} 个文件变更 · {summary.additions} 行新增 · {summary.deletions} 行删除
            </Text>
          </View>

          {changes.length > 0 ? (
            <View style={styles.filterRow}>
              {availableFilters.map((filter) => (
                <Chip
                  key={filter.key}
                  label={filter.label}
                  tone={filter.tone}
                  selected={effectiveFilter === filter.key}
                  onPress={() => setActiveFilter(filter.key)}
                />
              ))}
            </View>
          ) : null}

          <FlatList
            style={styles.list}
            data={filteredChanges}
            keyExtractor={(change) => change.id}
            contentContainerStyle={styles.listContent}
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void loadChanges();
            }}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Ionicons name="git-compare-outline" size={40} color={colors.textSubtle} />
                <Text style={styles.emptyTitle}>
                  {changes.length > 0 ? '该状态暂无变更' : '暂无变更'}
                </Text>
                <Text style={styles.emptyDesc}>
                  {changes.length > 0
                    ? '切换筛选查看其他状态的变更文件'
                    : '工作区没有未提交的文件改动'}
                </Text>
              </View>
            }
            renderItem={({ item }) => {
              const isSelected = selected.has(item.id);
              const status = STATUS_MAP[item.status];
              const isExpanded = expanded.has(item.id);
              const diffState = diffs[item.id];
              const showAll = showFullDiff.has(item.id);
              const sliced =
                diffState?.status === 'ready'
                  ? sliceReviewDiffLines(diffState.lines, showAll ? 0 : REVIEW_DIFF_COLLAPSED_LIMIT)
                  : null;
              return (
                <View
                  style={[
                    styles.changeCard,
                    isSelected && styles.changeCardSelected,
                    isExpanded && styles.changeCardExpanded,
                  ]}
                >
                  <View style={styles.changeHeader}>
                    <TouchableOpacity
                      style={styles.checkboxBtn}
                      onPress={() => toggleSelect(item.id)}
                      hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: isSelected }}
                      accessibilityLabel={
                        isSelected ? `取消选择 ${item.path}` : `选择 ${item.path}`
                      }
                    >
                      <Ionicons
                        name={isSelected ? 'checkbox' : 'square-outline'}
                        size={20}
                        color={isSelected ? colors.accent : colors.textSubtle}
                      />
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={styles.changeMain}
                      onPress={() => toggleExpanded(item)}
                      activeOpacity={0.7}
                      accessibilityRole="button"
                      accessibilityLabel={isExpanded ? '收起文件差异' : '查看文件差异'}
                    >
                      <View style={styles.changeTitleRow}>
                        <View
                          style={[
                            styles.statusBadge,
                            {
                              backgroundColor: `${status.color}1A`,
                              borderColor: `${status.color}52`,
                            },
                          ]}
                        >
                          <Ionicons name={status.icon} size={12} color={status.color} />
                          <Text style={[styles.statusText, { color: status.color }]}>
                            {status.label}
                          </Text>
                        </View>
                        {item.staged ? (
                          <View style={styles.stagedTag}>
                            <Text style={styles.stagedText}>已暂存</Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={styles.filePath} numberOfLines={2}>
                        {item.path}
                      </Text>
                      {item.oldPath ? (
                        <Text style={styles.oldPath} numberOfLines={1}>
                          原路径：{item.oldPath}
                        </Text>
                      ) : null}
                      <View style={styles.statsRow}>
                        <Text style={styles.additions}>+{item.additions}</Text>
                        <Text style={styles.deletions}>−{item.deletions}</Text>
                        <View style={styles.spacer} />
                        <Text style={styles.diffToggleText}>
                          {isExpanded ? '收起差异' : '查看差异'}
                        </Text>
                        <Ionicons
                          name={isExpanded ? 'chevron-up' : 'chevron-down'}
                          size={14}
                          color={colors.accent}
                        />
                      </View>
                    </TouchableOpacity>
                  </View>

                  {isExpanded ? (
                    <View style={styles.diffPanel}>
                      {!diffState || diffState.status === 'loading' ? (
                        <View style={styles.diffStateRow}>
                          <ActivityIndicator size="small" color={colors.accent} />
                          <Text style={styles.diffStateText}>正在加载差异…</Text>
                        </View>
                      ) : diffState.status === 'error' ? (
                        <View style={styles.diffStateRow}>
                          <Text style={styles.diffErrorText}>{diffState.message}</Text>
                          <TouchableOpacity
                            onPress={() => void loadDiff(item.path)}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                          >
                            <Text style={styles.retryDiffText}>重试</Text>
                          </TouchableOpacity>
                        </View>
                      ) : sliced && sliced.lines.length === 0 ? (
                        <Text style={styles.diffEmptyText}>该文件没有可展示的差异内容</Text>
                      ) : sliced ? (
                        <>
                          <ScrollView
                            horizontal
                            showsHorizontalScrollIndicator={false}
                            contentContainerStyle={styles.diffScrollContent}
                          >
                            <View>
                              {sliced.lines.map((line, index) => (
                                <View
                                  key={`${item.id}-diff-${index}`}
                                  style={[
                                    styles.diffLine,
                                    line.kind === 'add' && styles.diffLineAdd,
                                    line.kind === 'remove' && styles.diffLineRemove,
                                    line.kind === 'hunk' && styles.diffLineHunk,
                                    line.kind === 'meta' && styles.diffLineMeta,
                                  ]}
                                >
                                  <Text style={styles.diffLineNo}>
                                    {line.kind === 'add' ? '' : (line.oldLine ?? '')}
                                  </Text>
                                  <Text style={styles.diffLineNo}>
                                    {line.kind === 'remove' ? '' : (line.newLine ?? '')}
                                  </Text>
                                  <Text
                                    style={[
                                      styles.diffMarker,
                                      line.kind === 'add' && styles.diffAddText,
                                      line.kind === 'remove' && styles.diffRemoveText,
                                    ]}
                                  >
                                    {diffMarker(line.kind)}
                                  </Text>
                                  <Text
                                    style={[
                                      styles.diffText,
                                      line.kind === 'add' && styles.diffAddText,
                                      line.kind === 'remove' && styles.diffRemoveText,
                                      line.kind === 'hunk' && styles.diffHunkText,
                                      line.kind === 'meta' && styles.diffMetaText,
                                    ]}
                                    numberOfLines={1}
                                  >
                                    {line.text.length > 0 ? line.text : ' '}
                                  </Text>
                                </View>
                              ))}
                            </View>
                          </ScrollView>
                          {sliced.truncated ? (
                            <TouchableOpacity
                              style={styles.moreDiffBtn}
                              onPress={() => toggleShowFullDiff(item.id)}
                            >
                              <Text style={styles.moreDiffText}>
                                显示全部 {sliced.total} 行差异
                              </Text>
                            </TouchableOpacity>
                          ) : sliced.total > REVIEW_DIFF_COLLAPSED_LIMIT && showAll ? (
                            <TouchableOpacity
                              style={styles.moreDiffBtn}
                              onPress={() => toggleShowFullDiff(item.id)}
                            >
                              <Text style={styles.moreDiffText}>收起长差异</Text>
                            </TouchableOpacity>
                          ) : null}
                        </>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            }}
          />

          {selectedCount > 0 ? (
            <View style={styles.actionBar}>
              <TouchableOpacity
                style={[styles.revertBtn, reverting && styles.disabledButton]}
                disabled={reverting}
                onPress={handleRevert}
              >
                {reverting ? (
                  <ActivityIndicator color={colors.white} />
                ) : (
                  <>
                    <Ionicons name="arrow-undo-outline" size={16} color={colors.white} />
                    <Text style={styles.revertText}>还原已选 {selectedCount} 个文件</Text>
                  </>
                )}
              </TouchableOpacity>
            </View>
          ) : null}
        </>
      ) : null}

      <ActionSheet
        visible={rootPickerOpen}
        title="选择工作区"
        message={`共 ${roots.length} 个工作区`}
        onDismiss={() => setRootPickerOpen(false)}
        actions={roots.map((rootPath) => ({
          label: rootPath,
          onPress: () => selectRoot(rootPath),
        }))}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  selectAll: { ...textPresets.label, color: colors.accent },
  disabledText: { opacity: 0.4 },

  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },

  errorBox: { marginHorizontal: 16, marginBottom: 12, gap: 8, alignItems: 'center' },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryLink: { paddingHorizontal: 12, paddingVertical: 6 },
  retryLinkText: { ...textPresets.label, color: colors.accent },

  rootSelector: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  rootText: {
    ...textPresets.caption,
    color: colors.textDefault,
    flex: 1,
    fontFamily: 'monospace',
  },
  rootSwitchText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },

  summaryBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 10,
    backgroundColor: colors.accentMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    padding: 10,
  },
  summaryText: { ...textPresets.label, color: colors.accent, flex: 1 },

  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    marginBottom: 10,
  },

  list: { flex: 1 },
  listContent: { paddingHorizontal: 16, gap: 8, paddingBottom: 32 },
  emptyBox: { alignItems: 'center', gap: 8, paddingTop: 40 },
  emptyTitle: { ...textPresets.subheading, color: colors.textStrong },
  emptyDesc: { ...textPresets.body, color: colors.textMuted, textAlign: 'center' },

  changeCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    gap: 8,
  },
  changeCardSelected: {
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  changeCardExpanded: { borderColor: colors.accentBorder },
  changeHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  checkboxBtn: { paddingTop: 1 },
  changeMain: { flex: 1, gap: 4, minWidth: 0 },
  changeTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  statusText: { ...textPresets.caption, fontWeight: '600' },
  stagedTag: {
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.auxBorder,
    backgroundColor: colors.auxMuted,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  stagedText: { ...textPresets.caption, color: colors.aux, fontWeight: '600' },
  filePath: {
    ...textPresets.bodySmall,
    color: colors.textStrong,
    fontWeight: '600',
    fontFamily: 'monospace',
  },
  oldPath: { ...textPresets.caption, color: colors.textMuted, fontFamily: 'monospace' },
  statsRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  additions: { ...textPresets.caption, color: colors.success, fontWeight: '700' },
  deletions: { ...textPresets.caption, color: colors.danger, fontWeight: '700' },
  spacer: { flex: 1 },
  diffToggleText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },

  diffPanel: {
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
    backgroundColor: colors.surfaceSoft,
    padding: 8,
    gap: 6,
  },
  diffStateRow: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 4 },
  diffStateText: { ...textPresets.caption, color: colors.textMuted, flex: 1 },
  diffErrorText: { ...textPresets.caption, color: colors.danger, flex: 1 },
  retryDiffText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },
  diffEmptyText: { ...textPresets.caption, color: colors.textMuted, padding: 4 },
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
  diffLineMeta: { opacity: 0.75 },
  diffLineNo: {
    width: 34,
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
  diffMetaText: { color: colors.textMuted },
  moreDiffBtn: { paddingVertical: 6, alignItems: 'center' },
  moreDiffText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },

  actionBar: {
    padding: 16,
    borderTopWidth: 1,
    borderTopColor: colors.lineDefault,
    backgroundColor: colors.surface1,
  },
  revertBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 48,
    backgroundColor: colors.danger,
    borderRadius: radii.lg,
  },
  disabledButton: { opacity: 0.6 },
  revertText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
});
