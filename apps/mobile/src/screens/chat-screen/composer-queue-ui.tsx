/**
 * 待发队列在输入框上方的展示层。
 *
 * 纯展示：不碰网关、不改队列，只把「排着哪几条」和「撤回第几条」画出来。所有状态与命令
 * 都由宿主（`use-composer-queue.ts`）注入，这样它可以在没有 React Native 运行时的环境里
 * 被单独审视，也不会因为多一个 `await` 就和队列逻辑纠缠在一起。
 *
 * 形态选择：**紧贴输入框的一条折叠条**而不是独立面板。排队消息在用户心里属于「我马上要发
 * 的话」，它必须与输入框在同一个视觉块里（Web 端也把它排在 composer 正上方）；做成浮层
 * 会盖住消息区，做成侧栏会让人找不到撤回入口。
 */

import { Ionicons } from '@expo/vector-icons';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { colors } from '../../theme/colors';
import { radii } from '../../theme/radii';
import { textPresets } from '../../theme/typography';
import type { QueueMoveDirection, QueuedComposerMessage } from './composer-queue';

interface ComposerQueueListProps {
  /** 已排队的消息（FIFO，第一条会最先发出）。 */
  items: QueuedComposerMessage[];
  /**
   * 上移 / 下移一条（缺省时不渲染移位按钮）。
   *
   * 顺序决定「空闲后先发哪一条」，落库由宿主经网关「PATCH /composer-queue/order」完成。
   */
  onMove?: (itemId: string, direction: QueueMoveDirection) => void;
  /** 撤回某一条（按 id）。空文本条目也必须能撤——否则它会永远占着队首。 */
  onRemove: (itemId: string) => void;
}

export function ComposerQueueList({ items, onMove, onRemove }: ComposerQueueListProps) {
  if (items.length === 0) {
    return null;
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Ionicons name="time-outline" size={12} color={colors.textMuted} />
        <Text style={styles.headerTitle}>待发 {items.length} 条</Text>
        <Text style={styles.headerHint} numberOfLines={1}>
          本轮结束后依次发送
        </Text>
      </View>
      {/* 超过 3 条时内部滚动：队列长度没有上限，不限高会把输入框挤出屏幕。 */}
      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
        {items.map((item, index) => (
          <View key={item.id} style={styles.row}>
            <Text style={styles.rowIndex}>{index + 1}</Text>
            <Text style={styles.rowText} numberOfLines={2}>
              {item.text.trim().length > 0 ? item.text : '（无文本内容）'}
            </Text>
            {item.attachmentItems.length > 0 ? (
              <Text
                style={[styles.rowMeta, item.requiresAttachmentRebind && styles.rowMetaWarning]}
                numberOfLines={1}
              >
                {item.requiresAttachmentRebind
                  ? '需重新选择附件'
                  : `附件 ${item.attachmentItems.length}`}
              </Text>
            ) : null}
            {onMove && items.length > 1 && (
              <>
                <TouchableOpacity
                  accessibilityLabel={`把第 ${index + 1} 条提前`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: index === 0 }}
                  disabled={index === 0}
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                  onPress={() => onMove(item.id, 'up')}
                  style={[styles.rowMove, index === 0 && styles.rowMoveDisabled]}
                >
                  <Ionicons name="chevron-up" size={14} color={colors.textMuted} />
                </TouchableOpacity>
                <TouchableOpacity
                  accessibilityLabel={`把第 ${index + 1} 条延后`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: index === items.length - 1 }}
                  disabled={index === items.length - 1}
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                  onPress={() => onMove(item.id, 'down')}
                  style={[styles.rowMove, index === items.length - 1 && styles.rowMoveDisabled]}
                >
                  <Ionicons name="chevron-down" size={14} color={colors.textMuted} />
                </TouchableOpacity>
              </>
            )}
            <TouchableOpacity
              accessibilityLabel={`撤回第 ${index + 1} 条待发送消息`}
              accessibilityRole="button"
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              onPress={() => onRemove(item.id)}
              style={styles.rowRemove}
            >
              <Ionicons name="close" size={14} color={colors.textMuted} />
            </TouchableOpacity>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: colors.surfaceSoft,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 4,
  },
  header: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headerTitle: {
    ...textPresets.caption,
    color: colors.textDefault,
    fontWeight: '800',
  },
  headerHint: {
    ...textPresets.caption,
    color: colors.textSubtle,
    flex: 1,
  },
  scroll: { maxHeight: 96 },
  scrollContent: { gap: 2 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 3,
  },
  rowIndex: {
    ...textPresets.caption,
    color: colors.accent,
    fontWeight: '800',
    minWidth: 12,
    textAlign: 'center',
  },
  rowText: {
    ...textPresets.caption,
    color: colors.textDefault,
    flex: 1,
  },
  rowMeta: {
    ...textPresets.caption,
    color: colors.textMuted,
    fontSize: 10,
  },
  rowMetaWarning: { color: colors.warning },
  rowRemove: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowMove: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 队首不可上移 / 队尾不可下移：保留可见（用户能看到有这个操作）但弱化。 */
  rowMoveDisabled: { opacity: 0.28 },
});
