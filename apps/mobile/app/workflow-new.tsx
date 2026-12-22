import { useCallback, useEffect, useMemo, useState } from 'react';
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
import {
  createWorkflowsClient,
  type WorkflowNodeRecord,
  type WorkflowTemplateRecord,
} from '@openAwork/web-client';
import { useAuthStore } from '../src/store/auth';
import {
  addWorkflowTemplateStep,
  buildCreateWorkflowTemplateInput,
  buildUpdateWorkflowTemplateInput,
  createEmptyWorkflowTemplateDraft,
  inspectWorkflowTemplateGraph,
  removeWorkflowTemplateStep,
  sanitizeWorkflowNodeLabelEdit,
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

function workflowNodeTypeLabel(type: WorkflowNodeRecord['type']): string {
  switch (type) {
    case 'start':
      return '开始';
    case 'end':
      return '结束';
    case 'prompt':
      return '提示词';
    case 'tool':
      return '工具';
    case 'condition':
      return '条件';
    case 'subagent':
      return '子代理';
    default:
      return type;
  }
}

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
  const [nodeLabelEdits, setNodeLabelEdits] = useState<Map<string, string>>(() => new Map());
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editingNodeLabel, setEditingNodeLabel] = useState('');
  const [editingNodeError, setEditingNodeError] = useState<string | null>(null);
  const graphSummary = useMemo(
    () =>
      originalTemplate
        ? inspectWorkflowTemplateGraph(originalTemplate.nodes, originalTemplate.edges)
        : null,
    [originalTemplate],
  );
  const isComplexTemplate = isEditMode && graphSummary !== null && !graphSummary.linear;
  const nodeLabelById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const node of originalTemplate?.nodes ?? []) {
      const label = nodeLabelEdits.get(node.id) ?? node.label ?? '';
      labels.set(node.id, label.trim() || node.id);
    }
    return labels;
  }, [nodeLabelEdits, originalTemplate]);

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
      setNodeLabelEdits(new Map());
      setEditingNodeId(null);
      setEditingNodeLabel('');
      setEditingNodeError(null);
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

  function startEditingNodeLabel(node: WorkflowNodeRecord) {
    setEditingNodeId(node.id);
    setEditingNodeLabel(nodeLabelEdits.get(node.id) ?? node.label ?? '');
    setEditingNodeError(null);
  }

  function cancelEditingNodeLabel() {
    setEditingNodeId(null);
    setEditingNodeLabel('');
    setEditingNodeError(null);
  }

  function saveEditingNodeLabel(node: WorkflowNodeRecord) {
    const result = sanitizeWorkflowNodeLabelEdit(editingNodeLabel);
    if (!result.ok) {
      setEditingNodeError(result.error);
      return;
    }
    setNodeLabelEdits((previous) => {
      const next = new Map(previous);
      if (result.label === (node.label ?? '')) {
        next.delete(node.id);
      } else {
        next.set(node.id, result.label);
      }
      return next;
    });
    setEditingNodeId(null);
    setEditingNodeLabel('');
    setEditingNodeError(null);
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
        input = buildUpdateWorkflowTemplateInput(
          draft,
          originalTemplate,
          isComplexTemplate ? nodeLabelEdits : undefined,
        );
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
        setNodeLabelEdits(new Map());
        setEditingNodeId(null);
        setEditingNodeLabel('');
        setEditingNodeError(null);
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
          <Text style={styles.title}>
            {isEditMode
              ? isComplexTemplate
                ? '查看复杂工作流结构'
                : '调整工作流步骤'
              : '编排线性工作流'}
          </Text>
          <Text style={styles.subtitle}>
            {isEditMode
              ? isComplexTemplate
                ? '该模板包含分支、汇合或非线性连线，移动端仅支持修改名称、描述与节点标签；保存时节点顺序、类型、坐标、连线、metadata 与分类会原样保留，增删或重排步骤请在桌面端工作流画布中完成。'
                : '移动端按线性步骤重排节点；模板原分类与桌面端元数据会在保存时保留。'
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
              ? isComplexTemplate
                ? '模板分类创建后不可修改；保存时会保留原分类、metadata 与完整图结构。'
                : '模板分类创建后不可修改，保存时会保留原分类与元数据。'
              : draft.category === 'team-playbook'
                ? '团队工作流会出现在桌面端团队模板与工作流画布中。'
                : '通用工作流仅用于工作流画布，不参与团队模板选择。'}
          </Text>

          {isComplexTemplate && originalTemplate && graphSummary ? (
            <>
              <View style={styles.stepsHeader}>
                <Text style={styles.fieldLabel}>模板结构（只读）</Text>
                <Text style={styles.stepsCount}>
                  {graphSummary.nodeCount} 节点 · {graphSummary.edgeCount} 连线
                </Text>
              </View>
              <View style={styles.complexNotice}>
                <Ionicons name="lock-closed-outline" size={16} color={colors.aux} />
                <Text style={styles.complexNoticeText}>
                  复杂分支结构无法在移动端增删、重排或重新连线；可点击节点右侧「编辑标签」修改显示名称，其余结构编辑请在桌面端工作流画布中完成。
                </Text>
              </View>
              <Text style={styles.structureSummary}>
                根节点 {graphSummary.rootCount} · 终止节点 {graphSummary.terminalCount} · 分支{' '}
                {graphSummary.branchCount} · 汇合 {graphSummary.mergeCount}
                {graphSummary.isolatedNodeCount > 0
                  ? ` · 孤立节点 ${graphSummary.isolatedNodeCount}`
                  : ''}
                {graphSummary.hasCycle ? ' · 含环路' : ''}
              </Text>
              <View style={styles.structureCard}>
                {originalTemplate.nodes.map((node, index) => {
                  const nodeEditing = editingNodeId === node.id;
                  const effectiveLabel = nodeLabelEdits.get(node.id) ?? node.label ?? '';
                  return (
                    <View key={`node-${node.id}-${index}`} style={styles.structureNodeRow}>
                      <View style={styles.stepIndex}>
                        <Text style={styles.stepIndexText}>{index + 1}</Text>
                      </View>
                      <View style={styles.structureNodeBody}>
                        {nodeEditing ? (
                          <View style={styles.nodeEditor}>
                            <TextInput
                              style={styles.nodeLabelInput}
                              placeholder="节点标签"
                              placeholderTextColor={colors.textSubtle}
                              value={editingNodeLabel}
                              onChangeText={(value) => {
                                setEditingNodeLabel(value);
                                if (editingNodeError) setEditingNodeError(null);
                              }}
                              maxLength={WORKFLOW_TEMPLATE_LIMITS.nodeLabelMax}
                              editable={!submitting}
                              autoFocus
                            />
                            {editingNodeError ? (
                              <Text style={styles.nodeEditError}>{editingNodeError}</Text>
                            ) : null}
                            <View style={styles.nodeEditActions}>
                              <TouchableOpacity
                                style={styles.nodeEditSaveBtn}
                                onPress={() => saveEditingNodeLabel(node)}
                                disabled={submitting}
                                activeOpacity={0.75}
                                accessibilityLabel={`保存节点 ${node.id} 标签`}
                              >
                                <Text style={styles.nodeEditSaveText}>保存</Text>
                              </TouchableOpacity>
                              <TouchableOpacity
                                style={styles.nodeEditCancelBtn}
                                onPress={cancelEditingNodeLabel}
                                disabled={submitting}
                                activeOpacity={0.75}
                                accessibilityLabel={`取消编辑节点 ${node.id} 标签`}
                              >
                                <Text style={styles.nodeEditCancelText}>取消</Text>
                              </TouchableOpacity>
                            </View>
                            <Text style={styles.structureNodeMeta}>
                              {workflowNodeTypeLabel(node.type)} · {node.id}
                            </Text>
                          </View>
                        ) : (
                          <>
                            <Text style={styles.structureNodeLabel}>
                              {effectiveLabel.trim().length > 0 ? effectiveLabel : '（未命名节点）'}
                            </Text>
                            <Text style={styles.structureNodeMeta}>
                              {workflowNodeTypeLabel(node.type)} · {node.id}
                            </Text>
                          </>
                        )}
                      </View>
                      {!nodeEditing ? (
                        <TouchableOpacity
                          style={styles.nodeEditBtn}
                          onPress={() => startEditingNodeLabel(node)}
                          disabled={submitting}
                          activeOpacity={0.75}
                          accessibilityLabel={`编辑节点 ${node.id} 标签`}
                        >
                          <Ionicons name="create-outline" size={14} color={colors.accent} />
                          <Text style={styles.nodeEditBtnText}>编辑标签</Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  );
                })}
                {originalTemplate.edges.length > 0 ? (
                  <View style={styles.structureEdgeSection}>
                    <Text style={styles.structureEdgeHeader}>
                      连线（{originalTemplate.edges.length}）
                    </Text>
                    {originalTemplate.edges.map((edge, index) => (
                      <Text key={`edge-${edge.id}-${index}`} style={styles.structureEdgeText}>
                        {nodeLabelById.get(edge.source) ?? edge.source} →{' '}
                        {nodeLabelById.get(edge.target) ?? edge.target}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            </>
          ) : (
            <>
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
            </>
          )}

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
  complexNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: colors.auxMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.auxBorder,
    padding: 12,
    marginBottom: 12,
  },
  complexNoticeText: {
    ...textPresets.caption,
    color: colors.textDefault,
    flex: 1,
    lineHeight: 18,
  },
  structureSummary: {
    ...textPresets.caption,
    color: colors.textMuted,
    marginBottom: 12,
    lineHeight: 18,
  },
  structureCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    marginBottom: 20,
    gap: 10,
  },
  structureNodeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  structureNodeBody: { flex: 1 },
  structureNodeLabel: { ...textPresets.body, color: colors.textStrong },
  structureNodeMeta: { ...textPresets.caption, color: colors.textMuted, marginTop: 2 },
  nodeEditBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  nodeEditBtnText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },
  nodeEditor: { gap: 6 },
  nodeLabelInput: {
    backgroundColor: colors.surface2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.textStrong,
    fontSize: 14,
  },
  nodeEditError: { ...textPresets.caption, color: colors.danger },
  nodeEditActions: { flexDirection: 'row', gap: 8 },
  nodeEditSaveBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
  },
  nodeEditSaveText: { ...textPresets.caption, color: colors.white, fontWeight: '700' },
  nodeEditCancelBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  nodeEditCancelText: { ...textPresets.caption, color: colors.textMuted, fontWeight: '600' },
  structureEdgeSection: {
    borderTopWidth: 1,
    borderTopColor: colors.lineDefault,
    paddingTop: 10,
    gap: 4,
  },
  structureEdgeHeader: { ...textPresets.label, color: colors.textMuted },
  structureEdgeText: { ...textPresets.caption, color: colors.textDefault, lineHeight: 18 },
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
