import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import type { MemoriesClient, MemoryEntry } from '@openAwork/web-client';
import { Chip, SearchField, SecondaryButton, StatusBadge, SurfaceCard } from '../ui';
import { colors } from '../../theme/colors';
import { textPresets } from '../../theme/typography';
import {
  describeScope,
  formatConfidence,
  formatTimestamp,
  memoryConfirmationLabel,
  memoryLifecycleLabel,
  memoryLifecycleTone,
  memorySourceLabel,
  memoryTypeLabel,
  MEMORY_TYPE_OPTIONS,
  type MemoryBadgeTone,
} from '../../memory/labels';
import {
  buildCreateMemoryPayload,
  buildUpdateMemoryPayload,
  type MemoryFormErrors,
  type MemoryFormValues,
} from '../../memory/forms';
import {
  buildMemoryListQuery,
  formatCountLabel,
  MEMORY_PAGE_SIZE,
  MEMORY_SEARCH_DEBOUNCE_MS,
  mergeById,
  shouldLoadMore,
} from '../../memory/pagination';
import { errorMessage } from '../../memory/responses';
import {
  buildMemoryExportPayload,
  buildMemoryExportShareContent,
  collectMemoriesForExport,
  MEMORY_EXPORT_MAX_ENTRIES,
  MEMORY_EXPORT_PAGE_SIZE,
} from '../../memory/export';
import {
  ActionChipButton,
  EmptyBlock,
  ErrorBlock,
  FormField,
  LoadingBlock,
  MemoryTextInput,
  StatusBanner,
  memoryCenterStyles as shared,
} from './MemoryCenterShared';

interface MemoriesTabProps {
  client: MemoriesClient;
  token: string;
  onSelectHistory: (memory: MemoryEntry) => void;
}

function defaultFormValues(): MemoryFormValues {
  return { type: 'fact', key: '', value: '', priority: '', confidence: '', enabled: true };
}

function formValuesFromMemory(memory: MemoryEntry): MemoryFormValues {
  const knownType = MEMORY_TYPE_OPTIONS.find((option) => option.value === memory.type);
  return {
    type: knownType ? knownType.value : 'fact',
    key: memory.key,
    value: memory.value,
    priority: String(memory.priority),
    confidence: String(memory.confidence),
    enabled: memory.enabled,
  };
}

export function MemoriesTab({ client, token, onSelectHistory }: MemoriesTabProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loadingFirst, setLoadingFirst] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreLoading, setLoadMoreLoading] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [editing, setEditing] = useState<MemoryEntry | null>(null);
  const [form, setForm] = useState<MemoryFormValues>(defaultFormValues);
  const [formErrors, setFormErrors] = useState<MemoryFormErrors>({});
  const [formBusy, setFormBusy] = useState(false);

  const seqRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);
  const exportInFlightRef = useRef(false);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    const timer = setTimeout(() => {
      setAppliedSearch((previous) => (previous === trimmed ? previous : trimmed));
    }, MEMORY_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [searchQuery]);

  const loadFirst = useCallback(
    async (options?: { pull?: boolean }) => {
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      if (options?.pull) setRefreshing(true);
      setLoadingFirst(true);
      setError(null);
      setLoadMoreError(null);
      try {
        const page = await client.listPage(
          token,
          buildMemoryListQuery(appliedSearch, 0, MEMORY_PAGE_SIZE),
        );
        if (seqRef.current !== seq) return;
        setMemories(page.memories);
        setTotal(page.total);
      } catch (cause) {
        if (seqRef.current !== seq) return;
        setError(errorMessage(cause, '加载记忆列表失败'));
      } finally {
        if (seqRef.current === seq) {
          setLoadingFirst(false);
          setRefreshing(false);
        }
      }
    },
    [appliedSearch, client, token],
  );

  useFocusEffect(
    useCallback(() => {
      void loadFirst();
      return () => {
        seqRef.current += 1;
      };
    }, [loadFirst]),
  );

  const loadMore = useCallback(async () => {
    if (loadMoreInFlightRef.current || !shouldLoadMore(memories.length, total)) return;
    const seq = seqRef.current;
    loadMoreInFlightRef.current = true;
    setLoadMoreLoading(true);
    setLoadMoreError(null);
    try {
      const page = await client.listPage(
        token,
        buildMemoryListQuery(appliedSearch, memories.length, MEMORY_PAGE_SIZE),
      );
      if (seqRef.current !== seq) return;
      setMemories((previous) => mergeById(previous, page.memories));
      setTotal(page.total);
    } catch (cause) {
      if (seqRef.current === seq) {
        setLoadMoreError(errorMessage(cause, '加载更多失败'));
      }
    } finally {
      loadMoreInFlightRef.current = false;
      setLoadMoreLoading(false);
    }
  }, [appliedSearch, client, memories.length, token, total]);

  const closeForm = useCallback(() => {
    setEditing(null);
    setShowCreate(false);
    setForm(defaultFormValues());
    setFormErrors({});
  }, []);

  const openCreate = useCallback(() => {
    setEditing(null);
    setForm(defaultFormValues());
    setFormErrors({});
    setActionError(null);
    setActionMessage(null);
    setShowCreate(true);
  }, []);

  const openEdit = useCallback((memory: MemoryEntry) => {
    setShowCreate(false);
    setEditing(memory);
    setForm(formValuesFromMemory(memory));
    setFormErrors({});
    setActionError(null);
    setActionMessage(null);
  }, []);

  const submitForm = useCallback(async () => {
    if (formBusy) return;
    const target = editing;
    const built = target
      ? buildUpdateMemoryPayload(form, target.revision)
      : buildCreateMemoryPayload(form);
    if (!built.ok) {
      setFormErrors(built.errors);
      return;
    }
    setFormBusy(true);
    setFormErrors({});
    setActionError(null);
    setActionMessage(null);
    try {
      if (target) {
        await client.update(token, target.id, built.payload);
        setActionMessage('记忆已更新');
      } else {
        await client.create(token, built.payload);
        setActionMessage('记忆已创建');
      }
      closeForm();
      await loadFirst();
    } catch (cause) {
      setActionError(errorMessage(cause, target ? '更新记忆失败' : '创建记忆失败'));
    } finally {
      setFormBusy(false);
    }
  }, [client, closeForm, editing, form, formBusy, loadFirst, token]);

  const performDelete = useCallback(
    async (memory: MemoryEntry) => {
      if (actionBusyId !== null) return;
      setActionBusyId(memory.id);
      setActionError(null);
      setActionMessage(null);
      try {
        await client.remove(
          token,
          memory.id,
          memory.revision !== undefined ? { expectedRevision: memory.revision } : undefined,
        );
        setActionMessage('记忆已删除');
        if (editing?.id === memory.id) closeForm();
        await loadFirst();
      } catch (cause) {
        setActionError(errorMessage(cause, '删除记忆失败'));
      } finally {
        setActionBusyId(null);
      }
    },
    [actionBusyId, client, closeForm, editing, loadFirst, token],
  );

  const confirmDelete = useCallback(
    (memory: MemoryEntry) => {
      Alert.alert('删除记忆', `确认删除「${memory.key}」？此操作不可撤销。`, [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => {
            void performDelete(memory);
          },
        },
      ]);
    },
    [performDelete],
  );

  const exportMemories = useCallback(async () => {
    if (exportInFlightRef.current) return;
    exportInFlightRef.current = true;
    setExporting(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const collected = await collectMemoriesForExport((query) => client.listPage(token, query), {
        search: appliedSearch,
        pageSize: MEMORY_EXPORT_PAGE_SIZE,
        maxEntries: MEMORY_EXPORT_MAX_ENTRIES,
      });
      const payload = buildMemoryExportPayload({
        memories: collected.memories,
        total: collected.total,
        truncated: collected.truncated,
        search: appliedSearch,
        exportedAt: new Date().toISOString(),
      });
      const content = buildMemoryExportShareContent(payload);
      if (!content.ok) {
        setActionError(content.error);
        return;
      }
      const result = await Share.share({ title: content.title, message: content.message });
      if (result.action === Share.dismissedAction) {
        setActionMessage('已取消导出分享');
        return;
      }
      const truncatedNote = collected.truncated
        ? `（已达到 ${String(MEMORY_EXPORT_MAX_ENTRIES)} 条导出上限，结果已截断）`
        : '';
      setActionMessage(
        `已导出 ${String(payload.exported)} / ${String(payload.total)} 条记忆${truncatedNote}`,
      );
    } catch (cause) {
      setActionError(errorMessage(cause, '导出记忆失败'));
    } finally {
      exportInFlightRef.current = false;
      setExporting(false);
    }
  }, [appliedSearch, client, token]);

  const formOpen = showCreate || editing !== null;
  const listEmpty = memories.length === 0;
  const hasMore = shouldLoadMore(memories.length, total);

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={shared.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            void loadFirst({ pull: true });
          }}
          tintColor={colors.accent}
          colors={[colors.accent]}
        />
      }
    >
      <SearchField
        value={searchQuery}
        onChangeText={setSearchQuery}
        placeholder="搜索记忆键或内容"
        containerStyle={styles.searchField}
        returnKeyType="search"
        accessibilityLabel="搜索记忆"
      />

      <View style={styles.toolbar}>
        <Text style={[shared.mutedText, styles.toolbarCount]}>
          {loadingFirst && listEmpty ? '正在加载…' : formatCountLabel(memories.length, total)}
        </Text>
        <View style={styles.toolbarActions}>
          <ActionChipButton
            label={exporting ? '导出中…' : '导出'}
            tone="default"
            onPress={() => {
              void exportMemories();
            }}
            disabled={exporting}
          />
          <ActionChipButton
            label={formOpen ? '收起表单' : '新建记忆'}
            tone={formOpen ? 'default' : 'accent'}
            onPress={() => {
              if (formOpen) {
                closeForm();
              } else {
                openCreate();
              }
            }}
          />
        </View>
      </View>

      {actionMessage ? (
        <StatusBanner
          tone="success"
          message={actionMessage}
          onDismiss={() => {
            setActionMessage(null);
          }}
        />
      ) : null}
      {actionError ? (
        <StatusBanner
          tone="error"
          message={actionError}
          onDismiss={() => {
            setActionError(null);
          }}
        />
      ) : null}

      {formOpen ? (
        <SurfaceCard style={shared.cardGap}>
          <Text style={shared.strongText}>
            {editing ? `编辑记忆 · ${editing.key}` : '新建记忆'}
          </Text>
          <FormField label="类型" error={formErrors.type}>
            <View style={shared.rowWrap}>
              {MEMORY_TYPE_OPTIONS.map((option) => (
                <Chip
                  key={option.value}
                  label={option.label}
                  tone="accent"
                  selected={form.type === option.value}
                  onPress={() => {
                    setForm((previous) => ({ ...previous, type: option.value }));
                  }}
                />
              ))}
            </View>
          </FormField>
          <FormField label="记忆键" error={formErrors.key} hint={`${form.key.length}/200`}>
            <MemoryTextInput
              value={form.key}
              onChangeText={(value) => {
                setForm((previous) => ({ ...previous, key: value }));
              }}
              placeholder="例如：preferred_editor"
              maxLength={200}
              accessibilityLabel="记忆键"
            />
          </FormField>
          <FormField label="内容" error={formErrors.value} hint={`${form.value.length}/4000`}>
            <MemoryTextInput
              value={form.value}
              onChangeText={(value) => {
                setForm((previous) => ({ ...previous, value }));
              }}
              placeholder="要记住的内容"
              maxLength={4000}
              multiline
              accessibilityLabel="记忆内容"
            />
          </FormField>
          <View style={styles.formRow}>
            <FormField label="优先级（0–100）" error={formErrors.priority}>
              <MemoryTextInput
                value={form.priority}
                onChangeText={(value) => {
                  setForm((previous) => ({ ...previous, priority: value }));
                }}
                placeholder="默认 50"
                keyboardType="number-pad"
                maxLength={3}
                accessibilityLabel="优先级"
              />
            </FormField>
            <FormField label="置信度（0–1）" error={formErrors.confidence}>
              <MemoryTextInput
                value={form.confidence}
                onChangeText={(value) => {
                  setForm((previous) => ({ ...previous, confidence: value }));
                }}
                placeholder="默认 1"
                keyboardType="decimal-pad"
                maxLength={5}
                accessibilityLabel="置信度"
              />
            </FormField>
          </View>
          {editing ? (
            <View style={styles.switchRow}>
              <Text style={shared.bodyText}>启用该记忆</Text>
              <Switch
                value={form.enabled}
                onValueChange={(value) => {
                  setForm((previous) => ({ ...previous, enabled: value }));
                }}
                trackColor={{ false: colors.surface3, true: colors.accentBorder }}
                thumbColor={form.enabled ? colors.accent : colors.textMuted}
                accessibilityLabel="启用该记忆"
              />
            </View>
          ) : null}
          <View style={styles.formActions}>
            <SecondaryButton
              label="取消"
              onPress={closeForm}
              disabled={formBusy}
              style={styles.formButton}
            />
            <SecondaryButton
              label={editing ? '保存修改' : '创建记忆'}
              onPress={() => {
                void submitForm();
              }}
              loading={formBusy}
              style={styles.formButton}
            />
          </View>
        </SurfaceCard>
      ) : null}

      {loadingFirst && listEmpty ? <LoadingBlock label="正在加载记忆…" /> : null}

      {error && listEmpty ? (
        <ErrorBlock
          message={error}
          onRetry={() => {
            void loadFirst();
          }}
        />
      ) : null}

      {error && !listEmpty ? (
        <ErrorBlock
          message={error}
          onRetry={() => {
            void loadFirst();
          }}
        />
      ) : null}

      {!loadingFirst && !error && listEmpty ? (
        <EmptyBlock
          icon="sparkles-outline"
          title={appliedSearch ? '没有匹配的记忆' : '暂无记忆'}
          description={
            appliedSearch
              ? '换个关键词试试，搜索由服务端在键与内容上匹配。'
              : '点击「新建记忆」手动添加，对话沉淀的候选会出现在「候选与历史」。'
          }
        />
      ) : null}

      {memories.map((memory) => {
        const confirmation = memoryConfirmationLabel(memory.confirmationKind);
        const lifecycle = memoryLifecycleLabel(memory.lifecycle);
        const lifecycleTone: MemoryBadgeTone = memoryLifecycleTone(memory.lifecycle);
        return (
          <SurfaceCard key={memory.id} style={shared.cardGap}>
            <View style={styles.cardHeader}>
              <Text style={[shared.strongText, styles.cardKey]} numberOfLines={2}>
                {memory.key}
              </Text>
              <StatusBadge
                tone={memory.enabled ? 'success' : 'muted'}
                label={memory.enabled ? '已启用' : '已停用'}
              />
            </View>
            <Text selectable style={shared.selectableValue}>
              {memory.value}
            </Text>
            <View style={shared.rowWrap}>
              <StatusBadge tone="done" label={memoryTypeLabel(memory.type)} />
              {lifecycle ? <StatusBadge tone={lifecycleTone} label={lifecycle} /> : null}
              {memory.scope ? (
                <StatusBadge tone="muted" label={describeScope(memory.scope)} />
              ) : null}
              {confirmation ? <StatusBadge tone="muted" label={confirmation} /> : null}
            </View>
            <Text style={shared.mutedText}>
              {`版本 ${memory.revision !== undefined ? `v${String(memory.revision)}` : '—'} · 置信度 ${formatConfidence(
                memory.confidence,
              )} · 优先级 ${String(memory.priority)} · 来源 ${memorySourceLabel(memory.source)}`}
            </Text>
            <Text style={shared.mutedText}>
              {`更新 ${formatTimestamp(memory.updatedAt)} · 创建 ${formatTimestamp(memory.createdAt)}`}
            </Text>
            {memory.validUntil ? (
              <Text
                style={shared.mutedText}
              >{`有效期至 ${formatTimestamp(memory.validUntil)}`}</Text>
            ) : null}
            {memory.supersededBy ? (
              <Text style={shared.mutedText}>{`已被 ${memory.supersededBy} 取代`}</Text>
            ) : null}
            <View style={styles.divider} />
            <View style={shared.rowWrap}>
              <ActionChipButton
                label="编辑"
                onPress={() => {
                  openEdit(memory);
                }}
                disabled={actionBusyId !== null}
              />
              <ActionChipButton
                label="历史"
                tone="default"
                onPress={() => {
                  onSelectHistory(memory);
                }}
              />
              <ActionChipButton
                label={actionBusyId === memory.id ? '删除中…' : '删除'}
                tone="danger"
                onPress={() => {
                  confirmDelete(memory);
                }}
                disabled={actionBusyId === memory.id}
              />
            </View>
          </SurfaceCard>
        );
      })}

      {loadMoreError ? (
        <ErrorBlock
          message={loadMoreError}
          onRetry={() => {
            void loadMore();
          }}
          retryLabel="重新加载"
        />
      ) : null}

      {hasMore && !loadMoreError ? (
        <SecondaryButton
          label={
            loadMoreLoading
              ? '加载中…'
              : `加载更多（还有 ${String(Math.max(0, total - memories.length))} 条）`
          }
          onPress={() => {
            void loadMore();
          }}
          loading={loadMoreLoading}
        />
      ) : null}

      {!hasMore && !listEmpty && !loadingFirst ? (
        <Text style={shared.footerText}>已加载全部记忆</Text>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  searchField: {
    marginHorizontal: 0,
  },
  toolbar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  toolbarCount: {
    flexShrink: 1,
  },
  toolbarActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  formRow: {
    flexDirection: 'row',
    gap: 10,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  formActions: {
    flexDirection: 'row',
    gap: 10,
  },
  formButton: {
    flex: 1,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  cardKey: {
    flex: 1,
  },
  divider: {
    height: 1,
    backgroundColor: colors.lineSubtle,
  },
  cardBody: {
    ...textPresets.bodySmall,
    color: colors.textDefault,
  },
});
