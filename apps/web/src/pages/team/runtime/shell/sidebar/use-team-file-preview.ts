/**
 * 260530-team-page · Wave 2 · useTeamFilePreview（F5 文件内联预览取数）
 *
 * 单击文件树节点 → 拉取文件内容用于内联预览。
 *
 * 文本文件走 `readFile`，图片走 `readFileBinary`，其余二进制类型交由
 * FilePreviewPane 的 binary notice 渲染。
 *
 * 预览打开期间复用编辑器的活动文件重校验：轻量指纹轮询 + 工作区脏标记 +
 * 窗口聚焦/可见恢复，磁盘变化后自动重读（只读预览没有未保存编辑，可以直接覆盖）；
 * 文件被删除 / 重命名时清空内容并给出明确错误。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createWorkspaceClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../../../stores/auth/auth.js';
import { useWorkspaceReadIdentity } from '../../../../../stores/ui/uiState.js';
import { getFilePreviewKind, isBinaryPreviewKind } from '../../../../../utils/file/file-preview.js';
import { loadPreviewContent } from '../../../../../utils/file/load-preview-content.js';
import {
  fetchWorkspaceFileStat,
  isMissingFileError,
} from '../../../../../utils/file/workspace-file-stat.js';
import {
  useWorkspaceFileRevalidation,
  type WorkspaceFileRevalidationOutcome,
} from '../../../../../hooks/editor/use-workspace-file-revalidation.js';

export interface TeamFilePreviewState {
  /** 当前预览的文件路径（null 表示无预览）。 */
  path: string | null;
  content: string;
  loading: boolean;
  error: string | null;
  /** 磁盘版本令牌：变化时让 Office / HTML 等派生预览重新读取。 */
  refreshToken: number;
  /** 打开某文件的预览。 */
  preview: (path: string) => void;
  /** 关闭预览。 */
  close: () => void;
}

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024; // 2MB 文本上限，超过给提示

export function useTeamFilePreview(workspacePath?: string | null): TeamFilePreviewState {
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const readIdentity = useWorkspaceReadIdentity();
  const [path, setPath] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [etag, setEtag] = useState<string | undefined>(undefined);
  const [missing, setMissing] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const reqIdRef = useRef(0);
  const disposeContentRef = useRef<() => void>(() => undefined);

  const resetContent = useCallback(() => {
    disposeContentRef.current();
    disposeContentRef.current = () => undefined;
    setContent('');
  }, []);

  const close = useCallback(() => {
    reqIdRef.current += 1;
    setPath(null);
    resetContent();
    setError(null);
    setLoading(false);
    setEtag(undefined);
    setMissing(false);
  }, [resetContent]);

  const preview = useCallback(
    (target: string) => {
      const reqId = ++reqIdRef.current;
      setPath(target);
      setError(null);
      setEtag(undefined);
      setMissing(false);
      resetContent();

      // 二进制类型：不拉取内容，FilePreviewPane 会渲染 binary notice / Office 预览。
      const kind = getFilePreviewKind(target);
      if (kind && isBinaryPreviewKind(kind)) {
        setLoading(false);
        return;
      }

      if (!token || !gatewayUrl) {
        setError('未连接到网关，无法预览文件。');
        setLoading(false);
        return;
      }

      setLoading(true);
      const client = createWorkspaceClient(gatewayUrl);
      void loadPreviewContent({
        client,
        token,
        path: target,
        workspaceRoot: workspacePath,
        identity: readIdentity,
        allowOutsideWorkspace: true,
      })
        .then((loaded) => {
          if (reqIdRef.current !== reqId) {
            loaded.dispose();
            return;
          }
          disposeContentRef.current();
          disposeContentRef.current = loaded.dispose;
          setEtag(loaded.etag);
          if (kind === 'image') {
            setContent(loaded.content);
            setLoading(false);
            return;
          }
          const text = loaded.content;
          if (text.length > MAX_PREVIEW_BYTES) {
            setContent(text.slice(0, MAX_PREVIEW_BYTES));
            setError('文件较大，仅预览前 2MB 内容。');
          } else {
            setContent(text);
          }
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (reqIdRef.current !== reqId) {
            return;
          }
          setError(err instanceof Error ? err.message : '读取文件失败。');
          setContent('');
          setLoading(false);
        });
    },
    [token, gatewayUrl, workspacePath, readIdentity, resetContent],
  );

  /** 自动重校验发现磁盘变化后重读当前预览；只读预览可直接覆盖。 */
  const reloadPreview = useCallback(
    async (target: string, reqId: number) => {
      if (!token || !gatewayUrl) return;
      const kind = getFilePreviewKind(target);
      const client = createWorkspaceClient(gatewayUrl);
      if (kind && isBinaryPreviewKind(kind)) {
        try {
          const stat = await fetchWorkspaceFileStat({
            client,
            token,
            path: target,
            workspaceRoot: workspacePath,
            identity: readIdentity,
            allowOutsideWorkspace: true,
          });
          if (reqIdRef.current !== reqId) return;
          setEtag(stat.etag);
          setMissing(false);
          setError(null);
          setRefreshToken((current) => current + 1);
        } catch (err) {
          if (reqIdRef.current !== reqId) return;
          if (isMissingFileError(err)) {
            disposeContentRef.current();
            disposeContentRef.current = () => undefined;
            setContent('');
            setEtag(undefined);
            setMissing(true);
            setError('文件已删除或重命名。');
          }
        }
        return;
      }

      try {
        const loaded = await loadPreviewContent({
          client,
          token,
          path: target,
          workspaceRoot: workspacePath,
          identity: readIdentity,
          allowOutsideWorkspace: true,
          fresh: true,
        });
        if (reqIdRef.current !== reqId) {
          loaded.dispose();
          return;
        }
        disposeContentRef.current();
        disposeContentRef.current = loaded.dispose;
        setEtag(loaded.etag);
        setMissing(false);
        setRefreshToken((current) => current + 1);
        if (kind === 'image') {
          setContent(loaded.content);
          setError(null);
          return;
        }
        const text = loaded.content;
        if (text.length > MAX_PREVIEW_BYTES) {
          setContent(text.slice(0, MAX_PREVIEW_BYTES));
          setError('文件较大，仅预览前 2MB 内容。');
        } else {
          setContent(text);
          setError(null);
        }
      } catch (err) {
        if (reqIdRef.current !== reqId) return;
        if (isMissingFileError(err)) {
          disposeContentRef.current();
          disposeContentRef.current = () => undefined;
          setContent('');
          setEtag(undefined);
          setMissing(true);
          setError('文件已删除或重命名。');
          return;
        }
        setError(err instanceof Error ? err.message : '读取文件失败。');
      }
    },
    [gatewayUrl, readIdentity, token, workspacePath],
  );

  const handleRevalidationOutcome = useCallback(
    (outcome: WorkspaceFileRevalidationOutcome) => {
      if (path === null || outcome.path !== path) return;
      if (outcome.kind === 'missing') {
        disposeContentRef.current();
        disposeContentRef.current = () => undefined;
        setContent('');
        setEtag(undefined);
        setMissing(true);
        setError('文件已删除或重命名。');
        return;
      }
      if (outcome.kind === 'baseline') {
        if (missing) {
          setMissing(false);
          const reqId = ++reqIdRef.current;
          void reloadPreview(outcome.path, reqId);
          return;
        }
        if (etag === undefined) {
          setEtag(outcome.stat.etag);
        }
        return;
      }
      // changed
      const reqId = ++reqIdRef.current;
      void reloadPreview(outcome.path, reqId);
    },
    [etag, missing, path, reloadPreview],
  );

  const handleWorkspaceChanged = useCallback(() => {
    if (!path) return;
    // HTML 预览会内联同工作区资源；资源变化时文件本身指纹不变，靠 revision 触发重算。
    if (getFilePreviewKind(path) !== 'html') return;
    setRefreshToken((current) => current + 1);
  }, [path]);

  useWorkspaceFileRevalidation({
    enabled: path !== null,
    path,
    etag,
    workspaceRoot: workspacePath ?? null,
    allowOutsideWorkspace: true,
    onOutcome: handleRevalidationOutcome,
    onWorkspaceChanged: handleWorkspaceChanged,
  });

  useEffect(() => {
    return () => {
      disposeContentRef.current();
      disposeContentRef.current = () => undefined;
    };
  }, []);

  // workspace 切换时清空预览，避免跨工作区串内容。
  //
  // 这里把 close 一并列入依赖，而**不是**加 eslint-disable 注释：close 的引用链
  // （resetContent 是 deps 为 [] 的 useCallback）全稳定，列进来语义不变；
  // 而 disable 注释会被 React Compiler 按文本识别为「抑制 memoization」，
  // 导致整个 hook 放弃优化（实测本文件因此 1 个函数脱靶）。
  useEffect(() => {
    close();
  }, [close, workspacePath]);

  return { path, content, loading, error, refreshToken, preview, close };
}
