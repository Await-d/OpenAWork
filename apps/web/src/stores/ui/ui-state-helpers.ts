import type { TerminalLayout } from '../../components/chat/terminal/layout/types.js';
import { createRandomUuid } from '@openAwork/web-client';
import type { WorkspaceIdentity } from '../../utils/session/session-grouping.js';
import type {
  SessionTab,
  SessionTabType,
  TitlebarTabSortMode,
  WorkbenchLayoutMode,
} from './ui-state-types.js';

export function normalizeWorkspacePath(path: string | null): string | null {
  const normalized = path?.trim() ?? '';
  return normalized.length > 0 ? normalized : null;
}

/**
 * 工作区身份归一化：路径去空白，空路径视为无效；连接 id 同样归一为
 * `null | 非空串`，让「无绑定」只有一种表示，避免去重时出现两个等价键。
 */
export function toWorkspaceIdentity(workspace: WorkspaceIdentity): WorkspaceIdentity | null {
  const workspacePath = normalizeWorkspacePath(workspace.workspacePath);
  if (!workspacePath) {
    return null;
  }

  const sshConnectionId = workspace.sshConnectionId?.trim() ?? '';
  return { workspacePath, sshConnectionId: sshConnectionId.length > 0 ? sshConnectionId : null };
}

/** 工作区身份的比较键：连接与路径全等才视为同一个工作区。 */
export function toWorkspaceIdentityKey(workspace: WorkspaceIdentity): string {
  return `${workspace.sshConnectionId ?? ''}\u0000${workspace.workspacePath}`;
}

export function isWorkspaceIdentityShape(value: unknown): value is WorkspaceIdentity {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const record = value as Record<string, unknown>;
  return (
    typeof record.workspacePath === 'string' &&
    (record.sshConnectionId === null || typeof record.sshConnectionId === 'string')
  );
}

/**
 * 持久化工作区列表的结构校验与旧格式归一化。
 *
 * v27 及更早版本存的是裸路径数组 `string[]`；v28 起改为身份对象。两种形态都要
 * 能安全读入：旧格式按**本地**工作区（无连接）归一，升级后闲置占位组不会凭空消失，
 * 而真正的远端工作区会在会话列表反推时补上正确的连接维度。
 *
 * 脏数据（手改存储、同版本残留）一律丢弃无效项并按身份去重，不让非法结构进入渲染期。
 */
export function normalizeWorkspaceIdentities(value: unknown): WorkspaceIdentity[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const identities: WorkspaceIdentity[] = [];
  const seenIdentityKeys = new Set<string>();

  for (const entry of value) {
    const identity =
      typeof entry === 'string'
        ? toWorkspaceIdentity({ workspacePath: entry, sshConnectionId: null })
        : isWorkspaceIdentityShape(entry)
          ? toWorkspaceIdentity(entry)
          : null;
    if (!identity) {
      continue;
    }

    const identityKey = toWorkspaceIdentityKey(identity);
    if (seenIdentityKeys.has(identityKey)) {
      continue;
    }

    seenIdentityKeys.add(identityKey);
    identities.push(identity);
  }

  return identities;
}

export function normalizeChatPath(path: string | null): string | null {
  if (!path) {
    return null;
  }

  const normalized = path.trim();
  if (!normalized.startsWith('/chat')) {
    return null;
  }

  return normalized;
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

export const DEFAULT_EXPANDED_DIRS_SESSION_KEY = '__default__';

/** 稳定引用：zustand selector 缺省返回它，避免每次渲染生成新数组触发重渲染。 */
export const EMPTY_EXPANDED_DIRS: readonly string[] = [];

export function normalizeExpandedDirsSessionKey(sessionKey: string | null | undefined): string {
  const trimmed = typeof sessionKey === 'string' ? sessionKey.trim() : '';
  return trimmed.length > 0 ? trimmed : DEFAULT_EXPANDED_DIRS_SESSION_KEY;
}

export function normalizeExpandedDirsBySession(value: unknown): Record<string, string[]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }

  const next: Record<string, string[]> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isStringArray(entry) && entry.length > 0) {
      next[key] = entry;
    }
  }
  return next;
}

export const DEFAULT_TERMINAL_PANEL_SESSION_KEY = '__default__';

/**
 * 会话桶键直接用规范化后的完整 chat path（`/chat` 与 `/chat/<id>` 因此天然分桶），
 * 不再解析 sessionId——少一处易错解析，且键与 lastChatPath 的形态一一对应。
 */
export function terminalPanelSessionKeyFor(lastChatPath: string | null): string {
  const normalized = lastChatPath?.trim() ?? '';
  return normalized.length > 0 ? normalized : DEFAULT_TERMINAL_PANEL_SESSION_KEY;
}

/** 终端面板停靠位置：底部抽屉 / 工作台左侧列 / 工作台右侧列。 */
export type TerminalPanelPosition = 'bottom' | 'left' | 'right';

/** 停靠位置的唯一事实来源：校验、菜单渲染都从这里取成员，禁止各处手写字面量。 */
export const TERMINAL_PANEL_POSITIONS: readonly TerminalPanelPosition[] = [
  'bottom',
  'left',
  'right',
];

/**
 * 持久化数据（用户可手改 localStorage）里的任何非成员值都必须退回底部：
 * 侧停靠会让外壳切到横向分栏，一个未知字符串穿到渲染期就是一处静默的布局错乱。
 */
export function isTerminalPanelPosition(value: unknown): value is TerminalPanelPosition {
  return TERMINAL_PANEL_POSITIONS.some((candidate) => candidate === value);
}

export const SIDE_PANEL_ACTIVE_TABS = [
  'review',
  'source',
  'agent',
  'background',
  'code',
  'preview',
  'context',
  'files',
  'browser',
] as const;

export type SidePanelActiveTab = (typeof SIDE_PANEL_ACTIVE_TABS)[number];

/** 未知 tab id 会把面板渲染成一个没有选中项的空白壳，载入期直接判非法。 */
export function isSidePanelActiveTab(value: unknown): value is SidePanelActiveTab {
  return SIDE_PANEL_ACTIVE_TABS.some((candidate) => candidate === value);
}

/** 停靠面板一级 tab 的缺省值：桶里没有记录（或值等于缺省）时都落到它。 */
export const DEFAULT_SIDE_PANEL_ACTIVE_TAB: SidePanelActiveTab = 'review';

/**
 * 写入单个会话桶。缺省值等价于「键不存在」（读取端统一 `?? review`），
 * 因此写缺省值时删除键——否则每次切会话都会给访问过的会话留一条默认记录，
 * 持久化数据无意义膨胀（与 `normalizeTerminalPanelOpenedBySession` 同价值观）。
 */
export function withSidePanelActiveTab(
  buckets: Record<string, SidePanelActiveTab>,
  key: string,
  tab: SidePanelActiveTab,
): Record<string, SidePanelActiveTab> {
  if (tab === DEFAULT_SIDE_PANEL_ACTIVE_TAB) {
    if (!(key in buckets)) {
      return buckets;
    }
    const next = { ...buckets };
    delete next[key];
    return next;
  }
  if (buckets[key] === tab) {
    return buckets;
  }
  return { ...buckets, [key]: tab };
}

/**
 * 逐桶校验 tab 成员：非法条目**整条丢弃**（该会话切回时回落 review），
 * 与 `normalizeTerminalPanelOpenedBySession` 同口径——保留垃圾只会让持久化膨胀。
 */
export function normalizeSidePanelActiveTabBySession(
  value: unknown,
): Record<string, SidePanelActiveTab> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }

  const next: Record<string, SidePanelActiveTab> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSidePanelActiveTab(entry)) {
      next[key] = entry;
    }
  }
  return next;
}

/**
 * 「窄视口降级为底部」的**唯一实现**：<768px 时工作台自身已经没有可让出的宽度，
 * 侧停靠会把对话区挤到不可用，因此面板与外壳共用这一条判据（两者各自只负责
 * 用既有 hook 拿到 isNarrowViewport），避免同一规则出现两份可能漂移的写法。
 */
export function resolveEffectiveTerminalPanelPosition(
  position: TerminalPanelPosition,
  isNarrowViewport: boolean,
): TerminalPanelPosition {
  return isNarrowViewport ? 'bottom' : position;
}

/**
 * 桶值非布尔直接丢弃，而不是归一为 false：false 与「键不存在」在读取端语义等价，
 * 保留垃圾值只会让持久化数据膨胀。
 */
export function normalizeTerminalPanelOpenedBySession(value: unknown): Record<string, boolean> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }

  const next: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'boolean') {
      next[key] = entry;
    }
  }
  return next;
}

/**
 * 快捷终端「上次激活的 tab」按会话分桶的载入期校验。
 *
 * 值语义：`string` = 用户在该会话里显式点选的终端 id；键缺失 = 没有选择
 * （渲染期回落到「最新那个」）。因此**不存 `null`**——写 null 与删键等价，
 * 前者只会让持久化膨胀（与 `setTerminalLayoutForSession` 同口径）。
 *
 * 非字符串条目整条丢弃：该会话回落自动选择，不影响其它会话。
 */
export function normalizeTerminalActiveIdBySession(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) return {};

  const next: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      next[key] = entry;
    }
  }
  return next;
}

/**
 * 终端布局载入期结构校验的三道硬限制。
 *
 * localStorage 是用户可写介质，持久化数据可能被手工篡改成**深递归炸弹**或超大对象；
 * 递归校验若不预算，会在水合阶段爆栈 / 长时间占满主线程。三条限制在递归前先建立，
 * 任一违反即**丢弃该会话的布局**（不抛错，只 warn 一次）——脏数据只该让该会话退回
 * 单组，不该阻断整个 store 水合。
 */
export const TERMINAL_LAYOUT_MAX_DEPTH = 32;
export const TERMINAL_LAYOUT_MAX_NODES = 64;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface TerminalLayoutBudget {
  /** 剩余可计数的节点预算，递归过程中递减；归零即中止。 */
  nodes: number;
}

/** pane：`terminalIds` 非空字符串数组且 `activeTerminalId` ∈ `terminalIds`。 */
export function isValidTerminalPaneShape(node: Record<string, unknown>): boolean {
  if (typeof Reflect.get(node, 'id') !== 'string') return false;
  const terminalIds = Reflect.get(node, 'terminalIds');
  if (!Array.isArray(terminalIds) || terminalIds.length === 0) return false;
  if (!terminalIds.every((terminalId) => typeof terminalId === 'string')) return false;
  const activeTerminalId = Reflect.get(node, 'activeTerminalId');
  return typeof activeTerminalId === 'string' && terminalIds.includes(activeTerminalId);
}

export function isValidTerminalSplitShape(
  node: Record<string, unknown>,
  depth: number,
  budget: TerminalLayoutBudget,
): boolean {
  if (typeof Reflect.get(node, 'id') !== 'string') return false;
  const direction = Reflect.get(node, 'direction');
  if (direction !== 'row' && direction !== 'column') return false;
  // 硬限制三：`ratio` 必须是有限数（NaN / ±Infinity / 非 number 一律非法）。
  const ratio = Reflect.get(node, 'ratio');
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return false;
  const children = Reflect.get(node, 'children');
  if (!Array.isArray(children) || children.length !== 2) return false;
  const [left, right] = children;
  return (
    isValidTerminalLayoutNodeShape(left, depth + 1, budget) &&
    isValidTerminalLayoutNodeShape(right, depth + 1, budget)
  );
}

export function isValidTerminalLayoutNodeShape(
  value: unknown,
  depth: number,
  budget: TerminalLayoutBudget,
): boolean {
  // 硬限制一（最大深度）与二（最大节点数）先于任何对象访问，避免深链 / 巨物。
  if (depth > TERMINAL_LAYOUT_MAX_DEPTH) return false;
  if (budget.nodes <= 0) return false;
  if (!isPlainRecord(value)) return false;
  budget.nodes -= 1;

  const kind = Reflect.get(value, 'kind');
  if (kind === 'pane') return isValidTerminalPaneShape(value);
  if (kind === 'split') return isValidTerminalSplitShape(value, depth, budget);
  return false;
}

export function isValidTerminalLayoutShape(value: unknown): boolean {
  if (value === null) return true;
  return isValidTerminalLayoutNodeShape(value, 1, { nodes: TERMINAL_LAYOUT_MAX_NODES });
}

/**
 * 逐桶做结构校验：非法形状的桶**整条丢弃**（该会话回到「无分屏」）并 warn 一次。
 * 与 normalizeTerminalPanelOpenedBySession 同口径：保留垃圾只会让持久化膨胀。
 * 注意这里只做**形状**校验，不做归一（ratio 合法性交给 layout/normalize.ts 渲染期处理）。
 */
export function normalizeTerminalLayoutBySession(
  value: unknown,
): Record<string, TerminalLayout | null> {
  if (!isPlainRecord(value)) return {};

  const next: Record<string, TerminalLayout | null> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isValidTerminalLayoutShape(entry)) {
      next[key] = entry as TerminalLayout;
    } else {
      console.warn(`[uiState] 丢弃结构非法的终端布局桶: ${key}`);
    }
  }
  return next;
}

export function isWorkbenchLayoutMode(value: unknown): value is WorkbenchLayoutMode {
  return value === 'classic' || value === 'fusion';
}

/**
 * 标签栏排序模式的同源校验。
 *
 * 载入期（`merge`）与远端回灌（`applyRemoteValues`）都要用它挡脏值：
 * 非法值一律回落 `manual`，而不是让渲染层拿到一个未知字符串后「看起来像
 * 没排序」——那种静默降级比报错更难排查。
 */
export function isTitlebarTabSortMode(value: unknown): value is TitlebarTabSortMode {
  return value === 'manual' || value === 'recency';
}

/**
 * 置顶工作区键列表归一：非字符串 / 空串丢弃，去重且保留首次出现的顺序。
 *
 * 顺序即「置顶优先级」，不能排序；去重是为了防手改存储把同一工作区叠两次
 * （会让标签栏分组前置出现两个槽位，视觉上像丢了排序）。
 */
export function normalizePinnedWorkspaceKeys(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const next: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const key = entry.trim();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

export const SESSIONS_LIST_PANE_MIN_WIDTH = 260;
export const SESSIONS_LIST_PANE_MAX_WIDTH = 520;
export const SESSIONS_LIST_PANE_DEFAULT_WIDTH = 320;
export const SIDEBAR_PANEL_MIN_WIDTH = 244;
export const SIDEBAR_PANEL_MAX_WIDTH = 480;
export const SIDEBAR_PANEL_DEFAULT_WIDTH = 288;
export const REVIEW_PANEL_MIN_WIDTH = 300;
export const REVIEW_PANEL_MAX_WIDTH = 640;
export const REVIEW_PANEL_DEFAULT_WIDTH = 400;
export const FUSION_DOCK_SPLIT_MIN_PERCENT = 20;
export const FUSION_DOCK_SPLIT_MAX_PERCENT = 55;
export const FUSION_DOCK_SPLIT_DEFAULT_PERCENT = 35;
export const TERMINAL_PANEL_MIN_HEIGHT = 120;
export const TERMINAL_PANEL_MAX_HEIGHT = 360;
export const TERMINAL_PANEL_DEFAULT_HEIGHT = 160;
/** 视口相对上限：面板最多占视口 72%，永远给聊天区留 ≥28%。 */
export const TERMINAL_PANEL_VIEWPORT_MAX_RATIO = 0.72;
/** 视口相对默认高度：对齐 VS Code「面板约占编辑区 1/3」。 */
export const TERMINAL_PANEL_VIEWPORT_DEFAULT_RATIO = 0.35;
/** 高度绝对上限：再高已接近全屏，拖拽与持久化共享同一个天花板。 */
export const TERMINAL_PANEL_ABSOLUTE_MAX_HEIGHT = 900;
/** min 之上的最小 headroom，保证极矮视口下 max 仍高于 min。 */
export const TERMINAL_PANEL_MIN_HEADROOM = 120;
/** default 相对 min 的最小 headroom，保证 default 与 min 不会挤在一起。 */
export const TERMINAL_PANEL_MIN_DEFAULT_HEADROOM = 40;

export function createTabId(prefix: SessionTabType): string {
  return `${prefix}-${createRandomUuid()}`;
}

export function normalizeTabTitle(title: string, fallback: string): string {
  const normalized = title.trim();
  return normalized.length > 0 ? normalized : fallback;
}

export function createSessionTab(
  id: string,
  sessionId: string,
  title: string,
  workspacePath: string | undefined,
): SessionTab {
  const now = Date.now();
  const baseTab = {
    id,
    type: 'session',
    sessionId,
    title: normalizeTabTitle(title, `会话 ${sessionId.slice(0, 8)}`),
    createdAt: now,
    // 新建即激活：上限淘汰要靠它判断「谁最久没用过」。
    lastActiveAt: now,
  } satisfies SessionTab;

  return workspacePath ? { ...baseTab, workspacePath } : baseTab;
}

export function createTeamSessionTab(
  id: string,
  sessionId: string,
  title: string,
  teamWorkspaceId?: string | null,
): SessionTab {
  const now = Date.now();
  const normalizedWorkspaceId = teamWorkspaceId?.trim() ?? '';
  const baseTab = {
    id,
    type: 'session',
    sessionId,
    title: normalizeTabTitle(title, `团队会话 ${sessionId.slice(0, 8)}`),
    createdAt: now,
    lastActiveAt: now,
  } satisfies SessionTab;

  return normalizedWorkspaceId.length > 0
    ? { ...baseTab, teamWorkspaceId: normalizedWorkspaceId }
    : baseTab;
}

export function createDraftTab(id: string, workspacePath: string | undefined): SessionTab {
  const now = Date.now();
  const baseTab = {
    id,
    type: 'draft',
    title: '新会话',
    createdAt: now,
    lastActiveAt: now,
  } satisfies SessionTab;

  return workspacePath ? { ...baseTab, workspacePath } : baseTab;
}

export function isSessionTab(value: unknown): value is SessionTab {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const type = Reflect.get(value, 'type');
  if (type !== 'session' && type !== 'draft') {
    return false;
  }

  if (
    typeof Reflect.get(value, 'id') !== 'string' ||
    typeof Reflect.get(value, 'title') !== 'string'
  ) {
    return false;
  }

  if (typeof Reflect.get(value, 'createdAt') !== 'number') {
    return false;
  }

  if (type === 'session' && typeof Reflect.get(value, 'sessionId') !== 'string') {
    return false;
  }

  const workspacePath = Reflect.get(value, 'workspacePath');
  if (typeof workspacePath !== 'undefined' && typeof workspacePath !== 'string') {
    return false;
  }

  const teamWorkspaceId = Reflect.get(value, 'teamWorkspaceId');
  return typeof teamWorkspaceId === 'undefined' || typeof teamWorkspaceId === 'string';
}

/**
 * 顶部标签栏同时打开的标签上限（**唯一来源**）。
 *
 * 这个数字过去只写在 `normalizePersistedTabs` 的 `slice(0, 12)` 里，运行时
 * `addSessionTab` 完全不认它 —— 一次会话里能开到 20+ 个标签，刷新后只剩前 12 个，
 * 第 13 个起静默消失，`activeTabId` 还会被重置成第一个标签（观感：标签被吞 + 跳到
 * 别的会话）。同一份数据在「内存」和「存储」两套上限，用户看到的行为就是随机的。
 *
 * 现在的语义：12 是**软上限**，运行时与恢复期同源（都读这个常量）。超限时淘汰
 * 「最久未激活、且不是当前激活、且未被置顶」的标签（见 `enforceTitlebarTabLimit`）；
 * 没有可淘汰的候选时（全被置顶 / 只剩激活标签）允许暂时超出 —— 绝不踢掉用户明确
 * 表达过意愿的标签，也不让新标签无处安放。
 */
export const TITLEBAR_MAX_OPEN_TABS = 12;

/**
 * 持久化标签的恢复口径：保结构、保顺序、保激活项。
 *
 * 超过上限时优先保住 `activeTabId` 指向的那个标签 —— 它被截掉的话，调用方的兜底
 * 逻辑只能把激活态落到第一个标签上，用户刷新一次就「换个会话继续」，比丢一个后台
 * 标签更糟。被牺牲的是 kept 里最靠后的非激活标签。
 */
export function normalizePersistedTabs(value: unknown, activeTabId?: string | null): SessionTab[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const tabs = value.filter(isSessionTab);
  if (tabs.length <= TITLEBAR_MAX_OPEN_TABS) {
    return tabs;
  }

  const kept = tabs.slice(0, TITLEBAR_MAX_OPEN_TABS);
  const active = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined;
  if (!active || kept.some((tab) => tab.id === active.id)) {
    return kept;
  }

  const dropped = kept.findLast((tab) => tab.id !== active.id);
  if (!dropped) {
    return kept;
  }

  const keepIds = new Set(kept.map((tab) => tab.id));
  keepIds.delete(dropped.id);
  keepIds.add(active.id);
  // 按原数组顺序回填：截断不该打乱「打开顺序」，那是 reorderTabs 的下标语义。
  return tabs.filter((tab) => keepIds.has(tab.id));
}

/** 标签的「最近激活时刻」；旧持久化数据 / 从未激活过时退化为创建时刻。 */
function tabRecency(tab: SessionTab): number {
  return typeof tab.lastActiveAt === 'number' && Number.isFinite(tab.lastActiveAt)
    ? tab.lastActiveAt
    : tab.createdAt;
}

export interface TitlebarTabLimitOptions {
  /** 刚打开 / 即将激活的标签 id：永不淘汰（否则新标签自己会被自己的加入挤掉）。 */
  readonly keepTabId: string;
  /**
   * 受保护标签判定（置顶会话等用户明确表达过意愿的标签）。
   * 返回 true 的标签不参与淘汰。
   */
  readonly isProtected?: (tab: SessionTab) => boolean;
}

export interface TitlebarTabLimitResult {
  readonly tabs: SessionTab[];
  /** 本次被淘汰的标签（按「越旧越先」排列），调用方据此提示用户。 */
  readonly evicted: SessionTab[];
}

/**
 * 把标签数量收敛到 `TITLEBAR_MAX_OPEN_TABS` 之内（软上限）。
 *
 * 淘汰顺序固定为「最久未激活优先」，且跳过 `keepTabId` 与受保护标签。候选不足时
 * 允许超出而不是报错或强行踢人 —— 上限的目的是控规模，不是替用户关掉他在意的会话。
 */
export function enforceTitlebarTabLimit(
  tabs: readonly SessionTab[],
  { keepTabId, isProtected }: TitlebarTabLimitOptions,
): TitlebarTabLimitResult {
  if (tabs.length <= TITLEBAR_MAX_OPEN_TABS) {
    return { tabs: [...tabs], evicted: [] };
  }

  const candidates = tabs
    .filter((tab) => tab.id !== keepTabId && !isProtected?.(tab))
    .sort((left, right) => tabRecency(left) - tabRecency(right));

  const evicted = candidates.slice(0, tabs.length - TITLEBAR_MAX_OPEN_TABS);
  if (evicted.length === 0) {
    return { tabs: [...tabs], evicted: [] };
  }

  const evictedIds = new Set(evicted.map((tab) => tab.id));
  return { tabs: tabs.filter((tab) => !evictedIds.has(tab.id)), evicted };
}

interface TabClosure {
  readonly tabs: SessionTab[];
  readonly activeTabId: string | null;
  readonly nextActiveTab: SessionTab | null;
  readonly closedSessionIds: readonly string[];
}

/**
 * 批量关闭标签页的公共计算：命中不到任何标签时返回 null，让调用方保持原有语义
 * （不做任何状态变更、返回当前激活标签）。
 *
 * 激活标签的落点优先保持原激活标签；若它也在关闭集合里，则退到最靠左被关闭位置
 * 的幸存标签，再退到列表末位。
 */
export function computeTabClosure(
  tabs: readonly SessionTab[],
  activeTabId: string | null,
  shouldClose: (tab: SessionTab) => boolean,
): TabClosure | null {
  const closingTabs = tabs.filter(shouldClose);
  if (closingTabs.length === 0) {
    return null;
  }

  const nextTabs = tabs.filter((tab) => !shouldClose(tab));
  const firstClosingIndex = tabs.findIndex(shouldClose);
  const activeTabStillOpen = nextTabs.find((tab) => tab.id === activeTabId) ?? null;
  const nextActiveTab =
    activeTabStillOpen ?? nextTabs[Math.min(firstClosingIndex, nextTabs.length - 1)] ?? null;

  return {
    tabs: nextTabs,
    activeTabId: nextActiveTab?.id ?? null,
    nextActiveTab,
    closedSessionIds: closingTabs
      .map((tab) => tab.sessionId)
      .filter(
        (sessionId): sessionId is string => typeof sessionId === 'string' && sessionId.length > 0,
      ),
  };
}

export function mergeClosedSessionTabIds(previous: string[], next: readonly string[]): string[] {
  if (next.length === 0) {
    return previous;
  }

  return Array.from(new Set([...previous, ...next]));
}

export function clampSessionsListPaneWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return SESSIONS_LIST_PANE_DEFAULT_WIDTH;
  }
  return Math.min(
    SESSIONS_LIST_PANE_MAX_WIDTH,
    Math.max(SESSIONS_LIST_PANE_MIN_WIDTH, Math.round(width)),
  );
}

export const SESSIONS_LIST_PANE_WIDTH_BOUNDS = {
  min: SESSIONS_LIST_PANE_MIN_WIDTH,
  max: SESSIONS_LIST_PANE_MAX_WIDTH,
  default: SESSIONS_LIST_PANE_DEFAULT_WIDTH,
} as const;

export function clampSidebarPanelWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return SIDEBAR_PANEL_DEFAULT_WIDTH;
  }

  return Math.min(SIDEBAR_PANEL_MAX_WIDTH, Math.max(SIDEBAR_PANEL_MIN_WIDTH, Math.round(width)));
}

export const SIDEBAR_PANEL_WIDTH_BOUNDS = {
  min: SIDEBAR_PANEL_MIN_WIDTH,
  max: SIDEBAR_PANEL_MAX_WIDTH,
  default: SIDEBAR_PANEL_DEFAULT_WIDTH,
} as const;

export function clampReviewPanelWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return REVIEW_PANEL_DEFAULT_WIDTH;
  }

  return Math.min(REVIEW_PANEL_MAX_WIDTH, Math.max(REVIEW_PANEL_MIN_WIDTH, Math.round(width)));
}

export const REVIEW_PANEL_WIDTH_BOUNDS = {
  min: REVIEW_PANEL_MIN_WIDTH,
  max: REVIEW_PANEL_MAX_WIDTH,
  default: REVIEW_PANEL_DEFAULT_WIDTH,
} as const;

export function clampFusionDockSplitPos(percent: number): number {
  if (!Number.isFinite(percent)) {
    return FUSION_DOCK_SPLIT_DEFAULT_PERCENT;
  }

  return Math.min(
    FUSION_DOCK_SPLIT_MAX_PERCENT,
    Math.max(FUSION_DOCK_SPLIT_MIN_PERCENT, Math.round(percent)),
  );
}

export const FUSION_DOCK_SPLIT_BOUNDS = {
  min: FUSION_DOCK_SPLIT_MIN_PERCENT,
  max: FUSION_DOCK_SPLIT_MAX_PERCENT,
  default: FUSION_DOCK_SPLIT_DEFAULT_PERCENT,
} as const;

export function clampTerminalPanelHeight(height: number): number {
  if (!Number.isFinite(height)) {
    return TERMINAL_PANEL_DEFAULT_HEIGHT;
  }

  return Math.min(
    TERMINAL_PANEL_MAX_HEIGHT,
    Math.max(TERMINAL_PANEL_MIN_HEIGHT, Math.round(height)),
  );
}

export const TERMINAL_PANEL_HEIGHT_BOUNDS = {
  min: TERMINAL_PANEL_MIN_HEIGHT,
  max: TERMINAL_PANEL_MAX_HEIGHT,
  default: TERMINAL_PANEL_DEFAULT_HEIGHT,
} as const;

export interface TerminalPanelHeightBounds {
  min: number;
  max: number;
  default: number;
}

/**
 * 终端面板高度的单一事实来源：硬编码 px 在 768 与 1440 视口上不可能同时合理，
 * 所以按视口算 bounds。视口不可用（非有限数 / ≤0）时回落到静态
 * TERMINAL_PANEL_HEIGHT_BOUNDS，行为与升级前一致。
 */
export function resolveTerminalPanelHeightBounds(
  viewportHeight: number,
): TerminalPanelHeightBounds {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return { ...TERMINAL_PANEL_HEIGHT_BOUNDS };
  }

  const max = Math.min(
    TERMINAL_PANEL_ABSOLUTE_MAX_HEIGHT,
    Math.max(
      TERMINAL_PANEL_MIN_HEIGHT + TERMINAL_PANEL_MIN_HEADROOM,
      Math.round(viewportHeight * TERMINAL_PANEL_VIEWPORT_MAX_RATIO),
    ),
  );
  const defaultHeight = Math.min(
    max,
    Math.max(
      TERMINAL_PANEL_MIN_HEIGHT + TERMINAL_PANEL_MIN_DEFAULT_HEADROOM,
      Math.round(viewportHeight * TERMINAL_PANEL_VIEWPORT_DEFAULT_RATIO),
    ),
  );

  return { min: TERMINAL_PANEL_MIN_HEIGHT, max, default: defaultHeight };
}

export function clampTerminalPanelHeightToBounds(
  height: number,
  bounds: TerminalPanelHeightBounds,
): number {
  if (!Number.isFinite(height)) {
    return bounds.default;
  }

  return Math.min(bounds.max, Math.max(bounds.min, Math.round(height)));
}

/**
 * 持久化域 bounds：上限取绝对上限而不是渲染域的视口相对 max。拖拽写入的值不随
 * 视口裁剪——1440 屏拖到 700 的偏好在小窗口仍存着，换回大屏即恢复；渲染期再按
 * 当前视口钳制（见 TerminalPanel）。若这里也用视口 max，高屏拉出的高度会被打回 360。
 */
export const TERMINAL_PANEL_STORAGE_HEIGHT_BOUNDS: TerminalPanelHeightBounds = {
  min: TERMINAL_PANEL_MIN_HEIGHT,
  max: TERMINAL_PANEL_ABSOLUTE_MAX_HEIGHT,
  default: TERMINAL_PANEL_DEFAULT_HEIGHT,
};

/** 面板自身 chrome：32px 面板级页签行 + 1px 上边框 + 余量，向上取整 40；hint/error 是绝对定位浮层不占高度。 */
export const TERMINAL_PANEL_CHROME_HEIGHT = 40;
/** 单个 pane 可用下限：≈6 行输出 + 一条 pane 级 tab 条（30px）；低于此前分屏只剩 1–2 行（160/2 ≈ 65px/pane）。 */
export const TERMINAL_MIN_PANE_HEIGHT = 120;

/**
 * 分屏下限抬升：paneCount 个 pane 各需 TERMINAL_MIN_PANE_HEIGHT，加上面板 chrome。
 * 抬升是派生的、不落盘——取消拆分后 paneCount 回 1，用户原本记住的高度自然恢复。
 */
export function resolveTerminalPanelHeightWithPaneFloor(
  height: number,
  paneCount: number,
  bounds: TerminalPanelHeightBounds,
): number {
  const resolved = clampTerminalPanelHeightToBounds(height, bounds);
  if (!Number.isFinite(paneCount) || paneCount <= 1) {
    return resolved;
  }

  const paneFloor = TERMINAL_PANEL_CHROME_HEIGHT + Math.ceil(paneCount) * TERMINAL_MIN_PANE_HEIGHT;
  return clampTerminalPanelHeightToBounds(Math.max(resolved, paneFloor), bounds);
}
