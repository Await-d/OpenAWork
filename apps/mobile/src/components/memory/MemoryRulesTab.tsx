import { useCallback, useMemo, useRef, useState } from 'react';
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import type { MemoriesClient, MemoryRuleEntry } from '@openAwork/web-client';
import { Chip, SecondaryButton, StatusBadge, SurfaceCard } from '../ui';
import { colors } from '../../theme/colors';
import { describeScope, formatTimestamp, MEMORY_SCOPE_TYPE_OPTIONS } from '../../memory/labels';
import {
  buildRuleProposalPayload,
  tokenOwner,
  type RuleFormErrors,
  type RuleFormValues,
} from '../../memory/forms';
import { errorMessage } from '../../memory/responses';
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

interface RulesTabProps {
  client: MemoriesClient;
  token: string;
}

function defaultRuleForm(): RuleFormValues {
  return { scopeType: 'user', scopeId: '', name: '', body: '' };
}

function ruleFormFromRule(rule: MemoryRuleEntry): RuleFormValues {
  return {
    scopeType: rule.scope.type,
    scopeId: rule.scope.id,
    name: rule.name,
    body: rule.body,
  };
}

export function MemoryRulesTab({ client, token }: RulesTabProps) {
  const ownerId = useMemo(() => tokenOwner(token), [token]);
  const [rules, setRules] = useState<MemoryRuleEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<MemoryRuleEntry | null>(null);
  const [form, setForm] = useState<RuleFormValues>(defaultRuleForm);
  const [formErrors, setFormErrors] = useState<RuleFormErrors>({});
  const [formBusy, setFormBusy] = useState(false);

  const seqRef = useRef(0);

  const loadRules = useCallback(
    async (options?: { pull?: boolean }) => {
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      if (options?.pull) setRefreshing(true);
      setLoading(true);
      setError(null);
      try {
        const next = await client.listRules(token);
        if (seqRef.current !== seq) return;
        setRules(next);
      } catch (cause) {
        if (seqRef.current !== seq) return;
        setError(errorMessage(cause, '读取规则列表失败'));
      } finally {
        if (seqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [client, token],
  );

  useFocusEffect(
    useCallback(() => {
      void loadRules();
      return () => {
        seqRef.current += 1;
      };
    }, [loadRules]),
  );

  const closeForm = useCallback(() => {
    setEditingRule(null);
    setFormOpen(false);
    setForm(defaultRuleForm());
    setFormErrors({});
  }, []);

  const openCreate = useCallback(() => {
    setEditingRule(null);
    setForm(defaultRuleForm());
    setFormErrors({});
    setActionError(null);
    setActionMessage(null);
    setFormOpen(true);
  }, []);

  const openEdit = useCallback((rule: MemoryRuleEntry) => {
    setEditingRule(rule);
    setForm(ruleFormFromRule(rule));
    setFormErrors({});
    setActionError(null);
    setActionMessage(null);
    setFormOpen(true);
  }, []);

  const submitForm = useCallback(async () => {
    if (formBusy) return;
    const editing = editingRule;
    const built = buildRuleProposalPayload(form, ownerId, editing ? editing.revision : 0);
    if (!built.ok) {
      setFormErrors(built.errors);
      return;
    }
    setFormBusy(true);
    setFormErrors({});
    setActionError(null);
    setActionMessage(null);
    try {
      const result = await client.proposeRule(token, built.payload);
      if (result.status !== 'pending_confirmation') {
        throw new Error('未生成待确认规则');
      }
      setActionMessage(
        `已提交待确认规则提议（${result.proposalId}）。确认前规则不会生效，请在「候选与历史」中批准。`,
      );
      closeForm();
      await loadRules();
    } catch (cause) {
      setActionError(errorMessage(cause, '提交规则提议失败'));
    } finally {
      setFormBusy(false);
    }
  }, [client, closeForm, editingRule, form, formBusy, loadRules, ownerId, token]);

  const performDisable = useCallback(
    async (rule: MemoryRuleEntry) => {
      if (actionBusyId !== null) return;
      setActionBusyId(rule.id);
      setActionError(null);
      setActionMessage(null);
      try {
        const result = await client.disableRule(token, rule.id);
        if (!result.ok) throw new Error('规则停用失败');
        setActionMessage(`规则「${rule.name}」已停用`);
        await loadRules();
      } catch (cause) {
        setActionError(errorMessage(cause, '停用规则失败'));
      } finally {
        setActionBusyId(null);
      }
    },
    [actionBusyId, client, loadRules, token],
  );

  const performDelete = useCallback(
    async (rule: MemoryRuleEntry) => {
      if (actionBusyId !== null) return;
      setActionBusyId(rule.id);
      setActionError(null);
      setActionMessage(null);
      try {
        const result = await client.deleteRule(token, rule.id);
        if (!result.ok) throw new Error('规则删除失败');
        setActionMessage(`规则「${rule.name}」已删除`);
        if (editingRule?.id === rule.id) closeForm();
        await loadRules();
      } catch (cause) {
        setActionError(errorMessage(cause, '删除规则失败'));
      } finally {
        setActionBusyId(null);
      }
    },
    [actionBusyId, client, closeForm, editingRule, loadRules, token],
  );

  const confirmDelete = useCallback(
    (rule: MemoryRuleEntry) => {
      Alert.alert(
        '删除记忆规则',
        `确认删除规则「${rule.name}」？删除后无法恢复，也不会修改 AGENTS.md 等文件。`,
        [
          { text: '取消', style: 'cancel' },
          {
            text: '删除',
            style: 'destructive',
            onPress: () => {
              void performDelete(rule);
            },
          },
        ],
      );
    },
    [performDelete],
  );

  const listEmpty = rules.length === 0;
  const editingScopeLocked = editingRule !== null;

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={shared.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            void loadRules({ pull: true });
          }}
          tintColor={colors.accent}
          colors={[colors.accent]}
        />
      }
    >
      <Text style={shared.bodyText}>
        结构化规则以数据库为权威：新增与修改需确认后生效，停用与删除立即生效。此处不修改 AGENTS.md
        等文件。
      </Text>

      <View style={styles.toolbar}>
        <Text style={shared.mutedText}>
          {loading && listEmpty ? '正在加载…' : `共 ${String(rules.length)} 条规则`}
        </Text>
        <ActionChipButton
          label={formOpen ? '收起表单' : '新建规则提议'}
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
            {editingRule ? `编辑并重新提议 · ${editingRule.name}` : '新建规则提议'}
          </Text>
          <FormField
            label="作用域"
            error={form.scopeType === 'user' ? formErrors.scopeId : undefined}
            hint={form.scopeType === 'user' ? '个人规则归属当前登录账号' : undefined}
          >
            <View style={shared.rowWrap}>
              {MEMORY_SCOPE_TYPE_OPTIONS.map((option) => (
                <Chip
                  key={option.value}
                  label={option.label}
                  tone="accent"
                  selected={form.scopeType === option.value}
                  disabled={editingScopeLocked}
                  onPress={() => {
                    setForm((previous) => ({ ...previous, scopeType: option.value }));
                  }}
                />
              ))}
            </View>
          </FormField>
          {form.scopeType !== 'user' ? (
            <FormField
              label="作用域标识"
              error={formErrors.scopeId}
              hint={
                form.scopeType === 'channel_chat'
                  ? '需形如 channel:<渠道ID>:chat:<会话ID>'
                  : '项目或团队作用域标识'
              }
            >
              <MemoryTextInput
                value={form.scopeId}
                onChangeText={(value) => {
                  setForm((previous) => ({ ...previous, scopeId: value }));
                }}
                placeholder={form.scopeType === 'workspace' ? '项目标识' : '团队标识'}
                editable={!editingScopeLocked}
                maxLength={500}
                accessibilityLabel="规则作用域标识"
              />
            </FormField>
          ) : null}
          <FormField label="规则名称" error={formErrors.name} hint={`${form.name.length}/200`}>
            <MemoryTextInput
              value={form.name}
              onChangeText={(value) => {
                setForm((previous) => ({ ...previous, name: value }));
              }}
              placeholder="例如：提交信息规范"
              editable={!editingScopeLocked}
              maxLength={200}
              accessibilityLabel="规则名称"
            />
          </FormField>
          <FormField label="规则正文" error={formErrors.body} hint={`${form.body.length}/8000`}>
            <MemoryTextInput
              value={form.body}
              onChangeText={(value) => {
                setForm((previous) => ({ ...previous, body: value }));
              }}
              placeholder="完整规则内容"
              multiline
              maxLength={8000}
              accessibilityLabel="规则正文"
            />
          </FormField>
          <View style={styles.formActions}>
            <SecondaryButton
              label="取消"
              onPress={closeForm}
              disabled={formBusy}
              style={styles.formButton}
            />
            <SecondaryButton
              label={editingRule ? '提交规则修改' : '提交规则提议'}
              onPress={() => {
                void submitForm();
              }}
              loading={formBusy}
              style={styles.formButton}
            />
          </View>
        </SurfaceCard>
      ) : null}

      {loading && listEmpty ? <LoadingBlock label="正在加载规则…" /> : null}

      {error && listEmpty ? (
        <ErrorBlock
          message={error}
          onRetry={() => {
            void loadRules();
          }}
        />
      ) : null}

      {error && !listEmpty ? (
        <ErrorBlock
          message={error}
          onRetry={() => {
            void loadRules();
          }}
        />
      ) : null}

      {!loading && !error && listEmpty ? (
        <EmptyBlock
          icon="list-outline"
          title="暂无结构化规则"
          description="点击「新建规则提议」提交规则草案；确认后才会生效。"
        />
      ) : null}

      {rules.map((rule) => (
        <SurfaceCard key={rule.id} style={shared.cardGap}>
          <View style={styles.cardHeader}>
            <Text style={[shared.strongText, styles.cardTitle]} numberOfLines={2}>
              {rule.name}
            </Text>
            <StatusBadge
              tone={rule.enabled ? 'success' : 'muted'}
              label={rule.enabled ? '已生效' : '已停用'}
            />
          </View>
          <View style={shared.rowWrap}>
            <StatusBadge tone="done" label={describeScope(rule.scope)} />
            <StatusBadge tone="muted" label={`版本 v${String(rule.revision)}`} />
          </View>
          <Text selectable style={shared.selectableValue}>
            {rule.body}
          </Text>
          <Text style={shared.mutedText}>
            {`更新 ${formatTimestamp(rule.updatedAt)} · 确认 ${formatTimestamp(rule.confirmedAt)} · 创建 ${formatTimestamp(rule.createdAt)}`}
          </Text>
          <View style={styles.divider} />
          <View style={shared.rowWrap}>
            <ActionChipButton
              label="编辑并重新提议"
              onPress={() => {
                openEdit(rule);
              }}
              disabled={actionBusyId !== null}
            />
            {rule.enabled ? (
              <ActionChipButton
                label={actionBusyId === rule.id ? '停用中…' : '停用'}
                tone="default"
                onPress={() => {
                  void performDisable(rule);
                }}
                disabled={actionBusyId === rule.id}
              />
            ) : null}
            <ActionChipButton
              label={actionBusyId === rule.id ? '删除中…' : '删除'}
              tone="danger"
              onPress={() => {
                confirmDelete(rule);
              }}
              disabled={actionBusyId === rule.id}
            />
          </View>
        </SurfaceCard>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  toolbar: {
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
  cardTitle: {
    flex: 1,
  },
  divider: {
    height: 1,
    backgroundColor: colors.lineSubtle,
  },
});
