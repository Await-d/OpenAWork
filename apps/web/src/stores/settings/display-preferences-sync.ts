import { useEffect } from 'react';
import { create } from 'zustand';
import type { DialogueMode } from '@openAwork/shared';
import { isFileIconThemeId } from '@openAwork/shared-ui';
import { createSettingsClient } from '@openAwork/web-client';
import { useAuthStore } from '../auth/auth.js';
import { useUIStateStore, type WorkbenchLayoutMode } from '../ui/uiState.js';
import {
  BOOLEAN_DISPLAY_PREFERENCE_KEYS,
  EXECUTION_TRACE_DISPLAY_MODES,
  FACTORY_THEME_MODE,
  FACTORY_THEME_STYLE,
  pickDisplayPreferenceValues,
  TOOL_EXPAND_CATEGORY_LABELS,
  useDisplayPreferencesStore,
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
 * - 变更 → 500ms 防抖 + 串行队列 + 序号守卫，全量 PUT；
 * - 启动：有 `pendingPush` 标记 → 本地优先推上去；否则 GET——有记录以服务端为准，
 *   无记录把本机设置作为种子推上去；GET 失败保留本地并提示，下次启动重试；
 * - 失败自愈：PUT 失败写 `pendingPush`，下次编辑或下次启动用全量 PUT 覆盖；
 * - 冲突（多端 / 多标签页）last-write-wins。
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
/** 用户本地是否有未推送的改动。 */
let localDirty = false;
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
  };
}

function serializeCurrentPayload(): string {
  return JSON.stringify(buildCurrentPayload());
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
 * 逐个字段校验并应用远端值：未知 / 非法字段一律忽略（保留本机值），
 * 保证前后端版本错位时不损坏本机状态。主题两项必须走 setter，
 * 以同步写 `theme-style` / `theme-mode` 镜像 key。
 */
function applyRemoteValues(raw: Record<string, unknown>): void {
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
    const pinnedSessions = raw['pinnedSessions'];
    if (Array.isArray(pinnedSessions)) {
      useUIStateStore
        .getState()
        .setPinnedSessions(pinnedSessions.filter((id): id is string => typeof id === 'string'));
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
 * 全量推送当前偏好。串行队列 + 序号守卫保证乱序响应不会回写过期状态；
 * 同步方向未确定（`remoteSyncReady`）前不发请求，避免和启动 GET 竞态。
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

  const payload = buildCurrentPayload();
  const serializedPayload = JSON.stringify(payload);
  if (serializedPayload === lastKnownRemoteSnapshot) {
    localDirty = false;
    // 载荷已与已知远端一致：之前失败的推送已无待办，清掉标记，
    // 避免下次启动盲目跳过 GET 用旧值覆盖服务端的更新。
    writeSyncMeta({ ownerEmail: email, pendingPush: false });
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
        const syncedAt = result.updatedAt ?? new Date().toISOString();
        writeSyncMeta({ ownerEmail: email, pendingPush: false, lastSyncedAt: syncedAt });
        setSyncStatus('synced', null, syncedAt);
      } catch (error) {
        if (requestSeq !== saveSeq) {
          return;
        }
        localDirty = true;
        writeSyncMeta({ ownerEmail: email, pendingPush: true });
        setSyncStatus('error', error instanceof Error ? error.message : '同步显示偏好失败。');
      }
    });
  saveQueue = queuedSave.then(
    () => undefined,
    () => undefined,
  );
  await queuedSave;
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

  // 上次推送失败留下的本地改动：跳过 GET，以本地为准直接推上去（本地优先自愈）。
  if (meta.pendingPush === true && meta.ownerEmail === ctx.email) {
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

    const remotePreferences = result.preferences;
    if (remotePreferences && Object.keys(remotePreferences).length > 0) {
      remoteSyncReady = true;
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
      }
      if (localDirty || hadPushDuringGet) {
        // 用户在 GET 返回前改过本地：保留本地并推上去自愈（对齐 buddy 的 hasLocalOverride）。
        await flushPush();
        return;
      }
      applyRemoteValues(remotePreferences);
      lastKnownRemoteSnapshot = serializeCurrentPayload();
      const syncedAt = result.updatedAt ?? new Date().toISOString();
      writeSyncMeta({ ownerEmail: ctx.email, pendingPush: false, lastSyncedAt: syncedAt });
      setSyncStatus('synced', null, syncedAt);
      // 服务端记录可能来自「schema 还漏字段」的旧版本客户端（`executionTraceMode` /
      // `showPinnedQuestion` 被 zod 剥除过），缺的键在这里补一次，避免用户换设备后
      // 那两项静默回落到默认值。best-effort：失败只 warn，不改已置为 synced 的状态。
      await backfillLegacyFields(ctx, remotePreferences, meta);
      return;
    }

    // 服务端无记录。
    remoteSyncReady = true;
    if (ownerMismatch) {
      // 本机 localStorage 属于另一个账号：重置为工厂默认，且不作为本账号的种子。
      applyFactoryDefaults();
      lastKnownRemoteSnapshot = serializeCurrentPayload();
      localDirty = false;
      writeSyncMeta({ ownerEmail: ctx.email, pendingPush: false });
      setSyncStatus('synced');
      return;
    }

    // 首次迁移：把本机现有设置作为种子推给服务端。
    localDirty = true;
    await flushPush();
  } catch (error) {
    if (ctx.signal?.aborted || !isCurrentScope(ctx)) {
      return;
    }
    // GET 失败时同步方向未知：标记 pendingPush，下次启动跳过 GET 以本地为准推送，
    // 与 flushPush 失败路径同一「本地优先」自愈语义。无条件标记——失败之后的本地
    // 编辑不会再触发成功同步，若只在 localDirty 时标记，离线编辑会在下次成功 GET
    // 后被远端值静默覆盖；代价是无本地编辑时多一次幂等 PUT（内容与远端一致）。
    writeSyncMeta({ ownerEmail: ctx.email, pendingPush: true });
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
  if (
    JSON.stringify(pickDisplayPreferenceValues(state)) ===
    JSON.stringify(pickDisplayPreferenceValues(prevState))
  ) {
    return;
  }
  schedulePush();
});

useUIStateStore.subscribe((state, prevState) => {
  if (isApplyingRemote) {
    return;
  }
  if (state.workbenchLayoutMode !== prevState.workbenchLayoutMode) {
    schedulePush();
    return;
  }
  // 置顶变化才推送：这是「用户意图」，必须跨端恢复；其它 uiState 变化（面板开关、
  // 标签页、宽度…）属于每端现场，由 workspace-state 通道负责，不该顺带把置顶推一遍
  // ——那会让另一端的置顶被这一端的旧数组覆盖。
  if (state.pinnedSessions !== prevState.pinnedSessions) {
    schedulePush();
  }
});
