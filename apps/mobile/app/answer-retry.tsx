import { useState, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createSessionsClient } from '@openAwork/web-client';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';
import { normalizeMobileChatMessages } from '../src/chat/chat-message-content';
import type { MobileChatMessage } from '../src/chat/chat-message-content';
import { findPreviousUserMessage, toInputImageParts } from '../src/screens/chat-message-actions';
import { useRollbackFileChoice } from '../src/screens/chat-screen/use-rollback-file-choice';
import { setPendingInputInsert } from '../src/chat/pending-input-insert';
import { setPendingChatAttachments } from '../src/attachments/pending-attachments';
import { clearPendingAnswerRetry, setPendingAnswerRetry } from '../src/chat/pending-answer-retry';

const RETRY_MODES = [
  {
    id: 'same',
    icon: 'refresh-outline' as const,
    title: '相同提示词重试',
    desc: '回退本轮回复后立即用相同输入重新生成',
    color: colors.accent,
  },
  {
    id: 'edit',
    icon: 'create-outline' as const,
    title: '编辑后重试',
    desc: '回退本轮回复并把上一条消息填回输入框，修改后再发送',
    color: colors.aux,
  },
  {
    id: 'model',
    icon: 'swap-horizontal-outline' as const,
    title: '切换模型重试',
    desc: '回退本轮回复，并使用指定模型立即重新生成',
    color: colors.contrast,
  },
  {
    id: 'temperature',
    icon: 'thermometer-outline' as const,
    title: '调整参数重试',
    desc: '回退本轮回复，并使用指定温度 / 最大 Token 立即重新生成',
    color: colors.success,
  },
] as const;

type RetryModeId = (typeof RETRY_MODES)[number]['id'];

function modeSummary(selected: RetryModeId): string {
  if (selected === 'edit') {
    return '将回退本轮回复，并把上一条用户消息（含图片）填回输入框，你可以修改后再发送。';
  }
  if (selected === 'model') {
    return '将回退本轮回复，并使用下方填写的模型 ID 立即重新生成。';
  }
  if (selected === 'temperature') {
    return '将回退本轮回复，并使用下方填写的温度和最大 Token 立即重新生成。';
  }
  return '将回退本轮回复并立即用相同提示词重新生成。';
}

/** S26: 回答重试方式选择 */
export default function AnswerRetryScreen() {
  const { sessionId, messageId } = useLocalSearchParams<{
    sessionId: string;
    messageId?: string;
  }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [selected, setSelected] = useState<RetryModeId>('same');
  const [retrying, setRetrying] = useState(false);
  const [messages, setMessages] = useState<MobileChatMessage[]>([]);
  const [modelInput, setModelInput] = useState('');
  const [temperatureInput, setTemperatureInput] = useState('1');
  const [maxTokensInput, setMaxTokensInput] = useState('');

  // 检测信号：会话消息（回合键 / 时间），用于定位受影响快照。
  useEffect(() => {
    if (!sessionId || !accessToken) return;
    void (async () => {
      try {
        const session = await createSessionsClient(gatewayUrl).get(accessToken, sessionId);
        setMessages(normalizeMobileChatMessages(session.messages ?? []));
      } catch {
        // 读取失败时退化为「全部快照」，由选择流程的不可恢复原因兜底。
      }
    })();
  }, [accessToken, gatewayUrl, sessionId]);

  const rollbackFileChoice = useRollbackFileChoice({
    accessToken,
    gatewayUrl,
    messages,
    sessionId: sessionId ?? '',
  });

  const handleRetry = useCallback(async () => {
    if (!sessionId || !accessToken || !messageId) {
      Alert.alert('提示', '缺少会话或消息信息，无法重试');
      return;
    }

    const previousUser = findPreviousUserMessage(messages, messageId);
    if (!previousUser) {
      Alert.alert('无法重试', '没有找到这条回复对应的上一条用户消息。');
      return;
    }

    let model: string | undefined;
    let temperature: number | undefined;
    let maxTokens: number | undefined;

    if (selected === 'model') {
      model = modelInput.trim();
      if (model.length === 0) {
        Alert.alert('请填写模型', '请输入要切换的模型 ID。');
        return;
      }
      if (model.length > 200) {
        Alert.alert('模型 ID 过长', '模型 ID 不能超过 200 个字符。');
        return;
      }
    }

    if (selected === 'temperature') {
      const rawTemperature = temperatureInput.trim();
      const parsedTemperature = Number(rawTemperature);
      if (
        rawTemperature.length === 0 ||
        !Number.isFinite(parsedTemperature) ||
        parsedTemperature < 0 ||
        parsedTemperature > 2
      ) {
        Alert.alert('温度无效', '请输入 0 到 2 之间的数字。');
        return;
      }
      temperature = parsedTemperature;

      const rawMaxTokens = maxTokensInput.trim();
      if (rawMaxTokens.length > 0) {
        const parsedMaxTokens = Number(rawMaxTokens);
        if (!Number.isInteger(parsedMaxTokens) || parsedMaxTokens <= 0) {
          Alert.alert('最大 Token 无效', '请输入大于 0 的整数。');
          return;
        }
        maxTokens = parsedMaxTokens;
      }
    }

    const text = previousUser.content.trim();
    const inputParts = toInputImageParts(previousUser);
    const displayMessage = text || `上传了 ${inputParts.length} 张图片`;
    const previousImages = previousUser.inputImages ?? [];

    setRetrying(true);
    try {
      // 检测到文件变更时先让用户选择（保留 / 恢复 / 取消），再截断并回到聊天页。
      await rollbackFileChoice.requestRollbackWithFileChoice(messageId, async () => {
        const client = createSessionsClient(gatewayUrl);
        await client.truncateMessages(accessToken, sessionId, messageId, { inclusive: true });
        clearPendingAnswerRetry();

        if (selected === 'edit') {
          if (text.length > 0) {
            setPendingInputInsert(sessionId, text);
          }
          const pendingAttachments = previousImages.flatMap((image) => {
            if (!image.artifactId) return [];
            return [
              {
                artifactId: image.artifactId,
                ...(image.mimeType ? { mimeType: image.mimeType } : {}),
                name: image.fileName ?? image.artifactId,
                sizeBytes: 0,
                type: 'image' as const,
              },
            ];
          });
          if (pendingAttachments.length > 0) {
            setPendingChatAttachments(sessionId, pendingAttachments);
          }
          router.replace(`/chat/${sessionId}`);
          return;
        }

        setPendingAnswerRetry({
          displayMessage,
          ...(inputParts.length > 0 ? { inputParts } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(model ? { model } : {}),
          requestMessage: text,
          sessionId,
          ...(temperature !== undefined ? { temperature } : {}),
          userContent: text,
          ...(previousImages.length > 0 ? { userInputImages: previousImages } : {}),
        });
        router.replace(`/chat/${sessionId}`);
      });
    } catch (err) {
      Alert.alert('重试失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setRetrying(false);
    }
  }, [
    accessToken,
    gatewayUrl,
    maxTokensInput,
    messageId,
    messages,
    modelInput,
    rollbackFileChoice,
    selected,
    sessionId,
    temperatureInput,
  ]);

  return (
    <Screen>
      <ScreenHeader title="重试方式" />

      <Text style={styles.title}>选择重试方式</Text>
      <Text style={styles.subtitle}>选择一种方式重新生成上一条回复。</Text>

      {/* Original response preview */}
      <View style={styles.originalCard}>
        <View style={styles.originalHeader}>
          <Ionicons name="chatbubble-ellipses-outline" size={16} color={colors.textMuted} />
          <Text style={styles.originalLabel}>本次重试将</Text>
        </View>
        <Text style={styles.originalText}>{modeSummary(selected)}</Text>
      </View>

      {/* Retry mode selection */}
      <View style={styles.modeList}>
        {RETRY_MODES.map((mode) => {
          const isActive = selected === mode.id;
          return (
            <TouchableOpacity
              key={mode.id}
              style={[styles.modeCard, isActive && styles.modeCardActive]}
              onPress={() => setSelected(mode.id)}
              activeOpacity={0.7}
            >
              <View
                style={[
                  styles.modeIconWrap,
                  { backgroundColor: isActive ? mode.color + '1A' : colors.surface2 },
                ]}
              >
                <Ionicons
                  name={mode.icon}
                  size={20}
                  color={isActive ? mode.color : colors.textMuted}
                />
              </View>
              <View style={styles.modeTextWrap}>
                <Text style={styles.modeTitle}>{mode.title}</Text>
                <Text style={styles.modeDesc}>{mode.desc}</Text>
              </View>
              {isActive && <Ionicons name="checkmark-circle" size={20} color={mode.color} />}
            </TouchableOpacity>
          );
        })}
      </View>

      {selected === 'model' ? (
        <View style={styles.inputGroup}>
          <Text style={styles.inputLabel}>模型 ID</Text>
          <TextInput
            style={styles.input}
            value={modelInput}
            onChangeText={setModelInput}
            placeholder="例如 openai/gpt-5"
            placeholderTextColor={colors.textSubtle}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!retrying}
          />
          <Text style={styles.inputHint}>该模型会随本次重试请求一起发送给网关。</Text>
        </View>
      ) : null}

      {selected === 'temperature' ? (
        <View style={styles.inputGroup}>
          <Text style={styles.inputLabel}>温度（0–2）</Text>
          <TextInput
            style={styles.input}
            value={temperatureInput}
            onChangeText={setTemperatureInput}
            placeholder="1"
            placeholderTextColor={colors.textSubtle}
            keyboardType="decimal-pad"
            editable={!retrying}
          />
          <Text style={styles.inputLabel}>最大 Token（可选）</Text>
          <TextInput
            style={styles.input}
            value={maxTokensInput}
            onChangeText={setMaxTokensInput}
            placeholder="留空使用模型默认值"
            placeholderTextColor={colors.textSubtle}
            keyboardType="number-pad"
            editable={!retrying}
          />
        </View>
      ) : null}

      {/* Action */}
      <TouchableOpacity
        style={[styles.retryBtn, retrying && { opacity: 0.6 }]}
        disabled={retrying}
        onPress={() => void handleRetry()}
      >
        {retrying ? (
          <ActivityIndicator color={colors.white} />
        ) : (
          <>
            <Ionicons
              name={selected === 'edit' ? 'create-outline' : 'refresh'}
              size={18}
              color={colors.white}
            />
            <Text style={styles.retryText}>{selected === 'edit' ? '回退并编辑' : '重新生成'}</Text>
          </>
        )}
      </TouchableOpacity>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase, padding: 16 },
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

  originalCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    marginBottom: 20,
    gap: 8,
  },
  originalHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  originalLabel: { ...textPresets.label, color: colors.textMuted },
  originalText: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 18 },

  modeList: { gap: 10, marginBottom: 20 },
  modeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 14,
  },
  modeCardActive: { borderColor: colors.accentBorder, backgroundColor: colors.accentMuted },
  modeIconWrap: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeTextWrap: { flex: 1, gap: 2 },
  modeTitle: { ...textPresets.cardTitle, color: colors.textStrong },
  modeDesc: { ...textPresets.cardDescription, color: colors.textMuted },

  inputGroup: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    marginBottom: 20,
    gap: 8,
  },
  inputLabel: { ...textPresets.label, color: colors.textDefault },
  input: {
    height: 42,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
    paddingHorizontal: 12,
    color: colors.textStrong,
    fontSize: 14,
  },
  inputHint: { ...textPresets.caption, color: colors.textMuted },

  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 52,
    backgroundColor: colors.accent,
    borderRadius: radii.lg,
    shadowColor: colors.accent,
    shadowOpacity: 0.3,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 6,
  },
  retryText: { ...textPresets.body, color: colors.white, fontWeight: '700', fontSize: 15 },
});
