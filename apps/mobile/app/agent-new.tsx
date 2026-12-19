import { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Switch,
  Alert,
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createAgentsClient } from '@openAwork/web-client';
import { useAuthStore } from '../src/store/auth';
import {
  buildCreateAgentInput,
  validateAgentForm,
  type MobileAgentFormValues,
} from '../src/agents/agent-form';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';

/** 新建自定义 Agent */
export default function NewAgentScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();
  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');
  const [model, setModel] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit() {
    if (!accessToken || !gatewayUrl) {
      Alert.alert('错误', '请先登录并连接网关');
      return;
    }
    const values: MobileAgentFormValues = {
      description,
      enabled,
      label,
      model,
      systemPrompt,
    };
    const validationError = validateAgentForm(values);
    if (validationError) {
      Alert.alert('请检查输入', validationError);
      return;
    }
    setSubmitting(true);
    try {
      await createAgentsClient(gatewayUrl).create(accessToken, buildCreateAgentInput(values));
      Alert.alert('已创建', `Agent「${label.trim()}」已保存。`, [
        { text: '查看列表', onPress: () => router.replace('/agents') },
      ]);
    } catch (error) {
      Alert.alert('创建失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader title="新建 Agent" />
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <Text style={styles.title}>自定义智能体</Text>
        <Text style={styles.subtitle}>
          Agent 会按系统提示词与模型配置参与会话；创建后可在设置中启停或删除。
        </Text>

        <Text style={styles.fieldLabel}>名称 *</Text>
        <TextInput
          style={styles.input}
          placeholder="例如：代码审查"
          placeholderTextColor={colors.textSubtle}
          value={label}
          onChangeText={setLabel}
          maxLength={80}
        />

        <Text style={styles.fieldLabel}>描述</Text>
        <TextInput
          style={styles.input}
          placeholder="这个 Agent 擅长做什么"
          placeholderTextColor={colors.textSubtle}
          value={description}
          onChangeText={setDescription}
          maxLength={400}
          multiline
        />

        <Text style={styles.fieldLabel}>模型（可选）</Text>
        <TextInput
          style={styles.input}
          placeholder="例如 openai/gpt-5，留空使用默认模型"
          placeholderTextColor={colors.textSubtle}
          value={model}
          onChangeText={setModel}
          maxLength={200}
          autoCapitalize="none"
        />

        <Text style={styles.fieldLabel}>系统提示词 *</Text>
        <TextInput
          style={[styles.input, styles.promptInput]}
          placeholder="描述 Agent 的角色、边界与输出要求…"
          placeholderTextColor={colors.textSubtle}
          value={systemPrompt}
          onChangeText={setSystemPrompt}
          multiline
          textAlignVertical="top"
        />

        <View style={styles.switchRow}>
          <View style={styles.switchText}>
            <Text style={styles.switchTitle}>创建后立即启用</Text>
            <Text style={styles.switchDesc}>关闭后仍会保存，但不会参与会话</Text>
          </View>
          <Switch
            value={enabled}
            onValueChange={setEnabled}
            trackColor={{ true: colors.accent, false: colors.lineDefault }}
            thumbColor={enabled ? colors.white : colors.surface1}
          />
        </View>

        <TouchableOpacity
          style={[styles.submitBtn, submitting && { opacity: 0.5 }]}
          onPress={() => void handleSubmit()}
          disabled={submitting}
          activeOpacity={0.8}
        >
          <Ionicons name="checkmark-circle-outline" size={18} color={colors.white} />
          <Text style={styles.submitText}>{submitting ? '创建中…' : '创建 Agent'}</Text>
        </TouchableOpacity>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32 },
  title: { ...textPresets.title, color: colors.textStrong, marginTop: 8 },
  subtitle: { ...textPresets.body, color: colors.textMuted, marginTop: 6, marginBottom: 20 },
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
  promptInput: { minHeight: 140 },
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
  submitText: { ...textPresets.body, color: colors.white, fontWeight: '700', fontSize: 15 },
});
