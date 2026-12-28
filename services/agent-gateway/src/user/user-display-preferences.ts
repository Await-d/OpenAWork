import { z } from 'zod';
import { sqliteGet, sqliteRun } from '../infra/db.js';

interface UserSettingRow {
  value: string;
}

export const USER_DISPLAY_PREFERENCES_KEY = 'user_display_preferences_v1';

/**
 * 显示偏好的完整字段口径。字段与 Web 端 `display-preferences` store
 * （apps/web/src/stores/settings/display-preferences.ts）的
 * `pickDisplayPreferenceValues` 逐一对应，`workbenchLayoutMode` 对应 uiState store 的工作台布局。
 *
 * **新增字段时必须同步两处**：客户端 `pickDisplayPreferenceValues` 与本 schema。
 * `userDisplayPreferencesUpdateSchema` 是 `.partial()`（zod 默认 strip 未知键），
 * 漏在这里的字段不会报错——它会被**静默剥除**，PUT 看着成功、GET 永远拿不到，
 * 表现为「这项设置在换设备后自己变回默认」（`executionTraceMode` 与
 * `showPinnedQuestion` 就这样长期漏同步过）。
 */
export const userDisplayPreferencesPayloadSchema = z.object({
  // 消息元信息
  showMessageTimestamps: z.boolean(),
  showProviderLabel: z.boolean(),
  showModelName: z.boolean(),
  showDuration: z.boolean(),
  showStopReason: z.boolean(),
  showTokenBreakdown: z.boolean(),
  showEstimatedTokens: z.boolean(),
  showRequestIndex: z.boolean(),
  showToolCount: z.boolean(),
  showMetaLine: z.boolean(),
  /**
   * 统计信息展示范围：`latest` 只在最新一条助手消息上展示，`all` 每条都展示。
   * 缺省（老客户端未上报）时由客户端本地默认值兜底，服务端不强制补默认。
   */
  metaLineScope: z.enum(['latest', 'all']),
  // 消息布局
  messageLayout: z.enum(['unified', 'split']),
  /**
   * 消息列的可读宽度上限（cap）。
   *
   * `mode: 'auto'` 走容器占比自适应，`'fixed'` 用 `px` 作上限；`px` 在 auto 下
   * 只是「切回 fixed 时的记忆值」。语义与客户端 `ChatColumnWidth` 一一对应。
   *
   * `.int().min().max()` 是**纵深防御**：客户端 sanitizer 已经 clamp 过，这里再挡
   * 一次脏值，避免别的客户端 / 手写请求把越界宽度写进记录。边界值必须与客户端
   * `CHAT_COLUMN_WIDTH_MIN_PX` / `CHAT_COLUMN_WIDTH_MAX_PX` 同值。
   *
   * 不加 `.default()`：`.partial()` 已让整键可缺省，补默认会让「老客户端没上报」
   * 与「用户显式选了 auto」在服务端变得不可区分。
   */
  chatColumnWidth: z.object({
    mode: z.enum(['auto', 'fixed']),
    px: z.number().int().min(420).max(1600),
  }),
  // 推理与工具调用
  showReasoningBlock: z.boolean(),
  reasoningExpandedByDefault: z.boolean(),
  toolCallsExpandedByDefault: z.boolean(),
  toolExpandedOverrides: z.object({
    bash: z.boolean(),
    fileEdit: z.boolean(),
    fileRead: z.boolean(),
    mcp: z.boolean(),
    skill: z.boolean(),
    web: z.boolean(),
    batch: z.boolean(),
    other: z.boolean(),
  }),
  /**
   * 执行过程的折叠档位（设置页「消息展示 → 折叠执行过程」）。
   * 可选值与客户端 `EXECUTION_TRACE_DISPLAY_MODES` 保持一一对应。
   */
  executionTraceMode: z.enum([
    'never-collapse',
    'collapse-after-answer',
    'collapse-always',
    'minimal',
  ]),
  /**
   * 执行过程折叠头是否使用紧凑统计行（「+ N 命令 · M 编辑 · K 思考」）。
   * 与客户端 `executionTraceCompactStats` 一一对应；缺省时由客户端本地默认值兜底。
   */
  executionTraceCompactStats: z.boolean(),
  // 对话模式
  defaultDialogueMode: z.enum(['clarify', 'coding', 'programmer']),
  // 输入区
  showComposerStatsBar: z.boolean(),
  showVoiceInputButton: z.boolean(),
  // 界面元素显隐
  showCommandPaletteButton: z.boolean(),
  showGatewayStatusIndicator: z.boolean(),
  showTerminalButton: z.boolean(),
  /** 聊天页顶部「当前提问」吸顶条的显隐。 */
  showPinnedQuestion: z.boolean(),
  /** 是否折叠超长消息正文（超过 1500 字符裁到 ~60vh 并显示「展开全部 · N 字符」）。 */
  foldLongMessages: z.boolean(),
  // 外观
  themeMode: z.enum(['system', 'light', 'dark']),
  /**
   * 主题风格。成员必须与 Web 端 `theme-storage.ts` 的 `VALID_STYLES`
   * （即 `ThemeStyle` 联合类型）**逐字同集同序**。
   *
   * 这不是普通枚举校验：`themeStyle` 的值非法会让**整个** PUT 载荷被拒绝（400），
   * 连带这一次提交里的 `pinnedSessions` / `pinnedWorkspaces` / `titlebarTabSortMode`
   * 一起不落库——表现为「换季主题后，主题和置顶在别的设备上一起丢了」，而客户端只会
   * 把失败记成一次普通同步失败。
   *
   * 历史事故：前端从 8 套基础主题扩到 18 套（新增 spring / summer / autumn / winter /
   * new-year / spring-festival / valentine / mid-autumn / halloween / christmas）时，
   * 本 schema 没跟上，于是选中任一季节主题后每次偏好变更都稳定 400。
   * **新增一套主题时必须同改此处**，与 `index.css` / `theme-storage.ts` /
   * `display-preferences.ts` / 设置页 `THEME_STYLE_OPTIONS` / `index.html` 首屏一起同步。
   */
  themeStyle: z.enum([
    'nebula',
    'aurora',
    'linear',
    'forest',
    'sakura',
    'carbon',
    'sunset',
    'ocean',
    'spring',
    'summer',
    'autumn',
    'winter',
    'new-year',
    'spring-festival',
    'valentine',
    'mid-autumn',
    'halloween',
    'christmas',
  ]),
  fileIconTheme: z.enum(['material', 'minimal']),
  // 工作台布局（存储于前端 uiState store）
  workbenchLayoutMode: z.enum(['classic', 'fusion']),
  /**
   * 置顶会话 id 列表（用户意图，跨设备恢复）。
   *
   * 语义是「整包替换」：客户端提交的是它当前完整的置顶集合。**不要**改成服务端
   * 并集合并——取消置顶无法用并集表达（取消后下一次 GET 会把被取消的那条并回来）。
   *
   * 为什么放在这里而不是 `/settings/workspace-state`：那份现场快照是整包 LWW，
   * 另一端的任意一次 UI 变化都会把置顶覆盖成旧值；本通道是字段级部分更新，且
   * 客户端只在置顶真的变化时推送。
   */
  pinnedSessions: z.array(z.string()),
  /**
   * 顶部标签栏的排序模式：`manual` 保持打开顺序 + 拖拽结果，`recency` 按会话最近
   * 活跃（`updated_at` 降序）自动排列。属于跨端偏好（同一账号在桌面 / 网页看到的
   * 标签顺序应一致），因此与 `pinnedSessions` 同走本通道。
   */
  titlebarTabSortMode: z.enum(['manual', 'recency']),
  /**
   * 置顶工作区键列表（`getWorkspaceGroupKey(workspacePath, sshConnectionId)` 的输出）。
   *
   * 与 `pinnedSessions` 同为**整包替换**语义（取消置顶只能靠整包表达，服务端不做并集
   * 合并），因此客户端推送前同样要过「本机是否可信」的守卫。
   */
  pinnedWorkspaces: z.array(z.string()),
});

/**
 * PUT 语义为部分更新：客户端可以只提交变化字段，服务端读旧合并。
 * 不做 `.default()`——「服务端没存过的字段」保持缺省，客户端据此保留本机值，
 * 保证前后端版本错位时不互相清空对方未知的字段。
 */
export const userDisplayPreferencesUpdateSchema = userDisplayPreferencesPayloadSchema.partial();

export type UserDisplayPreferencesPayload = z.infer<typeof userDisplayPreferencesPayloadSchema>;

export type UserDisplayPreferencesUpdateInput = z.infer<typeof userDisplayPreferencesUpdateSchema>;

const storedDisplayPreferencesSchema = userDisplayPreferencesUpdateSchema.extend({
  updatedAt: z.string().optional(),
});

export interface StoredUserDisplayPreferences {
  preferences: UserDisplayPreferencesUpdateInput;
  updatedAt: string | null;
}

/**
 * 整条记录校验失败时的兜底：逐字段回收合法值。
 *
 * 为什么需要：`storedDisplayPreferencesSchema` 是**整条**校验，任何单个字段值随版本
 * 演进失效（例如某个主题风格被移除、某枚举改名）都会让整份记录 `safeParse` 失败，
 * 于是 `loadUserDisplayPreferences` 返回 `null` —— 客户端会把「无记录」理解成新账号，
 * 用本机的出厂默认值做种子全量覆盖，把置顶列表与所有偏好一次抹掉。
 * 逐字段回收保证「坏一个字段只丢那一个」，其余照常恢复。
 */
function salvageDisplayPreferences(parsed: unknown): StoredUserDisplayPreferences | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const shape = userDisplayPreferencesPayloadSchema.shape;
  const preferences: Record<string, unknown> = {};
  for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const fieldResult = shape[key].safeParse(record[key]);
    if (fieldResult.success) {
      preferences[key] = fieldResult.data;
    }
  }
  if (Object.keys(preferences).length === 0) {
    // 一个可用字段都没有：等同「无记录」，交给客户端种子自愈。
    return null;
  }
  const updatedAt = typeof record['updatedAt'] === 'string' ? record['updatedAt'] : null;
  return { preferences, updatedAt };
}

/**
 * 读取显示偏好；无记录或存储行损坏时返回 `null`（由客户端种子自愈，不抛错）。
 */
export function loadUserDisplayPreferences(userId: string): StoredUserDisplayPreferences | null {
  const row = sqliteGet<UserSettingRow>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`,
    [userId, USER_DISPLAY_PREFERENCES_KEY],
  );
  if (!row) {
    return null;
  }

  try {
    const parsed = JSON.parse(row.value) as unknown;
    const result = storedDisplayPreferencesSchema.safeParse(parsed);
    if (!result.success) {
      return salvageDisplayPreferences(parsed);
    }
    const { updatedAt, ...preferences } = result.data;
    return { preferences, updatedAt: updatedAt ?? null };
  } catch {
    return null;
  }
}

export function saveUserDisplayPreferences(
  userId: string,
  patch: UserDisplayPreferencesUpdateInput,
): StoredUserDisplayPreferences {
  const existing = loadUserDisplayPreferences(userId);
  const nextPreferences: UserDisplayPreferencesUpdateInput = {
    ...(existing?.preferences ?? {}),
    ...patch,
  };
  const updatedAt = new Date().toISOString();

  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [userId, USER_DISPLAY_PREFERENCES_KEY, JSON.stringify({ ...nextPreferences, updatedAt })],
  );

  return { preferences: nextPreferences, updatedAt };
}
