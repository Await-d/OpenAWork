import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { DialogueMode } from '@openAwork/shared';
import type { FileIconThemeId } from '@openAwork/shared-ui';
import {
  writeThemeStyle as storageWriteThemeStyle,
  writeThemeMode as storageWriteThemeMode,
  readThemeStyle as storageReadThemeStyle,
  readThemeMode as storageReadThemeMode,
} from './theme-storage.js';

/**
 * 主题模式。
 * - `system`：跟随系统 prefers-color-scheme
 * - `light`：强制浅色
 * - `dark`：强制深色
 */
export type ThemeMode = 'system' | 'light' | 'dark';

/**
 * 主题风格。
 * - `carbon`：纯碳灰 + 电光蓝（项目默认）
 * - `nebula`：靛青+琥珀四色系
 * - `aurora`：极光毛玻璃 + 渐变
 * - `linear`：极简精致 + 单一靛蓝
 * - `forest`：森林墨绿 + 暖橙
 * - `sakura`：樱花粉墨 + 玫红
 * - `sunset`：暮光紫橙 + 落日金
 * - `ocean`：深海青蓝 + 珊瑚
 */
export type ThemeStyle =
  'nebula' | 'aurora' | 'linear' | 'forest' | 'sakura' | 'carbon' | 'sunset' | 'ocean';

/**
 * 工具折叠类别——按用户可感知的工具类型分组，控制聊天页面中各类型工具调用的默认展开/折叠行为。
 * - `bash`：Shell 命令（bash / interactive_bash）
 * - `fileEdit`：文件写入/编辑（write / edit / multi_edit / patch / hash_edit）
 * - `fileRead`：文件读取/搜索（read / grep / glob / list / codesearch / ast_grep_*）
 * - `mcp`：MCP 工具调用（mcp_call / mcp_list_tools / mcp_* 前缀 / skill_mcp）
 * - `skill`：Skill 工具调用（skill）
 * - `web`：网络工具（webfetch / websearch / google_search）
 * - `batch`：批量工具调用
 * - `other`：其他未分类工具
 */
export type ToolExpandCategory =
  'bash' | 'fileEdit' | 'fileRead' | 'mcp' | 'skill' | 'web' | 'batch' | 'other';

export type ToolExpandOverrides = Record<ToolExpandCategory, boolean>;

/**
 * 消息布局模式。
 * - `unified`：统一左对齐——所有消息（user / assistant）头像在左、内容在右，占满宽度（默认）。
 * - `split`：左右分列——user 消息靠右对齐，assistant 消息靠左对齐，各自有最大宽度限制。
 */
export type MessageLayoutMode = 'unified' | 'split';

/**
 * 消息统计信息（meta 行）的展示范围。
 * - `latest`：仅最新一条助手消息展示统计信息，历史消息默认不显示（默认）。
 * - `all`：每条助手消息都展示统计信息。
 *
 * 注意：无论取哪个值，异常终态（错误 / 已停止 / 等待权限等）与「修改 N 文件」
 * 始终保留展示——它们是诊断信息，隐藏会让用户看不出对话为何中断。
 */
export type MetaLineScope = 'latest' | 'all';

/**
 * 执行过程的折叠方式（设置页「消息展示 → 折叠执行过程」）。
 *
 * 「执行过程」指一条助手消息里除最终回答正文之外的全部过程内容：
 * 思考块、工具调用、事件行。档位只决定**过程段**的默认态；段内每张卡片
 * 是展开还是折叠，仍由 `toolCallsExpandedByDefault` / `toolExpandedOverrides` /
 * `reasoningExpandedByDefault` 决定。
 *
 * **唯一的例外是 `never-collapse`**：它除了让过程段不聚合（平铺），还经
 * `useToolExpandDefault()`（工具卡）与 `AssistantReasoningBlock` 的
 * `expandByDefault`（思考块）**强制展开卡片** —— 「过程始终展开」的档位名要求如此。
 * 代价是该档会覆盖上面那些细项，设置页已写明这一点；`minimal` 则相反，它不渲染过程段。
 *
 * - `never-collapse`：完全不折叠
 * - `collapse-after-answer`：回答完成后折叠（默认）
 * - `collapse-always`：过程折叠（始终收成一行摘要）
 * - `minimal`：简洁（不渲染过程，只保留运行中 / 待审批 / 失败等必须可见项）
 */
export type ExecutionTraceDisplayMode =
  'never-collapse' | 'collapse-after-answer' | 'collapse-always' | 'minimal';

/** 执行过程档位清单（供远端取值校验 / 设置页渲染迭代）。 */
export const EXECUTION_TRACE_DISPLAY_MODES = [
  'never-collapse',
  'collapse-after-answer',
  'collapse-always',
  'minimal',
] as const satisfies readonly ExecutionTraceDisplayMode[];

/** 档位在设置页的文案（下拉项标题）。 */
export const EXECUTION_TRACE_DISPLAY_MODE_LABELS: Record<ExecutionTraceDisplayMode, string> = {
  'never-collapse': '完全不折叠',
  'collapse-after-answer': '回答完成后折叠',
  'collapse-always': '过程折叠',
  minimal: '简洁',
};

/**
 * 将工具名映射到折叠类别，用于按类别控制工具调用的默认展开/折叠行为。
 */
export function classifyToolName(toolName: string): ToolExpandCategory {
  const n = toolName.trim().toLowerCase();
  if (n === 'bash' || n === 'interactive_bash') return 'bash';
  if (
    n === 'write' ||
    n === 'edit' ||
    n === 'multi_edit' ||
    n === 'patch' ||
    n === 'hash_edit' ||
    n === 'workspace_create_directory' ||
    n === 'workspace_review_revert'
  )
    return 'fileEdit';
  if (
    n === 'read' ||
    n === 'grep' ||
    n === 'glob' ||
    n === 'list' ||
    n === 'codesearch' ||
    n === 'ast_grep_search' ||
    n === 'ast_grep_replace' ||
    n === 'workspace_review_status' ||
    n === 'session_list' ||
    n === 'session_read' ||
    n === 'session_search'
  )
    return 'fileRead';
  if (n === 'mcp_call' || n === 'mcp_list_tools' || n === 'skill_mcp' || n.startsWith('mcp_'))
    return 'mcp';
  if (n === 'skill') return 'skill';
  if (n === 'webfetch' || n === 'websearch' || n === 'google_search') return 'web';
  if (n === 'batch') return 'batch';
  return 'other';
}

export const TOOL_EXPAND_CATEGORY_LABELS: Record<ToolExpandCategory, string> = {
  bash: 'Bash 命令',
  fileEdit: '文件编辑',
  fileRead: '文件读取 / 搜索',
  mcp: 'MCP 工具',
  skill: 'Skill 技能',
  web: '网络工具',
  batch: '批量调用',
  other: '其他工具',
};

/**
 * 显示偏好设置——控制界面中各 UI 元素的显隐与行为。
 *
 * **持久化分两层**：localStorage 是本地即时缓存（首帧就要用，不能等网络），
 * 远端 `user_display_preferences_v1` 是权威，负责跨设备 / 换 origin 恢复；
 * 双向同步由 `display-preferences-sync.ts` 负责。因此「接口里新增一个设置项」
 * 不等于「它会跨端记住」——还必须同时加进网关的
 * `userDisplayPreferencesPayloadSchema`（`services/agent-gateway/src/user/`），
 * 否则 zod 会静默剥除它。回归门：网关测试的
 * 「网关 schema 覆盖客户端全部显示偏好字段」。
 *
 * 每个设置项都映射到系统中真实存在的 UI 元素：
 * - 消息元信息行（ChatPageSections.tsx 的 MetaLine）
 * - Composer 统计栏（ComposerStatsBar.tsx）
 * - 推理块折叠行为（assistant-reasoning-block.tsx）
 * - 工具调用展开行为（block-tool-call.tsx）
 * - 顶栏按钮显隐（ChatTopBar.tsx）
 * - 导航栏状态点显隐（NavRail.tsx）
 * - 主题模式（App.tsx theme state）
 */
export interface DisplayPreferencesStore {
  // ── 消息元信息 ────────────────────────────────────────────

  showMessageTimestamps: boolean;
  setShowMessageTimestamps: (v: boolean) => void;

  showProviderLabel: boolean;
  setShowProviderLabel: (v: boolean) => void;

  showModelName: boolean;
  setShowModelName: (v: boolean) => void;

  showDuration: boolean;
  setShowDuration: (v: boolean) => void;

  showStopReason: boolean;
  setShowStopReason: (v: boolean) => void;

  showTokenBreakdown: boolean;
  setShowTokenBreakdown: (v: boolean) => void;

  showEstimatedTokens: boolean;
  setShowEstimatedTokens: (v: boolean) => void;

  showRequestIndex: boolean;
  setShowRequestIndex: (v: boolean) => void;

  showToolCount: boolean;
  setShowToolCount: (v: boolean) => void;

  showMetaLine: boolean;
  setShowMetaLine: (v: boolean) => void;

  /** 统计信息的展示范围：仅最新一条 / 全部消息。 */
  metaLineScope: MetaLineScope;
  setMetaLineScope: (v: MetaLineScope) => void;

  // ── 执行过程折叠 ────────────────────────────────────────

  /**
   * 执行过程（思考 / 工具调用 / 读写文件）的折叠方式。
   * 语义与优先级见 `ExecutionTraceDisplayMode` 的注释。
   */
  executionTraceMode: ExecutionTraceDisplayMode;
  setExecutionTraceMode: (v: ExecutionTraceDisplayMode) => void;

  /**
   * 是否在聊天页顶部固定显示「当前提问」（吸顶条）。
   *
   * 只控制**显隐**：判据、测量与跳转链路一直存在，关掉后不返回任何坐标。
   * 搜索浮层打开时仍会临时让位（`enabled` 与它取与）。
   */
  showPinnedQuestion: boolean;
  setShowPinnedQuestion: (v: boolean) => void;

  // ── 消息布局 ──────────────────────────────────────────────

  messageLayout: MessageLayoutMode;
  setMessageLayout: (v: MessageLayoutMode) => void;

  // ── 推理与工具调用 ────────────────────────────────────────

  showReasoningBlock: boolean;
  setShowReasoningBlock: (v: boolean) => void;

  reasoningExpandedByDefault: boolean;
  setReasoningExpandedByDefault: (v: boolean) => void;

  toolCallsExpandedByDefault: boolean;
  setToolCallsExpandedByDefault: (v: boolean) => void;

  /**
   * 按工具类别控制默认展开行为。
   * - 当 `toolCallsExpandedByDefault` 为 `false`（默认）：所有工具默认折叠，此字段无效果。
   * - 当 `toolCallsExpandedByDefault` 为 `true`：某类工具在此处设为 `false` 后仍默认折叠，
   *   其余类别跟随全局开关展开。
   */
  toolExpandedOverrides: ToolExpandOverrides;
  setToolExpandedOverride: (category: ToolExpandCategory, expanded: boolean) => void;

  // ── 对话模式 ──────────────────────────────────────────────

  /**
   * 新会话的默认对话模式（clarify / coding / programmer）。
   * 仅在创建新会话或重置会话时使用；已有会话从元数据恢复。
   */
  defaultDialogueMode: DialogueMode;
  setDefaultDialogueMode: (v: DialogueMode) => void;

  // ── 输入区 ────────────────────────────────────────────────

  showComposerStatsBar: boolean;
  setShowComposerStatsBar: (v: boolean) => void;

  /**
   * 是否在输入框工具条展示语音输入（麦克风）入口。
   *
   * 只控制**入口显隐**，与 composer 内部的「正在录音」状态无关；关闭后录音
   * 能力仍然保留，仅需从设置里重新打开。
   */
  showVoiceInputButton: boolean;
  setShowVoiceInputButton: (v: boolean) => void;

  // ── 界面元素显隐 ──────────────────────────────────────────

  showCommandPaletteButton: boolean;
  setShowCommandPaletteButton: (v: boolean) => void;

  showGatewayStatusIndicator: boolean;
  setShowGatewayStatusIndicator: (v: boolean) => void;

  showTerminalButton: boolean;
  setShowTerminalButton: (v: boolean) => void;

  // ── 外观 ──────────────────────────────────────────────────

  themeMode: ThemeMode;
  setThemeMode: (v: ThemeMode) => void;

  themeStyle: ThemeStyle;
  setThemeStyle: (v: ThemeStyle) => void;

  /** 文件树图标主题；可选值与元数据见 shared-ui 的 FILE_ICON_THEMES。 */
  fileIconTheme: FileIconThemeId;
  setFileIconTheme: (v: FileIconThemeId) => void;

  /** 重置全部为默认值 */
  resetToDefaults: () => void;
}

type DisplayPreferenceValues = Omit<
  DisplayPreferencesStore,
  | 'setShowMessageTimestamps'
  | 'setShowProviderLabel'
  | 'setShowModelName'
  | 'setShowDuration'
  | 'setShowStopReason'
  | 'setShowTokenBreakdown'
  | 'setShowEstimatedTokens'
  | 'setShowRequestIndex'
  | 'setShowToolCount'
  | 'setShowMetaLine'
  | 'setMetaLineScope'
  | 'setExecutionTraceMode'
  | 'setShowPinnedQuestion'
  | 'setMessageLayout'
  | 'setShowReasoningBlock'
  | 'setReasoningExpandedByDefault'
  | 'setToolCallsExpandedByDefault'
  | 'setToolExpandedOverride'
  | 'setDefaultDialogueMode'
  | 'setShowComposerStatsBar'
  | 'setShowVoiceInputButton'
  | 'setShowCommandPaletteButton'
  | 'setShowGatewayStatusIndicator'
  | 'setShowTerminalButton'
  | 'setThemeMode'
  | 'setThemeStyle'
  | 'setFileIconTheme'
  | 'resetToDefaults'
>;

const DISPLAY_PREFERENCES_STORAGE_KEY = 'openAwork-display-preferences';

/**
 * 持久化结构版本号（persist 声明与手工备份写入必须共用同一常量，
 * 两处漂移会让 migrate 在每次刷新时误判旧数据）。
 */
const DISPLAY_PREFERENCES_STORAGE_VERSION = 10;

/**
 * 工具类别折叠默认值。
 *
 * - `fileEdit` 默认 **展开**：对齐参考实现（opencode）的文件卡——编辑 / 写入的
 *   内容变更直接可见，不要求用户先点开卡片；用户可在设置中单独关闭。
 * - 其余类别默认折叠，由全局开关 + 类别开关控制。
 */
const DEFAULT_TOOL_EXPAND_OVERRIDES: ToolExpandOverrides = {
  bash: false,
  fileEdit: true,
  fileRead: false,
  mcp: false,
  skill: false,
  web: false,
  batch: false,
  other: false,
};

/**
 * 主题的**出厂**默认值。
 *
 * 与 `DEFAULTS` 里的 `themeStyle` / `themeMode` 刻意不同：那两项在模块加载时
 * 从 localStorage 读一次（首屏防闪——首帧就要是用户上次选的主题，不能先渲染
 * carbon 再跳），因此它们承载的是「当前值」而不是「默认值」。任何「恢复默认」
 * 语义都必须用这两个常量，不能展开 `DEFAULTS`。
 */
export const FACTORY_THEME_STYLE: ThemeStyle = 'carbon';
export const FACTORY_THEME_MODE: ThemeMode = 'system';

const DEFAULTS: DisplayPreferenceValues = {
  showMessageTimestamps: true,
  showProviderLabel: true,
  showModelName: true,
  showDuration: true,
  showStopReason: true,
  showTokenBreakdown: true,
  showEstimatedTokens: true,
  showRequestIndex: true,
  showToolCount: true,
  showMetaLine: true,
  // 默认只给最新一条消息展示统计信息：历史消息的「请求 N · $ · tokens · TPS」
  // 长会话里会形成刷屏式噪声，需要时可在 设置 → 显示 切回「全部消息」。
  metaLineScope: 'latest',
  // 默认「回答完成后折叠」：回合进行中能实时看到模型在做什么，回合结束后
  // 整段过程收成一行摘要，长会话不会被工具卡片刷屏。
  executionTraceMode: 'collapse-after-answer',
  // 吸顶条默认开启：它是「读长回复时我在答哪一问」的唯一提示，关掉需要用户明确选择。
  showPinnedQuestion: true,
  messageLayout: 'unified',
  showReasoningBlock: true,
  reasoningExpandedByDefault: false,
  toolCallsExpandedByDefault: false,
  toolExpandedOverrides: { ...DEFAULT_TOOL_EXPAND_OVERRIDES },
  defaultDialogueMode: 'coding',
  showComposerStatsBar: true,
  showVoiceInputButton: true,
  showCommandPaletteButton: true,
  showGatewayStatusIndicator: true,
  showTerminalButton: true,
  // 直接从 localStorage 读取，不依赖 Zustand persist 水合时序
  themeMode: typeof window !== 'undefined' ? storageReadThemeMode() : FACTORY_THEME_MODE,
  themeStyle: typeof window !== 'undefined' ? storageReadThemeStyle() : FACTORY_THEME_STYLE,
  fileIconTheme: 'material',
};

/**
 * 提取显示偏好的纯值字段——persist `partialize`、手工 localStorage 写入、
 * 远端同步序列化共用这一份口径，避免多处手抄字段清单漂移。
 */
export function pickDisplayPreferenceValues(
  state: DisplayPreferenceValues,
): DisplayPreferenceValues {
  return {
    showMessageTimestamps: state.showMessageTimestamps,
    showProviderLabel: state.showProviderLabel,
    showModelName: state.showModelName,
    showDuration: state.showDuration,
    showStopReason: state.showStopReason,
    showTokenBreakdown: state.showTokenBreakdown,
    showEstimatedTokens: state.showEstimatedTokens,
    showRequestIndex: state.showRequestIndex,
    showToolCount: state.showToolCount,
    showMetaLine: state.showMetaLine,
    metaLineScope: state.metaLineScope,
    executionTraceMode: state.executionTraceMode,
    showPinnedQuestion: state.showPinnedQuestion,
    messageLayout: state.messageLayout,
    showReasoningBlock: state.showReasoningBlock,
    reasoningExpandedByDefault: state.reasoningExpandedByDefault,
    toolCallsExpandedByDefault: state.toolCallsExpandedByDefault,
    toolExpandedOverrides: state.toolExpandedOverrides,
    defaultDialogueMode: state.defaultDialogueMode,
    showComposerStatsBar: state.showComposerStatsBar,
    showVoiceInputButton: state.showVoiceInputButton,
    showCommandPaletteButton: state.showCommandPaletteButton,
    showGatewayStatusIndicator: state.showGatewayStatusIndicator,
    showTerminalButton: state.showTerminalButton,
    themeMode: state.themeMode,
    themeStyle: state.themeStyle,
    fileIconTheme: state.fileIconTheme,
  };
}

type BooleanPreferenceKey = {
  [K in keyof DisplayPreferenceValues]: DisplayPreferenceValues[K] extends boolean ? K : never;
}[keyof DisplayPreferenceValues];

/**
 * 布尔型偏好字段清单（供远端取值校验迭代使用）。
 * `satisfies` 保证列出的键确实是布尔字段；新增布尔字段时记得同步补充。
 */
export const BOOLEAN_DISPLAY_PREFERENCE_KEYS = [
  'showMessageTimestamps',
  'showProviderLabel',
  'showModelName',
  'showDuration',
  'showStopReason',
  'showTokenBreakdown',
  'showEstimatedTokens',
  'showRequestIndex',
  'showToolCount',
  'showMetaLine',
  'showReasoningBlock',
  'reasoningExpandedByDefault',
  'toolCallsExpandedByDefault',
  'showPinnedQuestion',
  'showComposerStatsBar',
  'showVoiceInputButton',
  'showCommandPaletteButton',
  'showGatewayStatusIndicator',
  'showTerminalButton',
] as const satisfies readonly BooleanPreferenceKey[];

export const useDisplayPreferencesStore = create<DisplayPreferencesStore>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      setShowMessageTimestamps: (v) => {
        set({ showMessageTimestamps: v });
        void persistToLocalStorage();
      },
      setShowProviderLabel: (v) => {
        set({ showProviderLabel: v });
        void persistToLocalStorage();
      },
      setShowModelName: (v) => {
        set({ showModelName: v });
        void persistToLocalStorage();
      },
      setShowDuration: (v) => {
        set({ showDuration: v });
        void persistToLocalStorage();
      },
      setShowStopReason: (v) => {
        set({ showStopReason: v });
        void persistToLocalStorage();
      },
      setShowTokenBreakdown: (v) => {
        set({ showTokenBreakdown: v });
        void persistToLocalStorage();
      },
      setShowEstimatedTokens: (v) => {
        set({ showEstimatedTokens: v });
        void persistToLocalStorage();
      },
      setShowRequestIndex: (v) => {
        set({ showRequestIndex: v });
        void persistToLocalStorage();
      },
      setShowToolCount: (v) => {
        set({ showToolCount: v });
        void persistToLocalStorage();
      },
      setShowMetaLine: (v) => {
        set({ showMetaLine: v });
        void persistToLocalStorage();
      },
      setMetaLineScope: (v) => {
        set({ metaLineScope: v });
        void persistToLocalStorage();
      },
      setExecutionTraceMode: (v) => {
        set({ executionTraceMode: v });
        void persistToLocalStorage();
      },
      setShowPinnedQuestion: (v) => {
        set({ showPinnedQuestion: v });
        void persistToLocalStorage();
      },
      setMessageLayout: (v) => {
        set({ messageLayout: v });
        void persistToLocalStorage();
      },
      setShowReasoningBlock: (v) => {
        set({ showReasoningBlock: v });
        void persistToLocalStorage();
      },
      setReasoningExpandedByDefault: (v) => {
        set({ reasoningExpandedByDefault: v });
        void persistToLocalStorage();
      },
      setToolCallsExpandedByDefault: (v) => {
        set({ toolCallsExpandedByDefault: v });
        void persistToLocalStorage();
      },
      setToolExpandedOverride: (category, expanded) => {
        set((s) => ({
          toolExpandedOverrides: { ...s.toolExpandedOverrides, [category]: expanded },
        }));
        void persistToLocalStorage();
      },
      setDefaultDialogueMode: (v) => {
        set({ defaultDialogueMode: v });
        void persistToLocalStorage();
      },
      setShowComposerStatsBar: (v) => {
        set({ showComposerStatsBar: v });
        void persistToLocalStorage();
      },
      setShowVoiceInputButton: (v) => {
        set({ showVoiceInputButton: v });
        void persistToLocalStorage();
      },
      setShowCommandPaletteButton: (v) => {
        set({ showCommandPaletteButton: v });
        void persistToLocalStorage();
      },
      setShowGatewayStatusIndicator: (v) => {
        set({ showGatewayStatusIndicator: v });
        void persistToLocalStorage();
      },
      setShowTerminalButton: (v) => {
        set({ showTerminalButton: v });
        void persistToLocalStorage();
      },
      setThemeMode: (v) => {
        console.log('[theme-store] setThemeMode:', v);
        storageWriteThemeMode(v);
        set({ themeMode: v });
        void persistToLocalStorage();
      },
      setThemeStyle: (v) => {
        console.log('[theme-store] setThemeStyle:', v);
        storageWriteThemeStyle(v);
        set({ themeStyle: v });
        void persistToLocalStorage();
      },
      setFileIconTheme: (v) => {
        set({ fileIconTheme: v });
        void persistToLocalStorage();
      },
      resetToDefaults: () => {
        // 主题两项**不能**靠展开 `DEFAULTS`：它们在模块加载时从 localStorage 读过一次，
        // 拿到的是「当前值」而不是默认值，展开等于保持现状——「重置全部」对主题无效。
        // 这里显式写回出厂默认，并同步独立镜像 key（`readThemeStyle` / `readThemeMode`
        // 优先读它们，只改 store 会让下次启动又读回旧主题）。
        storageWriteThemeStyle(FACTORY_THEME_STYLE);
        storageWriteThemeMode(FACTORY_THEME_MODE);
        set({
          ...DEFAULTS,
          themeStyle: FACTORY_THEME_STYLE,
          themeMode: FACTORY_THEME_MODE,
        });
        void persistToLocalStorage();
      },
    }),
    {
      name: DISPLAY_PREFERENCES_STORAGE_KEY,
      version: DISPLAY_PREFERENCES_STORAGE_VERSION,
      migrate: (persistedState, version) => {
        const state = persistedState as Partial<DisplayPreferenceValues> | undefined;
        if (!state) return state;
        let next = state;
        if (version < 8) {
          // v8：文件编辑 / 写入默认直接展示内容变更（对齐参考实现 opencode 的文件卡）。
          // 旧版本默认值是 false，这里一次性升级为 true；用户仍可在设置中单独关闭。
          //
          // 条件必须钉死在 `< 8` 而不是 `< DISPLAY_PREFERENCES_STORAGE_VERSION`：
          // 后者会在每次提升版本号（如 v9 新增 metaLineScope）时重跑本分支，
          // 把用户已经显式关闭的 fileEdit 又打开一次。
          next = {
            ...next,
            // 用默认值打底：持久化数据里的 `toolExpandedOverrides` 可能是
            // `Partial`（旧版本字段集合更少），直接展开会得到缺键的对象。
            toolExpandedOverrides: {
              ...DEFAULT_TOOL_EXPAND_OVERRIDES,
              ...next.toolExpandedOverrides,
              fileEdit: true,
            },
          };
        }
        if (version < 10) {
          // v10：新增「折叠执行过程」档位（`executionTraceMode`）。
          // 旧用户只有「工具调用默认展开」这一个布尔，按它推导最接近的档位：
          // 开启 → 完全不折叠；关闭 → 回答完成后折叠（新默认）。
          // 同样钉死 `< 10`，避免以后提版本时把用户的显式选择覆盖掉。
          const expandedByDefault = next.toolCallsExpandedByDefault === true;
          next = {
            ...next,
            executionTraceMode: expandedByDefault ? 'never-collapse' : 'collapse-after-answer',
          };
        }
        return next;
      },
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => pickDisplayPreferenceValues(s),
      onRehydrateStorage: () => (state) => {
        if (state) {
          try {
            localStorage.setItem('theme-style', state.themeStyle);
            localStorage.setItem('theme-mode', state.themeMode);
            console.log('[theme-store] onRehydrate:', state.themeStyle, state.themeMode);
          } catch {
            // ignore
          }
        }
      },
    },
  ),
);

/**
 * 手动将当前 store 状态序列化写入 localStorage。
 * 作为 Zustand persist 的备份写入机制，确保持久化一定生效。
 */
function persistToLocalStorage() {
  try {
    const state = useDisplayPreferencesStore.getState();
    const data = pickDisplayPreferenceValues(state);
    // version 必须与 persist 声明的版本一致：写低版本会让下次加载
    // 触发 migrate（v8 会把 fileEdit 强制改回展开），覆盖用户的显式关闭。
    const serialized = JSON.stringify({
      state: data,
      version: DISPLAY_PREFERENCES_STORAGE_VERSION,
    });
    localStorage.setItem(DISPLAY_PREFERENCES_STORAGE_KEY, serialized);
    console.log('[theme-store] manual persist done:', data.themeStyle, data.themeMode);
  } catch (e) {
    console.error('[theme-store] manual persist failed:', e);
  }
}

export function useDisplayPreferencesHydrated(): boolean {
  const [hydrated, setHydrated] = useState(() => useDisplayPreferencesStore.persist.hasHydrated());

  useEffect(() => {
    const unsub = useDisplayPreferencesStore.persist.onFinishHydration(() => setHydrated(true));
    setHydrated(useDisplayPreferencesStore.persist.hasHydrated());
    return unsub;
  }, []);

  return hydrated;
}
