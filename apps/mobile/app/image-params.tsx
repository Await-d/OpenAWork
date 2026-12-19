import { useEffect, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  TextInput,
  ActivityIndicator,
  Alert,
} from 'react-native';
import {
  IMAGE_GENERATION_COUNT_RANGE,
  IMAGE_GENERATION_QUALITY_OPTIONS,
  IMAGE_GENERATION_SIZE_PRESET_GROUPS,
  resolveImageGenerationSizePresetId,
  validateImageGenerationSize,
  type ImageGenerationBackground,
  type ImageGenerationModeration,
  type ImageGenerationOutputFormat,
  type ImageGenerationQuality,
} from '@openAwork/shared';

/** 可选的生成张数档位（官方 `n`），与生图面板共用同一区间定义。 */
const COUNT_VALUES: number[] = Array.from(
  { length: IMAGE_GENERATION_COUNT_RANGE.max - IMAGE_GENERATION_COUNT_RANGE.min + 1 },
  (_unused, index) => IMAGE_GENERATION_COUNT_RANGE.min + index,
);
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';
import {
  DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS,
  loadImageGenerationDefaults,
  saveImageGenerationDefaults,
} from '../src/store/providerPersistence';

/** 自定义尺寸按钮的占位值，确保它不是任何内置预设。 */
const CUSTOM_SIZE_PLACEHOLDER = '1280x720';

/** S09: 图片参数编辑 */
export default function ImageParamsScreen() {
  const [size, setSize] = useState(DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS.size);
  const [quality, setQuality] = useState<ImageGenerationQuality>(
    DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS.quality,
  );
  const [format, setFormat] = useState<ImageGenerationOutputFormat>(
    DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS.outputFormat,
  );
  const [background, setBackground] = useState<ImageGenerationBackground>(
    DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS.background,
  );
  const [moderation, setModeration] = useState<ImageGenerationModeration>(
    DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS.moderation,
  );
  const [count, setCount] = useState<number>(DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS.count);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadImageGenerationDefaults()
      .then((defaults) => {
        if (cancelled) return;
        setSize(defaults.size);
        setQuality(defaults.quality);
        setFormat(defaults.outputFormat);
        setBackground(defaults.background);
        setModeration(defaults.moderation);
        setCount(defaults.count);
        setLoaded(true);
      })
      .catch((error: unknown) => {
        console.warn('[image-params] 读取默认参数失败', error);
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const sizeValidation = validateImageGenerationSize(size);

  async function handleSave() {
    if (!sizeValidation.valid) {
      Alert.alert('尺寸无效', sizeValidation.message ?? '请输入合法尺寸');
      return;
    }
    setSaving(true);
    try {
      await saveImageGenerationDefaults({
        size,
        quality,
        outputFormat: format,
        background,
        moderation,
        count,
      });
      Alert.alert('已保存', '图片生成默认参数已保存，图片工作台将使用这些参数。');
    } catch (error) {
      Alert.alert('保存失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setSaving(false);
    }
  }

  async function resetToDefaults() {
    const defaults = { ...DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS };
    setSize(defaults.size);
    setQuality(defaults.quality);
    setFormat(defaults.outputFormat);
    setBackground(defaults.background);
    setModeration(defaults.moderation);
    setCount(defaults.count);
    setSaving(true);
    try {
      await saveImageGenerationDefaults(defaults);
      Alert.alert('已恢复默认', '图片生成参数已恢复为默认值并保存。');
    } catch (error) {
      Alert.alert('恢复失败', error instanceof Error ? error.message : '请稍后重试');
    } finally {
      setSaving(false);
    }
  }

  function handleResetToDefaults() {
    Alert.alert(
      '恢复默认参数',
      '将尺寸、质量、格式、背景、审核与张数恢复为默认值，并保存为默认参数。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '恢复默认',
          style: 'destructive',
          onPress: () => {
            void resetToDefaults();
          },
        },
      ],
    );
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <ScreenHeader title="图片参数" />

        <Text style={styles.title}>生成参数</Text>
        <Text style={styles.subtitle}>调整并保存尺寸、质量、格式等默认参数。</Text>

        {/* Size presets */}
        <Text style={styles.sectionTitle}>尺寸</Text>
        {IMAGE_GENERATION_SIZE_PRESET_GROUPS.map((group) => (
          <View key={group.tier} style={styles.presetGroup}>
            <Text style={styles.presetLabel}>
              {group.label} — {group.description}
            </Text>
            <View style={styles.chipRow}>
              {group.presets.map((preset) => (
                <TouchableOpacity
                  key={preset.id}
                  style={[
                    styles.chip,
                    resolveImageGenerationSizePresetId(size) === preset.id && styles.chipActive,
                  ]}
                  onPress={() => setSize(preset.size)}
                >
                  <Text
                    style={[
                      styles.chipText,
                      resolveImageGenerationSizePresetId(size) === preset.id &&
                        styles.chipTextActive,
                    ]}
                  >
                    {preset.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ))}
        <TouchableOpacity
          style={[
            styles.chip,
            resolveImageGenerationSizePresetId(size) === 'custom' && styles.chipActive,
          ]}
          onPress={() => setSize(CUSTOM_SIZE_PLACEHOLDER)}
        >
          <Text
            style={[
              styles.chipText,
              resolveImageGenerationSizePresetId(size) === 'custom' && styles.chipTextActive,
            ]}
          >
            自定义
          </Text>
        </TouchableOpacity>
        <TextInput
          style={styles.input}
          value={size}
          onChangeText={setSize}
          placeholder="2560x1440"
          placeholderTextColor={colors.textSubtle}
          autoCapitalize="none"
        />
        <Text style={[styles.hint, !sizeValidation.valid && { color: colors.danger }]}>
          {sizeValidation.valid ? '最长边 ≤ 3840、宽高为 16 的倍数' : sizeValidation.message}
        </Text>

        {/* Quality */}
        <Text style={styles.sectionTitle}>质量</Text>
        <View style={styles.chipRow}>
          {IMAGE_GENERATION_QUALITY_OPTIONS.map((option) => (
            <TouchableOpacity
              key={option.value}
              style={[styles.chip, quality === option.value && styles.chipActive]}
              onPress={() => setQuality(option.value)}
            >
              <Text style={[styles.chipText, quality === option.value && styles.chipTextActive]}>
                {option.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
        <Text style={styles.hint}>极高 / 最高仅 GPT Image 2.5 支持，其他模型会自动收敛。</Text>

        {/* Format */}
        <Text style={styles.sectionTitle}>格式</Text>
        <View style={styles.chipRow}>
          {(['png', 'jpeg', 'webp'] as const).map((f) => (
            <TouchableOpacity
              key={f}
              style={[styles.chip, format === f && styles.chipActive]}
              onPress={() => setFormat(f)}
            >
              <Text style={[styles.chipText, format === f && styles.chipTextActive]}>
                {f.toUpperCase()}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* Background */}
        <Text style={styles.sectionTitle}>背景</Text>
        <View style={styles.chipRow}>
          {(['auto', 'opaque', 'transparent'] as const).map((bg) => (
            <TouchableOpacity
              key={bg}
              style={[styles.chip, background === bg && styles.chipActive]}
              onPress={() => setBackground(bg)}
            >
              <Text style={[styles.chipText, background === bg && styles.chipTextActive]}>
                {bg === 'auto' ? '自动' : bg === 'opaque' ? '不透明' : '透明'}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
        {background === 'transparent' && format === 'jpeg' && (
          <Text style={styles.hint}>透明背景需要 PNG 或 WebP，JPEG 不支持。</Text>
        )}

        {/* Moderation */}
        <Text style={styles.sectionTitle}>内容审核</Text>
        <View style={styles.chipRow}>
          {(['auto', 'low'] as const).map((level) => (
            <TouchableOpacity
              key={level}
              style={[styles.chip, moderation === level && styles.chipActive]}
              onPress={() => setModeration(level)}
            >
              <Text style={[styles.chipText, moderation === level && styles.chipTextActive]}>
                {level === 'auto' ? '标准' : '宽松'}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* Count */}
        <Text style={styles.sectionTitle}>张数</Text>
        <View style={styles.chipRow}>
          {COUNT_VALUES.map((value) => (
            <TouchableOpacity
              key={value}
              style={[styles.chip, count === value && styles.chipActive]}
              onPress={() => setCount(value)}
            >
              <Text style={[styles.chipText, count === value && styles.chipTextActive]}>
                {value} 张
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* Summary */}
        <View style={styles.summaryCard}>
          <Text style={styles.summaryTitle}>当前参数</Text>
          <Text style={styles.summaryLine}>尺寸：{size}</Text>
          <Text style={styles.summaryLine}>质量：{quality}</Text>
          <Text style={styles.summaryLine}>格式：{format.toUpperCase()}</Text>
          <Text style={styles.summaryLine}>
            背景：{background === 'auto' ? '自动' : background === 'opaque' ? '不透明' : '透明'}
          </Text>
          <Text style={styles.summaryLine}>审核：{moderation === 'auto' ? '标准' : '宽松'}</Text>
          <Text style={styles.summaryLine}>张数：{count} 张</Text>
        </View>

        <TouchableOpacity
          style={[styles.resetBtn, (!loaded || saving) && styles.saveBtnDisabled]}
          onPress={handleResetToDefaults}
          disabled={!loaded || saving}
          activeOpacity={0.8}
        >
          <Text style={styles.resetBtnText}>恢复默认</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[
            styles.saveBtn,
            (!loaded || saving || !sizeValidation.valid) && styles.saveBtnDisabled,
          ]}
          onPress={() => void handleSave()}
          disabled={!loaded || saving || !sizeValidation.valid}
          activeOpacity={0.8}
        >
          {saving ? (
            <ActivityIndicator color={colors.white} />
          ) : (
            <Text style={styles.saveBtnText}>保存为默认参数</Text>
          )}
        </TouchableOpacity>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { padding: 16, paddingBottom: 32 },

  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: 44,
    marginBottom: 8,
    marginTop: 16,
  },
  backBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...textPresets.cardTitle, color: colors.textStrong },

  title: { ...textPresets.title, color: colors.textStrong, fontSize: 22 },
  subtitle: { ...textPresets.body, color: colors.textMuted, marginTop: 4, marginBottom: 16 },

  sectionTitle: {
    ...textPresets.subheading,
    color: colors.textStrong,
    marginTop: 16,
    marginBottom: 8,
  },
  presetGroup: { marginBottom: 8 },
  presetLabel: { ...textPresets.caption, color: colors.textMuted, marginBottom: 6 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  chipActive: { borderColor: colors.contrastBorder, backgroundColor: colors.contrastMuted },
  chipText: { ...textPresets.caption, color: colors.textMuted },
  chipTextActive: { color: colors.contrast, fontWeight: '600' },
  input: {
    backgroundColor: colors.surface2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 10,
    color: colors.textStrong,
    fontSize: 14,
    marginBottom: 4,
  },
  hint: { ...textPresets.caption, color: colors.textMuted, marginBottom: 8 },

  summaryCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 14,
    gap: 4,
    marginTop: 16,
  },
  summaryTitle: { ...textPresets.label, color: colors.textStrong, marginBottom: 4 },
  summaryLine: { ...textPresets.bodySmall, color: colors.textMuted },

  saveBtn: {
    height: 48,
    borderRadius: radii.lg,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 16,
  },
  resetBtn: {
    height: 44,
    borderRadius: radii.lg,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 12,
  },
  resetBtnText: { ...textPresets.label, color: colors.textDefault, fontWeight: '600' },
  saveBtnDisabled: { opacity: 0.5 },
  saveBtnText: { ...textPresets.label, color: colors.white, fontWeight: '700' },
});
