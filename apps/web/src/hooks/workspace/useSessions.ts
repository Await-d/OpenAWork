import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useLocation, useParams } from 'react-router';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useUIStateStore } from '../../stores/ui/uiState.js';
import type { SessionTab } from '../../stores/ui/uiState.js';
import { readPersistedActiveStreamSessionId } from '../gateway/useGatewayClient.js';
import {
  applyRunStateOverrides,
  applyRunStateOverrideToSession,
  pruneStaleRunStateOverrides,
} from './session-run-state-overrides.js';
import {
  createSessionsClient,
  withTokenRefresh,
  HttpError,
  SESSIONS_LIST_PAGE_LIMIT,
} from '@openAwork/web-client';
import type { TokenStore, SessionsClient, SessionsListOptions } from '@openAwork/web-client';
import { toast } from '../../components/common/feedback/ToastNotification.js';
import { exportSession } from '../../utils/session/session-transfer.js';
import {
  buildWorkspaceSessionCollections,
  filterSessionTreeGroupsByQuery,
  getWorkspaceGroupKey,
  listWorkspaceIdentitiesFromSessions,
} from '../../utils/session/session-grouping.js';
import { resolveNewSessionWorkspace } from '../../utils/session/new-session-workspace.js';
import {
  requestSessionListRefresh,
  subscribeSessionCreated,
  subscribeSessionListRefresh,
  subscribeSessionRunState,
  type SessionCreatedSummary,
  type SessionRunState,
  type SessionTurnOutcome,
} from '../../utils/session/session-list-events.js';
import {
  getSessionDeleteErrorMessage,
  isSessionAlreadyDeletedError,
} from '../../utils/session/session-delete.js';
import { extractParentSessionId, hasTeamWorkspace } from '../../utils/session/session-metadata.js';
import {
  applySessionDisplayStates,
  buildSessionDisplayStateMap,
} from '../../utils/session/session-subtree-state.js';
import { mergeSessionPages } from '../../utils/session/session-page-merge.js';
import { scopeSessionsToMainHistory } from '../../utils/session/session-list-scope.js';
import { logger } from '../../utils/log/logger.js';

export interface Session {
  id: string;
  state_status?: 'idle' | 'running' | 'paused';
  /**
   * 最近一轮的终态结果（与 `state_status` 正交）。
   *
   * `state_status` 只表达「此刻在不在跑」，失败后回落到 `idle`，列表上就看不出
   * 「上一轮炸了」。服务端在收尾时写这一列：正常 `completed`、用户停止 `cancelled`、
   * 失败 `error`；起流时清空（重试后旧的失败标识消失）。
   */
  last_turn_status?: 'completed' | 'cancelled' | 'error' | null;
  title: string | null;
  updated_at: string;
  metadata_json?: string;
  /** 团队会话的父会话 ID（team_parent_session_id 列），chat 会话为 null/缺失 */
  team_parent_session_id?: string | null;
  /** 团队会话语义层级（reception/pm1/pm2/executor/reviewer），chat 会话为 null/缺失 */
  role_layer?: string | null;
}

/**
 * 会话列表的一页（以本文件的 `Session` 为准）。
 *
 * **不能**直接用 `@openAwork/web-client` 的 `SessionListPage`：那边的 `Session.updated_at`
 * 是可选字段（读模型允许缺列），而本文件的 `Session` 要求必填，两个数组类型互不兼容。
 * 统一在边界转换一次（`as unknown as`），hook 内部一律用本地类型。
 */
interface SessionListPageResult {
  sessions: Session[];
  nextCursor: string | null;
  /**
   * 本次顺带补齐的「已置顶但不在第一页」的会话。
   *
   * 与 `sessions` 分开返回：它们不属于服务端分页快照，不能参与 `nextCursor` 判定，
   * 也不能进 `setSessions`（下一拍刷新会把它整段覆盖掉）。
   */
  pinnedSessions: Session[];
}

/**
 * 「加载更早的会话」的作用域 —— **一个工作区分组**。
 *
 * ## 为什么续页要按分组
 *
 * 侧栏（经典 / 融合）与会话管理页都把「从服务端加载更早的会话」渲染在**每个工作区
 * 分组**的底部（`SessionLoadMoreToggle` 在 `AppSidebar` / `FusionSidebarChatGroupSection`
 * / `SessionsPage` 的 `groups.map(...)` 内）。此前那一跳调用的是**列表级**续页
 * （`loadMoreSessions()` 不接收任何分组信息，带的 `path` 最多只是全局选中的工作区），
 * 于是「在 A 分组底下点一下」拉回来的是全局更早一页：A 可能一条都没多，新行全落到
 * B / C 分组里，用户体感就是「点了没反应」。分组是用户眼前唯一的作用域，续页必须跟着它走。
 *
 * ## 未绑定工作区的分组
 *
 * `workspacePath` 为 `null`（`UNBOUND_WORKSPACE_GROUP_KEY` 那个「会话」分组）时**无法**
 * 按工作区过滤：服务端的 `filterSessionsByPath` 只认得出 `workingDirectory` 非空的会话。
 * 这类分组一律不给入口（`hasMoreSessionsFor` 返回 `false`），而不是给一个必然拉错的按钮。
 */
export interface SessionLoadMoreScope {
  workspacePath: string | null;
  sshConnectionId?: string | null;
}

/**
 * 分组作用域的稳定键 = 工作区分组键（`getWorkspaceGroupKey`）。
 *
 * 必须与 UI 的分组键同源：`(sshConnectionId, workspacePath)` 才是工作区的完整身份，
 * 只按路径算键会让两台 SSH 主机上的同名目录共用一份游标。
 */
function resolveSessionLoadMoreScopeKey(scope: SessionLoadMoreScope): string {
  return getWorkspaceGroupKey(scope.workspacePath, scope.sshConnectionId ?? null);
}

/**
 * 「列表级续页」在 `loadingMoreScopeKey` 里的占位键。
 *
 * 用 `\u0000` 前缀是为了不可能与任何真实分组键（工作区路径 / `连接id\u0000路径`）相撞。
 */
const LIST_LEVEL_LOAD_MORE_SCOPE_KEY = '\u0000list';

function resolveDeletedSessionIds(
  result: { deletedSessionIds?: string[] } | void,
  fallbackSessionId: string,
): string[] {
  if (Array.isArray(result?.deletedSessionIds) && result.deletedSessionIds.length > 0) {
    return result.deletedSessionIds;
  }

  return [fallbackSessionId];
}

/**
 * 会话被删除后决定路由落点：优先跟随「关闭后应激活」的标签页，
 * 无可用标签页则回到首页——与顶部标签栏关闭标签的落点保持一致。
 */
function navigateToClosedSessionTarget(
  nextActiveTab: SessionTab | null,
  navigate: (path: string) => void,
): void {
  if (nextActiveTab?.type === 'session' && nextActiveTab.sessionId) {
    navigate(`/chat/${nextActiveTab.sessionId}`);
    return;
  }

  navigate('/chat');
}

const MISSING_PARENT_SESSION_CACHE_TTL_MS = 60_000;

/**
 * 把一次 `last_turn_status` 更新应用到会话列表。
 *
 * 这是「重试成功后红点不闪回」的落地点：网关起流 / 收尾都会把新值随
 * `session.state.changed` 下发，客户端据此同步本地那一行，而不是等下一拍
 * `GET /sessions`（≤15s）才纠正。
 *
 * `undefined` 的入参在调用方就被挡掉了（表示「这一拍没带这一列」），因此这里只管
 * 真值：三档之一或 `null`。值未变时保留原对象引用，避免整列重渲染。
 */
function applyTurnOutcomeToSession<TSession extends Session>(
  sessions: TSession[],
  sessionId: string,
  lastTurnStatus: SessionTurnOutcome | null,
): TSession[] {
  let changed = false;
  const next = sessions.map((session) => {
    if (session.id !== sessionId || (session.last_turn_status ?? null) === lastTurnStatus) {
      return session;
    }
    changed = true;
    return { ...session, last_turn_status: lastTurnStatus };
  });

  return changed ? next : sessions;
}

/**
 * 会话列表加载遇到「瞬时传输失败」时的重试退避（ms），共 3 次、累计约 4.2s。
 *
 * 为什么需要：桌面端**每次页面加载**都会由原生侧执行 `start_gateway`
 * （`apps/web/src/App.tsx` 的 useDesktopGatewayBootstrap → Tauri start_gateway）。
 * 一旦该调用落在「本实例已持有的健康网关」上，原生侧会先请它优雅退出再重新 spawn，
 * 端口会关闭约 1-3s（sidecar 是 134MB 的 Bun 单文件二进制，冷启动不便宜）。
 * 而本页首帧就会发出 `/sessions`，正好撞进这个窗口 —— 收到 ECONNREFUSED，
 * Chromium / WebView2 抛 `TypeError: Failed to fetch`，经 web-client 归一成
 * 非 HttpError 的中文网络文案「网络异常，读取会话列表失败。」。
 *
 * 原生侧已修成幂等（`spawn_gateway_sidecar` 对「已持有 + 健康 + host 未变」的
 * sidecar 直接短路），这里的重试是第二道防线：任何瞬时抖动都不应把侧边栏
 * 永久按在「会话列表加载失败」的错误态上。
 */
const SESSION_LIST_TRANSIENT_RETRY_DELAYS_MS = [400, 1200, 2600];

/**
 * 只有「快速失败」的传输错误才值得重试（阈值 ms）。
 *
 * 连接被拒 / 被重置（网关正在重启）是毫秒级返回的，重试能立刻自愈；
 * 而 `fetchWithTimeout` 的 20s 墙钟超时代表「网关接受了连接却卡住」，
 * 重试 3 次会把骨架屏拖到 80s 以上 —— 那种情况应当尽快把错误暴露给用户，
 * 而不是默默重试。
 */
const SESSION_LIST_TRANSIENT_FAILURE_MAX_ELAPSED_MS = 5_000;

/**
 * 单次「置顶会话补齐」最多按 id 拉取的条数。
 *
 * 置顶是用户手工勾出来的，正常只有个位数；设上限是为了让被污染 / 跨端同步异常的
 * 置顶列表（几十上百个 id）不会在一次列表加载里打出一串并发请求。超出的部分等下一次
 * 刷新再补（`pinnedSessionCache` 会记住已补齐的，不会重复请求）。
 */
const PINNED_SESSION_HYDRATE_LIMIT = 20;

/**
 * 「置顶会话已不存在（404）」的缓存时长。
 *
 * 置顶 id 存在本机 / 跨端显示偏好里，可能指向已在另一台设备删除的会话。不缓存的话，
 * 侧栏每 15~30s 的兜底刷新都会为它打一次 404。TTL 到期后重试一次，覆盖「删除后又被
 * 恢复 / 换端同步到新 id」的情况。
 */
const MISSING_PINNED_SESSION_CACHE_TTL_MS = 5 * 60_000;

/**
 * 会话列表请求的**并发同参合并**(在途单飞)。
 *
 * 为什么需要:本 hook 在工作台里是**多实例常驻**的 —— 融合布局下
 * `FusionSidebar` + `TitlebarTabStrip` 各一个,外加被无上限
 * `CachedRouteOutlet` 永久缓存的 `HomePage`,以及移动端常驻的
 * `MobileSessionSwitcherSheet`(手机端「会话」面板,`open=false` 时只不渲染 DOM、
 * hook 不卸载),最多 4 个;经典布局则是
 * `AppSidebar` + `SessionSidebar`。而刷新总线
 * (`requestSessionListRefresh` / `refreshSessionListsNow`)会在**同一个
 * 微任务里同步通知所有实例**,挂载 effect 也会在同一提交内跑完 —— 于是这些
 * 实例对完全相同的 `GET /sessions?limit=100&excludeTeam=true` 天然并发,
 * 一次刷新广播就是 N 次一模一样的网络往返。
 *
 * 这里让同参请求共享同一个在途 Promise,把 N 次压成 1 次。只合并「并发在途」,
 * 落定即摘除键,**不缓存已完成结果**,因此不引入任何陈旧窗口;各实例的 state、
 * 请求 ID 与错误处理仍完全独立(共享的只是 Promise)。
 */
type SessionListSnapshot = Awaited<ReturnType<SessionsClient['listPage']>>;

interface InFlightSessionList {
  promise: Promise<SessionListSnapshot>;
  /** 该请求真正发出的时刻（`performance.now()`，同页面内单调）。 */
  startedAtMs: number;
}

const inFlightSessionLists = new Map<string, InFlightSessionList>();

function resolveSessionListRequestKey(
  gatewayUrl: string,
  token: string,
  options: SessionsListOptions,
): string {
  // 键必须覆盖所有影响请求结果的输入:网关地址、令牌、路径过滤开关。
  // (`excludeTeam` 恒为 true,无需参与。)
  return [
    gatewayUrl,
    token,
    options.path ?? '',
    options.includeDescendants === false ? '0' : '1',
    // 键必须覆盖 host 维度:两台 SSH 主机上的同名 `/srv/app` 请求参数完全一致,
    // 漏掉连接 id 会让它们命中同一份在途 Promise,A 主机的列表被当成 B 主机的结果。
    options.sshConnectionId ?? '',
  ].join('\u0000');
}

function loadSessionListSingleFlight(
  key: string,
  load: () => Promise<SessionListSnapshot>,
  options?: { minStartedAtMs?: number },
): Promise<SessionListSnapshot> {
  const existing = inFlightSessionLists.get(key);
  // 只有「在本次请求意图之后才发出」的在途请求才能被复用。
  //
  // 合并同参在途请求的本意是「多个实例同时刷新只发一次 HTTP」，这些请求
  // 天然是同一次刷新意图的产物，彼此可互换。但写入（新建 / 删除 / 重命名）
  // 之后的刷新**不能**并入一条在写入之前就发出的请求 —— 那条请求读到的
  // 是旧快照，合并它等于把「刚创建但列表里没有」的窗口从一次往返延长到
  // 下一次兜底刷新（用户看到的正是「发出首条消息后侧栏里没有这个会话」）。
  const minStartedAtMs = options?.minStartedAtMs ?? 0;
  if (existing && existing.startedAtMs >= minStartedAtMs) {
    return existing.promise;
  }

  const startedAtMs = performance.now();
  const entry: InFlightSessionList = {
    startedAtMs,
    promise: load(),
  };
  entry.promise = entry.promise.finally(() => {
    if (inFlightSessionLists.get(key) === entry) {
      inFlightSessionLists.delete(key);
    }
  });
  inFlightSessionLists.set(key, entry);
  return entry.promise;
}

/**
 * 统一的「try/catch」导出动作包装（无 busy 标志）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 try/catch 内的值块（条件 / 逻辑 /
 * 三元），也不支持 finally 子句，本 hook 内多处 try/catch/finally 会让它整体脱靶
 * （实测）。语义逐字照搬：`run` 的全流程仍在 try 内，catch 只记日志。
 */
async function runSessionExportOnce(ctx: {
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<void> {
  try {
    await ctx.run();
  } catch (err) {
    ctx.onError(err);
  }
}

/**
 * 重命名会话（含本地缓存 / 列表同步与 finally 清理）。
 *
 * 同 `runSessionExportOnce`：try/catch/finally 必须留在模块级，否则整个 hook 脱靶。
 * 语义逐字照搬：成功时同步父会话缓存与列表，失败只记日志，finally 无条件退出重命名态。
 */
async function runSessionRenameOnce(ctx: {
  sessionId: string;
  nextTitle: string;
  gatewayUrl: string;
  tokenStore: TokenStore;
  parentSessionCacheRef: { current: Map<string, { title?: string | null }> };
  /** 置顶补齐缓存：与父会话缓存同理，改完名字要同步，否则置顶行会一直显示旧标题。 */
  pinnedSessionCacheRef: { current: Map<string, { title?: string | null }> };
  setSessions: (updater: (prev: Session[]) => Session[]) => void;
  /** 历史页（「加载更早」拉出来的那些）：同一会话也在里面，标题必须一起改。 */
  setExtraSessions: (updater: (prev: Session[]) => Session[]) => void;
  /** 置顶补齐段：置顶了一条不在第一页的会话时，它是该行唯一的来源。 */
  setPinnedExtraSessions: (updater: (prev: Session[]) => Session[]) => void;
  setRenamingSessionId: (value: string | null) => void;
  setRenameValue: (value: string) => void;
}): Promise<void> {
  try {
    await withTokenRefresh(ctx.gatewayUrl, ctx.tokenStore, (token) =>
      createSessionsClient(ctx.gatewayUrl).rename(token, ctx.sessionId, ctx.nextTitle),
    );
    const cachedParentSession = ctx.parentSessionCacheRef.current.get(ctx.sessionId);
    if (cachedParentSession) {
      ctx.parentSessionCacheRef.current.set(ctx.sessionId, {
        ...cachedParentSession,
        title: ctx.nextTitle,
      });
    }
    const cachedPinnedSession = ctx.pinnedSessionCacheRef.current.get(ctx.sessionId);
    if (cachedPinnedSession) {
      ctx.pinnedSessionCacheRef.current.set(ctx.sessionId, {
        ...cachedPinnedSession,
        title: ctx.nextTitle,
      });
    }
    // 列表是**三段拼出来**的（第一页 / 置顶补齐 / 历史页，见 `mergedSessions`）：
    // 只改第一页时，一条「置顶但不在第一页」或「从历史页加载出来」的会话会继续
    // 显示旧标题 —— 用户刚在侧栏改完名，同一行还是旧名字。
    const applyRenamedTitle = (previous: Session[]) =>
      previous.map((session) =>
        session.id === ctx.sessionId ? { ...session, title: ctx.nextTitle } : session,
      );
    ctx.setSessions(applyRenamedTitle);
    ctx.setExtraSessions(applyRenamedTitle);
    ctx.setPinnedExtraSessions(applyRenamedTitle);
    // 其它实例（顶栏标签栏、会话管理页）各有自己的 useSessions，本地写入它们
    // 看不见；广播一次让它们一起对齐，否则就是「侧栏已经改了名、顶部标签还是旧标题」。
    requestSessionListRefresh();
  } catch (err) {
    logger.error('Failed to rename session:', err);
  } finally {
    ctx.setRenamingSessionId(null);
    ctx.setRenameValue('');
  }
}

/**
 * 会话动作的通用「try/catch/finally」包装：`run` 全流程留在 try 内，catch 交给
 * `onError`（不传＝异常继续向上抛，不得静默吞掉），finally 跑清理。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句、也不支持
 * try 内的值块与 `throw`，本 hook 多处 try 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runSessionsFetchOnce<T>(ctx: {
  /** catch 处理；返回值即本函数返回值（用来保留原 catch 里的 `return true/false`）。 */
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

/**
 * 会话列表的「瞬时传输失败重试」循环。
 *
 * 同样必须留在模块级：循环内的 try/catch 与两处 `throw`，会被 React Compiler 判为
 * "Support ThrowStatement inside of try/catch" 并放弃优化整个 hook。语义逐字照搬：
 * 重试预算耗尽（`undefined` 档位）、`HttpError`（服务端确定性结果）、单次尝试超时、
 * 请求已过期——四种情况都直接抛出原错误；只有「快速失败的传输层错误」才退避重试。
 */
async function loadSessionsWithTransientRetry(ctx: {
  loadSessionList: () => Promise<SessionListPageResult>;
  /** 当前请求是否已被更新的请求取代（取代即放弃重试并抛出）。 */
  isStale: () => boolean;
}): Promise<SessionListPageResult> {
  let attempt = 0;
  while (true) {
    const attemptStartedAt = Date.now();
    try {
      return await ctx.loadSessionList();
    } catch (error) {
      const retryDelayMs = SESSION_LIST_TRANSIENT_RETRY_DELAYS_MS[attempt];
      if (
        retryDelayMs === undefined ||
        error instanceof HttpError ||
        Date.now() - attemptStartedAt > SESSION_LIST_TRANSIENT_FAILURE_MAX_ELAPSED_MS ||
        ctx.isStale()
      ) {
        throw error;
      }
      logger.warn(`Failed to fetch sessions, retrying in ${retryDelayMs}ms`, error);
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, retryDelayMs);
      });
    }
    attempt += 1;
  }
}

export function useSessions() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  /**
   * `navigate` 的稳定读取入口，刻意**不**把 `navigate` 列入任何 useCallback 依赖。
   *
   * 原因：应用挂在 `<BrowserRouter>` 下（非 data router，见 `main.tsx`），
   * react-router 的 `useNavigateUnstable` 把 `locationPathname` 放进了
   * `useCallback` 依赖，因此**每次路由跳转都会返回新的 navigate 引用**。
   * 一旦把它写进 `fetchSessions` 依赖，依赖 `fetchSessions` 的挂载 effect
   * 就会在每次路由跳转时重跑——而本 hook 在 fusion 布局下有 3 个常驻实例
   * （`TitlebarTabStrip`、`FusionSidebar`、以及被无上限 `CachedRouteOutlet`
   * 永久缓存的 `HomePage`；手机端另有 `MobileSessionSwitcherSheet`），结果是每次切会话发 3 次 `/sessions`。
   *
   * `navigate` 在请求路径上只用于 401 跳登录（见 fetchSessions 的 catch），
   * 完全可以用 ref 读取最新值，不该参与请求回调的依赖计算。
   */
  const navigateRef = useRef(navigate);
  // 渲染期直接写 ref 会被 React Compiler 判为 "Cannot update ref during render" 并放弃
  // 优化整个 hook，故改为 effect 同步。读取点全在异步回调（401 跳登录）里，晚于提交，
  // 拿到的一直是最新 navigate；`navigate` 依旧**不进**任何请求回调的依赖（上述取舍不变）。
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);
  const accessToken = useAuthStore((s) => s.accessToken);
  const clearAuth = useAuthStore((s) => s.clearAuth);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const savedWorkspaces = useUIStateStore((s) => s.savedWorkspaces);
  const mergeSavedWorkspaces = useUIStateStore((s) => s.mergeSavedWorkspaces);
  const sessionListPathFilterEnabled = useUIStateStore((s) => s.sessionListPathFilterEnabled);
  const sessionListPathFilterFeatureEnabled = useUIStateStore(
    (s) => s.sessionListPathFilterFeatureEnabled,
  );
  const selectedWorkspacePath = useUIStateStore((s) => s.selectedWorkspacePath);
  const selectedSshConnectionId = useUIStateStore((s) => s.selectedSshConnectionId);
  const collapsedSessionGroups = useUIStateStore((s) => s.collapsedSessionGroups);
  const toggleGroupCollapsed = useUIStateStore((s) => s.toggleSessionGroupCollapsed);
  const retainSubagentCollapsed = useUIStateStore((s) => s.retainSubagentCollapsed);
  const tokenStore: TokenStore = useMemo(
    () => ({
      getAccessToken: () => useAuthStore.getState().accessToken,
      getRefreshToken: () => useAuthStore.getState().refreshToken,
      setTokens: (at: string, rt: string, exp: string) =>
        useAuthStore.getState().setAuth(at, useAuthStore.getState().email ?? '', rt, exp),
      clearAuth: () => useAuthStore.getState().clearAuth(),
    }),
    [],
  );

  const [sessions, setSessions] = useState<Session[]>([]);
  /**
   * **列表级**服务端分页游标（`null` = 没有更多）。
   *
   * 侧栏只拉第一页（`SESSIONS_LIST_PAGE_LIMIT` = 100 条），更早的会话靠
   * `loadMoreSessions()` 按游标续页——**不能用 offset**：列表按活跃度排序，
   * 翻页途中任何会话被推高都会让窗口漂移（见 web-client 的 `SessionsListOptions.cursor`）。
   *
   * 这份游标只服务「列表级」续页（手机端会话面板底部的单个按钮）：它的作用域就是整份
   * 列表，与工作区分组无关。分组级续页用下面的 `sessionListCursorByScope`。
   */
  const [nextSessionListCursor, setNextSessionListCursor] = useState<string | null>(null);
  /**
   * **分组级**服务端分页游标：`scopeKey -> nextCursor`。
   *
   * 键缺失 = 该分组从未探测过（Get 返回 `undefined`，首次点击不带 cursor）；
   * 值为 `null` = 已探测到底（入口收起）。
   *
   * 为什么必须按分组独立：侧栏 / 管理页的「从服务端加载更早的会话」渲染在**每个工作区
   * 分组**底部（见 `SessionLoadMoreScope` 的注释），一条全局游标没法表达「A 组还有、
   * B 组到底了」——用全局游标续 A 组会拉到 B 组的更早会话，用 A 组的游标续 B 组会把
   * A 组的历史提前翻完。
   */
  const [sessionListCursorByScope, setSessionListCursorByScope] = useState<
    ReadonlyMap<string, string | null>
  >(() => new Map());
  /**
   * 用户手动加载出来的历史页。
   *
   * 刻意与 `sessions`（第一页，权威快照）分开存：周期兜底刷新只覆盖第一页，
   * 若把历史页混进同一个 state，每 15 秒的刷新就会把用户刚展开的历史整段收回去
   * （`setSessions(nextSessions)` 直接替换）。渲染时用 `mergeSessionPages` 合并。
   */
  const [extraSessions, setExtraSessions] = useState<Session[]>([]);
  /**
   * 「已置顶但不在第一页 / 历史页里」的会话（按 id 补齐的结果）。
   *
   * 置顶 id 只存在于客户端（`uiState.pinnedSessions`），而列表数据源是第一页
   * （`SESSIONS_LIST_PAGE_LIMIT` 条、按活跃度降序）。置顶了一条几个月前的会话时，
   * 它根本不在 `sessions` 里，于是「置顶恒在窗口内」的裁剪规则无从生效——用户看到的是
   * 「置顶了但列表里没有它」。
   *
   * 因此默认加载时就按 id 把它们补回来，并**单独存**（与 `extraSessions` 同理）：
   * 周期刷新只覆盖第一页，混进 `sessions` 会被整段覆盖掉。渲染时按
   * 「第一页 > 置顶补齐 > 历史页」的优先级合并（`mergeSessionPages`）。
   */
  const [pinnedExtraSessions, setPinnedExtraSessions] = useState<Session[]>([]);
  /**
   * 正在续页的目标作用域键（`null` = 没有进行中的续页）。
   *
   * 存键而不是一个布尔：分组按钮只该在**自己那一组**加载时转「正在加载更早的会话…」，
   * 否则点 A 组会把 B / C 组的按钮一起变成加载态。列表级续页用
   * `LIST_LEVEL_LOAD_MORE_SCOPE_KEY` 占位（`null` 已被「空闲」占用）。
   */
  const [loadingMoreScopeKey, setLoadingMoreScopeKey] = useState<string | null>(null);
  const isLoadingMoreSessions = loadingMoreScopeKey !== null;
  // 初始即为加载中：首帧就渲染骨架，避免先闪一帧空态再切到骨架。
  const [isLoadingSessions, setIsLoadingSessions] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [hoveredSessionId, setHoveredSessionId] = useState<string | null>(null);
  const [deletingSessionIds, setDeletingSessionIds] = useState<Set<string>>(() => new Set());
  const [sessionSearch, setSessionSearch] = useState('');
  const renameInputRef = useRef<HTMLInputElement>(null);
  const fetchRequestIdRef = useRef(0);
  const deletingSessionIdsRef = useRef<Set<string>>(new Set());
  const parentSessionCacheRef = useRef<Map<string, Session>>(new Map());
  const parentSessionInFlightRef = useRef<Map<string, Promise<Session | null>>>(new Map());
  const missingParentSessionExpiryRef = useRef<Map<string, number>>(new Map());
  const pinnedSessionCacheRef = useRef<Map<string, Session>>(new Map());
  const pinnedSessionInFlightRef = useRef<Map<string, Promise<Session | null>>>(new Map());
  const missingPinnedSessionExpiryRef = useRef<Map<string, number>>(new Map());
  const runStateOverridesRef = useRef<Map<string, SessionRunState>>(new Map());
  const parentSessionCacheScopeRef = useRef('');

  const parentSessionCacheScope = `${accessToken ?? ''}:${gatewayUrl}`;
  // 渲染期读写 ref 会被 React Compiler 判为 "Cannot access refs during render" /
  // "Passing a ref to a function may read its value during render" 并放弃优化整个 hook，
  // 故改为 effect 里比对 scope 再清空。这些缓存只服务于异步请求路径（fetchSessions /
  // hydrate），而本 effect 声明在挂载/重取 effect 之前、同一次提交里先执行，行为等价。
  useEffect(() => {
    if (parentSessionCacheScopeRef.current === parentSessionCacheScope) {
      return;
    }
    parentSessionCacheRef.current.clear();
    parentSessionInFlightRef.current.clear();
    missingParentSessionExpiryRef.current.clear();
    pinnedSessionCacheRef.current.clear();
    pinnedSessionInFlightRef.current.clear();
    missingPinnedSessionExpiryRef.current.clear();
    runStateOverridesRef.current.clear();
    parentSessionCacheScopeRef.current = parentSessionCacheScope;
  }, [parentSessionCacheScope]);

  /**
   * 会话列表的过滤选项。
   *
   * **第一页与续页必须用同一份**：`path` / `sshConnectionId` / `excludeTeam` 任何一项
   * 不一致，续页都会混进别的工作区或 team 会话，而列表看上去只是「多了几条」。
   */
  const buildSessionListOptions = useCallback((): SessionsListOptions => {
    // P3-PATH: when the user opted into "scope sidebar to current workspace", thread
    // the selected path through the list call. We only forward it when both (a) the
    // toggle is on AND (b) the user has actually picked a workspace, otherwise we
    // keep the legacy global list behaviour.
    // T-PATH-04: the feature flag in settings short-circuits the toggle entirely so
    // an admin can pin the legacy global listing for the whole user without forcing
    // them to clear the per-tab toggle they may have already enabled.
    const listOptions: SessionsListOptions = { excludeTeam: true };
    if (
      sessionListPathFilterFeatureEnabled &&
      sessionListPathFilterEnabled &&
      selectedWorkspacePath
    ) {
      listOptions.path = selectedWorkspacePath;
      // 远端工作区必须带上连接 id：路径在跨主机时并不唯一，
      // 只按路径过滤会把其它服务器同名目录的会话一起捞进来。
      listOptions.sshConnectionId = selectedSshConnectionId;
    }
    return listOptions;
  }, [
    sessionListPathFilterFeatureEnabled,
    sessionListPathFilterEnabled,
    selectedWorkspacePath,
    selectedSshConnectionId,
  ]);

  // 过滤范围变了就丢掉已加载的历史页：那些会话属于上一个范围，
  // 留着会与「当前工作区」的列表混在一起。
  // 游标（列表级 + 各分组级）也必须一起作废：它们编码的是**旧过滤范围**下的分页坐标，
  // 拿旧坐标续新范围的页会直接跳过一批会话。
  useEffect(() => {
    setExtraSessions((previous) => (previous.length === 0 ? previous : []));
    setNextSessionListCursor(null);
    setSessionListCursorByScope((previous) => (previous.size === 0 ? previous : new Map()));
  }, [buildSessionListOptions]);

  const fetchSessions = useCallback(
    async (options?: { silent?: boolean; minSnapshotAtMs?: number }) => {
      if (!accessToken) {
        setIsLoadingSessions(false);
        return;
      }
      const requestId = fetchRequestIdRef.current + 1;
      fetchRequestIdRef.current = requestId;
      if (!options?.silent) {
        setIsLoadingSessions(true);
      }
      // `loadSessionList` 定义本身不需要被 try 包着（它只是闭包），移出来便于把外层
      // try/catch/finally 整体下沉（见下方 `runSessionsFetchOnce`）。
      const loadSessionList = async (): Promise<SessionListPageResult> =>
        withTokenRefresh(gatewayUrl, tokenStore, async (token) => {
          const activeStreamSessionId = readPersistedActiveStreamSessionId();
          const listOptions = buildSessionListOptions();
          // 多实例并发时合并为一次网络往返(见 loadSessionListSingleFlight)。
          const listedPage = (await loadSessionListSingleFlight(
            resolveSessionListRequestKey(gatewayUrl, token, listOptions),
            () => createSessionsClient(gatewayUrl).listPage(token, listOptions),
            // 刷新语义要求快照不早于本次刷新意图：见单飞函数里的注释。
            options?.minSnapshotAtMs === undefined
              ? {}
              : { minStartedAtMs: options.minSnapshotAtMs },
          )) as unknown as SessionListPageResult;
          const listedSessions = listedPage.sessions;
          const hydratedSessions = await hydrateMissingParentSessions(
            listedSessions,
            gatewayUrl,
            tokenStore,
            parentSessionCacheRef.current,
            parentSessionInFlightRef.current,
            missingParentSessionExpiryRef.current,
          );

          // 剪除失效的折叠父会话 ID。仅在列表完整时执行：路径过滤或触达页大小
          // 上限时列表可能残缺，「未出现」不等于「已删除」，此时剪除会误删其它
          // 工作区的折叠偏好。keep 集合 = 当前仍作为父会话出现的 ID。
          if (!listOptions.path && listedSessions.length < SESSIONS_LIST_PAGE_LIMIT) {
            const liveParentSessionIds = new Set<string>();
            for (const session of hydratedSessions) {
              const parentSessionId = extractParentSessionId(session.metadata_json);
              if (parentSessionId) {
                liveParentSessionIds.add(parentSessionId);
              }
            }
            retainSubagentCollapsed([...liveParentSessionIds]);
          }

          // 剪除过期的本地运行态覆盖。规则（含「服务端在跑、本地记着已停」这一
          // 方向）收在 `pruneStaleRunStateOverrides`，那里解释了为什么漏掉反方向
          // 会让活跃会话在列表里长期显示成「已停止」。
          pruneStaleRunStateOverrides({
            sessions: hydratedSessions,
            overrides: runStateOverridesRef.current,
            activeStreamSessionId,
          });

          const nonTeamSessions = hydratedSessions.filter((session) => !isTeamSession(session));
          // 置顶会话补齐：置顶 id 是纯客户端状态，而第一页只有 100 条最近活跃的会话。
          // 置顶了一条更早的会话时它不在本页里，「置顶恒在窗口内」的裁剪规则无从生效，
          // 用户看到的就是「置顶了但列表里没有」。这里按 id 补回来（并发、带缓存）。
          // 从 store 同步读取（不订阅）：把 `pinnedSessions` 写进依赖会让「置顶一条会话」
          // 触发一次完整的列表重取，而置顶只影响排序与补齐目标。
          const pinnedSessionIds = useUIStateStore.getState().pinnedSessions;
          const loadedSessionIds = new Set(nonTeamSessions.map((session) => session.id));
          const pinnedSessionsResolved = await hydratePinnedSessions({
            pinnedSessionIds,
            loadedSessionIds,
            gatewayUrl,
            tokenStore,
            pinnedSessionCache: pinnedSessionCacheRef.current,
            pinnedSessionInFlight: pinnedSessionInFlightRef.current,
            missingPinnedSessionExpiry: missingPinnedSessionExpiryRef.current,
          });

          return {
            sessions: applyRunStateOverrides(nonTeamSessions, runStateOverridesRef.current),
            nextCursor: listedPage.nextCursor,
            pinnedSessions: applyRunStateOverrides(
              pinnedSessionsResolved.filter((session) => !isTeamSession(session)),
              runStateOverridesRef.current,
            ),
          };
        });

      // 瞬时传输失败重试：见 SESSION_LIST_TRANSIENT_RETRY_DELAYS_MS 的常量注释。
      // 只对「非 HttpError」（即 fetch 直接被拒、被归一成中文网络文案的传输层失败）
      // 且「快速失败」的尝试重试；HttpError 是服务端给出的确定性结果，慢失败
      // （墙钟超时）见 SESSION_LIST_TRANSIENT_FAILURE_MAX_ELAPSED_MS 的说明。
      // 外层 try/catch/finally 下沉到模块级 `runSessionsFetchOnce`（见其注释）。
      await runSessionsFetchOnce({
        onError: (err) => {
          if (fetchRequestIdRef.current !== requestId) {
            return;
          }
          if (err instanceof HttpError && err.status === 401) {
            clearAuth();
            void navigateRef.current('/');
            return;
          }
          logger.error('Failed to fetch sessions:', err);
          if (!options?.silent) {
            setSessionsError('会话列表加载失败');
          }
        },
        onFinally: () => {
          if (fetchRequestIdRef.current === requestId) {
            setIsLoadingSessions(false);
          }
        },
        run: async () => {
          const loadedPage = await loadSessionsWithTransientRetry({
            loadSessionList,
            isStale: () => fetchRequestIdRef.current !== requestId,
          });
          if (fetchRequestIdRef.current !== requestId) {
            return;
          }
          const nextSessions = loadedPage.sessions;
          setNextSessionListCursor(loadedPage.nextCursor);
          mergeSavedWorkspaces(listWorkspaceIdentitiesFromSessions(nextSessions));
          setSessions((previous) =>
            isSessionListSemanticallyEqual(previous, nextSessions) ? previous : nextSessions,
          );
          // 置顶补齐结果单独存：下一拍刷新会整段替换第一页，混进去就会被覆盖。
          // 只保留「仍然置顶」的那些 id —— 用户取消置顶后不必等下一次刷新才消失。
          setPinnedExtraSessions((previous) =>
            mergePinnedExtraSessions(
              previous,
              loadedPage.pinnedSessions,
              useUIStateStore.getState().pinnedSessions,
            ),
          );
          setSessionsError(null);
        },
      });
    },
    [
      accessToken,
      gatewayUrl,
      tokenStore,
      clearAuth,
      mergeSavedWorkspaces,
      retainSubagentCollapsed,
      buildSessionListOptions,
      // 刻意不含 navigate —— 见 navigateRef 处的说明。移除后每次路由跳转
      // 不再重跑挂载 effect，常驻的多个实例也不会各发一次 /sessions。
    ],
  );

  /**
   * 进入「草稿会话」：只切到 /chat 空白态，不在服务端落库空会话。
   *
   * 真正的会话由 ChatPage 在用户发出首条消息时惰性创建（`ensureSession`），
   * 因此连续点击「新建会话」不会堆积空对话；已处于草稿态时只会复用同一个草稿
   * （草稿标签由 uiState 去重），不会无限新建。
   *
   * 工作区按「点击来源」解析（见 `resolveNewSessionWorkspacePath`）：显式传入的
   * 分组 / 项目 / 文件树路径优先；否则继承当前正在查看的会话（或激活会话标签）
   * 的工作区；都不可解析时才回落全局选中值——避免沿用陈旧选中值导致新建后
   * 还要手动调整工作区。
   */
  const newSession = useCallback(
    async (workspacePath?: string | null, sshConnectionId?: string | null) => {
      if (!accessToken) return;

      const uiState = useUIStateStore.getState();
      const activeTab = uiState.tabs.find((tab) => tab.id === uiState.activeTabId) ?? null;
      // 侧栏 / 标题栏渲染在布局路由下，`useParams` 拿不到子路由的 sessionId，
      // 只能从 location 解析当前正在查看的会话（与各侧栏既有做法一致）。
      const routeSessionId = location.pathname.split('/chat/')[1]?.split('/')[0] || null;
      const contextSessionId =
        routeSessionId ?? (activeTab?.type === 'session' ? activeTab.sessionId : null);
      const resolvedWorkspace = resolveNewSessionWorkspace({
        ...(workspacePath !== undefined
          ? { explicitWorkspacePath: workspacePath, explicitSshConnectionId: sshConnectionId }
          : {}),
        contextSessionId,
        activeSessionWorkspace: uiState.activeSessionWorkspace,
        sessions,
        fallbackWorkspacePath: uiState.selectedWorkspacePath,
        // 全局选中工作区是「路径 + 连接」成对的选中值，路径回落时连接一起回落；
        // 缺失这一步会让远端工作区的新会话退化成裸路径，丢掉 SSH 标识。
        fallbackSshConnectionId: uiState.selectedSshConnectionId,
      });

      uiState.openDraftSession(resolvedWorkspace.workspacePath, resolvedWorkspace.sshConnectionId);
      void navigateRef.current('/chat');
    },
    // 同样走 navigateRef：`navigate` 的引用随路由变化会让本回调（及其下游子组件）
    // 无谓地重建。location.pathname 是解析当前会话的真实输入，保留。
    [accessToken, location.pathname, sessions],
  );

  const startRename = useCallback((session: Session) => {
    setRenamingSessionId(session.id);
    setRenameValue(session.title ?? '');
  }, []);

  const commitRename = useCallback(
    async (sessionIdToRename: string) => {
      if (!accessToken) return;
      const nextTitle = renameValue.trim();
      if (!nextTitle) {
        setRenamingSessionId(null);
        return;
      }
      // 含 try/catch/finally 的动作体下沉到模块级 `runSessionRenameOnce`（见其注释）。
      await runSessionRenameOnce({
        sessionId: sessionIdToRename,
        nextTitle,
        gatewayUrl,
        tokenStore,
        parentSessionCacheRef,
        pinnedSessionCacheRef,
        setSessions,
        setExtraSessions,
        setPinnedExtraSessions,
        setRenamingSessionId,
        setRenameValue,
      });
    },
    [accessToken, gatewayUrl, tokenStore, renameValue],
  );

  const cancelRename = useCallback(() => {
    setRenamingSessionId(null);
    setRenameValue('');
  }, []);

  /**
   * 把已删除的会话从本地**三段**列表里一并剪掉，并摘掉失效的置顶 id。
   *
   * 列表是拼接出来的（见 `mergedSessions`）：第一页 `sessions`、置顶补齐
   * `pinnedExtraSessions`、用户手动加载的历史页 `extraSessions`。删除只剪第一页时，
   * 一条「置顶但不在第一页」的会话会从补齐那段继续被渲染——现场表现是「删除置顶会话后
   * 行还在（而且仍排在组内最前），只有刷新页面、丢掉这份内存态才消失」。历史页同理。
   *
   * 置顶 id 也一起摘：它指向的会话已经不存在，留着只会在下一拍刷新与其它设备上继续触发
   * 一次 404 补齐，还占着 `PINNED_SESSION_HYDRATE_LIMIT` 的名额。置顶是跨端同步的用户
   * 意图，`setPinnedSessions` 会把这份更新推给其它设备。
   */
  const forgetDeletedSessionsLocally = useCallback((deletedSessionIds: ReadonlySet<string>) => {
    const withoutDeleted = (previous: Session[]) => {
      const next = previous.filter((session) => !deletedSessionIds.has(session.id));
      // 无变化返回原引用：下游 `mergedSessions` 与行组件的 memo 靠引用相等 bail out。
      return next.length === previous.length ? previous : next;
    };
    setSessions(withoutDeleted);
    setExtraSessions(withoutDeleted);
    setPinnedExtraSessions(withoutDeleted);

    const uiState = useUIStateStore.getState();
    if (uiState.pinnedSessions.some((sessionId) => deletedSessionIds.has(sessionId))) {
      uiState.setPinnedSessions(
        uiState.pinnedSessions.filter((sessionId) => !deletedSessionIds.has(sessionId)),
      );
    }
  }, []);

  const quickDeleteSession = useCallback(
    async (sessionIdToDelete: string, options?: { suppressToast?: boolean }) => {
      if (!accessToken) return false;
      if (deletingSessionIdsRef.current.has(sessionIdToDelete)) {
        return false;
      }

      deletingSessionIdsRef.current.add(sessionIdToDelete);
      setDeletingSessionIds((previous) => {
        const next = new Set(previous);
        next.add(sessionIdToDelete);
        return next;
      });

      // try/catch/finally 下沉到模块级 `runSessionsFetchOnce`；其 `onError` 的返回值
      // 就是本回调的返回值，用来保留原 catch 里的 `return true / false`。
      return runSessionsFetchOnce<boolean>({
        onError: (err) => {
          if (isSessionAlreadyDeletedError(err)) {
            parentSessionCacheRef.current.delete(sessionIdToDelete);
            parentSessionInFlightRef.current.delete(sessionIdToDelete);
            missingParentSessionExpiryRef.current.set(
              sessionIdToDelete,
              Date.now() + MISSING_PARENT_SESSION_CACHE_TTL_MS,
            );
            // 置顶补齐缓存必须一起作废：缓存命中时不会再发请求，留着它会让已删除的
            // 置顶会话在下一拍刷新里被原样「补」回列表。
            pinnedSessionCacheRef.current.delete(sessionIdToDelete);
            missingPinnedSessionExpiryRef.current.set(
              sessionIdToDelete,
              Date.now() + MISSING_PINNED_SESSION_CACHE_TTL_MS,
            );
            forgetDeletedSessionsLocally(new Set([sessionIdToDelete]));
            // 会话确已不存在：注销它的子视图现场（折叠态 / 记住的子会话）。
            useUIStateStore.getState().forgetSessionSubviews([sessionIdToDelete]);
            const nextActiveTab = useUIStateStore.getState().closeSessionTabs([sessionIdToDelete]);
            if (sessionId === sessionIdToDelete) {
              navigateToClosedSessionTarget(nextActiveTab, navigate);
            }
            // 删除是全局事实：顶栏标签栏 / 移动端面板 / 会话管理页各有自己的
            // `useSessions`，只刷新本实例会让它们继续渲染已删除的行。
            requestSessionListRefresh();
            return true;
          }

          logger.error('Failed to delete session:', err);
          if (!options?.suppressToast) {
            toast(getSessionDeleteErrorMessage(err), 'error', 4200);
          }
          return false;
        },
        onFinally: () => {
          deletingSessionIdsRef.current.delete(sessionIdToDelete);
          setDeletingSessionIds((previous) => {
            if (!previous.has(sessionIdToDelete)) {
              return previous;
            }

            const next = new Set(previous);
            next.delete(sessionIdToDelete);
            return next;
          });
        },
        run: async () => {
          const result = await withTokenRefresh(gatewayUrl, tokenStore, (token) =>
            createSessionsClient(gatewayUrl).delete(token, sessionIdToDelete),
          );
          const deletedSessionIds = new Set(resolveDeletedSessionIds(result, sessionIdToDelete));
          for (const deletedSessionId of deletedSessionIds) {
            parentSessionCacheRef.current.delete(deletedSessionId);
            parentSessionInFlightRef.current.delete(deletedSessionId);
            missingParentSessionExpiryRef.current.set(
              deletedSessionId,
              Date.now() + MISSING_PARENT_SESSION_CACHE_TTL_MS,
            );
            pinnedSessionCacheRef.current.delete(deletedSessionId);
            missingPinnedSessionExpiryRef.current.set(
              deletedSessionId,
              Date.now() + MISSING_PINNED_SESSION_CACHE_TTL_MS,
            );
          }
          forgetDeletedSessionsLocally(deletedSessionIds);
          // 子视图现场随会话一起注销（含级联删除出的关联会话）。
          useUIStateStore.getState().forgetSessionSubviews(Array.from(deletedSessionIds));
          // 顶部会话标签（融合布局）与列表联动：删除后同步关闭对应标签页，
          // 若被删会话正是当前路由，则改跳到关闭后应激活的标签页。
          const nextActiveTab = useUIStateStore
            .getState()
            .closeSessionTabs(Array.from(deletedSessionIds));
          if (sessionId && deletedSessionIds.has(sessionId)) {
            navigateToClosedSessionTarget(nextActiveTab, navigate);
          }
          // 从服务器刷新完整列表——删除可能触发关联会话的级联删除
          // （如 team session 的子会话），本地过滤可能遗漏。走广播而不是本地
          // 重取：其它实例各自持有一份列表，只刷新自己会让它们继续渲染已删除的行。
          requestSessionListRefresh();
          return true;
        },
      });
    },
    [accessToken, gatewayUrl, tokenStore, sessionId, navigate, forgetDeletedSessionsLocally],
  );

  /**
   * 加载更早的会话（游标续页）。
   *
   * ## 两种作用域（同一份实现，游标分开存）
   *
   * - **列表级**（不传 `scope`）：整份列表的续页，游标取 `nextSessionListCursor`。
   *   手机端会话面板底部那个「加载更早的会话」走这条路——它渲染在整份列表末尾、
   *   不在任何工作区分组里，语义就是「把这份列表再往后翻一页」。
   * - **分组级**（传 `scope`）：侧栏（经典 / 融合）与会话管理页渲染在**每个工作区分组**
   *   底部的按钮走这条路。请求带上该分组的 `path` + `sshConnectionId`，游标按分组独立
   *   存进 `sessionListCursorByScope`。分组是用户眼前唯一的作用域，续页必须跟着它走——
   *   旧实现一律按列表级拉，「在 A 分组底下点一下」拉回来的是全局更早一页，A 可能一条
   *   都没多、新行全落到 B / C 分组里（见 `SessionLoadMoreScope` 的注释）。
   *
   * ## 四条口径（两种作用域共用）
   *
   * - **只追加、不替换**：结果进 `extraSessions`，第一页快照仍由 `fetchSessions` 维护；
   * - 只做「父会话补全 + team 过滤 + 本地运行态覆盖」，**不做** `pruneStaleRunStateOverrides`
   *   与折叠态剪除——那两条都需要「列表完整」这个前提，而续页恰恰不完整；
   * - 拿到空页即视为到底（把**该作用域**的游标置空），避免用户反复点一个永远没有结果的按钮；
   * - **串行**：一次只允许一页在飞（`isLoadingMoreSessions`），避免 N 个分组同时打网关。
   */
  const loadMoreSessions = useCallback(
    async (scope?: SessionLoadMoreScope) => {
      if (!accessToken) return;
      // 续页串行：一次只允许一页在飞（否则 N 个分组同时打网关，且 `extraSessions` 的合并
      // 顺序取决于回包先后）。
      if (loadingMoreScopeKey !== null) return;
      // 未绑定工作区的分组没有可用的服务端过滤维度（`filterSessionsByPath` 只认得出
      // `workingDirectory` 非空的会话）：点了只会拉全局更早一页、把别的工作区的会话塞进来。
      // UI 层已用 `hasMoreSessionsFor` 挡掉入口，这里再兜一层。
      if (scope && !scope.workspacePath) return;

      const scopeKey = scope ? resolveSessionLoadMoreScopeKey(scope) : null;
      // `undefined` = 该分组从未探测过（首次续页不带 cursor）；`null` = 已探测到底。
      const scopedCursor = scopeKey === null ? undefined : sessionListCursorByScope.get(scopeKey);
      if (scopedCursor === null) return;
      const cursorToken = scopeKey === null ? (nextSessionListCursor ?? undefined) : scopedCursor;
      // 列表级游标为空 = 整份列表已到底（分组级在上面单独判过）。
      if (scopeKey === null && cursorToken === undefined) return;

      setLoadingMoreScopeKey(scopeKey ?? LIST_LEVEL_LOAD_MORE_SCOPE_KEY);
      await runSessionsFetchOnce<void>({
        onError: (err) => {
          logger.error('Failed to load more sessions:', err);
          toast('加载更早的会话失败，请稍后重试', 'error', 3200);
        },
        onFinally: () => {
          setLoadingMoreScopeKey(null);
        },
        run: async () => {
          const page = await withTokenRefresh(gatewayUrl, tokenStore, async (token) => {
            const listOptions = buildSessionListOptions();
            // 分组续页**覆盖**列表级作用域：用户点的是「这个工作区」。
            // `includeDescendants: false` 让服务端口径与分组键口径一致——分组是按会话自己的
            // `workingDirectory` 精确值建的，默认的 `true` 会把子目录会话也算进这个分组。
            const requestOptions: SessionsListOptions =
              scope && scope.workspacePath
                ? {
                    ...listOptions,
                    path: scope.workspacePath,
                    sshConnectionId: scope.sshConnectionId ?? undefined,
                    includeDescendants: false,
                  }
                : listOptions;
            // 分组首次续页**不带 cursor**：该分组本地已有的会话都来自「全局最近 limit 条」，
            // 必然落在该分组自己的前 limit 条之内，所以拿该分组的第一页一定覆盖它们，并向
            // 更早延伸（不会跳过任何一条）。后续页由服务端给的 `nextCursor` 接管。
            const rawPage = await createSessionsClient(gatewayUrl).listPage(
              token,
              cursorToken === undefined
                ? requestOptions
                : { ...requestOptions, cursor: cursorToken },
            );
            const nextPage = rawPage as unknown as SessionListPageResult;
            const hydrated = await hydrateMissingParentSessions(
              nextPage.sessions,
              gatewayUrl,
              tokenStore,
              parentSessionCacheRef.current,
              parentSessionInFlightRef.current,
              missingParentSessionExpiryRef.current,
            );
            const nonTeamSessions = hydrated.filter((session) => !isTeamSession(session));
            return {
              sessions: applyRunStateOverrides(nonTeamSessions, runStateOverridesRef.current),
              nextCursor: nextPage.nextCursor,
              // 续页不重复做置顶补齐：置顶与分页游标无关，第一页加载时已经补过。
              pinnedSessions: [] as Session[],
            };
          });

          setExtraSessions((previous) => mergeSessionPages(previous, page.sessions));
          // 空页 = 到底（网关满页才给游标，最后一页可能只回一个空页）。
          // **读的是服务端原始页长度**：子代理会话的范围过滤发生在显示层，若改成过滤后的
          // 长度，「整页都是挂不上的子代理会话」会被误判成到底、分页提前结束。
          const nextCursor = page.sessions.length === 0 ? null : page.nextCursor;
          if (scopeKey === null) {
            setNextSessionListCursor(nextCursor);
            return;
          }
          setSessionListCursorByScope((previous) => {
            const next = new Map(previous);
            next.set(scopeKey, nextCursor);
            return next;
          });
        },
      });
    },
    [
      accessToken,
      buildSessionListOptions,
      gatewayUrl,
      loadingMoreScopeKey,
      nextSessionListCursor,
      sessionListCursorByScope,
      tokenStore,
    ],
  );

  /**
   * 某个工作区分组是否还能「从服务端加载更早的会话」。
   *
   * 四档：
   * - 已探测且 `nextCursor !== null` → `true`；
   * - 已探测到底 → `false`；
   * - **从未探测过**且整份列表已到底（`nextSessionListCursor === null`）→ `false`：
   *   列表级游标为空意味着服务端该作用域的会话已**全部**返回，分组集合是它的子集，
   *   不可能还有更早的。这条短路让「每个分组都挂一个按钮」的噪音消失；
   * - 从未探测过但列表还有更多 → `true`：本地数据推不出该分组更早的会话已经取完还是
   *   被分页截断，给用户一个出口，点一次由服务端给出确定答案；
   * - 分组没有工作区（`workspacePath === null`，无从过滤）→ `false`。
   */
  const hasMoreSessionsFor = useCallback(
    (scope: SessionLoadMoreScope): boolean => {
      if (!scope.workspacePath) return false;
      const scopeKey = resolveSessionLoadMoreScopeKey(scope);
      if (sessionListCursorByScope.has(scopeKey)) {
        return sessionListCursorByScope.get(scopeKey) !== null;
      }
      return nextSessionListCursor !== null;
    },
    [nextSessionListCursor, sessionListCursorByScope],
  );

  /**
   * 该分组是否**正在**续页。
   *
   * 只让被点的那一组按钮转「正在加载更早的会话…」：用全局 `isLoadingMoreSessions` 时，
   * 点 A 组会让 B / C 组的按钮一起变成加载态（N 个分组各挂一个按钮，串行加载时全是假象）。
   * 其它分组的按钮仍应显示「从服务端加载更早的会话」，由调用方用 `disabled` 挡掉点击。
   */
  const isLoadingMoreSessionsFor = useCallback(
    (scope: SessionLoadMoreScope): boolean =>
      loadingMoreScopeKey === resolveSessionLoadMoreScopeKey(scope),
    [loadingMoreScopeKey],
  );

  const isDeletingSession = useCallback(
    (sessionIdToCheck: string) => deletingSessionIds.has(sessionIdToCheck),
    [deletingSessionIds],
  );

  const quickExportSession = useCallback(
    async (sessionIdToExport: string) => {
      if (!accessToken) return;
      await runSessionExportOnce({
        onError: (err) => {
          logger.error('Failed to export session:', err);
        },
        run: async () => {
          const session = await withTokenRefresh(gatewayUrl, tokenStore, (token) =>
            createSessionsClient(gatewayUrl).get(token, sessionIdToExport),
          );
          exportSession(sessionIdToExport, session.messages ?? []);
        },
      });
    },
    [accessToken, gatewayUrl, tokenStore],
  );

  const exportSessionAsMarkdown = useCallback(
    async (sId: string) => {
      if (!accessToken) return;
      await runSessionExportOnce({
        onError: (err) => {
          logger.error('Failed to export markdown:', err);
        },
        run: async () => {
          const session = await withTokenRefresh(gatewayUrl, tokenStore, (token) =>
            createSessionsClient(gatewayUrl).get(token, sId),
          );
          exportSession(sId, session.messages ?? []);
        },
      });
    },
    [accessToken, gatewayUrl, tokenStore],
  );

  const exportSessionAsJson = useCallback(
    async (sId: string) => {
      if (!accessToken) return;
      await runSessionExportOnce({
        onError: (err) => {
          logger.error('Failed to export json:', err);
        },
        run: async () => {
          const session = await withTokenRefresh(gatewayUrl, tokenStore, (token) =>
            createSessionsClient(gatewayUrl).get(token, sId),
          );
          const blob = new Blob([JSON.stringify(session, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${
            (session.title ?? 'session')
              .replace(/[^a-zA-Z0-9\-_ ]/g, '')
              .trim()
              .slice(0, 50) || 'session'
          }.json`;
          a.click();
          URL.revokeObjectURL(url);
        },
      });
    },
    [accessToken, gatewayUrl, tokenStore],
  );

  useEffect(() => {
    void fetchSessions();
  }, [fetchSessions]);

  useEffect(() => {
    return subscribeSessionListRefresh(({ requestedAtMs }) =>
      fetchSessions({ silent: true, minSnapshotAtMs: requestedAtMs }),
    );
  }, [fetchSessions]);

  /**
   * 新建会话的本地即时插入。
   *
   * 侧栏「发出首条消息后要等几秒才出现这个会话」的根源是只靠 `GET /sessions`
   * 回包（库大时列表要对每条会话做 runtime reconcile，单次往返可达数秒）。
   * 创建接口成功即说明会话已落库，本地先插一条摘要，界面零延迟；随后的
   * 权威刷新照常进行，并用服务端数据覆盖这一条。
   */
  useEffect(() => {
    return subscribeSessionCreated((created) => {
      setSessions((previous) =>
        mergeCreatedSession(previous, created, runStateOverridesRef.current),
      );
    });
  }, []);

  useEffect(() => {
    return subscribeSessionRunState((sessionId, state, lastTurnStatus) => {
      runStateOverridesRef.current.set(sessionId, state);

      const cachedParentSession = parentSessionCacheRef.current.get(sessionId);
      if (cachedParentSession) {
        parentSessionCacheRef.current.set(sessionId, {
          ...cachedParentSession,
          state_status: state,
        });
      }

      // 只改这一个会话：整 map 重放会让别的会话留下的陈旧覆盖在每次事件时被
      // 重新压一遍（见 `applyRunStateOverrideToSession` 的注释）。
      setSessions((previous) => {
        const withRunState = applyRunStateOverrideToSession(previous, sessionId, state);
        // `undefined` = 这一拍没带 `last_turn_status`（快照 / 旧网关），保留原值。
        if (lastTurnStatus === undefined) {
          return withRunState;
        }
        return applyTurnOutcomeToSession(withRunState, sessionId, lastTurnStatus);
      });
      // 历史页（`extraSessions`）同样渲染失败标识，必须一起更新；`state_status`
      // 那边只改第一页是既有取舍（第一页优先，历史页的 state 由快照纠正）。
      if (lastTurnStatus !== undefined) {
        setExtraSessions((previous) =>
          applyTurnOutcomeToSession(previous, sessionId, lastTurnStatus),
        );
      }
      // 置顶补齐的会话与历史页同源（都不在第一页），运行态 / 失败标识必须一起同步，
      // 否则「置顶的那条在跑」会一直显示成空闲，直到下一拍快照。
      setPinnedExtraSessions((previous) => {
        const withRunState = applyRunStateOverrideToSession(previous, sessionId, state);
        if (lastTurnStatus === undefined) {
          return withRunState;
        }
        return applyTurnOutcomeToSession(withRunState, sessionId, lastTurnStatus);
      });
    });
  }, []);

  const deferredSessionSearch = useDeferredValue(sessionSearch);
  const normalizedSessionSearch = deferredSessionSearch.trim().toLowerCase();
  const pinnedSessions = useUIStateStore((s) => s.pinnedSessions);
  const collapsedGroups = useMemo(() => new Set(collapsedSessionGroups), [collapsedSessionGroups]);

  /**
   * 取消置顶后**立刻**把那条会话从「置顶补齐」集合里摘掉。
   *
   * 补齐集合里的会话本就不在第一页（更早的历史会话），如果不摘，用户取消置顶后它仍会
   * 留在列表里，直到下一次 `fetchSessions` 才消失——那正好是「取消置顶没生效」的观感。
   * 注意这里只剪「不再置顶」的，**不做**反向补齐：新增置顶由下一次刷新（或下一次挂载）
   * 负责，避免在渲染链路里发请求。
   */
  useEffect(() => {
    const pinnedIdSet = new Set(pinnedSessions);
    setPinnedExtraSessions((previous) => {
      const next = previous.filter((session) => pinnedIdSet.has(session.id));
      return next.length === previous.length ? previous : next;
    });
  }, [pinnedSessions]);

  /**
   * 显示层状态按**子树**聚合（见 `utils/session/session-subtree-state.ts`）。
   *
   * `sessions.state_status` 只描述会话自己的回合：子代理在网关侧独立跑一轮，父会话那一轮
   * 早已落库成 `idle`，于是侧栏出现「子代理还在跑、父会话显示已停止」，用户只能切进去
   * （attach 后重新 publish running）才看得到真实状态。用户眼里父会话那一行代表的是
   * **整棵子代理树**，所以显示值必须含后代。
   *
   * 三条口径：
   * - 放在这一层（`useSessions` 的出口）而不是各页面：侧栏树、顶栏标签、首页、会话管理页
   *   全都从会话列表派生，逐处聚合必漏，且容易出现「侧栏活跃、顶栏已停」的自相矛盾；
   * - 必须在 `applyRunStateOverrides` **之后**：本地流事件给出的 running 也要能向上聚合
   *   （否则子代理起跑要等下一拍快照才让父行变活跃）；
   * - 只改 `state_status` 一个字段，且值未变时保留原对象引用——排序与最近活跃窗口判据
   *   取的仍是各自的 `updated_at`，不受影响；`SessionCard` 等 memo 组件也不会白重渲染。
   */
  // 第一页（权威快照）+ 置顶补齐 + 用户手动加载的历史页。优先级即合并顺序：
  // 同一 id 出现在多处时取靠前那份（它带最新的 state_status / updated_at）。
  //
  // 合并之后过一遍**主会话范围过滤**：父会话不在已加载集合里的子代理会话不能作为
  // 主会话行出现（见 `session-list-scope.ts`）。必须放在合并之后——「父在第一页、
  // 子在续页」是最常见的形态，按页过滤会把正常的子代理会话误删。
  const mergedSessions = useMemo(
    () =>
      scopeSessionsToMainHistory(
        mergeSessionPages(mergeSessionPages(sessions, pinnedExtraSessions), extraSessions),
      ),
    [extraSessions, pinnedExtraSessions, sessions],
  );

  const displaySessions = useMemo(
    () => applySessionDisplayStates(mergedSessions, buildSessionDisplayStateMap(mergedSessions)),
    [mergedSessions],
  );

  const workspaceCollections = useMemo(
    () => buildWorkspaceSessionCollections(displaySessions, savedWorkspaces, pinnedSessions),
    [savedWorkspaces, displaySessions, pinnedSessions],
  );

  const groupedSessionTrees = useMemo(
    () =>
      filterSessionTreeGroupsByQuery(
        workspaceCollections.treeGroups,
        normalizedSessionSearch,
      ).filter((group) => group.sessions.length > 0),
    [normalizedSessionSearch, workspaceCollections.treeGroups],
  );

  return {
    // 对外一律给**聚合后**的列表：侧栏树、顶栏标签、首页都从这里取 `state_status`，
    // 直接给原始快照就会出现「子代理还在跑、父会话显示已停止」（见 displaySessions 注释）。
    sessions: displaySessions,
    filteredSessions: displaySessions,
    /**
     * **列表级**是否还有更早的会话（`loadMoreSessions()` 不传 scope 时会再取一页）。
     *
     * 只有手机端会话面板底部那个「整份列表」按钮用它；侧栏 / 管理页的分组按钮一律用
     * `hasMoreSessionsFor(scope)`——分组底部点一下必须只拉这个工作区（见 `SessionLoadMoreScope`）。
     */
    hasMoreSessions: nextSessionListCursor !== null,
    /** 某个工作区分组是否还能「从服务端加载更早的会话」（未探测过 → true）。 */
    hasMoreSessionsFor,
    /** 该分组是否正在续页（分组按钮用它决定要不要转加载态）。 */
    isLoadingMoreSessionsFor,
    /** 是否有续页在飞（串行加载，任何一组加载中其它组都不该被点）。 */
    isLoadingMoreSessions,
    loadMoreSessions,
    groupedSessions: workspaceCollections.groups,
    groupedSessionTrees,
    sessionTreeGroups: workspaceCollections.treeGroups,
    sessionCountByWorkspace: workspaceCollections.sessionCountByWorkspace,
    workspaceSessionIdsByGroupKey: workspaceCollections.sessionIdsByGroupKey,
    isLoadingSessions,
    sessionsError,
    renamingSessionId,
    renameValue,
    setRenameValue,
    hoveredSessionId,
    setHoveredSessionId,
    isDeletingSession,
    collapsedGroups,
    toggleGroupCollapsed,
    sessionSearch,
    setSessionSearch,
    renameInputRef,
    fetchSessions,
    newSession,
    startRename,
    commitRename,
    cancelRename,
    quickDeleteSession,
    quickExportSession,
    exportSessionAsMarkdown,
    exportSessionAsJson,
  };
}

async function hydrateMissingParentSessions(
  sessions: Session[],
  gatewayUrl: string,
  tokenStore: TokenStore,
  parentSessionCache: Map<string, Session>,
  parentSessionInFlight: Map<string, Promise<Session | null>>,
  missingParentSessionExpiry: Map<string, number>,
): Promise<Session[]> {
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  const pendingParentIds: string[] = [];
  const queuedParentIds = new Set<string>();

  const enqueueParentId = (parentSessionId: string | null) => {
    if (
      !parentSessionId ||
      sessionById.has(parentSessionId) ||
      queuedParentIds.has(parentSessionId)
    ) {
      return;
    }

    queuedParentIds.add(parentSessionId);
    pendingParentIds.push(parentSessionId);
  };

  for (const session of sessions) {
    enqueueParentId(extractParentSessionId(session.metadata_json));
  }

  while (pendingParentIds.length > 0) {
    const currentParentBatch = pendingParentIds.splice(0);
    const fetchedParents = await Promise.all(
      currentParentBatch.map(async (parentSessionId) => {
        const missingParentExpiry = missingParentSessionExpiry.get(parentSessionId);
        if (missingParentExpiry && missingParentExpiry > Date.now()) {
          return null;
        }
        if (missingParentExpiry) {
          missingParentSessionExpiry.delete(parentSessionId);
        }

        const cachedParent = parentSessionCache.get(parentSessionId);
        if (cachedParent) {
          return cachedParent;
        }

        const pendingRequest = parentSessionInFlight.get(parentSessionId);
        if (pendingRequest) {
          return pendingRequest;
        }

        const fetchParentRequest = (async () => {
          try {
            const parentSession = await withTokenRefresh(gatewayUrl, tokenStore, (token) =>
              // 只要元数据（`parentSessionId` / `workingDirectory` / `sshConnectionId`）：
              // 不传 `includeMessages: false` 时网关会连全量转录 + 活跃 run event +
              // fileChangesSummary 一起回，而这里只用于沿父链解析，一个字节的正文都不消费。
              createSessionsClient(gatewayUrl).get(token, parentSessionId, {
                includeMessages: false,
              }),
            );
            const blockedParentExpiry = missingParentSessionExpiry.get(parentSessionId);
            if (blockedParentExpiry && blockedParentExpiry > Date.now()) {
              return null;
            }
            const normalizedParentSession = normalizeSessionSummary(parentSession, parentSessionId);
            parentSessionCache.set(normalizedParentSession.id, normalizedParentSession);
            missingParentSessionExpiry.delete(parentSessionId);
            return normalizedParentSession;
          } catch (error) {
            if (error instanceof HttpError && error.status === 401) {
              throw error;
            }

            if (error instanceof HttpError && error.status === 404) {
              missingParentSessionExpiry.set(
                parentSessionId,
                Date.now() + MISSING_PARENT_SESSION_CACHE_TTL_MS,
              );
              return null;
            }

            logger.error('Failed to hydrate parent session:', parentSessionId, error);
            return null;
          } finally {
            parentSessionInFlight.delete(parentSessionId);
          }
        })();
        parentSessionInFlight.set(parentSessionId, fetchParentRequest);
        return fetchParentRequest;
      }),
    );

    for (const parentSession of fetchedParents) {
      if (!parentSession) {
        continue;
      }

      sessionById.set(parentSession.id, parentSession);
      enqueueParentId(extractParentSessionId(parentSession.metadata_json));
    }
  }

  return Array.from(sessionById.values());
}

/**
 * 按 id 补齐「已置顶但不在已加载集合里」的会话。
 *
 * 背景：置顶 id 只存在客户端（`uiState.pinnedSessions`，含跨端显示偏好同步），而列表
 * 数据源是 `GET /sessions` 的第一页（`SESSIONS_LIST_PAGE_LIMIT` 条、按活跃度降序）。
 * 置顶一条更早的会话时它根本不在列表里，`trimSessionRecencyRoots` 的「置顶恒在窗口内」
 * 也就无从生效——现场表现是「置顶了，但侧栏里找不到它，要一直点『加载更早』才可能翻到」。
 *
 * 四条口径：
 * - **并发拉取**（`Promise.all`）：串行会让首屏多出 N 个往返；`PINNED_SESSION_HYDRATE_LIMIT`
 *   封顶，防止被污染的置顶列表打出一串请求；
 * - **进程内缓存**：补齐过的会话留在 `pinnedSessionCache`，周期刷新不会重复请求；
 * - **404 摘置顶 + 记 TTL**：置顶可能指向另一台设备上已删除的会话。确认不存在就把该 id
 *   从 `pinnedSessions` 摘掉（跨端同步），否则每拍刷新都会再补一次 404——负缓存是进程内
 *   ref，组件重挂载即清空，只靠它挡不住；TTL 仅作为摘除失败时的兜底；
 * - **失败只降级、不抛**（401 除外）：置顶补齐是「让已有置顶可见」的增强，不能因为它失败
 *   就把整张列表按在错误态上。
 */
async function hydratePinnedSessions(ctx: {
  pinnedSessionIds: readonly string[];
  loadedSessionIds: ReadonlySet<string>;
  gatewayUrl: string;
  tokenStore: TokenStore;
  pinnedSessionCache: Map<string, Session>;
  pinnedSessionInFlight: Map<string, Promise<Session | null>>;
  missingPinnedSessionExpiry: Map<string, number>;
}): Promise<Session[]> {
  const targets = ctx.pinnedSessionIds
    .filter((sessionId) => !ctx.loadedSessionIds.has(sessionId))
    .slice(0, PINNED_SESSION_HYDRATE_LIMIT);
  if (targets.length === 0) {
    return [];
  }

  const resolved = await Promise.all(
    targets.map((sessionId) => hydratePinnedSession(sessionId, ctx)),
  );
  return resolved.filter((session): session is Session => session !== null);
}

async function hydratePinnedSession(
  sessionId: string,
  ctx: {
    gatewayUrl: string;
    tokenStore: TokenStore;
    pinnedSessionCache: Map<string, Session>;
    pinnedSessionInFlight: Map<string, Promise<Session | null>>;
    missingPinnedSessionExpiry: Map<string, number>;
  },
): Promise<Session | null> {
  const missingExpiry = ctx.missingPinnedSessionExpiry.get(sessionId);
  if (missingExpiry !== undefined) {
    if (missingExpiry > Date.now()) {
      return null;
    }
    ctx.missingPinnedSessionExpiry.delete(sessionId);
  }

  const cached = ctx.pinnedSessionCache.get(sessionId);
  if (cached) {
    return cached;
  }

  const pending = ctx.pinnedSessionInFlight.get(sessionId);
  if (pending) {
    return pending;
  }

  const request = (async (): Promise<Session | null> => {
    try {
      const session = await withTokenRefresh(ctx.gatewayUrl, ctx.tokenStore, (token) =>
        // 只要摘要（标题 / metadata_json / updated_at）：本函数唯一目的是把置顶但
        // 不在第一页的会话补进侧栏。不传 `includeMessages: false` 时网关会回全量转录
        // + 活跃 run event + fileChangesSummary，而 `PINNED_SESSION_HYDRATE_LIMIT`
        // 是并发拉取 —— 20 条置顶就是 20 个全量转录请求，首屏最大的一笔开销。
        createSessionsClient(ctx.gatewayUrl).get(token, sessionId, { includeMessages: false }),
      );
      const normalized = normalizeSessionSummary(session, sessionId);
      ctx.pinnedSessionCache.set(normalized.id, normalized);
      ctx.missingPinnedSessionExpiry.delete(sessionId);
      return normalized;
    } catch (error) {
      // 401 必须冒泡：它表示会话已失效，调用方要清登录态。
      if (error instanceof HttpError && error.status === 401) {
        throw error;
      }
      if (error instanceof HttpError && error.status === 404) {
        // 404 = 这个 id 在服务端已经不存在（通常是另一台设备上删掉的会话）。只记 TTL
        // 挡不住重复请求：负缓存是进程内 ref，组件重挂载（移动端切面板 / 路由缓存淘汰）
        // 就清空，于是每拍刷新都会再补一次 404——线上实测单个 id 76 分钟打了 788 次。
        // 置顶是跨端同步的用户意图，这里直接摘掉，下一拍刷新就不会再把它当补齐目标。
        // TTL 仅作兜底（摘除失败 / id 已不在置顶里时仍然抑制请求）。
        const uiState = useUIStateStore.getState();
        if (uiState.pinnedSessions.includes(sessionId)) {
          uiState.setPinnedSessions(uiState.pinnedSessions.filter((id) => id !== sessionId));
        }
        ctx.missingPinnedSessionExpiry.set(
          sessionId,
          Date.now() + MISSING_PINNED_SESSION_CACHE_TTL_MS,
        );
        return null;
      }
      logger.warn('Failed to hydrate pinned session:', sessionId, error);
      return null;
    } finally {
      ctx.pinnedSessionInFlight.delete(sessionId);
    }
  })();

  ctx.pinnedSessionInFlight.set(sessionId, request);
  return request;
}

/**
 * 合并「置顶补齐」集合：新结果优先，仍置顶的旧结果保留（网络抖动不该让已显示的置顶行消失）。
 *
 * 无变化时返回原数组引用：`mergedSessions` 的 `useMemo` 与下游 memo 行组件靠引用相等
 * bail out，每次造新数组等于整列无条件重渲染。
 */
function mergePinnedExtraSessions(
  previous: Session[],
  resolved: readonly Session[],
  pinnedSessionIds: readonly string[],
): Session[] {
  const pinnedIdSet = new Set(pinnedSessionIds);
  const next = mergeSessionPages(resolved, previous).filter((session) =>
    pinnedIdSet.has(session.id),
  );
  if (
    next.length === previous.length &&
    next.every((session, index) => session === previous[index])
  ) {
    return previous;
  }
  return next;
}

function normalizeSessionSummary(
  session: Partial<Session> & {
    id: string;
    metadata_json?: string;
    title?: string | null;
    updatedAt?: number;
  },
  fallbackId: string,
): Session {
  const updatedAt =
    typeof session.updated_at === 'string'
      ? session.updated_at
      : typeof session.updatedAt === 'number'
        ? new Date(session.updatedAt).toISOString()
        : new Date(0).toISOString();

  return {
    id: session.id || fallbackId,
    state_status: session.state_status,
    ...(session.last_turn_status != null ? { last_turn_status: session.last_turn_status } : {}),
    title: session.title ?? null,
    metadata_json: session.metadata_json,
    updated_at: updatedAt,
    ...(session.team_parent_session_id != null
      ? { team_parent_session_id: session.team_parent_session_id }
      : {}),
    ...(session.role_layer != null ? { role_layer: session.role_layer } : {}),
  };
}

/**
 * 把「本地刚刚创建成功」的会话摘要并入列表，让他立即出现在侧栏。
 *
 * 只在本地还没有这条时插入（已存在则保持服务端数据，避免把刚回的标题 / 状态
 * 覆盖回本地值）。`updated_at` 缺省取本地此刻的 UTC ISO，与服务端 `datetime('now')`
 * 落库的时间同语义，保证它在「按最近更新排序」里排首位。
 *
 * 工作区路径过滤（`sessionListPathFilterEnabled`）开启时这里不做二次判定：
 * 新建会话的工作区是从当前视图继承的（见 `resolveNewSessionWorkspace`），
 * 在本地重现一套包含 descendants / ssh 维度的过滤只会把语义分叉成两份；
 * 紧接着的权威刷新会把它收敛到正确结果。
 */
function mergeCreatedSession(
  previous: Session[],
  created: SessionCreatedSummary,
  runStateOverrides: Map<string, SessionRunState>,
): Session[] {
  if (previous.some((session) => session.id === created.id)) {
    return previous;
  }

  const createdSession: Session = {
    id: created.id,
    title: created.title ?? null,
    updated_at: created.updated_at ?? new Date().toISOString(),
    state_status: created.state_status ?? 'idle',
    ...(created.metadata_json ? { metadata_json: created.metadata_json } : {}),
  };

  return applyRunStateOverrides([createdSession, ...previous], runStateOverrides);
}

/**
 * 列表等值判断：轮询返回完全相同的数据时保留旧数组引用，
 * 避免每拍都产生新引用触发侧栏无谓重渲染。
 */
function isSessionListSemanticallyEqual(
  previous: readonly Session[],
  next: readonly Session[],
): boolean {
  if (previous.length !== next.length) {
    return false;
  }
  for (let index = 0; index < next.length; index += 1) {
    const left = previous[index];
    const right = next[index];
    if (!left || !right) {
      return false;
    }
    if (
      left.id !== right.id ||
      left.state_status !== right.state_status ||
      left.last_turn_status !== right.last_turn_status ||
      left.title !== right.title ||
      left.updated_at !== right.updated_at ||
      left.metadata_json !== right.metadata_json ||
      left.team_parent_session_id !== right.team_parent_session_id ||
      left.role_layer !== right.role_layer
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 判断一个会话是否属于 team 会话。
 *
 * Team 会话通过以下任一标识识别：
 * 1. metadata_json 中包含 teamWorkspaceId 字段（reception 根会话）
 * 2. team_parent_session_id 列有值（pm1/pm2/executor/reviewer 子会话）
 * 3. role_layer 列有值（所有 team 层级会话）
 *
 * 仅检查 metadata_json 中的 teamWorkspaceId 是不够的——某些 team 子会话
 * 通过 team_parent_session_id 列关联到 team，而非 metadata_json。
 */
function isTeamSession(session: Session): boolean {
  return (
    hasTeamWorkspace(session.metadata_json) ||
    session.team_parent_session_id != null ||
    session.role_layer != null
  );
}
