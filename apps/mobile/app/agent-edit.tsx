import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createAgentsClient } from '@openAwork/web-client';
import type { ManagedAgentRecord } from '@openAwork/shared';
import { useAuthStore } from '../src/store/auth';
import {
  agentFormValuesFromRecord,
  buildUpdateAgentInput,
  validateAgentUpdateForm,
  type MobileAgentFormValues,
} from '../src/agents/agent-form';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';

/** 编辑 Agent：自定义 Agent 可改名称/描述/提示词/模型，内置 Agent 仅改模型与提示词 */
export default function EditAgentScreen() {
  const { agentId } = useLocalSearchParams<{ agentId?: string }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [agent, setAgent] = useState<ManagedAgentRecord | null>(null);
  const [values, setValues] = useState<MobileAgentFormValues | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadAgent = useCallback(async () => {
    if (!agentId) {
      setError('缺少 Agent 标识');
      setLoading(false);
      return;
    }
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await createAgentsClient(gatewayUrl).list(accessToken);
      const found = list.find((item) => item.id === agentId) ?? null;
      if (!found) {
        setAgent(null);
        setValues(null);
        setError('未找到该 Agent，可能已被删除');
        return;
      }
      setAgent(found);
      setValues(agentFormValuesFromRecord(found));
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载 Agent 失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, agentId, gatewayUrl]);

  useEffect(() => {
    void loadAgent();
  }, [loadAgent]);

  function updateValues(patch: Partial<MobileAgentFormValues>) {
    setValues((previous) => (previous ? { ...previous, ...patch } : previous));
  }

  async function handleSubmit() {
    if (!accessToken || !gatewayUrl || !agent || !values) return;
    const validationError = validateAgentUpdateForm(values, agent.origin);
    if (validationError) {
      Alert.alert('请检查输入', validationError);
      return;
    }
    setSubmitting(true);
    try {
      await createAgentsClient(gatewayUrl).update(
        accessToken,
        agent.id,
        buildUpdateAgentInput(values, agent.origin),
      );
      Alert.alert('已保存', `Agent「${values.label.trim() || agent.label || agent.id}」已更新。`, [
        { text: '返回列表', onPress: () => router.replace('/agents') },
      ]);
    } catch (e) {
      Alert.alert('保存失败', e instanceof Error ? e.message : '请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  async function resetAgent() {
    if (!accessToken || !gatewayUrl || !agent || !agent.resettable) return;
    setSubmitting(true);
    try {
      const updated = await createAgentsClient(gatewayUrl).reset(accessToken, agent.id);
      setAgent(updated);
      setValues(agentFormValuesFromRecord(updated));
      Alert.alert('已恢复', '已恢复默认配置。');
    } catch (e) {
      Alert.alert('恢复失败', e instanceof Error ? e.message : '请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  function confirmReset() {
    if (!agent) return;
    Alert.alert(
      '恢复默认配置',
      `确认将「${agent.label || agent.id}」的模型与提示词覆盖恢复为默认？`,
      [
        { text: '取消', style: 'cancel' },
        { text: '恢复默认', style: 'destructive', onPress: () => void resetAgent() },
      ],
    );
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader title="编辑 Agent" />
      {loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.centerText}>加载中…</Text>
        </View>
      ) : null}

      {!loading && error ? (
        <View style={styles.centerBox}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryBtn}
            onPress={() => {
              setLoading(true);
              void loadAgent();
            }}
          >
            <Text style={styles.retryText}>重试</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {!loading && !error && agent && values ? (
        <ScrollView
          style={styles.container}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          {agent.origin === 'builtin' ? (
            <View style={styles.readonlyCard}>
              <Text style={styles.readonlyTitle}>{agent.label || agent.id}</Text>
              <Text style={styles.readonlyDesc}>{agent.description || '内置 Agent'}</Text>
              <Text style={styles.readonlyHint}>
                内置 Agent 仅支持调整模型与系统提示词；名称、描述与启停由系统维护。
              </Text>
            </View>
          ) : (
            <>
              <Text style={styles.fieldLabel}>名称 *</Text>
              <TextInput
                style={styles.input}
                placeholder="例如：代码审查"
                placeholderTextColor={colors.textSubtle}
                value={values.label}
                onChangeText={(label) => updateValues({ label })}
                maxLength={80}
              />

              <Text style={styles.fieldLabel}>描述</Text>
              <TextInput
                style={styles.input}
                placeholder="这个 Agent 擅长做什么"
                placeholderTextColor={colors.textSubtle}
                value={values.description}
                onChangeText={(description) => updateValues({ description })}
                maxLength={400}
                multiline
              />
            </>
          )}

          <Text style={styles.fieldLabel}>模型（可选）</Text>
          <TextInput
            style={styles.input}
            placeholder="例如 openai/gpt-5，留空保持不变"
            placeholderTextColor={colors.textSubtle}
            value={values.model}
            onChangeText={(model) => updateValues({ model })}
            maxLength={200}
            autoCapitalize="none"
          />

          <Text style={styles.fieldLabel}>系统提示词</Text>
          <TextInput
            style={[styles.input, styles.promptInput]}
            placeholder={
              agent.origin === 'builtin'
                ? '清空后保存将恢复默认提示词'
                : '描述 Agent 的角色、边界与输出要求…'
            }
            placeholderTextColor={colors.textSubtle}
            value={values.systemPrompt}
            onChangeText={(systemPrompt) => updateValues({ systemPrompt })}
            multiline
            textAlignVertical="top"
          />
          {agent.origin === 'builtin' ? (
            <Text style={styles.hint}>清空提示词并保存会移除用户覆盖，回落当前默认提示词。</Text>
          ) : null}

          {agent.origin === 'custom' ? (
            <View style={styles.switchRow}>
              <View style={styles.switchText}>
                <Text style={styles.switchTitle}>启用 Agent</Text>
                <Text style={styles.switchDesc}>关闭后仍会保存，但不会参与会话</Text>
              </View>
              <Switch
                value={values.enabled}
                onValueChange={(enabled) => updateValues({ enabled })}
                trackColor={{ true: colors.accent, false: colors.lineDefault }}
                thumbColor={values.enabled ? colors.white : colors.surface1}
              />
            </View>
          ) : null}

          <TouchableOpacity
            style={[styles.submitBtn, submitting && styles.submitBtnDisabled]}
            onPress={() => void handleSubmit()}
            disabled={submitting}
            activeOpacity={0.8}
          >
            <Ionicons name="checkmark-circle-outline" size={18} color={colors.white} />
            <Text style={styles.submitText}>{submitting ? '保存中…' : '保存修改'}</Text>
          </TouchableOpacity>

          {agent.origin === 'builtin' && agent.resettable ? (
            <TouchableOpacity
              style={[styles.resetBtn, submitting && styles.submitBtnDisabled]}
              onPress={confirmReset}
              disabled={submitting}
              activeOpacity={0.8}
            >
              <Ionicons name="refresh-outline" size={16} color={colors.danger} />
              <Text style={styles.resetText}>恢复默认配置</Text>
            </TouchableOpacity>
          ) : null}
        </ScrollView>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32 },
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
  readonlyCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 14,
    gap: 4,
    marginTop: 8,
    marginBottom: 16,
  },
  readonlyTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  readonlyDesc: { ...textPresets.caption, color: colors.textMuted },
  readonlyHint: { ...textPresets.caption, color: colors.textSubtle, marginTop: 4, lineHeight: 18 },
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
  promptInput: { minHeight: 180 },
  hint: { ...textPresets.caption, color: colors.textSubtle, marginTop: -8, marginBottom: 16 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    marginBottom: 20,
  },
  switchText: { flex: 1, gap: 2 },
  switchTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  switchDesc: { ...textPresets.caption, color: colors.textMuted },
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
  resetBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 44,
    marginTop: 12,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerMuted,
  },
  resetText: { ...textPresets.label, color: colors.danger, fontWeight: '700' },
});
