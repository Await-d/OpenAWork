import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  Switch,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  areMcpWorkspaceServerIdsEqual,
  buildMcpServerRecordFromForm,
  createEmptyMcpServerFormValues,
  createMcpServerFormValues,
  describeMcpOAuthConfig,
  describeMcpServer,
  fetchMcpServersFromGateway,
  formatMcpOAuthSummary,
  fetchMcpStatusFromGateway,
  fetchMcpWorkspaceDefaultsFromGateway,
  fetchMcpWorkspaceRootsFromGateway,
  formatMcpRetryOutcome,
  formatMcpWorkspaceDefaultsError,
  resolveMcpWorkspaceRoot,
  retryMcpServerOnGateway,
  saveMcpServersToGateway,
  saveMcpWorkspaceDefaultsToGateway,
  setMcpServerEnabled,
  toMcpBuiltinSummaries,
  toMcpWorkspaceDefaultServerOptions,
  toggleMcpWorkspaceServerId,
  validateMcpServerForm,
  type McpConnectionStatus,
  type McpServerFormValues,
  type McpServerStatusEntry,
  type McpWorkspaceDefaults,
} from '../../src/settings/mcp-servers';
import { useAuthStore } from '../../src/store/auth';
import { colors } from '../../src/theme/colors';
import { radii } from '../../src/theme/radii';
import { textPresets } from '../../src/theme/typography';
import { Screen } from '../../src/components/Screen';
import { useBottomNavContentInset } from '../../src/layout/use-bottom-nav-inset';
import { Chip, ScreenHeader } from '../../src/components/ui';

const MCP_STATUS_LABELS: Record<McpConnectionStatus, string> = {
  connected: '已连接',
  connecting: '连接中',
  disconnected: '未连接',
  disabled: '已禁用',
  error: '连接失败',
};

const MCP_STATUS_COLORS: Record<McpConnectionStatus, string> = {
  connected: colors.success,
  connecting: colors.warning,
  disconnected: colors.textMuted,
  disabled: colors.textSubtle,
  error: colors.danger,
};

interface RetryFeedback {
  kind: 'ok' | 'fail';
  message: string;
}

function formatWorkspaceRootLabel(root: string): string {
  const parts = root.split(/[\\/]+/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? root;
}

function generateMcpServerId(existing: readonly Record<string, unknown>[]): string {
  const existingIds = new Set(
    existing
      .map((server) => (typeof server['id'] === 'string' ? server['id'].trim() : ''))
      .filter((id) => id.length > 0),
  );
  const base = `mcp-${Date.now().toString(36)}`;
  if (!existingIds.has(base)) return base;
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/** S10: MCP 服务管理 */
export default function McpServiceScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();
  const [servers, setServers] = useState<Record<string, unknown>[]>([]);
  const [builtinServers, setBuiltinServers] = useState<Record<string, unknown>[]>([]);
  const [statuses, setStatuses] = useState<McpServerStatusEntry[]>([]);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryFeedback, setRetryFeedback] = useState<Record<string, RetryFeedback>>({});
  const [formMode, setFormMode] = useState<'add' | 'edit' | null>(null);
  const [formValues, setFormValues] = useState<McpServerFormValues>(() =>
    createEmptyMcpServerFormValues(),
  );
  const [editingOriginal, setEditingOriginal] = useState<Record<string, unknown> | undefined>(
    undefined,
  );
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [workspaceRoots, setWorkspaceRoots] = useState<string[]>([]);
  const [workspaceRootsLoading, setWorkspaceRootsLoading] = useState(true);
  const [workspaceRootsError, setWorkspaceRootsError] = useState<string | null>(null);
  const [selectedWorkspaceRoot, setSelectedWorkspaceRoot] = useState<string | null>(null);
  const [workspaceDefaults, setWorkspaceDefaults] = useState<McpWorkspaceDefaults | null>(null);
  const [workspaceDraftIds, setWorkspaceDraftIds] = useState<string[]>([]);
  const [workspaceDefaultsLoading, setWorkspaceDefaultsLoading] = useState(false);
  const [workspaceDefaultsSaving, setWorkspaceDefaultsSaving] = useState(false);
  const [workspaceDefaultsError, setWorkspaceDefaultsError] = useState<string | null>(null);
  const [workspaceDefaultsFeedback, setWorkspaceDefaultsFeedback] = useState<RetryFeedback | null>(
    null,
  );
  const [workspaceDefaultsReloadKey, setWorkspaceDefaultsReloadKey] = useState(0);
  const workspaceDefaultsRequestRef = useRef(0);
  const listRef = useRef<FlatList<Record<string, unknown>>>(null);

  const loadServers = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      return;
    }
    setError(null);
    try {
      const payload = await fetchMcpServersFromGateway(gatewayUrl, accessToken);
      setServers(payload.servers);
      setBuiltinServers(payload.builtinServers);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载 MCP 服务失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, gatewayUrl]);

  const loadStatuses = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      return;
    }
    setStatusLoading(true);
    try {
      const next = await fetchMcpStatusFromGateway(gatewayUrl, accessToken);
      setStatuses(next);
      setStatusError(null);
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : '加载 MCP 连接状态失败');
    } finally {
      setStatusLoading(false);
    }
  }, [accessToken, gatewayUrl]);

  const loadWorkspaceRoots = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setWorkspaceRoots([]);
      setWorkspaceRootsError(null);
      setSelectedWorkspaceRoot(null);
      setWorkspaceRootsLoading(false);
      return;
    }
    setWorkspaceRootsLoading(true);
    setWorkspaceRootsError(null);
    try {
      const roots = await fetchMcpWorkspaceRootsFromGateway(gatewayUrl, accessToken);
      setWorkspaceRoots(roots);
      setSelectedWorkspaceRoot((prev) => {
        if (prev && roots.includes(prev)) return prev;
        return roots[0] ?? null;
      });
    } catch (e) {
      // 没有根列表时仍可继续：默认 GET 会走网关默认根。
      setWorkspaceRoots([]);
      setWorkspaceRootsError(formatMcpWorkspaceDefaultsError(e));
      setSelectedWorkspaceRoot(null);
    } finally {
      setWorkspaceRootsLoading(false);
    }
  }, [accessToken, gatewayUrl]);

  useEffect(() => {
    void loadServers();
    void loadStatuses();
    void loadWorkspaceRoots();
  }, [loadServers, loadStatuses, loadWorkspaceRoots]);

  useEffect(() => {
    if (workspaceRootsLoading) return;
    if (!accessToken || !gatewayUrl) {
      setWorkspaceDefaults(null);
      setWorkspaceDraftIds([]);
      setWorkspaceDefaultsError(null);
      setWorkspaceDefaultsLoading(false);
      return;
    }
    const requestId = workspaceDefaultsRequestRef.current + 1;
    workspaceDefaultsRequestRef.current = requestId;
    let cancelled = false;
    setWorkspaceDefaults(null);
    setWorkspaceDraftIds([]);
    setWorkspaceDefaultsError(null);
    setWorkspaceDefaultsLoading(true);
    void fetchMcpWorkspaceDefaultsFromGateway({
      gatewayUrl,
      token: accessToken,
      workspaceRoot: selectedWorkspaceRoot,
    })
      .then((parsed) => {
        if (cancelled || workspaceDefaultsRequestRef.current !== requestId) return;
        setWorkspaceDefaults(parsed);
        setWorkspaceDraftIds(parsed.serverIds);
      })
      .catch((e: unknown) => {
        if (cancelled || workspaceDefaultsRequestRef.current !== requestId) return;
        setWorkspaceDefaults(null);
        setWorkspaceDraftIds([]);
        setWorkspaceDefaultsFeedback(null);
        setWorkspaceDefaultsError(formatMcpWorkspaceDefaultsError(e));
      })
      .finally(() => {
        if (!cancelled && workspaceDefaultsRequestRef.current === requestId) {
          setWorkspaceDefaultsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    accessToken,
    gatewayUrl,
    selectedWorkspaceRoot,
    workspaceDefaultsReloadKey,
    workspaceRootsLoading,
  ]);

  const persist = useCallback(
    async (next: Record<string, unknown>[]): Promise<boolean> => {
      if (!accessToken || !gatewayUrl) {
        Alert.alert('错误', '请先登录并连接网关');
        return false;
      }
      setSaving(true);
      try {
        await saveMcpServersToGateway({ gatewayUrl, token: accessToken, servers: next });
        setServers(next);
        setRetryFeedback({});
        void loadStatuses();
        return true;
      } catch (e) {
        Alert.alert('保存失败', e instanceof Error ? e.message : '请稍后重试');
        return false;
      } finally {
        setSaving(false);
      }
    },
    [accessToken, gatewayUrl, loadStatuses],
  );

  function updateForm<K extends keyof McpServerFormValues>(key: K, value: McpServerFormValues[K]) {
    setFormValues((prev) => ({ ...prev, [key]: value }));
    if (formErrors.length > 0) {
      setFormErrors([]);
    }
  }

  function openAddForm() {
    setFormMode('add');
    setEditingOriginal(undefined);
    setFormValues({
      ...createEmptyMcpServerFormValues(),
      id: generateMcpServerId(servers),
    });
    setFormErrors([]);
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }

  function openEditForm(server: Record<string, unknown>) {
    if (saving) return;
    const summary = describeMcpServer(server);
    if (summary.protectedBuiltin) {
      Alert.alert(
        '内置端点只读',
        '该内置服务的端点由系统保护，不能编辑；可以在列表中切换启用状态，或删除用户覆盖配置。',
      );
      return;
    }
    setFormMode('edit');
    setEditingOriginal(server);
    setFormValues(createMcpServerFormValues(server));
    setFormErrors([]);
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }

  function closeForm() {
    setFormMode(null);
    setEditingOriginal(undefined);
    setFormValues(createEmptyMcpServerFormValues());
    setFormErrors([]);
  }

  async function saveForm() {
    if (!formMode) return;
    const editingId =
      editingOriginal && typeof editingOriginal['id'] === 'string'
        ? editingOriginal['id']
        : undefined;
    const validationErrors = validateMcpServerForm(formValues, {
      existingServers: servers,
      ...(editingId ? { editingId } : {}),
    });
    if (validationErrors.length > 0) {
      setFormErrors(validationErrors);
      return;
    }
    const record = buildMcpServerRecordFromForm(formValues, editingOriginal);
    const next =
      formMode === 'edit' && editingId
        ? servers.map((server) => (server['id'] === editingId ? record : server))
        : [...servers, record];
    const saved = await persist(next);
    if (!saved) return;
    closeForm();
  }

  function toggleServer(id: string, enabled: boolean) {
    void persist(setMcpServerEnabled(servers, id, enabled));
  }

  function selectWorkspaceRoot(root: string) {
    if (workspaceDefaultsSaving || workspaceDefaultsLoading) return;
    if (root === selectedWorkspaceRoot) return;
    setSelectedWorkspaceRoot(root);
    setWorkspaceDefaultsFeedback(null);
  }

  function retryWorkspaceDefaults() {
    setWorkspaceDefaultsFeedback(null);
    setWorkspaceDefaultsReloadKey((value) => value + 1);
  }

  function toggleWorkspaceDefaultServer(id: string) {
    if (workspaceDefaultsSaving || workspaceDefaultsLoading || !workspaceDefaults) return;
    setWorkspaceDraftIds((prev) => toggleMcpWorkspaceServerId(prev, id));
    setWorkspaceDefaultsFeedback(null);
  }

  async function saveWorkspaceDefaults() {
    if (workspaceDefaultsSaving) return;
    if (!accessToken || !gatewayUrl) {
      setWorkspaceDefaultsFeedback({ kind: 'fail', message: '请先登录并连接网关' });
      return;
    }
    const resolution = resolveMcpWorkspaceRoot({
      selectedRoot: selectedWorkspaceRoot,
      defaults: workspaceDefaults,
    });
    if (!resolution.canSave || !resolution.effectiveWorkspaceRoot) {
      setWorkspaceDefaultsFeedback({
        kind: 'fail',
        message: '缺少有效的工作区根目录，无法保存。请重新选择工作区或刷新。',
      });
      return;
    }
    setWorkspaceDefaultsSaving(true);
    setWorkspaceDefaultsFeedback(null);
    try {
      await saveMcpWorkspaceDefaultsToGateway({
        gatewayUrl,
        token: accessToken,
        workspaceRoot: resolution.effectiveWorkspaceRoot,
        serverIds: workspaceDraftIds,
      });
      setWorkspaceDefaultsFeedback({ kind: 'ok', message: '工作区默认 MCP 白名单已保存' });
      setWorkspaceDefaultsReloadKey((value) => value + 1);
    } catch (e) {
      const message = formatMcpWorkspaceDefaultsError(e);
      setWorkspaceDefaultsFeedback({ kind: 'fail', message: `保存失败：${message}` });
      Alert.alert('保存失败', message);
    } finally {
      setWorkspaceDefaultsSaving(false);
    }
  }

  function removeServer(server: Record<string, unknown>) {
    const summary = describeMcpServer(server);
    const message = summary.builtin
      ? '删除该用户覆盖配置后，将恢复内置默认行为。'
      : '删除后不可恢复。';
    Alert.alert('确认删除', `${summary.name}：${message}`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          void persist(servers.filter((item) => item['id'] !== summary.id));
        },
      },
    ]);
  }

  async function retryServer(server: Record<string, unknown>) {
    const summary = describeMcpServer(server);
    if (!accessToken || !gatewayUrl) {
      Alert.alert('错误', '请先登录并连接网关');
      return;
    }
    if (retryingId) return;
    setRetryingId(summary.id);
    setRetryFeedback((prev) => {
      if (!(summary.id in prev)) return prev;
      const next = { ...prev };
      delete next[summary.id];
      return next;
    });
    try {
      const result = await retryMcpServerOnGateway(gatewayUrl, accessToken, summary.id);
      const message = formatMcpRetryOutcome(result);
      setRetryFeedback((prev) => ({
        ...prev,
        [summary.id]: {
          kind: result.status === 'connected' ? 'ok' : 'fail',
          message,
        },
      }));

      let refreshed: McpServerStatusEntry[] | null = null;
      if (result.status === 'connected') {
        try {
          refreshed = await fetchMcpStatusFromGateway(gatewayUrl, accessToken);
          setStatusError(null);
        } catch {
          refreshed = null;
        }
      }
      setStatuses((prev) => {
        const base = refreshed ?? prev;
        if (result.status === 'connected') {
          const exists = base.some((entry) => entry.id === summary.id);
          if (exists) {
            return base.map((entry) =>
              entry.id === summary.id
                ? {
                    ...entry,
                    status: 'connected' as const,
                    toolCount: result.toolCount,
                    error: null,
                    enabled: true,
                  }
                : entry,
            );
          }
          return [
            ...base,
            {
              id: summary.id,
              name: summary.name,
              status: 'connected',
              enabled: true,
              builtin: summary.builtin,
              toolCount: result.toolCount,
              disabledTools: summary.disabledTools,
              error: null,
              type: summary.transport,
            },
          ];
        }
        return base.map((entry) => {
          if (entry.id !== summary.id) return entry;
          if (result.status === 'disabled') {
            return { ...entry, status: 'disabled' as const, enabled: false };
          }
          return {
            ...entry,
            status: 'error' as const,
            error: result.error ?? '连接失败',
          };
        });
      });

      if (result.status !== 'connected') {
        Alert.alert(result.status === 'disabled' ? '服务已禁用' : '重试失败', message);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : '重试连接失败';
      setRetryFeedback((prev) => ({
        ...prev,
        [summary.id]: { kind: 'fail', message: `重试失败：${message}` },
      }));
      setStatuses((prev) =>
        prev.map((entry) =>
          entry.id === summary.id ? { ...entry, status: 'error' as const, error: message } : entry,
        ),
      );
      Alert.alert('重试失败', message);
    } finally {
      setRetryingId(null);
    }
  }

  const serverSummaries = useMemo(() => servers.map(describeMcpServer), [servers]);
  const builtinSummaries = useMemo(
    () => toMcpBuiltinSummaries(builtinServers, servers),
    [builtinServers, servers],
  );
  const statusById = useMemo(() => {
    const map = new Map<string, McpServerStatusEntry>();
    for (const status of statuses) {
      map.set(status.id, status);
    }
    return map;
  }, [statuses]);

  const enabledCount = serverSummaries.filter((server) => server.enabled).length;
  const connectedCount = statuses.filter((status) => status.status === 'connected').length;
  const bottomInset = useBottomNavContentInset();
  const editingOAuthSummary =
    formMode === 'edit' && editingOriginal !== undefined
      ? describeMcpOAuthConfig(editingOriginal['oauth'])
      : null;
  const hasPreservedOAuth = editingOAuthSummary?.configured ?? false;
  const hasExistingOAuthSecret = editingOAuthSummary?.hasClientSecret ?? false;
  const workspaceServerOptions = useMemo(
    () => toMcpWorkspaceDefaultServerOptions(servers, builtinServers),
    [servers, builtinServers],
  );
  const workspaceRootSelection = useMemo(
    () =>
      resolveMcpWorkspaceRoot({
        selectedRoot: selectedWorkspaceRoot,
        defaults: workspaceDefaults,
      }),
    [selectedWorkspaceRoot, workspaceDefaults],
  );
  const workspaceDirty = useMemo(() => {
    if (!workspaceDefaults) return false;
    return !areMcpWorkspaceServerIdsEqual(workspaceDraftIds, workspaceDefaults.serverIds);
  }, [workspaceDraftIds, workspaceDefaults]);

  const renderWorkspaceDefaultsSection = () => {
    const canInteract =
      !workspaceRootsLoading && !workspaceDefaultsLoading && !workspaceDefaultsSaving;
    const effectiveRoot = workspaceRootSelection.effectiveWorkspaceRoot;
    const saveDisabled =
      !workspaceRootSelection.canSave ||
      !workspaceDirty ||
      workspaceDefaultsSaving ||
      workspaceDefaultsLoading;

    return (
      <View style={styles.workspaceCard}>
        <View style={styles.workspaceHeader}>
          <View style={styles.workspaceTitleRow}>
            <Ionicons name="layers-outline" size={16} color={colors.accent} />
            <Text style={styles.workspaceTitle}>工作区默认白名单</Text>
          </View>
          <Text style={styles.workspaceSubtitle}>
            仅决定本工作区下未显式绑定 MCP
            的会话默认能看到哪些服务器；不改变服务器本身的启用状态、凭据或连接池。
          </Text>
        </View>

        {workspaceRootsLoading ? (
          <View style={styles.workspaceLoadingRow}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.workspaceHint}>加载工作区根目录…</Text>
          </View>
        ) : workspaceRoots.length > 0 ? (
          <View style={styles.workspaceRootsWrap}>
            {workspaceRoots.map((root) => (
              <Chip
                key={root}
                label={formatWorkspaceRootLabel(root)}
                selected={selectedWorkspaceRoot === root}
                onPress={() => selectWorkspaceRoot(root)}
                disabled={!canInteract}
              />
            ))}
          </View>
        ) : (
          <View style={styles.workspaceRootsErrorRow}>
            <Text style={styles.workspaceHint}>
              {workspaceRootsError
                ? `工作区根目录加载失败：${workspaceRootsError}。将使用网关默认工作区。`
                : '未获取到工作区根目录，将使用网关默认工作区。'}
            </Text>
            {workspaceRootsError ? (
              <TouchableOpacity
                style={styles.statusRetryBtn}
                onPress={() => void loadWorkspaceRoots()}
                disabled={workspaceRootsLoading}
                accessibilityRole="button"
              >
                <Text style={styles.retryLinkText}>重试根目录</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        )}

        {!accessToken || !gatewayUrl ? (
          <Text style={styles.workspaceHint}>请先登录并连接网关后管理默认白名单。</Text>
        ) : workspaceDefaultsLoading ||
          (!workspaceDefaults && !workspaceDefaultsError && !workspaceRootsLoading) ? (
          <View style={styles.workspaceLoadingRow}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.workspaceHint}>加载默认白名单…</Text>
          </View>
        ) : workspaceDefaultsError ? (
          <View style={styles.statusErrorBox}>
            <Text style={styles.statusErrorText}>{workspaceDefaultsError}</Text>
            <TouchableOpacity
              style={styles.statusRetryBtn}
              onPress={retryWorkspaceDefaults}
              accessibilityRole="button"
            >
              <Text style={styles.retryLinkText}>重试</Text>
            </TouchableOpacity>
          </View>
        ) : workspaceDefaults ? (
          <>
            <View style={styles.workspaceRootInfo}>
              <Text style={styles.workspaceRootLabel} numberOfLines={2}>
                生效根目录：{effectiveRoot ?? '—'}
              </Text>
              {workspaceRootSelection.workspaceRootFallback ? (
                <Text style={styles.workspaceWarning}>
                  所选工作区不在网关允许列表内，已回退到网关默认根；保存将写入上方生效根目录。
                </Text>
              ) : workspaceRootSelection.usingGatewayDefaultRoot ? (
                <Text style={styles.workspaceHint}>未选择工作区，正在使用网关默认根目录。</Text>
              ) : null}
            </View>

            {workspaceServerOptions.length === 0 ? (
              <Text style={styles.workspaceHint}>暂无可配置的 MCP 服务器。</Text>
            ) : (
              <View style={styles.workspaceServerList}>
                {workspaceServerOptions.map((option) => {
                  const checked = workspaceDraftIds.includes(option.id);
                  return (
                    <View key={option.id} style={styles.workspaceServerRow}>
                      <View style={styles.workspaceServerInfo}>
                        <View style={styles.workspaceServerNameRow}>
                          <Text style={styles.workspaceServerName} numberOfLines={1}>
                            {option.name}
                          </Text>
                          {option.builtin ? (
                            <View style={styles.readonlyBadge}>
                              <Text style={styles.readonlyText}>内置</Text>
                            </View>
                          ) : null}
                          {!option.enabled ? (
                            <View style={styles.workspaceDisabledBadge}>
                              <Text style={styles.workspaceDisabledBadgeText}>未启用</Text>
                            </View>
                          ) : null}
                        </View>
                        <Text style={styles.workspaceServerId} numberOfLines={1}>
                          {option.id}
                          {!option.enabled ? ' · 已关闭的服务器勾选后仍不可见' : ''}
                        </Text>
                      </View>
                      <Switch
                        value={checked}
                        onValueChange={() => toggleWorkspaceDefaultServer(option.id)}
                        disabled={!canInteract || !effectiveRoot}
                        trackColor={{ true: colors.accent }}
                      />
                    </View>
                  );
                })}
              </View>
            )}

            {workspaceDefaultsFeedback ? (
              <Text
                style={[
                  styles.workspaceFeedback,
                  workspaceDefaultsFeedback.kind === 'ok'
                    ? styles.workspaceFeedbackOk
                    : styles.workspaceFeedbackFail,
                ]}
              >
                {workspaceDefaultsFeedback.message}
              </Text>
            ) : null}

            {!effectiveRoot ? (
              <Text style={styles.workspaceErrorText}>
                缺少有效的工作区根目录，无法保存。请重新选择工作区或刷新后重试。
              </Text>
            ) : null}

            <View style={styles.workspaceActionsRow}>
              <Text style={styles.workspaceDirtyHint}>
                {workspaceDirty
                  ? '有未保存的修改'
                  : `白名单中已有 ${workspaceDraftIds.length} 个服务器`}
              </Text>
              <TouchableOpacity
                style={[styles.workspaceSaveBtn, saveDisabled && styles.disabledBtn]}
                onPress={() => void saveWorkspaceDefaults()}
                disabled={saveDisabled}
                accessibilityRole="button"
              >
                {workspaceDefaultsSaving ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Text style={styles.workspaceSaveText}>保存默认白名单</Text>
                )}
              </TouchableOpacity>
            </View>
          </>
        ) : (
          <Text style={styles.workspaceHint}>暂无工作区默认配置。</Text>
        )}
      </View>
    );
  };

  const renderForm = () => {
    if (!formMode) return null;
    return (
      <View style={styles.addCard}>
        <Text style={styles.addTitle}>
          {formMode === 'edit' ? '编辑 MCP 服务' : '添加 MCP 服务'}
        </Text>
        <Text style={styles.formHint}>服务 ID：{formValues.id}</Text>
        <TextInput
          style={styles.input}
          placeholder="服务名称（必填）"
          placeholderTextColor={colors.textSubtle}
          value={formValues.name}
          onChangeText={(value) => updateForm('name', value)}
          editable={!saving}
        />
        <View style={styles.transportRow}>
          <TouchableOpacity
            style={[
              styles.transportOption,
              formValues.transport === 'sse' && styles.transportOptionActive,
            ]}
            onPress={() => updateForm('transport', 'sse')}
            disabled={saving}
            accessibilityRole="button"
          >
            <Text
              style={[
                styles.transportOptionText,
                formValues.transport === 'sse' && styles.transportOptionTextActive,
              ]}
            >
              SSE（远程 URL）
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[
              styles.transportOption,
              formValues.transport === 'stdio' && styles.transportOptionActive,
            ]}
            onPress={() => updateForm('transport', 'stdio')}
            disabled={saving}
            accessibilityRole="button"
          >
            <Text
              style={[
                styles.transportOptionText,
                formValues.transport === 'stdio' && styles.transportOptionTextActive,
              ]}
            >
              stdio（本地命令）
            </Text>
          </TouchableOpacity>
        </View>

        {formValues.transport === 'sse' ? (
          <>
            <TextInput
              style={styles.input}
              placeholder="服务 URL（启用时必填，如 https://example.com/mcp）"
              placeholderTextColor={colors.textSubtle}
              value={formValues.url}
              onChangeText={(value) => updateForm('url', value)}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              editable={!saving}
            />
            <TextInput
              style={[styles.input, styles.inputMultiline]}
              placeholder={'Headers（每行一个 key=value，可选）'}
              placeholderTextColor={colors.textSubtle}
              value={formValues.headers}
              onChangeText={(value) => updateForm('headers', value)}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
              textAlignVertical="top"
              editable={!saving}
            />
            <View style={styles.oauthSection}>
              <Text style={styles.oauthTitle}>OAuth 配置</Text>
              <Text style={styles.formHint}>
                仅 SSE 服务生效。关闭时会移除现有 OAuth 配置并保存为 oauth: false。
              </Text>
              <View style={styles.formSwitchRow}>
                <Text style={styles.formSwitchLabel}>启用 OAuth 配置</Text>
                <Switch
                  value={formValues.oauthEnabled}
                  onValueChange={(value) => updateForm('oauthEnabled', value)}
                  disabled={saving}
                  trackColor={{ true: colors.accent }}
                />
              </View>
              {formValues.oauthEnabled ? (
                <>
                  <TextInput
                    style={styles.input}
                    placeholder="OAuth clientId（可选）"
                    placeholderTextColor={colors.textSubtle}
                    value={formValues.oauthClientId}
                    onChangeText={(value) => updateForm('oauthClientId', value)}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!saving}
                  />
                  <TextInput
                    style={styles.input}
                    placeholder={
                      hasExistingOAuthSecret
                        ? 'Client Secret 已配置（留空保持不变）'
                        : 'Client Secret（可选）'
                    }
                    placeholderTextColor={colors.textSubtle}
                    value={formValues.oauthClientSecret}
                    onChangeText={(value) => {
                      updateForm('oauthClientSecret', value);
                      if (value.trim().length > 0 && formValues.oauthClearSecret) {
                        updateForm('oauthClearSecret', false);
                      }
                    }}
                    autoCapitalize="none"
                    autoCorrect={false}
                    secureTextEntry
                    editable={!saving}
                  />
                  {hasExistingOAuthSecret ? (
                    <>
                      <View style={styles.formSwitchRow}>
                        <Text style={styles.formSwitchLabel}>清除已保存的 Client Secret</Text>
                        <Switch
                          value={formValues.oauthClearSecret}
                          onValueChange={(value) => {
                            updateForm('oauthClearSecret', value);
                            if (value && formValues.oauthClientSecret.trim().length > 0) {
                              updateForm('oauthClientSecret', '');
                            }
                          }}
                          disabled={saving || formValues.oauthClientSecret.trim().length > 0}
                          trackColor={{ true: colors.accent }}
                        />
                      </View>
                      <Text style={styles.formHint}>
                        已保存的 Client Secret 不会回显；留空保持原值，填写新值将替换。
                      </Text>
                    </>
                  ) : (
                    <Text style={styles.formHint}>Client Secret 保存后不会回显。</Text>
                  )}
                  <TextInput
                    style={styles.input}
                    placeholder="OAuth scope（可选，如 read write）"
                    placeholderTextColor={colors.textSubtle}
                    value={formValues.oauthScope}
                    onChangeText={(value) => updateForm('oauthScope', value)}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!saving}
                  />
                  <TextInput
                    style={styles.input}
                    placeholder="OAuth redirectUri（可选，合法 URL）"
                    placeholderTextColor={colors.textSubtle}
                    value={formValues.oauthRedirectUri}
                    onChangeText={(value) => updateForm('oauthRedirectUri', value)}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    editable={!saving}
                  />
                </>
              ) : null}
            </View>
          </>
        ) : (
          <>
            <TextInput
              style={styles.input}
              placeholder="命令（启用时必填，如 npx）"
              placeholderTextColor={colors.textSubtle}
              value={formValues.command}
              onChangeText={(value) => updateForm('command', value)}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!saving}
            />
            <TextInput
              style={styles.input}
              placeholder="参数（空格分隔，支持引号，如 -y @scope/server /path）"
              placeholderTextColor={colors.textSubtle}
              value={formValues.args}
              onChangeText={(value) => updateForm('args', value)}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!saving}
            />
            <TextInput
              style={styles.input}
              placeholder="工作目录 cwd（可选）"
              placeholderTextColor={colors.textSubtle}
              value={formValues.cwd}
              onChangeText={(value) => updateForm('cwd', value)}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!saving}
            />
            <TextInput
              style={[styles.input, styles.inputMultiline]}
              placeholder={'环境变量（每行一个 key=value，可选）'}
              placeholderTextColor={colors.textSubtle}
              value={formValues.env}
              onChangeText={(value) => updateForm('env', value)}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
              textAlignVertical="top"
              editable={!saving}
            />
            {hasPreservedOAuth && formValues.oauthEnabled ? (
              <Text style={styles.formHint}>现有 OAuth 配置将原样保留（stdio 不使用 OAuth）。</Text>
            ) : null}
          </>
        )}

        <TextInput
          style={styles.input}
          placeholder="工具调用超时（毫秒，可选，1000–600000）"
          placeholderTextColor={colors.textSubtle}
          value={formValues.timeoutMs}
          onChangeText={(value) => updateForm('timeoutMs', value)}
          keyboardType="numeric"
          editable={!saving}
        />
        <TextInput
          style={styles.input}
          placeholder="禁用工具名（逗号或换行分隔，可选）"
          placeholderTextColor={colors.textSubtle}
          value={formValues.disabledTools}
          onChangeText={(value) => updateForm('disabledTools', value)}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!saving}
        />

        <View style={styles.formSwitchRow}>
          <Text style={styles.formSwitchLabel}>启用该服务</Text>
          <Switch
            value={formValues.enabled}
            onValueChange={(value) => updateForm('enabled', value)}
            disabled={saving}
            trackColor={{ true: colors.accent }}
          />
        </View>

        {formErrors.length > 0 ? (
          <View style={styles.formErrors}>
            {formErrors.map((message, index) => (
              <Text key={`${index}-${message}`} style={styles.formErrorText}>
                • {message}
              </Text>
            ))}
          </View>
        ) : null}

        <View style={styles.formActions}>
          <TouchableOpacity
            style={[styles.formCancelBtn, saving && styles.disabledBtn]}
            onPress={closeForm}
            disabled={saving}
            accessibilityRole="button"
          >
            <Text style={styles.formCancelText}>取消</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.formSaveBtn, saving && styles.disabledBtn]}
            onPress={() => void saveForm()}
            disabled={saving}
            accessibilityRole="button"
          >
            {saving ? (
              <ActivityIndicator color={colors.white} />
            ) : (
              <>
                <Ionicons name="checkmark" size={16} color={colors.white} />
                <Text style={styles.formSaveText}>{formMode === 'edit' ? '保存修改' : '添加'}</Text>
              </>
            )}
          </TouchableOpacity>
        </View>
      </View>
    );
  };

  const renderServerItem = (item: Record<string, unknown>) => {
    const summary = describeMcpServer(item);
    const statusEntry = statusById.get(summary.id);
    const feedback = retryFeedback[summary.id];
    const connectionStatus: McpConnectionStatus = !summary.enabled
      ? 'disabled'
      : statusEntry && statusEntry.status !== 'disabled'
        ? statusEntry.status
        : 'disconnected';
    const statusColor = MCP_STATUS_COLORS[connectionStatus];
    const isRetrying = retryingId === summary.id;
    const oauthSummary = describeMcpOAuthConfig(item['oauth']);

    return (
      <View style={styles.serverCard}>
        <View style={styles.serverTopRow}>
          <View style={styles.serverIconWrap}>
            <Ionicons
              name="cube-outline"
              size={18}
              color={summary.enabled ? colors.accent : colors.textSubtle}
            />
          </View>
          <View style={styles.serverInfo}>
            <Text style={styles.serverName}>{summary.name}</Text>
            <Text style={styles.serverUrl} numberOfLines={1}>
              {summary.endpoint}
            </Text>
            <View style={styles.metaRow}>
              <View style={styles.transportBadge}>
                <Text style={styles.transportBadgeText}>
                  {summary.transport === 'sse' ? 'SSE' : 'stdio'}
                </Text>
              </View>
              <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
              <Text style={[styles.statusLabel, { color: statusColor }]}>
                {MCP_STATUS_LABELS[connectionStatus]}
              </Text>
              {statusEntry && connectionStatus === 'connected' ? (
                <Text style={styles.metaText}>· {statusEntry.toolCount} 个工具</Text>
              ) : null}
              {summary.disabledTools.length > 0 ? (
                <Text style={styles.metaText}>· 禁用 {summary.disabledTools.length} 个工具</Text>
              ) : null}
              {summary.builtin ? (
                <View style={styles.overrideBadge}>
                  <Text style={styles.overrideBadgeText}>内置覆盖</Text>
                </View>
              ) : null}
            </View>
            {summary.timeoutMs !== null ? (
              <Text style={styles.serverMeta}>超时 {summary.timeoutMs}ms</Text>
            ) : null}
            {oauthSummary.configured ? (
              <Text style={styles.oauthMeta} numberOfLines={4}>
                {formatMcpOAuthSummary(oauthSummary)}
              </Text>
            ) : null}
            {statusEntry?.error && connectionStatus === 'error' ? (
              <Text style={styles.serverError} numberOfLines={2}>
                错误：{statusEntry.error}
              </Text>
            ) : null}
            {feedback ? (
              <Text
                style={[
                  styles.retryFeedback,
                  feedback.kind === 'ok' ? styles.retryFeedbackOk : styles.retryFeedbackFail,
                ]}
              >
                {feedback.message}
              </Text>
            ) : null}
          </View>
          <Switch
            value={summary.enabled}
            onValueChange={(enabled) => toggleServer(summary.id, enabled)}
            disabled={saving}
            trackColor={{ true: colors.accent }}
          />
        </View>
        <View style={styles.serverActions}>
          <TouchableOpacity
            onPress={() => void retryServer(item)}
            style={[
              styles.actionBtn,
              (!summary.enabled || saving || retryingId !== null) && styles.disabledBtn,
            ]}
            disabled={saving || !summary.enabled || retryingId !== null}
            accessibilityRole="button"
            accessibilityLabel="重试连接"
          >
            {isRetrying ? (
              <ActivityIndicator size="small" color={colors.accent} />
            ) : (
              <>
                <Ionicons
                  name="refresh-outline"
                  size={15}
                  color={summary.enabled ? colors.accent : colors.textSubtle}
                />
                <Text
                  style={[
                    styles.actionText,
                    { color: summary.enabled ? colors.accent : colors.textSubtle },
                  ]}
                >
                  重试
                </Text>
              </>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => openEditForm(item)}
            style={[styles.actionBtn, (saving || summary.protectedBuiltin) && styles.disabledBtn]}
            disabled={saving || summary.protectedBuiltin}
            accessibilityRole="button"
            accessibilityLabel={summary.protectedBuiltin ? '内置端点不可编辑' : '编辑服务'}
          >
            <Ionicons
              name={summary.protectedBuiltin ? 'lock-closed-outline' : 'create-outline'}
              size={15}
              color={summary.protectedBuiltin ? colors.textSubtle : colors.textDefault}
            />
            <Text
              style={[
                styles.actionText,
                { color: summary.protectedBuiltin ? colors.textSubtle : colors.textDefault },
              ]}
            >
              {summary.protectedBuiltin ? '只读' : '编辑'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => removeServer(item)}
            style={[styles.actionBtn, saving && styles.disabledBtn]}
            disabled={saving}
            accessibilityRole="button"
            accessibilityLabel="删除服务"
          >
            <Ionicons name="trash-outline" size={15} color={colors.danger} />
            <Text style={[styles.actionText, { color: colors.danger }]}>删除</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  };

  return (
    <Screen>
      <View style={styles.container}>
        <ScreenHeader
          title="MCP 服务管理"
          right={
            <TouchableOpacity
              onPress={() => {
                if (formMode) {
                  closeForm();
                } else {
                  openAddForm();
                }
              }}
              style={styles.addBtn}
              disabled={loading || saving || Boolean(error)}
              accessibilityRole="button"
              accessibilityLabel={formMode ? '关闭表单' : '添加 MCP 服务'}
            >
              <Ionicons
                name={formMode ? 'close' : 'add'}
                size={20}
                color={loading || error ? colors.textSubtle : colors.accent}
              />
            </TouchableOpacity>
          }
        />

        {/* Status bar */}
        <View style={styles.statusBar}>
          <Ionicons name="hardware-chip-outline" size={16} color={colors.aux} />
          <Text style={styles.statusText}>
            {enabledCount} / {servers.length} 个用户服务已启用
            {builtinSummaries.length > 0 ? ` · 内置 ${builtinSummaries.length} 个` : ''}
            {statuses.length > 0 ? ` · 已连接 ${connectedCount} 个` : ''}
          </Text>
        </View>

        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity
              style={styles.retryLink}
              onPress={() => {
                setLoading(true);
                void loadServers();
                void loadStatuses();
              }}
              accessibilityRole="button"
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
            ref={listRef}
            data={servers}
            keyExtractor={(server, index) => describeMcpServer(server).id || String(index)}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[styles.listContent, { paddingBottom: bottomInset + 24 }]}
            ListHeaderComponent={
              <View>
                {renderForm()}
                {statusError ? (
                  <View style={styles.statusErrorBox}>
                    <Text style={styles.statusErrorText}>状态加载失败：{statusError}</Text>
                    <TouchableOpacity
                      style={styles.statusRetryBtn}
                      onPress={() => void loadStatuses()}
                      disabled={statusLoading}
                      accessibilityRole="button"
                    >
                      {statusLoading ? (
                        <ActivityIndicator size="small" color={colors.accent} />
                      ) : (
                        <Text style={styles.retryLinkText}>重试状态</Text>
                      )}
                    </TouchableOpacity>
                  </View>
                ) : null}
                {renderWorkspaceDefaultsSection()}
                {servers.length > 0 ? (
                  <View style={styles.sectionHeaderRow}>
                    <Text style={styles.sectionTitle}>用户服务</Text>
                    <Text style={styles.sectionSubtitle}>
                      {statusLoading ? '状态刷新中…' : '支持 SSE / stdio'}
                    </Text>
                  </View>
                ) : null}
              </View>
            }
            ListEmptyComponent={
              <View style={styles.empty}>
                <Ionicons name="cube-outline" size={36} color={colors.textSubtle} />
                <Text style={styles.emptyText}>暂无自定义 MCP 服务</Text>
                <Text style={styles.emptySubtext}>点击右上角 + 添加第一个服务</Text>
              </View>
            }
            renderItem={({ item }) => renderServerItem(item)}
            ListFooterComponent={
              <View style={styles.builtinSection}>
                <View style={styles.sectionHeaderRow}>
                  <Text style={styles.sectionTitle}>内置服务</Text>
                  <View style={styles.readonlyBadge}>
                    <Ionicons name="lock-closed-outline" size={12} color={colors.textMuted} />
                    <Text style={styles.readonlyText}>只读</Text>
                  </View>
                </View>
                <Text style={styles.builtinHint}>
                  内置服务由网关提供，不能在此新增或编辑；如需启停已覆盖的内置服务，请在上方用户服务中管理。
                </Text>
                {builtinSummaries.length === 0 ? (
                  <Text style={styles.builtinEmpty}>暂无内置服务</Text>
                ) : (
                  builtinSummaries.map((builtin) => (
                    <View key={builtin.id} style={styles.builtinCard}>
                      <View
                        style={[
                          styles.statusDot,
                          {
                            backgroundColor: builtin.enabled ? colors.success : colors.textSubtle,
                          },
                        ]}
                      />
                      <View style={styles.builtinInfo}>
                        <Text style={styles.builtinName}>{builtin.name}</Text>
                        <Text style={styles.builtinMeta}>
                          {builtin.id} · {builtin.transport === 'sse' ? 'SSE' : 'stdio'} ·{' '}
                          {builtin.enabled ? '已启用' : '未启用'}
                          {builtin.required ? ' · 必需' : ''}
                          {builtin.overridden ? ' · 已被用户配置覆盖' : ''}
                        </Text>
                      </View>
                      <View style={styles.readonlyBadge}>
                        <Ionicons name="lock-closed-outline" size={12} color={colors.textMuted} />
                        <Text style={styles.readonlyText}>只读</Text>
                      </View>
                    </View>
                  ))
                )}
              </View>
            }
          />
        ) : null}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },

  addBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },

  statusBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 12,
    backgroundColor: colors.auxMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.auxBorder,
    padding: 10,
  },
  statusText: { ...textPresets.label, color: colors.aux, flex: 1 },

  errorBox: { marginHorizontal: 16, marginBottom: 12, gap: 8, alignItems: 'center' },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryLink: { paddingHorizontal: 12, paddingVertical: 6 },
  retryLinkText: { ...textPresets.label, color: colors.accent },

  statusErrorBox: {
    marginBottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    backgroundColor: colors.warningMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  statusErrorText: { ...textPresets.caption, color: colors.warning, flex: 1 },
  statusRetryBtn: { paddingHorizontal: 8, paddingVertical: 4 },

  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },

  addCard: {
    marginBottom: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    gap: 8,
  },
  addTitle: { ...textPresets.label, color: colors.textStrong },
  formHint: { ...textPresets.caption, color: colors.textMuted },
  input: {
    backgroundColor: colors.surface2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 10,
    color: colors.textStrong,
    fontSize: 14,
  },
  inputMultiline: {
    minHeight: 72,
    textAlignVertical: 'top',
  },
  transportRow: { flexDirection: 'row', gap: 8 },
  transportOption: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  transportOptionActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accentMuted,
  },
  transportOptionText: { ...textPresets.caption, color: colors.textMuted },
  transportOptionTextActive: { color: colors.accent, fontWeight: '600' },
  formSwitchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
  formSwitchLabel: { ...textPresets.body, color: colors.textStrong },
  oauthSection: {
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: colors.lineSubtle,
    paddingTop: 8,
  },
  oauthTitle: { ...textPresets.label, color: colors.textStrong },
  oauthMeta: { ...textPresets.caption, color: colors.aux, lineHeight: 17 },
  formErrors: {
    backgroundColor: colors.dangerMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    padding: 8,
    gap: 4,
  },
  formErrorText: { ...textPresets.caption, color: colors.danger },
  formActions: { flexDirection: 'row', gap: 8, marginTop: 4 },
  formCancelBtn: {
    flex: 1,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  formCancelText: { ...textPresets.body, color: colors.textDefault },
  formSaveBtn: {
    flex: 2,
    flexDirection: 'row',
    gap: 6,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.md,
    backgroundColor: colors.accent,
  },
  formSaveText: { ...textPresets.body, color: colors.white, fontWeight: '600' },

  disabledBtn: { opacity: 0.5 },

  listContent: { paddingHorizontal: 16, gap: 8 },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  sectionTitle: { ...textPresets.label, color: colors.textStrong },
  sectionSubtitle: { ...textPresets.caption, color: colors.textMuted },

  empty: { alignItems: 'center', paddingVertical: 40, gap: 8 },
  emptyText: { ...textPresets.subheading, color: colors.textStrong },
  emptySubtext: { ...textPresets.body, color: colors.textMuted },

  serverCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    gap: 10,
  },
  serverTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  serverIconWrap: {
    width: 36,
    height: 36,
    borderRadius: radii.md,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  serverInfo: { flex: 1, gap: 3 },
  serverName: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  serverUrl: { ...textPresets.caption, color: colors.textMuted },
  serverMeta: { ...textPresets.caption, color: colors.textMuted },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 2,
  },
  transportBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radii.sm,
    backgroundColor: colors.auxMuted,
    borderWidth: 1,
    borderColor: colors.auxBorder,
  },
  transportBadgeText: { ...textPresets.caption, color: colors.aux, fontSize: 10 },
  statusDot: { width: 7, height: 7, borderRadius: radii.pill },
  statusLabel: { ...textPresets.caption, fontWeight: '600' },
  metaText: { ...textPresets.caption, color: colors.textMuted },
  overrideBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radii.sm,
    backgroundColor: colors.contrastMuted,
    borderWidth: 1,
    borderColor: colors.contrastBorder,
  },
  overrideBadgeText: { ...textPresets.caption, color: colors.contrast, fontSize: 10 },
  serverError: { ...textPresets.caption, color: colors.danger },
  retryFeedback: { ...textPresets.caption },
  retryFeedbackOk: { color: colors.success },
  retryFeedbackFail: { color: colors.danger },

  serverActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: colors.lineSubtle,
    paddingTop: 8,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
    minWidth: 58,
    minHeight: 30,
  },
  actionText: { ...textPresets.caption, fontWeight: '600' },

  builtinSection: { marginTop: 16, gap: 8 },
  builtinHint: { ...textPresets.caption, color: colors.textMuted },
  builtinEmpty: { ...textPresets.caption, color: colors.textSubtle },
  builtinCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 10,
  },
  builtinInfo: { flex: 1, gap: 2 },
  builtinName: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  builtinMeta: { ...textPresets.caption, color: colors.textMuted },
  readonlyBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: radii.sm,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  readonlyText: { ...textPresets.caption, color: colors.textMuted, fontSize: 10 },

  workspaceCard: {
    marginBottom: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    gap: 10,
  },
  workspaceHeader: { gap: 4 },
  workspaceTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  workspaceTitle: { ...textPresets.label, color: colors.textStrong },
  workspaceSubtitle: { ...textPresets.caption, color: colors.textMuted, lineHeight: 17 },
  workspaceRootsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  workspaceRootsErrorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  workspaceLoadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  workspaceHint: { ...textPresets.caption, color: colors.textMuted, flexShrink: 1 },
  workspaceWarning: { ...textPresets.caption, color: colors.warning },
  workspaceErrorText: { ...textPresets.caption, color: colors.danger },
  workspaceRootInfo: { gap: 2 },
  workspaceRootLabel: { ...textPresets.caption, color: colors.textDefault },
  workspaceServerList: { gap: 6 },
  workspaceServerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.surface2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  workspaceServerInfo: { flex: 1, gap: 2 },
  workspaceServerNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  workspaceServerName: {
    ...textPresets.body,
    color: colors.textStrong,
    fontWeight: '600',
    flexShrink: 1,
  },
  workspaceServerId: { ...textPresets.caption, color: colors.textMuted },
  workspaceDisabledBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radii.sm,
    backgroundColor: colors.warningMuted,
    borderWidth: 1,
    borderColor: colors.warningBorder,
  },
  workspaceDisabledBadgeText: { ...textPresets.caption, color: colors.warning, fontSize: 10 },
  workspaceFeedback: { ...textPresets.caption },
  workspaceFeedbackOk: { color: colors.success },
  workspaceFeedbackFail: { color: colors.danger },
  workspaceActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  workspaceDirtyHint: { ...textPresets.caption, color: colors.textMuted, flex: 1 },
  workspaceSaveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 120,
    height: 36,
    paddingHorizontal: 12,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
  },
  workspaceSaveText: { ...textPresets.caption, color: colors.white, fontWeight: '600' },
});
