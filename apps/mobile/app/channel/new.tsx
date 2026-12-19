import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createChannelsClient } from '@openAwork/web-client';
import { useAuthStore } from '../../src/store/auth';
import {
  buildChannelCreatePayload,
  parseChannelDescriptors,
  type ChannelDescriptorView,
} from '../../src/channels/channel-descriptors';
import { colors } from '../../src/theme/colors';
import { radii } from '../../src/theme/radii';
import { textPresets } from '../../src/theme/typography';
import { Screen } from '../../src/components/Screen';
import { ScreenHeader } from '../../src/components/ui';

function validateChannelForm(
  descriptor: ChannelDescriptorView,
  name: string,
  config: Record<string, string>,
): string | null {
  if (name.trim().length === 0) return '请输入渠道名称';
  if (name.trim().length > 80) return '渠道名称不能超过 80 个字符';
  for (const field of descriptor.configSchema) {
    if (field.required && (config[field.key] ?? '').trim().length === 0) {
      return `请填写 ${field.label}`;
    }
  }
  return null;
}

/** 新建消息渠道 — 从网关描述符动态生成配置表单 */
export default function NewChannelScreen() {
  const { type } = useLocalSearchParams<{ type?: string }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [descriptors, setDescriptors] = useState<ChannelDescriptorView[]>([]);
  const [selectedType, setSelectedType] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [configValues, setConfigValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void createChannelsClient(gatewayUrl)
      .listDescriptors(accessToken)
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseChannelDescriptors(raw);
        setDescriptors(parsed);
        if (parsed.length === 0) {
          setError('网关未返回可用的渠道类型');
          return;
        }
        const preset = typeof type === 'string' ? parsed.find((item) => item.type === type) : null;
        setSelectedType(preset ? preset.type : null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : '加载渠道类型失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, gatewayUrl, type]);

  const selectedDescriptor = useMemo(
    () => descriptors.find((item) => item.type === selectedType) ?? null,
    [descriptors, selectedType],
  );

  const selectDescriptor = useCallback((descriptor: ChannelDescriptorView) => {
    setSelectedType(descriptor.type);
    setConfigValues({});
    setName('');
  }, []);

  const updateField = useCallback((key: string, value: string) => {
    setConfigValues((prev) => ({ ...prev, [key]: value }));
  }, []);

  async function handleSubmit() {
    if (!accessToken || !gatewayUrl) {
      Alert.alert('错误', '请先登录并连接网关');
      return;
    }
    if (!selectedDescriptor) {
      Alert.alert('提示', '请先选择渠道平台');
      return;
    }
    const validationError = validateChannelForm(selectedDescriptor, name, configValues);
    if (validationError) {
      Alert.alert('请检查输入', validationError);
      return;
    }

    const config: Record<string, string> = {};
    for (const field of selectedDescriptor.configSchema) {
      const value = (configValues[field.key] ?? '').trim();
      if (value.length > 0) {
        config[field.key] = value;
      }
    }

    setSubmitting(true);
    try {
      const created = await createChannelsClient(gatewayUrl).create(
        accessToken,
        buildChannelCreatePayload({
          config,
          descriptor: selectedDescriptor,
          name,
        }),
      );
      const createdId = typeof created['id'] === 'string' ? created['id'] : null;
      Alert.alert(
        '渠道已创建',
        `「${name.trim()}」已保存${created['status'] === 'error' ? '，但启动失败，请检查配置' : ''}。`,
        [
          {
            text: createdId ? '查看配置' : '返回渠道列表',
            onPress: () => {
              router.replace(createdId ? `/channel/${createdId}` : '/channels');
            },
          },
        ],
      );
    } catch (e) {
      Alert.alert('创建失败', e instanceof Error ? e.message : '请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader title="添加渠道" />
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <Text style={styles.subtitle}>
          选择渠道平台并填写必要配置；创建后会按默认设置自动启动，可继续在渠道配置中调整。
        </Text>

        {loading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>加载渠道类型…</Text>
          </View>
        ) : null}

        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity style={styles.retryBtn} onPress={() => router.replace('/channels')}>
              <Text style={styles.retryText}>返回渠道列表</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {!loading && !error && descriptors.length > 0 ? (
          <>
            <Text style={styles.sectionTitle}>选择平台</Text>
            <View style={styles.platformGrid}>
              {descriptors.map((descriptor) => {
                const isActive = selectedType === descriptor.type;
                return (
                  <TouchableOpacity
                    key={descriptor.type}
                    style={[styles.platformCard, isActive && styles.platformCardActive]}
                    onPress={() => selectDescriptor(descriptor)}
                    activeOpacity={0.7}
                  >
                    <Ionicons
                      name="radio-outline"
                      size={18}
                      color={isActive ? colors.accent : colors.textMuted}
                    />
                    <Text style={[styles.platformName, isActive && styles.platformNameActive]}>
                      {descriptor.displayName}
                    </Text>
                    {isActive ? (
                      <Ionicons name="checkmark-circle" size={16} color={colors.accent} />
                    ) : null}
                  </TouchableOpacity>
                );
              })}
            </View>

            {selectedDescriptor ? (
              <>
                {selectedDescriptor.description ? (
                  <Text style={styles.descriptorDesc}>{selectedDescriptor.description}</Text>
                ) : null}

                <Text style={styles.fieldLabel}>渠道名称 *</Text>
                <TextInput
                  style={styles.input}
                  placeholder={`例如：${selectedDescriptor.displayName}`}
                  placeholderTextColor={colors.textSubtle}
                  value={name}
                  onChangeText={setName}
                  maxLength={80}
                />

                {selectedDescriptor.configSchema.map((field) => (
                  <View key={field.key}>
                    <Text style={styles.fieldLabel}>
                      {field.label}
                      {field.required ? ' *' : ''}
                    </Text>
                    <TextInput
                      style={styles.input}
                      placeholder={field.placeholder ?? `请输入 ${field.label}`}
                      placeholderTextColor={colors.textSubtle}
                      value={configValues[field.key] ?? ''}
                      onChangeText={(value) => updateField(field.key, value)}
                      secureTextEntry={field.secret}
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                    {field.description ? (
                      <Text style={styles.fieldDesc}>{field.description}</Text>
                    ) : null}
                  </View>
                ))}

                <TouchableOpacity
                  style={[styles.submitBtn, submitting && { opacity: 0.5 }]}
                  onPress={() => void handleSubmit()}
                  disabled={submitting}
                  activeOpacity={0.8}
                >
                  <Ionicons name="add-circle-outline" size={18} color={colors.white} />
                  <Text style={styles.submitText}>{submitting ? '创建中…' : '创建渠道'}</Text>
                </TouchableOpacity>
              </>
            ) : (
              <Text style={styles.pickHint}>请选择一个平台后填写配置。</Text>
            )}
          </>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32 },
  subtitle: { ...textPresets.body, color: colors.textMuted, marginTop: 6, marginBottom: 16 },
  loadingBox: { alignItems: 'center', paddingVertical: 32, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },
  errorBox: { alignItems: 'center', paddingVertical: 32, gap: 10 },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.md,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  retryText: { ...textPresets.label, color: colors.textDefault, fontWeight: '700' },
  sectionTitle: {
    ...textPresets.subheading,
    color: colors.textStrong,
    marginBottom: 8,
  },
  platformGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  platformCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  platformCardActive: { borderColor: colors.accentBorder, backgroundColor: colors.accentMuted },
  platformName: { ...textPresets.caption, color: colors.textMuted },
  platformNameActive: { color: colors.accent, fontWeight: '700' },
  descriptorDesc: {
    ...textPresets.caption,
    color: colors.textMuted,
    marginBottom: 12,
    lineHeight: 18,
  },
  fieldLabel: { ...textPresets.label, color: colors.textMuted, marginBottom: 6, marginTop: 4 },
  input: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 14,
    color: colors.textStrong,
    fontSize: 15,
    marginBottom: 12,
  },
  fieldDesc: { ...textPresets.caption, color: colors.textSubtle, marginTop: -8, marginBottom: 12 },
  pickHint: { ...textPresets.body, color: colors.textMuted, textAlign: 'center', marginTop: 24 },
  submitBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 52,
    backgroundColor: colors.accent,
    borderRadius: radii.lg,
    marginTop: 8,
  },
  submitText: { ...textPresets.body, color: colors.white, fontWeight: '700', fontSize: 15 },
});
