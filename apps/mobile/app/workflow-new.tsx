import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createWorkflowsClient, type WorkflowTemplateRecord } from '@openAwork/web-client';
import { useAuthStore } from '../src/store/auth';
import {
  addWorkflowTemplateStep,
  buildCreateWorkflowTemplateInput,
  buildUpdateWorkflowTemplateInput,
  createEmptyWorkflowTemplateDraft,
  removeWorkflowTemplateStep,
  updateWorkflowTemplateStep,
  workflowTemplateDraftFromRecord,
  WORKFLOW_TEMPLATE_CATEGORY_OPTIONS,
  WORKFLOW_TEMPLATE_LIMITS,
  type MobileWorkflowTemplateDraft,
} from '../src/automation/workflow-template-form';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';

/** 新建 / 编辑工作流模板 */
export default function NewWorkflowTemplateScreen() {
  const { templateId: templateIdParam } = useLocalSearchParams<{ templateId?: string }>();
  const templateId =
    typeof templateIdParam === 'string' && templateIdParam.trim()
      ? templateIdParam.trim()
      : undefined;
  const isEditMode = templateId !== undefined;
  const { accessToken, gatewayUrl } = useAuthStore();
  const [draft, setDraft] = useState<MobileWorkflowTemplateDraft>(() =>
    createEmptyWorkflowTemplateDraft(),
  );
  const [originalTemplate, setOriginalTemplate] = useState<WorkflowTemplateRecord | null>(null);
  const [loading, setLoading] = useState(isEditMode);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadTemplate = useCallback(async () => {
    if (!templateId) {
      setLoading(false);
      return;
    }
    if (!accessToken || !gatewayUrl) {
      setLoadError('请先登录并连接网关');
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const templates = await createWorkflowsClient(gatewayUrl).listTemplates(accessToken);
      const found = templates.find((item) => item.id === templateId) ?? null;
      if (!found) {
        setOriginalTemplate(null);
        setLoadError('未找到该工作流模板，可能已被删除');
        return;
      }
      setOriginalTemplate(found);
      setDraft(workflowTemplateDraftFromRecord(found));
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '加载工作流模板失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, gatewayUrl, templateId]);

  useEffect(() => {
    if (!isEditMode) {
      setOriginalTemplate(null);
      setLoadError(null);
      setLoading(false);
      return;
    }
    void loadTemplate();
  }, [isEditMode, loadTemplate]);

  function updateDraft(patch: Partial<MobileWorkflowTemplateDraft>) {
    setDraft((previous) => ({ ...previous, ...patch }));
  }

  async function handleSubmit() {
    if (!accessToken || !gatewayUrl) {
      Alert.alert('错误', '请先登录并连接网关');
      return;
    }

    if (isEditMode) {
      if (!originalTemplate) {
        Alert.alert('错误', '工作流模板尚未加载完成');
        return;
      }
      let input;
      try {
        input = buildUpdateWorkflowTemplateInput(draft, originalTemplate);
      } catch (error) {
        Alert.alert('请检查输入', error instanceof Error ? error.message : '请检查模板配置');
        return;
      }
      setSubmitting(true);
      try {
        const updated = await createWorkflowsClient(gatewayUrl).updateTemplate(
          accessToken,
          originalTemplate.id,
          input,
        );
        setOriginalTemplate(updated);
        setDraft(workflowTemplateDraftFromRecord(updated));
        Alert.alert('已保存', `工作流模板「${updated.name}」已更新。`, [
          { text: '返回列表', onPress: () => router.replace('/settings/automation') },
        ]);
      } catch (error) {
        Alert.alert('保存失败', error instanceof Error ? error.message : '请稍后重试');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    let input;
    try {
      input = buildCreateWorkflowTemplateInput(draft);
    } catch (error) {
      Alert.alert('请检查输入', error instanceof Error ? error.message : '请检查模板配置');
      return;
    }
    setSubmitting(true);
    try {
      await createWorkflowsClient(gatewayUrl).createTemplate(accessToken, input);
      Alert.alert('已创建', `工作流模板「${input.name}」已保存。`, [
        {
          text: '继续新建',
          onPress: () => setDraft(createEmptyWorkflowTemplateDraft()),
        },
        { text: '查看模板', onPress: () => router.replace('/settings/automation') },
      ]);
    } catch (error) {
      Alert.alert('创建失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  const stepCount = draft.steps.length;
  const canRemoveStep = stepCount > 1;
  const canAddStep = stepCount < WORKFLOW_TEMPLATE_LIMITS.maxSteps;
  const showForm = !isEditMode || (!loading && !loadError && originalTemplate !== null);

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader title={isEditMode ? '编辑工作流模板' : '新建工作流模板'} />
      {isEditMode && loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.centerText}>加载中…</Text>
        </View>
      ) : null}
      {isEditMode && !loading && loadError ? (
        <View style={styles.centerBox}>
          <Text style={styles.errorText}>{loadError}</Text>
          <TouchableOpacity
            style={styles.retryBtn}
            onPress={() => {
              setLoading(true);
              void loadTemplate();
            }}
          >
            <Text style={styles.retryText}>重试</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {showForm ? (
        <ScrollView
          style={styles.container}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={styles.title}>{isEditMode ? '调整工作流步骤' : '编排线性工作流'}</Text>
          <Text style={styles.subtitle}>
            {isEditMode
              ? '移动端按线性步骤重排节点；模板原分类与桌面端元数据会在保存时保留。'
              : '移动端按「开始 → 执行步骤 → 结束」生成模板节点；保存后可在桌面端工作流画布继续编辑。'}
          </Text>

          <Text style={styles.fieldLabel}>模板名称 *</Text>
          <TextInput
            style={styles.input}
            placeholder="例如：需求调研与交付"
            placeholderTextColor={colors.textSubtle}
            value={draft.name}
            onChangeText={(name) => updateDraft({ name })}
            maxLength={WORKFLOW_TEMPLATE_LIMITS.nameMax}
            editable={!submitting}
          />

          <Text style={styles.fieldLabel}>模板描述</Text>
          <TextInput
            style={[styles.input, styles.descriptionInput]}
            placeholder="说明这个模板适合什么任务"
            placeholderTextColor={colors.textSubtle}
            value={draft.description}
            onChangeText={(description) => updateDraft({ description })}
            maxLength={WORKFLOW_TEMPLATE_LIMITS.descriptionMax}
            multiline
            textAlignVertical="top"
            editable={!submitting}
          />

          <Text style={styles.fieldLabel}>模板分类</Text>
          <View style={styles.chipRow}>
            {WORKFLOW_TEMPLATE_CATEGORY_OPTIONS.map((option) => {
              const active = draft.category === option.value;
              return (
                <TouchableOpacity
                  key={option.value}
                  style={[styles.chip, active && styles.chipActive]}
                  onPress={() => updateDraft({ category: option.value })}
                  activeOpacity={0.75}
                  disabled={submitting || isEditMode}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>
                    {option.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
          <Text style={styles.hint}>
            {isEditMode
              ? '模板分类创建后不可修改，保存时会保留原分类与元数据。'
              : draft.category === 'team-playbook'
                ? '团队工作流会出现在桌面端团队模板与工作流画布中。'
                : '通用工作流仅用于工作流画布，不参与团队模板选择。'}
          </Text>

          <View style={styles.stepsHeader}>
            <Text style={styles.fieldLabel}>执行步骤 *</Text>
            <Text style={styles.stepsCount}>
              {stepCount}/{WORKFLOW_TEMPLATE_LIMITS.maxSteps}
            </Text>
          </View>

          {draft.steps.map((step, index) => (
            <View key={step.id} style={styles.stepRow}>
              <View style={styles.stepIndex}>
                <Text style={styles.stepIndexText}>{index + 1}</Text>
              </View>
              <TextInput
                style={styles.stepInput}
                placeholder="例如：调研需求并输出方案"
                placeholderTextColor={colors.textSubtle}
                value={step.label}
                onChangeText={(label) =>
                  setDraft((previous) => updateWorkflowTemplateStep(previous, step.id, label))
                }
                maxLength={WORKFLOW_TEMPLATE_LIMITS.stepLabelMax}
                editable={!submitting}
              />
              <TouchableOpacity
                style={[styles.removeBtn, !canRemoveStep && styles.removeBtnDisabled]}
                onPress={() =>
                  setDraft((previous) => removeWorkflowTemplateStep(previous, step.id))
                }
                disabled={!canRemoveStep || submitting}
                accessibilityLabel={`移除第 ${index + 1} 个步骤`}
              >
                <Ionicons name="close-circle-outline" size={20} color={colors.textMuted} />
              </TouchableOpacity>
            </View>
          ))}

          <TouchableOpacity
            style={[styles.addStepBtn, !canAddStep && styles.addStepBtnDisabled]}
            onPress={() => setDraft((previous) => addWorkflowTemplateStep(previous))}
            disabled={!canAddStep || submitting}
            activeOpacity={0.75}
          >
            <Ionicons name="add-circle-outline" size={18} color={colors.accent} />
            <Text style={styles.addStepText}>添加步骤</Text>
          </TouchableOpacity>

          <View style={styles.chainPreview}>
            <Ionicons name="git-network-outline" size={16} color={colors.aux} />
            <Text style={styles.chainPreviewText}>
              节点预览：开始 → {stepCount} 个步骤 → 结束（共 {stepCount + 2} 个节点）
            </Text>
          </View>

          <TouchableOpacity
            style={[styles.submitBtn, submitting && styles.submitBtnDisabled]}
            onPress={() => void handleSubmit()}
            disabled={submitting}
            activeOpacity={0.8}
          >
            <Ionicons
              name={isEditMode ? 'checkmark-circle-outline' : 'git-branch-outline'}
              size={18}
              color={colors.white}
            />
            <Text style={styles.submitText}>
              {isEditMode
                ? submitting
                  ? '保存中…'
                  : '保存修改'
                : submitting
                  ? '创建中…'
                  : '创建工作流模板'}
            </Text>
          </TouchableOpacity>
        </ScrollView>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32 },
  title: { ...textPresets.title, color: colors.textStrong, marginTop: 8 },
  subtitle: { ...textPresets.body, color: colors.textMuted, marginTop: 6, marginBottom: 20 },
  centerBox: { alignItems: 'center', justifyContent: 'center', paddingVertical: 48, gap: 10 },
  centerText: { ...textPresets.caption, color: colors.textMuted },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.md,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  retryText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },
  fieldLabel: { ...textPresets.label, color: colors.textMuted, marginBottom: 6 },
  input: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 14,
    color: colors.textStrong,
    fontSize: 15,
    marginBottom: 16,
  },
  descriptionInput: { minHeight: 88 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface1,
  },
  chipActive: { backgroundColor: colors.accentMuted, borderColor: colors.accentBorder },
  chipText: { ...textPresets.caption, color: colors.textMuted, fontWeight: '600' },
  chipTextActive: { color: colors.accent },
  hint: { ...textPresets.caption, color: colors.textSubtle, marginBottom: 16 },
  stepsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  stepsCount: { ...textPresets.caption, color: colors.textSubtle, marginBottom: 6 },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 10,
  },
  stepIndex: {
    width: 28,
    height: 28,
    borderRadius: radii.pill,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepIndexText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },
  stepInput: {
    flex: 1,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: colors.textStrong,
    fontSize: 14,
  },
  removeBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  removeBtnDisabled: { opacity: 0.35 },
  addStepBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 44,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    borderStyle: 'dashed',
    backgroundColor: colors.surface1,
    marginBottom: 16,
  },
  addStepBtnDisabled: { opacity: 0.45 },
  addStepText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },
  chainPreview: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.auxMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.auxBorder,
    padding: 12,
    marginBottom: 20,
  },
  chainPreviewText: { ...textPresets.caption, color: colors.textDefault, flex: 1, lineHeight: 18 },
  submitBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 52,
    backgroundColor: colors.accent,
    borderRadius: radii.lg,
  },
  submitBtnDisabled: { opacity: 0.5 },
  submitText: { ...textPresets.body, color: colors.white, fontWeight: '700', fontSize: 15 },
});
