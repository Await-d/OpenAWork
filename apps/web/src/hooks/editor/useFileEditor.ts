import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { createWorkspaceClient } from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import {
  useUIStateStore,
  useWorkspaceReadIdentity,
  type WorkspaceReadIdentity,
} from '../../stores/ui/uiState.js';
import { resolveBareFilename } from '../../components/chat/file-preview/resolve-bare-filename.js';
import { getFilePreviewKind, isBinaryPreviewKind } from '../../utils/file/file-preview.js';
import { loadPreviewContent } from '../../utils/file/load-preview-content.js';
import { describeFileReadError } from '../../utils/file/file-too-large.js';
import { resolvePreviewBoundaryRoot } from '../../utils/file/preview-read-identity.js';
import {
  fetchWorkspaceFileStat,
  isMissingFileError,
} from '../../utils/file/workspace-file-stat.js';
import {
  WORKSPACE_FILE_ENTRY_EVENT,
  type WorkspaceFileEntryChangeDetail,
  type WorkspaceFileRenameMove,
} from '../../utils/file/workspace-file-entry-events.js';
import { isPathWithinRoot, rebasePath } from '../../utils/workspace-path.js';
import {
  useWorkspaceFileRevalidation,
  type WorkspaceFileRevalidationOutcome,
} from './use-workspace-file-revalidation.js';

export type OpenFileSyncStatus = 'synced' | 'external-change' | 'missing';

export interface OpenFile {
  path: string;
  name: string;
  content: string;
  originalContent: string;
  language: string;
  disposeContent?: () => void;
  /**
   * 服务端读取时是否因超过预览上限而截断了内容。
   *
   * 为 `true` 时 `content` / `originalContent` 只是源文件的前缀。保存路径
   * 必须拒绝写回（见 `saveFile`），否则一次普通保存就会把源文件永久截短。
   */
  truncated?: boolean;
  /** 服务端弱 ETag；用于轮询判断磁盘内容是否变化。 */
  etag?: string;
  /** 每次成功从磁盘重新加载后递增，驱动 Office / HTML 等派生预览刷新。 */
  revision?: number;
  /** 与磁盘的同步状态；缺省视为 `synced`。 */
  syncStatus?: OpenFileSyncStatus;
}

export interface FileEditorOptions {
  /**
   * 是否允许「恢复上次打开的文件」时预读内容，默认 `true`。
   *
   * 传 `false` 只是**推迟**恢复，不丢路径：持久化桶里的路径原样保留，等调用方
   * 把它置回 `true`（宿主真正可见）时，恢复 effect 会照常补读。
   *
   * 用于 keep-alive 宿主：`EditorBrowserWorkspace` 常驻挂载、隐藏只靠 CSS
   * （`width: 0` + `aria-hidden`），组件挂载不代表用户在看它。没有这道门，
   * 进会话就会把上次打开的文件全部预读一遍（每个文件一条 `GET /workspace/file`）。
   */
  restoreEnabled?: boolean;
}

export interface OpenFileOptions {
  /** 1-based line to scroll to / position the cursor on after the file opens. */
  line?: number;
  /**
   * Optional 1-based end line. When set together with `line`, the editor
   * selects (and reveals) the `[line, endLine]` range — used by the `read`
   * tool so clicking a windowed read lands on the lines that were read
   * instead of always snapping to line 1.
   */
  endLine?: number;
}

/**
 * A request to scroll the editor to a particular line once the target file
 * is active and Monaco has mounted. `nonce` lets repeated clicks on the same
 * file/line re-trigger the reveal (a plain `{path,line}` object would be
 * referentially equal and the reveal effect would skip).
 */
export interface RevealTarget {
  path: string;
  line: number;
  endLine?: number;
  nonce: number;
}

function getLanguage(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    json: 'json',
    md: 'markdown',
    mdx: 'markdown',
    css: 'css',
    html: 'html',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    sh: 'shell',
    bash: 'shell',
    py: 'python',
    rs: 'rust',
    go: 'go',
    java: 'java',
    c: 'c',
    cpp: 'cpp',
    cs: 'csharp',
    sql: 'sql',
    xml: 'xml',
    graphql: 'graphql',
    txt: 'plaintext',
  };
  return map[ext] ?? 'plaintext';
}

/**
 * 持久化桶键。**空作用域返回 `null`**，不再退化成 `'__default__'`。
 *
 * `'__default__'` 是一个跨会话、跨工作区的全局共享桶：`/chat` 欢迎页（无会话、
 * 未选工作区）里打开的文件路径会落在那里，之后任何落到同一分支的读取都可能把它
 * 当成「自己的标签」恢复。既然没有作用域就没有归属，宁可这一档不持久化——
 * 内存里的 `openFiles` 仍然正常工作，只是刷新后不恢复。
 */
function workspaceKey(workspacePath: string | null | undefined): string | null {
  return workspacePath && workspacePath.trim().length > 0 ? workspacePath : null;
}

function releaseOpenFileContent(file: OpenFile | null | undefined): void {
  file?.disposeContent?.();
}

/**
 * 空的候选列表**必须是同一个引用**：`restorablePaths` 是恢复 effect 的依赖，
 * 每次渲染新建 `[]` 会让 effect 反复重跑（虽然 guard 会挡住，但白白多一轮比较）。
 */
const EMPTY_PATHS: string[] = [];

/**
 * useFileEditor:按 workspace 隔离的文件编辑器状态。
 *
 * - 打开文件:仅写入当前 workspace 的桶
 * - 切换 workspace:清空内存 openFiles,从新 workspace 桶加载持久化路径
 * - 关闭文件 / 保存:同样仅在当前 workspace 内生效
 *
 * 这样跨 workspace 切回 A 时,A 上次留下的文件会被重新加载;不会再共享一个全局
 * openFilePaths 列表导致跨 workspace 文件路径串。
 */
/**
 * 打开文件的统一包装：置 loading / 清 error → try → catch 交给 `onError` → finally 清 loading。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，也不支持 try 内的
 * 值块（`??`、`?.`）。语义逐字照搬。
 */
async function runOpenFileOnce(ctx: {
  setLoading: (loading: boolean) => void;
  setError: (message: string | null) => void;
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setLoading(true);
  ctx.setError(null);
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.setLoading(false);
  }
}

/**
 * 恢复会话时读取单个持久化文件：二进制预览类型直接给占位内容，读取失败返回 null
 * （单个文件失败不阻塞其它文件，与原 try/catch 语义一致）。
 *
 * 必须留在模块级：try 内的 `??` / 三元是值块，会让编译器报
 * "Support value blocks … within a try/catch statement" 并放弃优化整个 hook（实测）。
 */
async function loadRestoredOpenFileOnce(
  path: string,
  loadPreview: () => Promise<Awaited<ReturnType<typeof loadPreviewContent>>>,
): Promise<OpenFile | null> {
  try {
    const previewKind = getFilePreviewKind(path);
    if (isBinaryPreviewKind(previewKind)) {
      return {
        path,
        name: path.split('/').pop() ?? path,
        content: '',
        originalContent: '',
        language: 'plaintext',
        revision: 0,
        syncStatus: 'synced',
      };
    }
    const next = await loadPreview();
    return {
      path,
      name: path.split('/').pop() ?? path,
      content: next.content,
      originalContent: next.content,
      language: getLanguage(path),
      disposeContent: next.dispose,
      truncated: next.truncated,
      etag: next.etag,
      revision: 0,
      syncStatus: 'synced',
    };
  } catch (_e) {
    // 单个文件加载失败不阻塞其他文件
    return null;
  }
}

/** 用磁盘内容替换干净文件：旧 blob URL 先释放，revision 递增驱动派生预览刷新。 */
function applyReloadedOpenFile(
  file: OpenFile,
  loaded: Awaited<ReturnType<typeof loadPreviewContent>>,
  fallbackEtag?: string,
): OpenFile {
  file.disposeContent?.();
  return {
    ...file,
    content: loaded.content,
    originalContent: loaded.content,
    disposeContent: loaded.dispose,
    truncated: loaded.truncated,
    etag: loaded.etag ?? fallbackEtag,
    revision: (file.revision ?? 0) + 1,
    syncStatus: 'synced',
  };
}

/** 二进制预览（Office / PDF）不读正文：只更新指纹并递增 revision 触发重读。 */
function applyBinaryRevision(file: OpenFile, etag?: string): OpenFile {
  return {
    ...file,
    etag,
    revision: (file.revision ?? 0) + 1,
    syncStatus: 'synced',
  };
}

function applyPathRenames(path: string, renames: readonly WorkspaceFileRenameMove[]): string {
  for (const rename of renames) {
    const rebased = rebasePath(path, rename.oldPath, rename.newPath);
    if (rebased !== null) return rebased;
  }
  return path;
}

function remapOpenFilesForRenames(
  files: OpenFile[],
  renames: readonly WorkspaceFileRenameMove[],
): OpenFile[] {
  if (renames.length === 0) return files;
  let changed = false;
  const next = files.map((file) => {
    const nextPath = applyPathRenames(file.path, renames);
    if (nextPath === file.path) return file;
    changed = true;
    return {
      ...file,
      path: nextPath,
      name: nextPath.split('/').pop() ?? nextPath,
      language: getLanguage(nextPath),
    };
  });
  return changed ? next : files;
}

function markDeletedOpenFiles(files: OpenFile[], deletedPaths: readonly string[]): OpenFile[] {
  if (deletedPaths.length === 0) return files;
  let changed = false;
  const next = files.map((file) => {
    if (file.syncStatus === 'missing') return file;
    if (!deletedPaths.some((deletedPath) => isPathWithinRoot(file.path, deletedPath))) {
      return file;
    }
    changed = true;
    return { ...file, syncStatus: 'missing' as const, etag: undefined };
  });
  return changed ? next : files;
}

function isFileEntryEventRelevant(input: {
  eventRoot: string | null | undefined;
  workspaceRoot: string | null;
  files: readonly OpenFile[];
}): boolean {
  const eventRoot = input.eventRoot;
  if (!eventRoot) return true;
  if (input.workspaceRoot) {
    if (
      isPathWithinRoot(eventRoot, input.workspaceRoot) &&
      isPathWithinRoot(input.workspaceRoot, eventRoot)
    ) {
      return true;
    }
  }
  return input.files.some((file) => isPathWithinRoot(file.path, eventRoot));
}

export function useFileEditor(
  workspacePath?: string | null,
  uiWorkspaceScope?: string | null,
  options?: FileEditorOptions,
) {
  // 只取布尔：调用方每次渲染新建 options 对象不应让恢复 effect 重跑。
  const restoreEnabled = options?.restoreEnabled ?? true;
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const workspaceClient = useMemo(() => createWorkspaceClient(gatewayUrl), [gatewayUrl]);
  const readIdentity = useWorkspaceReadIdentity();

  const persistenceWorkspaceScope = uiWorkspaceScope ?? workspacePath ?? null;
  const wsKey = workspaceKey(persistenceWorkspaceScope);
  const openFilePathsByWorkspace = useUIStateStore((s) => s.openFilePathsByWorkspace);
  const activeFilePathByWorkspace = useUIStateStore((s) => s.activeFilePathByWorkspace);
  const setOpenFilePathsForWorkspace = useUIStateStore((s) => s.setOpenFilePathsForWorkspace);
  const setActiveFilePathForWorkspace = useUIStateStore((s) => s.setActiveFilePathForWorkspace);
  const persistedPaths = useMemo(
    () => (wsKey === null ? EMPTY_PATHS : (openFilePathsByWorkspace[wsKey] ?? EMPTY_PATHS)),
    [openFilePathsByWorkspace, wsKey],
  );
  const activeFilePath = wsKey === null ? null : (activeFilePathByWorkspace[wsKey] ?? null);

  /**
   * 预览读取**实际会用到**的边界根。
   *
   * 与 `loadPreviewContent` → `buildPreviewReadAttempts` 共用
   * `resolvePreviewBoundaryRoot`（唯一判据）。
   *
   * 不能只看 `workspacePath`：它在未绑定工作区的会话里恒为 `null`，而请求会
   * 回落到 `identity.workspaceRoot`（默认工作区根）。两者不同源时「按根过滤」
   * 会退化成「不过滤」，于是拿默认工作区的根去读别的项目的绝对路径 —— 网关
   * 对每条都回 `目标路径超出当前工作区范围。`；而且「过滤没生效」同时意味着
   * 「剔除无效路径的清理也没生效」，同一批标签会在**每次**进入会话时重复被拒
   * （2026-11-30 排障包 14 条 403 即此）。
   */
  const boundaryRoot = resolvePreviewBoundaryRoot(workspacePath, readIdentity);

  // 恢复候选按「请求会用的根」过滤。根未知时不产生任何候选：无边界读取出来
  // 的内容无法判断归属，写回桶里就是下一次 403 的种子。
  const restorablePaths = useMemo(() => {
    if (boundaryRoot === null) return EMPTY_PATHS;
    return persistedPaths.filter((path) => isPathWithinRoot(path, boundaryRoot));
  }, [persistedPaths, boundaryRoot]);

  /**
   * 是否可以把「无效路径」从持久化桶里删掉。
   *
   * **只认 `workspacePath`**（会话绑定的权威根）：`readIdentity` 由宿主 effect
   * 写入，切会话的首帧可能还是上一个会话的值，拿它做删除依据会误删标签。
   * 无权威根时只做「不恢复」，**不清理** —— 脏记录下次仍会被过滤掉，代价只是
   * 内存里多几条字符串。
   */
  const hasAuthoritativeRoot = Boolean(workspacePath?.trim());
  const hasInvalidPersistedPaths =
    hasAuthoritativeRoot && restorablePaths.length !== persistedPaths.length;

  const [openFiles, setOpenFiles] = useState<OpenFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveConflictPath, setSaveConflictPath] = useState<string | null>(null);
  // Pending scroll target. Set when a caller passes a line to openFile;
  // consumed by the editor pane once the file is active + Monaco mounted.
  const [revealTarget, setRevealTarget] = useState<RevealTarget | null>(null);
  const revealNonceRef = useRef(0);
  const openFilesRef = useRef(openFiles);
  const reloadingPathsRef = useRef<Set<string>>(new Set());
  const activeFile = openFiles.find((f) => f.path === activeFilePath) ?? null;
  // 渲染期直接写 ref 会被编译器判为 "Cannot update ref during render" 并放弃优化整个 hook，
  // 故改为 effect 同步；本 effect 声明在下面两个会读取该 ref 的 effect **之前**，同一次提交里
  // 先执行，读取到的仍是最新的 openFiles。
  useEffect(() => {
    openFilesRef.current = openFiles;
  }, [openFiles]);

  // 当 workspace 切换时清掉内存中的 openFiles,后续 reload effect 会按新 workspace
  // 的 persistedPaths 加载文件。
  const lastSeenWorkspaceKeyRef = useRef(wsKey);
  useEffect(() => {
    if (lastSeenWorkspaceKeyRef.current === wsKey) return;
    lastSeenWorkspaceKeyRef.current = wsKey;
    for (const file of openFilesRef.current) {
      releaseOpenFileContent(file);
    }
    setOpenFiles([]);
  }, [wsKey]);

  useEffect(() => {
    return () => {
      for (const file of openFilesRef.current) {
        releaseOpenFileContent(file);
      }
    };
  }, []);

  // 清除过期或串入当前 UI 桶的路径，避免每次挂载都重复请求一个必然被服务端
  // 拒绝的文件；激活文件同时失效时也一并移除。
  useEffect(() => {
    if (!hasAuthoritativeRoot) return;
    if (restorablePaths.length === persistedPaths.length) return;
    setOpenFilePathsForWorkspace(persistenceWorkspaceScope, restorablePaths);
    if (activeFilePath && !restorablePaths.includes(activeFilePath)) {
      setActiveFilePathForWorkspace(persistenceWorkspaceScope, null);
    }
  }, [
    activeFilePath,
    persistedPaths.length,
    persistenceWorkspaceScope,
    restorablePaths,
    setActiveFilePathForWorkspace,
    setOpenFilePathsForWorkspace,
  ]);

  // 把内存 openFiles 同步到当前 workspace 桶。
  // 注意:绝不在 openFiles 为空时回写 store(否则会在 workspace 切换瞬间把刚恢复的
  // 持久化路径清掉)。openFiles=[] 只在两种场景出现:
  //   1) workspace 切换初期,reload effect 还没把文件加载回来
  //   2) 用户在该 workspace 里关掉了最后一个文件 → 由 closeFile 直接调 store setter
  // 两种场景都不能依赖这个 sync effect 来反映"清空"。
  //
  // 原实现用一个渲染期同步的 ref 持有路径列表；渲染期写 ref 会被编译器判为
  // "Cannot access refs during render" 而放弃优化整个 hook，而本 effect 是它
  // 的唯一读者——直接在这里由 openFiles 现算即可，ref 已移除。
  //
  // 依赖刻意不含 openFilePathsByWorkspace / setOpenFilePathsForWorkspace：
  // workspace 切换初期它们会先于 reload effect 变化，被触发就会把旧 workspace
  // 的路径写进新 workspace 的桶。也不要在本 effect 里加回 lint 抑制指令。
  useEffect(() => {
    // 空作用域不持久化（见 `workspaceKey`）：没有归属就不该写进任何桶。
    if (wsKey === null) return;
    if (openFiles.length === 0) return;
    if (lastSeenWorkspaceKeyRef.current !== wsKey) return;
    const next = openFiles.map((f) => f.path);
    const current = openFilePathsByWorkspace[wsKey] ?? [];
    if (current.length === next.length && current.every((p, i) => p === next[i])) return;
    setOpenFilePathsForWorkspace(persistenceWorkspaceScope, next);
  }, [openFiles, wsKey]);

  const setActiveFilePath = useCallback(
    (path: string | null) => {
      if (wsKey === null) return;
      setActiveFilePathForWorkspace(persistenceWorkspaceScope, path);
    },
    [persistenceWorkspaceScope, setActiveFilePathForWorkspace, wsKey],
  );

  const openFile = useCallback(
    async (path: string, options?: OpenFileOptions) => {
      // Build a RevealTarget for the resolved path when the caller asked to
      // jump to a specific line. The nonce makes repeated clicks on the same
      // file+line re-fire the reveal effect downstream.
      const queueReveal = (resolved: string) => {
        if (options?.line == null) return;
        revealNonceRef.current += 1;
        setRevealTarget({
          path: resolved,
          line: options.line,
          ...(options.endLine != null ? { endLine: options.endLine } : {}),
          nonce: revealNonceRef.current,
        });
      };

      // Resolve a possibly-incomplete path (bare filename like
      // `create_quotation.py` from inline-code in chat) to a full
      // workspace path before opening. The same resolver is shared
      // with the hover preview popover; see
      // `./components/chat/file-preview/resolve-bare-filename.ts`.
      const existing = openFiles.find((f) => f.path === path);
      if (existing) {
        setActiveFilePath(path);
        queueReveal(path);
        return;
      }
      const resolvedPath = await resolveBareFilename({
        client: workspaceClient,
        token: token ?? '',
        // 与恢复过滤同源：这里用 `boundaryRoot` 而不是 `workspacePath`，
        // 否则「读」与「恢复」会按两个不同的根判断归属。
        workspaceRoot: boundaryRoot,
        rawPath: path,
        identity: readIdentity,
      });
      // If resolution gave us a path we already have open, just activate it.
      const existingResolved = openFiles.find((f) => f.path === resolvedPath);
      if (existingResolved) {
        setActiveFilePath(resolvedPath);
        queueReveal(resolvedPath);
        return;
      }
      // Binary files: don't readFile, the gateway's utf-8 decode would
      // produce mojibake and Monaco would render garbage. Insert a
      // placeholder OpenFile whose content the FilePreviewPane uses
      // to display a "binary file" notice.
      const previewKind = getFilePreviewKind(resolvedPath);
      if (isBinaryPreviewKind(previewKind)) {
        const name = resolvedPath.split('/').pop() ?? resolvedPath;
        const placeholder: OpenFile = {
          path: resolvedPath,
          name,
          content: '',
          originalContent: '',
          language: 'plaintext',
          revision: 0,
          syncStatus: 'synced',
        };
        setOpenFiles((prev) => [...prev, placeholder]);
        setActiveFilePath(resolvedPath);
        return;
      }
      // 置 loading / 清 error 与 try/catch/finally 一起下沉到模块级 `runOpenFileOnce`。
      await runOpenFileOnce({
        setLoading,
        setError: setSaveError,
        onError: (err) => {
          // 超限时网关返回 413：给出统一的 10MB 提示，而不是裸的英文/状态码文案。
          setSaveError(describeFileReadError(err, '打开文件失败'));
        },
        run: async () => {
          const loaded = await loadPreviewContent({
            client: workspaceClient,
            token: token ?? '',
            path: resolvedPath,
            workspaceRoot: boundaryRoot,
            identity: readIdentity,
          });
          const name = resolvedPath.split('/').pop() ?? resolvedPath;
          const file: OpenFile = {
            path: resolvedPath,
            name,
            content: loaded.content,
            originalContent: loaded.content,
            language: getLanguage(resolvedPath),
            disposeContent: loaded.dispose,
            truncated: loaded.truncated,
            etag: loaded.etag,
            revision: 0,
            syncStatus: 'synced',
          };
          setOpenFiles((prev) => [...prev, file]);
          setActiveFilePath(resolvedPath);
          queueReveal(resolvedPath);
        },
      });
    },
    [boundaryRoot, openFiles, readIdentity, token, workspaceClient, setActiveFilePath],
  );

  // workspace 切换或 persistedPaths 变化时,把 persisted 路径加载成 openFiles。
  useEffect(() => {
    // 先等待上一个 effect 将失效路径从持久化桶中移除。否则初次挂载时会同时
    // 启动一次加载、清理后又重新加载，导致有效文件被重复读取。
    // 根未就绪时不恢复：此刻既无法过滤候选、请求也不会带根，提前读出来的是
    // 「无边界成功」，写回桶后等根到达就变成必然的 403。
    if (boundaryRoot === null) return;
    if (hasInvalidPersistedPaths || restorablePaths.length === 0 || openFiles.length > 0) return;
    // 宿主不可见时只推迟、不预读（见 `FileEditorOptions.restoreEnabled`）。
    // 路径留在桶里，可见后本 effect 因 `restoreEnabled` 变化重跑，自然补读。
    if (!restoreEnabled) return;
    let cancelled = false;
    void (async () => {
      setLoading(true);
      const loaded: OpenFile[] = [];
      for (const path of restorablePaths) {
        // 单个文件的读取（含 try/catch 与值块）下沉到模块级 `loadRestoredOpenFileOnce`。
        const restored = await loadRestoredOpenFileOnce(path, () =>
          loadPreviewContent({
            client: workspaceClient,
            token: token ?? '',
            path,
            workspaceRoot: boundaryRoot,
            identity: readIdentity,
          }),
        );
        if (restored) {
          loaded.push(restored);
        }
      }
      if (!cancelled) {
        setOpenFiles(loaded);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    boundaryRoot,
    hasInvalidPersistedPaths,
    restorablePaths,
    openFiles.length,
    readIdentity,
    restoreEnabled,
    token,
    workspaceClient,
  ]);

  const closeFile = useCallback(
    (path: string) => {
      setOpenFiles((prev) => {
        const idx = prev.findIndex((f) => f.path === path);
        const closingFile = idx >= 0 ? prev[idx] : null;
        const next = prev.filter((f) => f.path !== path);
        releaseOpenFileContent(closingFile);
        if (activeFilePath === path) {
          const nextActive = next[Math.max(0, idx - 1)]?.path ?? next[0]?.path ?? null;
          setActiveFilePath(nextActive);
        }
        // 关到最后一个时,sync effect 不会回写(因为 openFiles=[] 时跳过),这里直接
        // 清掉 store 的当前 workspace 桶,让持久化与内存一致。
        if (next.length === 0 && wsKey !== null) {
          setOpenFilePathsForWorkspace(persistenceWorkspaceScope, []);
        }
        return next;
      });
    },
    [
      activeFilePath,
      persistenceWorkspaceScope,
      setActiveFilePath,
      setOpenFilePathsForWorkspace,
      wsKey,
    ],
  );

  const updateContent = useCallback((path: string, content: string) => {
    setOpenFiles((prev) => prev.map((f) => (f.path === path ? { ...f, content } : f)));
  }, []);

  /**
   * Reorder open file tabs by moving the file at `fromIndex` to `toIndex`.
   *
   * The new order is also written back to the workspace bucket so it
   * survives page reloads. No-ops when indices are out of range or
   * identical.
   */
  const reorderFiles = useCallback(
    (fromIndex: number, toIndex: number) => {
      setOpenFiles((prev) => {
        if (fromIndex === toIndex) return prev;
        if (fromIndex < 0 || fromIndex >= prev.length) return prev;
        if (toIndex < 0 || toIndex >= prev.length) return prev;
        const next = prev.slice();
        const [moved] = next.splice(fromIndex, 1);
        if (!moved) return prev;
        next.splice(toIndex, 0, moved);
        // Persist the new order immediately so a refresh restores it.
        if (wsKey !== null) {
          setOpenFilePathsForWorkspace(
            persistenceWorkspaceScope,
            next.map((f) => f.path),
          );
        }
        return next;
      });
    },
    [persistenceWorkspaceScope, setOpenFilePathsForWorkspace, wsKey],
  );

  const saveFile = useCallback(
    async (path: string, saveOptions?: { force?: boolean }) => {
      const file = openFiles.find((f) => f.path === path);
      if (!file) return;
      // 超限文件只加载了前缀，写回会把源文件永久截短——必须在发起请求前拦死。
      if (file.truncated) {
        setSaveError(
          '文件超过 100KB 预览读取上限，已截断显示。为避免覆盖原文件，保存已禁用；请用编辑器以外的方式修改大文件。',
        );
        return;
      }
      setSaveError(null);
      if (!saveOptions?.force) {
        setSaveConflictPath(null);
      }
      // `??` 与 `...(cond ? … : {})` 都是值块：留在 try 内会让编译器报
      // "Support value blocks … within a try/catch statement"，故先在 try 外构造好。
      const authToken = token ?? '';
      // SSH 远端会话必须下发身份：网关 PUT /workspace/file 的 SSH 分支据此写
      // 远端文件；缺身份时会写到网关本机的同名路径（静默写错位置）。
      const writeIdentity = {
        ...(readIdentity.sessionId ? { sessionId: readIdentity.sessionId } : {}),
        ...(!readIdentity.sessionId && readIdentity.sshConnectionId
          ? { sshConnectionId: readIdentity.sshConnectionId }
          : {}),
        // 与读取同源（`boundaryRoot`），不用 persistenceWorkspaceScope（那是
        // 持久化桶键，可能是 `__session__:xxx`，不是路径）。读写用同一个根，
        // 才不会出现「读得到、写被判越界」或反过来的错配。
        ...(boundaryRoot ? { workspaceRoot: boundaryRoot } : {}),
      };
      try {
        const result = await workspaceClient.writeFile(authToken, path, file.content, {
          ...writeIdentity,
          ...(saveOptions?.force ? { force: true } : {}),
        });
        setSaveConflictPath(null);
        setOpenFiles((prev) =>
          prev.map((f) =>
            f.path === path
              ? {
                  ...f,
                  originalContent: f.content,
                  etag: result?.etag,
                  syncStatus: 'synced',
                }
              : f,
          ),
        );
      } catch (err) {
        setSaveConflictPath(
          typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 409
            ? path
            : null,
        );
        setSaveError(err instanceof Error ? err.message : '保存失败');
      }
    },
    [boundaryRoot, openFiles, readIdentity, token, workspaceClient],
  );

  const forceSaveFile = useCallback(
    async (path: string) => {
      await saveFile(path, { force: true });
    },
    [saveFile],
  );

  /**
   * 从磁盘重新读取文件。
   *
   * 干净文件可被自动重校验调用；脏文件只在用户显式点击「重新加载」时才会走到这里
   * （面板会按脏态调整按钮文案），因此不会出现后台静默覆盖未保存编辑。
   */
  const reloadFile = useCallback(
    async (path: string, fallbackEtag?: string) => {
      if (reloadingPathsRef.current.has(path)) return;
      reloadingPathsRef.current.add(path);
      const authToken = token ?? '';
      if (!authToken) {
        reloadingPathsRef.current.delete(path);
        setSaveError('未登录，无法重新加载文件。');
        return;
      }
      setSaveError(null);
      setSaveConflictPath(null);
      const previewKind = getFilePreviewKind(path);
      if (isBinaryPreviewKind(previewKind)) {
        try {
          const stat = await fetchWorkspaceFileStat({
            client: workspaceClient,
            token: authToken,
            path,
            workspaceRoot: boundaryRoot,
            identity: readIdentity,
          });
          reloadingPathsRef.current.delete(path);
          setOpenFiles((prev) =>
            prev.map((f) => (f.path === path ? applyBinaryRevision(f, stat.etag) : f)),
          );
        } catch (err) {
          reloadingPathsRef.current.delete(path);
          if (isMissingFileError(err)) {
            setOpenFiles((prev) =>
              prev.map((f) =>
                f.path === path ? { ...f, syncStatus: 'missing', etag: undefined } : f,
              ),
            );
            return;
          }
          setSaveError(describeFileReadError(err, '重新加载失败'));
        }
        return;
      }
      try {
        const loaded = await loadPreviewContent({
          client: workspaceClient,
          token: authToken,
          path,
          workspaceRoot: boundaryRoot,
          identity: readIdentity,
          fresh: true,
        });
        reloadingPathsRef.current.delete(path);
        setOpenFiles((prev) =>
          prev.map((f) => (f.path === path ? applyReloadedOpenFile(f, loaded, fallbackEtag) : f)),
        );
      } catch (err) {
        reloadingPathsRef.current.delete(path);
        if (isMissingFileError(err)) {
          setOpenFiles((prev) =>
            prev.map((f) =>
              f.path === path ? { ...f, syncStatus: 'missing', etag: undefined } : f,
            ),
          );
          return;
        }
        setSaveError(describeFileReadError(err, '重新加载失败'));
      }
    },
    [boundaryRoot, readIdentity, token, workspaceClient],
  );

  const handleRevalidationOutcome = useCallback(
    (outcome: WorkspaceFileRevalidationOutcome) => {
      if (outcome.kind === 'missing') {
        setOpenFiles((prev) =>
          prev.map((f) =>
            f.path === outcome.path && f.syncStatus !== 'missing'
              ? { ...f, syncStatus: 'missing', etag: undefined }
              : f,
          ),
        );
        return;
      }

      const file = openFilesRef.current.find((f) => f.path === outcome.path);
      if (!file) return;

      if (outcome.kind === 'baseline') {
        // 缺失后重新出现（或 SSH 首次拿到指纹）：缺失态直接重读；脏文件只提示，不覆盖。
        if (file.syncStatus === 'missing') {
          if (file.content !== file.originalContent) {
            setOpenFiles((prev) =>
              prev.map((f) =>
                f.path === outcome.path
                  ? { ...f, etag: outcome.stat.etag, syncStatus: 'external-change' }
                  : f,
              ),
            );
            return;
          }
          void reloadFile(outcome.path, outcome.stat.etag);
          return;
        }
        setOpenFiles((prev) =>
          prev.map((f) =>
            f.path === outcome.path && f.etag !== outcome.stat.etag
              ? { ...f, etag: outcome.stat.etag }
              : f,
          ),
        );
        return;
      }

      // outcome.kind === 'changed'
      if (file.content !== file.originalContent) {
        setOpenFiles((prev) =>
          prev.map((f) =>
            f.path === outcome.path
              ? { ...f, etag: outcome.stat.etag, syncStatus: 'external-change' }
              : f,
          ),
        );
        return;
      }

      if (isBinaryPreviewKind(getFilePreviewKind(outcome.path))) {
        setOpenFiles((prev) =>
          prev.map((f) =>
            f.path === outcome.path ? applyBinaryRevision(f, outcome.stat.etag) : f,
          ),
        );
        return;
      }

      // 干净文件：自动重新读取磁盘内容。
      void reloadFile(outcome.path, outcome.stat.etag);
    },
    [reloadFile],
  );

  const handleWorkspaceFilesDirty = useCallback(() => {
    if (!activeFilePath) return;
    // HTML 预览会内联同工作区的脚本 / 样式；引用资源变化时文件本身指纹不变，
    // 由脏标记递增 revision 触发重新内联。
    if (getFilePreviewKind(activeFilePath) !== 'html') return;
    setOpenFiles((prev) =>
      prev.map((f) => (f.path === activeFilePath ? { ...f, revision: (f.revision ?? 0) + 1 } : f)),
    );
  }, [activeFilePath]);

  useWorkspaceFileRevalidation({
    enabled: restoreEnabled && activeFile !== null,
    path: activeFile?.path ?? null,
    etag: activeFile?.etag,
    workspaceRoot: boundaryRoot,
    onOutcome: handleRevalidationOutcome,
    onWorkspaceChanged: handleWorkspaceFilesDirty,
  });

  // 文件树内重命名 / 移动 / 删除：精确重映射或标记缺失，不等待轮询。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceFileEntryChangeDetail>).detail;
      if (!detail) return;
      if (
        !isFileEntryEventRelevant({
          eventRoot: detail.workspaceRoot,
          workspaceRoot: boundaryRoot,
          files: openFilesRef.current,
        })
      ) {
        return;
      }
      const renames = detail.renames ?? [];
      const deletedPaths = detail.deletedPaths ?? [];
      if (renames.length > 0) {
        if (activeFilePath !== null) {
          const nextActivePath = applyPathRenames(activeFilePath, renames);
          if (nextActivePath !== activeFilePath) {
            setActiveFilePath(nextActivePath);
          }
        }
        setOpenFiles((prev) => remapOpenFilesForRenames(prev, renames));
      }
      if (deletedPaths.length > 0) {
        setOpenFiles((prev) => markDeletedOpenFiles(prev, deletedPaths));
      }
    };
    window.addEventListener(WORKSPACE_FILE_ENTRY_EVENT, handler);
    return () => window.removeEventListener(WORKSPACE_FILE_ENTRY_EVENT, handler);
  }, [activeFilePath, boundaryRoot, setActiveFilePath]);

  const isDirty = useCallback(
    (path: string) => {
      const f = openFiles.find((o) => o.path === path);
      return f ? f.content !== f.originalContent : false;
    },
    [openFiles],
  );

  // Clear the pending reveal once the editor has consumed it, so the same
  // target doesn't re-fire on unrelated re-renders.
  const clearRevealTarget = useCallback(() => {
    setRevealTarget(null);
  }, []);

  return {
    openFiles,
    activeFile,
    activeFilePath,
    loading,
    saveError,
    saveConflictPath,
    openFile,
    closeFile,
    updateContent,
    saveFile,
    forceSaveFile,
    reloadFile,
    reorderFiles,
    setActiveFilePath,
    isDirty,
    revealTarget,
    clearRevealTarget,
  };
}
