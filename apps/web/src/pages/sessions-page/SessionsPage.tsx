import { useDeferredValue, useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import {
  createSessionsClient,
  createWorkspaceClient,
  withTokenRefresh,
} from '@openAwork/web-client';
import type { TokenStore } from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useUIStateStore } from '../../stores/ui/uiState.js';
import { isTauriRuntime, readDesktopGatewayMode } from '../../utils/gateway/desktop-gateway.js';
import { exportSession, importSession } from '../../utils/session/session-transfer.js';
import { logger } from '../../utils/log/logger.js';
import { toast } from '../../components/common/feedback/ToastNotification.js';
import { copyTextToClipboard } from '../../components/layout/file-tree/file-tree-actions.js';
import {
  buildWorkspaceSessionCollections,
  isWorkspaceGroupCollapsed,
  listWorkspaceIdentitiesFromSessions,
  UNBOUND_WORKSPACE_GROUP_KEY,
} from '../../utils/session/session-grouping.js';
import {
  requestSessionListRefresh,
  subscribeSessionListRefresh,
} from '../../utils/session/session-list-events.js';
import {
  applySessionDisplayStates,
  buildSessionDisplayStateMap,
} from '../../utils/session/session-subtree-state.js';
import { mergeSessionPages } from '../../utils/session/session-page-merge.js';
import { scopeSessionsToMainHistory } from '../../utils/session/session-list-scope.js';
import { SessionLoadMoreToggle } from '../../components/layout/sidebar/SessionLoadMoreToggle.js';
import { resolveNewSessionWorkspace } from '../../utils/session/new-session-workspace.js';
import {
  getSessionDeleteErrorMessage,
  isSessionAlreadyDeletedError,
} from '../../utils/session/session-delete.js';
import WorkspacePickerModal from '../../components/common/modal/WorkspacePickerModal.js';
import { buildWorkspacePickerDataSource } from '../../components/common/modal/workspace-picker-data-source.js';
import WorkspaceGroupMenu from '../../components/layout/workspace/WorkspaceGroupMenu.js';
import { WorkspaceDeleteConfirmDialog } from '../../components/layout/workspace/WorkspaceDeleteConfirmDialog.js';
import {
  deleteWorkspaceGroupSessions,
  formatWorkspaceGroupDeletionNotice,
} from '../../components/layout/workspace/workspace-group-deletion.js';
import { WorkspaceRenameDialog } from '../../components/layout/workspace/WorkspaceRenameDialog.js';
import { readWorkspaceAlias } from '../../utils/workspace-alias.js';
import { renameWorkspaceDisplay } from '../../hooks/workspace/useWorkspaceAlias.js';
import { preloadRouteModuleByPath } from '../../routes/preloadable-route-modules.js';
import { DetailPanel } from './views/detail-panel.js';
import { WorkspaceGroupSection } from './views/workspace-group-section.js';
import { SessionsListResizeHandle } from './views/sessions-list-resize-handle.js';
import { useTeamSessionIds } from './state/use-team-session-ids.js';
import {
  EmptyDetail,
  EmptyList,
  NoSearchMatches,
  ScopeFilterTabs,
  SessionScopeSection,
  TopBar,
} from './views/sessions-list-sections.js';
import type { SessionRow } from './state/session-page-types.js';

/**
 * 会话列表的显示态收口：过滤掉 team 层级角色派生的子会话，并按**子树**聚合运行态。
 *
 * 为什么要聚合：`state_status` 只描述会话自己的回合，子代理在网关侧独立跑一轮时父会话
 * 早已落库成 `idle`，卡片上就会显示「已停止」而实际还有子代理在跑（见
 * `utils/session/session-subtree-state.ts`）。侧栏走 `useSessions` 的同口径聚合，
 * 两处必须一致，否则同一批会话在会话页与侧栏显示不同。
 */
function resolveDisplaySessions(list: SessionRow[]): SessionRow[] {
  const nextSessions = list.filter(
    // 排除 team 层级角色派生的子会话（pm1/pm2/executor/reviewer 等），
    // 只保留用户创建的根会话（包括 team 根会话和个人会话）。
    (session) => !session.team_parent_session_id,
  );
  return applySessionDisplayStates(nextSessions, buildSessionDisplayStateMap(nextSessions));
}

function resolveDeletedSessionIds(
  result: { deletedSessionIds?: string[] } | void,
  fallbackSessionId: string,
): string[] {
  if (Array.isArray(result?.deletedSessionIds) && result.deletedSessionIds.length > 0) {
    return result.deletedSessionIds;
  }

  return [fallbackSessionId];
}

// 关联样式：`.omo-skel` / `.omo-session-running-dot` 与对应 keyframes 已统一
// 收纳到 `src/styles/loaders.css`，由 `main.tsx` 一次性 import。

function SkeletonCard() {
  return (
    <div
      style={{
        background: 'var(--bg-overlay)',
        border: '1px solid var(--border-default)',
        borderRadius: 10,
        padding: '0.75rem 0.875rem',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div
          className="omo-skel"
          style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0 }}
        />
        <div className="omo-skel" style={{ height: 12, width: '55%' }} />
        <div
          className="omo-skel"
          style={{ height: 18, width: 44, marginLeft: 'auto', borderRadius: 10 }}
        />
      </div>
      <div className="omo-skel" style={{ height: 10, width: '30%' }} />
    </div>
  );
}

/**
 * 会话页动作的统一包装：`run` 全流程留在 try 内，catch 交给 `onError`（可选），
 * finally 跑清理。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句、也不支持
 * try 内的值块，本页 5 处 try 会让整页脱靶（实测）。语义逐字照搬：
 *   - `onError` 不传 ＝ 异常继续向上抛（不得静默吞掉）；
 *   - `onError` 的返回值即本函数的返回值（用来保留原 catch 里的 `return true/false`）；
 *   - `onError` 想「静默跳过」就显式返回 undefined（对应原 `catch { return; }`）。
 */
async function runSessionsActionOnce<T>(ctx: {
  onError?: (error: unknown) => T | Promise<T>;
  onFinally?: () => void;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    return await ctx.run();
  } catch (error) {
    if (!ctx.onError) {
      throw error;
    }
    return await ctx.onError(error);
  } finally {
    ctx.onFinally?.();
  }
}

export default function SessionsPage() {
  const navigate = useNavigate();
  const preloadChatRoute = useCallback((sessionId?: string | null) => {
    const path = sessionId ? `/chat/${sessionId}` : '/chat';
    void preloadRouteModuleByPath(path);
  }, []);
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  // 桌面端处于 remote 网关模式时，把整客户端指向的远端网关地址投影给 Host 选择器
  // （`GET /hosts?remoteGatewayUrl=`）；本地 / Web 模式为 null，不产生远程卡片。
  const remoteGatewayUrl = useMemo(() => {
    if (!isTauriRuntime()) return null;
    if (readDesktopGatewayMode() !== 'remote') return null;
    return gatewayUrl || null;
  }, [gatewayUrl]);
  const workspacePickerDataSource = useMemo(
    () =>
      buildWorkspacePickerDataSource({
        client: createWorkspaceClient(gatewayUrl),
        token,
      }),
    [gatewayUrl, token],
  );
  const tokenStore: TokenStore = useMemo(
    () => ({
      getAccessToken: () => useAuthStore.getState().accessToken,
      getRefreshToken: () => useAuthStore.getState().refreshToken,
      setTokens: (accessToken: string, refreshToken: string, expiresIn: string) =>
        useAuthStore
          .getState()
          .setAuth(accessToken, useAuthStore.getState().email ?? '', refreshToken, expiresIn),
      clearAuth: () => useAuthStore.getState().clearAuth(),
    }),
    [],
  );
  const savedWorkspaces = useUIStateStore((s) => s.savedWorkspaces);
  const mergeSavedWorkspaces = useUIStateStore((s) => s.mergeSavedWorkspaces);
  const removeSavedWorkspace = useUIStateStore((s) => s.removeSavedWorkspace);
  const persistedListPaneWidth = useUIStateStore((s) => s.sessionsListPaneWidth);
  const setSessionsListPaneWidth = useUIStateStore((s) => s.setSessionsListPaneWidth);
  const collapsedWorkspaceGroupKeys = useUIStateStore((s) => s.sessionsCollapsedWorkspaceGroups);
  const toggleSessionsCollapsedWorkspaceGroup = useUIStateStore(
    (s) => s.toggleSessionsCollapsedWorkspaceGroup,
  );
  const collapsedWorkspaceGroupKeySet = useMemo(
    () => new Set(collapsedWorkspaceGroupKeys),
    [collapsedWorkspaceGroupKeys],
  );
  const [listPaneWidth, setListPaneWidth] = useState(persistedListPaneWidth);
  useEffect(() => {
    setListPaneWidth(persistedListPaneWidth);
  }, [persistedListPaneWidth]);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  /**
   * 服务端分页游标（`null` = 没有更多）。
   *
   * 管理页同样受 `SESSIONS_LIST_PAGE_LIMIT`（100 条）限制：不加这个，「更早的会话」
   * 在本页根本取不到，用户只能去侧栏翻。用游标而不是 offset——列表按活跃度排序，
   * offset 在翻页途中会漂移（见 web-client 的 `SessionsListOptions.cursor`）。
   */
  const [nextSessionCursor, setNextSessionCursor] = useState<string | null>(null);
  const [isLoadingMoreSessions, setIsLoadingMoreSessions] = useState(false);
  const [loading, setLoading] = useState(true);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedId, setCopiedId] = useState(false);
  const [deletingSessionIds, setDeletingSessionIds] = useState<Set<string>>(() => new Set());
  const [showWorkspacePicker, setShowWorkspacePicker] = useState(false);
  const [pendingWorkspacePath, setPendingWorkspacePath] = useState<string | null>(null);
  const [workspaceContextMenu, setWorkspaceContextMenu] = useState<{
    groupKey: string;
    sessionCount: number;
    workspaceLabel: string;
    workspacePath: string | null;
    /** 分组所属 SSH 连接 id（本地工作区为 null）：别名与删除都必须按主机隔离。 */
    sshConnectionId: string | null;
    x: number;
    y: number;
  } | null>(null);
  const [pendingWorkspaceDeletion, setPendingWorkspaceDeletion] = useState<{
    groupKey: string;
    sessionIds: string[];
    workspaceLabel: string;
    workspacePath: string | null;
    sshConnectionId: string | null;
  } | null>(null);
  const [renamingWorkspace, setRenamingWorkspace] = useState<{
    workspacePath: string;
    sshConnectionId: string | null;
    defaultName: string;
  } | null>(null);
  const [deletingWorkspaceGroupKeys, setDeletingWorkspaceGroupKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const loadSessionsRequestIdRef = useRef(0);
  const lastPointerPositionRef = useRef<{ x: number; y: number } | null>(null);
  const deletingSessionIdsRef = useRef<Set<string>>(new Set());
  const deletingWorkspaceGroupKeysRef = useRef<Set<string>>(new Set());
  const workspaceDeletionSubmitLockRef = useRef(false);

  const restoreHoveredSessionFromPointer = useCallback(() => {
    const pointer = lastPointerPositionRef.current;
    if (!pointer) {
      setHoveredId(null);
      return;
    }

    if (typeof document.elementFromPoint !== 'function') {
      setHoveredId(null);
      return;
    }

    const hoveredElement = document.elementFromPoint(pointer.x, pointer.y);
    if (!(hoveredElement instanceof Element)) {
      setHoveredId(null);
      return;
    }

    const hoveredSessionItem = hoveredElement.closest<HTMLElement>('[data-session-id]');
    setHoveredId(hoveredSessionItem?.dataset.sessionId ?? null);
  }, []);

  const loadSessions = useCallback(
    async (keepCurrentLoadingState = false) => {
      if (!token) {
        setLoading(false);
        return;
      }

      const requestId = loadSessionsRequestIdRef.current + 1;
      loadSessionsRequestIdRef.current = requestId;

      if (!keepCurrentLoadingState) {
        setLoading(true);
      }

      // try/catch/finally 下沉到模块级 `runSessionsActionOnce`（见其注释）。
      await runSessionsActionOnce<void>({
        // 原 catch 是静默 return（加载失败不打扰用户，列表保持旧值）。
        onError: () => undefined,
        onFinally: () => {
          if (!keepCurrentLoadingState && loadSessionsRequestIdRef.current === requestId) {
            setLoading(false);
          }
        },
        run: async () => {
          const page = await createSessionsClient(gatewayUrl).listPage(token);
          if (loadSessionsRequestIdRef.current !== requestId) {
            return;
          }
          const nextSessions = resolveDisplaySessions(page.sessions as SessionRow[]);
          mergeSavedWorkspaces(listWorkspaceIdentitiesFromSessions(nextSessions));
          setSessions(nextSessions);
          setNextSessionCursor(page.nextCursor);
        },
      });
    },
    [gatewayUrl, token, mergeSavedWorkspaces],
  );

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    return subscribeSessionListRefresh(() => {
      void loadSessions(true);
    });
  }, [loadSessions]);

  useEffect(() => {
    if (!hoveredId) {
      return;
    }

    if (sessions.some((session) => session.id === hoveredId)) {
      return;
    }

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        restoreHoveredSessionFromPointer();
      }
    });

    return () => {
      cancelled = true;
    };
  }, [hoveredId, restoreHoveredSessionFromPointer, sessions]);

  /**
   * 进入「草稿会话」：不在服务端落库空会话，真正的会话由 ChatPage 在首条消息
   * 发出时惰性创建，因此连续点击「新建」不会堆积空对话。
   *
   * 工作区按「点击来源」解析：分组 / 工作区菜单等显式入口传路径；通用入口继承
   * 当前激活会话标签的工作区；都不可解析时回落全局选中值。
   *
   * `inheritSshConnectionId` 是显式入口所属分组的 SSH 连接：远端分组的「+」必须
   * 与路径成对传入，否则新建会话会以裸路径落库，丢掉 SSH 标识。
   */
  async function createSession(
    inheritWorkspacePath?: string | null,
    inheritSshConnectionId?: string | null,
  ) {
    if (!token) return;

    const uiState = useUIStateStore.getState();
    const activeTab = uiState.tabs.find((tab) => tab.id === uiState.activeTabId) ?? null;
    const contextSessionId = activeTab?.type === 'session' ? activeTab.sessionId : null;
    const resolvedWorkspace = resolveNewSessionWorkspace({
      ...(inheritWorkspacePath !== undefined
        ? {
            explicitWorkspacePath: inheritWorkspacePath,
            explicitSshConnectionId: inheritSshConnectionId,
          }
        : {}),
      contextSessionId,
      activeSessionWorkspace: uiState.activeSessionWorkspace,
      sessions,
      fallbackWorkspacePath: uiState.selectedWorkspacePath,
      fallbackSshConnectionId: uiState.selectedSshConnectionId,
    });

    uiState.openDraftSession(resolvedWorkspace.workspacePath, resolvedWorkspace.sshConnectionId);
    preloadChatRoute(null);
    void navigate('/chat');
  }

  // `createSession` 是普通函数声明（每次渲染换身份），下游 `handleCreateInWorkspace`
  // 刻意没把它列进依赖（否则会随 sessions 变化反复重建）。但写死依赖会让 React Compiler
  // 报 "Existing memoization could not be preserved"（推断依赖 createSession ≠ 源码依赖）
  // 并放弃优化整个页面。按仓库既有惯例（use-page-readiness.ts 的 `onReadyRef`）改为
  // 「ref 持有最新实现 + effect 同步」：下游依赖只剩这个稳定 ref，两侧诉求都满足。
  const createSessionRef = useRef<
    | ((
        inheritWorkspacePath?: string | null,
        inheritSshConnectionId?: string | null,
      ) => Promise<void>)
    | null
  >(null);

  useEffect(() => {
    createSessionRef.current = createSession;
  });

  const deleteSession = useCallback(
    async (id: string, options?: { suppressToast?: boolean }): Promise<boolean> => {
      if (!token) return false;
      if (deletingSessionIdsRef.current.has(id)) {
        return false;
      }

      deletingSessionIdsRef.current.add(id);
      setDeletingSessionIds((previous) => {
        const next = new Set(previous);
        next.add(id);
        return next;
      });

      // try/catch/finally 下沉到模块级 `runSessionsActionOnce`（见其注释）。
      return runSessionsActionOnce<boolean>({
        onError: (err) => {
          if (isSessionAlreadyDeletedError(err)) {
            // 会话确已不存在：连带注销它的子视图现场（折叠态 / 记住的子会话），
            // 否则这些键会永久留在持久化与远端快照里。
            useUIStateStore.getState().forgetSessionSubviews([id]);
            useUIStateStore.getState().closeSessionTabs([id]);
            setSessions((prev) => prev.filter((s) => s.id !== id));
            if (selectedId === id) setSelectedId(null);
            void loadSessions(true);
            // 删除是全局事实：侧栏 / 顶栏标签栏各有自己的列表实例。
            requestSessionListRefresh();
            if (!options?.suppressToast) {
              toast('会话已删除', 'success');
            }
            return true;
          }

          logger.error('session delete failed', err);
          if (!options?.suppressToast) {
            toast(getSessionDeleteErrorMessage(err), 'error', 4200);
          }
          return false;
        },
        onFinally: () => {
          deletingSessionIdsRef.current.delete(id);
          setDeletingSessionIds((previous) => {
            if (!previous.has(id)) {
              return previous;
            }

            const next = new Set(previous);
            next.delete(id);
            return next;
          });
        },
        run: async () => {
          const result = await withTokenRefresh(gatewayUrl, tokenStore, (activeToken) =>
            createSessionsClient(gatewayUrl).delete(activeToken, id),
          );
          const deletedSessionIds = new Set(resolveDeletedSessionIds(result, id));
          logger.info('session deleted', id);
          // 子视图现场随会话一起注销（含级联删除出的关联会话）。
          useUIStateStore.getState().forgetSessionSubviews(Array.from(deletedSessionIds));
          // 顶部会话标签（融合布局）与列表联动：删除后同步关闭对应标签页。
          useUIStateStore.getState().closeSessionTabs(Array.from(deletedSessionIds));
          setSessions((prev) => prev.filter((s) => !deletedSessionIds.has(s.id)));
          if (selectedId && deletedSessionIds.has(selectedId)) {
            setSelectedId(null);
          }
          // 删除是全局事实：侧栏 / 顶栏标签栏各有自己的列表实例，只改本页
          // state 会让它们继续渲染已删除的行（标签虽已 `closeSessionTabs`，
          // 侧栏行还在）。
          requestSessionListRefresh();
          if (!options?.suppressToast) {
            toast('会话已删除', 'success');
          }
          return true;
        },
      });
    },
    [gatewayUrl, loadSessions, selectedId, token, tokenStore],
  );

  const handleDeleteWorkspaceGroup = useCallback(
    async (
      workspacePath: string | null,
      workspaceLabel: string,
      groupKey: string,
      sessionIds: string[],
      sshConnectionId: string | null,
    ) => {
      if (!workspacePath && sessionIds.length === 0) {
        return;
      }

      if (deletingWorkspaceGroupKeysRef.current.has(groupKey)) {
        return;
      }

      deletingWorkspaceGroupKeysRef.current.add(groupKey);
      setDeletingWorkspaceGroupKeys((previous) => {
        const next = new Set(previous);
        next.add(groupKey);
        return next;
      });

      // try/finally 下沉到模块级 `runSessionsActionOnce`；原代码此处**没有 catch**
      // （异常向上抛），故不传 onError。计数器改为 run 回调内的局部量。
      await runSessionsActionOnce<void>({
        onFinally: () => {
          deletingWorkspaceGroupKeysRef.current.delete(groupKey);
          setDeletingWorkspaceGroupKeys((previous) => {
            if (!previous.has(groupKey)) {
              return previous;
            }

            const next = new Set(previous);
            next.delete(groupKey);
            return next;
          });
        },
        run: async () => {
          // 循环与文案统一走共享实现（侧栏 / 融合侧栏 / 本页三条入口必须同口径）。
          const outcome = await deleteWorkspaceGroupSessions({ sessionIds }, (sessionId) =>
            deleteSession(sessionId, { suppressToast: true }),
          );

          // 部分失败时**不摘工作区**：会话还在，摘掉只会留下一个删不干净的孤儿分组。
          if (outcome.failedCount === 0 && workspacePath) {
            removeSavedWorkspace({ workspacePath, sshConnectionId });
          }

          const notice = formatWorkspaceGroupDeletionNotice(
            { groupKey, sessionIds, sshConnectionId, workspaceLabel, workspacePath },
            outcome,
          );
          toast(notice.message, notice.tone, notice.durationMs);
        },
      });
    },
    [deleteSession, removeSavedWorkspace],
  );

  /**
   * 加载更早的会话（游标续页）。
   *
   * 与侧栏的区别：管理页不做「昨天 00:00 起」的时间窗口裁剪，拉到就整段铺开，
   * 所以这里直接并入 `sessions`（不需要像侧栏那样单独存历史页）。
   */
  const loadMoreSessions = useCallback(async () => {
    if (!token) return;
    const cursor = nextSessionCursor;
    if (cursor === null || isLoadingMoreSessions) return;

    setIsLoadingMoreSessions(true);
    await runSessionsActionOnce<void>({
      onError: () => {
        toast('加载更早的会话失败，请稍后重试', 'error', 3200);
      },
      onFinally: () => {
        setIsLoadingMoreSessions(false);
      },
      run: async () => {
        const page = await createSessionsClient(gatewayUrl).listPage(token, { cursor });
        const nextSessions = resolveDisplaySessions(page.sessions as SessionRow[]);
        setSessions((previous) => mergeSessionPages(previous, nextSessions));
        // 空页 = 到底（网关满页才给游标，最后一页可能只回一个空页）。
        setNextSessionCursor(page.sessions.length === 0 ? null : page.nextCursor);
      },
    });
  }, [gatewayUrl, isLoadingMoreSessions, nextSessionCursor, token]);

  const startRename = useCallback((session: SessionRow) => {
    setRenamingId(session.id);
    setRenameValue(session.title ?? '');
  }, []);

  const commitRename = useCallback(
    async (id: string) => {
      if (!token) return;
      const trimmed = renameValue.trim();
      if (!trimmed) {
        setRenamingId(null);
        return;
      }
      // try/catch/finally 下沉到模块级 `runSessionsActionOnce`（见其注释）。
      await runSessionsActionOnce<void>({
        onError: () => {
          toast('重命名失败', 'error');
        },
        onFinally: () => {
          setRenamingId(null);
        },
        run: async () => {
          await createSessionsClient(gatewayUrl).rename(token, id, trimmed);
          setSessions((prev) =>
            prev.map((session) => (session.id === id ? { ...session, title: trimmed } : session)),
          );
          // 改名是全局事实：侧栏与顶栏标签各有一个 `useSessions` 实例，
          // 只改本页 state 会让它们继续显示旧标题。
          requestSessionListRefresh();
          toast('已重命名', 'success');
        },
      });
    },
    [gatewayUrl, renameValue, token],
  );

  const handleExport = useCallback(
    async (session: SessionRow) => {
      if (!token) return;
      // 原 catch 是「导出空内容」的兜底，故 onError 正常返回（不 rethrow）。
      await runSessionsActionOnce<void>({
        onError: () => {
          exportSession(session.id, []);
        },
        run: async () => {
          const full = await createSessionsClient(gatewayUrl).get(token, session.id);
          exportSession(session.id, (full as { messages?: unknown[] }).messages ?? []);
        },
      });
    },
    [gatewayUrl, token],
  );

  function handleCopyId(id: string) {
    void copyTextToClipboard(id)
      .then(() => {
        setCopiedId(true);
        setTimeout(() => setCopiedId(false), 1500);
      })
      .catch((copyError: unknown) => {
        console.warn('复制会话 ID 失败', copyError);
      });
  }

  const deferredSearchQuery = useDeferredValue(searchQuery);
  const normalizedSearchQuery = deferredSearchQuery.toLowerCase();

  const teamRuntime = useTeamSessionIds();
  const teamSessionIds = teamRuntime.teamSessionIds;
  const scopeFilter = useUIStateStore((s) => s.sessionsScopeFilter);
  const setScopeFilter = useUIStateStore((s) => s.setSessionsScopeFilter);
  const collapsedScopes = useUIStateStore((s) => s.sessionsCollapsedScopes);
  const toggleCollapsedScope = useUIStateStore((s) => s.toggleSessionsCollapsedScope);
  const collapsedScopeSet = useMemo(() => new Set(collapsedScopes), [collapsedScopes]);

  /**
   * 主会话历史列表的范围：挂不上父会话的子代理会话不作为主会话卡片出现。
   *
   * 与侧栏（`useSessions` 的出口）同口径——管理页也有「加载更早的会话」，续页同样会带回
   * 一批父会话被过滤掉的子代理会话；只改侧栏会让同一批会话在两个页面显示不同。
   * 必须在**合并后的全量 `sessions`** 上过滤：按页过滤会误删「父在上页、子在本页」的
   * 正常会话。
   */
  const mainHistorySessions = useMemo(() => scopeSessionsToMainHistory(sessions), [sessions]);

  const partitionedSessions = useMemo(() => {
    const personal: SessionRow[] = [];
    const team: SessionRow[] = [];
    for (const session of mainHistorySessions) {
      if (teamSessionIds.has(session.id)) {
        team.push(session);
      } else {
        personal.push(session);
      }
    }
    return { personal, team };
  }, [mainHistorySessions, teamSessionIds]);

  const personalCollections = useMemo(
    () => buildWorkspaceSessionCollections(partitionedSessions.personal, savedWorkspaces),
    [partitionedSessions.personal, savedWorkspaces],
  );
  const teamCollections = useMemo(
    () => buildWorkspaceSessionCollections(partitionedSessions.team, savedWorkspaces),
    [partitionedSessions.team, savedWorkspaces],
  );

  const filtered = useMemo(
    () =>
      sessions.filter((session) =>
        (session.title ?? session.id).toLowerCase().includes(normalizedSearchQuery),
      ),
    [normalizedSearchQuery, sessions],
  );
  const filteredSessionIds = useMemo(
    () => new Set(filtered.map((session) => session.id)),
    [filtered],
  );

  const buildScopeView = useCallback(
    (kind: 'personal' | 'team', collections: typeof personalCollections) => ({
      kind,
      groups: collections.groups.map((group) => ({
        ...group,
        sessions: group.sessions.filter((session) => filteredSessionIds.has(session.id)),
      })),
      sessionCountByWorkspace: collections.sessionCountByWorkspace,
      sessionIdsByGroupKey: collections.sessionIdsByGroupKey,
      totalSessionCount: collections.groups.reduce((sum, group) => sum + group.sessions.length, 0),
    }),
    [filteredSessionIds],
  );

  const personalScopeView = useMemo(
    () => buildScopeView('personal', personalCollections),
    [buildScopeView, personalCollections],
  );
  const teamScopeView = useMemo(
    () => buildScopeView('team', teamCollections),
    [buildScopeView, teamCollections],
  );

  const visibleScopeViews = useMemo(() => {
    if (scopeFilter === 'personal') return [personalScopeView];
    if (scopeFilter === 'team') return [teamScopeView];
    // `all`: show personal first, then team. Hide a scope entirely when it
    // has no sessions at all so we don't render an empty header for users
    // who only use one of the two flows.
    return [
      ...(personalScopeView.totalSessionCount > 0 ? [personalScopeView] : []),
      ...(teamScopeView.totalSessionCount > 0 ? [teamScopeView] : []),
    ];
  }, [personalScopeView, scopeFilter, teamScopeView]);

  const visibleFilteredCount = useMemo(
    () =>
      visibleScopeViews.reduce(
        (sum, view) =>
          sum + view.groups.reduce((groupSum, group) => groupSum + group.sessions.length, 0),
        0,
      ),
    [visibleScopeViews],
  );

  const totalCountInScope = useMemo(() => {
    if (scopeFilter === 'personal') return personalScopeView.totalSessionCount;
    if (scopeFilter === 'team') return teamScopeView.totalSessionCount;
    return sessions.length;
  }, [
    personalScopeView.totalSessionCount,
    scopeFilter,
    sessions.length,
    teamScopeView.totalSessionCount,
  ]);

  const selected = useMemo(
    () => sessions.find((session) => session.id === selectedId) ?? null,
    [selectedId, sessions],
  );

  const handleSessionHoverEnter = useCallback(
    (sessionId: string, position?: { x: number; y: number }) => {
      if (position) {
        lastPointerPositionRef.current = position;
      }
      setHoveredId(sessionId);
    },
    [],
  );

  const handleSessionHoverMove = useCallback(
    (_sessionId: string, position: { x: number; y: number }) => {
      lastPointerPositionRef.current = position;
    },
    [],
  );

  const handleSessionHoverLeave = useCallback((_sessionId: string) => {
    lastPointerPositionRef.current = null;
    setHoveredId(null);
  }, []);

  const handleSessionSelect = useCallback((sessionId: string) => {
    setSelectedId((previous) => (previous === sessionId ? null : sessionId));
  }, []);

  const handleSessionRenameCommit = useCallback(
    (sessionId: string) => {
      void commitRename(sessionId);
    },
    [commitRename],
  );

  const handleSessionStartRename = useCallback(
    (session: SessionRow) => {
      startRename(session);
    },
    [startRename],
  );

  const handleSessionExport = useCallback(
    (session: SessionRow) => {
      void handleExport(session);
    },
    [handleExport],
  );

  const handleSessionDelete = useCallback(
    (sessionId: string) => {
      void deleteSession(sessionId);
    },
    [deleteSession],
  );

  const handleSessionRenameCancel = useCallback(() => {
    setRenamingId(null);
  }, []);

  const handleListPaneWidthChange = useCallback((width: number) => {
    setListPaneWidth(width);
  }, []);
  const handleListPaneWidthCommit = useCallback(
    (width: number) => {
      setListPaneWidth(width);
      setSessionsListPaneWidth(width);
    },
    [setSessionsListPaneWidth],
  );

  const handleRequestWorkspaceContextMenu = useCallback(
    (args: {
      groupKey: string;
      workspaceLabel: string;
      workspacePath: string | null;
      sshConnectionId: string | null;
      sessionCount: number;
      x: number;
      y: number;
    }) => {
      setWorkspaceContextMenu(args);
    },
    [],
  );

  const handleCreateInWorkspace = useCallback(
    (workspacePath: string | null, sshConnectionId: string | null) => {
      // 走 ref 取最新实现（见 createSessionRef 声明处说明）。
      void createSessionRef.current?.(workspacePath, sshConnectionId);
    },
    // 依赖只有稳定的 ref：保留原「不因 sessions 变化而重建本回调」的取舍，
    // 同时让编译器推断依赖与源码依赖一致（不再脱靶）。
    [createSessionRef],
  );

  // Team-scope groups intentionally don't expose the per-workspace "新建"
  // button, since team sessions need to be started from the team page where
  // the user picks a workflow / member roster. We pass a no-op so the
  // shared section component can keep its prop contract.
  const noopCreateInWorkspace = useCallback(
    (_workspacePath: string | null, _sshConnectionId: string | null) => {
      /* team sessions are created from the team page */
    },
    [],
  );

  const isFiltering = searchQuery.trim().length > 0;
  const hasNoSearchMatches =
    !loading && isFiltering && visibleFilteredCount === 0 && totalCountInScope > 0;
  const hasNoSessionsInScope = !loading && totalCountInScope === 0;

  return (
    <div className="page-root">
      <TopBar
        totalCount={totalCountInScope}
        visibleCount={visibleFilteredCount}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        onImport={() => {
          importSession();
          setTimeout(() => {
            if (!token) return;
            createSessionsClient(gatewayUrl)
              .listPage(token)
              .then((page) => {
                setSessions(resolveDisplaySessions(page.sessions as SessionRow[]));
                setNextSessionCursor(page.nextCursor);
              })
              .catch(() => null);
          }, 800);
        }}
        onNew={() => void createSession()}
        onNewWithWorkspace={() => {
          setPendingWorkspacePath(null);
          setShowWorkspacePicker(true);
        }}
      />
      <WorkspacePickerModal
        isOpen={showWorkspacePicker}
        onClose={() => setShowWorkspacePicker(false)}
        onSelect={async (path) => {
          setPendingWorkspacePath(path);
          setShowWorkspacePicker(false);
          // 该 picker 只列本地目录：显式给 null，让草稿退出可能残留的远端绑定。
          await createSession(path, null);
        }}
        fetchRootPath={workspacePickerDataSource.fetchRootPath}
        fetchWorkspaceRoots={workspacePickerDataSource.fetchWorkspaceRoots}
        fetchTree={workspacePickerDataSource.fetchTree}
        createDirectory={workspacePickerDataSource.createDirectory}
        validatePath={workspacePickerDataSource.validatePath}
        initialPath={pendingWorkspacePath ?? undefined}
      />
      <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
        <div
          style={{
            position: 'relative',
            width: listPaneWidth,
            flexShrink: 0,
            borderRight: '1px solid var(--border-default)',
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--bg-base)',
          }}
        >
          <ScopeFilterTabs
            scopeFilter={scopeFilter}
            onScopeChange={setScopeFilter}
            personalCount={personalScopeView.totalSessionCount}
            teamCount={teamScopeView.totalSessionCount}
            teamReady={teamRuntime.ready}
            teamFailed={teamRuntime.failed}
          />
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
              padding: '0.5rem 0.625rem 0.875rem',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            {loading ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {[0, 1, 2, 3, 4].map((i) => (
                  <SkeletonCard key={`skel-${i}`} />
                ))}
              </div>
            ) : hasNoSessionsInScope ? (
              <EmptyList
                scope={scopeFilter}
                onNew={() => void createSession()}
                onShowAll={scopeFilter === 'all' ? undefined : () => setScopeFilter('all')}
              />
            ) : hasNoSearchMatches ? (
              <NoSearchMatches searchQuery={searchQuery} onClearSearch={() => setSearchQuery('')} />
            ) : (
              visibleScopeViews.map((scopeView) => {
                const scopeCollapsed = collapsedScopeSet.has(scopeView.kind);
                const showScopeHeader = scopeFilter === 'all' && visibleScopeViews.length > 1;
                return (
                  <SessionScopeSection
                    key={scopeView.kind}
                    kind={scopeView.kind}
                    showHeader={showScopeHeader}
                    collapsed={showScopeHeader && scopeCollapsed}
                    onToggleCollapsed={() => toggleCollapsedScope(scopeView.kind)}
                    sessionCount={scopeView.totalSessionCount}
                  >
                    {scopeView.groups.map((group) => {
                      // 计数 Map、折叠态与批量删除都按 group.groupKey 存取，键由分组
                      // 构造时统一算出：这里自己重算会漏掉连接维度，让远端分组计数
                      // 静默变成 0、折叠失效。
                      const groupKey = group.groupKey;
                      const actualSessionCount =
                        scopeView.sessionCountByWorkspace.get(groupKey) ?? 0;
                      return (
                        <WorkspaceGroupSection
                          key={`${scopeView.kind}::${groupKey}`}
                          groupKey={groupKey}
                          workspaceLabel={group.workspaceLabel}
                          workspacePath={group.workspacePath}
                          sshConnectionId={group.sshConnectionId}
                          sessions={group.sessions}
                          actualSessionCount={actualSessionCount}
                          collapsed={isWorkspaceGroupCollapsed(
                            collapsedWorkspaceGroupKeySet,
                            group.workspacePath,
                            group.sshConnectionId,
                          )}
                          selectedId={selectedId}
                          hoveredId={hoveredId}
                          renamingId={renamingId}
                          renameValue={renameValue}
                          deletingSessionIds={deletingSessionIds}
                          showCreateButton={scopeView.kind === 'personal'}
                          onToggleCollapsed={toggleSessionsCollapsedWorkspaceGroup}
                          onCreateInWorkspace={
                            scopeView.kind === 'personal'
                              ? handleCreateInWorkspace
                              : noopCreateInWorkspace
                          }
                          onRequestContextMenu={handleRequestWorkspaceContextMenu}
                          onSessionHoverEnter={handleSessionHoverEnter}
                          onSessionHoverMove={handleSessionHoverMove}
                          onSessionHoverLeave={handleSessionHoverLeave}
                          onSessionSelect={handleSessionSelect}
                          onSessionRenameChange={setRenameValue}
                          onSessionRenameCommit={handleSessionRenameCommit}
                          onSessionRenameCancel={handleSessionRenameCancel}
                          onSessionStartRename={handleSessionStartRename}
                          onSessionExport={handleSessionExport}
                          onSessionDelete={handleSessionDelete}
                        />
                      );
                    })}
                  </SessionScopeSection>
                );
              })
            )}
          </div>
          {nextSessionCursor !== null ? (
            <div style={{ paddingTop: 4 }}>
              <SessionLoadMoreToggle
                isLoading={isLoadingMoreSessions}
                onLoadMore={() => void loadMoreSessions()}
              />
            </div>
          ) : null}
          <SessionsListResizeHandle
            width={listPaneWidth}
            onWidthChange={handleListPaneWidthChange}
            onWidthCommit={handleListPaneWidthCommit}
          />
        </div>
        {selected ? (
          <DetailPanel
            selected={selected}
            copiedId={copiedId}
            onOpenChat={() => {
              preloadChatRoute(selected.id);
              void navigate(`/chat/${selected.id}`);
            }}
            onPreloadChat={() => preloadChatRoute(selected.id)}
            onExport={() => void handleExport(selected)}
            onCopyId={() => handleCopyId(selected.id)}
            gatewayUrl={gatewayUrl}
            remoteGatewayUrl={remoteGatewayUrl}
            token={token ?? ''}
            onRefreshSessions={() => loadSessions(true)}
          />
        ) : (
          <EmptyDetail />
        )}
      </div>
      {workspaceContextMenu &&
        createPortal(
          <WorkspaceGroupMenu
            workspacePath={workspaceContextMenu.workspacePath}
            workspaceLabel={workspaceContextMenu.workspaceLabel}
            sessionCount={workspaceContextMenu.sessionCount}
            x={workspaceContextMenu.x}
            y={workspaceContextMenu.y}
            isCollapsed={false}
            showCollapseAction={false}
            canDelete={
              workspaceContextMenu.workspacePath !== null || workspaceContextMenu.sessionCount > 0
            }
            hasCustomName={
              readWorkspaceAlias(
                workspaceContextMenu.workspacePath,
                workspaceContextMenu.sshConnectionId,
              ) !== ''
            }
            onClose={() => setWorkspaceContextMenu(null)}
            onNewSession={() =>
              void createSession(
                workspaceContextMenu.workspacePath,
                workspaceContextMenu.sshConnectionId,
              )
            }
            onToggleCollapse={() => undefined}
            onRename={() => {
              const workspacePath = workspaceContextMenu.workspacePath;
              if (!workspacePath) {
                return;
              }
              setRenamingWorkspace({
                workspacePath,
                sshConnectionId: workspaceContextMenu.sshConnectionId,
                defaultName: workspaceContextMenu.workspaceLabel,
              });
            }}
            onDelete={() => {
              const groupKey = workspaceContextMenu.groupKey;
              setPendingWorkspaceDeletion({
                groupKey,
                // Bulk delete from `/sessions` only operates on personal
                // sessions; team-workspace sessions are managed from the
                // team page's own workspace tooling.
                sessionIds: personalScopeView.sessionIdsByGroupKey.get(groupKey) ?? [],
                workspaceLabel: workspaceContextMenu.workspaceLabel,
                workspacePath: workspaceContextMenu.workspacePath,
                sshConnectionId: workspaceContextMenu.sshConnectionId,
              });
            }}
          />,
          document.body,
        )}
      <WorkspaceRenameDialog
        open={renamingWorkspace !== null}
        workspacePath={renamingWorkspace?.workspacePath ?? null}
        sshConnectionId={renamingWorkspace?.sshConnectionId ?? null}
        defaultName={renamingWorkspace?.defaultName ?? ''}
        onCancel={() => setRenamingWorkspace(null)}
        onSubmit={(alias) => {
          renameWorkspaceDisplay(
            renamingWorkspace?.workspacePath ?? null,
            alias,
            renamingWorkspace?.sshConnectionId ?? null,
          );
          setRenamingWorkspace(null);
          toast(alias ? '工作区已重命名' : '已恢复默认名称', 'success');
        }}
      />
      <WorkspaceDeleteConfirmDialog
        open={pendingWorkspaceDeletion !== null}
        workspaceLabel={pendingWorkspaceDeletion?.workspaceLabel ?? ''}
        sessionCount={pendingWorkspaceDeletion?.sessionIds.length ?? 0}
        isUnboundGroup={pendingWorkspaceDeletion?.groupKey === UNBOUND_WORKSPACE_GROUP_KEY}
        deleting={
          pendingWorkspaceDeletion
            ? deletingWorkspaceGroupKeys.has(pendingWorkspaceDeletion.groupKey)
            : false
        }
        onCancel={() => {
          if (
            workspaceDeletionSubmitLockRef.current ||
            (pendingWorkspaceDeletion &&
              deletingWorkspaceGroupKeys.has(pendingWorkspaceDeletion.groupKey))
          ) {
            return;
          }

          setPendingWorkspaceDeletion(null);
        }}
        onConfirm={() => {
          if (!pendingWorkspaceDeletion) {
            return;
          }

          if (workspaceDeletionSubmitLockRef.current) {
            return;
          }

          workspaceDeletionSubmitLockRef.current = true;
          void handleDeleteWorkspaceGroup(
            pendingWorkspaceDeletion.workspacePath,
            pendingWorkspaceDeletion.workspaceLabel,
            pendingWorkspaceDeletion.groupKey,
            pendingWorkspaceDeletion.sessionIds,
            pendingWorkspaceDeletion.sshConnectionId,
          ).finally(() => {
            workspaceDeletionSubmitLockRef.current = false;
            setPendingWorkspaceDeletion(null);
          });
        }}
      />
    </div>
  );
}
