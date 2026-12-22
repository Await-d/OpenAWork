import { parseServerTimestamp } from '@openAwork/shared';
import { useState, useEffect, useCallback } from 'react';
import { createSessionsClient, HttpError } from '@openAwork/web-client';
import { createSessionWithDefaultWorkspace } from '../src/onboarding/session-workspace';
import {
  View,
  Text,
  TextInput,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  RefreshControl,
  Alert,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../src/store/auth';
import {
  deleteSessions as deleteLocalSessions,
  listSessions,
  normalizeLocalSessionStateStatus,
  normalizeLocalSessionTurnStatus,
  renameSession as renameLocalSession,
  setSessionPinned,
  upsertSession,
} from '../src/db/session-store';
import type { LocalSession } from '../src/db/session-store';
import {
  filterSessionsForList,
  resolveSessionStatusBadge,
  type SessionFilterKey,
} from '../src/sessions/session-list';
import {
  mapSessionSearchResults,
  type SessionMessageSearchHit,
} from '../src/sessions/session-search';
import { ActionSheet, ConfirmDialog } from '../src/components/ActionSheet';
import { Screen } from '../src/components/Screen';
import {
  Chip,
  HintCard,
  PageHeader,
  SearchField,
  SectionLabel,
  StatusBadge,
  type ChipTone,
} from '../src/components/ui';
import { useBottomNavContentInset } from '../src/layout/use-bottom-nav-inset';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';

/**
 * 可筛选的维度：进行中、草稿、失败、置顶。
 *
 * 置顶由本地 `pinned` 字段支撑，失败来自网关 `last_turn_status`；「已同步」仍不加入——
 * 所有本地会话都来自网关同步，该条件恒真，加进来只会得到一个点了没反应的按钮。
 */
const FILTERS: Array<{ key: SessionFilterKey; label: string; tone: ChipTone }> = [
  { key: 'active', label: '进行中', tone: 'accent' },
  { key: 'draft', label: '草稿', tone: 'contrast' },
  { key: 'failed', label: '失败', tone: 'danger' },
  { key: 'pinned', label: '置顶', tone: 'aux' },
];

interface RemoteSessionSummary {
  id: string;
  title: string | null;
  created_at: string;
  state_status?: string;
  last_turn_status?: string | null;
  updated_at: string;
}

type SessionListRow =
  | { kind: 'session'; key: string; session: LocalSession }
  | { kind: 'message'; key: string; hit: SessionMessageSearchHit };

const MESSAGE_SEARCH_DEBOUNCE_MS = 300;
const MESSAGE_SEARCH_MIN_LENGTH = 2;

/** S3: 会话列表 */
export default function SessionsScreen() {
  const { accessToken, gatewayUrl, logout } = useAuthStore();
  const [sessions, setSessions] = useState<LocalSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState('');
  // 默认**不筛选**：旧实现默认高亮「进行中」却不真的过滤，所以看到全部；
  // 一旦把过滤接上，默认值仍为 'active' 会让进页面只看得到正在跑的会话（通常 0~1 条），
  // 变成「会话不见了」的体验倒退。筛选必须由用户主动点。
  const [activeFilter, setActiveFilter] = useState<SessionFilterKey | null>(null);
  const [manageMode, setManageMode] = useState(false);
  const [menuSession, setMenuSession] = useState<LocalSession | null>(null);
  const [renameTarget, setRenameTarget] = useState<LocalSession | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [messageHits, setMessageHits] = useState<SessionMessageSearchHit[]>([]);
  const [searchingMessages, setSearchingMessages] = useState(false);
  const [messageSearchError, setMessageSearchError] = useState<string | null>(null);

  const searchQuery = search.trim();

  const fetchSessions = useCallback(async () => {
    const local = await listSessions();
    if (local.length > 0) {
      setSessions(local);
      setLoading(false);
    }

    if (!accessToken || !gatewayUrl) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      let remote: RemoteSessionSummary[] = [];
      try {
        remote = (await createSessionsClient(gatewayUrl).list(
          accessToken,
        )) as unknown as RemoteSessionSummary[];
      } catch (e: unknown) {
        if (e instanceof HttpError && e.status === 401) {
          await logout();
          router.replace('/login');
          return;
        }
        throw e;
      }

      await Promise.all(
        remote.map((s) =>
          upsertSession({
            // 列表摘要只含标题 / 时间 / 状态，不含草稿与消息体。`upsertSession` 在冲突时
            // **不会**覆盖那两列，所以这里的占位值只对「首次插入」生效（见其文档）。
            draft: '',
            id: s.id,
            messages_json: '[]',
            // 网关投影带时区（`strftime('%Y-%m-%dT%H:%M:%SZ')`），而本地列是 INTEGER。
            // `new Date(iso)` 在 RN 里能解析 ISO，但对无时区字符串同样会按本地时区解释，
            // 因此统一走共享的 `parseServerTimestamp`（四种入参都正确）。
            created_at: parseServerTimestamp(s.created_at) ?? Date.now(),
            updated_at: parseServerTimestamp(s.updated_at) ?? Date.now(),
            state_status: normalizeLocalSessionStateStatus(s.state_status),
            last_turn_status: normalizeLocalSessionTurnStatus(s.last_turn_status),
            pinned: 0,
            title: s.title,
          }),
        ),
      );
      setSessions(await listSessions());
    } catch {
      if (local.length === 0) Alert.alert('错误', '加载会话列表失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [accessToken, gatewayUrl, logout]);

  useFocusEffect(
    useCallback(() => {
      void fetchSessions();
    }, [fetchSessions]),
  );

  useEffect(() => {
    if (searchQuery.length < MESSAGE_SEARCH_MIN_LENGTH || !accessToken || !gatewayUrl) {
      setMessageHits([]);
      setSearchingMessages(false);
      setMessageSearchError(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setSearchingMessages(true);
      setMessageSearchError(null);
      void createSessionsClient(gatewayUrl)
        .search(accessToken, searchQuery, { limit: 20, signal: controller.signal })
        .then((results) => {
          if (controller.signal.aborted) return;
          setMessageHits(mapSessionSearchResults(results));
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setMessageHits([]);
          setMessageSearchError(error instanceof Error ? error.message : '历史消息搜索失败');
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearchingMessages(false);
        });
    }, MESSAGE_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [accessToken, gatewayUrl, searchQuery]);

  async function createSession() {
    if (!accessToken) return;
    try {
      const session = await createSessionWithDefaultWorkspace(gatewayUrl, accessToken);
      router.push(`/chat/${session.id}`);
    } catch {
      Alert.alert('错误', '创建会话失败');
    }
  }

  async function togglePinned(session: LocalSession) {
    try {
      await setSessionPinned(session.id, !session.pinned);
      setSessions(await listSessions());
    } catch {
      Alert.alert('错误', '更新置顶状态失败');
    }
  }

  function openSessionMenu(session: LocalSession) {
    setMenuSession(session);
  }

  function openRename(session: LocalSession) {
    setMenuSession(null);
    setRenameTarget(session);
    setRenameValue(session.title ?? '');
  }

  async function handleRenameConfirm() {
    if (!renameTarget || !accessToken || !gatewayUrl) return;
    const nextTitle = renameValue.trim();
    if (!nextTitle) {
      Alert.alert('提示', '会话标题不能为空');
      return;
    }
    if (nextTitle === (renameTarget.title ?? '').trim()) {
      setRenameTarget(null);
      return;
    }
    setRenaming(true);
    try {
      await createSessionsClient(gatewayUrl).rename(accessToken, renameTarget.id, nextTitle);
      await renameLocalSession(renameTarget.id, nextTitle);
      setSessions(await listSessions());
      setRenameTarget(null);
    } catch (error) {
      Alert.alert('重命名失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setRenaming(false);
    }
  }

  async function performDeleteSession(session: LocalSession) {
    if (!accessToken || !gatewayUrl) {
      Alert.alert('错误', '请先登录并连接网关');
      return;
    }
    setDeletingId(session.id);
    try {
      const result = await createSessionsClient(gatewayUrl).delete(accessToken, session.id);
      const deletedIds =
        result.deletedSessionIds.length > 0 ? result.deletedSessionIds : [session.id];
      await deleteLocalSessions(deletedIds);
      setSessions(await listSessions());
      setMessageHits((previous) => previous.filter((hit) => !deletedIds.includes(hit.sessionId)));
      if (renameTarget?.id === session.id) setRenameTarget(null);
    } catch (error) {
      Alert.alert('删除失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setDeletingId(null);
    }
  }

  function confirmDeleteSession(session: LocalSession) {
    setMenuSession(null);
    Alert.alert(
      '删除会话',
      `确认删除「${session.title?.trim() || '未命名会话'}」？子会话与消息记录也会一并删除，且不可恢复。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => void performDeleteSession(session),
        },
      ],
    );
  }

  function formatRelative(iso: string): string {
    const ms = Date.now() - new Date(iso).getTime();
    if (ms < 60_000) return '刚刚';
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
    if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`;
    return new Date(iso).toLocaleDateString();
  }

  function getInitial(title: string | null): string {
    const t = (title ?? '').trim();
    if (!t) return '?';
    // Use first letter, or first CJK character
    return t.charAt(0).toUpperCase();
  }

  const filteredSessions = filterSessionsForList(sessions, {
    search,
    filter: activeFilter,
  });

  const listRows: SessionListRow[] = [
    ...(searchQuery.length > 0
      ? messageHits.map((hit): SessionListRow => ({
          kind: 'message',
          key: `message-${hit.id}`,
          hit,
        }))
      : []),
    ...filteredSessions.map((session): SessionListRow => ({
      kind: 'session',
      key: session.id,
      session,
    })),
  ];

  const searchStatusText =
    searchQuery.length === 0
      ? null
      : searchQuery.length < MESSAGE_SEARCH_MIN_LENGTH
        ? `本地匹配 ${filteredSessions.length} 条会话`
        : searchingMessages
          ? '正在搜索历史消息…'
          : messageSearchError
            ? `历史消息搜索失败：${messageSearchError}`
            : `本地 ${filteredSessions.length} 条会话 · 历史消息 ${messageHits.length} 条`;

  const bottomInset = useBottomNavContentInset();

  if (loading) {
    return (
      <Screen>
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.accent} />
        </View>
      </Screen>
    );
  }

  return (
    <Screen>
      <PageHeader
        title="会话"
        subtitle="把进行中、草稿、失败与置顶会话收进同一入口。"
        action={
          <TouchableOpacity onPress={() => void createSession()} style={styles.newBtn}>
            <Ionicons name="add" size={16} color={colors.accent} />
            <Text style={styles.newBtnText}>新建</Text>
          </TouchableOpacity>
        }
      />

      <SearchField
        placeholder="搜索会话标题、草稿或历史消息"
        value={search}
        onChangeText={setSearch}
        containerStyle={styles.searchField}
      />

      <View style={styles.filterRow}>
        {FILTERS.map((f) => {
          const isActive = activeFilter === f.key;
          return (
            <Chip
              key={f.key}
              label={f.label}
              tone={f.tone}
              selected={isActive}
              onPress={() => setActiveFilter(isActive ? null : f.key)}
            />
          );
        })}
      </View>

      {searchStatusText ? (
        <Text style={[styles.searchStatus, messageSearchError && styles.searchStatusError]}>
          {searchStatusText}
        </Text>
      ) : null}

      <SectionLabel
        title={searchQuery.length > 0 ? '搜索结果' : '最近会话'}
        actionLabel={manageMode ? '完成' : '管理'}
        onActionPress={() => setManageMode((previous) => !previous)}
      />

      {manageMode ? (
        <HintCard text="管理模式：点击会话可重命名或删除。" style={styles.manageHint} />
      ) : null}

      <FlatList
        data={listRows}
        keyExtractor={(row) => row.key}
        contentContainerStyle={
          listRows.length === 0
            ? styles.emptyContainer
            : [styles.listContent, { paddingBottom: bottomInset }]
        }
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void fetchSessions();
            }}
            tintColor={colors.accent}
          />
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <Ionicons
              name={searchQuery.length > 0 ? 'search-outline' : 'chatbubbles-outline'}
              size={40}
              color={colors.textSubtle}
            />
            <Text style={styles.emptyText}>
              {searchQuery.length > 0 ? '没有匹配结果' : '暂无会话'}
            </Text>
            <Text style={styles.emptySubtext}>
              {searchQuery.length > 0
                ? searchingMessages
                  ? '正在搜索历史消息…'
                  : '换个关键词再试'
                : '点击 + 新建开始对话'}
            </Text>
          </View>
        }
        ListFooterComponent={
          listRows.length > 0 ? (
            <HintCard text="下拉同步网关会话；长按会话可重命名或删除。" style={styles.hint} />
          ) : null
        }
        renderItem={({ item, index }) => {
          if (item.kind === 'message') {
            const { hit } = item;
            const roleLabel =
              hit.role === 'user' ? '用户' : hit.role === 'assistant' ? '助手' : hit.role;
            return (
              <TouchableOpacity
                style={styles.messageHitCard}
                onPress={() => router.push(`/chat/${hit.sessionId}`)}
                activeOpacity={0.7}
              >
                <View style={styles.messageHitIcon}>
                  <Ionicons name="chatbubble-ellipses-outline" size={16} color={colors.aux} />
                </View>
                <View style={styles.sessionTextWrap}>
                  <Text style={styles.sessionTitle} numberOfLines={1}>
                    {hit.title}
                  </Text>
                  <Text style={styles.sessionMeta} numberOfLines={2}>
                    {hit.snippet}
                  </Text>
                </View>
                {roleLabel ? <Text style={styles.hitRole}>{roleLabel}</Text> : null}
                <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
              </TouchableOpacity>
            );
          }

          const session = item.session;
          const isFirst = index === 0;
          const isPinned = Boolean(session.pinned);
          const isDeleting = deletingId === session.id;
          const initial = getInitial(session.title);
          /**
           * 状态徽标必须读**真实运行态**（与首页共用同一套判定，见 session-list）。
           *
           * 旧实现是 `isFirst ? 'running' : ...`——把「列表第一条」冒充成「运行中」，
           * 而列表按 `updated_at DESC` 排序，于是刚聊过但已经停下的会话永远显示
           * 「运行中」，真正在跑的（排在后面）反而什么都不显示。
           */
          const badge = resolveSessionStatusBadge(session);
          return (
            <TouchableOpacity
              style={[styles.sessionCard, isFirst && styles.sessionCardActive]}
              onPress={() => {
                if (manageMode) {
                  openSessionMenu(session);
                  return;
                }
                router.push(`/chat/${session.id}`);
              }}
              onLongPress={() => openSessionMenu(session)}
              disabled={isDeleting}
              activeOpacity={0.7}
            >
              <View style={[styles.sessionIcon, isFirst && styles.sessionIconActive]}>
                <Text style={[styles.sessionIconText, isFirst && styles.sessionIconTextActive]}>
                  {initial}
                </Text>
              </View>

              <View style={styles.sessionTextWrap}>
                <Text style={styles.sessionTitle} numberOfLines={1}>
                  {session.title ?? '未命名会话'}
                </Text>
                <Text style={styles.sessionMeta} numberOfLines={1}>
                  {session.draft.trim() ? '草稿' : '会话'} · {isPinned ? '已置顶 · ' : ''}
                  {formatRelative(new Date(session.updated_at).toISOString())}
                </Text>
              </View>

              {isDeleting ? (
                <ActivityIndicator size="small" color={colors.danger} />
              ) : (
                <StatusBadge tone={badge.tone} label={badge.label} />
              )}
              <TouchableOpacity
                style={styles.actionBtn}
                onPress={(event) => {
                  event.stopPropagation();
                  openSessionMenu(session);
                }}
                hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                accessibilityRole="button"
                accessibilityLabel={isPinned ? '打开会话操作（已置顶）' : '打开会话操作'}
              >
                <Ionicons name="ellipsis-horizontal" size={16} color={colors.textSubtle} />
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.actionBtn}
                onPress={(event) => {
                  event.stopPropagation();
                  void togglePinned(session);
                }}
                hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                accessibilityRole="button"
                accessibilityLabel={isPinned ? '取消置顶会话' : '置顶会话'}
              >
                <Ionicons
                  name={isPinned ? 'pin' : 'pin-outline'}
                  size={16}
                  color={isPinned ? colors.accent : colors.textSubtle}
                />
              </TouchableOpacity>
            </TouchableOpacity>
          );
        }}
      />

      <ActionSheet
        visible={Boolean(menuSession)}
        title={menuSession?.title?.trim() || '未命名会话'}
        message="选择要执行的会话操作"
        onDismiss={() => setMenuSession(null)}
        actions={
          menuSession
            ? [
                {
                  label: '重命名',
                  onPress: () => openRename(menuSession),
                },
                {
                  label: '删除',
                  variant: 'destructive',
                  disabled: deletingId !== null,
                  onPress: () => confirmDeleteSession(menuSession),
                },
                {
                  label: '取消',
                  variant: 'cancel',
                  onPress: () => setMenuSession(null),
                },
              ]
            : []
        }
      />

      <ConfirmDialog
        visible={Boolean(renameTarget)}
        title="重命名会话"
        message={
          renameTarget ? `当前标题：${renameTarget.title?.trim() || '未命名会话'}` : undefined
        }
        confirmLabel="保存"
        confirmLoading={renaming}
        onConfirm={() => void handleRenameConfirm()}
        onCancel={() => {
          if (!renaming) setRenameTarget(null);
        }}
      >
        <TextInput
          style={styles.renameInput}
          value={renameValue}
          onChangeText={setRenameValue}
          placeholder="输入新的会话标题"
          placeholderTextColor={colors.textSubtle}
          autoFocus
          maxLength={200}
          editable={!renaming}
          onSubmitEditing={() => void handleRenameConfirm()}
        />
      </ConfirmDialog>
    </Screen>
  );
}

const styles = StyleSheet.create({
  centered: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.bgBase,
  },
  newBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: colors.accentMuted,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  newBtnText: { ...textPresets.label, color: colors.accent },
  searchField: { marginBottom: 12 },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    marginBottom: 12,
  },
  searchStatus: {
    ...textPresets.caption,
    color: colors.textMuted,
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  searchStatusError: { color: colors.danger },
  manageHint: { marginHorizontal: 16, marginBottom: 10 },
  listContent: { paddingHorizontal: 16, gap: 8 },
  sessionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    height: 66,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
  },
  sessionCardActive: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accentBorder,
  },
  sessionIcon: {
    width: 34,
    height: 34,
    borderRadius: radii.md,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sessionIconActive: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accentBorder,
  },
  sessionIconText: {
    ...textPresets.subheading,
    color: colors.accent,
  },
  sessionIconTextActive: {
    color: colors.accent,
  },
  messageHitCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 66,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  messageHitIcon: {
    width: 34,
    height: 34,
    borderRadius: radii.md,
    backgroundColor: colors.auxMuted,
    borderWidth: 1,
    borderColor: colors.auxBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hitRole: {
    ...textPresets.caption,
    color: colors.aux,
    fontWeight: '700',
  },
  sessionTextWrap: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  sessionTitle: {
    ...textPresets.cardTitle,
    color: colors.textStrong,
  },
  sessionMeta: {
    ...textPresets.cardDescription,
    color: colors.textMuted,
  },
  actionBtn: {
    width: 26,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  renameInput: {
    marginTop: 12,
    marginBottom: 4,
    backgroundColor: colors.surface2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: colors.textStrong,
    fontSize: 15,
  },
  emptyContainer: { flex: 1 },
  empty: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingTop: 120, gap: 8 },
  emptyText: { ...textPresets.subheading, color: colors.textStrong },
  emptySubtext: { ...textPresets.body, color: colors.textMuted },
  hint: { marginTop: 8 },
});
