import { useState, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createCommandsClient, createSessionsClient } from '@openAwork/web-client';
import { createSessionWithDefaultWorkspace } from '../src/onboarding/session-workspace';
import type { CommandDescriptor } from '@openAwork/shared';
import { listSessions } from '../src/db/session-store';
import { ActionSheet } from '../src/components/ActionSheet';
import {
  formatCommandExecutionResult,
  resolveClientCommandRoute,
} from '../src/commands/quick-commands';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';

const CATEGORY_COLORS: Record<string, string> = {
  coding: colors.accent,
  image: colors.contrast,
  research: colors.aux,
  workspace: colors.success,
  default: colors.textMuted,
};

const CATEGORY_ICONS: Record<string, keyof typeof Ionicons.glyphMap> = {
  coding: 'code-slash-outline',
  image: 'image-outline',
  research: 'document-text-outline',
  workspace: 'git-branch-outline',
  default: 'terminal-outline',
};

function inferCategory(cmd: CommandDescriptor): string {
  const id = cmd.id.toLowerCase();
  const label = cmd.label.toLowerCase();
  if (id.includes('image') || label.includes('图片')) return 'image';
  if (
    id.includes('git') ||
    id.includes('test') ||
    id.includes('workspace') ||
    label.includes('git') ||
    label.includes('测试')
  ) {
    return 'workspace';
  }
  if (
    id.includes('translate') ||
    id.includes('summarize') ||
    label.includes('翻译') ||
    label.includes('总结')
  ) {
    return 'research';
  }
  return 'coding';
}

type CommandCardItem = {
  id: string;
  label: string;
  description: string;
  icon: keyof typeof Ionicons.glyphMap;
  category: string;
  color: string;
  descriptor: CommandDescriptor;
};

type SessionChoice = {
  id: string;
  title: string | null;
};

/** S28: 快捷命令与工作区能力 */
export default function QuickCommandsScreen() {
  const { sessionId } = useLocalSearchParams<{ sessionId?: string }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [commands, setCommands] = useState<CommandDescriptor[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [executing, setExecuting] = useState<string | null>(null);
  const [pendingCommand, setPendingCommand] = useState<CommandCardItem | null>(null);
  const [sessionChoices, setSessionChoices] = useState<SessionChoice[]>([]);

  const loadCommands = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setLoadError('请先登录并连接网关');
      setCommands([]);
      setLoading(false);
      return;
    }
    setLoadError(null);
    try {
      const client = createCommandsClient(gatewayUrl);
      const list = await client.list(accessToken);
      const filtered = list.filter(
        (c) => c.contexts.includes('palette') || c.contexts.includes('composer'),
      );
      setCommands(filtered);
    } catch (e) {
      setCommands([]);
      setLoadError(e instanceof Error ? e.message : '加载快捷命令失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, gatewayUrl]);

  useEffect(() => {
    void loadCommands();
  }, [loadCommands]);

  const displayItems: CommandCardItem[] = commands.map((c) => {
    const category = inferCategory(c);
    return {
      id: c.id,
      label: c.label,
      description: c.description ?? '',
      icon: CATEGORY_ICONS[category] ?? CATEGORY_ICONS.default!,
      category,
      color: CATEGORY_COLORS[category] ?? CATEGORY_COLORS.default!,
      descriptor: c,
    };
  });

  const categories = Array.from(new Set(displayItems.map((c) => c.category)));

  const loadSessionChoices = useCallback(async (): Promise<SessionChoice[]> => {
    const local = await listSessions();
    let choices: SessionChoice[] = local.map((session) => ({
      id: session.id,
      title: session.title,
    }));
    if (choices.length === 0 && accessToken && gatewayUrl) {
      const remote = await createSessionsClient(gatewayUrl).list(accessToken);
      choices = remote.map((session) => ({ id: session.id, title: session.title ?? null }));
    }
    return choices;
  }, [accessToken, gatewayUrl]);

  const runServerCommandOnSession = useCallback(
    async (item: CommandCardItem, targetSessionId: string) => {
      if (!accessToken || !gatewayUrl) {
        Alert.alert('提示', '请先登录');
        return;
      }
      setExecuting(item.id);
      try {
        const result = await createCommandsClient(gatewayUrl).execute(
          accessToken,
          targetSessionId,
          item.id,
          { rawInput: item.label },
        );
        Alert.alert('命令已执行', formatCommandExecutionResult(result), [
          {
            text: '查看会话',
            onPress: () =>
              router.push({
                pathname: '/chat/[sessionId]',
                params: { sessionId: targetSessionId },
              }),
          },
          { text: '留在此页', style: 'cancel' },
        ]);
      } catch (e) {
        Alert.alert('执行失败', e instanceof Error ? e.message : '请稍后重试');
      } finally {
        setExecuting(null);
      }
    },
    [accessToken, gatewayUrl],
  );

  const createSessionAndRun = useCallback(
    async (item: CommandCardItem) => {
      if (!accessToken || !gatewayUrl) {
        Alert.alert('提示', '请先登录');
        return;
      }
      setExecuting(item.id);
      try {
        const session = await createSessionWithDefaultWorkspace(gatewayUrl, accessToken);
        setExecuting(null);
        await runServerCommandOnSession(item, session.id);
      } catch (e) {
        setExecuting(null);
        Alert.alert('执行失败', e instanceof Error ? e.message : '请稍后重试');
      }
    },
    [accessToken, gatewayUrl, runServerCommandOnSession],
  );

  async function handleExecute(item: CommandCardItem) {
    if (executing) return;
    const command = item.descriptor;
    if (command.execution === 'client') {
      const route = resolveClientCommandRoute(command.action);
      if (route) {
        router.push(route);
        return;
      }
      if (command.action.kind === 'toggle_theme') {
        Alert.alert('提示', '移动端当前固定浅色主题。');
        return;
      }
      Alert.alert('提示', '该命令需要在会话内使用。');
      return;
    }

    if (!accessToken || !gatewayUrl) {
      Alert.alert('提示', '请先登录并连接网关');
      return;
    }
    if (sessionId) {
      void runServerCommandOnSession(item, sessionId);
      return;
    }

    setExecuting(item.id);
    try {
      const choices = await loadSessionChoices();
      setExecuting(null);
      if (choices.length === 0) {
        Alert.alert('选择会话', '当前没有可用会话，将创建新会话执行该命令。', [
          { text: '取消', style: 'cancel' },
          { text: '新建并执行', onPress: () => void createSessionAndRun(item) },
        ]);
        return;
      }
      setSessionChoices(choices);
      setPendingCommand(item);
    } catch (e) {
      setExecuting(null);
      Alert.alert('执行失败', e instanceof Error ? e.message : '请稍后重试');
    }
  }

  return (
    <Screen>
      <ScreenHeader title="快捷命令" />

      <Text style={styles.title}>工作区能力</Text>
      <Text style={styles.subtitle}>
        {sessionId ? '在当前会话中执行命令。' : '一键触发常用操作，执行前可选择目标会话。'}
      </Text>

      {loading ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.loadingText}>加载中…</Text>
        </View>
      ) : null}

      {loadError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{loadError}</Text>
          <TouchableOpacity
            style={styles.retryBtn}
            onPress={() => {
              setLoading(true);
              void loadCommands();
            }}
          >
            <Text style={styles.retryText}>重试</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Category filters */}
      {categories.length > 0 ? (
        <View style={styles.categoryRow}>
          {categories.map((cat) => {
            const color = CATEGORY_COLORS[cat] ?? colors.textMuted;
            return (
              <View key={cat} style={[styles.categoryChip, { borderColor: color + '52' }]}>
                <View style={[styles.categoryDot, { backgroundColor: color }]} />
                <Text style={[styles.categoryText, { color }]}>{cat}</Text>
              </View>
            );
          })}
        </View>
      ) : null}

      <FlatList
        data={displayItems}
        keyExtractor={(c) => c.id}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          !loading && !loadError ? (
            <View style={styles.emptyBox}>
              <Ionicons name="terminal-outline" size={40} color={colors.textSubtle} />
              <Text style={styles.emptyTitle}>暂无快捷命令</Text>
              <Text style={styles.emptyDesc}>网关未返回可用命令</Text>
            </View>
          ) : null
        }
        renderItem={({ item }) => (
          <TouchableOpacity
            style={styles.commandCard}
            activeOpacity={0.7}
            disabled={executing === item.id}
            onPress={() => void handleExecute(item)}
          >
            <View style={[styles.commandIconWrap, { backgroundColor: item.color + '1A' }]}>
              {executing === item.id ? (
                <ActivityIndicator color={item.color} size="small" />
              ) : (
                <Ionicons name={item.icon} size={20} color={item.color} />
              )}
            </View>
            <View style={styles.commandTextWrap}>
              <Text style={styles.commandTitle}>{item.label}</Text>
              {item.description ? <Text style={styles.commandDesc}>{item.description}</Text> : null}
            </View>
            <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
          </TouchableOpacity>
        )}
      />

      <ActionSheet
        visible={Boolean(pendingCommand)}
        title={pendingCommand ? `选择执行会话 · ${pendingCommand.label}` : undefined}
        message="命令将在所选会话中执行"
        onDismiss={() => setPendingCommand(null)}
        actions={[
          ...sessionChoices.slice(0, 6).map((session) => ({
            label: session.title?.trim() || '未命名会话',
            onPress: () => {
              const command = pendingCommand;
              setPendingCommand(null);
              if (command) void runServerCommandOnSession(command, session.id);
            },
          })),
          {
            label: '新建会话并执行',
            onPress: () => {
              const command = pendingCommand;
              setPendingCommand(null);
              if (command) void createSessionAndRun(command);
            },
          },
          {
            label: '取消',
            variant: 'cancel',
            onPress: () => setPendingCommand(null),
          },
        ]}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },

  title: { ...textPresets.title, color: colors.textStrong, paddingHorizontal: 16 },
  subtitle: {
    ...textPresets.body,
    color: colors.textMuted,
    paddingHorizontal: 16,
    marginTop: 6,
    marginBottom: 16,
  },

  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },
  errorBox: {
    marginHorizontal: 16,
    marginBottom: 12,
    padding: 12,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerMuted,
    gap: 8,
    alignItems: 'flex-start',
  },
  errorText: { ...textPresets.bodySmall, color: colors.danger },
  retryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radii.md,
    backgroundColor: colors.surface1,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  retryText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },

  emptyBox: { alignItems: 'center', gap: 8, paddingTop: 40 },
  emptyTitle: { ...textPresets.subheading, color: colors.textStrong },
  emptyDesc: { ...textPresets.body, color: colors.textMuted, textAlign: 'center' },

  categoryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    marginBottom: 16,
  },
  categoryChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: colors.surface2,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  categoryDot: { width: 6, height: 6, borderRadius: 3 },
  categoryText: { ...textPresets.caption, fontWeight: '600' },

  listContent: { paddingHorizontal: 16, gap: 8, paddingBottom: 32 },
  commandCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 14,
  },
  commandIconWrap: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  commandTextWrap: { flex: 1, gap: 2 },
  commandTitle: { ...textPresets.cardTitle, color: colors.textStrong },
  commandDesc: { ...textPresets.cardDescription, color: colors.textMuted },
});
