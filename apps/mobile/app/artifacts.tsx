import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  ActivityIndicator,
  Image,
  ScrollView,
  Alert,
  Modal,
  TextInput,
  KeyboardAvoidingView,
  Platform,
  TouchableWithoutFeedback,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useFocusEffect } from 'expo-router';
import { createArtifactsClient, createSessionsClient } from '@openAwork/web-client';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import { ScreenHeader } from '../src/components/ui';
import { useAuthStore } from '../src/store/auth';
import {
  invalidateArtifactImageCache,
  useArtifactImageSource,
} from '../src/hooks/use-artifact-image-source';
import {
  clipArtifactPreviewText,
  extractArtifactContent,
  resolveArtifactPreviewKind,
} from '../src/artifacts/artifact-preview';
import {
  extractSessionArtifacts,
  filterArtifactsAfterDelete,
  replaceSessionArtifact,
  type SessionArtifactKind,
  type SessionArtifactRecord,
} from '../src/artifacts/session-artifacts';
import {
  ARTIFACT_TITLE_MAX_LENGTH,
  buildArtifactEditDraft,
  describeArtifactActionError,
  extractArtifactVersions,
  formatArtifactActor,
  formatArtifactVersionTime,
  validateArtifactEditForm,
  type ArtifactEditForm,
  type ArtifactVersionItem,
} from '../src/artifacts/artifact-actions';

type ArtifactPreviewCategory = 'code' | 'image' | 'file' | 'html';

interface ArtifactItem {
  id: string;
  name: string;
  type: ArtifactPreviewCategory;
  size: string;
  time: string;
  kind: SessionArtifactKind;
  sessionId?: string;
}

interface VersionsState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  items: ArtifactVersionItem[];
  currentVersion: number | null;
  error: string | null;
}

const EMPTY_VERSIONS: VersionsState = {
  status: 'idle',
  items: [],
  currentVersion: null,
  error: null,
};

const TYPE_ICONS: Record<ArtifactPreviewCategory, keyof typeof Ionicons.glyphMap> = {
  code: 'code-slash-outline',
  image: 'image-outline',
  html: 'globe-outline',
  file: 'document-outline',
};

const TYPE_COLORS: Record<ArtifactPreviewCategory, string> = {
  code: colors.accent,
  image: colors.contrast,
  html: colors.aux,
  file: colors.textMuted,
};

const KIND_LABEL: Record<SessionArtifactKind, string> = {
  content: '内容产物',
  upload: '上传附件',
};

function inferArtifactType(
  name: string,
  rawType: unknown,
  mimeType?: string,
): ArtifactPreviewCategory {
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

/** 列表刷新后判断某产物的图片缓存是否需要定向失效（版本 / 大小 / 类型变化）。 */
function hasArtifactImageInputChanged(
  previous: SessionArtifactRecord,
  next: SessionArtifactRecord,
): boolean {
  return (
    previous.version !== next.version ||
    previous.sizeBytes !== next.sizeBytes ||
    previous.mimeType !== next.mimeType ||
    previous.type !== next.type ||
    previous.createdAt !== next.createdAt
  );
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

function ArtifactTextPreview({
  artifactId,
  isHtml = false,
}: {
  artifactId: string;
  isHtml?: boolean;
}) {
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
      {isHtml ? (
        <Text style={styles.previewSourceLabel}>HTML 源码预览（仅展示源码，不渲染页面）</Text>
      ) : null}
      <Text selectable style={styles.textPreviewText}>
        {state.text}
      </Text>
      {state.truncated ? (
        <Text style={styles.previewHint}>内容过长，仅展示前 20000 个字符</Text>
      ) : null}
    </ScrollView>
  );
}

interface ArtifactActionButtonProps {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  onPress: () => void;
  tone?: 'default' | 'danger';
  loading?: boolean;
  disabled?: boolean;
}

function ArtifactActionButton({
  icon,
  label,
  onPress,
  tone = 'default',
  loading = false,
  disabled = false,
}: ArtifactActionButtonProps) {
  const isDisabled = disabled || loading;
  const tint = tone === 'danger' ? colors.danger : colors.accent;
  return (
    <TouchableOpacity
      style={[
        styles.actionButton,
        tone === 'danger' ? styles.actionButtonDanger : null,
        isDisabled ? styles.actionButtonDisabled : null,
      ]}
      onPress={onPress}
      disabled={isDisabled}
      activeOpacity={0.75}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      {loading ? (
        <ActivityIndicator size="small" color={tint} />
      ) : (
        <Ionicons name={icon} size={15} color={tint} />
      )}
      <Text
        style={[styles.actionButtonText, tone === 'danger' ? styles.actionButtonTextDanger : null]}
      >
        {label}
      </Text>
    </TouchableOpacity>
  );
}

/** S24: 浏览器与产物预览 */
export default function ArtifactPreviewScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();
  const params = useLocalSearchParams();
  const targetSessionId = firstRouteParam(params['sessionId']);
  const targetArtifactId = firstRouteParam(params['artifactId']);
  const [records, setRecords] = useState<SessionArtifactRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(targetArtifactId);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [actionFeedback, setActionFeedback] = useState<{
    tone: 'success' | 'error';
    message: string;
  } | null>(null);

  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<VersionsState>(EMPTY_VERSIONS);
  const versionsSeqRef = useRef(0);

  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [revertingVersionId, setRevertingVersionId] = useState<string | null>(null);

  const [editVisible, setEditVisible] = useState(false);
  const [editLoading, setEditLoading] = useState(false);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editAttempted, setEditAttempted] = useState(false);
  const [editForm, setEditForm] = useState<ArtifactEditForm>({ title: '', content: '' });
  const [editSubmitError, setEditSubmitError] = useState<string | null>(null);
  const editLoadSeqRef = useRef(0);
  const recordsRef = useRef<SessionArtifactRecord[]>([]);
  const hasFocusedOnceRef = useRef(false);

  const invalidateArtifactCache = useCallback(
    (artifactId: string | null | undefined) => {
      if (!gatewayUrl || !artifactId) return;
      invalidateArtifactImageCache(gatewayUrl, artifactId);
    },
    [gatewayUrl],
  );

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
            // 保留来源会话，后续上传附件删除需要 `removeFromSession(token, sessionId, id)`。
            return extractSessionArtifacts(resp, { sessionId });
          } catch (sessionError) {
            if (targetSessionId) throw sessionError;
            return [];
          }
        }),
      );
      const merged = results.flat().sort((left, right) => right.createdAt - left.createdAt);
      const nextRecords = targetSessionId ? merged : merged.slice(0, 50);
      const previousRecords = recordsRef.current;
      if (previousRecords.length > 0) {
        const nextById = new Map(merged.map((record) => [record.id, record]));
        for (const previous of previousRecords) {
          const next = nextById.get(previous.id);
          if (!next) {
            invalidateArtifactCache(previous.id);
            continue;
          }
          if (hasArtifactImageInputChanged(previous, next)) {
            invalidateArtifactCache(next.id);
          }
        }
      }
      recordsRef.current = nextRecords;
      setRecords(nextRecords);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载产物列表失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [accessToken, gatewayUrl, invalidateArtifactCache, targetSessionId]);

  useEffect(() => {
    void loadArtifacts();
  }, [loadArtifacts]);

  useEffect(() => {
    recordsRef.current = records;
  }, [records]);

  useFocusEffect(
    useCallback(() => {
      if (!hasFocusedOnceRef.current) {
        hasFocusedOnceRef.current = true;
        return;
      }
      void loadArtifacts();
    }, [loadArtifacts]),
  );

  useEffect(() => {
    setSelectedId(targetArtifactId);
  }, [targetArtifactId]);

  useEffect(() => {
    versionsSeqRef.current += 1;
    editLoadSeqRef.current += 1;
    setVersionsOpen(false);
    setVersions(EMPTY_VERSIONS);
    setEditVisible(false);
    setEditAttempted(false);
    setEditSubmitError(null);
    setEditSubmitting(false);
    setRevertingVersionId(null);
  }, [selectedId]);

  const artifacts = useMemo<ArtifactItem[]>(
    () =>
      records.map((record) => ({
        id: record.id,
        name: record.name,
        type: inferArtifactType(record.name, record.type, record.mimeType),
        size: formatSize(record.sizeBytes),
        time: formatTime(record.createdAt),
        kind: record.kind,
        ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      })),
    [records],
  );

  const selectedRecord = selectedId
    ? (records.find((record) => record.id === selectedId) ?? null)
    : null;
  const selectedArtifact = selectedId
    ? (artifacts.find((artifact) => artifact.id === selectedId) ?? null)
    : null;
  const selectedPreviewKind = selectedArtifact
    ? resolveArtifactPreviewKind(selectedArtifact.type)
    : null;
  const editValidation = useMemo(() => validateArtifactEditForm(editForm), [editForm]);
  const actionBusy =
    editLoading || editSubmitting || deletingId !== null || revertingVersionId !== null;

  const loadVersions = useCallback(
    async (artifact: SessionArtifactRecord) => {
      if (!accessToken || !gatewayUrl) {
        setVersions({
          status: 'error',
          items: [],
          currentVersion: null,
          error: '请先登录并连接网关',
        });
        return;
      }
      const seq = versionsSeqRef.current + 1;
      versionsSeqRef.current = seq;
      setVersions({ status: 'loading', items: [], currentVersion: null, error: null });
      try {
        const response = await createArtifactsClient(gatewayUrl).listVersions(
          accessToken,
          artifact.id,
        );
        if (versionsSeqRef.current !== seq) return;
        const snapshot = extractArtifactVersions(response, { fallbackTitle: artifact.name });
        setVersions({
          status: 'ready',
          items: snapshot.items,
          currentVersion: snapshot.currentVersion,
          error: null,
        });
      } catch (cause) {
        if (versionsSeqRef.current !== seq) return;
        setVersions({
          status: 'error',
          items: [],
          currentVersion: null,
          error: describeArtifactActionError(cause, '读取版本历史'),
        });
      }
    },
    [accessToken, gatewayUrl],
  );

  const toggleVersions = (artifact: SessionArtifactRecord) => {
    if (versionsOpen) {
      setVersionsOpen(false);
      return;
    }
    setVersionsOpen(true);
    void loadVersions(artifact);
  };

  const performDelete = async (artifact: SessionArtifactRecord) => {
    if (!accessToken || !gatewayUrl) {
      setActionFeedback({ tone: 'error', message: '请先登录并连接网关' });
      return;
    }
    if (artifact.kind === 'upload' && !artifact.sessionId) {
      setActionFeedback({ tone: 'error', message: '缺少会话信息，无法删除该附件。' });
      return;
    }
    const actionLabel = artifact.kind === 'content' ? '删除产物' : '删除附件';
    setActionFeedback(null);
    setDeletingId(artifact.id);
    try {
      const artifactsClient = createArtifactsClient(gatewayUrl);
      let alreadyGone = false;
      if (artifact.kind === 'content') {
        await artifactsClient.remove(accessToken, artifact.id);
      } else {
        const removed = await artifactsClient.removeFromSession(
          accessToken,
          artifact.sessionId as string,
          artifact.id,
        );
        alreadyGone = !removed;
      }
      invalidateArtifactCache(artifact.id);
      const remaining = filterArtifactsAfterDelete(records, artifact.id);
      setRecords((previous) => filterArtifactsAfterDelete(previous, artifact.id));
      if (selectedId === artifact.id) {
        setSelectedId(remaining[0]?.id ?? null);
      }
      setActionFeedback({
        tone: 'success',
        message:
          artifact.kind === 'content'
            ? '已删除产物'
            : alreadyGone
              ? '附件已不在会话中，已从列表移除'
              : '已删除附件',
      });
    } catch (cause) {
      setActionFeedback({
        tone: 'error',
        message: describeArtifactActionError(cause, actionLabel),
      });
    } finally {
      setDeletingId(null);
    }
  };

  const requestDelete = (artifact: SessionArtifactRecord) => {
    const isContent = artifact.kind === 'content';
    Alert.alert(
      isContent ? '删除产物' : '删除附件',
      isContent
        ? `确认删除「${artifact.name}」？该产物及其全部版本记录将被永久删除，无法恢复。`
        : `确认删除上传附件「${artifact.name}」？该附件及其磁盘文件将被删除，无法恢复。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => {
            void performDelete(artifact);
          },
        },
      ],
    );
  };

  const performRevert = async (artifact: SessionArtifactRecord, version: ArtifactVersionItem) => {
    if (!accessToken || !gatewayUrl) {
      setActionFeedback({ tone: 'error', message: '请先登录并连接网关' });
      return;
    }
    setActionFeedback(null);
    setRevertingVersionId(version.id);
    try {
      const response = await createArtifactsClient(gatewayUrl).revert(accessToken, artifact.id, {
        versionId: version.id,
      });
      invalidateArtifactCache(artifact.id);
      if (response?.artifact) {
        setRecords((previous) => replaceSessionArtifact(previous, response.artifact));
      }
      setPreviewNonce((value) => value + 1);
      setActionFeedback({ tone: 'success', message: `已恢复到 ${version.label}` });
      await loadVersions(artifact);
    } catch (cause) {
      setActionFeedback({
        tone: 'error',
        message: describeArtifactActionError(cause, '恢复产物版本'),
      });
    } finally {
      setRevertingVersionId(null);
    }
  };

  const requestRevert = (artifact: SessionArtifactRecord, version: ArtifactVersionItem) => {
    Alert.alert(
      '恢复历史版本',
      `确认将「${artifact.name}」恢复到 ${version.label}？恢复会以该版本内容生成一个新的版本记录。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '恢复',
          onPress: () => {
            void performRevert(artifact, version);
          },
        },
      ],
    );
  };

  const openEditModal = async (artifact: SessionArtifactRecord) => {
    if (!accessToken || !gatewayUrl) {
      setActionFeedback({ tone: 'error', message: '请先登录并连接网关' });
      return;
    }
    const seq = editLoadSeqRef.current + 1;
    editLoadSeqRef.current = seq;
    setActionFeedback(null);
    setEditLoading(true);
    try {
      const response = await createArtifactsClient(gatewayUrl).get(accessToken, artifact.id);
      if (editLoadSeqRef.current !== seq) return;
      const draft = buildArtifactEditDraft(response?.artifact, { fallbackTitle: artifact.name });
      if (!draft) {
        throw new Error('无法读取产物内容，暂不能编辑。');
      }
      setEditForm(draft);
      setEditAttempted(false);
      setEditSubmitError(null);
      setEditVisible(true);
    } catch (cause) {
      if (editLoadSeqRef.current !== seq) return;
      setActionFeedback({
        tone: 'error',
        message: describeArtifactActionError(cause, '读取产物内容'),
      });
    } finally {
      if (editLoadSeqRef.current === seq) {
        setEditLoading(false);
      }
    }
  };

  const closeEditModal = () => {
    if (editSubmitting) return;
    setEditVisible(false);
  };

  const submitEdit = async () => {
    if (!selectedRecord || selectedRecord.kind !== 'content' || !accessToken || !gatewayUrl) {
      return;
    }
    setEditAttempted(true);
    const validation = validateArtifactEditForm(editForm);
    if (!validation.ok) {
      return;
    }
    setEditSubmitting(true);
    setEditSubmitError(null);
    try {
      const response = await createArtifactsClient(gatewayUrl).update(
        accessToken,
        selectedRecord.id,
        {
          title: validation.normalized.title,
          content: validation.normalized.content,
        },
      );
      invalidateArtifactCache(selectedRecord.id);
      if (response?.artifact) {
        setRecords((previous) => replaceSessionArtifact(previous, response.artifact));
      } else {
        void loadArtifacts();
      }
      setPreviewNonce((value) => value + 1);
      setEditVisible(false);
      setActionFeedback({
        tone: 'success',
        message: `已保存「${validation.normalized.title}」`,
      });
      if (versionsOpen) {
        void loadVersions({ ...selectedRecord, name: validation.normalized.title });
      }
    } catch (cause) {
      setEditSubmitError(describeArtifactActionError(cause, '更新产物'));
    } finally {
      setEditSubmitting(false);
    }
  };

  return (
    <Screen>
      <ScreenHeader
        title="产物预览"
        right={
          <TouchableOpacity
            style={styles.headerAction}
            onPress={() => {
              invalidateArtifactCache(selectedId);
              setRefreshing(true);
              void loadArtifacts();
            }}
          >
            <Ionicons name="refresh-outline" size={18} color={colors.aux} />
          </TouchableOpacity>
        }
      />

      {actionFeedback ? (
        <View
          style={[
            styles.feedbackBox,
            actionFeedback.tone === 'error' ? styles.feedbackErrorBox : styles.feedbackSuccessBox,
          ]}
        >
          <Text
            style={[
              styles.feedbackText,
              actionFeedback.tone === 'error'
                ? styles.feedbackErrorText
                : styles.feedbackSuccessText,
            ]}
          >
            {actionFeedback.message}
          </Text>
          <TouchableOpacity
            style={styles.feedbackClose}
            onPress={() => setActionFeedback(null)}
            accessibilityRole="button"
            accessibilityLabel="关闭提示"
          >
            <Ionicons name="close" size={14} color={colors.textMuted} />
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Preview area */}
      <View style={styles.previewArea}>
        {selectedArtifact ? (
          selectedPreviewKind === 'image' ? (
            <ArtifactImagePreview
              key={`${selectedArtifact.id}:${previewNonce}`}
              artifactId={selectedArtifact.id}
            />
          ) : selectedPreviewKind === 'text' ? (
            <ArtifactTextPreview
              key={`${selectedArtifact.id}:${previewNonce}`}
              artifactId={selectedArtifact.id}
              isHtml={selectedArtifact.type === 'html'}
            />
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
            {selectedArtifact.size} · {selectedArtifact.time} · {KIND_LABEL[selectedArtifact.kind]}
          </Text>
        </View>
      ) : null}

      {selectedRecord ? (
        <View style={styles.actionBar}>
          {selectedRecord.kind === 'content' ? (
            <>
              <ArtifactActionButton
                icon="create-outline"
                label="编辑"
                loading={editLoading}
                disabled={actionBusy}
                onPress={() => {
                  void openEditModal(selectedRecord);
                }}
              />
              <ArtifactActionButton
                icon="git-branch-outline"
                label={versionsOpen ? '收起版本' : '版本历史'}
                loading={versionsOpen && versions.status === 'loading'}
                disabled={actionBusy}
                onPress={() => toggleVersions(selectedRecord)}
              />
              <ArtifactActionButton
                icon="trash-outline"
                label="删除"
                tone="danger"
                loading={deletingId === selectedRecord.id}
                disabled={actionBusy}
                onPress={() => requestDelete(selectedRecord)}
              />
            </>
          ) : (
            <ArtifactActionButton
              icon="trash-outline"
              label="删除附件"
              tone="danger"
              loading={deletingId === selectedRecord.id}
              disabled={actionBusy}
              onPress={() => requestDelete(selectedRecord)}
            />
          )}
        </View>
      ) : null}

      {selectedRecord?.kind === 'content' && versionsOpen ? (
        <View style={styles.versionsPanel}>
          <View style={styles.versionsHeader}>
            <Text style={styles.versionsTitle}>版本历史</Text>
            <TouchableOpacity
              style={styles.versionsReload}
              disabled={versions.status === 'loading' || actionBusy}
              onPress={() => {
                void loadVersions(selectedRecord);
              }}
              accessibilityRole="button"
              accessibilityLabel="刷新版本历史"
            >
              <Ionicons name="refresh-outline" size={15} color={colors.textMuted} />
            </TouchableOpacity>
          </View>
          {versions.status === 'loading' ? (
            <View style={styles.versionsState}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={styles.previewHint}>正在加载版本…</Text>
            </View>
          ) : versions.status === 'error' ? (
            <View style={styles.versionsState}>
              <Text style={styles.previewError}>{versions.error ?? '加载版本失败'}</Text>
              <TouchableOpacity
                style={styles.retryLink}
                onPress={() => {
                  void loadVersions(selectedRecord);
                }}
              >
                <Text style={styles.retryLinkText}>重试</Text>
              </TouchableOpacity>
            </View>
          ) : versions.items.length === 0 ? (
            <View style={styles.versionsState}>
              <Text style={styles.previewHint}>暂无历史版本</Text>
            </View>
          ) : (
            <ScrollView
              style={styles.versionsScroll}
              nestedScrollEnabled
              contentContainerStyle={styles.versionsContent}
            >
              {versions.items.map((version) => {
                const isCurrent =
                  version.versionNumber !== null &&
                  versions.currentVersion !== null &&
                  version.versionNumber === versions.currentVersion;
                const isReverting = revertingVersionId === version.id;
                const revertDisabled = isCurrent || actionBusy;
                return (
                  <View key={version.id} style={styles.versionRow}>
                    <View style={styles.versionMetaRow}>
                      <Text style={styles.versionLabel}>
                        {version.label}
                        {isCurrent ? ' · 当前版本' : ''}
                      </Text>
                      <Text style={styles.versionMeta}>
                        {formatArtifactVersionTime(version.createdAt)} ·{' '}
                        {formatArtifactActor(version.createdBy)}
                      </Text>
                    </View>
                    <Text style={styles.versionTitle} numberOfLines={1}>
                      {version.title}
                    </Text>
                    <Text style={styles.versionContent} numberOfLines={3}>
                      {version.contentPreview || '（空内容）'}
                    </Text>
                    <TouchableOpacity
                      style={[
                        styles.versionRevertBtn,
                        revertDisabled ? styles.actionButtonDisabled : null,
                      ]}
                      disabled={revertDisabled}
                      onPress={() => requestRevert(selectedRecord, version)}
                      accessibilityRole="button"
                      accessibilityLabel={isCurrent ? '当前版本' : `恢复到 ${version.label}`}
                    >
                      {isReverting ? (
                        <ActivityIndicator size="small" color={colors.accent} />
                      ) : (
                        <Text style={styles.versionRevertText}>
                          {isCurrent ? '当前版本' : '恢复到此版本'}
                        </Text>
                      )}
                    </TouchableOpacity>
                  </View>
                );
              })}
            </ScrollView>
          )}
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
            style={styles.list}
            data={artifacts}
            keyExtractor={(a) => a.id}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
            refreshing={refreshing}
            onRefresh={() => {
              invalidateArtifactCache(selectedId);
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
                      {item.size} · {item.time} · {KIND_LABEL[item.kind]}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            }}
          />
        </>
      ) : null}

      <Modal
        visible={editVisible}
        animationType="slide"
        transparent
        onRequestClose={closeEditModal}
      >
        <View style={styles.modalRoot}>
          <TouchableWithoutFeedback onPress={closeEditModal}>
            <View style={styles.modalBackdrop} />
          </TouchableWithoutFeedback>
          <KeyboardAvoidingView
            style={styles.modalKeyboard}
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            keyboardVerticalOffset={60}
            pointerEvents="box-none"
          >
            <View style={styles.modalSheet}>
              <View style={styles.modalHandle} />
              <View style={styles.modalHeader}>
                <Text style={styles.modalTitle}>编辑产物</Text>
                <TouchableOpacity
                  style={styles.modalClose}
                  disabled={editSubmitting}
                  onPress={closeEditModal}
                  accessibilityRole="button"
                  accessibilityLabel="关闭编辑"
                >
                  <Ionicons name="close" size={18} color={colors.textMuted} />
                </TouchableOpacity>
              </View>
              <ScrollView
                style={styles.modalBody}
                contentContainerStyle={styles.modalBodyContent}
                keyboardShouldPersistTaps="handled"
              >
                <Text style={styles.fieldLabel}>标题</Text>
                <TextInput
                  style={[
                    styles.fieldInput,
                    editAttempted && editValidation.errors.title ? styles.fieldInputError : null,
                  ]}
                  value={editForm.title}
                  onChangeText={(value) => {
                    setEditSubmitError(null);
                    setEditForm((previous) => ({ ...previous, title: value }));
                  }}
                  placeholder="产物标题"
                  placeholderTextColor={colors.textSubtle}
                  maxLength={ARTIFACT_TITLE_MAX_LENGTH}
                  editable={!editSubmitting}
                  accessibilityLabel="产物标题"
                />
                {editAttempted && editValidation.errors.title ? (
                  <Text style={styles.fieldError}>{editValidation.errors.title}</Text>
                ) : null}
                <Text style={[styles.fieldLabel, styles.fieldLabelSpaced]}>内容</Text>
                <TextInput
                  style={[
                    styles.fieldInput,
                    styles.fieldTextarea,
                    editAttempted && editValidation.errors.content ? styles.fieldInputError : null,
                  ]}
                  value={editForm.content}
                  onChangeText={(value) => {
                    setEditSubmitError(null);
                    setEditForm((previous) => ({ ...previous, content: value }));
                  }}
                  placeholder="产物内容"
                  placeholderTextColor={colors.textSubtle}
                  multiline
                  textAlignVertical="top"
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!editSubmitting}
                  accessibilityLabel="产物内容"
                />
                {editAttempted && editValidation.errors.content ? (
                  <Text style={styles.fieldError}>{editValidation.errors.content}</Text>
                ) : null}
                {editSubmitError ? <Text style={styles.modalError}>{editSubmitError}</Text> : null}
              </ScrollView>
              <View style={styles.modalActions}>
                <TouchableOpacity
                  style={[styles.modalBtn, styles.modalCancelBtn]}
                  disabled={editSubmitting}
                  onPress={closeEditModal}
                >
                  <Text style={styles.modalCancelText}>取消</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.modalBtn,
                    styles.modalSaveBtn,
                    !editValidation.ok && !editSubmitting ? styles.actionButtonDisabled : null,
                  ]}
                  disabled={editSubmitting}
                  onPress={() => {
                    void submitEdit();
                  }}
                >
                  {editSubmitting ? (
                    <ActivityIndicator size="small" color={colors.white} />
                  ) : (
                    <Text style={styles.modalSaveText}>保存</Text>
                  )}
                </TouchableOpacity>
              </View>
            </View>
          </KeyboardAvoidingView>
        </View>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  headerAction: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },

  feedbackBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: radii.md,
    borderWidth: 1,
  },
  feedbackSuccessBox: {
    backgroundColor: colors.successMuted,
    borderColor: colors.successBorder,
  },
  feedbackErrorBox: {
    backgroundColor: colors.dangerMuted,
    borderColor: colors.dangerBorder,
  },
  feedbackText: { ...textPresets.caption, flex: 1, lineHeight: 16 },
  feedbackSuccessText: { color: colors.success },
  feedbackErrorText: { color: colors.danger },
  feedbackClose: { padding: 4 },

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
    marginBottom: 8,
    alignItems: 'center',
    gap: 2,
  },
  textPreviewScroll: { width: '100%', height: '100%' },
  textPreviewContent: { paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  textPreviewText: { ...textPresets.caption, color: colors.textDefault, lineHeight: 18 },
  previewSourceLabel: { ...textPresets.caption, color: colors.aux, lineHeight: 16 },
  previewHint: { ...textPresets.body, color: colors.textMuted },
  previewName: { ...textPresets.subheading, color: colors.textStrong },
  previewMeta: { ...textPresets.caption, color: colors.textMuted },

  actionBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  actionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  actionButtonDanger: {
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerMuted,
  },
  actionButtonDisabled: { opacity: 0.45 },
  actionButtonText: { ...textPresets.label, color: colors.accent },
  actionButtonTextDanger: { color: colors.danger },

  versionsPanel: {
    marginHorizontal: 16,
    marginBottom: 10,
    padding: 10,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface1,
    gap: 8,
  },
  versionsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  versionsTitle: { ...textPresets.subheading, color: colors.textStrong },
  versionsReload: { padding: 4 },
  versionsState: { alignItems: 'center', gap: 6, paddingVertical: 10 },
  versionsScroll: { maxHeight: 180 },
  versionsContent: { gap: 8, paddingRight: 4 },
  versionRow: {
    gap: 4,
    padding: 8,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.bgBase,
  },
  versionMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  versionLabel: { ...textPresets.label, color: colors.textStrong },
  versionMeta: { ...textPresets.caption, color: colors.textMuted },
  versionTitle: { ...textPresets.bodySmall, color: colors.textDefault },
  versionContent: { ...textPresets.caption, color: colors.textMuted, lineHeight: 15 },
  versionRevertBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
  },
  versionRevertText: { ...textPresets.caption, color: colors.accent },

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
  list: { flex: 1 },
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

  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  modalBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(15,23,61,0.32)',
  },
  modalKeyboard: { flex: 1, justifyContent: 'flex-end' },
  modalSheet: {
    backgroundColor: colors.surface1,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    borderColor: colors.lineDefault,
    maxHeight: '88%',
    paddingBottom: 20,
  },
  modalHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.lineStrong,
    alignSelf: 'center',
    marginTop: 10,
    marginBottom: 6,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.lineDefault,
  },
  modalTitle: { ...textPresets.subheading, color: colors.textStrong },
  modalClose: { padding: 6 },
  modalBody: { flexGrow: 0, flexShrink: 1 },
  modalBodyContent: { paddingHorizontal: 16, paddingVertical: 12 },
  fieldLabel: { ...textPresets.label, color: colors.textDefault, marginBottom: 6 },
  fieldLabelSpaced: { marginTop: 14 },
  fieldInput: {
    ...textPresets.body,
    color: colors.textStrong,
    backgroundColor: colors.bgBase,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  fieldInputError: { borderColor: colors.danger },
  fieldTextarea: { minHeight: 150, maxHeight: 240, lineHeight: 18 },
  fieldError: { ...textPresets.caption, color: colors.danger, marginTop: 4 },
  modalError: { ...textPresets.caption, color: colors.danger, marginTop: 10 },
  modalActions: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: colors.lineDefault,
  },
  modalBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.md,
    paddingVertical: 12,
    minHeight: 44,
  },
  modalCancelBtn: {
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  modalCancelText: { ...textPresets.body, color: colors.textDefault, fontWeight: '600' },
  modalSaveBtn: { backgroundColor: colors.accent },
  modalSaveText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
});
