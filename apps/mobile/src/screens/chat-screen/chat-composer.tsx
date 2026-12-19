import type { Dispatch, SetStateAction } from 'react';
import { Ionicons } from '@expo/vector-icons';
import { Text, TextInput, TouchableOpacity, View } from 'react-native';
import { MobileAttachmentBar } from '../../components/MobileAttachmentBar';
import type { MobileAttachmentItem } from '../../components/MobileAttachmentBar';
import { MOBILE_PROMPT_TEMPLATES } from '../chat-message-actions';
import { colors } from '../../theme/colors';
import type { QueueMoveDirection, QueuedComposerMessage } from './composer-queue';
import { ComposerQueueList } from './composer-queue-ui';
import { styles } from './styles';

/**
 * 流式期间的按钮行（排队 + 停止并排）。
 *
 * 写成模块级常量而不是内联对象：内联对象每次渲染都是新引用，`TouchableOpacity` 的
 * style 数组会被判为变化，白白多一轮 diff；也避免为两个按钮去改共享的 `styles.ts`。
 */
const queueActionRowStyle = { alignItems: 'center', flexDirection: 'row', gap: 6 } as const;

interface ChatComposerProps {
  applyPromptTemplate: (templatePrompt: string) => void;
  attachments: MobileAttachmentItem[];
  composerBottomInset: number;
  handleAddAttachment: () => void;
  handleSend: () => void;
  handleStop: () => void;
  imageGenerationBusy: boolean;
  imageGenerationMode: boolean;
  input: string;
  sending: boolean;
  setAttachments: Dispatch<SetStateAction<MobileAttachmentItem[]>>;
  setInput: Dispatch<SetStateAction<string>>;
  setShowVoice: Dispatch<SetStateAction<boolean>>;
  /**
   * 运行中按「发送」的落点：把当前输入排进待发队列（而不是硬发被网关拒掉）。
   * 只在 `sending` 时暴露，空闲时发送仍走 `handleSend`。
   */
  handleQueueMessage: () => void;
  /** 待发条目（FIFO）。空数组时队列条不渲染。 */
  queuedMessages: QueuedComposerMessage[];
  /**
   * 此刻按「发送」应该排队而不是真发（本端在跑 / 服务端在等审批）。
   * 它比 `sending` 更宽：会话 `paused`（等审批、等回答）时 `sending` 已经是 false，
   * 但此刻发新消息必被网关拒成 SESSION_PENDING_INTERACTION。
   */
  queueInsteadOfSend: boolean;
  /** 撤回某一条待发消息。 */
  removeQueuedMessage: (itemId: string) => void;
  /** 上移 / 下移一条待发消息（顺序落库在网关）。 */
  moveQueuedMessage: (itemId: string, direction: QueueMoveDirection) => void;
}

export function ChatComposer({
  applyPromptTemplate,
  attachments,
  composerBottomInset,
  handleAddAttachment,
  handleSend,
  handleStop,
  imageGenerationBusy,
  imageGenerationMode,
  input,
  sending,
  setAttachments,
  setInput,
  setShowVoice,
  handleQueueMessage,
  queuedMessages,
  removeQueuedMessage,
  moveQueuedMessage,
  queueInsteadOfSend,
}: ChatComposerProps) {
  return (
    <View style={[styles.composerCard, { marginBottom: composerBottomInset }]}>
      {attachments.length > 0 && (
        <MobileAttachmentBar
          attachments={attachments}
          onRemove={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
        />
      )}

      <ComposerQueueList
        items={queuedMessages}
        onMove={moveQueuedMessage}
        onRemove={removeQueuedMessage}
      />

      <View style={styles.inputRow}>
        <TouchableOpacity style={styles.iconBtn} onPress={handleAddAttachment}>
          <Ionicons name="attach-outline" size={18} color={colors.textMuted} />
        </TouchableOpacity>
        <TouchableOpacity style={styles.iconBtn} onPress={() => setShowVoice(true)}>
          <Ionicons name="mic-outline" size={18} color={colors.textMuted} />
        </TouchableOpacity>
        {/* 流式期间输入框必须仍可编辑：不能输入就没法「边跑边把下一句排上」，
            而这是本功能唯一的使用姿势。图片生成仍然锁住（它不是对话轮次）。 */}
        <TextInput
          style={styles.input}
          value={input}
          onChangeText={setInput}
          placeholder={imageGenerationMode ? '描述你想生成或编辑的图片…' : '补充要求，或继续输入'}
          placeholderTextColor={colors.textSubtle}
          multiline
          editable={!imageGenerationBusy}
        />
        {sending || queueInsteadOfSend ? (
          <View style={queueActionRowStyle}>
            <TouchableOpacity
              accessibilityLabel="加入待发队列"
              accessibilityRole="button"
              disabled={(!input.trim() && attachments.length === 0) || imageGenerationBusy}
              onPress={handleQueueMessage}
              style={[
                styles.sendBtn,
                (!input.trim() && attachments.length === 0) || imageGenerationBusy
                  ? styles.sendBtnDisabled
                  : undefined,
              ]}
            >
              <Ionicons name="time-outline" size={16} color={colors.white} />
            </TouchableOpacity>
            {/* 等审批（paused）时没有流可停，只给排队按钮——多一个 Stop 会让人以为还能中断。 */}
            {sending ? (
              <TouchableOpacity
                accessibilityLabel="停止本轮运行"
                accessibilityRole="button"
                style={[styles.sendBtn, { backgroundColor: colors.complement }]}
                onPress={handleStop}
              >
                <Ionicons name="stop" size={16} color={colors.white} />
              </TouchableOpacity>
            ) : null}
          </View>
        ) : (
          <TouchableOpacity
            onPress={handleSend}
            disabled={(!input.trim() && attachments.length === 0) || imageGenerationBusy}
            style={[
              styles.sendBtn,
              (!input.trim() && attachments.length === 0) || imageGenerationBusy
                ? styles.sendBtnDisabled
                : undefined,
            ]}
          >
            <Ionicons
              name={imageGenerationMode ? 'sparkles' : 'arrow-up'}
              size={18}
              color={colors.white}
            />
          </TouchableOpacity>
        )}
      </View>

      {/* Quick templates */}
      {!imageGenerationMode && (
        <View style={styles.quickTemplateRow}>
          <Text style={styles.quickLabel}>快捷</Text>
          {MOBILE_PROMPT_TEMPLATES.map((template) => (
            <TouchableOpacity
              key={template.id}
              disabled={sending || imageGenerationBusy}
              onPress={() => applyPromptTemplate(template.prompt)}
              style={[styles.quickChip, (sending || imageGenerationBusy) && { opacity: 0.45 }]}
            >
              <Text style={styles.quickChipText}>{template.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      )}
    </View>
  );
}
