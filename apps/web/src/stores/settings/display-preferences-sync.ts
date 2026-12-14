import { useEffect } from 'react';
import { create } from 'zustand';
import type { DialogueMode } from '@openAwork/shared';
import { isFileIconThemeId } from '@openAwork/shared-ui';
import { createSettingsClient } from '@openAwork/web-client';
import { useAuthStore } from '../auth/auth.js';
import {
  useUIStateStore,
  type TitlebarTabSortMode,
  type WorkbenchLayoutMode,
} from '../ui/uiState.js';
import {
  BOOLEAN_DISPLAY_PREFERENCE_KEYS,
  CHAT_COLUMN_WIDTH_MAX_PX,
  CHAT_COLUMN_WIDTH_MIN_PX,
  CHAT_COLUMN_WIDTH_MODES,
  EXECUTION_TRACE_DISPLAY_MODES,
  FACTORY_THEME_MODE,
  FACTORY_THEME_STYLE,
  pickDisplayPreferenceValues,
  TOOL_EXPAND_CATEGORY_LABELS,
  useDisplayPreferencesStore,
  type ChatColumnWidth,
  type DisplayPreferenceValues,
  type MessageLayoutMode,
  type MetaLineScope,
  type ToolExpandCategory,
  type ToolExpandOverrides,
} from './display-preferences.js';
import { isValidMode, isValidStyle } from './theme-storage.js';

/**
 * 显示偏好的远端同步（网关 `user_display_preferences_v1`）。
 *
 * 设计（与 `use-buddy-voice-preferences` / `current-user-profile` 同一套语义）：
 * - localStorage 仍是本地即时缓存；远端是权威，负责跨设备 / 换 origin 恢复；
 * - 变更 → 500ms 防抖 + 串行队列 + 序号守卫；载荷范围见下一条；
 * - 启动：有 `pendingPush` 标记 → 本地优先推上去；否则 GET——有记录以服务端为准，
 *   无记录把本机设置作为种子推上去；GET 失败保留本地并提示，下次启动重试；
 * - 失败自愈：PUT 失败写 `pendingPush` + 脏键名，下次编辑或下次启动只补推这些键；
 * - 冲突（多端 / 多标签页）按**字段** last-write-wins（不是整包）。
 *
 * **推送只携带用户意图**：`flushPush` 的载荷由 `appliedRemoteBaseline` 决定——
 * 已应用远端基线时推全量（= 远端原值 + 用户改动，安全），否则只推 `dirtyKeys`
 * 这一批「用户真改过」的键。没有这条，一台 localStorage 为空的机器（新设备 /
 * 清过缓存 / 换过 origin）一次推送就能把账号下所有真实配置覆盖成出厂默认。
 *
 * 同步方向由「订阅」触发而不是改 store 的 setter：订阅同时覆盖 `setState` 旁路，
 * 也避免 `display-preferences.ts` 反向 import 本模块形成循环依赖。
 */

const SYNC_META_STORAGE_KEY = 'openAwork-display-preferences-sync';
const REMOTE_SAVE_DEBOUNCE_MS = 500;

const MESSAGE_LAYOUT_MODES = ['unified', 'split'] as const satisfies readonly MessageLayoutMode[];
const META_LINE_SCOPES = ['latest', 'all'] as const satisfies readonly MetaLineScope[];
const DIALOGUE_MODES = [
  'clarify',
  'coding',
  'programmer',
] as const satisfies readonly DialogueMode[];
const WORKBENCH_LAYOUT_MODES = [
  'classic',
  'fusion',
] as const satisfies readonly WorkbenchLayoutMode[];

const TOOL_EXPAND_CATEGORIES = Object.keys(TOOL_EXPAND_CATEGORY_LABELS) as ToolExpandCategory[];
const TITLEBAR_TAB_SORT_MODES = [
  'manual',
  'recency',
] as const satisfies readonly TitlebarTabSortMode[];

export type DisplayPreferencesSyncStatus = 'local' | 'pending' | 'loading' | 'synced' | 'error';

interface DisplayPreferencesSyncState {
  status: DisplayPreferencesSyncStatus;
  errorMessage: string | null;
  lastSyncedAt: string | null;
  retry: () => void;
}

export const useDisplayPreferencesSyncStore = create<DisplayPreferencesSyncState>()(() => ({
  status: 'local',
  errorMessage: null,
  lastSyncedAt: null,
  retry: () => {
    void bootstrapRemoteSyncFromAuth().catch((error: unknown) => {
      console.warn('[display-sync] 重试同步失败', error);
    });
  },
}));

interface DisplayPreferencesSyncMeta {
  ownerEmail?: string;
  pendingPush?: boolean;
  lastSyncedAt?: string;
  /** 本账号是否已完成「历史被剥字段」的一次性补推（成功后写入）。 */
  legacyBackfilled?: boolean;
  /**
   * 本机是否**曾经**与该账号的服务端记录对齐过（GET 成功或 PUT 成功）。
   *
   * 这个标记回答的是一个和 `pendingPush` 完全不同的问题：「本机这份值可信吗」。
   * 新设备 / 清过缓存 / 换过 origin 的机器上，localStorage 里的显示偏好与置顶全是
   * **出厂默认值**，它们不承载任何用户意图。此时若把本地值当成「用户改动」推上去，
   * 就是把另一台设备的设置与置顶整片抹掉（见 `flushPush` 的 `pinnedSessions` 守卫）。
   */
  aligned?: boolean;
  /**
   * 本账号是否已完成「服务端记录缺 `pinnedSessions`」的一次性补推（成功后写入）。
   *
   * 与 `legacyBackfilled` 分开记：那个标记覆盖的是 `LEGACY_PRUNED_FIELDS`，
   * 一旦置位就不会再补别的键；置顶是后加的字段，共用标记会让它永远补不上。
   */
  pinnedBackfilled?: boolean;
  /**
   * 用户是否**在这台设备上显式改过置顶**（`togglePinSession` / `setPinnedSessions`）。
   *
   * 这是「本机置顶能不能当权威推上去」的第二个判据：`aligned` 回答「本机读到过远端
   * 记录吗」，它回答「本机这条置顶是用户的意思吗」。两者都为假时本机置顶只是出厂
   * 默认的空数组，推上去等于删掉另一台设备的置顶。跨重启保留——用户离线置顶后
   * 重启，那次改动仍然是他的意图。
   */
  pinnedDirty?: boolean;
  /**
   * 用户是否在这台设备上显式改过**置顶工作区**。
   *
   * 与 pinnedDirty 完全同构、但必须独立记录：两者是不同的用户意图，
   * 共用一个标记会让「只改过会话置顶」的设备在未对齐时把远端的工作区置顶清空。
   */
  pinnedWorkspacesDirty?: boolean;
  /**
   * 自上次成功同步以来，用户在这台设备上**真正改过**的字段名（字段级脏标记）。
   *
   * 这是「推送只能携带用户意图」这条不变量唯一的数据来源。没有它，`flushPush`
   * 只能整包推本机全部字段——而本机在一台新设备 / 清过缓存的机器上就是出厂默认值，
   * 一次推送就把另一台设备的真实配置整片覆盖成默认（现场：`user_display_preferences_v1`
   * 只剩默认值，所有端打开都是默认）。
   *
   * 语义要点：
   * - **只记变化过的字段**，不是「全部字段」；
   * - 跨重启保留（防抖窗口内关页面时改动仍在待推队列里）；
   * - 成功推送后按「本次推了哪些键」精确清除，不能整片清空（推送在途期间的新改动要留住）；
   * - 缺失 / 非法值一律按「没有可推字段」处理——宁可不推，也不用默认值覆盖远端。
   */
  dirtyKeys?: string[];
}

interface BootstrapContext {
  accessToken: string;
  email: string;
  gatewayUrl: string;
  signal?: AbortSignal;
}

interface SyncScope {
  gatewayUrl: string;
  email: string;
}

/** 模块级同步状态（组件生命周期之外，随 scope 重置）。 */
let currentScope: SyncScope | null = null;
/** 已与远端对齐的载荷快照；null = 未知（任何推送都会照发）。 */
let lastKnownRemoteSnapshot: string | null = null;
/** 本次 scope 的同步方向是否已确定（GET 成功 / pendingPush 直推 / 种子 / 重置）。 */
let remoteSyncReady = false;
/**
 * 本机是否已与该账号的服务端记录对齐过（决定本地值能不能当权威推上去）。
 *
 * 初值来自 `readSyncMeta().aligned`，所以跨重启也成立：一台「从没成功读到过远端记录」
 * 的机器不会因为重启一次就把默认值当成用户意图。
 */
let alignedWithRemote = false;
/**
 * 本机置顶是否来自用户的显式操作（决定它能不能在「未对齐」时也作为权威推上去）。
 *
 * 与 `alignedWithRemote` 是两个正交的判据：一台新设备可能「没对齐但有用户改动」
 * （离线时置顶了几条会话），也可能「已对齐但没有改动」。
 */
let pinnedDirty = false;
/** 本机置顶工作区是否来自用户显式操作（与 pinnedDirty 同构，独立记录）。 */
let pinnedWorkspacesDirty = false;
/** 用户本地是否有未推送的改动。 */
let localDirty = false;
/**
 * 待推送的字段名集合（跨重启由 sync meta 恢复）。
 *
 * `flushPush` 只推这里的键，因此「本机某字段是出厂默认值」永远不会被当成
 * 用户意图推上去——除非用户真的改过它。这是把「整包 LWW」收窄成「字段级合并」的
 * 关键：服务端 `userDisplayPreferencesUpdateSchema` 本来就是 `.partial()` + 读旧合并。
 */
let dirtyKeys = new Set<string>();
/**
 * 本次会话内是否已把远端记录应用到本机（或确认服务端无记录、本机就是唯一来源）。
 *
 * 只有为 `true` 时「全量推送」才是安全的：此时本机每个字段要么来自远端基线、要么是
 * 用户改过的值，整包推回去等价于「远端原值 + 用户改动」。为 `false` 时本机可能整片停在
 * 出厂默认值（新设备 / 清过缓存 / GET 还没回来 / 跳过了 GET 走 pendingPush 直推），
 * 整包推就是把另一台设备的真实配置覆盖成默认——因此那种情况只推 `dirtyKeys`。
 *
 * 跨重启不保留（内存变量）：重启后本机是否已对齐基线无从判断，一律按「未对齐」处理，
 * 宁可只推用户改过的字段，也不拿默认值覆盖远端。
 */
let appliedRemoteBaseline = false;
/** 正在应用远端值期间为 true，抑制订阅触发的回推。 */
let isApplyingRemote = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let saveQueue: Promise<void> = Promise.resolve();
let saveSeq = 0;

function readSyncMeta(): DisplayPreferencesSyncMeta {
  try {
    const raw = localStorage.getItem(SYNC_META_STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const record = parsed as Record<string, unknown>;
    const meta: DisplayPreferencesSyncMeta = {};
    if (typeof record['ownerEmail'] === 'string') meta.ownerEmail = record['ownerEmail'];
    if (typeof record['pendingPush'] === 'boolean') meta.pendingPush = record['pendingPush'];
    if (typeof record['lastSyncedAt'] === 'string') meta.lastSyncedAt = record['lastSyncedAt'];
    if (typeof record['legacyBackfilled'] === 'boolean') {
      meta.legacyBackfilled = record['legacyBackfilled'];
    }
    if (typeof record['aligned'] === 'boolean') meta.aligned = record['aligned'];
    if (typeof record['pinnedBackfilled'] === 'boolean') {
      meta.pinnedBackfilled = record['pinnedBackfilled'];
    }
    if (typeof record['pinnedDirty'] === 'boolean') meta.pinnedDirty = record['pinnedDirty'];
    if (typeof record['pinnedWorkspacesDirty'] === 'boolean') {
      meta.pinnedWorkspacesDirty = record['pinnedWorkspacesDirty'];
    }
    if (Array.isArray(record['dirtyKeys'])) {
      meta.dirtyKeys = record['dirtyKeys'].filter((key): key is string => typeof key === 'string');
    }
    return meta;
  } catch {
    return {};
  }
}

function writeSyncMeta(patch: DisplayPreferencesSyncMeta): void {
  try {
    localStorage.setItem(SYNC_META_STORAGE_KEY, JSON.stringify({ ...readSyncMeta(), ...patch }));
  } catch {
    // localStorage 不可用（隐私模式等）时静默降级：同步能力失效但不影响本地使用。
  }
}

function setSyncStatus(
  status: DisplayPreferencesSyncStatus,
  errorMessage: string | null = null,
  lastSyncedAt?: string,
): void {
  useDisplayPreferencesSyncStore.setState((state) => ({
    status,
    errorMessage,
    lastSyncedAt: lastSyncedAt ?? state.lastSyncedAt,
  }));
}

function buildCurrentPayload(): Record<string, unknown> {
  return {
    ...pickDisplayPreferenceValues(useDisplayPreferencesStore.getState()),
    workbenchLayoutMode: useUIStateStore.getState().workbenchLayoutMode,
    // 置顶会话（用户意图，跨端恢复）。
    //
    // **不要**把它留在 `/settings/workspace-state` 的整包现场快照里：那份快照是
    // LWW 整包替换，另一端的任意一次 UI 变化都会把这一端刚置顶的会话覆盖成旧值。
    // 显示偏好通道是字段级、且只在「偏好真的变了」时推送（见文件末尾的订阅），
    // 因此另一端切 tab / 拖面板宽度不会顺手把置顶取消。
    pinnedSessions: useUIStateStore.getState().pinnedSessions,
    // 标签栏排序模式与置顶工作区：都是跨端偏好（同一账号在桌面 / 网页看到的
    // 标签顺序应一致），且都是「用户意图」——放这里而不是 workspace-state 整包快照。
    titlebarTabSortMode: useUIStateStore.getState().titlebarTabSortMode,
    pinnedWorkspaces: useUIStateStore.getState().pinnedWorkspaces,
  };
}

function serializeCurrentPayload(): string {
  return JSON.stringify(buildCurrentPayload());
}

/**
 * 实际推给服务端的载荷。
 *
 * 与 `buildCurrentPayload` 的区别：本机置顶**不可信**时剔掉 `pinnedSessions`。
 * 判据是「读到过远端记录」（`alignedWithRemote`，知道基线是什么）或「用户在这台设备上
 * 改过置顶」（`pinnedDirty`，本机这条就是他的意思）——两者都不成立时它只是出厂默认的
 * 空数组。
 *
 * 为什么必须剔：置顶是**整包替换**语义（服务端不做并集合并，否则取消置顶无法表达）。
 * 一台从没读到过远端记录的新设备，本机 `pinnedSessions` 是空数组——它不是「用户取消了
 * 所有置顶」，而是「这台机器不知道用户置顶了哪些」。把它推上去等于把另一台设备的
 * 置顶整片删除，而且不可逆（另一端下次 GET 就只能拿到空）。
 *
 * 其余字段不剔：它们是标量设置，用户在本地看得见也能改回来；而置顶一旦被空数组覆盖，
 * 用户连「哪几条被取消」都无从得知。
 */
function buildPushPayload(options: { full: boolean }): Record<string, unknown> {
  const payload = buildCurrentPayload();
  // 字段级收敛：只保留用户**确认改过**的键。服务端
  // `userDisplayPreferencesUpdateSchema` 是 `.partial()` + 读旧合并，载荷里没出现的键
  // 保持服务端原值——这是「本机的出厂默认值不可能覆盖另一台设备的真实配置」的技术前提。
  //
  // `full` 只在两种情况下为真：本机已应用过远端基线（`appliedRemoteBaseline`，此时整包
  // = 远端原值 + 用户改动），或服务端无记录、本机就是唯一来源（首推种子）。
  // 其余情况本机可能整片停在出厂默认值（新设备 / 清过缓存 / 跳过 GET 的 pendingPush
  // 直推），只推差集；服务端的 `.partial()` + 读旧合并保证没提交的键保持原值。
  if (!options.full) {
    for (const key of Object.keys(payload)) {
      // 置顶两键**不参与**字段级过滤：它们是整包替换语义，安全性由下面的
      // aligned / pinnedDirty 守卫决定；且本地优先分支已经把远端置顶并入本机
      // （见 applyRemotePinnedOnly），推上去等于「远端置顶 + 本机改动」。
      if (key === 'pinnedSessions' || key === 'pinnedWorkspaces') {
        continue;
      }
      if (!dirtyKeys.has(key)) {
        delete payload[key];
      }
    }
  }
  // 本机置顶可信 ⟺ 「读到过远端记录」（知道基线是什么）或「用户在这台设备上改过」
  // （本机这条就是他的意思）。两者都不成立时它只是出厂默认的空数组。
  if (!alignedWithRemote && !pinnedDirty) {
    delete payload['pinnedSessions'];
  }
  // 置顶工作区同族：整包替换语义 + 新设备上的空数组不代表「用户清空了置顶」。
  // 两个 dirty 标记刻意独立——只改过会话置顶的设备不该顺手把远端的工作区置顶推空。
  if (!alignedWithRemote && !pinnedWorkspacesDirty) {
    delete payload['pinnedWorkspaces'];
  }
  return payload;
}

function isOneOf<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === 'string' && (options as readonly string[]).includes(value);
}

function sanitizeToolExpandOverrides(value: unknown): ToolExpandOverrides | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const overrides = {} as ToolExpandOverrides;
  for (const category of TOOL_EXPAND_CATEGORIES) {
    const entry = record[category];
    if (typeof entry !== 'boolean') {
      return null;
    }
    overrides[category] = entry;
  }
  return overrides;
}

/**
 * 把列宽 px 归一化到 `[MIN, MAX]` 并取整。
 *
 * 越界选择 **clamp 而不是拒绝**:数值越界通常是「版本间常量漂移」的结果
 * (旧客户端的 1600 遇到新的 1200 上限),拒绝会让用户彻底失去该设置;
 * 而结构非法(类型错 / 枚举错)才整体拒绝——两者语义不同,不要合并。
 */
function clampChatColumnWidthPx(px: number): number {
  return Math.min(CHAT_COLUMN_WIDTH_MAX_PX, Math.max(CHAT_COLUMN_WIDTH_MIN_PX, Math.round(px)));
}

/**
 * 校验远端下发的列宽偏好。
 *
 * 形状照抄 `sanitizeToolExpandOverrides`:**整体非法 → 返回 `null`**(调用方
 * 保留本机值),不返回部分对象。字段顺序固定 `{ mode, px }`——订阅用
 * `JSON.stringify` 比较载荷,顺序漂移会产生等值不同串,导致每次 apply 都多发
 * 一次 PUT。
 */
function sanitizeChatColumnWidth(value: unknown): ChatColumnWidth | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const mode = record['mode'];
  const px = record['px'];
  if (!isOneOf(mode, CHAT_COLUMN_WIDTH_MODES)) {
    return null;
  }
  if (typeof px !== 'number' || !Number.isFinite(px)) {
    return null;
  }
  return { mode, px: clampChatColumnWidthPx(px) };
}

/**
 * 逐个字段校验并应用远端值：未知 / 非法字段一律忽略（保留本机值），
 * 保证前后端版本错位时不损坏本机状态。主题两项必须走 setter，
 * 以同步写 `theme-style` / `theme-mode` 镜像 key。
 */
function applyRemoteValues(raw: Record<string, unknown>, options?: { skipPinned?: boolean }): void {
  isApplyingRemote = true;
  try {
    const store = useDisplayPreferencesStore.getState();

    const booleanUpdates: Partial<ReturnType<typeof pickDisplayPreferenceValues>> = {};
    for (const key of BOOLEAN_DISPLAY_PREFERENCE_KEYS) {
      const value = raw[key];
      if (typeof value === 'boolean') {
        booleanUpdates[key] = value;
      }
    }
    if (Object.keys(booleanUpdates).length > 0) {
      useDisplayPreferencesStore.setState(booleanUpdates);
    }

    if (isOneOf(raw['messageLayout'], MESSAGE_LAYOUT_MODES)) {
      store.setMessageLayout(raw['messageLayout']);
    }
    const columnWidth = sanitizeChatColumnWidth(raw['chatColumnWidth']);
    if (columnWidth) {
      store.setChatColumnWidth(columnWidth);
    }
    if (isOneOf(raw['metaLineScope'], META_LINE_SCOPES)) {
      store.setMetaLineScope(raw['metaLineScope']);
    }
    if (isOneOf(raw['executionTraceMode'], EXECUTION_TRACE_DISPLAY_MODES)) {
      store.setExecutionTraceMode(raw['executionTraceMode']);
    }
    const overrides = sanitizeToolExpandOverrides(raw['toolExpandedOverrides']);
    if (overrides) {
      for (const category of TOOL_EXPAND_CATEGORIES) {
        store.setToolExpandedOverride(category, overrides[category]);
      }
    }
    if (isOneOf(raw['defaultDialogueMode'], DIALOGUE_MODES)) {
      store.setDefaultDialogueMode(raw['defaultDialogueMode']);
    }
    if (isValidMode(raw['themeMode'])) {
      store.setThemeMode(raw['themeMode']);
    }
    if (isValidStyle(raw['themeStyle'])) {
      store.setThemeStyle(raw['themeStyle']);
    }
    if (isFileIconThemeId(raw['fileIconTheme'])) {
      store.setFileIconTheme(raw['fileIconTheme']);
    }
    if (isOneOf(raw['workbenchLayoutMode'], WORKBENCH_LAYOUT_MODES)) {
      useUIStateStore.getState().setWorkbenchLayoutMode(raw['workbenchLayoutMode']);
    }
    // 置顶列表：只接受字符串数组，逐项去重后整体写入。缺省 / 非法值一律保留本机
    // （老版本服务端没有该字段时不能把用户的置顶清空）。
    //
    // `skipPinned` 供「先建立基线、再盖回脏键」的两步流程使用：两个置顶字段要单独走
    // `applyRemotePinnedOnly`（带 dirty 守卫），不能被无守卫的基线回灌清掉。
    //
    // 注意：**不能**用提前 return 实现，中间还夹着 `titlebarTabSortMode` 这个标量偏好。
    if (!options?.skipPinned) {
      const pinnedSessions = raw['pinnedSessions'];
      if (Array.isArray(pinnedSessions)) {
        useUIStateStore
          .getState()
          .setPinnedSessions(pinnedSessions.filter((id): id is string => typeof id === 'string'));
      }
    }
    // 标签栏排序模式：枚举成员才放行；缺省 / 非法值保留本机（老服务端没有该键）。
    if (isOneOf(raw['titlebarTabSortMode'], TITLEBAR_TAB_SORT_MODES)) {
      useUIStateStore.getState().setTitlebarTabSortMode(raw['titlebarTabSortMode']);
    }
    // 置顶工作区：只接受字符串数组，setter 内部归一（去重 + 丢空串）。
    if (!options?.skipPinned) {
      const pinnedWorkspaces = raw['pinnedWorkspaces'];
      if (Array.isArray(pinnedWorkspaces)) {
        useUIStateStore
          .getState()
          .setPinnedWorkspaces(
            pinnedWorkspaces.filter((key): key is string => typeof key === 'string'),
          );
      }
    }
  } finally {
    isApplyingRemote = false;
  }
}

/**
 * 只把远端的**置顶类**字段（会话置顶 / 工作区置顶）应用到本机。
 *
 * 与 `applyRemoteValues` 同一套校验口径，但只碰这两类键：本地优先推送分支里
 * 其余字段要用本机的值，不能被远端覆盖。
 *
 * 两类各自按 dirty 标记守卫：用户在本机显式改过哪一类，就跳过哪一类（那是他的
 * 意图，LWW 覆盖）；没改过的那一类照常并入远端值，避免「B 端改个主题就把 A 端
 * 刚置顶的工作区清空」。
 */
function applyRemotePinnedOnly(raw: Record<string, unknown>): void {
  const pinnedSessions = raw['pinnedSessions'];
  const pinnedWorkspaces = raw['pinnedWorkspaces'];
  const applySessions = !pinnedDirty && Array.isArray(pinnedSessions);
  const applyWorkspaces = !pinnedWorkspacesDirty && Array.isArray(pinnedWorkspaces);
  if (!applySessions && !applyWorkspaces) {
    return;
  }
  isApplyingRemote = true;
  try {
    const store = useUIStateStore.getState();
    if (applySessions) {
      store.setPinnedSessions(
        (pinnedSessions as unknown[]).filter((id): id is string => typeof id === 'string'),
      );
    }
    if (applyWorkspaces) {
      store.setPinnedWorkspaces(
        (pinnedWorkspaces as unknown[]).filter((key): key is string => typeof key === 'string'),
      );
    }
  } finally {
    isApplyingRemote = false;
  }
}

/**
 * 换账号重置：把显示偏好恢复为出厂默认。
 *
 * 主题两项已由 `resetToDefaults` 显式写回出厂值（见该 setter 的注释），这里的
 * 显式覆盖保留为**纵深防御**：这段代码决定的是「跨账号不串味」，一旦 `resetToDefaults`
 * 被改回「展开 DEFAULTS」（那两项是模块加载时的当前值），缺失这层就会把上一个账号的
 * 主题写进新账号的服务端记录。工作台布局默认 `fusion`。
 */
function applyFactoryDefaults(): void {
  isApplyingRemote = true;
  try {
    const store = useDisplayPreferencesStore.getState();
    store.resetToDefaults();
    store.setThemeMode(FACTORY_THEME_MODE);
    store.setThemeStyle(FACTORY_THEME_STYLE);
    useUIStateStore.getState().setWorkbenchLayoutMode('fusion');
    // 置顶存在 uiState 而不是 display store 里，`resetToDefaults` 覆盖不到它。
    // 不清的话，换账号后上一个账号的置顶会留在本机，随后被当成「当前账号的置顶」
    // 推上去（或直接显示在侧栏里，用户看到的是别人的会话被置顶）。
    useUIStateStore.getState().setPinnedSessions([]);
    useUIStateStore.getState().setPinnedWorkspaces([]);
  } finally {
    isApplyingRemote = false;
  }
}

function resetModuleState(): void {
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  saveSeq += 1; // 作废在途推送的结果
  remoteSyncReady = false;
  localDirty = false;
  lastKnownRemoteSnapshot = null;
  isApplyingRemote = false;
  alignedWithRemote = false;
  pinnedDirty = false;
  pinnedWorkspacesDirty = false;
  dirtyKeys = new Set<string>();
  appliedRemoteBaseline = false;
}

/**
 * 登记「用户改过这些字段」，并立刻落盘。
 *
 * 必须在排队推送**之前**调用：防抖窗口（500ms）内刷新 / 关页面 / 崩溃时，
 * 改动只活在内存里，远端仍是旧值，而下次启动的 GET 是「远端为权威」——
 * 没有这份落盘记录，用户刚改的值会被远端覆盖回去。
 */
function markDirty(keys: readonly string[]): void {
  if (keys.length === 0) {
    return;
  }
  let changed = false;
  for (const key of keys) {
    if (!dirtyKeys.has(key)) {
      dirtyKeys.add(key);
      changed = true;
    }
  }
  if (!changed) {
    return;
  }
  const email = useAuthStore.getState().email;
  if (email) {
    writeSyncMeta({ ownerEmail: email, pendingPush: true, dirtyKeys: [...dirtyKeys] });
  }
}

/**
 * 种子推送前把本机**全部**字段登记为待推。
 *
 * 服务端没有记录时本机是唯一来源，全部字段都要写进去。显式登记成全量脏键是为了让
 * 「种子推送失败」在下次启动仍被识别为「有可推字段」——否则重启后 dirtyKeys 为空，
 * pendingPush 分支会判成「无改动」而退回 GET，种子永远补不上去。
 */
function markSeedPayloadDirty(): void {
  for (const key of Object.keys(buildCurrentPayload())) {
    dirtyKeys.add(key);
  }
  const email = useAuthStore.getState().email;
  if (email) {
    writeSyncMeta({ ownerEmail: email, pendingPush: true, dirtyKeys: [...dirtyKeys] });
  }
}

function schedulePush(): void {
  if (isApplyingRemote) {
    return;
  }
  localDirty = true;
  /**
   * 立即落「本账号有未推送改动」标记，**不要**等 PUT 失败才写。
   *
   * 防抖窗口（500ms）内页面被刷新 / 关闭 / 崩溃时，改动只活在内存里：远端仍是旧值，
   * 而下次启动的 GET 是「远端为权威」，会把本地刚改的值覆盖回去。用户看到的正是
   * 「刚选好主题，刷新一下又变回原来的」——数据既没丢在本地，也没存到服务端，
   * 而且没有任何 pendingPush 可供下次启动自愈。
   *
   * 标记必须先于排队写入：`flushPush` 成功会清掉它，中间任何一次启动都本地优先。
   * 未登录（无 email）时不写——改动没有账号归属，写进去只会污染下一个登录账号。
   */
  const email = useAuthStore.getState().email;
  if (email) {
    writeSyncMeta({ ownerEmail: email, pendingPush: true });
    /**
     * 到状态行上立刻反映「有改动待保存」——但**只在同步方向已确定时**。
     *
     * 前半句解决的是：不置 `pending` 时，改完主题后的整个防抖窗口（500ms）+ 请求往返里
     * 状态行仍是「已同步到账号」，用户会以为已经存好了（若此刻关页面，在本次修复之前
     * 就是真丢）。
     *
     * 后半句（`remoteSyncReady` 守卫）解决的是反向问题：`flushPush` 在方向未确定时
     * 直接 return，不改状态。若这里无条件置 `pending`，那么「启动 GET 失败 → 状态行给出
     * 失败原因 + 重试按钮 → 用户改一下设置」会把状态改成「正在保存到账号…」，
     * 重试入口一起消失，用户卡在一个永远不变的「正在保存」上——而此刻他真正需要的是
     * 重试。保持 `error` 就能两者兼得：文案已写明「偏好仅在本机生效」，
     * 改动也已由上面的 `pendingPush` 标记保护。
     */
    if (remoteSyncReady) {
      setSyncStatus('pending');
    }
  }
  if (pushTimer) {
    clearTimeout(pushTimer);
  }
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void flushPush().catch((error: unknown) => {
      console.warn('[display-sync] 推送显示偏好失败', error);
    });
  }, REMOTE_SAVE_DEBOUNCE_MS);
}

/**
 * 推送当前偏好。串行队列 + 序号守卫保证乱序响应不会回写过期状态；
 * 同步方向未确定（`remoteSyncReady`）前不发请求，避免和启动 GET 竞态。
 *
 * 载荷范围由 `appliedRemoteBaseline` 决定：已应用远端基线时推全量（= 远端原值 +
 * 用户改动，安全），否则只推 `dirtyKeys`（本机可能整片是出厂默认值）。
 */
async function flushPush(): Promise<void> {
  const authState = useAuthStore.getState();
  const accessToken = authState.accessToken;
  const email = authState.email;
  const gatewayUrl = authState.gatewayUrl;
  if (!accessToken || !email || !gatewayUrl) {
    setSyncStatus('local');
    return;
  }
  if (!remoteSyncReady) {
    return;
  }

  const payload = buildPushPayload({ full: appliedRemoteBaseline });
  // 本次真正推出去的键：成功后只清这几个，而不是整片清空——推送在途期间用户又改的
  // 字段必须继续留在 dirtyKeys 里（否则那次改动在「未对齐基线」的机器上会被漏掉）。
  const pushedKeys = Object.keys(payload);
  if (pushedKeys.length === 0) {
    // 没有任何「可归因到用户」的字段：不发空 PUT。远端记录原样保留，
    // 这正是新设备 / 清过缓存的机器最需要的语义——它们的出厂默认值不该产生任何写入。
    localDirty = false;
    dirtyKeys.clear();
    writeSyncMeta({ ownerEmail: email, pendingPush: false, dirtyKeys: [] });
    setSyncStatus('synced');
    return;
  }
  const serializedPayload = JSON.stringify(payload);
  if (serializedPayload === lastKnownRemoteSnapshot) {
    localDirty = false;
    // 载荷已与已知远端一致：之前失败的推送已无待办，清掉这些键的标记，
    // 避免下次启动盲目跳过 GET 用旧值覆盖服务端的更新。
    for (const key of pushedKeys) {
      dirtyKeys.delete(key);
    }
    writeSyncMeta({ ownerEmail: email, pendingPush: false, dirtyKeys: [...dirtyKeys] });
    setSyncStatus('synced');
    return;
  }

  const requestSeq = saveSeq + 1;
  saveSeq = requestSeq;

  const queuedSave = saveQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        const result = await createSettingsClient(gatewayUrl).putDisplayPreferences(
          accessToken,
          payload,
        );
        if (requestSeq !== saveSeq) {
          return;
        }
        lastKnownRemoteSnapshot = serializedPayload;
        localDirty = false;
        // 置顶已经落库：`pinnedDirty` 的使命结束（它只用来放行「未对齐时的用户改动」）。
        // 注意这里只清标记、不改 `alignedWithRemote`。
        if (pinnedDirty) {
          pinnedDirty = false;
          writeSyncMeta({ pinnedDirty: false });
        }
        // 置顶工作区同族：落库后 dirty 使命结束（它只用来放行「未对齐时的用户改动」）。
        if (pinnedWorkspacesDirty) {
          pinnedWorkspacesDirty = false;
          writeSyncMeta({ pinnedWorkspacesDirty: false });
        }
        // 注意：**不要**在这里把 `alignedWithRemote` 置 true。推送成功只说明服务端
        // 接受了本端这份值，不代表本机知道了远端的置顶基线（本次推送可能正是因为
        // 未对齐而剔掉了 `pinnedSessions`）。把它置 true 会让下一次推送立刻带上
        // 本机的空置顶，等于绕开守卫把远端清空。对齐只能由 GET 成功建立。
        // 落库成功：**只清本次推出去的键**。整片清空会连带抹掉「推送在途期间用户又改
        // 的字段」，让那次改动在未对齐基线的机器上永远推不出去。
        for (const key of pushedKeys) {
          dirtyKeys.delete(key);
        }
        const syncedAt = result.updatedAt ?? new Date().toISOString();
        writeSyncMeta({
          ownerEmail: email,
          pendingPush: dirtyKeys.size > 0,
          dirtyKeys: [...dirtyKeys],
          lastSyncedAt: syncedAt,
        });
        // 推送在途期间用户又改过（dirtyKeys 非空）时状态仍是 pending：
        // 那几项还没落库，显示「已同步」会让人以为可以安全关页面。
        setSyncStatus(dirtyKeys.size > 0 ? 'pending' : 'synced', null, syncedAt);
      } catch (error) {
        if (requestSeq !== saveSeq) {
          return;
        }
        localDirty = true;
        // 脏键必须一起落盘：下次启动靠它判断「有没有可归因到用户的字段」。
        // 只写 pendingPush 会让重启后的机器既没有可推字段、又拒绝读远端。
        writeSyncMeta({ ownerEmail: email, pendingPush: true, dirtyKeys: [...dirtyKeys] });
        setSyncStatus('error', error instanceof Error ? error.message : '同步显示偏好失败。');
      }
    });
  saveQueue = queuedSave.then(
    () => undefined,
    () => undefined,
  );
  await queuedSave;
}

/**
 * 不推送、直接把当前本机状态收尾为「已同步」。
 *
 * 本地优先分支的两个出口共用它：本机已是权威（GET 在途期间推送成功，远端返回的是
 * 推送前的旧快照），或本机没有可归因到用户的字段（以远端为准）。两者都不该再发请求，
 * 但都要把 `appliedRemoteBaseline` 置位、落盘清掉 pendingPush 与脏键。
 */
function finishSyncWithoutPush(ctx: BootstrapContext, syncedAt: string): void {
  appliedRemoteBaseline = true;
  lastKnownRemoteSnapshot = serializeCurrentPayload();
  // 两个调用点都在 `dirtyKeys` 为空时才进来；这里显式清一次是幂等兜底，
  // 保证内存与下面写入的 `dirtyKeys: []` 永远一致（否则后续推送会带着幽灵脏键）。
  dirtyKeys.clear();
  writeSyncMeta({
    ownerEmail: ctx.email,
    pendingPush: false,
    aligned: true,
    dirtyKeys: [],
    lastSyncedAt: syncedAt,
  });
  setSyncStatus('synced', null, syncedAt);
}

function isCurrentScope(ctx: BootstrapContext): boolean {
  return currentScope?.gatewayUrl === ctx.gatewayUrl && currentScope.email === ctx.email;
}

/**
 * 历史上被网关 schema 静默剥除、需要一次性补齐的字段。
 *
 * **只列这两个**：`executionTraceMode` / `showPinnedQuestion` 曾不在
 * `userDisplayPreferencesPayloadSchema` 里，客户端推上去也被 zod 剥掉，服务端记录中
 * 从来没有它们。其余字段都由正常 PUT 带上，不需要补。
 *
 * **禁止改成「所有缺失键都补」**：客户端的字段集可能比已部署的网关新（发版先后顺序），
 * 那时任何缺键都会被旧 schema 再剥一次——每次启动多一次注定无效的 PUT，而且永远补不上。
 */
const LEGACY_PRUNED_FIELDS = ['executionTraceMode', 'showPinnedQuestion'] as const;

/**
 * 一次性补齐服务端记录里被历史 schema 剥掉的字段（best-effort，只提交缺失的那几个键）。
 *
 * 为什么需要：补 schema 只能保证「以后改的会存」，救不回历史。换设备时 GET 拿不到这两个键，
 * 而 `applyRemoteValues` 对缺省字段的策略是「保留本机值」——新设备就用默认值，
 * 用户看到的是「我明明设过，怎么没跟过来」。
 *
 * 三条约束：
 * - **每账号只补一次**（成功后写 `legacyBackfilled`）：补推被旧 schema 剥除时 PUT 仍回 200，
 *   客户端无从分辨，没有这个标记就会每次启动重复补推。
 * - **只提交缺失键**（PUT 是读旧合并），服务端已有字段一个不碰，因此不会覆盖另一台设备
 *   刚改的值。
 * - 失败**不改同步状态**也不写标记：它是历史数据维护动作，不是用户刚做的改动；把它报成
 *   「同步失败」只会让状态行显示一个用户无法理解、也无法处理的错误。
 */
async function backfillLegacyFields(
  ctx: BootstrapContext,
  remotePreferences: Record<string, unknown>,
  meta: DisplayPreferencesSyncMeta,
): Promise<void> {
  if (ctx.signal?.aborted || !isCurrentScope(ctx)) {
    return;
  }
  if (meta.legacyBackfilled === true && meta.ownerEmail === ctx.email) {
    return;
  }

  const missingKeys = LEGACY_PRUNED_FIELDS.filter(
    (key) => !Object.prototype.hasOwnProperty.call(remotePreferences, key),
  );
  if (missingKeys.length === 0) {
    // 服务端已齐（修复后新建的账号 / 已被一次正常 PUT 带齐）：记标记，不必每次重算。
    writeSyncMeta({ ownerEmail: ctx.email, legacyBackfilled: true });
    return;
  }

  const current = buildCurrentPayload();
  const patch: Record<string, unknown> = {};
  for (const key of missingKeys) {
    patch[key] = current[key];
  }

  try {
    await createSettingsClient(ctx.gatewayUrl).putDisplayPreferences(ctx.accessToken, patch);
    writeSyncMeta({ ownerEmail: ctx.email, legacyBackfilled: true });
    console.info('[display-sync] 已补齐服务端缺失的显示偏好字段:', missingKeys.join(', '));
  } catch (error) {
    console.warn('[display-sync] 补齐服务端缺失字段失败，下次启动重试', error);
  }
}

/**
 * 一次性补齐服务端记录里缺失的 `pinnedSessions`（best-effort）。
 *
 * 为什么单独做：置顶字段是后加进 `userDisplayPreferencesPayloadSchema` 的，在那之前
 * 写下的服务端记录里根本没有这个键。而 `applyRemoteValues` 对缺省字段的策略是
 * 「保留本机值」——换到新设备时本机是空数组，用户看到的就是「我明明置顶过，怎么没了」，
 * 而且只要新设备上改一次任何设置，全量 PUT 就会把空置顶写死，另一台设备也跟着丢。
 *
 * 三条约束：
 * - **只在本机非空时补**：本机为空说明没有可信值可补；补空数组正是要避免的覆盖。
 * - **每账号只补一次**（成功后写 `pinnedBackfilled`）：网关是旧版本时该字段会被
 *   zod 静默剥除、PUT 仍回 200，客户端分辨不出来，没有标记就会每次启动重复补推。
 * - 失败只 warn，不改同步状态：这是历史数据维护动作，不是用户刚做的改动。
 */
async function backfillMissingPinnedSessions(
  ctx: BootstrapContext,
  remotePreferences: Record<string, unknown>,
  meta: DisplayPreferencesSyncMeta,
): Promise<void> {
  if (ctx.signal?.aborted || !isCurrentScope(ctx)) {
    return;
  }
  if (meta.pinnedBackfilled === true && meta.ownerEmail === ctx.email) {
    return;
  }
  if (Object.prototype.hasOwnProperty.call(remotePreferences, 'pinnedSessions')) {
    writeSyncMeta({ ownerEmail: ctx.email, pinnedBackfilled: true });
    return;
  }
  const localPinned = useUIStateStore.getState().pinnedSessions;
  if (localPinned.length === 0) {
    // 本机也没有可信值：不补，等用户真正置顶时随正常推送带上。
    return;
  }

  try {
    await createSettingsClient(ctx.gatewayUrl).putDisplayPreferences(ctx.accessToken, {
      pinnedSessions: [...localPinned],
    });
    writeSyncMeta({ ownerEmail: ctx.email, pinnedBackfilled: true });
    console.info('[display-sync] 已补齐服务端缺失的置顶列表:', localPinned.length);
  } catch (error) {
    console.warn('[display-sync] 补齐服务端缺失的置顶列表失败，下次启动重试', error);
  }
}

async function bootstrapRemoteSync(ctx: BootstrapContext): Promise<void> {
  const scopeChanged =
    currentScope === null ||
    currentScope.gatewayUrl !== ctx.gatewayUrl ||
    currentScope.email !== ctx.email;
  if (scopeChanged) {
    resetModuleState();
    currentScope = { gatewayUrl: ctx.gatewayUrl, email: ctx.email };
  }

  const meta = readSyncMeta();
  const ownerMismatch = meta.ownerEmail !== undefined && meta.ownerEmail !== ctx.email;
  // 对齐状态跨重启沿用：只有「本机确实读到过这个账号的远端记录（或确认它没有记录）」
  // 才算对齐。新设备 / 清过缓存的机器上它是 false，此时本地值不承载用户意图。
  alignedWithRemote = meta.aligned === true && meta.ownerEmail === ctx.email;
  // 跨重启沿用「用户改过置顶」的标记：离线置顶后重启，那次改动仍然是用户的意图。
  pinnedDirty = meta.pinnedDirty === true && meta.ownerEmail === ctx.email;
  pinnedWorkspacesDirty = meta.pinnedWorkspacesDirty === true && meta.ownerEmail === ctx.email;
  // 字段级脏标记：跨重启沿用，且必须与 ownerEmail 绑定——换账号时另一份残留的
  // 键名集合毫无意义。缺失 / 非法一律按「没有可推字段」处理：宁可不推，
  // 也不用本机的出厂默认值覆盖远端。
  dirtyKeys =
    meta.ownerEmail === ctx.email && Array.isArray(meta.dirtyKeys)
      ? new Set(meta.dirtyKeys)
      : new Set<string>();

  // 上次推送失败留下的本地改动：跳过 GET，以本地为准直接推上去（本地优先自愈）。
  //
  // **但只在已对齐时才可以跳过 GET**：一台从没读到过远端记录的设备（新设备 / 清过
  // 缓存 / 换过 origin）本地根本没有基线，此时「本地优先」等于拿默认值覆盖远端。
  // 这类设备先走下面的 GET 分支建立基线，再由 `hasLocalPendingChanges` 决定保留本地
  // 改动并推上去——那时 `alignedWithRemote` 已是 true，置顶也能正常同步。
  // **还要求 dirtyKeys 非空**：老版本留下的 pendingPush 只有布尔、没有键名，
  // 这种机器跳过 GET 等于「没有任何可推字段却拒绝读远端」，既白跑一次请求，
  // 又让本机永远停在默认值。交给下面的 GET 建立基线更安全。
  if (
    meta.pendingPush === true &&
    meta.ownerEmail === ctx.email &&
    alignedWithRemote &&
    dirtyKeys.size > 0
  ) {
    remoteSyncReady = true;
    localDirty = true;
    await flushPush();
    return;
  }

  setSyncStatus('loading');
  try {
    const seqBeforeGet = saveSeq;
    const result = await createSettingsClient(ctx.gatewayUrl).getDisplayPreferences(
      ctx.accessToken,
      ctx.signal ? { signal: ctx.signal } : {},
    );
    if (ctx.signal?.aborted || !isCurrentScope(ctx)) {
      return;
    }
    // GET 在途期间已有推送落地（用户此刻的修改，或重新登录 / retry 触发的又一次
    // bootstrap）：响应对应的可能是推送前的旧数据，必须按「本地优先」处理，
    // 防止回滚用户改动。
    const hadPushDuringGet = saveSeq !== seqBeforeGet;
    // 跨重启的本地未推改动（`localDirty` 只是内存变量，重启即丢）：`pendingPush`
    // 标记同样代表「用户改过、但还没成功写进服务端」。不认它，重启后这次 GET 就会
    // 用远端值把用户刚做的改动覆盖掉。
    let hasLocalPendingChanges =
      localDirty ||
      hadPushDuringGet ||
      (meta.pendingPush === true && meta.ownerEmail === ctx.email);

    const remotePreferences = result.preferences;
    if (remotePreferences && Object.keys(remotePreferences).length > 0) {
      remoteSyncReady = true;
      // **先于**「本地优先」分支置位：GET 已经成功，本机掌握了远端基线。放在
      // `applyRemoteValues` 之后会让「GET 失败 → 用户改设置 → 重试成功」这条路径把
      // 用户的改动判成「未对齐设备的盲目覆盖」，连置顶一起被守卫剔掉。
      alignedWithRemote = true;
      // 账号归属必须先于「本地优先」分支清理：若后置，GET 在途期间的编辑会把旧账号
      // 残留的本地值整包推到当前账号的服务端记录，造成跨账号污染。
      if (ownerMismatch) {
        // 本机残留的是另一个账号的值：先回落出厂默认，再叠加远端已有字段，
        // 避免旧账号的字段被当成新账号的设置继续同步。
        applyFactoryDefaults();
        // reset 已抹掉本地值（含 GET 在途期间的编辑），本地不再有可信的用户意图：
        // 清掉 dirty 标记，让流程落到 applyRemoteValues，避免把纯出厂默认值
        // 整包推上去覆盖远端已有偏好。
        localDirty = false;
        // `hasLocalPendingChanges` 是**在**上面算好的快照，必须一起清：否则
        // 「换账号 + GET 在途期间旧账号的推送落地」仍会走本地优先分支，把刚重置的
        // 出厂默认值整包推给新账号（这正是 `localDirty = false` 想挡的那件事）。
        hasLocalPendingChanges = false;
      }
      if (hasLocalPendingChanges) {
        // 用户在 GET 返回前改过本地（或上次启动留下了未推改动）：保留本地改动并推上去
        // 自愈（对齐 buddy 的 hasLocalOverride）。
        //
        // **不再整包推本机**：这条分支的本机值没有远端基线——新设备 / 清过缓存的机器
        // 上它整片是出厂默认值，整包推就是把另一台设备的真实配置覆盖成默认（现场：
        // 服务端记录只剩默认值，所有端打开都是默认）。现在只推 dirtyKeys 里用户确认
        // 改过的字段，其余字段由服务端的 partial merge 保持原值。
        //
        // **置顶要先并入远端值**：`applyRemotePinnedOnly` 按两类各自的 dirty 标记守卫，
        // 用户在本机显式改过的那一类是他的意图（LWW 覆盖），没改过的并入远端值——
        // 否则「A 端置顶，B 端登录后改个主题，A 端置顶没了」。
        const localSnapshot = buildCurrentPayload();
        applyRemotePinnedOnly(remotePreferences);
        const syncedAt = result.updatedAt ?? new Date().toISOString();
        if (hadPushDuringGet) {
          // GET 在途期间本机已成功推送过：远端返回的是推送**之前**的快照，本机才是
          // 最新值。以本机为准、不应用远端，否则会把刚存好的改动回滚成旧值。
          //
          // 这个判据**优先于** dirtyKeys：推送成功会清空脏键，但「本机已同步过」
          // 这个事实不会因为脏键被清空而失效。
          //
          // 但推送之后用户可能又改了东西（dirtyKeys 非空）：那几项必须继续推上去。
          // 直接走 `finishSyncWithoutPush` 会清空脏键，把它们静默丢掉——用户改完
          // 看着是「已同步」，实际既没落库、也不会再重试。
          if (dirtyKeys.size > 0) {
            await flushPush();
            return;
          }
          finishSyncWithoutPush(ctx, syncedAt);
          return;
        }
        if (dirtyKeys.size === 0) {
          // 没有任何可归因到用户的字段（老版本遗留的 pendingPush / 本机改动已被远端
          // 覆盖过）：以远端为准，绝不拿本机的出厂默认值覆盖服务端记录。
          //
          // `skipPinned` 不能省：置顶已由上面的 `applyRemotePinnedOnly` 按 dirty 标记
          // 处理过，这里再应用一次会绕过那层守卫——「本机改过置顶、但脏键集合里没有
          // pinnedSessions」（meta 跨版本不一致时会出现）就会被远端旧置顶覆盖。
          applyRemoteValues(remotePreferences, { skipPinned: true });
          finishSyncWithoutPush(ctx, syncedAt);
          return;
        }
        // 本机改动要保留，但其余字段必须回到远端基线：只把脏键从快照盖回来。
        // 不这么做的话，「用户在 GET 在途改了主题」之后本机未改过的字段会停在出厂
        // 默认值，而服务端是远端原值——两端显示不一致，用户会以为设置又丢了。
        applyRemoteValues(remotePreferences, { skipPinned: true });
        const dirtyValues: Record<string, unknown> = {};
        for (const key of dirtyKeys) {
          dirtyValues[key] = localSnapshot[key];
        }
        applyRemoteValues(dirtyValues);
        await flushPush();
        return;
      }
      applyRemoteValues(remotePreferences);
      // 本机自此拥有远端基线：后续推送整包带上本机值也是安全的（= 远端原值 + 用户改动）。
      appliedRemoteBaseline = true;
      lastKnownRemoteSnapshot = serializeCurrentPayload();
      const syncedAt = result.updatedAt ?? new Date().toISOString();
      writeSyncMeta({
        ownerEmail: ctx.email,
        pendingPush: false,
        aligned: true,
        lastSyncedAt: syncedAt,
      });
      setSyncStatus('synced', null, syncedAt);
      // 服务端记录可能来自「schema 还漏字段」的旧版本客户端（`executionTraceMode` /
      // `showPinnedQuestion` 被 zod 剥除过），缺的键在这里补一次，避免用户换设备后
      // 那两项静默回落到默认值。best-effort：失败只 warn，不改已置为 synced 的状态。
      await backfillLegacyFields(ctx, remotePreferences, meta);
      // 置顶字段同理：老记录里没有它时，把本机（非空）的置顶补上去，
      // 否则另一端改一次设置就会用空数组把它写死。
      await backfillMissingPinnedSessions(ctx, remotePreferences, meta);
      return;
    }

    // 服务端无记录。
    remoteSyncReady = true;
    // 没有远端基线可保护：本机值就是这个账号的唯一来源，置顶可以随种子一起推上去。
    alignedWithRemote = true;
    if (ownerMismatch) {
      // 本机 localStorage 属于另一个账号：重置为工厂默认，且不作为本账号的种子。
      applyFactoryDefaults();
      lastKnownRemoteSnapshot = serializeCurrentPayload();
      localDirty = false;
      writeSyncMeta({ ownerEmail: ctx.email, pendingPush: false, aligned: true });
      setSyncStatus('synced');
      return;
    }

    // 首次迁移：把本机现有设置作为种子推给服务端。
    // 先记 aligned：本次已经确认「服务端没有这个账号的记录」，本机就是唯一来源。
    // 若随后的种子推送失败，下次启动的 `pendingPush` 分支才敢跳过 GET 直接补推
    // （否则未对齐设备一律要求先 GET，种子永远推不上去）。
    writeSyncMeta({ ownerEmail: ctx.email, aligned: true });
    localDirty = true;
    // 服务端没有记录：本机就是唯一来源，首推种子必须是全量（否则只带 dirtyKeys
    // 会让其余字段永远存不进去）。
    markSeedPayloadDirty();
    appliedRemoteBaseline = true;
    await flushPush();
  } catch (error) {
    if (ctx.signal?.aborted || !isCurrentScope(ctx)) {
      return;
    }
    // GET 失败 ≠ 本地有用户改动。
    //
    // 旧实现无条件写 `pendingPush: true`，注释里的理由是「失败之后本地编辑不会再触发
    // 成功同步，只在 localDirty 时标记会让离线编辑被远端值静默覆盖」。但那个理由站不住：
    // 用户一旦真的编辑，`schedulePush` 自己就会写 `pendingPush: true`（见它的注释），
    // 不需要这里兜底。而「无条件标记」的代价是灾难性的——**新设备**首次登录只要网络抖
    // 一下，下次启动就跳过 GET、拿本机的**出厂默认值**全量覆盖服务端：
    // 置顶列表被清空、主题 / 布局 / 消息展示全部回退，而用户从头到尾什么都没做。
    //
    // 现在的口径：
    // - 跨账号（ownerMismatch）：绝不能标记——那会把上一个账号的本机值推给新账号；
    // - 本会话确实有本地改动（localDirty）：保留「本地优先自愈」，与旧语义一致；
    // - 其余情况：清掉标记，下次启动重新 GET（远端仍是权威）。
    if (ownerMismatch) {
      writeSyncMeta({ ownerEmail: ctx.email, pendingPush: false, aligned: false });
    } else if (localDirty) {
      writeSyncMeta({ ownerEmail: ctx.email, pendingPush: true });
    } else {
      writeSyncMeta({ ownerEmail: ctx.email, pendingPush: false });
    }
    setSyncStatus('error', error instanceof Error ? error.message : '读取云端显示偏好失败。');
  }
}

async function bootstrapRemoteSyncFromAuth(): Promise<void> {
  const { accessToken, email, gatewayUrl } = useAuthStore.getState();
  if (!accessToken || !email || !gatewayUrl) {
    setSyncStatus('local');
    return;
  }
  await bootstrapRemoteSync({ accessToken, email, gatewayUrl });
}

/**
 * 挂到各端 App 顶层（Web：`authHydrated && desktopGatewayReady`；桌面端：`Boolean(accessToken)`）。
 * 认证就绪后触发一次远端方向决策；未登录时回到「仅本地」状态。
 *
 * **依赖里放的是「有没有令牌」而不是令牌本身**：access token 每 ~13 分钟轮换一次
 * （`stores/auth/auth.ts` 的到期检查），而轮换与「该不该重新做一次同步方向决策」无关。
 * 把令牌值写进依赖会让每次轮换都重跑一次 GET + 全量回灌——其中
 * `applyRemoteValues` 会改 `workbenchLayoutMode`，导致 classic / fusion 布局在用户
 * 毫无操作时被重建，表现为「放着不动界面自己刷新了」。
 * 令牌在 effect 内部从 store 现取，拿到的始终是最新值。
 */
export function useDisplayPreferencesSyncBootstrap(enabled: boolean): void {
  const email = useAuthStore((state) => state.email);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const hasAccessToken = useAuthStore((state) => state.accessToken !== null);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    if (!hasAccessToken || !email || !gatewayUrl) {
      resetModuleState();
      currentScope = null;
      setSyncStatus('local');
      return;
    }
    // 现取：effect 只在「是否已登录」翻转时重跑，令牌本身可能已经轮换过。
    const accessToken = useAuthStore.getState().accessToken;
    if (!accessToken) {
      return;
    }

    const controller = new AbortController();
    void bootstrapRemoteSync({ accessToken, email, gatewayUrl, signal: controller.signal });
    return () => controller.abort();
  }, [email, enabled, gatewayUrl, hasAccessToken]);
}

// ── 订阅：任何本地偏好变化都进入防抖推送（含 setState 旁路）──────────

useDisplayPreferencesStore.subscribe((state, prevState) => {
  if (isApplyingRemote) {
    return;
  }
  // 逐字段比较而不是整包比较：推送只携带「用户真改过的键」，所以这里必须知道
  // **是哪几个**变了，光知道「有变化」不足以把整包 LWW 收窄成字段级合并。
  const next = pickDisplayPreferenceValues(state);
  const prev = pickDisplayPreferenceValues(prevState);
  const changedKeys: string[] = [];
  for (const key of Object.keys(next) as Array<keyof DisplayPreferenceValues>) {
    if (JSON.stringify(next[key]) !== JSON.stringify(prev[key])) {
      changedKeys.push(key);
    }
  }
  if (changedKeys.length === 0) {
    return;
  }
  markDirty(changedKeys);
  schedulePush();
});

useUIStateStore.subscribe((state, prevState) => {
  if (isApplyingRemote) {
    return;
  }
  if (state.workbenchLayoutMode !== prevState.workbenchLayoutMode) {
    markDirty(['workbenchLayoutMode']);
    schedulePush();
    return;
  }
  // 置顶变化才推送：这是「用户意图」，必须跨端恢复；其它 uiState 变化（面板开关、
  // 标签页、宽度…）属于每端现场，由 workspace-state 通道负责，不该顺带把置顶推一遍
  // ——那会让另一端的置顶被这一端的旧数组覆盖。
  if (state.pinnedSessions !== prevState.pinnedSessions) {
    // 用户显式改了置顶：从此刻起本机这份列表就是他的意图，未对齐时也允许推上去。
    // 标记要先落盘再排队推送（防抖窗口内关页面也不会丢）。
    pinnedDirty = true;
    writeSyncMeta({ pinnedDirty: true });
    markDirty(['pinnedSessions']);
    schedulePush();
    return;
  }
  // 标签栏排序模式是标量偏好：与其它标量一致，变化即推送（无 dirty 守卫）。
  if (state.titlebarTabSortMode !== prevState.titlebarTabSortMode) {
    markDirty(['titlebarTabSortMode']);
    schedulePush();
    return;
  }
  // 置顶工作区与 pinnedSessions 同族：整包替换语义 + 独立的 dirty 标记。
  if (state.pinnedWorkspaces !== prevState.pinnedWorkspaces) {
    pinnedWorkspacesDirty = true;
    writeSyncMeta({ pinnedWorkspacesDirty: true });
    markDirty(['pinnedWorkspaces']);
    schedulePush();
  }
});
