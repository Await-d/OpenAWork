import { parseServerTimestamp } from '@openAwork/shared';
import { useState, useEffect, useCallback } from 'react';
import { createSessionsClient, HttpError } from '@openAwork/web-client';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  RefreshControl,
  Alert,
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../src/store/auth';
import {
  listSessions,
  normalizeLocalSessionStateStatus,
  upsertSession,
} from '../src/db/session-store';
import type { LocalSession } from '../src/db/session-store';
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
 * 可筛选的维度。
 *
 * 只保留**有真实数据来源**的两项：`state_status`（运行态）与 `draft`（草稿）。
 * 原本还有「已同步」「置顶」，但 `LocalSession` 既没有 pinned 字段、也没有「同步标记」
 * （所有本地会话都来自网关同步，该条件恒真）——留着它们只会得到两个点了没反应的按钮。
 * 等那两项有了数据来源再加回来。
 */
type FilterKey = 'active' | 'draft';

const FILTERS: Array<{ key: FilterKey; label: string; tone: ChipTone }> = [
  { key: 'active', label: '进行中', tone: 'accent' },
  { key: 'draft', label: '草稿', tone: 'contrast' },
];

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
  const [activeFilter, setActiveFilter] = useState<FilterKey | null>(null);

  const fetchSessions = useCallback(async () => {
    const local = await listSessions();
    if (local.length > 0) {
      setSessions(local);
      setLoading(false);
    }

    if (!accessToken) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      let remote: Array<{
        id: string;
        title: string | null;
        created_at: string;
        state_status?: string;
        updated_at: string;
      }> = [];
      try {
        remote = (await createSessionsClient(gatewayUrl).list(
          accessToken ?? '',
        )) as unknown as typeof remote;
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

  useEffect(() => {
    void fetchSessions();
  }, [fetchSessions]);

  async function createSession() {
    if (!accessToken) return;
    try {
      const session = await createSessionsClient(gatewayUrl).create(accessToken ?? '');
      router.push(`/chat/${session.id}`);
    } catch {
      Alert.alert('错误', '创建会话失败');
    }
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

  const filteredSessions = sessions.filter((s) => {
    // 搜索优先且**忽略筛选**：搜索态还套着 Chip 会让「明明有这条却搜不到」。
    // 与 Web 侧栏「搜索态关闭时间窗口」同一取舍。
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (s.title ?? '').toLowerCase().includes(q);
    }
    if (activeFilter === 'active') {
      // 与 Web 侧栏同口径：等审批（paused）也算「进行中」——它既不空闲、
      // 也需要用户注意，只数 running 会让「卡在等我处理」在这个筛选里隐形。
      return s.state_status === 'running' || s.state_status === 'paused';
    }
    if (activeFilter === 'draft') {
      return s.draft.length > 0;
    }
    // 未选中任何 Chip ⇒ 不过滤。
    return true;
  });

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
        subtitle="把进行中、草稿、已同步任务收进同一入口。"
        action={
          <TouchableOpacity onPress={() => void createSession()} style={styles.newBtn}>
            <Ionicons name="add" size={16} color={colors.accent} />
            <Text style={styles.newBtnText}>新建</Text>
          </TouchableOpacity>
        }
      />

      <SearchField
        placeholder="搜索会话、标题、消息或任务"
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

      <SectionLabel title="最近会话" actionLabel="管理" />

      <FlatList
        data={filteredSessions}
        keyExtractor={(item) => item.id}
        contentContainerStyle={
          filteredSessions.length === 0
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
            <Ionicons name="chatbubbles-outline" size={40} color={colors.textSubtle} />
            <Text style={styles.emptyText}>暂无会话</Text>
            <Text style={styles.emptySubtext}>点击 + 新建开始对话</Text>
          </View>
        }
        ListFooterComponent={
          filteredSessions.length > 0 ? (
            <HintCard text="下拉可查看归档、失败与已删除会话。" style={styles.hint} />
          ) : null
        }
        renderItem={({ item, index }) => {
          const isFirst = index === 0;
          const initial = getInitial(item.title);
          /**
           * 状态徐标必须读**真实运行态**。
           *
           * 旧实现是 `isFirst ? 'running' : ...`——把「列表第一条」冒充成「运行中」，
           * 而列表按 `updated_at DESC` 排序，于是刚聊过但已经停下的会话永远显示
           * 「运行中」，真正在跑的（排在后面）反而什么都不显示。
           */
          const badge =
            item.state_status === 'running'
              ? ({ tone: 'running', label: undefined } as const)
              : item.state_status === 'paused'
                ? // 等审批 / 等回答：复用 warning 色，但去掉默认的「警告」字面量。
                  ({ tone: 'warning', label: '等待处理' } as const)
                : item.draft
                  ? ({ tone: 'draft', label: undefined } as const)
                  : null;
          return (
            <TouchableOpacity
              style={[styles.sessionCard, isFirst && styles.sessionCardActive]}
              onPress={() => router.push(`/chat/${item.id}`)}
              activeOpacity={0.7}
            >
              <View style={[styles.sessionIcon, isFirst && styles.sessionIconActive]}>
                <Text style={[styles.sessionIconText, isFirst && styles.sessionIconTextActive]}>
                  {initial}
                </Text>
              </View>

              <View style={styles.sessionTextWrap}>
                <Text style={styles.sessionTitle} numberOfLines={1}>
                  {item.title ?? '未命名会话'}
                </Text>
                <Text style={styles.sessionMeta}>
                  {item.draft ? '草稿' : '会话'} ·{' '}
                  {formatRelative(new Date(item.updated_at).toISOString())}
                </Text>
              </View>

              {badge ? <StatusBadge tone={badge.tone} label={badge.label} /> : null}
              <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
            </TouchableOpacity>
          );
        }}
      />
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
    marginBottom: 16,
  },
  listContent: { paddingHorizontal: 16, gap: 8 },
  sessionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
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
  sessionTextWrap: {
    flex: 1,
    gap: 2,
  },
  sessionTitle: {
    ...textPresets.cardTitle,
    color: colors.textStrong,
  },
  sessionMeta: {
    ...textPresets.cardDescription,
    color: colors.textMuted,
  },
  emptyContainer: { flex: 1 },
  empty: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingTop: 120, gap: 8 },
  emptyText: { ...textPresets.subheading, color: colors.textStrong },
  emptySubtext: { ...textPresets.body, color: colors.textMuted },
  hint: { marginTop: 8 },
});
