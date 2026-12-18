import { Text, TouchableOpacity, View } from 'react-native';
import { resolveStreamErrorBarActions } from './stream-error-bar-actions';
import { styles } from './styles';

interface ChatStreamErrorBarProps {
  hasRetryDraft: boolean;
  imageGenerationBusy: boolean;
  message: string;
  /**
   * 「继续对话」：发一条固定文本「继续」的新用户轮次，让 agent 接着往下做。
   *
   * 与 `onRetry` 的区别是**不重放失败的那一轮**——失败轮次通常已经产出了部分
   * 内容，用户想要的多半是「继续」而不是「从头再跑」。它也不需要重试草稿，
   * 因此首轮就失败时同样可用（见 `resolveStreamErrorBarActions`）。
   */
  onContinue: () => void;
  onDismiss: () => void;
  onRetry: () => void;
  sending: boolean;
}

export function ChatStreamErrorBar({
  hasRetryDraft,
  imageGenerationBusy,
  message,
  onContinue,
  onDismiss,
  onRetry,
  sending,
}: ChatStreamErrorBarProps) {
  const { continueDisabled, retryDisabled } = resolveStreamErrorBarActions({
    hasRetryDraft,
    imageGenerationBusy,
    sending,
  });

  return (
    <View style={styles.streamErrorBar}>
      <Text style={styles.streamErrorIcon}>!</Text>
      <Text style={styles.streamErrorText} numberOfLines={2}>
        {message}
      </Text>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel="关闭流式错误提示"
        hitSlop={{ top: 8, right: 8, bottom: 8, left: 8 }}
        onPress={onDismiss}
      >
        <Text style={styles.streamErrorDismiss}>知道了</Text>
      </TouchableOpacity>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel="继续对话，让助手接着往下做"
        hitSlop={{ top: 8, right: 8, bottom: 8, left: 8 }}
        disabled={continueDisabled}
        onPress={onContinue}
      >
        <Text
          style={[styles.streamErrorContinue, continueDisabled && styles.streamErrorActionDisabled]}
        >
          继续对话
        </Text>
      </TouchableOpacity>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel="重试上一次聊天请求"
        hitSlop={{ top: 8, right: 8, bottom: 8, left: 8 }}
        disabled={retryDisabled}
        onPress={onRetry}
      >
        <Text style={[styles.streamErrorRetry, retryDisabled && styles.streamErrorActionDisabled]}>
          重试
        </Text>
      </TouchableOpacity>
    </View>
  );
}
