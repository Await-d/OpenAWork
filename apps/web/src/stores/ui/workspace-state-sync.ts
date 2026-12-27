/**
 * 工作台现场（打开记录 + 面板布局）的跨设备同步。
 *
 * 背景：本地 `localStorage` 只在「同一台机器 + 同一个存储目录」里可靠。换设备、清缓存、
 * 桌面端 WebView 数据目录变化都会让「上次打开的预览页面 / 文件 / 面板布局」消失。
 * 这里把整份现场推到网关 `user_settings`（`/settings/workspace-state`），启动时再拉回来。
 *
 * 同步范围：
 * - UI store 的持久化载荷（预览地址、编辑器打开的文件、面板开关 / 宽度、标题栏标签…）；
 * - 内置浏览器书签；
 * - **按工作区**的浏览器标签与历史（服务端不再只有一份全局记录）。
 *
 * 冲突策略（刻意简单、可预期）：
 * 1. 启动时 GET；服务端有快照且本会话没有未推成功的改动 → 以服务端为准回灌
 *    （换设备 / 清缓存后「接着上次继续」正是这条路径）；
 * 2. 服务端无记录 / 上次推送失败 / 本会话有未推改动 → 以本地为准推上去；
 * 3. 之后任何本地改动都进入 800ms 去抖推送，内容未变则不发请求。
 *
 * 副作用收敛：回灌期间置 `applyingRemote`，让 store 订阅与浏览器现场事件都不再触发
 * 推送（否则刚拉下来的状态会被立刻原样推回去，甚至形成循环）。
 */
import { useEffect } from 'react';
import { createSettingsClient } from '@openAwork/web-client';
import type { SettingsWorkspaceStatePayload } from '@openAwork/web-client';
import {
  TEAM_STATE_APPLIED_EVENT,
  TEAM_STATE_CHANGED_EVENT,
  notifyTeamStateApplied,
} from '../../utils/team/team-state-events.js';

import { useAuthStore } from '../auth/auth.js';
import {
  BROWSER_STATE_CHANGED_EVENT,
  STORAGE_KEY_PREFIX,
  loadBookmarks,
  loadPersistedState,
  persistState,
  saveBookmarks,
  type BrowserTab,
} from '../../components/chat/misc/browser/browser-storage.js';
import {
  applyPersistedUiStateSnapshot,
  readPersistedUiStateSnapshot,
  useUIStateStore,
} from './uiState.js';

/** 同步元信息：记在本地，用于「上次推送失败 → 下次本地优先自愈」。 */
const SYNC_META_KEY = 'openAwork-workspace-state-sync';
/** 推送去抖：连续拖拽面板 / 连开标签时合并成一次 PUT。 */
export const WORKSPACE_STATE_PUSH_DEBOUNCE_MS = 800;
/** 快照结构版本（服务端只透传，客户端用于兼容）。 */
const SNAPSHOT_VERSION = 1;
/** 与服务端 `WORKSPACE_STATE_MAX_WORKSPACES` 对齐。 */
const MAX_WORKSPACES = 50;

interface SyncScope {
  gatewayUrl: string;
  email: string;
}

interface SyncMeta {
  ownerEmail?: string;
  pendingPush?: boolean;
  /**
   * 本机是否**读到过**该账号的远端快照（或确认它没有记录）。
   *
   * 与显示偏好通道（`display-preferences-sync`）的 `aligned` 同一语义：它回答的是
   * 「本机这份现场可信吗」。新设备 / 清过缓存 / 换过 WebView 数据目录的机器上，
   * 本地现场是空的，它不承载任何用户意图——此时若跳过 GET 直接推，等于把另一台
   * 设备的标签页 / 面板布局 / 书签整片清空。
   *
   * 跨重启保留：一台「从没成功读到过远端快照」的机器不会因为重启一次就变成可信。
   */
  aligned?: boolean;
}

let currentScope: SyncScope | null = null;
/**
 * 注意：这里**刻意没有**模块级的 access token。
 *
 * 本模块的 bootstrap effect 不随令牌轮换重跑（见 `useWorkspaceStateSyncBootstrap`），
 * 任何模块级缓存的令牌都会在 ~13 分钟后过期：拿它发 PUT 必然 401，还会被计入
 * 「推送失败 → pendingPush」自愈路径，反过来污染同步元信息。因此每次请求都在
 * `pushNow` 里从 auth store 现取**当次**令牌，`bootstrapRemoteSync` 则直接用入参。
 */
let remoteReady = false;
let applyingRemote = false;
/**
 * 本会话内存在尚未成功推送的本地改动。
 *
 * 不能只看「GET 在途期间有没有变化」：`bootstrapRemoteSync` 可能在本地改动
 * 已发生之后才被再次调用（例如重新登录、`retry()` 触发），若只比较「在途窗口内
 * 的差异」就会漏判，直接回灌远端会把用户刚做的操作回滚掉。
 */
let localDirty = false;
let lastPushed = '';
/**
 * 本地现场的改动代次：`schedulePush` 每被触发一次就 +1。
 *
 * 用途是回答「这次推送在途期间现场又变了吗」—— 原先的写法在推送成功后重新
 * `buildSnapshot()` + `JSON.stringify` 再比一次，而 `buildSnapshot` 会枚举整个
 * localStorage 并对每个工作区的标签逐个 `JSON.parse`。推送是高频动作（拖面板、
 * 切标签、开文件都会触发），这份重复开销落在主线程上。代次比较是 O(1) 的等价判据：
 * 只要订阅路径（store + `BROWSER_STATE_CHANGED_EVENT`）任一触发过，代次就不同。
 */
let localRevision = 0;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pushSeq = 0;
/**
 * 推送串行队列。
 *
 * 去抖计时器、pagehide 补推、bootstrap 决策三条路径都可能在同一时刻发起 PUT；
 * 并发时后发的旧载荷可能覆盖先发的新载荷（服务端只做整体替换）。串行化后
 * 「最后写入」一定是最新内容。
 */
let pushQueue: Promise<void> = Promise.resolve();
/**
 * scope 代次：登出 / 切换账号时自增。
 *
 * 队列里可能还压着上一个账号的推送；等它执行时 `currentScope` 已经指向新账号，
 * 若不校验代次，就会把旧账号的本地现场写到新账号的服务端记录上。
 */
let scopeGeneration = 0;

function readMeta(): SyncMeta {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(SYNC_META_KEY);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record['ownerEmail'] === 'string' ? { ownerEmail: record['ownerEmail'] } : {}),
      ...(typeof record['pendingPush'] === 'boolean' ? { pendingPush: record['pendingPush'] } : {}),
      ...(typeof record['aligned'] === 'boolean' ? { aligned: record['aligned'] } : {}),
    };
  } catch {
    return {};
  }
}

function writeMeta(meta: SyncMeta): void {
  if (typeof window === 'undefined') return;
  try {
    // **合并**而不是整体替换：调用点只关心自己改的那个字段（pendingPush / aligned），
    // 整体替换会让「只改 pendingPush」的写入顺手抹掉 aligned，把已对齐的机器降级成
    // 「不可信」，于是下次启动白跑一次 GET（或反过来，让未对齐的机器看起来可信）。
    window.localStorage.setItem(SYNC_META_KEY, JSON.stringify({ ...readMeta(), ...meta }));
  } catch {
    // 元信息写不进去只影响自愈策略，不阻塞同步本身。
  }
}

/**
 * 收集所有工作区的浏览器现场。
 *
 * 标签页没有独立 store，唯一真相是 localStorage；同步模块直接按统一前缀枚举，
 * 避免再为「当前打开了哪些工作区」维护一份会漂移的索引。
 */
export function collectBrowserTabsByWorkspace(): SettingsWorkspaceStatePayload['browserTabsByWorkspace'] {
  const result: SettingsWorkspaceStatePayload['browserTabsByWorkspace'] = {};
  if (typeof window === 'undefined') return result;
  const prefix = `${STORAGE_KEY_PREFIX}:`;
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key === null || !key.startsWith(prefix)) continue;
      const scope = key.slice(prefix.length);
      const persisted = loadPersistedState(scope);
      if (persisted === null) continue;
      result[scope] = { tabs: persisted.tabs, activeTabId: persisted.activeTabId };
      if (Object.keys(result).length >= MAX_WORKSPACES) break;
    }
  } catch {
    return result;
  }
  return result;
}

/** 把服务端的工作区现场写回本地快照（只写服务端给出的工作区，不删本地多出来的）。 */
function applyBrowserTabsByWorkspace(
  workspaces: SettingsWorkspaceStatePayload['browserTabsByWorkspace'],
): void {
  for (const [scope, snapshot] of Object.entries(workspaces)) {
    persistState(scope, snapshot.tabs as BrowserTab[], snapshot.activeTabId);
  }
}

/**
 * 团队页本地现场键（`teamV2.*`）的同步范围。
 *
 * 与 chat 的 uiState 现场对齐：团队页把「打开了什么 / 面板与抽屉的打开状态 /
 * 每会话的视图记忆 / 画布与 3D 停靠布局」也记到后台，换端 / 刷新后可恢复。
 *
 * 刻意排除：
 * - `teamV2.inboundComposer.enabled` 是调试开关，不是现场；
 * - `teamV2.paused` 是运行时暂停标记，跨端同步会把另一端也按在暂停态。
 */
const TEAM_STATE_EXACT_KEYS = new Set<string>([
  'teamV2.sessionViewState',
  'teamV2.leftSidebar.collapsed',
  'teamV2.leftSidebar.width',
  'teamV2.office3d.chatOpen',
  'teamV2.office3d.chatWidth',
  'teamV2.workflowCanvas.chatOpen',
  'teamV2.workflowCanvas.chatWidth',
  'teamV2.workflowCanvas.feedHeight',
  'teamV2.workflowCanvas.layout',
  'teamV2.workflowCanvas.view',
]);
const TEAM_STATE_PREFIXES = ['teamV2.cardWall.expanded.'] as const;
const TEAM_STATE_EXCLUDED_KEYS = new Set<string>([
  'teamV2.inboundComposer.enabled',
  'teamV2.paused',
]);

function isTeamStateStorageKey(key: string): boolean {
  if (TEAM_STATE_EXCLUDED_KEYS.has(key)) return false;
  if (TEAM_STATE_EXACT_KEYS.has(key)) return true;
  return TEAM_STATE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** 收集本机团队现场（键排序保证序列化稳定，避免同一内容反复判定为有变化）。 */
export function collectTeamLocalState(): Record<string, string> {
  const result: Record<string, string> = {};
  if (typeof window === 'undefined') return result;
  try {
    const keys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key !== null && isTeamStateStorageKey(key)) keys.push(key);
    }
    keys.sort();
    for (const key of keys) {
      const value = window.localStorage.getItem(key);
      if (value !== null) result[key] = value;
    }
  } catch {
    return result;
  }
  return result;
}

/**
 * 把远端团队现场写回 localStorage。
 *
 * 整体替换语义（与整包快照一致）：先清掉本机所有团队现场键，再写远端给出的条目，
 * 这样远端删掉的键（例如画布高度恢复自动）不会在本机残留。
 */
function applyTeamLocalState(teamState: Record<string, string> | undefined): boolean {
  if (!teamState || typeof window === 'undefined') return false;
  let changed = false;
  try {
    const localKeys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key !== null && isTeamStateStorageKey(key)) localKeys.push(key);
    }
    for (const key of localKeys) {
      if (!Object.prototype.hasOwnProperty.call(teamState, key)) {
        window.localStorage.removeItem(key);
        changed = true;
      }
    }
    for (const [key, value] of Object.entries(teamState)) {
      if (!isTeamStateStorageKey(key) || typeof value !== 'string') continue;
      if (window.localStorage.getItem(key) !== value) {
        window.localStorage.setItem(key, value);
        changed = true;
      }
    }
  } catch {
    return changed;
  }
  return changed;
}

/**
 * 不进「工作台现场」整包快照的字段：语义不是「这一端的现场」。
 *
 * 这份快照是**整包 LWW**（谁最后推谁赢），下面三类键放进去都会出问题：
 *
 * - `pinnedSessions` 是**用户意图**（我要一直看到这几条会话）。放进整包快照后，
 *   另一端的任意一次 UI 变化（切 tab、拖面板宽度、点开文件）都会把整包推上去，
 *   连带把这一端刚置顶的会话覆盖成旧值 —— 现场表现就是「在桌面端置顶，Web 端
 *   加载 / 操作一次之后置顶没了」。它改走显示偏好通道
 *   （`stores/settings/display-preferences-sync.ts`，字段级、只在置顶变化时推送）。
 * - `reviewPanelOpened` 是**这一端**的现场（一端并排看面板、另一端全屏看对话都是
 *   合理的）。跨端覆盖会让用户觉得「面板自己关掉了」，在窄视口下还会叠加成
 *   「点了也打不开」。
 * - `workbenchLayoutMode` 是**跨端偏好**，但它的权威通道是显示偏好
 *   （`buildCurrentPayload` 里带它）。留在整包快照里会变成**两条通道写同一个键**：
 *   回灌工作台现场时 `applyPersistedUiStateSnapshot` → rehydrate 会改掉它，
 *   display 通道的订阅把它当成「用户刚改了布局」→ `schedulePush` 置 `localDirty`。
 *   于是一次正常的启动回灌就能把显示偏好同步推进「本地优先」分支，而新设备的
 *   本地值是出厂默认 —— 它随后会覆盖服务端的置顶与全部偏好。
 * - `leftSidebarOpen` 是**按视口语义**的本端状态：桌面端 true = Rail + Panel 常驻
 *   展开，紧凑视口（≤640）true = 模态抽屉打开。桌面把它推上去后，手机登录回灌会
 *   把「进入紧凑视口自动收起」刚按掉的抽屉重新打开——整页被抽屉盖住，用户看到的
 *   就不是工作台。
 *
 * 上述键仍留在本端 localStorage（`uiState` 的 partialize 照旧保留，刷新后生效），
 * 只是不再出现在 `/settings/workspace-state` 的读写两侧：
 * - 写侧（`buildSnapshot`）：不推送，避免被另一端覆盖；
 * - 读侧（`applySnapshot`）：回灌前剔除，避免**历史快照**里的旧值覆盖本端当前值
 *   （服务端记录是逐版本累积的，旧快照里一定带着这些键）。
 *
 * 回灌走的是 `applyPersistedUiStateSnapshot` → 整体替换 localStorage + rehydrate，
 * 而 `merge` 是 `{...currentState, ...persistedState}`：剔除后 persistedState 里没有
 * 这些键，当前内存值原样保留，正是我们要的语义。
 */
const UI_STATE_KEYS_OUTSIDE_WORKSPACE_SNAPSHOT = [
  'pinnedSessions',
  'pinnedWorkspaces',
  'titlebarTabSortMode',
  'reviewPanelOpened',
  'workbenchLayoutMode',
  // 侧栏开合是**按视口语义**的本端状态：桌面端 true = Rail + Panel 常驻展开，
  // 紧凑视口（≤640）true = 模态抽屉打开。桌面把它推上去后，手机登录回灌会把
  // 刚被「进入紧凑视口自动收起」按掉的抽屉重新打开——整页被抽屉盖住，用户看到的
  // 就不是工作台。它和 reviewPanelOpened 一样属于本端意图，不进整包 LWW 快照。
  'leftSidebarOpen',
] as const;

function stripPerDeviceUiState(state: Record<string, unknown>): Record<string, unknown> {
  let next = state;
  for (const key of UI_STATE_KEYS_OUTSIDE_WORKSPACE_SNAPSHOT) {
    if (!(key in next)) continue;
    // 只在实际命中的那一支才复制，避免每次快照都白拷一份大对象。
    if (next === state) next = { ...state };
    delete next[key];
  }
  return next;
}

function buildSnapshot(): SettingsWorkspaceStatePayload {
  const { state, version } = readPersistedUiStateSnapshot();
  return {
    version: SNAPSHOT_VERSION,
    uiStateVersion: version,
    uiState: stripPerDeviceUiState(state),
    bookmarks: loadBookmarks(),
    browserTabsByWorkspace: collectBrowserTabsByWorkspace(),
    teamState: collectTeamLocalState(),
  };
}

async function applySnapshot(payload: SettingsWorkspaceStatePayload): Promise<void> {
  applyingRemote = true;
  try {
    saveBookmarks(payload.bookmarks);
    applyBrowserTabsByWorkspace(payload.browserTabsByWorkspace);
    applyTeamLocalState(payload.teamState);
    await applyPersistedUiStateSnapshot(
      stripPerDeviceUiState(payload.uiState),
      payload.uiStateVersion,
    );
    if (payload.teamState !== undefined) {
      notifyTeamStateApplied();
    }
  } finally {
    applyingRemote = false;
  }
}

function resetModuleState(): void {
  if (pushTimer !== null) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  remoteReady = false;
  applyingRemote = false;
  localDirty = false;
  lastPushed = '';
  localRevision = 0;
  pushSeq = 0;
  // 让队列里尚未执行的推送失效（它们属于上一个 scope，执行时不能读新账号的状态）。
  scopeGeneration += 1;
}

function schedulePush(): void {
  if (applyingRemote) return;
  if (currentScope === null) return;
  // 首次 GET 完成前的改动可能只是应用启动自身写入的状态，是否算「用户意图」交给
  // bootstrap 的内容对比判定；只有决策完成后的改动才无条件标记 dirty。
  if (remoteReady) localDirty = true;
  localRevision += 1;
  if (pushTimer !== null) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void enqueuePush();
  }, WORKSPACE_STATE_PUSH_DEBOUNCE_MS);
}

/** 把一次推送排进串行队列（无论前一次成功还是失败都继续下一次）。 */
function enqueuePush(): Promise<void> {
  const generation = scopeGeneration;
  const next = pushQueue.then(
    () => pushNow(generation),
    () => pushNow(generation),
  );
  pushQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function pushNow(generation: number): Promise<void> {
  // 排队期间发生了登出 / 换账号：这次推送属于旧 scope，直接丢弃。
  if (generation !== scopeGeneration) return;
  const scope = currentScope;
  // 令牌**现取**：bootstrap 不随令牌轮换重跑，模块级缓存的那份早已过期。
  // scope 仍是同一个账号时，取到的就是该账号的最新令牌。
  const authState = useAuthStore.getState();
  const token = authState.accessToken;
  if (!remoteReady || scope === null || token === null) return;
  // 账号已切换但新 bootstrap 尚未落地：此刻 store 里的令牌属于**新**账号，而
  // `scope` 还指向旧账号。用新令牌往旧 scope 推，轻则 401 污染 pendingPush 标记，
  // 重则把本机现场写进另一个账号的记录。等新 bootstrap 重置 scope 之后再推。
  if (authState.email !== scope.email) return;

  // 先记代次再取快照：之后任何变化都会让它不等，从而把 dirty 留到下一次推送。
  const revisionAtSnapshot = localRevision;
  const payload = buildSnapshot();
  // 动作函数已被 `readPersistedUiStateSnapshot` 剔除；这里比较的是真正会落库的内容。
  const serialized = JSON.stringify(payload);
  if (serialized === lastPushed) {
    // 内容与上次成功推送一致：此前因「非持久化字段变化」而置脏的标记可以清掉了，
    // 否则下一次 bootstrap 会把这条无意义的 dirty 当成「本地有未推改动」而拒绝回灌。
    localDirty = false;
    writeMeta({ ownerEmail: scope.email, pendingPush: false });
    return;
  }

  const requestSeq = pushSeq + 1;
  pushSeq = requestSeq;
  try {
    // 写入响应刻意不回传快照（只有 `updatedAt` / `byteSize`），这里不需要它。
    await createSettingsClient(scope.gatewayUrl).putWorkspaceState(token, payload);
    if (requestSeq !== pushSeq || currentScope !== scope) return;
    lastPushed = serialized;
    // 推送在途期间又改过本地：代次已前进，dirty 要保留到下一次推送成功。
    // （旧实现这里重新 `buildSnapshot()` + 全量序列化再比一次，属于纯重复开销。）
    if (revisionAtSnapshot === localRevision) {
      localDirty = false;
    }
    writeMeta({ ownerEmail: scope.email, pendingPush: false });
  } catch (error) {
    if (requestSeq !== pushSeq || currentScope !== scope) return;
    // 失败后保持 dirty：下次重新 bootstrap 时以本地为准自愈（pendingPush 也会让
    // 下次启动跳过 GET 直接推），不再拿远端旧值覆盖这次没推上去的改动。
    localDirty = true;
    writeMeta({ ownerEmail: scope.email, pendingPush: true });
    console.warn('[workspace-state-sync] 工作台状态推送失败，将在下次变更或启动时重试:', error);
  }
}

function flushPendingPush(): void {
  if (pushTimer !== null) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  void enqueuePush();
}

async function bootstrapRemoteSync(
  ctx: SyncScope & {
    accessToken: string;
    signal: AbortSignal;
  },
): Promise<void> {
  const scopeChanged =
    currentScope === null ||
    currentScope.gatewayUrl !== ctx.gatewayUrl ||
    currentScope.email !== ctx.email;
  if (scopeChanged) {
    resetModuleState();
    currentScope = { gatewayUrl: ctx.gatewayUrl, email: ctx.email };
  }

  const meta = readMeta();
  const ownerMismatch = meta.ownerEmail !== undefined && meta.ownerEmail !== ctx.email;
  // 本机是否读到过该账号的远端快照（或确认它没有记录）。只有为真时，本地现场才
  // 承载「基线 + 用户改动」，才敢在跳过 GET 的情况下直接推。
  const alignedWithRemote = meta.aligned === true && meta.ownerEmail === ctx.email;

  // 上次推送失败：跳过 GET，以本地为准直接推（对齐显示偏好的本地优先自愈语义）。
  //
  // **但只在已对齐时才可以跳过 GET**：一台从没读到过远端快照的设备（新设备 /
  // 清过缓存 / 换过 WebView 数据目录）本地现场是空的，跳过 GET 直接推等于把另一台
  // 设备的标签页 / 面板布局 / 书签整片清空——而它只是「这台机器还不知道远端有什么」。
  if (meta.pendingPush === true && meta.ownerEmail === ctx.email && alignedWithRemote) {
    remoteReady = true;
    await enqueuePush();
    return;
  }

  try {
    const result = await createSettingsClient(ctx.gatewayUrl).getWorkspaceState(ctx.accessToken, {
      signal: ctx.signal,
    });
    if (ctx.signal.aborted) return;
    remoteReady = true;

    if (result.state !== null) {
      // 本会话已有未推成功的本地改动（例如上一次推送失败后重新 bootstrap）：
      // 以本地为准推上去，不用远端把用户刚做的操作回滚掉。
      //
      // 已经读到远端记录 → 本机自此掌握基线，标记对齐（后续的「本地优先」才可信）。
      if (localDirty) {
        writeMeta({ ownerEmail: ctx.email, aligned: true });
        await enqueuePush();
        return;
      }
      // 内容已经一致（常见于 token 刷新重跑 bootstrap）：不必整棵 UI 重新水合。
      if (JSON.stringify(result.state) === JSON.stringify(buildSnapshot())) {
        lastPushed = JSON.stringify(result.state);
        writeMeta({ ownerEmail: ctx.email, pendingPush: false, aligned: true });
        return;
      }
      await applySnapshot(result.state);
      // 刚回灌的内容不回推：否则每次启动都会白打一次 PUT。
      lastPushed = JSON.stringify(buildSnapshot());
      writeMeta({ ownerEmail: ctx.email, pendingPush: false, aligned: true });
      return;
    }

    // 服务端无记录：首次迁移，把本机现场作为种子推上去。
    // 账号刚切换时本机可能是上一个账号的现场，不能推给新账号。
    if (ownerMismatch) {
      // 本机现场属于另一个账号：不推，但「服务端没有这个账号的记录」已是确定事实。
      writeMeta({ ownerEmail: ctx.email, pendingPush: false, aligned: true });
      return;
    }
    // 服务端确实没有记录 → 本机就是唯一来源，种子可以推上去，且此后本机算对齐。
    writeMeta({ ownerEmail: ctx.email, aligned: true });
    await enqueuePush();
  } catch (error) {
    if (ctx.signal.aborted) return;
    // 拉取失败时同步方向未知：不覆盖远端。
    //
    // **只在确实有本地改动时**才标记 pendingPush。旧实现无条件标记，代价是：新设备
    // 首次登录只要网关抖一下，下次启动就跳过 GET、拿本机的空现场把远端覆盖成空——
    // 用户什么都没做，标签页 / 面板布局 / 书签全没了。没有本地改动时清掉标记，
    // 下次启动重新 GET（远端仍是权威）。
    if (ownerMismatch) {
      writeMeta({ ownerEmail: ctx.email, pendingPush: false, aligned: false });
    } else if (localDirty) {
      writeMeta({ ownerEmail: ctx.email, pendingPush: true });
    } else {
      writeMeta({ ownerEmail: ctx.email, pendingPush: false });
    }
    console.warn('[workspace-state-sync] 读取工作台状态失败，本次以本地为准:', error);
  }
}

/**
 * 挂到 App 顶层（与显示偏好同步同一时机：认证与桌面网关都就绪后）。
 *
 * **依赖里放的是「有没有令牌」而不是令牌本身**：token 轮换不该重做一次
 * 「读远端工作台快照并回灌」——回灌会重写标签页、面板开关与布局，用户什么都没做
 * 却看到界面被重建。令牌在 effect 内部现取即可，语义与原来一致。
 */
export function useWorkspaceStateSyncBootstrap(enabled: boolean): void {
  const email = useAuthStore((state) => state.email);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const hasAccessToken = useAuthStore((state) => state.accessToken !== null);

  useEffect(() => {
    if (!enabled) return;
    if (!hasAccessToken || !email || !gatewayUrl) {
      resetModuleState();
      currentScope = null;
      return;
    }
    // 现取：effect 只在「是否已登录」翻转时重跑，令牌本身可能已经轮换过。
    const token = useAuthStore.getState().accessToken;
    if (!token) {
      return;
    }
    const controller = new AbortController();
    void bootstrapRemoteSync({ accessToken: token, email, gatewayUrl, signal: controller.signal });
    return () => controller.abort();
  }, [email, enabled, gatewayUrl, hasAccessToken]);
}

// ── 订阅：任何本地现场变化都进入去抖推送 ────────────────────────────

useUIStateStore.subscribe(() => {
  schedulePush();
});

if (typeof window !== 'undefined') {
  window.addEventListener(BROWSER_STATE_CHANGED_EVENT, () => {
    schedulePush();
  });
  window.addEventListener(TEAM_STATE_CHANGED_EVENT, () => {
    schedulePush();
  });
  window.addEventListener('pagehide', flushPendingPush);
  window.addEventListener('beforeunload', flushPendingPush);
}
