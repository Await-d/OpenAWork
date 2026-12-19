import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  TouchableWithoutFeedback,
  View,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createPluginsClient } from '@openAwork/web-client';
import { useAuthStore } from '../src/store/auth';
import {
  buildPluginGithubInstallInput,
  normalizePluginSourceInput,
  parsePluginMarketDetail,
  parsePluginMarketListing,
  parsePluginMarketSources,
  type PluginMarketDetailView,
  type PluginMarketEntryItem,
  type PluginMarketFailedSource,
  type PluginMarketSourceItem,
} from '../src/plugins/plugin-market';
import { Screen } from '../src/components/Screen';
import {
  HintCard,
  ScreenHeader,
  SecondaryButton,
  StatusBadge,
  SurfaceCard,
} from '../src/components/ui';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';

const SEARCH_DEBOUNCE_MS = 300;

interface InstallOutcome {
  plugin: { id: string; state: { status: string; error?: string } } | null;
}

function describeInstallOutcome(name: string, outcome: InstallOutcome): string {
  const plugin = outcome.plugin;
  if (!plugin) return `已安装 ${name}。`;
  if (plugin.state.status === 'active') return `已安装 ${name} 并已激活。`;
  return `已安装 ${name}，但激活失败：${plugin.state.error ?? plugin.state.status}`;
}

export default function PluginMarketScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();

  const [refreshing, setRefreshing] = useState(false);

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [entries, setEntries] = useState<PluginMarketEntryItem[]>([]);
  const [failedSources, setFailedSources] = useState<PluginMarketFailedSource[]>([]);
  const [marketLoading, setMarketLoading] = useState(true);
  const [marketError, setMarketError] = useState<string | null>(null);
  const [installingEntryId, setInstallingEntryId] = useState<string | null>(null);
  const marketRequestIdRef = useRef(0);

  const [sources, setSources] = useState<PluginMarketSourceItem[]>([]);
  const [sourcesLoading, setSourcesLoading] = useState(true);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [newSourceInput, setNewSourceInput] = useState('');
  const [addingSource, setAddingSource] = useState(false);
  const [removingSourceId, setRemovingSourceId] = useState<string | null>(null);

  const [localPath, setLocalPath] = useState('');
  const [installingLocal, setInstallingLocal] = useState(false);

  const [detailVisible, setDetailVisible] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detail, setDetail] = useState<PluginMarketDetailView | null>(null);
  const [detailEntryName, setDetailEntryName] = useState('');
  const detailRequestIdRef = useRef(0);

  const loadMarket = useCallback(
    async (nextQuery: string, signal?: AbortSignal) => {
      if (!accessToken || !gatewayUrl) {
        setMarketError('请先登录并连接网关');
        setMarketLoading(false);
        return;
      }
      const requestId = ++marketRequestIdRef.current;
      setMarketLoading(true);
      try {
        const trimmed = nextQuery.trim();
        const raw = await createPluginsClient(gatewayUrl).searchMarket(
          accessToken,
          trimmed.length > 0
            ? { query: trimmed, ...(signal ? { signal } : {}) }
            : signal
              ? { signal }
              : {},
        );
        if (requestId !== marketRequestIdRef.current) return;
        const listing = parsePluginMarketListing(raw);
        setEntries(listing.entries);
        setFailedSources(listing.failedSources);
        setMarketError(null);
      } catch (error) {
        if (requestId !== marketRequestIdRef.current) return;
        if (error instanceof Error && error.name === 'AbortError') return;
        setMarketError(error instanceof Error ? error.message : '读取插件市场失败');
      } finally {
        if (requestId === marketRequestIdRef.current) setMarketLoading(false);
      }
    },
    [accessToken, gatewayUrl],
  );

  const loadSources = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setSourcesError('请先登录并连接网关');
      setSourcesLoading(false);
      return;
    }
    setSourcesLoading(true);
    setSourcesError(null);
    try {
      const raw = await createPluginsClient(gatewayUrl).listMarketSources(accessToken);
      setSources(parsePluginMarketSources(raw));
    } catch (error) {
      setSourcesError(error instanceof Error ? error.message : '读取插件来源失败');
    } finally {
      setSourcesLoading(false);
    }
  }, [accessToken, gatewayUrl]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  useFocusEffect(
    useCallback(() => {
      const controller = new AbortController();
      void loadMarket(debouncedQuery, controller.signal);
      return () => controller.abort();
    }, [loadMarket, debouncedQuery]),
  );

  useFocusEffect(
    useCallback(() => {
      void loadSources();
    }, [loadSources]),
  );

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await Promise.allSettled([loadSources(), loadMarket(debouncedQuery)]);
    } finally {
      setRefreshing(false);
    }
  }

  async function handleInstallEntry(entry: PluginMarketEntryItem) {
    if (!accessToken || !gatewayUrl) {
      Alert.alert('提示', '请先登录并连接网关');
      return;
    }
    setInstallingEntryId(entry.id);
    try {
      const result = await createPluginsClient(gatewayUrl).installFromGithub(
        accessToken,
        buildPluginGithubInstallInput(entry),
      );
      Alert.alert('安装结果', describeInstallOutcome(entry.name, result));
    } catch (error) {
      Alert.alert('安装失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setInstallingEntryId(null);
    }
  }

  async function handleOpenDetail(entry: PluginMarketEntryItem) {
    if (!accessToken || !gatewayUrl) return;
    const requestId = ++detailRequestIdRef.current;
    setDetailVisible(true);
    setDetailEntryName(entry.name);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const raw = await createPluginsClient(gatewayUrl).getMarketEntry(accessToken, {
        sourceId: entry.sourceId,
        name: entry.name,
      });
      if (requestId !== detailRequestIdRef.current) return;
      const parsed = parsePluginMarketDetail(raw);
      if (!parsed) {
        setDetailError('网关未返回可识别的插件详情。');
      } else {
        setDetail(parsed);
      }
    } catch (error) {
      if (requestId !== detailRequestIdRef.current) return;
      setDetailError(error instanceof Error ? error.message : '读取插件详情失败');
    } finally {
      if (requestId === detailRequestIdRef.current) setDetailLoading(false);
    }
  }

  function closeDetail() {
    detailRequestIdRef.current += 1;
    setDetailVisible(false);
    setDetailLoading(false);
  }

  async function handleAddSource() {
    if (!accessToken || !gatewayUrl) return;
    const normalized = normalizePluginSourceInput(newSourceInput);
    if (!normalized) {
      Alert.alert('格式不正确', '请输入 owner/repo、owner/repo@ref，或 GitHub 仓库链接。');
      return;
    }
    setAddingSource(true);
    try {
      await createPluginsClient(gatewayUrl).addMarketSource(accessToken, {
        repo: normalized.repo,
        ...(normalized.ref ? { ref: normalized.ref } : {}),
      });
      setNewSourceInput('');
      await Promise.all([loadSources(), loadMarket(debouncedQuery)]);
    } catch (error) {
      Alert.alert('添加失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setAddingSource(false);
    }
  }

  function handleRemoveSource(source: PluginMarketSourceItem) {
    if (!accessToken || !gatewayUrl) return;
    Alert.alert('移除插件来源', `确认移除「${source.name}」（${source.repo}）？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '移除',
        style: 'destructive',
        onPress: () => {
          setRemovingSourceId(source.id);
          void (async () => {
            try {
              await createPluginsClient(gatewayUrl).removeMarketSource(accessToken, source.id);
              await Promise.all([loadSources(), loadMarket(debouncedQuery)]);
            } catch (error) {
              Alert.alert('移除失败', error instanceof Error ? error.message : '请稍后重试');
            } finally {
              setRemovingSourceId(null);
            }
          })();
        },
      },
    ]);
  }

  async function handleInstallLocalPath() {
    if (!accessToken || !gatewayUrl) return;
    const path = localPath.trim();
    if (!path) {
      Alert.alert('提示', '请输入网关机器上的插件目录或入口文件路径');
      return;
    }
    setInstallingLocal(true);
    try {
      const result = await createPluginsClient(gatewayUrl).install(accessToken, { path });
      setLocalPath('');
      Alert.alert('安装结果', describeInstallOutcome(result.plugin?.id ?? path, result));
    } catch (error) {
      Alert.alert('安装失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setInstallingLocal(false);
    }
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader
        title="插件市场"
        right={
          <TouchableOpacity
            style={styles.headerAction}
            onPress={() => void handleRefresh()}
            accessibilityRole="button"
            accessibilityLabel="刷新插件市场"
          >
            <Ionicons name="refresh-outline" size={20} color={colors.accent} />
          </TouchableOpacity>
        }
      />

      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={colors.accent}
          />
        }
      >
        <View style={styles.searchBox}>
          <Ionicons name="search-outline" size={16} color={colors.textMuted} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="搜索插件名称或描述"
            placeholderTextColor={colors.textSubtle}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
          />
          {query.length > 0 ? (
            <TouchableOpacity
              onPress={() => setQuery('')}
              accessibilityRole="button"
              accessibilityLabel="清空搜索"
            >
              <Ionicons name="close-circle" size={18} color={colors.textSubtle} />
            </TouchableOpacity>
          ) : null}
        </View>

        <Text style={styles.summaryText}>
          {marketLoading
            ? '正在读取插件市场…'
            : `市场插件 · ${entries.length} 个${debouncedQuery ? ` · 搜索「${debouncedQuery}」` : ''}`}
        </Text>

        {marketError ? (
          <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
            <Text style={styles.errorTitle}>插件市场读取失败</Text>
            <Text style={styles.errorText}>{marketError}</Text>
            <SecondaryButton label="重试" onPress={() => void loadMarket(debouncedQuery)} />
          </SurfaceCard>
        ) : null}

        {failedSources.length > 0 ? (
          <SurfaceCard variant="soft" radius="lg" style={styles.warningCard}>
            <View style={styles.warningHeader}>
              <Ionicons name="warning-outline" size={16} color={colors.warning} />
              <Text style={styles.warningTitle}>{failedSources.length} 个来源读取失败</Text>
            </View>
            {failedSources.map((failed) => (
              <Text key={failed.sourceId} style={styles.warningLine} numberOfLines={2}>
                {failed.sourceId}：{failed.error}
              </Text>
            ))}
          </SurfaceCard>
        ) : null}

        {marketLoading && entries.length === 0 ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>加载插件市场中…</Text>
          </View>
        ) : null}

        {!marketLoading && !marketError && entries.length === 0 ? (
          <HintCard
            icon="apps-outline"
            text={
              debouncedQuery
                ? '没有匹配的插件，试试其他关键词。'
                : '插件市场暂无可用插件，可添加 GitHub 来源或从本地路径安装。'
            }
          />
        ) : null}

        {entries.length > 0 ? (
          <SurfaceCard variant="default" radius="lg" padding={0} style={styles.listCard}>
            {entries.map((entry, index) => {
              const installing = installingEntryId === entry.id;
              return (
                <View key={entry.id}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <View style={styles.entryItem}>
                    <View style={styles.entryHeader}>
                      <View style={styles.entryTitleWrap}>
                        <Text style={styles.entryName} numberOfLines={1}>
                          {entry.name}
                        </Text>
                        <Text style={styles.entryMeta} numberOfLines={1}>
                          {[
                            entry.version ? `v${entry.version}` : null,
                            entry.author,
                            entry.sourceName,
                            entry.repo,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </Text>
                      </View>
                      {entry.fallback ? <StatusBadge tone="draft" label="整仓库" /> : null}
                    </View>
                    {entry.description ? (
                      <Text style={styles.entryDescription}>{entry.description}</Text>
                    ) : null}
                    <View style={styles.entryMetaRow}>
                      {entry.path ? (
                        <Text style={styles.entryPath} numberOfLines={1}>
                          路径：{entry.path}
                        </Text>
                      ) : (
                        <Text style={styles.entryPath}>路径：仓库根目录</Text>
                      )}
                      {entry.ref ? (
                        <Text style={styles.entryPath} numberOfLines={1}>
                          分支：{entry.ref}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.itemActions}>
                      <TouchableOpacity
                        style={styles.ghostBtn}
                        onPress={() => void handleOpenDetail(entry)}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                      >
                        <Text style={styles.ghostBtnText}>详情</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.primaryMiniBtn, installing && styles.disabledBtn]}
                        onPress={() => void handleInstallEntry(entry)}
                        disabled={installing}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                      >
                        {installing ? (
                          <ActivityIndicator size="small" color={colors.white} />
                        ) : (
                          <Text style={styles.primaryMiniBtnText}>安装</Text>
                        )}
                      </TouchableOpacity>
                    </View>
                  </View>
                </View>
              );
            })}
          </SurfaceCard>
        ) : null}

        <Text style={styles.sectionTitle}>插件来源</Text>
        <SurfaceCard variant="default" radius="lg" style={styles.formCard}>
          <Text style={styles.formHint}>添加 GitHub 仓库作为插件市场来源。</Text>
          <TextInput
            style={styles.input}
            value={newSourceInput}
            onChangeText={setNewSourceInput}
            placeholder="owner/repo 或 owner/repo@ref"
            placeholderTextColor={colors.textSubtle}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <TouchableOpacity
            style={[styles.fullButton, addingSource && styles.disabledBtn]}
            onPress={() => void handleAddSource()}
            disabled={addingSource}
            activeOpacity={0.8}
            accessibilityRole="button"
          >
            {addingSource ? (
              <ActivityIndicator size="small" color={colors.white} />
            ) : (
              <>
                <Ionicons name="add-circle-outline" size={16} color={colors.white} />
                <Text style={styles.fullButtonText}>添加来源</Text>
              </>
            )}
          </TouchableOpacity>
        </SurfaceCard>

        {sourcesError ? (
          <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
            <Text style={styles.errorTitle}>插件来源读取失败</Text>
            <Text style={styles.errorText}>{sourcesError}</Text>
            <SecondaryButton label="重试" onPress={() => void loadSources()} />
          </SurfaceCard>
        ) : null}

        {!sourcesLoading && !sourcesError && sources.length === 0 ? (
          <HintCard icon="git-branch-outline" text="还没有配置 GitHub 插件来源。" />
        ) : null}

        {sources.length > 0 ? (
          <SurfaceCard variant="default" radius="lg" padding={0} style={styles.listCard}>
            {sources.map((source, index) => {
              const removing = removingSourceId === source.id;
              return (
                <View key={source.id}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <View style={styles.sourceItem}>
                    <View style={styles.entryHeader}>
                      <View style={styles.entryTitleWrap}>
                        <Text style={styles.entryName} numberOfLines={1}>
                          {source.name}
                        </Text>
                        <Text style={styles.entryMeta} numberOfLines={1}>
                          {source.repo}
                          {source.ref ? `@${source.ref}` : ''}
                        </Text>
                      </View>
                      <StatusBadge
                        tone={source.enabled ? 'success' : 'muted'}
                        label={source.enabled ? '启用' : '停用'}
                      />
                    </View>
                    <View style={styles.itemActions}>
                      <TouchableOpacity
                        style={styles.ghostBtnDanger}
                        onPress={() => handleRemoveSource(source)}
                        disabled={removing}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                      >
                        {removing ? (
                          <ActivityIndicator size="small" color={colors.danger} />
                        ) : (
                          <Text style={styles.ghostBtnDangerText}>移除来源</Text>
                        )}
                      </TouchableOpacity>
                    </View>
                  </View>
                </View>
              );
            })}
          </SurfaceCard>
        ) : null}

        <Text style={styles.sectionTitle}>从本地路径安装</Text>
        <SurfaceCard variant="default" radius="lg" style={styles.formCard}>
          <Text style={styles.formHint}>
            输入网关所在机器上的插件目录或入口文件绝对路径。安装后可在「设置 →
            插件与资源」中启停或卸载。
          </Text>
          <TextInput
            style={styles.input}
            value={localPath}
            onChangeText={setLocalPath}
            placeholder="/path/to/plugin 或 /path/to/plugin/index.js"
            placeholderTextColor={colors.textSubtle}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <TouchableOpacity
            style={[styles.fullButton, installingLocal && styles.disabledBtn]}
            onPress={() => void handleInstallLocalPath()}
            disabled={installingLocal}
            activeOpacity={0.8}
            accessibilityRole="button"
          >
            {installingLocal ? (
              <ActivityIndicator size="small" color={colors.white} />
            ) : (
              <>
                <Ionicons name="folder-open-outline" size={16} color={colors.white} />
                <Text style={styles.fullButtonText}>安装本地插件</Text>
              </>
            )}
          </TouchableOpacity>
        </SurfaceCard>
      </ScrollView>

      <Modal visible={detailVisible} transparent animationType="slide" onRequestClose={closeDetail}>
        <TouchableWithoutFeedback onPress={closeDetail}>
          <View style={styles.modalOverlay} />
        </TouchableWithoutFeedback>
        <View style={styles.detailSheet}>
          <View style={styles.detailHandle} />
          <View style={styles.detailHeader}>
            <View style={styles.detailHeaderText}>
              <Text style={styles.detailTitle} numberOfLines={2}>
                {detail?.entry.name ?? detailEntryName ?? '插件详情'}
              </Text>
              {detail ? (
                <Text style={styles.detailSubtitle} numberOfLines={1}>
                  {[
                    detail.entry.version ? `v${detail.entry.version}` : null,
                    detail.entry.author,
                    detail.entry.repo,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              ) : null}
            </View>
            <TouchableOpacity
              style={styles.closeBtn}
              onPress={closeDetail}
              accessibilityRole="button"
              accessibilityLabel="关闭插件详情"
            >
              <Ionicons name="close" size={20} color={colors.textMuted} />
            </TouchableOpacity>
          </View>

          {detailLoading ? (
            <View style={styles.loadingBox}>
              <ActivityIndicator color={colors.accent} />
              <Text style={styles.loadingText}>正在读取插件详情…</Text>
            </View>
          ) : null}

          {!detailLoading && detailError ? (
            <View style={styles.detailBodyBox}>
              <Text style={styles.errorText}>{detailError}</Text>
            </View>
          ) : null}

          {!detailLoading && detail ? (
            <ScrollView style={styles.detailScroll} contentContainerStyle={styles.detailContent}>
              {detail.entry.description ? (
                <Text style={styles.detailDescription}>{detail.entry.description}</Text>
              ) : null}
              <View style={styles.detailBlock}>
                <Text style={styles.detailBlockTitle}>仓库信息</Text>
                <Text style={styles.detailReadme}>仓库：{detail.entry.repo}</Text>
                <Text style={styles.detailReadme}>路径：{detail.entry.path || '仓库根目录'}</Text>
                <Text style={styles.detailReadme}>
                  来源：{detail.entry.sourceName}
                  {detail.entry.ref ? `（${detail.entry.ref}）` : ''}
                </Text>
                <Text style={styles.detailReadme}>{detail.repoUrl}</Text>
              </View>
              <View style={styles.detailBlock}>
                <Text style={styles.detailBlockTitle}>README</Text>
                <Text style={styles.detailReadme}>{detail.readme || '该插件未提供 README。'}</Text>
              </View>
              <TouchableOpacity
                style={[
                  styles.fullButton,
                  installingEntryId === detail.entry.id && styles.disabledBtn,
                ]}
                onPress={() => void handleInstallEntry(detail.entry)}
                disabled={installingEntryId === detail.entry.id}
                activeOpacity={0.8}
                accessibilityRole="button"
              >
                {installingEntryId === detail.entry.id ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <>
                    <Ionicons name="cloud-download-outline" size={16} color={colors.white} />
                    <Text style={styles.fullButtonText}>从 GitHub 安装</Text>
                  </>
                )}
              </TouchableOpacity>
            </ScrollView>
          ) : null}
        </View>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32, gap: 12 },
  headerAction: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },

  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
    minHeight: 44,
  },
  searchInput: {
    flex: 1,
    color: colors.textStrong,
    fontSize: 14,
    paddingVertical: 10,
  },
  summaryText: { ...textPresets.caption, color: colors.textMuted, paddingHorizontal: 2 },

  loadingBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 28,
    gap: 8,
  },
  loadingText: { ...textPresets.caption, color: colors.textMuted },

  errorCard: { gap: 8 },
  errorTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  errorText: { ...textPresets.caption, color: colors.danger, lineHeight: 18 },

  warningCard: { gap: 6, backgroundColor: colors.warningMuted, borderColor: colors.warningBorder },
  warningHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  warningTitle: { ...textPresets.bodySmall, color: colors.textStrong, fontWeight: '700' },
  warningLine: { ...textPresets.caption, color: colors.textDefault, lineHeight: 17 },

  listCard: { overflow: 'hidden' },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.lineSubtle },

  entryItem: { paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  sourceItem: { paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  entryHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  entryTitleWrap: { flex: 1, minWidth: 0, gap: 2 },
  entryName: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  entryMeta: { ...textPresets.caption, color: colors.textMuted },
  entryDescription: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 18 },
  entryMetaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  entryPath: { ...textPresets.caption, color: colors.textSubtle, fontSize: 12 },

  itemActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 2 },
  ghostBtn: {
    minWidth: 56,
    alignItems: 'center',
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  ghostBtnText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },
  ghostBtnDanger: {
    alignItems: 'center',
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerMuted,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  ghostBtnDangerText: { ...textPresets.caption, color: colors.danger, fontWeight: '700' },
  primaryMiniBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 64,
    borderRadius: radii.pill,
    backgroundColor: colors.accent,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  primaryMiniBtnText: { ...textPresets.caption, color: colors.white, fontWeight: '700' },
  disabledBtn: { opacity: 0.5 },

  sectionTitle: {
    ...textPresets.label,
    color: colors.textMuted,
    fontWeight: '700',
    paddingHorizontal: 2,
    marginTop: 4,
  },
  formCard: { gap: 10 },
  formHint: { ...textPresets.caption, color: colors.textMuted, lineHeight: 17 },
  input: {
    backgroundColor: colors.surface2,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: colors.textStrong,
    fontSize: 14,
  },
  fullButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 44,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
  },
  fullButtonText: { ...textPresets.body, color: colors.white, fontWeight: '700' },

  modalOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(15,23,61,0.32)',
  },
  detailSheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    maxHeight: '82%',
    backgroundColor: colors.surface1,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    borderColor: colors.lineDefault,
    paddingBottom: 24,
  },
  detailHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.lineDefault,
    alignSelf: 'center',
    marginTop: 10,
    marginBottom: 6,
  },
  detailHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingHorizontal: 20,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.lineSubtle,
  },
  detailHeaderText: { flex: 1, gap: 3 },
  detailTitle: { ...textPresets.heading, color: colors.textStrong },
  detailSubtitle: { ...textPresets.caption, color: colors.textMuted },
  closeBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailBodyBox: { padding: 20 },
  detailScroll: { marginTop: 4 },
  detailContent: { paddingHorizontal: 20, paddingVertical: 14, gap: 14 },
  detailDescription: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 19 },
  detailBlock: { gap: 6 },
  detailBlockTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  detailReadme: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 19 },
});
