import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { createSkillsClient } from '@openAwork/web-client';
import { useAuthStore } from '../src/store/auth';
import { extractInstalledSkills } from '../src/settings/gateway-settings-mappers';
import {
  appendSkillMarketItems,
  buildRegistrySourceInput,
  describeSkillSourceType,
  describeSkillTrust,
  filterLocalSkills,
  normalizeRegistrySourceUrl,
  parseLocalSkills,
  parseSkillDetailResponse,
  parseSkillRegistrySources,
  parseSkillSearchResponse,
  type LocalSkillItem,
  type SkillDetailView,
  type SkillMarketItem,
  type SkillRegistrySourceItem,
} from '../src/skills/skill-market';
import { Screen } from '../src/components/Screen';
import {
  Chip,
  HintCard,
  ScreenHeader,
  SecondaryButton,
  StatusBadge,
  SurfaceCard,
} from '../src/components/ui';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';

type MarketTab = 'market' | 'local' | 'sources';

const MARKET_PAGE_SIZE = 30;
const SEARCH_DEBOUNCE_MS = 300;

const TABS: Array<{ key: MarketTab; label: string; icon: keyof typeof Ionicons.glyphMap }> = [
  { key: 'market', label: '技能市场', icon: 'storefront-outline' },
  { key: 'local', label: '本地工作区', icon: 'folder-open-outline' },
  { key: 'sources', label: '注册源', icon: 'link-outline' },
];

export default function SkillsMarketScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();

  const [tab, setTab] = useState<MarketTab>('market');
  const [refreshing, setRefreshing] = useState(false);

  const [installedIds, setInstalledIds] = useState<Set<string>>(new Set());

  // ── 市场 ──
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [skills, setSkills] = useState<SkillMarketItem[]>([]);
  const [total, setTotal] = useState(0);
  const [marketLoading, setMarketLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [marketError, setMarketError] = useState<string | null>(null);
  const [installingSkillId, setInstallingSkillId] = useState<string | null>(null);
  const marketRequestIdRef = useRef(0);

  // ── 本地工作区 ──
  const [localQuery, setLocalQuery] = useState('');
  const [localSkills, setLocalSkills] = useState<LocalSkillItem[]>([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [installingLocalId, setInstallingLocalId] = useState<string | null>(null);

  // ── 注册源 ──
  const [sources, setSources] = useState<SkillRegistrySourceItem[]>([]);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [newSourceName, setNewSourceName] = useState('');
  const [newSourceUrl, setNewSourceUrl] = useState('');
  const [addingSource, setAddingSource] = useState(false);
  const [sourceBusyId, setSourceBusyId] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);

  // ── 详情弹层 ──
  const [detailVisible, setDetailVisible] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detail, setDetail] = useState<SkillDetailView | null>(null);
  const [detailSkillName, setDetailSkillName] = useState('');
  const detailRequestIdRef = useRef(0);

  const loadInstalledIds = useCallback(async () => {
    if (!accessToken || !gatewayUrl) return;
    try {
      const raw = await createSkillsClient(gatewayUrl).listInstalled(accessToken);
      setInstalledIds(new Set(extractInstalledSkills(raw).map((skill) => skill.skillId)));
    } catch {
      // 已安装标记失败不阻塞市场浏览。
    }
  }, [accessToken, gatewayUrl]);

  const loadMarket = useCallback(
    async (nextQuery: string, offset: number, append: boolean, signal?: AbortSignal) => {
      if (!accessToken || !gatewayUrl) {
        setMarketError('请先登录并连接网关');
        setMarketLoading(false);
        return;
      }
      const requestId = ++marketRequestIdRef.current;
      if (append) setLoadingMore(true);
      else setMarketLoading(true);
      try {
        const raw = await createSkillsClient(gatewayUrl).search(accessToken, {
          ...(nextQuery.trim().length > 0 ? { q: nextQuery.trim() } : {}),
          limit: MARKET_PAGE_SIZE,
          offset,
          ...(signal ? { signal } : {}),
        });
        if (requestId !== marketRequestIdRef.current) return;
        const page = parseSkillSearchResponse(raw);
        setSkills((previous) =>
          append ? appendSkillMarketItems(previous, page.skills) : page.skills,
        );
        setTotal(page.total);
        setMarketError(null);
      } catch (error) {
        if (requestId !== marketRequestIdRef.current) return;
        if (error instanceof Error && error.name === 'AbortError') return;
        setMarketError(error instanceof Error ? error.message : '搜索技能失败');
      } finally {
        if (requestId === marketRequestIdRef.current) {
          setMarketLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [accessToken, gatewayUrl],
  );

  const loadLocalSkills = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setLocalError('请先登录并连接网关');
      return;
    }
    setLocalLoading(true);
    setLocalError(null);
    try {
      const raw = await createSkillsClient(gatewayUrl).discoverLocal(accessToken);
      setLocalSkills(parseLocalSkills(raw));
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : '扫描本地技能失败');
    } finally {
      setLocalLoading(false);
    }
  }, [accessToken, gatewayUrl]);

  const loadSources = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setSourcesError('请先登录并连接网关');
      return;
    }
    setSourcesLoading(true);
    setSourcesError(null);
    try {
      const raw = await createSkillsClient(gatewayUrl).listRegistrySources(accessToken);
      setSources(parseSkillRegistrySources(raw));
    } catch (error) {
      setSourcesError(error instanceof Error ? error.message : '读取技能注册源失败');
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
      void loadInstalledIds();
    }, [loadInstalledIds]),
  );

  useFocusEffect(
    useCallback(() => {
      const controller = new AbortController();
      void loadMarket(debouncedQuery, 0, false, controller.signal);
      return () => controller.abort();
    }, [loadMarket, debouncedQuery]),
  );

  useFocusEffect(
    useCallback(() => {
      if (tab === 'local') {
        void loadLocalSkills();
      } else if (tab === 'sources') {
        void loadSources();
      }
      return undefined;
    }, [tab, loadLocalSkills, loadSources]),
  );

  const visibleLocalSkills = useMemo(
    () => filterLocalSkills(localSkills, localQuery),
    [localSkills, localQuery],
  );

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await Promise.allSettled([
        loadInstalledIds(),
        tab === 'market'
          ? loadMarket(debouncedQuery, 0, false)
          : tab === 'local'
            ? loadLocalSkills()
            : loadSources(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }

  async function handleInstallSkill(skill: SkillMarketItem) {
    if (!accessToken || !gatewayUrl) {
      Alert.alert('提示', '请先登录并连接网关');
      return;
    }
    setInstallingSkillId(skill.id);
    try {
      await createSkillsClient(gatewayUrl).install(accessToken, {
        skillId: skill.id,
        ...(skill.sourceId ? { sourceId: skill.sourceId } : {}),
      });
      await loadInstalledIds();
      Alert.alert('安装完成', `已安装「${skill.name}」。`);
    } catch (error) {
      Alert.alert('安装失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setInstallingSkillId(null);
    }
  }

  async function handleInstallLocalSkill(skill: LocalSkillItem) {
    if (!accessToken || !gatewayUrl) {
      Alert.alert('提示', '请先登录并连接网关');
      return;
    }
    setInstallingLocalId(skill.id);
    try {
      await createSkillsClient(gatewayUrl).installLocal(accessToken, skill.dirPath);
      await Promise.all([loadLocalSkills(), loadInstalledIds()]);
      Alert.alert('安装完成', `已安装本地技能「${skill.name}」。`);
    } catch (error) {
      Alert.alert('安装失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setInstallingLocalId(null);
    }
  }

  async function handleOpenDetail(skill: SkillMarketItem) {
    if (!accessToken || !gatewayUrl) return;
    const requestId = ++detailRequestIdRef.current;
    setDetailVisible(true);
    setDetailSkillName(skill.name);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const raw = await createSkillsClient(gatewayUrl).getDetail(accessToken, skill.id);
      if (requestId !== detailRequestIdRef.current) return;
      const parsed = parseSkillDetailResponse(raw);
      if (!parsed) {
        setDetailError('网关未返回可识别的技能详情。');
      } else {
        setDetail(parsed);
      }
    } catch (error) {
      if (requestId !== detailRequestIdRef.current) return;
      setDetailError(error instanceof Error ? error.message : '读取技能详情失败');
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
    const url = normalizeRegistrySourceUrl(newSourceUrl);
    if (!url) {
      Alert.alert('地址格式不正确', '请输入合法的 http(s) 注册源地址');
      return;
    }
    setAddingSource(true);
    try {
      await createSkillsClient(gatewayUrl).addRegistrySource(
        accessToken,
        buildRegistrySourceInput(newSourceName, url),
      );
      setNewSourceName('');
      setNewSourceUrl('');
      await Promise.all([loadSources(), loadMarket(debouncedQuery, 0, false)]);
    } catch (error) {
      Alert.alert('添加失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setAddingSource(false);
    }
  }

  async function handleSyncSources(sourceIds?: string[]) {
    if (!accessToken || !gatewayUrl) return;
    const busyId = sourceIds && sourceIds.length === 1 ? (sourceIds[0] ?? null) : 'all';
    if (busyId === 'all') setSyncingAll(true);
    else setSourceBusyId(busyId);
    try {
      await createSkillsClient(gatewayUrl).syncRegistrySources(
        accessToken,
        sourceIds && sourceIds.length > 0 ? sourceIds : undefined,
      );
      await Promise.all([loadSources(), loadMarket(debouncedQuery, 0, false)]);
    } catch (error) {
      Alert.alert('同步失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      if (busyId === 'all') setSyncingAll(false);
      else setSourceBusyId(busyId);
    }
  }

  async function handleToggleSource(source: SkillRegistrySourceItem) {
    if (!accessToken || !gatewayUrl) return;
    setSourceBusyId(source.id);
    try {
      await createSkillsClient(gatewayUrl).setRegistrySourceEnabled(
        accessToken,
        source.id,
        !source.enabled,
      );
      await loadSources();
    } catch (error) {
      Alert.alert('操作失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setSourceBusyId(null);
    }
  }

  function handleRemoveSource(source: SkillRegistrySourceItem) {
    if (!accessToken || !gatewayUrl) return;
    Alert.alert('删除注册源', `确认删除「${source.name}」？已缓存的技能索引也会被移除。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          setSourceBusyId(source.id);
          void (async () => {
            try {
              await createSkillsClient(gatewayUrl).removeRegistrySource(accessToken, source.id);
              await Promise.all([loadSources(), loadMarket(debouncedQuery, 0, false)]);
            } catch (error) {
              Alert.alert('删除失败', error instanceof Error ? error.message : '请稍后重试');
            } finally {
              setSourceBusyId(null);
            }
          })();
        },
      },
    ]);
  }

  const canLoadMore = skills.length < total;

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader
        title="技能市场"
        right={
          <TouchableOpacity
            style={styles.headerAction}
            onPress={() => void handleRefresh()}
            accessibilityRole="button"
            accessibilityLabel="刷新技能市场"
          >
            <Ionicons name="refresh-outline" size={20} color={colors.accent} />
          </TouchableOpacity>
        }
      />

      <View style={styles.tabRow}>
        {TABS.map((item) => (
          <Chip
            key={item.key}
            label={item.label}
            tone="accent"
            selected={tab === item.key}
            onPress={() => setTab(item.key)}
            icon={
              <Ionicons
                name={item.icon}
                size={14}
                color={tab === item.key ? colors.accent : colors.textMuted}
              />
            }
          />
        ))}
      </View>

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
        {tab === 'market' ? (
          <>
            <View style={styles.searchBox}>
              <Ionicons name="search-outline" size={16} color={colors.textMuted} />
              <TextInput
                style={styles.searchInput}
                value={query}
                onChangeText={setQuery}
                placeholder="搜索技能名称、标签或描述"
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
                ? '正在搜索技能市场…'
                : `共 ${total} 个技能${debouncedQuery ? ` · 搜索「${debouncedQuery}」` : ''}`}
            </Text>

            {marketError ? (
              <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
                <Text style={styles.errorTitle}>技能市场读取失败</Text>
                <Text style={styles.errorText}>{marketError}</Text>
                <SecondaryButton
                  label="重试"
                  onPress={() => void loadMarket(debouncedQuery, 0, false)}
                />
              </SurfaceCard>
            ) : null}

            {marketLoading && skills.length === 0 ? (
              <View style={styles.loadingBox}>
                <ActivityIndicator color={colors.accent} />
                <Text style={styles.loadingText}>加载技能市场中…</Text>
              </View>
            ) : null}

            {!marketLoading && !marketError && skills.length === 0 ? (
              <HintCard
                icon="search-outline"
                text={
                  debouncedQuery ? '没有匹配的技能，试试其他关键词。' : '技能市场暂无可用技能。'
                }
              />
            ) : null}

            {skills.length > 0 ? (
              <SurfaceCard variant="default" radius="lg" padding={0} style={styles.listCard}>
                {skills.map((skill, index) => {
                  const installed = installedIds.has(skill.id);
                  const installing = installingSkillId === skill.id;
                  return (
                    <View key={skill.id}>
                      {index > 0 ? <View style={styles.divider} /> : null}
                      <View style={styles.skillItem}>
                        <View style={styles.skillHeader}>
                          <View style={styles.skillTitleWrap}>
                            <Text style={styles.skillName} numberOfLines={1}>
                              {skill.name}
                            </Text>
                            <View style={styles.skillMetaRow}>
                              {skill.version ? (
                                <Text style={styles.skillMeta}>v{skill.version}</Text>
                              ) : null}
                              {skill.category ? (
                                <Text style={styles.skillMeta}>{skill.category}</Text>
                              ) : null}
                              {skill.sourceId ? (
                                <Text style={styles.skillMeta} numberOfLines={1}>
                                  {skill.sourceId}
                                </Text>
                              ) : null}
                            </View>
                          </View>
                          {installed ? <StatusBadge tone="success" label="已安装" /> : null}
                        </View>
                        {skill.description ? (
                          <Text style={styles.skillDescription}>{skill.description}</Text>
                        ) : null}
                        {skill.tags.length > 0 ? (
                          <View style={styles.tagRow}>
                            {skill.tags.slice(0, 5).map((tag) => (
                              <Text key={tag} style={styles.tagText}>
                                #{tag}
                              </Text>
                            ))}
                          </View>
                        ) : null}
                        <View style={styles.itemActions}>
                          <TouchableOpacity
                            style={styles.ghostBtn}
                            onPress={() => void handleOpenDetail(skill)}
                            activeOpacity={0.7}
                            accessibilityRole="button"
                          >
                            <Text style={styles.ghostBtnText}>详情</Text>
                          </TouchableOpacity>
                          {skill.installable ? (
                            <TouchableOpacity
                              style={[styles.primaryMiniBtn, installing && styles.disabledBtn]}
                              onPress={() => void handleInstallSkill(skill)}
                              disabled={installing}
                              activeOpacity={0.7}
                              accessibilityRole="button"
                            >
                              {installing ? (
                                <ActivityIndicator size="small" color={colors.white} />
                              ) : (
                                <Text style={styles.primaryMiniBtnText}>
                                  {installed ? '重新安装' : '安装'}
                                </Text>
                              )}
                            </TouchableOpacity>
                          ) : (
                            <Text style={styles.builtinHint}>内置技能，可重新安装后覆盖</Text>
                          )}
                        </View>
                      </View>
                    </View>
                  );
                })}
              </SurfaceCard>
            ) : null}

            {canLoadMore ? (
              <SecondaryButton
                label={`加载更多（已显示 ${skills.length} / ${total}）`}
                loading={loadingMore}
                onPress={() => void loadMarket(debouncedQuery, skills.length, true)}
              />
            ) : null}
          </>
        ) : null}

        {tab === 'local' ? (
          <>
            <HintCard
              icon="information-circle-outline"
              text="扫描网关已配置工作区中的 skill.yaml，并可直接安装到当前账号。"
            />

            <View style={styles.searchBox}>
              <Ionicons name="search-outline" size={16} color={colors.textMuted} />
              <TextInput
                style={styles.searchInput}
                value={localQuery}
                onChangeText={setLocalQuery}
                placeholder="过滤本地技能"
                placeholderTextColor={colors.textSubtle}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <TouchableOpacity
                style={styles.inlineRefresh}
                onPress={() => void loadLocalSkills()}
                disabled={localLoading}
                accessibilityRole="button"
                accessibilityLabel="重新扫描本地技能"
              >
                {localLoading ? (
                  <ActivityIndicator size="small" color={colors.accent} />
                ) : (
                  <Ionicons name="scan-outline" size={18} color={colors.accent} />
                )}
              </TouchableOpacity>
            </View>

            {localError ? (
              <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
                <Text style={styles.errorTitle}>本地技能扫描失败</Text>
                <Text style={styles.errorText}>{localError}</Text>
                <SecondaryButton label="重试" onPress={() => void loadLocalSkills()} />
              </SurfaceCard>
            ) : null}

            {localLoading && localSkills.length === 0 ? (
              <View style={styles.loadingBox}>
                <ActivityIndicator color={colors.accent} />
                <Text style={styles.loadingText}>正在扫描工作区…</Text>
              </View>
            ) : null}

            {!localLoading && !localError && localSkills.length === 0 ? (
              <HintCard
                icon="folder-open-outline"
                text="未发现本地技能。请确认工作区目录包含带 skill.yaml 的技能包。"
              />
            ) : null}

            {visibleLocalSkills.length > 0 ? (
              <SurfaceCard variant="default" radius="lg" padding={0} style={styles.listCard}>
                {visibleLocalSkills.map((skill, index) => {
                  const installing = installingLocalId === skill.id;
                  return (
                    <View key={`${skill.id}-${skill.dirPath}`}>
                      {index > 0 ? <View style={styles.divider} /> : null}
                      <View style={styles.skillItem}>
                        <View style={styles.skillHeader}>
                          <View style={styles.skillTitleWrap}>
                            <Text style={styles.skillName} numberOfLines={1}>
                              {skill.name}
                            </Text>
                            <Text style={styles.skillPath} numberOfLines={1}>
                              {skill.workspaceRelativePath || skill.dirPath}
                            </Text>
                          </View>
                          {skill.installed ? <StatusBadge tone="success" label="已安装" /> : null}
                        </View>
                        {skill.description ? (
                          <Text style={styles.skillDescription}>{skill.description}</Text>
                        ) : null}
                        <View style={styles.itemActions}>
                          <TouchableOpacity
                            style={[styles.primaryMiniBtn, installing && styles.disabledBtn]}
                            onPress={() => void handleInstallLocalSkill(skill)}
                            disabled={installing}
                            activeOpacity={0.7}
                            accessibilityRole="button"
                          >
                            {installing ? (
                              <ActivityIndicator size="small" color={colors.white} />
                            ) : (
                              <Text style={styles.primaryMiniBtnText}>
                                {skill.installed ? '重新加载' : '安装'}
                              </Text>
                            )}
                          </TouchableOpacity>
                        </View>
                      </View>
                    </View>
                  );
                })}
              </SurfaceCard>
            ) : null}

            {localSkills.length > 0 && visibleLocalSkills.length === 0 ? (
              <HintCard icon="search-outline" text="没有匹配过滤条件的本地技能。" />
            ) : null}
          </>
        ) : null}

        {tab === 'sources' ? (
          <>
            <HintCard
              icon="link-outline"
              text="注册源指向技能市场索引；同步后市场搜索会读取对应来源的技能。"
            />

            <SurfaceCard variant="default" radius="lg" style={styles.formCard}>
              <Text style={styles.formTitle}>添加注册源</Text>
              <TextInput
                style={styles.input}
                value={newSourceName}
                onChangeText={setNewSourceName}
                placeholder="显示名称（可选）"
                placeholderTextColor={colors.textSubtle}
                autoCapitalize="none"
              />
              <TextInput
                style={styles.input}
                value={newSourceUrl}
                onChangeText={setNewSourceUrl}
                placeholder="https://skills.example.com"
                placeholderTextColor={colors.textSubtle}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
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
                    <Text style={styles.fullButtonText}>添加注册源</Text>
                  </>
                )}
              </TouchableOpacity>
            </SurfaceCard>

            <View style={styles.sourcesHeaderRow}>
              <Text style={styles.summaryText}>
                {sourcesLoading ? '正在读取注册源…' : `注册源 · ${sources.length} 个`}
              </Text>
              <TouchableOpacity
                style={styles.syncAllBtn}
                onPress={() => void handleSyncSources()}
                disabled={syncingAll || sources.length === 0}
                accessibilityRole="button"
              >
                {syncingAll ? (
                  <ActivityIndicator size="small" color={colors.accent} />
                ) : (
                  <>
                    <Ionicons name="sync-outline" size={14} color={colors.accent} />
                    <Text style={styles.syncAllText}>同步全部</Text>
                  </>
                )}
              </TouchableOpacity>
            </View>

            {sourcesError ? (
              <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
                <Text style={styles.errorTitle}>注册源读取失败</Text>
                <Text style={styles.errorText}>{sourcesError}</Text>
                <SecondaryButton label="重试" onPress={() => void loadSources()} />
              </SurfaceCard>
            ) : null}

            {!sourcesLoading && !sourcesError && sources.length === 0 ? (
              <HintCard
                icon="link-outline"
                text="还没有注册源，可添加一个社区或企业技能索引地址。"
              />
            ) : null}

            {sources.length > 0 ? (
              <SurfaceCard variant="default" radius="lg" padding={0} style={styles.listCard}>
                {sources.map((source, index) => {
                  const busy = sourceBusyId === source.id;
                  return (
                    <View key={source.id}>
                      {index > 0 ? <View style={styles.divider} /> : null}
                      <View style={styles.sourceItem}>
                        <View style={styles.skillHeader}>
                          <View style={styles.skillTitleWrap}>
                            <Text style={styles.skillName} numberOfLines={1}>
                              {source.name}
                            </Text>
                            <Text style={styles.skillPath} numberOfLines={1}>
                              {source.url || source.id}
                            </Text>
                          </View>
                          <StatusBadge
                            tone={source.enabled ? 'success' : 'muted'}
                            label={source.enabled ? '启用' : '停用'}
                          />
                        </View>
                        <View style={styles.sourceMetaRow}>
                          <Text style={styles.skillMeta}>
                            {describeSkillSourceType(source.type)} ·{' '}
                            {describeSkillTrust(source.trust)}
                          </Text>
                          <Text style={styles.skillMeta}>缓存 {source.cachedSkillCount} 个</Text>
                          {source.readonly ? <StatusBadge tone="draft" label="内置" /> : null}
                        </View>
                        {source.lastSyncError ? (
                          <Text style={styles.sourceErrorText}>
                            最近同步失败：{source.lastSyncError}
                          </Text>
                        ) : null}
                        {!source.readonly ? (
                          <View style={styles.itemActions}>
                            <TouchableOpacity
                              style={styles.ghostBtn}
                              onPress={() => void handleSyncSources([source.id])}
                              disabled={busy}
                              activeOpacity={0.7}
                              accessibilityRole="button"
                            >
                              {busy ? (
                                <ActivityIndicator size="small" color={colors.accent} />
                              ) : (
                                <Text style={styles.ghostBtnText}>同步</Text>
                              )}
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.ghostBtn}
                              onPress={() => void handleToggleSource(source)}
                              disabled={busy}
                              activeOpacity={0.7}
                              accessibilityRole="button"
                            >
                              <Text style={styles.ghostBtnText}>
                                {source.enabled ? '停用' : '启用'}
                              </Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.ghostBtnDanger}
                              onPress={() => handleRemoveSource(source)}
                              disabled={busy}
                              activeOpacity={0.7}
                              accessibilityRole="button"
                            >
                              <Text style={styles.ghostBtnDangerText}>删除</Text>
                            </TouchableOpacity>
                          </View>
                        ) : null}
                      </View>
                    </View>
                  );
                })}
              </SurfaceCard>
            ) : null}
          </>
        ) : null}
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
                {detail?.name ?? detailSkillName ?? '技能详情'}
              </Text>
              {detail ? (
                <Text style={styles.detailSubtitle} numberOfLines={1}>
                  {[
                    detail.version ? `v${detail.version}` : null,
                    detail.author,
                    detail.license,
                    detail.sourceId || null,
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
              accessibilityLabel="关闭详情"
            >
              <Ionicons name="close" size={20} color={colors.textMuted} />
            </TouchableOpacity>
          </View>

          {detailLoading ? (
            <View style={styles.loadingBox}>
              <ActivityIndicator color={colors.accent} />
              <Text style={styles.loadingText}>正在读取技能详情…</Text>
            </View>
          ) : null}

          {!detailLoading && detailError ? (
            <View style={styles.detailBodyBox}>
              <Text style={styles.errorText}>{detailError}</Text>
            </View>
          ) : null}

          {!detailLoading && detail ? (
            <ScrollView style={styles.detailScroll} contentContainerStyle={styles.detailContent}>
              {detail.description ? (
                <Text style={styles.detailDescription}>{detail.description}</Text>
              ) : null}
              {detail.permissions.length > 0 ? (
                <View style={styles.detailBlock}>
                  <Text style={styles.detailBlockTitle}>所需权限</Text>
                  <View style={styles.tagRow}>
                    {detail.permissions.map((permission) => (
                      <Text key={permission} style={styles.permissionTag}>
                        {permission}
                      </Text>
                    ))}
                  </View>
                </View>
              ) : null}
              {detail.changelog ? (
                <View style={styles.detailBlock}>
                  <Text style={styles.detailBlockTitle}>更新日志</Text>
                  <Text style={styles.detailReadme}>{detail.changelog}</Text>
                </View>
              ) : null}
              <View style={styles.detailBlock}>
                <Text style={styles.detailBlockTitle}>README</Text>
                <Text style={styles.detailReadme}>{detail.readme || '该技能未提供 README。'}</Text>
              </View>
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
  tabRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 10,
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
  inlineRefresh: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryText: {
    ...textPresets.caption,
    color: colors.textMuted,
    paddingHorizontal: 2,
  },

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

  listCard: { overflow: 'hidden' },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.lineSubtle },

  skillItem: { paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  sourceItem: { paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  skillHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  skillTitleWrap: { flex: 1, minWidth: 0, gap: 2 },
  skillName: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  skillMetaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  skillMeta: { ...textPresets.caption, color: colors.textMuted },
  skillPath: {
    ...textPresets.caption,
    color: colors.textSubtle,
    fontSize: 12,
  },
  skillDescription: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 18 },
  tagRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  tagText: { ...textPresets.caption, color: colors.accent },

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
    minWidth: 56,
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
  builtinHint: { ...textPresets.caption, color: colors.textSubtle },

  formCard: { gap: 10 },
  formTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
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

  sourcesHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  syncAllBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  syncAllText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },
  sourceMetaRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  sourceErrorText: { ...textPresets.caption, color: colors.warning, lineHeight: 17 },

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
  detailReadme: {
    ...textPresets.bodySmall,
    color: colors.textDefault,
    lineHeight: 19,
  },
  permissionTag: {
    ...textPresets.caption,
    color: colors.contrast,
    backgroundColor: colors.contrastMuted,
    borderRadius: radii.md,
    paddingHorizontal: 8,
    paddingVertical: 4,
    overflow: 'hidden',
  },
});
