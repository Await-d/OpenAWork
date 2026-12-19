import { useState, useCallback, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  TextInput,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import { router, useLocalSearchParams } from 'expo-router';
import { createArtifactsClient, createSessionsClient } from '@openAwork/web-client';
import { extractSessionArtifacts } from '../src/artifacts/session-artifacts';
import {
  filterAttachmentAssets,
  formatAttachmentBytes,
  inferAttachmentAssetType,
  type AttachmentAssetType,
  type AttachmentSourceTab,
} from '../src/attachments/asset-filter';
import {
  setPendingChatAttachments,
  type PendingChatAttachment,
} from '../src/attachments/pending-attachments';
import { VoiceClipRecorderModal } from '../src/components/VoiceClipRecorderModal';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';

interface AssetItem {
  artifactId: string;
  createdAt: number;
  id: string;
  mimeType?: string;
  name: string;
  size: string;
  sizeBytes: number;
  type: AttachmentAssetType;
  sessionId?: string;
}

interface PickedFile {
  uri: string;
  name: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

const SOURCE_TABS: Array<{
  icon: keyof typeof Ionicons.glyphMap;
  id: AttachmentSourceTab;
  label: string;
}> = [
  { id: 'all', label: '全部', icon: 'albums-outline' },
  { id: 'images', label: '图片', icon: 'image-outline' },
  { id: 'files', label: '文件', icon: 'document-outline' },
  { id: 'audio', label: '语音', icon: 'mic-outline' },
];

const TYPE_ICONS: Record<AttachmentAssetType, keyof typeof Ionicons.glyphMap> = {
  image: 'image-outline',
  audio: 'mic-outline',
  file: 'document-outline',
  code: 'code-slash-outline',
};

const TYPE_COLORS: Record<AttachmentAssetType, string> = {
  image: colors.contrast,
  audio: colors.warning,
  file: colors.textMuted,
  code: colors.accent,
};

const EMPTY_TEXT: Record<AttachmentSourceTab, string> = {
  all: '通过选择图片、浏览文件、选择语音或录制语音添加素材',
  images: '当前会话还没有图片素材',
  files: '当前会话还没有文件或代码素材',
  audio: '当前会话还没有语音素材',
};

function resolveAudioMimeType(uri: string): { extension: string; mimeType: string } {
  const raw = uri.split('.').pop()?.toLowerCase() ?? '';
  const extension = raw.replace(/[^a-z0-9]/g, '') || 'wav';
  if (extension === 'caf') return { extension, mimeType: 'audio/x-caf' };
  if (extension === 'm4a') return { extension, mimeType: 'audio/mp4' };
  if (extension === 'mp3') return { extension, mimeType: 'audio/mpeg' };
  if (extension === 'aac') return { extension, mimeType: 'audio/aac' };
  if (extension === 'ogg' || extension === 'oga') return { extension, mimeType: 'audio/ogg' };
  return { extension, mimeType: 'audio/wav' };
}

/** S12: 附件与素材选择 */
export default function AttachmentPickerScreen() {
  const { sessionId } = useLocalSearchParams<{ sessionId?: string }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [activeTab, setActiveTab] = useState<AttachmentSourceTab>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [assets, setAssets] = useState<AssetItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [recorderVisible, setRecorderVisible] = useState(false);

  const loadAssets = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setLoading(false);
      return;
    }
    try {
      const artifactsClient = createArtifactsClient(gatewayUrl);
      let sessionIds: string[];
      if (sessionId) {
        sessionIds = [sessionId];
      } else {
        const sessions = await createSessionsClient(gatewayUrl).list(accessToken, {
          excludeTeam: true,
        });
        sessionIds = sessions.slice(0, 10).map((s) => s.id);
      }
      const results = await Promise.all(
        sessionIds.map(async (sid) => {
          try {
            const resp = await artifactsClient.listForSession(accessToken, sid);
            return extractSessionArtifacts(resp).map((record): AssetItem => ({
              id: record.id,
              artifactId: record.id,
              name: record.name,
              type: inferAttachmentAssetType(record.type, record.name, record.mimeType),
              sizeBytes: record.sizeBytes,
              size: formatAttachmentBytes(record.sizeBytes),
              createdAt: record.createdAt,
              ...(record.mimeType ? { mimeType: record.mimeType } : {}),
              sessionId: sid,
            }));
          } catch {
            return [];
          }
        }),
      );
      setAssets(
        results
          .flat()
          .sort((left, right) => right.createdAt - left.createdAt)
          .slice(0, 50),
      );
    } catch {
      // 静默处理——空列表即可
    } finally {
      setLoading(false);
    }
  }, [accessToken, gatewayUrl, sessionId]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);

  const selectedAssets = useMemo(
    () => assets.filter((asset) => selected.has(asset.id)),
    [assets, selected],
  );
  const selectedBytes = useMemo(
    () => selectedAssets.reduce((total, asset) => total + asset.sizeBytes, 0),
    [selectedAssets],
  );

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function readFileAsBase64(uri: string): Promise<string> {
    const result = await FileSystem.readAsStringAsync(uri, {
      encoding: 'base64' as const,
    });
    return result;
  }

  function requireSessionForUpload(): string | null {
    if (!accessToken || !gatewayUrl || !sessionId) {
      Alert.alert('提示', '请先从会话内打开附件页，再上传或附加文件。', [
        { text: '取消', style: 'cancel' },
        { text: '去会话列表', onPress: () => router.push('/sessions') },
      ]);
      return null;
    }
    return sessionId;
  }

  async function uploadFilesToSession(
    targetSessionId: string,
    files: PickedFile[],
  ): Promise<string[]> {
    if (!accessToken || !gatewayUrl) {
      throw new Error('请先登录并连接网关');
    }
    const artifactsClient = createArtifactsClient(gatewayUrl);
    const uploadedIds: string[] = [];
    for (const file of files) {
      const base64 = await readFileAsBase64(file.uri);
      const uploaded = (await artifactsClient.uploadToSession(accessToken, targetSessionId, {
        name: file.name,
        ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        ...(typeof file.sizeBytes === 'number' && file.sizeBytes > 0
          ? { sizeBytes: file.sizeBytes }
          : {}),
        contentBase64: base64,
      })) as { artifact?: { id?: string } };
      if (uploaded.artifact?.id) {
        uploadedIds.push(uploaded.artifact.id);
      }
    }
    return uploadedIds;
  }

  async function pickAndUpload(options: {
    type?: DocumentPicker.DocumentPickerOptions['type'];
    successLabel: string;
  }) {
    const targetSessionId = requireSessionForUpload();
    if (!targetSessionId) return;
    const result = await DocumentPicker.getDocumentAsync({
      ...(options.type ? { type: options.type } : {}),
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (result.canceled || !result.assets || result.assets.length === 0) return;

    setUploading(true);
    try {
      const uploadedIds = await uploadFilesToSession(
        targetSessionId,
        result.assets.map((asset) => ({
          uri: asset.uri,
          name: asset.name,
          mimeType: asset.mimeType,
          sizeBytes: asset.size,
        })),
      );
      if (uploadedIds.length > 0) {
        setSelected((prev) => new Set([...prev, ...uploadedIds]));
      }
      Alert.alert('成功', `已上传 ${uploadedIds.length} ${options.successLabel}`);
      await loadAssets();
    } catch (err) {
      Alert.alert('上传失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setUploading(false);
    }
  }

  function openRecorder() {
    if (!requireSessionForUpload()) return;
    setRecorderVisible(true);
  }

  async function handleVoiceCaptured(uri: string) {
    const targetSessionId = sessionId;
    if (!targetSessionId || !accessToken || !gatewayUrl) {
      throw new Error('请先从会话内打开附件页，再添加录音');
    }
    const { extension, mimeType } = resolveAudioMimeType(uri);
    const info = (await FileSystem.getInfoAsync(uri).catch(() => null)) as {
      exists?: boolean;
      size?: number;
    } | null;
    const sizeBytes = info && typeof info.size === 'number' ? info.size : 0;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    setUploading(true);
    try {
      const uploadedIds = await uploadFilesToSession(targetSessionId, [
        {
          uri,
          name: `voice-${stamp}.${extension}`,
          mimeType,
          sizeBytes,
        },
      ]);
      if (uploadedIds.length > 0) {
        setSelected((prev) => new Set([...prev, ...uploadedIds]));
      }
      await loadAssets();
    } finally {
      setUploading(false);
    }
  }

  function handleAttachSelected() {
    if (selected.size === 0) return;
    if (!sessionId) {
      Alert.alert('提示', '请先进入一个会话，再从会话内打开附件页附加素材。', [
        { text: '取消', style: 'cancel' },
        { text: '去会话列表', onPress: () => router.push('/sessions') },
      ]);
      return;
    }
    const items: PendingChatAttachment[] = selectedAssets.map((asset) => ({
      artifactId: asset.artifactId,
      name: asset.name,
      type: asset.type === 'image' ? 'image' : asset.type === 'audio' ? 'audio' : 'file',
      sizeBytes: asset.sizeBytes,
      ...(asset.mimeType ? { mimeType: asset.mimeType } : {}),
    }));
    if (items.length === 0) {
      Alert.alert('提示', '所选附件已不在当前列表，请重新选择');
      return;
    }
    setPendingChatAttachments(sessionId, items);
    router.back();
  }

  const filteredAssets = filterAttachmentAssets(assets, { search, tab: activeTab });

  return (
    <Screen>
      <ScreenHeader
        title="添加附件"
        right={
          <Text style={styles.selectedCount}>
            {selected.size > 0 ? `已选 ${selected.size}` : ''}
          </Text>
        }
      />

      {/* Search */}
      <View style={styles.searchBar}>
        <Ionicons name="search" size={16} color={colors.textMuted} />
        <TextInput
          style={styles.searchInput}
          placeholder="搜索文件和素材…"
          placeholderTextColor={colors.textSubtle}
          value={search}
          onChangeText={setSearch}
        />
      </View>

      {/* Source tabs */}
      <View style={styles.tabRow}>
        {SOURCE_TABS.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <TouchableOpacity
              key={tab.id}
              style={[styles.tab, isActive && styles.tabActive]}
              onPress={() => setActiveTab(tab.id)}
              activeOpacity={0.7}
            >
              <Ionicons
                name={tab.icon}
                size={14}
                color={isActive ? colors.accent : colors.textMuted}
              />
              <Text style={[styles.tabText, isActive && styles.tabTextActive]}>{tab.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {!sessionId ? (
        <Text style={styles.sessionHint}>从会话内打开附件页后，可直接上传并附加到当前会话。</Text>
      ) : null}

      {/* Quick actions */}
      <View style={styles.quickRow}>
        <TouchableOpacity
          style={styles.quickBtn}
          onPress={() => void pickAndUpload({ type: 'image/*', successLabel: '张图片' })}
          disabled={uploading}
          activeOpacity={0.7}
        >
          {uploading ? (
            <ActivityIndicator color={colors.accent} size="small" />
          ) : (
            <>
              <Ionicons name="image-outline" size={18} color={colors.accent} />
              <Text style={styles.quickText}>选择图片</Text>
            </>
          )}
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.quickBtn}
          onPress={() => void pickAndUpload({ successLabel: '个文件' })}
          disabled={uploading}
          activeOpacity={0.7}
        >
          {uploading ? (
            <ActivityIndicator color={colors.aux} size="small" />
          ) : (
            <>
              <Ionicons name="document-attach-outline" size={18} color={colors.aux} />
              <Text style={styles.quickText}>浏览文件</Text>
            </>
          )}
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.quickBtn}
          onPress={() => void pickAndUpload({ type: 'audio/*', successLabel: '个语音文件' })}
          disabled={uploading}
          activeOpacity={0.7}
        >
          {uploading ? (
            <ActivityIndicator color={colors.warning} size="small" />
          ) : (
            <>
              <Ionicons name="musical-notes-outline" size={18} color={colors.warning} />
              <Text style={styles.quickText}>选择语音</Text>
            </>
          )}
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.quickBtn}
          onPress={openRecorder}
          disabled={uploading}
          activeOpacity={0.7}
        >
          <Ionicons name="mic-outline" size={18} color={colors.contrast} />
          <Text style={styles.quickText}>录制语音</Text>
        </TouchableOpacity>
      </View>

      {selected.size > 0 ? (
        <View style={styles.selectionBar}>
          <Text style={styles.selectionText}>
            已选择 {selected.size} 项
            {selectedBytes > 0 ? ` · ${formatAttachmentBytes(selectedBytes)}` : ''}
          </Text>
          <TouchableOpacity
            onPress={() => setSelected(new Set())}
            accessibilityRole="button"
            accessibilityLabel="清除已选附件"
          >
            <Text style={styles.clearText}>清除</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Asset list */}
      {loading ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.loadingText}>加载中…</Text>
        </View>
      ) : (
        <FlatList
          style={styles.list}
          data={filteredAssets}
          keyExtractor={(a) => a.id}
          contentContainerStyle={styles.listContent}
          ListEmptyComponent={
            <View style={styles.emptyBox}>
              <Ionicons name="attach-outline" size={40} color={colors.textSubtle} />
              <Text style={styles.emptyTitle}>暂无附件</Text>
              <Text style={styles.emptyDesc}>{EMPTY_TEXT[activeTab]}</Text>
            </View>
          }
          renderItem={({ item }) => {
            const isSelected = selected.has(item.id);
            return (
              <TouchableOpacity
                style={[styles.assetCard, isSelected && styles.assetCardActive]}
                onPress={() => toggleSelect(item.id)}
                activeOpacity={0.7}
              >
                <View
                  style={[styles.assetIconWrap, { backgroundColor: TYPE_COLORS[item.type] + '1A' }]}
                >
                  <Ionicons name={TYPE_ICONS[item.type]} size={18} color={TYPE_COLORS[item.type]} />
                </View>
                <View style={styles.assetInfo}>
                  <Text style={styles.assetName} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={styles.assetSize}>
                    {item.size}
                    {item.sessionId && item.sessionId !== sessionId ? ' · 其他会话' : ''}
                  </Text>
                </View>
                <Ionicons
                  name={isSelected ? 'checkbox' : 'square-outline'}
                  size={20}
                  color={isSelected ? colors.accent : colors.textSubtle}
                />
              </TouchableOpacity>
            );
          }}
        />
      )}

      <View style={styles.footerBar}>
        <Text style={styles.footerHint}>素材会作为当前会话附件上传</Text>
        <TouchableOpacity
          style={[styles.attachBtn, selected.size === 0 && styles.attachBtnDisabled]}
          onPress={handleAttachSelected}
          disabled={selected.size === 0}
          activeOpacity={0.8}
        >
          <Ionicons name="attach-outline" size={18} color={colors.white} />
          <Text style={styles.attachBtnText}>
            添加到消息{selected.size > 0 ? `（${selected.size}）` : ''}
          </Text>
        </TouchableOpacity>
      </View>

      <VoiceClipRecorderModal
        visible={recorderVisible}
        onClose={() => setRecorderVisible(false)}
        onCaptured={handleVoiceCaptured}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  selectedCount: { ...textPresets.label, color: colors.accent },

  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    height: 40,
    marginHorizontal: 16,
    marginBottom: 10,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
  },
  searchInput: { flex: 1, ...textPresets.body, color: colors.textStrong, padding: 0 },

  tabRow: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 16,
    marginBottom: 12,
  },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: colors.surface2,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  tabActive: { backgroundColor: colors.accentMuted, borderColor: colors.accentBorder },
  tabText: { ...textPresets.caption, color: colors.textMuted, fontWeight: '600' },
  tabTextActive: { color: colors.accent },

  sessionHint: {
    ...textPresets.caption,
    color: colors.textMuted,
    paddingHorizontal: 16,
    marginBottom: 8,
    lineHeight: 18,
  },
  quickRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    paddingHorizontal: 16,
    marginBottom: 12,
  },
  quickBtn: {
    flexBasis: '45%',
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 44,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  quickText: { ...textPresets.label, color: colors.textDefault },

  selectionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: 16,
    marginBottom: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radii.md,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accentBorder,
  },
  selectionText: { ...textPresets.caption, color: colors.accent, fontWeight: '600' },
  clearText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },

  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },

  emptyBox: { alignItems: 'center', gap: 8, paddingTop: 40, paddingHorizontal: 24 },
  emptyTitle: { ...textPresets.subheading, color: colors.textStrong },
  emptyDesc: { ...textPresets.body, color: colors.textMuted, textAlign: 'center' },

  list: { flex: 1 },
  listContent: { paddingHorizontal: 16, gap: 8, paddingBottom: 16 },
  footerBar: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.lineSubtle,
    backgroundColor: colors.bgBase,
    gap: 8,
  },
  footerHint: { ...textPresets.caption, color: colors.textSubtle, textAlign: 'center' },
  attachBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 48,
    borderRadius: radii.lg,
    backgroundColor: colors.accent,
  },
  attachBtnDisabled: { opacity: 0.45 },
  attachBtnText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
  assetCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
  },
  assetCardActive: { borderColor: colors.accentBorder, backgroundColor: colors.accentMuted },
  assetIconWrap: {
    width: 36,
    height: 36,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  assetInfo: { flex: 1, gap: 2 },
  assetName: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  assetSize: { ...textPresets.caption, color: colors.textMuted },
});
