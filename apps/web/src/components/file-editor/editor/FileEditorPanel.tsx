import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { editor as MonacoEditorNs } from 'monaco-editor';
import type { OpenFile, RevealTarget } from '../../../hooks/editor/useFileEditor.js';
import { getFilePreviewKind, isNonTextPreviewKind } from '../../../utils/file/file-preview.js';
import { FILE_PREVIEW_MAX_LABEL } from '../../../utils/file/file-too-large.js';
import { ContextMenu, type ContextMenuItem } from '../../common/display/ContextMenu.js';
import {
  ContentContextMenuHost,
  type ContentContextMenuTrigger,
} from '../../common/display/ContentContextMenuHost.js';
import {
  buildContentContextMenuItems,
  type ContentClipboardAction,
  type ContentContextMenuActions,
} from '../../common/display/content-context-menu-items.js';
import {
  contextMenuAnchorFromRect,
  isContextMenuKey,
} from '../../common/display/context-menu-keyboard.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import {
  CLIPBOARD_READ_UNAVAILABLE_PASTE_GUIDANCE,
  canReadClipboardText,
} from '../../../utils/clipboard/clipboard-read.js';
import { dispatchComposerReference } from '../../../utils/chat/composer-reference-events.js';
import { canOpenPathInSystem, openPathInSystem } from '../../../utils/tauri/open-in-system.js';
import { EditorTabBar } from '../tabs/EditorTabBar.js';
import { FileBreadcrumb } from '../tabs/FileBreadcrumb.js';
import { FilePreviewPane } from '../preview/FilePreviewPane.js';
import { MonacoErrorBoundary } from './MonacoErrorBoundary.js';
import { WorkspaceFileExportButton } from './workspace-file-export-button.js';
import { useFileBlame } from './use-file-blame.js';
import { createGitClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';

const MonacoEditor = lazy(() =>
  import('@monaco-editor/react').then((m) => ({ default: m.default })),
);

// Per-file panel mode preference, persisted to localStorage so the
// user's "code vs preview" choice survives page reloads.
const PANEL_MODE_STORAGE_KEY = 'openAwork:fileEditor:panelMode';
const PANEL_MODE_STORAGE_LIMIT = 200;

type PanelMode = 'code' | 'preview';

/** Monaco 内置剪贴板 / 选区动作的命令 id。 */
const MONACO_CLIPBOARD_ACTION_IDS: Record<ContentClipboardAction, string> = {
  cut: 'editor.action.clipboardCutAction',
  copy: 'editor.action.clipboardCopyAction',
  paste: 'editor.action.clipboardPasteAction',
  selectAll: 'editor.action.selectAll',
};

/** 读取 Monaco 当前选区文本；无选区或模型缺失时返回空串。 */
function readEditorSelection(editor: MonacoEditorNs.IStandaloneCodeEditor): string {
  const selection = editor.getSelection();
  const model = editor.getModel();
  if (!selection || !model || selection.isEmpty()) {
    return '';
  }
  return model.getValueInRange(selection).trim();
}

/**
 * 键盘呼出菜单时的锚点：当前光标（或选区末尾）在**视口**坐标系中的位置。
 *
 * Monaco 的 `getScrolledVisiblePosition` 给的是相对编辑器内容区左上角的偏移，
 * 补上编辑器容器的 `getBoundingClientRect()` 即得视口坐标 —— 与鼠标右键的
 * `clientX/clientY` 同一参照系（`ContextMenu` 用 `position: fixed`）。
 *
 * 光标滚出可视区时该 API 返回 null，这种情况下退回编辑器容器矩形，
 * 至少保证菜单出现在正确的位置附近。
 */
function readEditorMenuAnchor(
  editor: MonacoEditorNs.IStandaloneCodeEditor,
): { x: number; y: number } | null {
  const domNode = editor.getDomNode();
  if (!domNode) {
    return null;
  }
  const domRect = domNode.getBoundingClientRect();
  const cursor = editor.getSelection()?.getEndPosition() ?? editor.getPosition();
  const visible = cursor ? editor.getScrolledVisiblePosition(cursor) : null;
  if (!visible) {
    return contextMenuAnchorFromRect(domRect);
  }
  return { x: domRect.left + visible.left, y: domRect.top + visible.top + visible.height };
}

/**
 * 右键是否落在需要**浏览器原生菜单**的输入类控件上。
 *
 * Monaco 有意为 overlay 控件保留原生菜单（见 monaco 的
 * `contrib/contextmenu/browser/contextmenu.js`：
 * "allow native menu on widgets to support right click on input field for example in find"）。
 * 它自己关掉右键菜单后仍走那条分支，所以这层豁免必须由我们补上——否则用户
 * 在「查找」输入框里右键点「粘贴」，会粘到编辑器正文而不是输入框。
 *
 * Monaco 的隐藏 `textarea.inputarea` 铺满编辑器、承载全部编辑交互，必须排除，
 * 否则整个编辑器都会退回原生菜单。
 */
function prefersNativeContextMenu(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
    return false;
  }
  return !target.classList.contains('inputarea');
}

function readPanelModeMap(): Record<string, PanelMode> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(PANEL_MODE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, PanelMode>;
    }
    return {};
  } catch {
    return {};
  }
}

function readPanelModeFor(path: string): PanelMode | null {
  const value = readPanelModeMap()[path];
  return value === 'code' || value === 'preview' ? value : null;
}

function writePanelModeFor(path: string, mode: PanelMode): void {
  if (typeof window === 'undefined') return;
  try {
    const map = readPanelModeMap();
    if (map[path] === mode) return;
    map[path] = mode;
    // Cap entries to avoid unbounded growth: drop oldest keys.
    const keys = Object.keys(map);
    if (keys.length > PANEL_MODE_STORAGE_LIMIT) {
      for (const key of keys.slice(0, keys.length - PANEL_MODE_STORAGE_LIMIT)) {
        delete map[key];
      }
    }
    window.localStorage.setItem(PANEL_MODE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Quota / disabled storage — silently ignore, in-memory state still works.
  }
}

/**
 * 尝试用 Clipboard API 复制；API 不可用或调用失败返回 false（回退到 execCommand 路径）。
 *
 * 必须留在模块级：try 内的 `navigator.clipboard?.writeText` 是值块，会让编译器报
 * "Support value blocks ... within a try/catch statement" 并放弃优化整个组件（实测）。
 */
async function tryClipboardApiWriteOnce(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    return false;
  } catch {
    // Fall through to the legacy path below.
    return false;
  }
}

/** 非安全上下文的兜底复制（隐藏 textarea + execCommand）；失败静默忽略。理由同上。 */
function copyViaExecCommandOnce(text: string): void {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  } catch {
    // Best effort — silently ignore.
  }
}

export function FileEditorPanel({
  files,
  activeFile,
  activeFilePath,
  isDirty,
  saving,
  saveError,
  saveConflictPath = null,
  onForceSave,
  theme,
  onActivate,
  onClose,
  onChange,
  onSave,
  onReload,
  onReorder,
  revealTarget,
  onRevealConsumed,
  workspacePath = null,
}: {
  files: OpenFile[];
  activeFile: OpenFile | null;
  activeFilePath: string | null;
  isDirty: (path: string) => boolean;
  saving?: boolean;
  saveError?: string | null;
  /** 当前文件保存撞上了「自上次读取后被改动」的冲突；仅该路径显示强制覆盖入口。 */
  saveConflictPath?: string | null;
  onForceSave?: (path: string) => void;
  /** 手动从磁盘重新加载当前文件（外部修改 / 缺失态下也作为重试入口）。 */
  onReload?: (path: string) => void;
  theme?: 'dark' | 'light';
  onActivate: (path: string) => void;
  onClose: (path: string) => void;
  onChange: (path: string, content: string) => void;
  onSave: (path: string) => void;
  onReorder?: (fromIndex: number, toIndex: number) => void;
  /**
   * Pending request to scroll/select a line range in the active file.
   * Threaded down from `useFileEditor` when a caller opens a file with a
   * line (e.g. clicking a windowed `read` tool result). Consumed once the
   * editor mounts and the matching file is active.
   */
  revealTarget?: RevealTarget | null;
  /** Called after a `revealTarget` has been applied so it can be cleared. */
  onRevealConsumed?: () => void;
  /**
   * Workspace root the editor is bound to. Used to derive a relative path for
   * 「引用到对话」/「复制相对路径」; when omitted (or the file sits outside the
   * root) those actions fall back to the absolute path.
   */
  workspacePath?: string | null;
}) {
  const [panelMode, setPanelMode] = useState<'code' | 'preview'>('code');

  // ─── blame 栏 ──────────────────────────────────────────────────────────
  //
  // 默认关闭：blame 是「查一下这行谁写的」的能力，绝大多数编辑时刻不需要它，
  // 而它每次可见区变化都会打一次网关。开关状态按工作区记忆（和 panelMode 同源
  // 思路：同一个仓库里用户的选择应当延续）。
  const [blameEnabled, setBlameEnabled] = useState(false);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const token = useAuthStore((state) => state.accessToken);
  // GitClient 只做请求，不持有凭据（见 web-client/infra/git.ts 的约定），
  // 所以这里可以按 gatewayUrl 稳定复用一个实例。
  const gitClient = useMemo(() => createGitClient(gatewayUrl), [gatewayUrl]);
  /** blame 栏的清理函数；Monaco 实例被 key 重挂时旧的必须摘掉。 */
  const attachBlameRef = useRef<(() => void) | null>(null);
  const blame = useFileBlame({
    client: gitClient,
    enabled: blameEnabled && panelMode === 'code' && activeFile !== null,
    filePath: activeFile?.path ?? null,
    token,
    workspacePath,
  });

  // Monaco 用 `${path}::${mountKey}` 做 key：换文件 / 错误边界重挂都会换实例，
  // 旧实例上的 widget 与滚动监听必须显式摘掉，否则会留下一层不跟随的浮层。
  useEffect(
    () => () => {
      attachBlameRef.current?.();
      attachBlameRef.current = null;
    },
    [activeFile?.path],
  );

  // Monaco instance for the active file, captured on mount. Used to scroll
  // to a `revealTarget` line once the file is open. Reset whenever the file
  // path / mount key changes so a stale editor isn't driven.
  const editorRef = useRef<MonacoEditorNs.IStandaloneCodeEditor | null>(null);

  // Apply a reveal target (1-based line, optional end line) to the live
  // Monaco editor: select the range, scroll it to center, and focus so the
  // cursor is where the user expects. No-op when the editor isn't mounted
  // yet — the mount effect re-checks the pending target on attach.
  const applyReveal = useCallback((target: RevealTarget) => {
    const ed = editorRef.current;
    if (!ed) return false;
    const model = ed.getModel();
    const maxLine = model ? model.getLineCount() : target.line;
    const startLine = Math.min(Math.max(1, target.line), Math.max(1, maxLine));
    const endLine = Math.min(
      Math.max(startLine, target.endLine ?? startLine),
      Math.max(1, maxLine),
    );
    const endColumn = model ? model.getLineMaxColumn(endLine) : 1;
    ed.revealLinesInCenterIfOutsideViewport(startLine, endLine);
    ed.setSelection({
      startLineNumber: startLine,
      startColumn: 1,
      endLineNumber: endLine,
      endColumn,
    });
    ed.setPosition({ lineNumber: startLine, column: 1 });
    ed.focus();
    return true;
  }, []);

  // Re-apply whenever a new reveal target arrives for the file that's
  // currently active. Runs after Monaco's value has been set for the file.
  // We retry on a microtask + a short timeout because @monaco-editor/react
  // sets the model value asynchronously after mount, so the very first
  // reveal can land before the content (and line count) exist.
  useEffect(() => {
    if (!revealTarget) return;
    if (!activeFile || activeFile.path !== revealTarget.path) return;
    if (panelMode !== 'code') {
      // The line view only exists in the code editor; flip to it so the
      // reveal has somewhere to land.
      setPanelMode('code');
    }
    let cancelled = false;
    const tryApply = (attemptsLeft: number) => {
      if (cancelled) return;
      if (applyReveal(revealTarget)) {
        onRevealConsumed?.();
        return;
      }
      if (attemptsLeft <= 0) {
        // Give up but still clear so we don't loop forever.
        onRevealConsumed?.();
        return;
      }
      setTimeout(() => tryApply(attemptsLeft - 1), 60);
    };
    // First attempt next frame (editor likely mounted), then retry a few times.
    const raf = requestAnimationFrame(() => tryApply(8));
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [revealTarget, activeFile, panelMode, applyReveal, onRevealConsumed]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        if (activeFilePath) onSave(activeFilePath);
      }
    },
    [activeFilePath, onSave],
  );

  const activePreviewKind = useMemo(
    () => (activeFile ? getFilePreviewKind(activeFile.path) : null),
    [activeFile],
  );
  const isPreviewOnly = isNonTextPreviewKind(activePreviewKind);
  const activeDirty = activeFile ? isDirty(activeFile.path) : false;
  const activeSyncStatus = activeFile?.syncStatus;
  const hasSyncIssue = activeSyncStatus === 'external-change' || activeSyncStatus === 'missing';

  // Track the last file path we auto-applied a default panel mode for.
  // We only want to auto-switch to preview when the user opens a NEW
  // file — not on every re-render — otherwise the user can never
  // manually switch to code view for markdown/svg/image files.
  const lastAutoAppliedPathRef = useRef<string | null>(null);

  useEffect(() => {
    const currentPath = activeFile?.path ?? null;

    // No file open: nothing to do.
    if (!currentPath) {
      lastAutoAppliedPathRef.current = null;
      return;
    }

    // Same file as before: respect the user's manual mode choice.
    if (lastAutoAppliedPathRef.current === currentPath) {
      // Edge case: file used to support preview but no longer does.
      if (!activePreviewKind && panelMode === 'preview') {
        setPanelMode('code');
      }
      return;
    }

    // New file opened: prefer a remembered choice from localStorage,
    // otherwise pick a sensible default. Binary files MUST stay on
    // preview because their utf-8 decoded content is mojibake that
    // would otherwise be dumped into Monaco.
    lastAutoAppliedPathRef.current = currentPath;

    if (isPreviewOnly) {
      setPanelMode('preview');
      return;
    }

    // A pending line reveal for this file needs the code editor to land in
    // (the preview pane has no line gutter / scroll target). Force code mode
    // so e.g. clicking a windowed `read` result on a markdown file still
    // jumps to the right line instead of opening the rendered preview.
    if (revealTarget && revealTarget.path === currentPath) {
      setPanelMode('code');
      return;
    }

    const remembered = activePreviewKind ? readPanelModeFor(currentPath) : null;
    if (remembered) {
      setPanelMode(remembered);
      return;
    }

    if (
      activePreviewKind === 'markdown' ||
      activePreviewKind === 'svg' ||
      activePreviewKind === 'image' ||
      activePreviewKind === 'html' ||
      activePreviewKind === 'css'
    ) {
      setPanelMode('preview');
    } else {
      setPanelMode('code');
    }
  }, [activeFile?.path, activePreviewKind, panelMode, revealTarget]);

  // Persist the user's manual mode choice for the current file.
  // We only persist when the file has a preview kind (otherwise the
  // toggle isn't shown and the choice is meaningless).
  useEffect(() => {
    const currentPath = activeFile?.path;
    if (!currentPath || !activePreviewKind) return;
    if (isPreviewOnly) return;
    writePanelModeFor(currentPath, panelMode);
  }, [activeFile?.path, isPreviewOnly, activePreviewKind, panelMode]);

  // Lock panelMode to 'preview' for binary files — there's nothing
  // useful to show in the code editor for these.
  const effectivePanelMode = isPreviewOnly ? 'preview' : panelMode;

  const handlePreview = useCallback(
    (path: string) => {
      onActivate(path);
      setPanelMode('preview');
    },
    [onActivate],
  );

  // ───────────────────────── Context menu ─────────────────────────
  // Right-click on a tab opens tab-management actions; right-click on
  // the preview body opens content actions. Both share the same
  // <ContextMenu> mount point.
  type MenuState =
    | { kind: 'tab'; targetPath: string; x: number; y: number }
    | {
        kind: 'code' | 'preview';
        targetPath: string;
        x: number;
        y: number;
        /** Text selected at right-click time ('' = no selection). */
        selection: string;
      }
    | null;
  const [contextMenu, setContextMenu] = useState<MenuState>(null);

  // Probed once: desktop capability doesn't change for the lifetime of the page.
  const [canOpenInSystem] = useState(canOpenPathInSystem);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const handleTabContextMenu = useCallback((path: string, x: number, y: number) => {
    setContextMenu({ kind: 'tab', targetPath: path, x, y });
  }, []);

  // 预览视图：右键与键盘两种触发由 ContentContextMenuHost 归一成一个回调，
  // 这里只负责把它落到菜单状态上。
  const handlePreviewContextMenu = useCallback(
    (trigger: ContentContextMenuTrigger) => {
      if (!activeFile) return;
      setContextMenu({
        kind: 'preview',
        targetPath: activeFile.path,
        x: trigger.x,
        y: trigger.y,
        selection: trigger.selection,
      });
    },
    [activeFile],
  );

  /**
   * Monaco's built-in context menu is disabled (`contextmenu: false`) so the
   * editor shows ours instead; the clipboard actions it used to contribute are
   * rebuilt into the menu itself (see `buildContentContextMenuItems`).
   *
   * While the lazy-loaded Monaco chunk is still resolving there is no editor
   * instance yet — bail out without preventDefault so the browser's native menu
   * covers that brief window instead of right-click doing nothing at all.
   */
  const handleCodeContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const editor = editorRef.current;
      if (!activeFile || !editor) return;
      // Overlay 控件的输入框（查找 / 重命名…）保留浏览器原生菜单，
      // 这样右键粘贴才落回输入框本身。详见 prefersNativeContextMenu。
      if (prefersNativeContextMenu(event.target)) return;
      event.preventDefault();
      setContextMenu({
        kind: 'code',
        targetPath: activeFile.path,
        x: event.clientX,
        y: event.clientY,
        selection: readEditorSelection(editor),
      });
    },
    [activeFile],
  );

  /**
   * 代码视图的**键盘**呼出（Windows 菜单键 / Shift+F10）。
   *
   * 必须走捕获阶段：Monaco 把 Shift+F10 绑到了 `editor.action.showContextMenu`，
   * 它的 keydown 监听挂在编辑器容器 DOM 上（冒泡阶段）。React 的捕获监听在根容器，
   * 在这里 `stopPropagation()` 就能让事件永远到不了 Monaco —— 否则按键会被它吃掉，
   * 而那条命令在我们关掉自带菜单（`contextmenu: false`）后只会直接 return，
   * 结果就是「按 Shift+F10 什么都没发生」。
   */
  const handleCodeMenuKey = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!activeFile || !isContextMenuKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const editor = editorRef.current;
      const anchor =
        (editor ? readEditorMenuAnchor(editor) : null) ??
        contextMenuAnchorFromRect(event.currentTarget.getBoundingClientRect());
      setContextMenu({
        kind: 'code',
        targetPath: activeFile.path,
        x: anchor.x,
        y: anchor.y,
        selection: editor ? readEditorSelection(editor) : '',
      });
    },
    [activeFile],
  );

  const runEditorAction = useCallback((action: ContentClipboardAction) => {
    const editor = editorRef.current;
    if (!editor) return;
    // Re-focus first: clicking the menu button moved focus out of the editor,
    // and cut/copy/paste act on whatever holds focus.
    editor.focus();
    // 非安全上下文（http + 内网 IP）里浏览器不提供 Clipboard API，Monaco 的
    // clipboardPasteAction 内部只能退到早已被移除的 execCommand('paste') ——
    // 触发后什么都不会发生（静默失效）。此时唯一可用的通道是用户自己按 Ctrl+V
    // （Monaco 的隐藏 textarea 会收到原生 paste 事件），必须明确说出来。
    if (action === 'paste' && !canReadClipboardText()) {
      toast(CLIPBOARD_READ_UNAVAILABLE_PASTE_GUIDANCE, 'info');
      return;
    }
    editor.trigger('openAwork-context-menu', MONACO_CLIPBOARD_ACTION_IDS[action], null);
  }, []);

  const handleOpenInSystem = useCallback((path: string) => {
    void openPathInSystem(path).catch((error: unknown) => {
      toast(error instanceof Error ? error.message : '用系统默认程序打开失败', 'error');
    });
  }, []);

  const copyToClipboard = useCallback(async (text: string) => {
    // 两段复制（含 try/catch 与 `?.` 值块）下沉到模块级助手（见其注释）。
    if (await tryClipboardApiWriteOnce(text)) {
      return;
    }
    // Fallback for non-secure contexts: a hidden textarea + execCommand.
    copyViaExecCommandOnce(text);
  }, []);

  const closeOthers = useCallback(
    (keepPath: string) => {
      // Snapshot first so we don't iterate while the array mutates.
      const toClose = files.filter((f) => f.path !== keepPath).map((f) => f.path);
      for (const path of toClose) onClose(path);
    },
    [files, onClose],
  );

  const closeAll = useCallback(() => {
    const toClose = files.map((f) => f.path);
    for (const path of toClose) onClose(path);
  }, [files, onClose]);

  const closeRight = useCallback(
    (anchorPath: string) => {
      const idx = files.findIndex((f) => f.path === anchorPath);
      if (idx < 0) return;
      const toClose = files.slice(idx + 1).map((f) => f.path);
      for (const path of toClose) onClose(path);
    },
    [files, onClose],
  );

  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!contextMenu) return [];
    const targetPath = contextMenu.targetPath;
    const target = files.find((f) => f.path === targetPath) ?? null;
    if (!target) return [];

    const targetKind = getFilePreviewKind(targetPath);
    const previewSupported = targetKind !== null;
    const isBinary = isNonTextPreviewKind(targetKind);
    const targetIdx = files.findIndex((f) => f.path === targetPath);
    const hasOthers = files.length > 1;
    const hasRight = targetIdx >= 0 && targetIdx < files.length - 1;
    const fileName = target.path.split('/').pop() ?? target.path;
    const isActive = target.path === activeFilePath;

    if (contextMenu.kind === 'tab') {
      const items: ContextMenuItem[] = [
        {
          id: 'view-code',
          label: '以代码方式查看',
          disabled: isBinary,
          onSelect: () => {
            onActivate(targetPath);
            setPanelMode('code');
          },
        },
        {
          id: 'view-preview',
          label: '以预览方式查看',
          disabled: !previewSupported,
          onSelect: () => {
            onActivate(targetPath);
            setPanelMode('preview');
          },
        },
        { id: 'sep-1', type: 'separator' },
        {
          id: 'copy-path',
          label: '复制完整路径',
          onSelect: () => void copyToClipboard(targetPath),
        },
        {
          id: 'copy-name',
          label: '复制文件名',
          onSelect: () => void copyToClipboard(fileName),
        },
        { id: 'sep-2', type: 'separator' },
        {
          id: 'close',
          label: '关闭',
          shortcut: isActive ? '⌘W' : undefined,
          onSelect: () => onClose(targetPath),
        },
        {
          id: 'close-others',
          label: '关闭其他',
          disabled: !hasOthers,
          onSelect: () => closeOthers(targetPath),
        },
        {
          id: 'close-right',
          label: '关闭右侧',
          disabled: !hasRight,
          onSelect: () => closeRight(targetPath),
        },
        {
          id: 'close-all',
          label: '关闭全部',
          danger: true,
          onSelect: () => closeAll(),
        },
      ];
      return items;
    }

    // Code / preview body context menu. The item list lives in a pure builder
    // so its branching (has selection / binary file / derivable relative path /
    // view switchability) stays unit-testable without mounting this component.
    //
    // 能力用「传不传回调」表达：构建器只渲染有对应 handler 的项，这里按当前视图
    // 逐个装配，而不是先渲染再置灰。
    const actions: ContentContextMenuActions = {
      copyText: (text) => void copyToClipboard(text),
      referenceToChat: dispatchComposerReference,
      close: () => onClose(targetPath),
    };
    if (contextMenu.kind === 'code') {
      actions.runEditorAction = runEditorAction;
      // 文件本身不支持预览（binary / 未识别）时没有可切换的目标。
      if (!isPreviewOnly && activePreviewKind !== null) {
        actions.switchToPreview = () => setPanelMode('preview');
      }
    } else {
      // 「在编辑器中打开」由构建器按 isBinary 置灰（二进制进去只会看到乱码）。
      actions.switchToCode = () => setPanelMode('code');
    }
    if (canOpenInSystem) {
      actions.openInSystem = () => handleOpenInSystem(targetPath);
    }

    return buildContentContextMenuItems({
      variant: contextMenu.kind,
      target: {
        path: targetPath,
        content: target.content,
        selection: contextMenu.selection,
        isActive,
        isBinary,
      },
      workspacePath,
      actions,
    });
  }, [
    contextMenu,
    files,
    activeFilePath,
    isPreviewOnly,
    activePreviewKind,
    closeAll,
    closeOthers,
    closeRight,
    copyToClipboard,
    onActivate,
    onClose,
    workspacePath,
    canOpenInSystem,
    handleOpenInSystem,
    runEditorAction,
  ]);

  return (
    <section
      aria-label="文件编辑器"
      tabIndex={-1}
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minWidth: 0,
        outline: 'none',
      }}
      onKeyDown={handleKeyDown}
    >
      <EditorTabBar
        files={files}
        activeFilePath={activeFilePath}
        isDirty={isDirty}
        isPreviewAvailable={(path) => getFilePreviewKind(path) !== null}
        onActivate={onActivate}
        onClose={onClose}
        onPreview={handlePreview}
        onContextMenu={handleTabContextMenu}
        onReorder={onReorder}
        previewFilePath={effectivePanelMode === 'preview' ? activeFilePath : null}
      />
      {activeFile ? (
        <>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '4px 10px',
              borderBottom: '1px solid var(--border-subtle)',
              flexShrink: 0,
              background: 'var(--bg-overlay)',
            }}
          >
            <FileBreadcrumb path={activeFile.path} />
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
              {activePreviewKind ? (
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: 2,
                    borderRadius: 8,
                    background: 'var(--bg-base)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <button
                    type="button"
                    aria-pressed={effectivePanelMode === 'code'}
                    onClick={() => setPanelMode('code')}
                    disabled={isPreviewOnly}
                    title={isPreviewOnly ? '该文件只能以预览方式查看' : undefined}
                    style={{
                      height: 24,
                      padding: '0 10px',
                      borderRadius: 6,
                      border: 'none',
                      background:
                        effectivePanelMode === 'code' ? 'var(--bg-overlay)' : 'transparent',
                      color: effectivePanelMode === 'code' ? 'var(--fg-strong)' : 'var(--fg-muted)',
                      fontSize: 11,
                      fontWeight: effectivePanelMode === 'code' ? 600 : 500,
                      cursor: isPreviewOnly ? 'not-allowed' : 'pointer',
                      opacity: isPreviewOnly ? 0.5 : 1,
                    }}
                  >
                    代码
                  </button>
                  <button
                    type="button"
                    aria-pressed={effectivePanelMode === 'preview'}
                    onClick={() => setPanelMode('preview')}
                    style={{
                      height: 24,
                      padding: '0 10px',
                      borderRadius: 6,
                      border: 'none',
                      background:
                        effectivePanelMode === 'preview' ? 'var(--bg-overlay)' : 'transparent',
                      color:
                        effectivePanelMode === 'preview' ? 'var(--fg-strong)' : 'var(--fg-muted)',
                      fontSize: 11,
                      fontWeight: effectivePanelMode === 'preview' ? 600 : 500,
                      cursor: 'pointer',
                    }}
                  >
                    预览
                  </button>
                </div>
              ) : (
                <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>当前文件暂不支持预览</span>
              )}
              {activeFile.truncated && (
                <span style={{ fontSize: 11, color: 'var(--warning)' }}>
                  {`文件超过 ${FILE_PREVIEW_MAX_LABEL} 预览上限,预览已截断 · 保存已禁用`}
                </span>
              )}
              {activeSyncStatus === 'external-change' && (
                <span role="status" style={{ fontSize: 11, color: 'var(--warning)' }}>
                  磁盘文件已在外部修改
                </span>
              )}
              {activeSyncStatus === 'missing' && (
                <span role="status" style={{ fontSize: 11, color: 'var(--danger)' }}>
                  文件已删除或重命名
                </span>
              )}
              {onReload && (hasSyncIssue || !activeDirty) && (
                <button
                  type="button"
                  onClick={() => onReload(activeFile.path)}
                  title={
                    hasSyncIssue && activeDirty
                      ? '放弃当前未保存修改并重新加载磁盘内容'
                      : '重新加载磁盘内容'
                  }
                  style={{
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: '1px solid var(--border-subtle)',
                    background: 'transparent',
                    color: 'var(--fg-muted)',
                    fontSize: 11,
                    fontWeight: 500,
                    cursor: 'pointer',
                  }}
                >
                  重新加载
                </button>
              )}
              {/* blame 开关：只在代码视图可用（预览视图没有行号，标了也没处挂）。 */}
              {effectivePanelMode === 'code' && (
                <button
                  type="button"
                  aria-pressed={blameEnabled}
                  onClick={() => setBlameEnabled((enabled) => !enabled)}
                  title="显示每行的提交人与时间（需要读取 git 历史）"
                  style={{
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: '1px solid var(--border-subtle)',
                    background: blameEnabled ? 'var(--bg-overlay)' : 'transparent',
                    color: blameEnabled ? 'var(--fg-strong)' : 'var(--fg-muted)',
                    fontSize: 11,
                    fontWeight: blameEnabled ? 600 : 500,
                    cursor: 'pointer',
                  }}
                >
                  归属
                </button>
              )}
              {/* blame 的失败 / 未跟踪状态就地说明，不弹窗（它是辅助信息）。 */}
              {blameEnabled && blame.error !== null ? (
                <span style={{ fontSize: 11, color: 'var(--danger)' }} title={blame.error}>
                  归属读取失败
                </span>
              ) : null}
              {blameEnabled && blame.untracked ? (
                <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>该文件未提交</span>
              ) : null}
              {saveError && (
                <span style={{ fontSize: 11, color: 'var(--danger)' }}>{saveError}</span>
              )}
              {saveConflictPath === activeFile.path && onForceSave ? (
                <button
                  onClick={() => onForceSave(activeFile.path)}
                  style={{
                    background: 'var(--danger-muted)',
                    border: '1px solid var(--danger-border)',
                    borderRadius: 6,
                    color: 'var(--danger)',
                    cursor: 'pointer',
                    fontSize: 11,
                    padding: '2px 8px',
                  }}
                  title="确认覆盖：查看详情后仍要用编辑器当前内容覆盖磁盘上的改动"
                  type="button"
                >
                  强制覆盖
                </button>
              ) : null}
              {workspacePath && (
                <WorkspaceFileExportButton
                  key={`${workspacePath}:${activeFile.path}`}
                  path={activeFile.path}
                  workspaceRoot={workspacePath}
                />
              )}
              {isDirty(activeFile.path) && !activeFile.truncated && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => onSave(activeFile.path)}
                  style={{
                    height: 24,
                    padding: '0 10px',
                    borderRadius: 6,
                    border: 'none',
                    background: 'var(--accent)',
                    color: 'var(--fg-on-accent)',
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: saving ? 'not-allowed' : 'pointer',
                    opacity: saving ? 0.6 : 1,
                  }}
                >
                  {saving ? '保存中…' : '保存 ⌘S'}
                </button>
              )}
            </div>
          </div>
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            {effectivePanelMode === 'preview' && activePreviewKind ? (
              <ContentContextMenuHost
                testId="file-editor-preview-host"
                onOpen={handlePreviewContextMenu}
              >
                <FilePreviewPane
                  path={activeFile.path}
                  content={activeFile.content}
                  workspaceRoot={workspacePath}
                  refreshToken={activeFile.revision ?? 0}
                />
              </ContentContextMenuHost>
            ) : (
              <div
                onContextMenu={handleCodeContextMenu}
                // 捕获阶段接键盘菜单键 —— 详见 handleCodeMenuKey。
                onKeyDownCapture={handleCodeMenuKey}
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <MonacoErrorBoundary>
                  {(mountKey) => (
                    <Suspense
                      fallback={
                        <div style={{ padding: 24, fontSize: 12, color: 'var(--fg-muted)' }}>
                          加载编辑器…
                        </div>
                      }
                    >
                      <MonacoEditor
                        key={`${activeFile.path}::${mountKey}`}
                        height="100%"
                        language={activeFile.language}
                        value={activeFile.content}
                        theme={theme === 'light' ? 'vs' : 'vs-dark'}
                        onMount={(editor) => {
                          editorRef.current = editor;
                          // blame 栏挂到实例上；返回的清理函数交给下面的 effect 收口。
                          // 必须在这里挂而不是在 effect 里：effect 跑的时候 Monaco 可能
                          // 还没 mount（它是 lazy + Suspense 的）。
                          attachBlameRef.current = blame.attach(editor);
                          // If a reveal was queued before the editor mounted
                          // (the common case for a fresh open), apply it now
                          // that the instance exists.
                          if (revealTarget && revealTarget.path === activeFile.path) {
                            requestAnimationFrame(() => {
                              if (applyReveal(revealTarget)) onRevealConsumed?.();
                            });
                          }
                        }}
                        onChange={(val) => {
                          if (val !== undefined) onChange(activeFile.path, val);
                        }}
                        options={{
                          fontSize: 12,
                          minimap: { enabled: false },
                          scrollBeyondLastLine: false,
                          wordWrap: 'on',
                          tabSize: 2,
                          renderWhitespace: 'none',
                          lineNumbers: 'on',
                          folding: true,
                          automaticLayout: true,
                          fixedOverflowWidgets: true,
                          // Hand right-click over to our own menu (rendered by
                          // this component). Monaco's built-in menu is replaced,
                          // not supplemented — its clipboard actions are rebuilt
                          // into ours via `runEditorAction`.
                          contextmenu: false,
                        }}
                      />
                    </Suspense>
                  )}
                </MonacoErrorBoundary>
              </div>
            )}
          </div>
        </>
      ) : (
        <div
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexDirection: 'column',
            gap: 8,
            color: 'var(--fg-muted)',
            fontSize: 12,
          }}
        >
          <svg
            width="32"
            height="32"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ opacity: 0.4 }}
          >
            <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
            <polyline points="13 2 13 9 20 9" />
          </svg>
          <span>从左侧文件树选择文件打开</span>
          {/* 打开失败（例如文件超过 10MB 被网关 413 拒绝）时 activeFile 为空，
              saveError 在文件工具栏里渲染不到，必须在这里兜底展示，否则用户
              点击路径后界面完全无反馈。 */}
          {saveError && (
            <span
              role="alert"
              style={{
                maxWidth: 420,
                textAlign: 'center',
                color: 'var(--danger)',
                fontSize: 12,
                lineHeight: 1.6,
              }}
            >
              {saveError}
            </span>
          )}
        </div>
      )}
      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenuItems}
          onClose={closeContextMenu}
        />
      ) : null}
    </section>
  );
}
