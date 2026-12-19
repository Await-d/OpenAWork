import { useState, useCallback, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  ActivityIndicator,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import {
  createArtifactsClient,
  createSessionsClient,
  createWorkspaceClient,
} from '@openAwork/web-client';
import type { SessionTodo } from '@openAwork/web-client';
import { extractSessionArtifacts } from '../src/artifacts/session-artifacts';
import {
  buildInputContextItems,
  countInputContextItems,
  type InputContextItem,
  type InputContextItemType,
} from '../src/chat/input-context-model';
import { listSessions } from '../src/db/session-store';
import { setPendingInputInsert } from '../src/chat/pending-input-insert';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';

interface SessionChoice {
  id: string;
  title: string | null;
  updatedAt: number;
}

const TYPE_ICONS: Record<InputContextItemType, keyof typeof Ionicons.glyphMap> = {
  todo: 'checkbox-outline',
  message: 'chatbubble-outline',
  file: 'document-text-outline',
  reference: 'link-outline',
};

const TYPE_COLORS: Record<InputContextItemType, string> = {
  todo: colors.accent,
  message: colors.aux,
  file: colors.contrast,
  reference: colors.success,
};

const TYPE_LABELS: Record<InputContextItemType, string> = {
  todo: '待办',
  message: '消息',
  file: '文件',
  reference: '引用',
};

/** S30: 输入聚焦与上下文 */
export default function InputContextScreen() {
  const { sessionId, from } = useLocalSearchParams<{ sessionId?: string; from?: string }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [contextItems, setContextItems] = useState<InputContextItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sessionChoices, setSessionChoices] = useState<SessionChoice[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);

  const loadSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const local = await listSessions();
      let choices: SessionChoice[] = local.map((session) => ({
        id: session.id,
        title: session.title,
        updatedAt: session.updated_at,
      }));
      if (choices.length === 0 && accessToken && gatewayUrl) {
        const remote = await createSessionsClient(gatewayUrl).list(accessToken);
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
      void loadSessions();
    }
  }, [loadSessions, sessionId]);

  const loadContext = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      return;
    }
    if (!sessionId) {
      setError('缺少会话 ID，请从聊天页面进入');
      setLoading(false);
      return;
    }
    setError(null);
    try {
      const sessionsClient = createSessionsClient(gatewayUrl);
      const [todosResult, sessionResult, artifactsResult] = await Promise.allSettled([
        sessionsClient.getTodos(accessToken, sessionId),
        sessionsClient.get(accessToken, sessionId),
        createArtifactsClient(gatewayUrl).listForSession(accessToken, sessionId),
      ]);
      if (
        todosResult.status === 'rejected' &&
        sessionResult.status === 'rejected' &&
        artifactsResult.status === 'rejected'
      ) {
        throw todosResult.reason;
      }
      const todos: SessionTodo[] = todosResult.status === 'fulfilled' ? todosResult.value : [];
      const session = sessionResult.status === 'fulfilled' ? sessionResult.value : null;
      const artifacts =
        artifactsResult.status === 'fulfilled'
          ? extractSessionArtifacts(artifactsResult.value)
          : [];

      let workspaceFiles: string[] = [];
      let workspaceRoot: string | null = null;
      try {
        const workspaceClient = createWorkspaceClient(gatewayUrl);
        const roots = await workspaceClient.listRoots(accessToken);
        for (const root of roots.slice(0, 2)) {
          const result = await workspaceClient.searchFileIndexResult(accessToken, root, {
            query: '',
            limit: 10,
            sessionId,
          });
          if (result.ok && result.files.length > 0) {
            workspaceFiles = result.files;
            workspaceRoot = root;
            break;
          }
        }
      } catch {
        workspaceFiles = [];
      }

      setContextItems(
        buildInputContextItems({
          todos: todos.map((todo) => ({
            content: todo.content,
            priority: todo.priority,
            status: todo.status,
          })),
          messages: (session?.messages ?? []).map((message) => ({
            id: message.id,
            role: message.role,
            content: message.content,
          })),
          artifacts: artifacts.map((artifact) => ({
            id: artifact.id,
            name: artifact.name,
            type: artifact.type,
            ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
            sizeBytes: artifact.sizeBytes,
          })),
          workspaceFiles,
          workspaceRoot,
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载上下文失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, gatewayUrl, sessionId]);

  useEffect(() => {
    if (sessionId) {
      setLoading(true);
      void loadContext();
    }
  }, [loadContext, sessionId]);

  const counts = useMemo(() => countInputContextItems(contextItems), [contextItems]);

  function handleRemove(id: string) {
    setContextItems((prev) => prev.filter((item) => item.id !== id));
  }

  function handleQuote(item: InputContextItem) {
    if (!sessionId) return;
    setPendingInputInsert(sessionId, item.quote);
    if (from === 'chat') {
      router.back();
    } else {
      router.replace({ pathname: '/chat/[sessionId]', params: { sessionId } });
    }
  }

  function openSessionChat() {
    if (!sessionId) return;
    if (from === 'chat') {
      router.back();
    } else {
      router.replace({ pathname: '/chat/[sessionId]', params: { sessionId } });
    }
  }

  if (!sessionId) {
    return (
      <Screen>
        <ScreenHeader
          title="上下文管理"
          right={
            <TouchableOpacity
              style={styles.headerAction}
              onPress={() => void loadSessions()}
              accessibilityLabel="刷新会话列表"
            >
              <Ionicons name="refresh-outline" size={18} color={colors.textMuted} />
            </TouchableOpacity>
          }
        />
        <Text style={styles.title}>选择会话</Text>
        <Text style={styles.subtitle}>
          上下文来自会话的待办、最近消息、会话文件与工作区文件引用，请选择要查看的会话。
        </Text>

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
                <Ionicons name="layers-outline" size={40} color={colors.textSubtle} />
                <Text style={styles.emptyTitle}>暂无会话</Text>
                <Text style={styles.emptyDesc}>先创建或同步一个会话，再查看它的上下文。</Text>
                <TouchableOpacity
                  style={styles.primaryBtn}
                  onPress={() => router.push('/sessions')}
                >
                  <Text style={styles.primaryBtnText}>打开会话列表</Text>
                </TouchableOpacity>
              </View>
            }
            renderItem={({ item }) => (
              <TouchableOpacity
                style={styles.sessionCard}
                activeOpacity={0.7}
                onPress={() =>
                  router.replace({
                    pathname: '/input-context',
                    params: { sessionId: item.id },
                  })
                }
              >
                <View style={styles.contextIconWrap}>
                  <Ionicons name="chatbubble-ellipses-outline" size={16} color={colors.accent} />
                </View>
                <View style={styles.contextInfo}>
                  <Text style={styles.contextLabel} numberOfLines={1}>
                    {item.title?.trim() || '未命名会话'}
                  </Text>
                  <Text style={styles.contextDesc} numberOfLines={1}>
                    更新于 {new Date(item.updatedAt).toLocaleString()}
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

  return (
    <Screen>
      <ScreenHeader
        title="上下文管理"
        right={
          <TouchableOpacity
            style={styles.headerAction}
            onPress={() => {
              setLoading(true);
              void loadContext();
            }}
            accessibilityLabel="刷新上下文"
          >
            <Ionicons name="refresh-outline" size={18} color={colors.textMuted} />
          </TouchableOpacity>
        }
      />

      <Text style={styles.title}>当前上下文</Text>
      <Text style={styles.subtitle}>
        查看待办、最近消息、会话文件与工作区引用，并引用到输入框。
      </Text>

      {/* Context stats */}
      <View style={styles.statsRow}>
        <View style={styles.statCard}>
          <Text style={styles.statValue}>{counts.todo}</Text>
          <Text style={styles.statLabel}>待办</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={styles.statValue}>{counts.message}</Text>
          <Text style={styles.statLabel}>消息</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={styles.statValue}>{counts.file}</Text>
          <Text style={styles.statLabel}>文件</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={styles.statValue}>{counts.reference}</Text>
          <Text style={styles.statLabel}>引用</Text>
        </View>
      </View>

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryLink}
            onPress={() => {
              setLoading(true);
              void loadContext();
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

      {/* Context items */}
      {!loading ? (
        <>
          <Text style={styles.sectionTitle}>上下文项 · {counts.total}</Text>
          <FlatList
            data={contextItems}
            keyExtractor={(c) => c.id}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Ionicons name="layers-outline" size={40} color={colors.textSubtle} />
                <Text style={styles.emptyTitle}>暂无上下文</Text>
                <Text style={styles.emptyDesc}>
                  会话中的待办、消息、文件与工作区文件将自动出现在这里
                </Text>
              </View>
            }
            renderItem={({ item }) => (
              <View style={styles.contextCard}>
                <View
                  style={[
                    styles.contextIconWrap,
                    { backgroundColor: TYPE_COLORS[item.type] + '1A' },
                  ]}
                >
                  <Ionicons name={TYPE_ICONS[item.type]} size={16} color={TYPE_COLORS[item.type]} />
                </View>
                <View style={styles.contextInfo}>
                  <Text style={styles.contextLabel} numberOfLines={1}>
                    {item.label}
                  </Text>
                  <Text style={styles.contextDesc} numberOfLines={2}>
                    {item.description}
                  </Text>
                </View>
                <View style={[styles.typeBadge, { borderColor: TYPE_COLORS[item.type] + '52' }]}>
                  <Text style={[styles.typeText, { color: TYPE_COLORS[item.type] }]}>
                    {TYPE_LABELS[item.type]}
                  </Text>
                </View>
                <TouchableOpacity
                  style={styles.actionBtn}
                  activeOpacity={0.6}
                  onPress={() => handleQuote(item)}
                  accessibilityLabel="引用到输入框"
                >
                  <Ionicons name="arrow-up-circle-outline" size={20} color={colors.accent} />
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.actionBtn}
                  activeOpacity={0.6}
                  onPress={() => handleRemove(item.id)}
                  accessibilityLabel="从当前列表隐藏"
                >
                  <Ionicons name="close-circle-outline" size={18} color={colors.textSubtle} />
                </TouchableOpacity>
              </View>
            )}
          />

          <TouchableOpacity style={styles.addBtn} activeOpacity={0.7} onPress={openSessionChat}>
            <Ionicons name="chatbubble-ellipses-outline" size={18} color={colors.accent} />
            <Text style={styles.addText}>{from === 'chat' ? '返回聊天' : '打开会话'}</Text>
          </TouchableOpacity>
        </>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  headerAction: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },

  title: { ...textPresets.title, color: colors.textStrong, paddingHorizontal: 16, fontSize: 22 },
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
  primaryBtn: {
    marginTop: 8,
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  primaryBtnText: { ...textPresets.label, color: colors.white, fontWeight: '700' },

  statsRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, marginBottom: 16 },
  statCard: {
    flex: 1,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingVertical: 10,
    paddingHorizontal: 4,
    alignItems: 'center',
    gap: 2,
  },
  statValue: { ...textPresets.subheading, color: colors.textStrong, fontSize: 18 },
  statLabel: { ...textPresets.caption, color: colors.textMuted },

  sectionTitle: {
    ...textPresets.subheading,
    color: colors.textStrong,
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  listContent: { paddingHorizontal: 16, gap: 8, paddingBottom: 16 },
  sessionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
  },
  contextCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 10,
  },
  contextIconWrap: {
    width: 32,
    height: 32,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  contextInfo: { flex: 1, gap: 1 },
  contextLabel: { ...textPresets.bodySmall, color: colors.textStrong, fontWeight: '600' },
  contextDesc: { ...textPresets.caption, color: colors.textMuted },
  typeBadge: {
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  typeText: { ...textPresets.caption, fontWeight: '600' },
  actionBtn: { padding: 4 },

  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginHorizontal: 16,
    height: 44,
    backgroundColor: colors.accentMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.accentBorder,
  },
  addText: { ...textPresets.label, color: colors.accent },
});
