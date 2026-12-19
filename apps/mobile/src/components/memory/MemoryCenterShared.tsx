import type { ReactNode } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type TextInputProps,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../../theme/colors';
import { radii } from '../../theme/radii';
import { layoutSpacing } from '../../theme/spacing';
import { textPresets } from '../../theme/typography';

export function LoadingBlock({ label }: { label: string }) {
  return (
    <View style={styles.loadingBlock}>
      <ActivityIndicator color={colors.accent} />
      <Text style={styles.loadingText}>{label}</Text>
    </View>
  );
}

export function ErrorBlock({
  message,
  onRetry,
  retryLabel = '重试',
}: {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  return (
    <View style={styles.errorBlock} accessibilityRole="alert">
      <Text style={styles.errorText}>{message}</Text>
      {onRetry ? (
        <TouchableOpacity style={styles.retryButton} onPress={onRetry} activeOpacity={0.75}>
          <Text style={styles.retryButtonText}>{retryLabel}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export function EmptyBlock({
  icon,
  title,
  description,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  description?: string;
}) {
  return (
    <View style={styles.emptyBlock}>
      <Ionicons name={icon} size={38} color={colors.textSubtle} />
      <Text style={styles.emptyTitle}>{title}</Text>
      {description ? <Text style={styles.emptyDescription}>{description}</Text> : null}
    </View>
  );
}

export type StatusBannerTone = 'success' | 'error' | 'info';

export function StatusBanner({
  tone,
  message,
  onDismiss,
}: {
  tone: StatusBannerTone;
  message: string;
  onDismiss?: () => void;
}) {
  const palette =
    tone === 'success'
      ? { bg: colors.successMuted, border: colors.successBorder, text: colors.success }
      : tone === 'error'
        ? { bg: colors.dangerMuted, border: colors.dangerBorder, text: colors.danger }
        : { bg: colors.accentMuted, border: colors.accentBorder, text: colors.accent };
  return (
    <View
      style={[styles.banner, { backgroundColor: palette.bg, borderColor: palette.border }]}
      accessibilityRole={tone === 'error' ? 'alert' : 'text'}
    >
      <Text style={[styles.bannerText, { color: palette.text }]}>{message}</Text>
      {onDismiss ? (
        <TouchableOpacity
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel="关闭提示"
          hitSlop={8}
        >
          <Ionicons name="close" size={16} color={palette.text} />
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export function FormField({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      {children}
      {error ? (
        <Text style={styles.fieldError} accessibilityRole="alert">
          {error}
        </Text>
      ) : hint ? (
        <Text style={styles.fieldHint}>{hint}</Text>
      ) : null}
    </View>
  );
}

export function MemoryTextInput({ style, multiline, ...rest }: TextInputProps) {
  return (
    <TextInput
      placeholderTextColor={colors.textSubtle}
      selectionColor={colors.accent}
      autoCapitalize="none"
      autoCorrect={false}
      multiline={multiline}
      textAlignVertical={multiline ? 'top' : 'center'}
      style={[styles.input, multiline ? styles.inputMultiline : null, style]}
      {...rest}
    />
  );
}

export function ActionChipButton({
  label,
  onPress,
  tone = 'accent',
  disabled,
}: {
  label: string;
  onPress: () => void;
  tone?: 'accent' | 'default' | 'danger' | 'success';
  disabled?: boolean;
}) {
  const palette =
    tone === 'danger'
      ? { border: colors.dangerBorder, bg: colors.dangerMuted, text: colors.danger }
      : tone === 'success'
        ? { border: colors.successBorder, bg: colors.successMuted, text: colors.success }
        : tone === 'default'
          ? { border: colors.lineDefault, bg: colors.surface2, text: colors.textDefault }
          : { border: colors.accentBorder, bg: colors.accentMuted, text: colors.accent };
  return (
    <TouchableOpacity
      style={[
        styles.actionChip,
        { backgroundColor: palette.bg, borderColor: palette.border },
        disabled ? styles.disabled : null,
      ]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.7}
      accessibilityRole="button"
    >
      <Text style={[styles.actionChipText, { color: palette.text }]}>{label}</Text>
    </TouchableOpacity>
  );
}

export const memoryCenterStyles = StyleSheet.create({
  scrollContent: {
    paddingHorizontal: layoutSpacing.pageHorizontal,
    paddingBottom: 36,
    gap: layoutSpacing.sectionGap,
  },
  sectionGap: {
    gap: layoutSpacing.sectionGap,
  },
  cardGap: {
    gap: 8,
  },
  rowWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  mutedText: {
    ...textPresets.caption,
    color: colors.textMuted,
  },
  bodyText: {
    ...textPresets.bodySmall,
    color: colors.textDefault,
  },
  strongText: {
    ...textPresets.cardTitle,
    color: colors.textStrong,
  },
  selectableValue: {
    ...textPresets.bodySmall,
    color: colors.textStrong,
    lineHeight: 19,
  },
  divider: {
    height: 1,
    backgroundColor: colors.lineSubtle,
    marginVertical: 2,
  },
  footerText: {
    ...textPresets.caption,
    color: colors.textMuted,
    textAlign: 'center',
  },
  inlineLink: {
    ...textPresets.label,
    color: colors.accent,
  },
});

const styles = StyleSheet.create({
  loadingBlock: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 28,
  },
  loadingText: {
    ...textPresets.bodySmall,
    color: colors.textMuted,
  },
  errorBlock: {
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerMuted,
    borderRadius: radii.md,
    padding: 12,
    gap: 8,
    alignItems: 'flex-start',
  },
  errorText: {
    ...textPresets.bodySmall,
    color: colors.danger,
  },
  retryButton: {
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  retryButtonText: {
    ...textPresets.label,
    color: colors.accent,
    fontWeight: '700',
  },
  emptyBlock: {
    alignItems: 'center',
    gap: 8,
    paddingVertical: 30,
    paddingHorizontal: 16,
  },
  emptyTitle: {
    ...textPresets.subheading,
    color: colors.textStrong,
  },
  emptyDescription: {
    ...textPresets.bodySmall,
    color: colors.textMuted,
    textAlign: 'center',
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  bannerText: {
    ...textPresets.bodySmall,
    flex: 1,
  },
  field: {
    gap: 6,
  },
  fieldLabel: {
    ...textPresets.label,
    color: colors.textDefault,
  },
  fieldError: {
    ...textPresets.caption,
    color: colors.danger,
  },
  fieldHint: {
    ...textPresets.caption,
    color: colors.textMuted,
  },
  input: {
    minHeight: 42,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    borderRadius: radii.md,
    backgroundColor: colors.surface1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    ...textPresets.bodySmall,
    color: colors.textStrong,
  },
  inputMultiline: {
    minHeight: 96,
    paddingTop: 10,
  },
  actionChip: {
    borderWidth: 1,
    borderRadius: radii.pill,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  actionChipText: {
    ...textPresets.caption,
    fontWeight: '600',
  },
  disabled: {
    opacity: 0.45,
  },
});
