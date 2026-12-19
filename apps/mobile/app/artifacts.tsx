import { useState, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  ActivityIndicator,
  Image,
  ScrollView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams } from 'expo-router';
import { createArtifactsClient, createSessionsClient } from '@openAwork/web-client';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';
import { useArtifactImageSource } from '../src/hooks/use-artifact-image-source';
import {
  clipArtifactPreviewText,
  extractArtifactContent,
  resolveArtifactPreviewKind,
} from '../src/artifacts/artifact-preview';
import { extractSessionArtifacts } from '../src/artifacts/session-artifacts';

interface ArtifactItem {
  id: string;
  name: string;
  type: 'code' | 'image' | 'file' | 'html';
  size: string;
  time: string;
}

const TYPE_ICONS: Record<ArtifactItem['type'], keyof typeof Ionicons.glyphMap> = {
  code: 'code-slash-outline',
  image: 'image-outline',
  html: 'globe-outline',
  file: 'document-outline',
};

const TYPE_COLORS: Record<ArtifactItem['type'], string> = {
  code: colors.accent,
  image: colors.contrast,
  html: colors.aux,
  file: colors.textMuted,
};

function inferArtifactType(
  name: string,
  rawType: unknown,
  mimeType?: string,
): ArtifactItem['type'] {
  if (mimeType?.startsWith('image/')) return 'image';
  if (mimeType === 'text/html') return 'html';
  if (mimeType?.startsWith('text/')) return 'code';
  if (typeof rawType === 'string') {
    if (rawType.includes('image') || rawType.includes('png') || rawType.includes('jpeg')) {
      return 'image';
    }
    if (rawType.includes('html')) return 'html';
    if (rawType.includes('code') || rawType.includes('text')) return 'code';
  }
  const ext = name.split('.').pop()?.toLowerCase();
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp' || ext === 'gif') {
    return 'image';
  }
  if (ext === 'html' || ext === 'htm') return 'html';
  if (
    ext === 'ts' ||
    ext === 'tsx' ||
    ext === 'js' ||
    ext === 'jsx' ||
    ext === 'py' ||
    ext === 'go' ||
    ext === 'rs' ||
    ext === 'java' ||
    ext === 'md' ||
    ext === 'markdown' ||
    ext === 'json' ||
    ext === 'txt' ||
    ext === 'csv'
  ) {
    return 'code';
  }
  return 'file';
}

function formatSize(bytes: unknown): string {
  if (typeof bytes === 'number' && bytes > 0) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return '—';
}

function formatTime(value: unknown): string {
  if (typeof value === 'string') return value.trim() || '—';
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return '—';
    const date = new Date(value);
    const diff = Date.now() - date.getTime();
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return `${Math.floor(diff / 86_400_000)} 天前`;
  }
  return '—';
}

function firstRouteParam(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function ArtifactImagePreview({ artifactId }: { artifactId: string }) {
  const source = useArtifactImageSource(artifactId);

  if (source.status === 'ready') {
    return (
      <Image
        source={{ uri: source.uri }}
        style={styles.previewImage}
        resizeMode="contain"
        accessibilityLabel="产物图片预览"
      />
    );
  }

  if (source.status === 'error') {
    return (
      <View style={styles.previewState}>
        <Text style={styles.previewError}>{source.error}</Text>
        <TouchableOpacity style={styles.retryLink} onPress={source.retry}>
          <Text style={styles.retryLinkText}>重试</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.previewState}>
      <ActivityIndicator color={colors.accent} />
      <Text style={styles.previewHint}>
        {source.status === 'idle' ? '请先登录并连接网关' : '正在加载图片…'}
      </Text>
    </View>
  );
}

type TextPreviewState =
  | { status: 'loading' }
  | { status: 'ready'; text: string; truncated: boolean }
  | { status: 'error'; message: string };

function ArtifactTextPreview({ artifactId }: { artifactId: string }) {
  const { accessToken, gatewayUrl } = useAuthStore();
  const [state, setState] = useState<TextPreviewState>({ status: 'loading' });
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!accessToken || !gatewayUrl) {
      setState({ status: 'error', message: '请先登录并连接网关' });
      return;
    }
    let cancelled = false;
    setState({ status: 'loading' });
    void createArtifactsClient(gatewayUrl)
      .get(accessToken, artifactId)
      .then((response) => {
        if (cancelled) return;
        const content = extractArtifactContent(response.artifact);
        if (content === null) {
          setState({ status: 'error', message: '产物不包含可预览的文本内容' });
          return;
        }
        const clipped = clipArtifactPreviewText(content);
        setState({
          status: 'ready',
          text: clipped.text.length > 0 ? clipped.text : '（空内容）',
          truncated: clipped.truncated,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({
          status: 'error',
          message: error instanceof Error ? error.message : '加载产物内容失败',
        });
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, artifactId, gatewayUrl, retryNonce]);

  if (state.status === 'loading') {
    return (
      <View style={styles.previewState}>
        <ActivityIndicator color={colors.accent} />
        <Text style={styles.previewHint}>正在加载内容…</Text>
      </View>
    );
  }

  if (state.status === 'error') {
    return (
      <View style={styles.previewState}>
        <Text style={styles.previewError}>{state.message}</Text>
        <TouchableOpacity style={styles.retryLink} onPress={() => setRetryNonce((n) => n + 1)}>
          <Text style={styles.retryLinkText}>重试</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <ScrollView style={styles.textPreviewScroll} contentContainerStyle={styles.textPreviewContent}>
      <Text selectable style={styles.textPreviewText}>
        {state.text}
      </Text>
      {state.truncated ? (
        <Text style={styles.previewHint}>内容过长，仅展示前 20000 个字符</Text>
      ) : null}
    </ScrollView>
  );
}

/** S24: 浏览器与产物预览 */
export default function ArtifactPreviewScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();
  const params = useLocalSearchParams();
  const targetSessionId = firstRouteParam(params['sessionId']);
  const targetArtifactId = firstRouteParam(params['artifactId']);
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(targetArtifactId);

  const loadArtifacts = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      return;
    }
    setError(null);
    try {
      const artifactsClient = createArtifactsClient(gatewayUrl);
      let sessionIds: string[];
      if (targetSessionId) {
        sessionIds = [targetSessionId];
      } else {
        const sessions = await createSessionsClient(gatewayUrl).list(accessToken, {
          excludeTeam: true,
        });
        sessionIds = sessions.slice(0, 10).map((session) => session.id);
      }
      const results = await Promise.all(
        sessionIds.map(async (sessionId) => {
          try {
            const resp = await artifactsClient.listForSession(accessToken, sessionId);
            return extractSessionArtifacts(resp).map((artifact): ArtifactItem => ({
              id: artifact.id,
              name: artifact.name,
              type: inferArtifactType(artifact.name, artifact.type, artifact.mimeType),
              size: formatSize(artifact.sizeBytes),
              time: formatTime(artifact.createdAt),
            }));
          } catch (sessionError) {
            if (targetSessionId) throw sessionError;
            return [];
          }
        }),
      );
      const merged = results.flat();
      setArtifacts(targetSessionId ? merged : merged.slice(0, 50));
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载产物列表失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [accessToken, gatewayUrl, targetSessionId]);

  useEffect(() => {
    void loadArtifacts();
  }, [loadArtifacts]);

  useEffect(() => {
    setSelectedId(targetArtifactId);
  }, [targetArtifactId]);

  const selectedArtifact = selectedId
    ? (artifacts.find((artifact) => artifact.id === selectedId) ?? null)
    : null;
  const selectedPreviewKind = selectedArtifact
    ? resolveArtifactPreviewKind(selectedArtifact.type)
    : null;

  return (
    <Screen>
      <ScreenHeader
        title="产物预览"
        right={
          <TouchableOpacity
            style={styles.headerAction}
            onPress={() => {
              setRefreshing(true);
              void loadArtifacts();
            }}
          >
            <Ionicons name="refresh-outline" size={18} color={colors.aux} />
          </TouchableOpacity>
        }
      />

      {/* Preview area */}
      <View style={styles.previewArea}>
        {selectedArtifact ? (
          selectedPreviewKind === 'image' ? (
            <ArtifactImagePreview key={selectedArtifact.id} artifactId={selectedArtifact.id} />
          ) : selectedPreviewKind === 'text' ? (
            <ArtifactTextPreview key={selectedArtifact.id} artifactId={selectedArtifact.id} />
          ) : (
            <View style={styles.previewState}>
              <Ionicons
                name={TYPE_ICONS[selectedArtifact.type]}
                size={48}
                color={TYPE_COLORS[selectedArtifact.type]}
              />
              <Text style={styles.previewHint}>该类型暂不支持在移动端预览</Text>
            </View>
          )
        ) : (
          <>
            <Ionicons name="document-outline" size={48} color={colors.textSubtle} />
            <Text style={styles.previewHint}>选择一个产物查看预览</Text>
          </>
        )}
      </View>
      {selectedArtifact ? (
        <View style={styles.previewCaption}>
          <Text style={styles.previewName} numberOfLines={1}>
            {selectedArtifact.name}
          </Text>
          <Text style={styles.previewMeta}>
            {selectedArtifact.size} · {selectedArtifact.time}
          </Text>
        </View>
      ) : null}

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryLink}
            onPress={() => {
              setLoading(true);
              void loadArtifacts();
            }}
          >
            <Text style={styles.retryLinkText}>重试</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.loadingText}>加载中…</Text>
        </View>
      ) : null}

      {/* Artifact list */}
      {!loading && !error ? (
        <>
          <Text style={styles.sectionTitle}>已生成产物 · {artifacts.length} 个</Text>
          <FlatList
            data={artifacts}
            keyExtractor={(a) => a.id}
            contentContainerStyle={styles.listContent}
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void loadArtifacts();
            }}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Ionicons name="cube-outline" size={40} color={colors.textSubtle} />
                <Text style={styles.emptyTitle}>暂无产物</Text>
                <Text style={styles.emptyDesc}>在会话中生成代码或图片后将出现在这里</Text>
              </View>
            }
            renderItem={({ item }) => {
              const isSelected = selectedId === item.id;
              return (
                <TouchableOpacity
                  style={[styles.artifactCard, isSelected && styles.artifactCardActive]}
                  onPress={() => setSelectedId(item.id)}
                  activeOpacity={0.7}
                >
                  <View
                    style={[styles.iconWrap, { backgroundColor: TYPE_COLORS[item.type] + '1A' }]}
                  >
                    <Ionicons
                      name={TYPE_ICONS[item.type]}
                      size={18}
                      color={TYPE_COLORS[item.type]}
                    />
                  </View>
                  <View style={styles.infoWrap}>
                    <Text style={styles.artifactName}>{item.name}</Text>
                    <Text style={styles.artifactMeta}>
                      {item.size} · {item.time}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            }}
          />
        </>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  headerAction: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },

  previewArea: {
    height: 220,
    marginHorizontal: 16,
    marginBottom: 8,
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    gap: 8,
  },
  previewImage: { width: '100%', height: '100%' },
  previewState: { alignItems: 'center', justifyContent: 'center', gap: 8, padding: 16 },
  previewError: { ...textPresets.caption, color: colors.danger, textAlign: 'center' },
  previewCaption: {
    marginHorizontal: 16,
    marginBottom: 12,
    alignItems: 'center',
    gap: 2,
  },
  textPreviewScroll: { width: '100%', height: '100%' },
  textPreviewContent: { paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  textPreviewText: { ...textPresets.caption, color: colors.textDefault, lineHeight: 18 },
  previewHint: { ...textPresets.body, color: colors.textMuted },
  previewName: { ...textPresets.subheading, color: colors.textStrong },
  previewMeta: { ...textPresets.caption, color: colors.textMuted },

  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },

  errorBox: { marginHorizontal: 16, marginBottom: 12, gap: 8, alignItems: 'center' },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryLink: { paddingHorizontal: 12, paddingVertical: 6 },
  retryLinkText: { ...textPresets.label, color: colors.accent },

  sectionTitle: {
    ...textPresets.subheading,
    color: colors.textStrong,
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  listContent: { paddingHorizontal: 16, gap: 8, paddingBottom: 32 },

  emptyBox: { alignItems: 'center', gap: 8, paddingTop: 40 },
  emptyTitle: { ...textPresets.subheading, color: colors.textStrong },
  emptyDesc: { ...textPresets.body, color: colors.textMuted, textAlign: 'center' },

  artifactCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
  },
  artifactCardActive: {
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  infoWrap: { flex: 1, gap: 2 },
  artifactName: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  artifactMeta: { ...textPresets.caption, color: colors.textMuted },
});
