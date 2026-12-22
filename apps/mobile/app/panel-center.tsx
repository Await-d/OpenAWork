import { View, Text, TouchableOpacity, StyleSheet, FlatList } from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';

interface PanelItem {
  id: string;
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  desc: string;
  color: string;
  route: string;
}

const PANELS: PanelItem[] = [
  {
    id: '1',
    icon: 'color-palette-outline',
    title: '主题与外观',
    desc: '查看显示与外观偏好',
    color: colors.accent,
    route: '/settings/display',
  },
  {
    id: '2',
    icon: 'hardware-chip-outline',
    title: 'MCP 服务管理',
    desc: '查看和管理已连接的 MCP 服务',
    color: colors.aux,
    route: '/settings/mcp',
  },
  {
    id: '3',
    icon: 'cube-outline',
    title: 'Provider 配置',
    desc: '切换 AI 模型服务商和 API Key',
    color: colors.contrast,
    route: '/settings',
  },
  {
    id: '4',
    icon: 'image-outline',
    title: '图片生成设置',
    desc: '配置图片模型、尺寸、质量参数',
    color: colors.success,
    route: '/image-workspace',
  },
  {
    id: '5',
    icon: 'git-branch-outline',
    title: '变更审阅',
    desc: '查看代码变更、还原文件',
    color: colors.warning,
    route: '/change-review',
  },
  {
    id: '6',
    icon: 'camera-outline',
    title: '快照管理',
    desc: '创建和恢复工作区快照',
    color: colors.danger,
    route: '/snapshot-recovery',
  },
  {
    id: '7',
    icon: 'terminal-outline',
    title: '快捷命令',
    desc: '常用操作一键触发',
    color: colors.accent,
    route: '/quick-commands',
  },
  {
    id: '8',
    icon: 'cloud-upload-outline',
    title: 'OTA 更新',
    desc: '检查和应用应用更新',
    color: colors.aux,
    route: '/settings/about',
  },
  {
    id: '9',
    icon: 'attach-outline',
    title: '附件与素材',
    desc: '选择图片、文件与录音素材',
    color: colors.contrast,
    route: '/attachments',
  },
  {
    id: '10',
    icon: 'refresh-outline',
    title: '回答重试方式',
    desc: '重试策略与恢复选项',
    color: colors.warning,
    route: '/answer-retry',
  },
  {
    id: '11',
    icon: 'layers-outline',
    title: '输入上下文',
    desc: '上下文片段与输入聚焦',
    color: colors.accent,
    route: '/input-context',
  },
  {
    id: '12',
    icon: 'bookmark-outline',
    title: '记忆中心',
    desc: '搜索、编辑与维护记忆',
    color: colors.accent,
    route: '/memory-center',
  },
  {
    id: '13',
    icon: 'document-text-outline',
    title: '提示词片段',
    desc: '管理分组、片段与版本历史',
    color: colors.aux,
    route: '/prompt-snippets',
  },
  {
    id: '14',
    icon: 'server-outline',
    title: '存储与清理',
    desc: '查看存储占用与清理历史明细',
    color: colors.warning,
    route: '/storage-maintenance',
  },
  {
    id: '15',
    icon: 'git-compare-outline',
    title: '会话变更审阅',
    desc: '按会话接受或还原 Agent 文件变更',
    color: colors.success,
    route: '/session-review',
  },
];

/** S27: 面板中心与设置入口 */
export default function PanelCenterScreen() {
  return (
    <Screen>
      <ScreenHeader title="面板中心" />

      <Text style={styles.title}>设置与工具</Text>
      <Text style={styles.subtitle}>集中管理所有配置面板和工作区工具。</Text>

      <FlatList
        data={PANELS}
        keyExtractor={(p) => p.id}
        contentContainerStyle={styles.listContent}
        renderItem={({ item }) => (
          <TouchableOpacity
            style={styles.panelCard}
            onPress={() => router.push(item.route)}
            activeOpacity={0.7}
          >
            <View style={[styles.panelIconWrap, { backgroundColor: item.color + '1A' }]}>
              <Ionicons name={item.icon} size={22} color={item.color} />
            </View>
            <View style={styles.panelTextWrap}>
              <Text style={styles.panelTitle}>{item.title}</Text>
              <Text style={styles.panelDesc}>{item.desc}</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textSubtle} />
          </TouchableOpacity>
        )}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: 44,
    paddingHorizontal: 16,
    marginTop: 16,
    marginBottom: 8,
  },
  backBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...textPresets.cardTitle, color: colors.textStrong },

  title: { ...textPresets.title, color: colors.textStrong, paddingHorizontal: 16 },
  subtitle: {
    ...textPresets.body,
    color: colors.textMuted,
    paddingHorizontal: 16,
    marginTop: 4,
    marginBottom: 16,
  },

  listContent: { paddingHorizontal: 16, gap: 8, paddingBottom: 32 },
  panelCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 14,
  },
  panelIconWrap: {
    width: 44,
    height: 44,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  panelTextWrap: { flex: 1, gap: 2 },
  panelTitle: { ...textPresets.cardTitle, color: colors.textStrong },
  panelDesc: { ...textPresets.cardDescription, color: colors.textMuted },
});
