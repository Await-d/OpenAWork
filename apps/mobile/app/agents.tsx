import { useCallback, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  ActivityIndicator,
  Switch,
  Alert,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createAgentsClient } from '@openAwork/web-client';
import type { ManagedAgentRecord } from '@openAwork/shared';
import { useAuthStore } from '../src/store/auth';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';

/** Agents 管理 — 启停与删除自定义 Agent */
export default function AgentsScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();
  const [agents, setAgents] = useState<ManagedAgentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadAgents = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      setRefreshing(false);
      return;
    }
    setError(null);
    try {
      const list = await createAgentsClient(gatewayUrl).list(accessToken);
      setAgents(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载 Agents 失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [accessToken, gatewayUrl]);

  useFocusEffect(
    useCallback(() => {
      void loadAgents();
    }, [loadAgents]),
  );

  async function toggleAgent(agent: ManagedAgentRecord) {
    if (!accessToken || !gatewayUrl) return;
    setBusyId(agent.id);
    try {
      const updated = await createAgentsClient(gatewayUrl).update(accessToken, agent.id, {
        enabled: !agent.enabled,
      });
      setAgents((prev) => prev.map((item) => (item.id === agent.id ? updated : item)));
    } catch (e) {
      Alert.alert('保存失败', e instanceof Error ? e.message : '请稍后重试');
    } finally {
      setBusyId(null);
    }
  }

  async function deleteAgent(agent: ManagedAgentRecord) {
    if (!accessToken || !gatewayUrl) return;
    setBusyId(agent.id);
    try {
      await createAgentsClient(gatewayUrl).remove(accessToken, agent.id);
      setAgents((prev) => prev.filter((item) => item.id !== agent.id));
    } catch (e) {
      Alert.alert('删除失败', e instanceof Error ? e.message : '请稍后重试');
    } finally {
      setBusyId(null);
    }
  }

  function confirmDelete(agent: ManagedAgentRecord) {
    Alert.alert('删除 Agent', `确定删除「${agent.label || agent.id}」吗？此操作不可撤销。`, [
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive', onPress: () => void deleteAgent(agent) },
    ]);
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <View style={styles.container}>
        <ScreenHeader
          title="Agents"
          right={
            <TouchableOpacity
              style={styles.headerAction}
              onPress={() => router.push('/agent-new')}
              accessibilityLabel="新建 Agent"
            >
              <Ionicons name="add-circle-outline" size={20} color={colors.accent} />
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
                void loadAgents();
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
          <FlatList
            data={agents}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.listContent}
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void loadAgents();
            }}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Ionicons name="hardware-chip-outline" size={40} color={colors.textSubtle} />
                <Text style={styles.emptyTitle}>暂无 Agent</Text>
                <Text style={styles.emptyDesc}>点击右上角 + 创建自定义 Agent</Text>
              </View>
            }
            renderItem={({ item }) => {
              const busy = busyId === item.id;
              return (
                <View style={styles.card}>
                  <View style={styles.cardTop}>
                    <View style={styles.iconWrap}>
                      <Ionicons
                        name={
                          item.origin === 'builtin' ? 'hardware-chip-outline' : 'person-outline'
                        }
                        size={18}
                        color={item.origin === 'builtin' ? colors.aux : colors.accent}
                      />
                    </View>
                    <View style={styles.info}>
                      <Text style={styles.name} numberOfLines={1}>
                        {item.label || item.id}
                      </Text>
                      <Text style={styles.meta} numberOfLines={2}>
                        {item.description || `${item.origin} · ${item.aliases.length} 个别名`}
                      </Text>
                    </View>
                    {item.origin === 'custom' ? (
                      <Switch
                        value={item.enabled}
                        onValueChange={() => void toggleAgent(item)}
                        disabled={busy}
                        trackColor={{ true: colors.accent }}
                      />
                    ) : null}
                  </View>
                  <View style={styles.cardBottom}>
                    <Text style={styles.statusText}>
                      {item.origin === 'builtin' ? '内置' : '自定义'}
                      {item.model ? ` · ${item.model}` : ''}
                      {item.enabled ? ' · 已启用' : ' · 已停用'}
                    </Text>
                    <View style={styles.cardActions}>
                      <TouchableOpacity
                        style={styles.editLink}
                        onPress={() =>
                          router.push({
                            pathname: '/agent-edit',
                            params: { agentId: item.id },
                          })
                        }
                        disabled={busy}
                        accessibilityLabel={`编辑 ${item.label || item.id}`}
                      >
                        <Ionicons name="create-outline" size={14} color={colors.accent} />
                        <Text style={styles.editText}>编辑</Text>
                      </TouchableOpacity>
                      {item.removable ? (
                        <TouchableOpacity
                          style={styles.deleteLink}
                          onPress={() => confirmDelete(item)}
                          disabled={busy}
                          accessibilityLabel={`删除 ${item.label || item.id}`}
                        >
                          <Ionicons name="trash-outline" size={14} color={colors.danger} />
                          <Text style={styles.deleteText}>删除</Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  </View>
                </View>
              );
            }}
          />
        ) : null}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  headerAction: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },
  errorBox: { marginHorizontal: 16, marginBottom: 12, gap: 8, alignItems: 'center' },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryLink: { paddingHorizontal: 12, paddingVertical: 6 },
  retryLinkText: { ...textPresets.label, color: colors.accent },
  listContent: { paddingHorizontal: 16, gap: 10, paddingBottom: 32 },
  emptyBox: { alignItems: 'center', gap: 8, paddingTop: 60 },
  emptyTitle: { ...textPresets.subheading, color: colors.textStrong },
  emptyDesc: { ...textPresets.body, color: colors.textMuted, textAlign: 'center' },
  card: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    gap: 10,
  },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: radii.md,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  info: { flex: 1, gap: 2 },
  name: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  meta: { ...textPresets.caption, color: colors.textMuted },
  cardBottom: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.lineSubtle,
    paddingTop: 8,
  },
  statusText: { ...textPresets.caption, color: colors.textSubtle, flex: 1 },
  cardActions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  editLink: { flexDirection: 'row', alignItems: 'center', gap: 4, padding: 4 },
  editText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },
  deleteLink: { flexDirection: 'row', alignItems: 'center', gap: 4, padding: 4 },
  deleteText: { ...textPresets.caption, color: colors.danger, fontWeight: '600' },
});
