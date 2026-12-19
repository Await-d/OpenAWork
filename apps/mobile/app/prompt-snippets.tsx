import { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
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
import {
  createPromptSnippetsClient,
  type PromptSnippet,
  type PromptSnippetGroup,
  type PromptSnippetVersion,
} from '@openAwork/web-client';
import { useAuthStore } from '../src/store/auth';
import {
  buildCreateGroupInput,
  buildCreateSnippetInput,
  buildDeleteGroupConfirmMessage,
  buildDeleteSnippetConfirmMessage,
  buildGroupNameMap,
  buildRestoreVersionConfirmMessage,
  buildUpdateGroupInput,
  buildUpdateSnippetInput,
  countSnippetsByGroup,
  describeVersionSource,
  filterSnippets,
  formatContentPreview,
  formatLocalDateTime,
  formatSnippetUpdatedAt,
  formatVersionLabel,
  MAX_GROUP_NAME_LENGTH,
  MAX_SNIPPET_TITLE_LENGTH,
  sortGroups,
  sortSnippets,
  sortVersionsDescending,
  UNKNOWN_GROUP_NAME,
  validateGroupName,
  validateSnippetDraft,
  type SnippetDraftErrors,
} from '../src/prompts/prompt-snippets';
import { Screen } from '../src/components/Screen';
import {
  Chip,
  HintCard,
  PrimaryButton,
  ScreenHeader,
  SecondaryButton,
  SectionLabel,
  StatusBadge,
  SurfaceCard,
  type StatusBadgeTone,
} from '../src/components/ui';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';

interface GroupModalState {
  group: PromptSnippetGroup | null;
}

interface SnippetModalState {
  snippet: PromptSnippet | null;
}

function versionSourceTone(source: PromptSnippetVersion['source']): StatusBadgeTone {
  if (source === 'restored') return 'warning';
  if (source === 'updated') return 'done';
  return 'muted';
}

export default function PromptSnippetsScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();

  const [groups, setGroups] = useState<PromptSnippetGroup[]>([]);
  const [snippets, setSnippets] = useState<PromptSnippet[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  // ── 分组表单 ──
  const [groupModal, setGroupModal] = useState<GroupModalState | null>(null);
  const [groupName, setGroupName] = useState('');
  const [groupFormError, setGroupFormError] = useState<string | null>(null);
  const [groupSaving, setGroupSaving] = useState(false);
  const [busyGroupId, setBusyGroupId] = useState<string | null>(null);

  // ── 提示词表单 ──
  const [snippetModal, setSnippetModal] = useState<SnippetModalState | null>(null);
  const [snippetTitle, setSnippetTitle] = useState('');
  const [snippetContent, setSnippetContent] = useState('');
  const [snippetGroupId, setSnippetGroupId] = useState('');
  const [snippetFormErrors, setSnippetFormErrors] = useState<SnippetDraftErrors>({});
  const [snippetFormError, setSnippetFormError] = useState<string | null>(null);
  const [snippetSaving, setSnippetSaving] = useState(false);
  const [busySnippetId, setBusySnippetId] = useState<string | null>(null);

  // ── 版本历史 ──
  const [versionTarget, setVersionTarget] = useState<PromptSnippet | null>(null);
  const [versions, setVersions] = useState<PromptSnippetVersion[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
  const versionRequestIdRef = useRef(0);

  const sortedGroups = useMemo(() => sortGroups(groups), [groups]);
  const sortedSnippets = useMemo(() => sortSnippets(snippets), [snippets]);
  const visibleSnippets = useMemo(
    () =>
      filterSnippets(sortedSnippets, {
        groupId: activeGroupId,
        query,
        groups: sortedGroups,
      }),
    [sortedSnippets, activeGroupId, query, sortedGroups],
  );
  const groupNames = useMemo(() => buildGroupNameMap(sortedGroups), [sortedGroups]);
  const loadedGroupCounts = useMemo(() => countSnippetsByGroup(snippets), [snippets]);

  const loadAll = useCallback(
    async (groupId: string | null, signal?: AbortSignal) => {
      if (!accessToken || !gatewayUrl) {
        setError('请先登录并连接网关');
        setLoading(false);
        setRefreshing(false);
        return;
      }
      const requestId = ++requestIdRef.current;
      setLoading(true);
      try {
        const client = createPromptSnippetsClient(gatewayUrl);
        const [nextGroups, nextSnippets] = await Promise.all([
          client.listGroups(accessToken, signal ? { signal } : undefined),
          client.listSnippets(accessToken, {
            ...(groupId ? { groupId } : {}),
            ...(signal ? { signal } : {}),
          }),
        ]);
        if (requestId !== requestIdRef.current) return;
        setGroups(nextGroups);
        setSnippets(nextSnippets);
        setError(null);
      } catch (cause) {
        if (requestId !== requestIdRef.current) return;
        if (cause instanceof Error && cause.name === 'AbortError') return;
        setError(cause instanceof Error ? cause.message : '加载提示词片段失败');
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [accessToken, gatewayUrl],
  );

  useFocusEffect(
    useCallback(() => {
      const controller = new AbortController();
      void loadAll(activeGroupId, controller.signal);
      return () => controller.abort();
    }, [loadAll, activeGroupId]),
  );

  async function handleRefresh() {
    setRefreshing(true);
    await loadAll(activeGroupId);
  }

  function handleSelectGroup(nextGroupId: string | null) {
    if (nextGroupId === activeGroupId) return;
    setSnippets([]);
    setError(null);
    setLoading(true);
    setActiveGroupId(nextGroupId);
  }

  // ─── Groups ───────────────────────────────────────────────────────────────

  function openCreateGroup() {
    setGroupName('');
    setGroupFormError(null);
    setGroupModal({ group: null });
  }

  function openEditGroup(group: PromptSnippetGroup) {
    setGroupName(group.name);
    setGroupFormError(null);
    setGroupModal({ group });
  }

  function closeGroupModal() {
    if (groupSaving) return;
    setGroupModal(null);
    setGroupFormError(null);
  }

  async function handleSaveGroup() {
    if (!accessToken || !gatewayUrl) {
      setGroupFormError('请先登录并连接网关');
      return;
    }
    const validation = validateGroupName(groupName);
    if (!validation.ok) {
      setGroupFormError(validation.error);
      return;
    }
    setGroupSaving(true);
    setGroupFormError(null);
    try {
      const client = createPromptSnippetsClient(gatewayUrl);
      if (groupModal?.group) {
        await client.updateGroup(
          accessToken,
          groupModal.group.id,
          buildUpdateGroupInput(validation.name),
        );
      } else {
        await client.createGroup(accessToken, buildCreateGroupInput(validation.name));
      }
      setGroupModal(null);
      await loadAll(activeGroupId);
    } catch (cause) {
      setGroupFormError(cause instanceof Error ? cause.message : '保存分组失败，请稍后重试');
    } finally {
      setGroupSaving(false);
    }
  }

  function confirmDeleteGroup(group: PromptSnippetGroup) {
    const snippetCount =
      activeGroupId === null
        ? (loadedGroupCounts.get(group.id) ?? 0)
        : activeGroupId === group.id
          ? snippets.length
          : undefined;
    Alert.alert('删除分组', buildDeleteGroupConfirmMessage(group.name, snippetCount), [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          void handleDeleteGroup(group);
        },
      },
    ]);
  }

  async function handleDeleteGroup(group: PromptSnippetGroup) {
    if (!accessToken || !gatewayUrl) return;
    setBusyGroupId(group.id);
    try {
      await createPromptSnippetsClient(gatewayUrl).deleteGroup(accessToken, group.id);
      if (activeGroupId === group.id) {
        setSnippets([]);
        setLoading(true);
        setActiveGroupId(null);
      } else {
        await loadAll(activeGroupId);
      }
    } catch (cause) {
      Alert.alert('删除失败', cause instanceof Error ? cause.message : '请稍后重试');
    } finally {
      setBusyGroupId(null);
    }
  }

  // ─── Snippets ─────────────────────────────────────────────────────────────

  function openCreateSnippet() {
    if (sortedGroups.length === 0) {
      Alert.alert('请先创建分组', '提示词必须归属于某个分组。先创建一个分组再添加提示词。', [
        { text: '取消', style: 'cancel' },
        { text: '新建分组', onPress: openCreateGroup },
      ]);
      return;
    }
    setSnippetTitle('');
    setSnippetContent('');
    setSnippetGroupId(activeGroupId ?? sortedGroups[0]?.id ?? '');
    setSnippetFormErrors({});
    setSnippetFormError(null);
    setSnippetModal({ snippet: null });
  }

  function openEditSnippet(snippet: PromptSnippet) {
    setSnippetTitle(snippet.title);
    setSnippetContent(snippet.content);
    setSnippetGroupId(snippet.groupId);
    setSnippetFormErrors({});
    setSnippetFormError(null);
    setSnippetModal({ snippet });
  }

  function closeSnippetModal() {
    if (snippetSaving) return;
    setSnippetModal(null);
    setSnippetFormErrors({});
    setSnippetFormError(null);
  }

  async function handleSaveSnippet() {
    if (!accessToken || !gatewayUrl) {
      setSnippetFormError('请先登录并连接网关');
      return;
    }
    const validation = validateSnippetDraft(
      { title: snippetTitle, content: snippetContent, groupId: snippetGroupId },
      sortedGroups,
    );
    if (!validation.ok) {
      setSnippetFormErrors(validation.errors);
      return;
    }
    setSnippetSaving(true);
    setSnippetFormErrors({});
    setSnippetFormError(null);
    try {
      const client = createPromptSnippetsClient(gatewayUrl);
      if (snippetModal?.snippet) {
        await client.updateSnippet(
          accessToken,
          snippetModal.snippet.id,
          buildUpdateSnippetInput(validation.value),
        );
      } else {
        await client.createSnippet(accessToken, buildCreateSnippetInput(validation.value));
      }
      const savedGroupId = validation.value.groupId;
      setSnippetModal(null);
      if (activeGroupId !== null && activeGroupId !== savedGroupId) {
        setSnippets([]);
        setLoading(true);
        setActiveGroupId(savedGroupId);
      } else {
        await loadAll(activeGroupId);
      }
    } catch (cause) {
      setSnippetFormError(cause instanceof Error ? cause.message : '保存提示词失败，请稍后重试');
    } finally {
      setSnippetSaving(false);
    }
  }

  function confirmDeleteSnippet(snippet: PromptSnippet) {
    Alert.alert('删除提示词', buildDeleteSnippetConfirmMessage(snippet.title), [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          void handleDeleteSnippet(snippet);
        },
      },
    ]);
  }

  async function handleDeleteSnippet(snippet: PromptSnippet) {
    if (!accessToken || !gatewayUrl) return;
    setBusySnippetId(snippet.id);
    try {
      await createPromptSnippetsClient(gatewayUrl).deleteSnippet(accessToken, snippet.id);
      if (versionTarget?.id === snippet.id) {
        closeVersions();
      }
      await loadAll(activeGroupId);
    } catch (cause) {
      Alert.alert('删除失败', cause instanceof Error ? cause.message : '请稍后重试');
    } finally {
      setBusySnippetId(null);
    }
  }

  // ─── Versions ─────────────────────────────────────────────────────────────

  const loadVersions = useCallback(
    async (snippetId: string, signal?: AbortSignal) => {
      if (!accessToken || !gatewayUrl) {
        setVersionsError('请先登录并连接网关');
        setVersionsLoading(false);
        return;
      }
      const requestId = ++versionRequestIdRef.current;
      setVersionsLoading(true);
      setVersionsError(null);
      try {
        const list = await createPromptSnippetsClient(gatewayUrl).listSnippetVersions(
          accessToken,
          snippetId,
          signal ? { signal } : undefined,
        );
        if (requestId !== versionRequestIdRef.current) return;
        setVersions(sortVersionsDescending(list));
      } catch (cause) {
        if (requestId !== versionRequestIdRef.current) return;
        if (cause instanceof Error && cause.name === 'AbortError') return;
        setVersionsError(cause instanceof Error ? cause.message : '读取版本历史失败');
      } finally {
        if (requestId === versionRequestIdRef.current) setVersionsLoading(false);
      }
    },
    [accessToken, gatewayUrl],
  );

  function handleOpenVersions(snippet: PromptSnippet) {
    setVersionTarget(snippet);
    setVersions([]);
    setVersionsError(null);
    setVersionsLoading(true);
    void loadVersions(snippet.id);
  }

  function closeVersions() {
    versionRequestIdRef.current += 1;
    setVersionTarget(null);
    setVersions([]);
    setVersionsLoading(false);
    setVersionsError(null);
    setRestoringVersion(null);
  }

  function confirmRestoreVersion(version: PromptSnippetVersion) {
    const target = versionTarget;
    if (!target || !accessToken || !gatewayUrl) return;
    Alert.alert('恢复版本', buildRestoreVersionConfirmMessage(target.title, version.version), [
      { text: '取消', style: 'cancel' },
      {
        text: '恢复',
        onPress: () => {
          void handleRestoreVersion(target, version);
        },
      },
    ]);
  }

  async function handleRestoreVersion(target: PromptSnippet, version: PromptSnippetVersion) {
    if (!accessToken || !gatewayUrl) return;
    setRestoringVersion(version.version);
    try {
      const restored = await createPromptSnippetsClient(gatewayUrl).restoreSnippetVersion(
        accessToken,
        target.id,
        version.version,
      );
      setVersionTarget(restored);
      await Promise.all([loadVersions(restored.id), loadAll(activeGroupId)]);
      Alert.alert(
        '已恢复',
        `已将「${restored.title}」恢复到 ${formatVersionLabel(version.version)}。`,
      );
    } catch (cause) {
      Alert.alert('恢复失败', cause instanceof Error ? cause.message : '请稍后重试');
    } finally {
      setRestoringVersion(null);
    }
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader
        title="提示词片段"
        right={
          <View style={styles.headerActions}>
            <TouchableOpacity
              style={styles.headerAction}
              onPress={openCreateSnippet}
              accessibilityRole="button"
              accessibilityLabel="新建提示词"
            >
              <Ionicons name="add-circle-outline" size={22} color={colors.accent} />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.headerAction}
              onPress={() => {
                void handleRefresh();
              }}
              accessibilityRole="button"
              accessibilityLabel="刷新提示词片段"
            >
              <Ionicons name="refresh-outline" size={20} color={colors.accent} />
            </TouchableOpacity>
          </View>
        }
      />

      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void handleRefresh();
            }}
            tintColor={colors.accent}
          />
        }
      >
        <Text style={styles.summaryText}>
          {loading
            ? '正在读取提示词片段…'
            : `提示词 · ${visibleSnippets.length} 个 · ${
                activeGroupId ? (groupNames.get(activeGroupId) ?? UNKNOWN_GROUP_NAME) : '全部分组'
              }${query.trim() ? ` · 搜索「${query.trim()}」` : ''}`}
        </Text>

        <View style={styles.searchBox}>
          <Ionicons name="search-outline" size={16} color={colors.textMuted} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="搜索标题、内容或分组"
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

        {sortedGroups.length > 0 ? (
          <View style={styles.chipRow}>
            <Chip
              label="全部"
              tone="accent"
              selected={activeGroupId === null}
              onPress={() => handleSelectGroup(null)}
            />
            {sortedGroups.map((group) => (
              <Chip
                key={group.id}
                label={group.name}
                tone="accent"
                selected={activeGroupId === group.id}
                onPress={() => handleSelectGroup(group.id)}
              />
            ))}
          </View>
        ) : null}

        {error ? (
          <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
            <Text style={styles.errorTitle}>提示词片段读取失败</Text>
            <Text style={styles.errorText}>{error}</Text>
            <SecondaryButton
              label="重试"
              onPress={() => {
                void loadAll(activeGroupId);
              }}
            />
          </SurfaceCard>
        ) : null}

        {loading && visibleSnippets.length === 0 ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>正在加载提示词…</Text>
          </View>
        ) : null}

        {!loading && !error && visibleSnippets.length === 0 ? (
          <HintCard
            icon="document-text-outline"
            text={
              sortedGroups.length === 0
                ? '还没有分组。先在下方创建分组，再添加提示词。'
                : query.trim().length > 0
                  ? '没有匹配的提示词，试试其他关键词。'
                  : activeGroupId
                    ? '当前分组暂无提示词，点击右上角 + 新建。'
                    : '还没有提示词，点击右上角 + 新建。'
            }
          />
        ) : null}

        <SectionLabel
          title="提示词"
          inset={false}
          action={
            <TouchableOpacity
              style={styles.addSnippetBtn}
              onPress={openCreateSnippet}
              accessibilityRole="button"
              accessibilityLabel="新建提示词"
              activeOpacity={0.75}
            >
              <Ionicons name="add" size={14} color={colors.accent} />
              <Text style={styles.addSnippetText}>新建</Text>
            </TouchableOpacity>
          }
        />

        {visibleSnippets.length > 0 ? (
          <SurfaceCard variant="default" radius="lg" padding={0} style={styles.listCard}>
            {visibleSnippets.map((snippet, index) => {
              const busy = busySnippetId === snippet.id;
              return (
                <View key={snippet.id}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <View style={styles.snippetItem}>
                    <View style={styles.snippetTitleWrap}>
                      <Text style={styles.snippetTitle} numberOfLines={2}>
                        {snippet.title}
                      </Text>
                      <Text style={styles.snippetMeta} numberOfLines={1}>
                        {groupNames.get(snippet.groupId) ?? UNKNOWN_GROUP_NAME} ·{' '}
                        {formatSnippetUpdatedAt(snippet.updatedAt)}
                      </Text>
                    </View>
                    <Text style={styles.snippetPreview} numberOfLines={3}>
                      {formatContentPreview(snippet.content)}
                    </Text>
                    <View style={styles.itemActions}>
                      <TouchableOpacity
                        style={[styles.ghostBtn, busy && styles.disabledBtn]}
                        onPress={() => openEditSnippet(snippet)}
                        disabled={busy}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                      >
                        <Text style={styles.ghostBtnText}>编辑</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.ghostBtn, busy && styles.disabledBtn]}
                        onPress={() => handleOpenVersions(snippet)}
                        disabled={busy}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                      >
                        <Text style={styles.ghostBtnText}>版本历史</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.ghostBtnDanger, busy && styles.disabledBtn]}
                        onPress={() => confirmDeleteSnippet(snippet)}
                        disabled={busy}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                      >
                        {busy ? (
                          <ActivityIndicator size="small" color={colors.danger} />
                        ) : (
                          <Text style={styles.ghostBtnDangerText}>删除</Text>
                        )}
                      </TouchableOpacity>
                    </View>
                  </View>
                </View>
              );
            })}
          </SurfaceCard>
        ) : null}

        <SectionLabel
          title="分组管理"
          inset={false}
          action={
            <TouchableOpacity
              style={styles.addSnippetBtn}
              onPress={openCreateGroup}
              accessibilityRole="button"
              accessibilityLabel="新建分组"
              activeOpacity={0.75}
            >
              <Ionicons name="add" size={14} color={colors.accent} />
              <Text style={styles.addSnippetText}>新建分组</Text>
            </TouchableOpacity>
          }
        />

        {sortedGroups.length === 0 ? (
          <HintCard
            icon="folder-open-outline"
            text="还没有分组。创建分组后即可按分组整理提示词。"
          />
        ) : (
          <SurfaceCard variant="default" radius="lg" padding={0} style={styles.listCard}>
            {sortedGroups.map((group, index) => {
              const busy = busyGroupId === group.id;
              const active = activeGroupId === group.id;
              return (
                <View key={group.id}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <View style={styles.groupRow}>
                    <TouchableOpacity
                      style={styles.groupSelect}
                      onPress={() => handleSelectGroup(group.id)}
                      activeOpacity={0.7}
                      accessibilityRole="button"
                      accessibilityLabel={`筛选分组 ${group.name}`}
                    >
                      <Ionicons
                        name={active ? 'folder-open-outline' : 'folder-outline'}
                        size={18}
                        color={active ? colors.accent : colors.textMuted}
                      />
                      <View style={styles.groupTextWrap}>
                        <Text
                          style={[styles.groupName, active && styles.groupNameActive]}
                          numberOfLines={1}
                        >
                          {group.name}
                        </Text>
                        <Text style={styles.groupMeta} numberOfLines={1}>
                          {active
                            ? '当前筛选'
                            : activeGroupId === null
                              ? `包含 ${loadedGroupCounts.get(group.id) ?? 0} 个提示词`
                              : '点击筛选该分组'}
                        </Text>
                      </View>
                    </TouchableOpacity>
                    <View style={styles.groupActions}>
                      <TouchableOpacity
                        style={[styles.ghostBtn, busy && styles.disabledBtn]}
                        onPress={() => openEditGroup(group)}
                        disabled={busy}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                      >
                        <Text style={styles.ghostBtnText}>重命名</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.ghostBtnDanger, busy && styles.disabledBtn]}
                        onPress={() => confirmDeleteGroup(group)}
                        disabled={busy}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                      >
                        {busy ? (
                          <ActivityIndicator size="small" color={colors.danger} />
                        ) : (
                          <Text style={styles.ghostBtnDangerText}>删除</Text>
                        )}
                      </TouchableOpacity>
                    </View>
                  </View>
                </View>
              );
            })}
          </SurfaceCard>
        )}
      </ScrollView>

      {/* 分组表单 */}
      <Modal
        visible={groupModal !== null}
        transparent
        animationType="slide"
        onRequestClose={closeGroupModal}
      >
        <KeyboardAvoidingView
          style={styles.modalRoot}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <TouchableWithoutFeedback onPress={closeGroupModal}>
            <View style={styles.modalOverlay} />
          </TouchableWithoutFeedback>
          <View style={styles.sheet}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <Text style={styles.sheetTitle}>{groupModal?.group ? '重命名分组' : '新建分组'}</Text>
              <TouchableOpacity
                style={styles.closeBtn}
                onPress={closeGroupModal}
                disabled={groupSaving}
                accessibilityRole="button"
                accessibilityLabel="关闭分组表单"
              >
                <Ionicons name="close" size={20} color={colors.textMuted} />
              </TouchableOpacity>
            </View>
            <ScrollView
              style={styles.sheetScroll}
              contentContainerStyle={styles.sheetContent}
              keyboardShouldPersistTaps="handled"
            >
              <Text style={styles.fieldLabel}>分组名称</Text>
              <TextInput
                style={styles.input}
                value={groupName}
                onChangeText={(value) => {
                  setGroupName(value);
                  if (groupFormError) setGroupFormError(null);
                }}
                placeholder="例如：代码审查"
                placeholderTextColor={colors.textSubtle}
                maxLength={MAX_GROUP_NAME_LENGTH}
                returnKeyType="done"
                onSubmitEditing={() => {
                  void handleSaveGroup();
                }}
              />
              {groupFormError ? <Text style={styles.formError}>{groupFormError}</Text> : null}
              <PrimaryButton
                label={groupSaving ? '保存中…' : '保存分组'}
                loading={groupSaving}
                onPress={() => {
                  void handleSaveGroup();
                }}
                style={styles.sheetSubmit}
              />
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* 提示词表单 */}
      <Modal
        visible={snippetModal !== null}
        transparent
        animationType="slide"
        onRequestClose={closeSnippetModal}
      >
        <KeyboardAvoidingView
          style={styles.modalRoot}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <TouchableWithoutFeedback onPress={closeSnippetModal}>
            <View style={styles.modalOverlay} />
          </TouchableWithoutFeedback>
          <View style={[styles.sheet, styles.snippetSheet]}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <Text style={styles.sheetTitle}>
                {snippetModal?.snippet ? '编辑提示词' : '新建提示词'}
              </Text>
              <TouchableOpacity
                style={styles.closeBtn}
                onPress={closeSnippetModal}
                disabled={snippetSaving}
                accessibilityRole="button"
                accessibilityLabel="关闭提示词表单"
              >
                <Ionicons name="close" size={20} color={colors.textMuted} />
              </TouchableOpacity>
            </View>
            <ScrollView
              style={styles.sheetScroll}
              contentContainerStyle={styles.sheetContent}
              keyboardShouldPersistTaps="handled"
            >
              <Text style={styles.fieldLabel}>标题</Text>
              <TextInput
                style={styles.input}
                value={snippetTitle}
                onChangeText={(value) => {
                  setSnippetTitle(value);
                  setSnippetFormError(null);
                  if (snippetFormErrors.title) {
                    setSnippetFormErrors((previous) => ({ ...previous, title: undefined }));
                  }
                }}
                placeholder="例如：代码审查清单"
                placeholderTextColor={colors.textSubtle}
                maxLength={MAX_SNIPPET_TITLE_LENGTH}
                returnKeyType="next"
              />
              {snippetFormErrors.title ? (
                <Text style={styles.formError}>{snippetFormErrors.title}</Text>
              ) : null}

              <Text style={styles.fieldLabel}>分组</Text>
              <View style={styles.formChipRow}>
                {sortedGroups.map((group) => (
                  <Chip
                    key={group.id}
                    label={group.name}
                    tone="accent"
                    selected={snippetGroupId === group.id}
                    onPress={() => {
                      setSnippetGroupId(group.id);
                      setSnippetFormError(null);
                      if (snippetFormErrors.groupId) {
                        setSnippetFormErrors((previous) => ({ ...previous, groupId: undefined }));
                      }
                    }}
                  />
                ))}
              </View>
              {snippetFormErrors.groupId ? (
                <Text style={styles.formError}>{snippetFormErrors.groupId}</Text>
              ) : null}

              <Text style={styles.fieldLabel}>提示词内容</Text>
              <TextInput
                style={[styles.input, styles.contentInput]}
                value={snippetContent}
                onChangeText={(value) => {
                  setSnippetContent(value);
                  setSnippetFormError(null);
                  if (snippetFormErrors.content) {
                    setSnippetFormErrors((previous) => ({ ...previous, content: undefined }));
                  }
                }}
                placeholder="输入完整提示词，可使用多行文本。"
                placeholderTextColor={colors.textSubtle}
                multiline
                textAlignVertical="top"
              />
              {snippetFormErrors.content ? (
                <Text style={styles.formError}>{snippetFormErrors.content}</Text>
              ) : null}
              {snippetFormError ? <Text style={styles.formError}>{snippetFormError}</Text> : null}
              <PrimaryButton
                label={snippetSaving ? '保存中…' : '保存提示词'}
                loading={snippetSaving}
                onPress={() => {
                  void handleSaveSnippet();
                }}
                style={styles.sheetSubmit}
              />
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* 版本历史 */}
      <Modal
        visible={versionTarget !== null}
        transparent
        animationType="slide"
        onRequestClose={closeVersions}
      >
        <View style={styles.modalRoot}>
          <TouchableWithoutFeedback onPress={closeVersions}>
            <View style={styles.modalOverlay} />
          </TouchableWithoutFeedback>
          <View style={[styles.sheet, styles.versionSheet]}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <View style={styles.sheetHeaderText}>
                <Text style={styles.sheetTitle}>版本历史</Text>
                {versionTarget ? (
                  <Text style={styles.sheetSubtitle} numberOfLines={1}>
                    {versionTarget.title}
                  </Text>
                ) : null}
              </View>
              <TouchableOpacity
                style={styles.closeBtn}
                onPress={closeVersions}
                accessibilityRole="button"
                accessibilityLabel="关闭版本历史"
              >
                <Ionicons name="close" size={20} color={colors.textMuted} />
              </TouchableOpacity>
            </View>

            {versionsLoading ? (
              <View style={styles.loadingBox}>
                <ActivityIndicator color={colors.accent} />
                <Text style={styles.loadingText}>正在读取版本历史…</Text>
              </View>
            ) : null}

            {!versionsLoading && versionsError ? (
              <View style={styles.versionErrorBox}>
                <Text style={styles.errorText}>{versionsError}</Text>
                <SecondaryButton
                  label="重试"
                  onPress={() => {
                    if (versionTarget) {
                      void loadVersions(versionTarget.id);
                    }
                  }}
                />
              </View>
            ) : null}

            {!versionsLoading && !versionsError && versions.length === 0 ? (
              <View style={styles.versionEmptyBox}>
                <HintCard icon="time-outline" text="该提示词暂无版本记录。" />
              </View>
            ) : null}

            {!versionsLoading && !versionsError && versions.length > 0 ? (
              <ScrollView
                style={styles.sheetScroll}
                contentContainerStyle={styles.versionList}
                keyboardShouldPersistTaps="handled"
              >
                {versions.map((version) => {
                  const restoring = restoringVersion === version.version;
                  return (
                    <View key={version.id} style={styles.versionCard}>
                      <View style={styles.versionHeader}>
                        <Text style={styles.versionNumber}>
                          {formatVersionLabel(version.version)}
                        </Text>
                        <StatusBadge
                          tone={versionSourceTone(version.source)}
                          label={describeVersionSource(version.source)}
                        />
                        <Text style={styles.versionTime}>
                          {formatLocalDateTime(version.createdAt)}
                        </Text>
                      </View>
                      <Text style={styles.versionTitle} numberOfLines={2}>
                        {version.title}
                      </Text>
                      <Text style={styles.versionPreview} numberOfLines={4}>
                        {formatContentPreview(version.content, 200)}
                      </Text>
                      <TouchableOpacity
                        style={[styles.restoreBtn, restoringVersion !== null && styles.disabledBtn]}
                        onPress={() => confirmRestoreVersion(version)}
                        disabled={restoringVersion !== null}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        accessibilityLabel={`恢复版本 ${formatVersionLabel(version.version)}`}
                      >
                        {restoring ? (
                          <ActivityIndicator size="small" color={colors.accent} />
                        ) : (
                          <Ionicons name="return-up-back-outline" size={14} color={colors.accent} />
                        )}
                        <Text style={styles.restoreBtnText}>恢复到此版本</Text>
                      </TouchableOpacity>
                    </View>
                  );
                })}
              </ScrollView>
            ) : null}
          </View>
        </View>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32, gap: 12 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  headerAction: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryText: {
    ...textPresets.caption,
    color: colors.textMuted,
    paddingHorizontal: 2,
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
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 2,
  },
  formChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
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
  snippetItem: { paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  snippetTitleWrap: { gap: 2 },
  snippetTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  snippetMeta: { ...textPresets.caption, color: colors.textMuted },
  snippetPreview: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 18 },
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
  disabledBtn: { opacity: 0.5 },
  addSnippetBtn: {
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
  addSnippetText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },
  groupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  groupSelect: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  groupTextWrap: { flex: 1, minWidth: 0, gap: 2 },
  groupName: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  groupNameActive: { color: colors.accent },
  groupMeta: { ...textPresets.caption, color: colors.textMuted },
  groupActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },

  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  modalOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(15,23,61,0.32)',
  },
  sheet: {
    maxHeight: '90%',
    backgroundColor: colors.surface1,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    borderColor: colors.lineDefault,
    paddingBottom: 24,
  },
  snippetSheet: { maxHeight: '92%' },
  versionSheet: { maxHeight: '86%', minHeight: '40%' },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.lineDefault,
    alignSelf: 'center',
    marginTop: 10,
    marginBottom: 6,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingHorizontal: 20,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.lineSubtle,
  },
  sheetHeaderText: { flex: 1, gap: 3 },
  sheetTitle: { ...textPresets.heading, color: colors.textStrong },
  sheetSubtitle: { ...textPresets.caption, color: colors.textMuted },
  closeBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetScroll: { flexShrink: 1 },
  sheetContent: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 8, gap: 8 },
  fieldLabel: { ...textPresets.label, color: colors.textMuted, marginTop: 4 },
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
  contentInput: { minHeight: 160, textAlignVertical: 'top' },
  formError: { ...textPresets.caption, color: colors.danger, lineHeight: 17 },
  sheetSubmit: { marginTop: 8 },
  versionErrorBox: { padding: 20, gap: 10 },
  versionEmptyBox: { padding: 20 },
  versionList: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 8, gap: 10 },
  versionCard: {
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surfaceSoft,
    borderRadius: radii.lg,
    padding: 12,
    gap: 6,
  },
  versionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  versionNumber: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  versionTime: { ...textPresets.caption, color: colors.textMuted, marginLeft: 'auto' },
  versionTitle: { ...textPresets.bodySmall, color: colors.textStrong, fontWeight: '600' },
  versionPreview: {
    ...textPresets.caption,
    color: colors.textDefault,
    lineHeight: 17,
    fontSize: 12,
  },
  restoreBtn: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  restoreBtnText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },
});
