import React, { useEffect, useState } from 'react';
import type { DialogueMode } from '@openAwork/shared';
import {
  FILE_ICON_THEMES,
  FileIconThemeProvider,
  FileTypeIcon,
  FolderTypeIcon,
  isImeComposingKeyboardEvent,
  type FileIconThemeId,
} from '@openAwork/shared-ui';
import { SS, ST, IS, BS_GHOST } from '../shared/settings-section-styles.js';
import { SettingsOptionCardRow } from '../shared/settings-option-card-row.js';
import type { SettingsOptionCard } from '../shared/settings-option-card-row.js';
import { SettingsToggle } from '../shared/settings-toggle.js';
import { SettingsListRow } from '../shared/settings-row.js';
import {
  useDisplayPreferencesStore,
  CHAT_COLUMN_WIDTH_MAX_PX,
  CHAT_COLUMN_WIDTH_MIN_PX,
  EXECUTION_TRACE_DISPLAY_MODE_LABELS,
  EXECUTION_TRACE_DISPLAY_MODES,
  type ChatColumnWidth,
  type ExecutionTraceDisplayMode,
  type ThemeMode,
  type ThemeStyle,
  type ToolExpandCategory,
  type MessageLayoutMode,
  type MetaLineScope,
  TOOL_EXPAND_CATEGORY_LABELS,
} from '../../../stores/settings/display-preferences.js';
import { DIALOGUE_MODE_OPTIONS } from '../../../utils/chat/dialogue-mode.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import type { TitlebarTabSortMode, WorkbenchLayoutMode } from '../../../stores/ui/uiState.js';
import { SettingsSegmentedRow } from '../shared/settings-segmented-row.js';
import { CurrentUserProfileSection } from './current-user-profile-section.js';
import { DisplayPreferencesSyncStatusRow } from './display-preferences-sync-status.js';
import { DialogueModePromptOverridesSection } from './dialogue-mode-prompt-overrides-section.js';

// ── 设置行组件 ──────────────────────────────────────────────

interface SettingRowProps {
  title: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

const SettingRow: React.FC<SettingRowProps> = ({ title, description, checked, onChange }) => (
  <SettingsListRow title={title} description={description}>
    <SettingsToggle checked={checked} onChange={onChange} ariaLabel={title} />
  </SettingsListRow>
);

// ── Section 容器 ────────────────────────────────────────────

const SECTION_LIST: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
};

const SECTION_LAST_ROW: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 16,
  padding: '10px 0',
};

const RESET_BUTTON: React.CSSProperties = {
  background: 'transparent',
  color: 'var(--fg-default)',
  border: '1px solid var(--border-default)',
  borderRadius: 6,
  padding: '6px 12px',
  fontSize: 13,
  cursor: 'pointer',
  transition: 'all 0.15s ease',
};

// ── 主题模式选择器 ──────────────────────────────────────────

const THEME_OPTIONS: { value: ThemeMode; label: string }[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

/** 统计信息展示范围：默认只给最新一条，避免长会话被重复的统计行刷屏。 */
const META_LINE_SCOPE_OPTIONS: SettingsOptionCard<MetaLineScope>[] = [
  {
    value: 'latest',
    label: '仅最新消息',
    description: '只在最新一条回复下显示请求序号、耗时、Token 等统计',
  },
  {
    value: 'all',
    label: '全部消息',
    description: '每条回复都显示统计信息',
  },
];

const THEME_STYLE_OPTIONS: {
  value: ThemeStyle;
  label: string;
  description: string;
  swatches: string[];
}[] = [
  {
    value: 'nebula',
    label: 'Nebula',
    description: '深海蓝调 · 靛青+琥珀四色系',
    swatches: ['#080b12', '#5cd4c0', '#f0b429'],
  },
  {
    value: 'aurora',
    label: 'Aurora',
    description: '极光毛玻璃 · 渐变 · 梦幻',
    swatches: ['#060818', '#8b9dff', '#a06bff'],
  },
  {
    value: 'linear',
    label: 'Linear',
    description: '极简精致 · 单一靛蓝强调',
    swatches: ['#0a0c10', '#5b6cff', '#e8eaf2'],
  },
  {
    value: 'forest',
    label: 'Forest',
    description: '森林墨绿 · 暖橙 · 自然有机',
    swatches: ['#0a0f0d', '#4ade80', '#f97316'],
  },
  {
    value: 'sakura',
    label: 'Sakura',
    description: '樱花粉墨 · 玫红 · 日系温柔',
    swatches: ['#100a10', '#f472b6', '#c084fc'],
  },
  {
    value: 'carbon',
    label: 'Carbon',
    description: '纯碳灰 · 电光蓝 · 硬核工业',
    swatches: ['#08090a', '#00b4ff', '#ffaa00'],
  },
  {
    value: 'sunset',
    label: 'Sunset',
    description: '暮光紫橙 · 落日金 · 温暖浪漫',
    swatches: ['#120a08', '#f97316', '#c084fc'],
  },
  {
    value: 'ocean',
    label: 'Ocean',
    description: '深海青蓝 · 珊瑚 · 清冷通透',
    swatches: ['#050e12', '#22d3ee', '#fb923c'],
  },
  {
    value: 'spring',
    label: 'Spring',
    description: '春 · 新芽绿 + 桃花粉 · 清新生长',
    swatches: ['#09110d', '#31c681', '#e686ae'],
  },
  {
    value: 'summer',
    label: 'Summer',
    description: '夏 · 海盐青 + 阳光金 · 明亮通透',
    swatches: ['#081214', '#1cc0e1', '#d39c1a'],
  },
  {
    value: 'autumn',
    label: 'Autumn',
    description: '秋 · 枫叶橙 + 麦穗金 · 温暖沉静',
    swatches: ['#110c09', '#ef995f', '#cc9c17'],
  },
  {
    value: 'winter',
    label: 'Winter',
    description: '冬 · 冰蓝灰 + 霜青 · 清冷克制',
    swatches: ['#0c0f13', '#87b1f0', '#20b5c5'],
  },
  {
    value: 'new-year',
    label: 'New Year',
    description: '新年 · 午夜蓝 + 香槟金 · 烟花夜',
    swatches: ['#090b13', '#b8911c', '#eb8293'],
  },
  {
    value: 'spring-festival',
    label: 'Spring Festival',
    description: '春节 · 中国红 + 鎏金 · 年味',
    swatches: ['#120808', '#f22e3f', '#c89d1e'],
  },
  {
    value: 'valentine',
    label: 'Valentine',
    description: '情人节 · 酒红 + 玫瑰粉 · 浪漫',
    swatches: ['#10090b', '#ed6e98', '#e580bb'],
  },
  {
    value: 'mid-autumn',
    label: 'Mid-Autumn',
    description: '中秋 · 黛蓝月夜 + 月白 · 团圆',
    swatches: ['#080b12', '#bdb18f', '#de9042'],
  },
  {
    value: 'halloween',
    label: 'Halloween',
    description: '万圣节 · 暗夜紫 + 南瓜橙 · 诡趣',
    swatches: ['#0b070d', '#ec7f20', '#ad75df'],
  },
  {
    value: 'christmas',
    label: 'Christmas',
    description: '圣诞 · 松绿 + 圣诞红 · 节日暖光',
    swatches: ['#080e0c', '#1fb275', '#f58078'],
  },
];

// ── 主组件 ──────────────────────────────────────────────────

export function DisplayTabContent() {
  const store = useDisplayPreferencesStore();

  const renderRows = (rows: SettingRowProps[]) =>
    rows.map((row, i) => (
      <div key={row.title} style={i === rows.length - 1 ? SECTION_LAST_ROW : undefined}>
        <SettingRow {...row} />
      </div>
    ));

  const messageHeaderRows: SettingRowProps[] = [
    {
      title: '消息时间戳',
      description: '在每条消息头部显示发送/接收时间',
      checked: store.showMessageTimestamps,
      onChange: store.setShowMessageTimestamps,
    },
    {
      title: '模型名称',
      description: '在助手消息上显示所使用的模型名称标签',
      checked: store.showModelName,
      onChange: store.setShowModelName,
    },
    {
      title: 'Provider 标签',
      description: '当模型名与提供商名不一致时，显示提供商标签',
      checked: store.showProviderLabel,
      onChange: store.setShowProviderLabel,
    },
  ];

  const metaLineSubRows: SettingRowProps[] = [
    {
      title: '消息耗时',
      description: '显示每轮回复的生成耗时（如 5.2s）',
      checked: store.showDuration,
      onChange: store.setShowDuration,
    },
    {
      title: '停止原因',
      description: '显示本轮回复的结束原因（如"正常结束""工具调用结束"）',
      checked: store.showStopReason,
      onChange: store.setShowStopReason,
    },
    {
      title: 'Token 用量分项',
      description: '显示精确的 Token 明细（如 1.2k tokens (800↓ 400↑)）',
      checked: store.showTokenBreakdown,
      onChange: store.setShowTokenBreakdown,
    },
    {
      title: '估算 Token 数',
      description: '无精确用量数据时显示估算值（如 ~350 tok）',
      checked: store.showEstimatedTokens,
      onChange: store.setShowEstimatedTokens,
    },
    {
      title: '请求序号',
      description: '显示每轮请求的序号（如"请求 10"）',
      checked: store.showRequestIndex,
      onChange: store.setShowRequestIndex,
    },
    {
      title: '工具调用计数',
      description: '显示本轮使用的工具数量（如"3 工具"）',
      checked: store.showToolCount,
      onChange: store.setShowToolCount,
    },
  ];

  const composerRows: SettingRowProps[] = [
    {
      title: '输入框统计栏',
      description: '显示完整统计栏；关闭后保留上下文、耗时、费用等紧凑摘要',
      checked: store.showComposerStatsBar,
      onChange: store.setShowComposerStatsBar,
    },
    {
      title: '语音输入',
      description: '在输入框工具条显示麦克风入口，录音转写为文本并把音频作为附件保存',
      checked: store.showVoiceInputButton,
      onChange: store.setShowVoiceInputButton,
    },
  ];

  const interfaceRows: SettingRowProps[] = [
    {
      title: '命令面板按钮',
      description: '在顶栏显示命令面板入口（Cmd+K / Ctrl+K）',
      checked: store.showCommandPaletteButton,
      onChange: store.setShowCommandPaletteButton,
    },
    {
      title: '网关状态指示点',
      description: '在导航栏 Logo 旁显示网关连接状态指示点',
      checked: store.showGatewayStatusIndicator,
      onChange: store.setShowGatewayStatusIndicator,
    },
    {
      title: '顶栏终端按钮',
      description: '在顶栏显示终端芯片和快捷终端切换按钮',
      checked: store.showTerminalButton,
      onChange: store.setShowTerminalButton,
    },
  ];

  return (
    <>
      <DisplayPreferencesSyncStatusRow />

      <CurrentUserProfileSection />

      <MessageLayoutSection />

      <ChatColumnWidthSection />

      <MessageDisplaySection />

      <section style={SS}>
        <h3 style={ST}>消息元信息</h3>
        <div style={SECTION_LIST}>{renderRows(messageHeaderRows)}</div>

        {/* 消息统计信息分组 */}
        <div
          style={{
            marginTop: 12,
            padding: '12px 14px',
            background: 'var(--bg-overlay)',
            borderRadius: 8,
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 16,
              marginBottom: store.showMetaLine ? 8 : 0,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-muted)' }}>
                消息统计信息
              </div>
              <span style={{ fontSize: 12, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
                消息底部的请求序号、耗时、Token 用量等统计信息
              </span>
            </div>
            <SettingsToggle
              checked={store.showMetaLine}
              onChange={store.setShowMetaLine}
              ariaLabel="消息统计信息"
            />
          </div>
          {store.showMetaLine && (
            <div
              style={{
                borderTop: '1px solid var(--border-subtle)',
                paddingTop: 4,
              }}
            >
              <SettingsOptionCardRow
                title="显示范围"
                description="「仅最新消息」下历史消息不再重复展示统计信息（错误 / 已停止等状态仍会保留）"
                options={META_LINE_SCOPE_OPTIONS}
                value={store.metaLineScope}
                onChange={store.setMetaLineScope}
                ariaLabel="消息统计信息显示范围"
              />
              <div style={{ ...SECTION_LIST, opacity: store.showMetaLine ? 1 : 0.5 }}>
                {renderRows(metaLineSubRows)}
              </div>
            </div>
          )}
        </div>
      </section>

      <ReasoningToolSection />

      <DialogueModeSection />

      <DialogueModePromptOverridesSection />

      <section style={SS}>
        <h3 style={ST}>输入区</h3>
        <div style={SECTION_LIST}>{renderRows(composerRows)}</div>
      </section>

      <section style={SS}>
        <h3 style={ST}>界面元素显隐</h3>
        <div style={SECTION_LIST}>{renderRows(interfaceRows)}</div>
      </section>

      <section style={SS}>
        <h3 style={ST}>外观</h3>
        <ThemeStyleRow />
        <SettingsOptionCardRow
          title="主题模式"
          description="选择界面的明暗模式（跟随系统 / 浅色 / 深色）"
          options={THEME_OPTIONS}
          value={store.themeMode}
          onChange={store.setThemeMode}
        />
        <FileIconThemeRow />
        <LayoutModeRow />
        <TabSortModeRow />
      </section>

      <section style={SS}>
        <h3 style={ST}>恢复默认</h3>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 16,
          }}
        >
          <span style={{ fontSize: 12, color: 'var(--fg-muted)' }}>将全部显示设置重置为初始值</span>
          <button type="button" style={RESET_BUTTON} onClick={() => store.resetToDefaults()}>
            重置全部
          </button>
        </div>
      </section>
    </>
  );
}

// ── 布局模式选择 ──────────────────────────────────────────

const LAYOUT_OPTIONS: { value: WorkbenchLayoutMode; label: string; description: string }[] = [
  {
    value: 'fusion',
    label: '融合布局',
    description: '侧栏 Rail + Panel 分离，支持工作区切换 peek',
  },
  { value: 'classic', label: '经典布局', description: '侧栏一体化，简洁紧凑' },
];

function LayoutModeRow() {
  const layoutMode = useUIStateStore((s) => s.workbenchLayoutMode);
  const setLayoutMode = useUIStateStore((s) => s.setWorkbenchLayoutMode);

  const options: SettingsOptionCard<WorkbenchLayoutMode>[] = LAYOUT_OPTIONS.map((opt) => ({
    value: opt.value,
    label: opt.label,
    description: opt.description,
  }));

  return (
    <SettingsOptionCardRow
      title="工作台布局"
      description="切换界面布局模式（融合 / 经典），切换后即时生效"
      options={options}
      value={layoutMode}
      onChange={setLayoutMode}
    />
  );
}

// ── 标签栏排序 ────────────────────────────────────────────

const TAB_SORT_OPTIONS: { value: TitlebarTabSortMode; label: string }[] = [
  { value: 'manual', label: '手动' },
  { value: 'recency', label: '按最近活跃' },
];

function TabSortModeRow() {
  const sortMode = useUIStateStore((s) => s.titlebarTabSortMode);
  const setSortMode = useUIStateStore((s) => s.setTitlebarTabSortMode);

  return (
    <SettingsSegmentedRow
      title="标签栏排序"
      description="手动 = 保持打开顺序与拖拽结果；按最近活跃 = 有活动的会话排到前面。置顶工作区的标签始终在最前。"
      options={TAB_SORT_OPTIONS}
      value={sortMode}
      onChange={setSortMode}
      ariaLabel="标签栏排序方式"
    />
  );
}

// ── 主题风格选择 ──────────────────────────────────────────

const SWATCH_ROW: React.CSSProperties = {
  display: 'flex',
  gap: 4,
};

const SWATCH: React.CSSProperties = {
  width: 16,
  height: 16,
  borderRadius: 3,
  border: '1px solid var(--border-subtle)',
  flexShrink: 0,
};

/** 色板预览暴露的是「其他主题」的取色，无法用当前 token 表达，只能内联。 */
function ThemeStylePreview({ swatches }: { swatches: string[] }) {
  return (
    <div aria-hidden style={SWATCH_ROW}>
      {swatches.map((swatch, index) => (
        <span key={index} style={{ ...SWATCH, background: swatch }} />
      ))}
    </div>
  );
}

function ThemeStyleRow() {
  const themeStyle = useDisplayPreferencesStore((s) => s.themeStyle);
  const setThemeStyle = useDisplayPreferencesStore((s) => s.setThemeStyle);

  const options: SettingsOptionCard<ThemeStyle>[] = THEME_STYLE_OPTIONS.map((opt) => ({
    value: opt.value,
    label: opt.label,
    description: opt.description,
    preview: <ThemeStylePreview swatches={opt.swatches} />,
  }));

  return (
    <SettingsOptionCardRow
      title="主题风格"
      description="选择界面的设计风格，与明暗模式独立组合"
      options={options}
      value={themeStyle}
      onChange={setThemeStyle}
    />
  );
}

// ── 文件图标主题选择 ──────────────────────────────────────

/** 预览条目覆盖「通用目录 / 特殊目录 / 扩展名 / 精确文件名 / 无扩展名」五类解析路径，差异最直观。 */
const FILE_ICON_THEME_PREVIEW: readonly { kind: 'folder' | 'file'; label: string }[] = [
  { kind: 'folder', label: 'src' },
  { kind: 'folder', label: 'node_modules' },
  { kind: 'file', label: 'src/App.tsx' },
  { kind: 'file', label: 'package.json' },
  { kind: 'file', label: 'Dockerfile' },
];

const ICON_PREVIEW_ROW: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0,
};

const ICON_PREVIEW_PATH: React.CSSProperties = {
  fontSize: 11,
  lineHeight: 1.4,
  color: 'var(--fg-muted)',
  fontFamily: 'var(--font-mono, monospace)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  minWidth: 0,
};

/**
 * 用真实图标组件渲染示例条目。`FileTypeIcon` / `FolderTypeIcon` 的主题取自 Context
 * 而非 store——只有按被预览的主题包一层 Provider，同页才能并排对比。
 * 预览整体标记 `aria-hidden`：它只是图标的可视化佐证，不该污染按钮的可访问名。
 */
function FileIconThemePreview({ theme, mode }: { theme: FileIconThemeId; mode: 'dark' | 'light' }) {
  return (
    <FileIconThemeProvider theme={theme} mode={mode}>
      <div aria-hidden style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {FILE_ICON_THEME_PREVIEW.map((item) => (
          <div key={item.label} style={ICON_PREVIEW_ROW}>
            {item.kind === 'folder' ? (
              <FolderTypeIcon name={item.label} size={16} />
            ) : (
              <FileTypeIcon path={item.label} size={16} />
            )}
            <span style={ICON_PREVIEW_PATH}>{item.label}</span>
          </div>
        ))}
      </div>
    </FileIconThemeProvider>
  );
}

/** `<html data-mode>` 是 App 写入的生效值；属性缺失时回退到系统媒体查询。 */
function readPreviewMode(): 'dark' | 'light' {
  const attr = document.documentElement.getAttribute('data-mode');
  if (attr === 'light' || attr === 'dark') return attr;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * 预览要跟随「当前生效」的明暗：system 模式下同时监听 `data-mode` 属性（App 异步写入）
 * 与系统媒体查询（属性缺失时的回退来源），任一变化都重新取值。
 */
function usePreviewMode(themeMode: ThemeMode): 'dark' | 'light' {
  const [systemMode, setSystemMode] = useState<'dark' | 'light'>(readPreviewMode);

  useEffect(() => {
    if (themeMode !== 'system') return;
    const sync = () => setSystemMode(readPreviewMode());
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-mode'],
    });
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    mediaQuery.addEventListener('change', sync);
    sync();
    return () => {
      observer.disconnect();
      mediaQuery.removeEventListener('change', sync);
    };
  }, [themeMode]);

  return themeMode === 'system' ? systemMode : themeMode;
}

function FileIconThemeRow() {
  const fileIconTheme = useDisplayPreferencesStore((s) => s.fileIconTheme);
  const setFileIconTheme = useDisplayPreferencesStore((s) => s.setFileIconTheme);
  const themeMode = useDisplayPreferencesStore((s) => s.themeMode);
  const previewMode = usePreviewMode(themeMode);

  const options: SettingsOptionCard<FileIconThemeId>[] = FILE_ICON_THEMES.map((opt) => ({
    value: opt.id,
    label: opt.label,
    description: opt.description,
    preview: <FileIconThemePreview theme={opt.id} mode={previewMode} />,
  }));

  return (
    <SettingsOptionCardRow
      title="文件图标主题"
      description="文件树与文件列表的图标样式，切换后即时生效"
      options={options}
      value={fileIconTheme}
      onChange={setFileIconTheme}
      minCardWidth={180}
    />
  );
}

// ── 工具类别折叠控制 ────────────────────────────────────────

const TOOL_EXPAND_CATEGORIES: ToolExpandCategory[] = [
  'bash',
  'fileEdit',
  'fileRead',
  'mcp',
  'skill',
  'web',
  'batch',
  'other',
];

const TOOL_EXPAND_DESCRIPTIONS: Record<ToolExpandCategory, string> = {
  bash: 'bash / interactive_bash — Shell 命令执行',
  fileEdit: 'write / edit / multi_edit / patch — 文件写入与编辑',
  fileRead: 'read / grep / glob / list / codesearch — 文件读取与搜索',
  mcp: 'mcp_call / mcp_list_tools / skill_mcp — MCP 服务器工具调用',
  skill: 'skill — 技能调用',
  web: 'webfetch / websearch / google_search — 网络抓取与搜索',
  batch: 'batch — 批量并行工具调用',
  other: '其他未分类工具',
};

/**
 * 工具类别折叠行——与通用 SettingRow 不同，右侧除了开关还附带
 * 明确的文字标签（"默认展开" / "默认折叠"），消除开/关语义歧义。
 */
function ToolExpandRow({
  title,
  description,
  expanded,
  onChange,
  disabled,
  isLast,
}: {
  title: string;
  description: string;
  expanded: boolean;
  onChange: (expanded: boolean) => void;
  disabled: boolean;
  isLast: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 20,
        padding: '12px 0',
        ...(isLast ? {} : { borderBottom: '1px solid var(--border-subtle)' }),
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
        <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--fg-strong)' }}>{title}</span>
        <span style={{ fontSize: 12, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
          {description}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: expanded ? 'var(--accent)' : 'var(--fg-muted)',
            minWidth: 56,
            textAlign: 'right',
          }}
        >
          {expanded ? '默认展开' : '默认折叠'}
        </span>
        <SettingsToggle
          checked={expanded}
          onChange={disabled ? () => undefined : onChange}
          ariaLabel={`${title} ${expanded ? '默认展开' : '默认折叠'}`}
        />
      </div>
    </div>
  );
}

function ReasoningToolSection() {
  const store = useDisplayPreferencesStore();
  const globalExpand = store.toolCallsExpandedByDefault;
  const setGlobalExpand = store.setToolCallsExpandedByDefault;
  const overrides = store.toolExpandedOverrides;
  const setOverride = store.setToolExpandedOverride;

  return (
    <section style={SS}>
      <h3 style={ST}>推理与工具调用</h3>

      {/* 推理过程设置 */}
      <div style={SECTION_LIST}>
        <SettingRow
          title="显示推理过程"
          description="显示 AI 的思考过程；关闭后聊天页退化为简化提示，团队页保持精简展示"
          checked={store.showReasoningBlock}
          onChange={store.setShowReasoningBlock}
        />
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 20,
            padding: '12px 0',
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
            <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--fg-strong)' }}>
              推理过程默认展开
            </span>
            <span style={{ fontSize: 12, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
              AI 思考过程超过 5 行时默认展开，而非折叠
            </span>
          </div>
          <SettingsToggle
            checked={store.reasoningExpandedByDefault}
            onChange={store.setReasoningExpandedByDefault}
            ariaLabel="推理过程默认展开"
          />
        </div>
      </div>

      {/* 工具调用折叠分组 */}
      <div
        style={{
          marginTop: 16,
          padding: '16px 18px',
          background: 'var(--bg-overlay)',
          borderRadius: 10,
          border: '1px solid var(--border-subtle)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 20,
            marginBottom: 12,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-muted)' }}>
              工具调用默认展开
            </div>
            <span style={{ fontSize: 12, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
              开启后各工具卡片默认展开详情；关闭后除「文件编辑」外全部折叠为摘要行（文件编辑默认直接展示内容变更）。
              运行中和失败的工具始终自动展开。
            </span>
          </div>
          <SettingsToggle
            checked={globalExpand}
            onChange={setGlobalExpand}
            ariaLabel="工具调用默认展开"
          />
        </div>
        <div
          style={{
            borderTop: '1px solid var(--border-subtle)',
            paddingTop: 8,
          }}
        >
          <div style={SECTION_LIST}>
            {TOOL_EXPAND_CATEGORIES.map((cat, i) => (
              <ToolExpandRow
                key={cat}
                title={TOOL_EXPAND_CATEGORY_LABELS[cat]}
                description={TOOL_EXPAND_DESCRIPTIONS[cat]}
                expanded={overrides[cat] ?? cat === 'fileEdit'}
                onChange={(checked) => setOverride(cat, checked)}
                disabled={!globalExpand && cat !== 'fileEdit'}
                isLast={i === TOOL_EXPAND_CATEGORIES.length - 1}
              />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

// ── 默认对话模式选择 ────────────────────────────────────────

function DialogueModeSection() {
  const defaultDialogueMode = useDisplayPreferencesStore((s) => s.defaultDialogueMode);
  const setDefaultDialogueMode = useDisplayPreferencesStore((s) => s.setDefaultDialogueMode);

  const options: SettingsOptionCard<DialogueMode>[] = DIALOGUE_MODE_OPTIONS.map((option) => ({
    value: option.value,
    label: option.label,
    description: option.description,
  }));
  const selected = DIALOGUE_MODE_OPTIONS.find((option) => option.value === defaultDialogueMode);

  return (
    <section style={SS}>
      <h3 style={ST}>默认对话模式</h3>
      <SettingsOptionCardRow
        description="新建会话时使用的默认对话模式。已有会话从其元数据恢复，不受此项影响。"
        options={options}
        value={defaultDialogueMode}
        onChange={setDefaultDialogueMode}
        minCardWidth={200}
      />
      {selected && (
        <div
          style={{
            marginTop: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            background: 'var(--bg-overlay)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 8,
            padding: '12px 14px',
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-strong)' }}>
            {selected.label} · 工作规则
          </span>
          <ul
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            {selected.details.map((detail) => (
              <li key={detail} style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                <span
                  aria-hidden
                  style={{
                    width: 5,
                    height: 5,
                    borderRadius: '50%',
                    background: 'var(--accent)',
                    flexShrink: 0,
                    marginTop: 6,
                  }}
                />
                <span style={{ fontSize: 12, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
                  {detail}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

// ── 消息布局模式选择 ────────────────────────────────────────

const MESSAGE_LAYOUT_OPTIONS: {
  value: MessageLayoutMode;
  label: string;
  description: string;
}[] = [
  {
    value: 'unified',
    label: '统一左对齐',
    description: '所有消息头像在左、内容在右，占满宽度',
  },
  {
    value: 'split',
    label: '左右分列',
    description: '用户消息靠右、助手消息靠左，类似即时通讯风格',
  },
];

/** 线框行：统一模式两行都在左，分列模式用户行整体靠右且内容条用 accent 色。 */
const MESSAGE_LAYOUT_PREVIEW_ROWS: Record<
  MessageLayoutMode,
  readonly { avatarSide: 'left' | 'right'; widths: readonly number[]; user: boolean }[]
> = {
  unified: [
    { avatarSide: 'left', widths: [70, 46], user: false },
    { avatarSide: 'left', widths: [56, 36], user: false },
  ],
  split: [
    { avatarSide: 'left', widths: [70, 46], user: false },
    { avatarSide: 'right', widths: [56, 36], user: true },
  ],
};

function PreviewRow({
  avatarSide,
  widths,
  user = false,
}: {
  avatarSide: 'left' | 'right';
  widths: readonly number[];
  user?: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 6,
        flexDirection: avatarSide === 'right' ? 'row-reverse' : 'row',
      }}
    >
      <span
        style={{
          width: 10,
          height: 10,
          borderRadius: '50%',
          background: 'var(--fg-subtle)',
          flexShrink: 0,
        }}
      />
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
          alignItems: user ? 'flex-end' : 'flex-start',
        }}
      >
        {widths.map((width, index) => (
          <span
            key={index}
            style={{
              width: `${width}%`,
              height: 5,
              borderRadius: 3,
              background: user ? 'var(--accent)' : 'var(--border-strong)',
            }}
          />
        ))}
      </div>
    </div>
  );
}

/** 纯装饰的迷你布局线框图，差异一眼可辨；`aria-hidden` 避免污染卡片的可访问名。 */
function MessageLayoutPreview({ mode }: { mode: MessageLayoutMode }) {
  return (
    <div
      aria-hidden
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        borderRadius: 6,
        background: 'var(--bg-surface)',
        border: '1px solid var(--border-subtle)',
        minHeight: 56,
        justifyContent: 'center',
      }}
    >
      {MESSAGE_LAYOUT_PREVIEW_ROWS[mode].map((row, index) => (
        <PreviewRow key={index} avatarSide={row.avatarSide} widths={row.widths} user={row.user} />
      ))}
    </div>
  );
}

// ── 消息展示（执行过程折叠 / 吸顶提问）──────────────────────

/**
 * 四档的补充说明。
 *
 * 标题取 `EXECUTION_TRACE_DISPLAY_MODE_LABELS`（与聊天页渲染共用同一份文案），
 * 这里只补「这一档具体会发生什么」——只说「过程折叠」用户猜不到它和「简洁」
 * 差在哪。
 */
const EXECUTION_TRACE_MODE_DESCRIPTIONS: Record<ExecutionTraceDisplayMode, string> = {
  'never-collapse': '过程与卡片全部展开（覆盖下方「推理与工具调用」细项）',
  'collapse-after-answer': '回合进行中实时展开，回答结束后收成一行摘要',
  'collapse-always': '过程始终收成一行摘要，卡片按下方细项',
  minimal: '过程折成一行摘要、点开看细节；正文过渡语与最终回答单独成行',
};

const EXECUTION_TRACE_MODE_OPTIONS: SettingsOptionCard<ExecutionTraceDisplayMode>[] =
  EXECUTION_TRACE_DISPLAY_MODES.map((mode) => ({
    value: mode,
    label: EXECUTION_TRACE_DISPLAY_MODE_LABELS[mode],
    description: EXECUTION_TRACE_MODE_DESCRIPTIONS[mode],
  }));

function MessageDisplaySection() {
  const executionTraceMode = useDisplayPreferencesStore((s) => s.executionTraceMode);
  const setExecutionTraceMode = useDisplayPreferencesStore((s) => s.setExecutionTraceMode);
  const executionTraceCompactStats = useDisplayPreferencesStore(
    (s) => s.executionTraceCompactStats,
  );
  const setExecutionTraceCompactStats = useDisplayPreferencesStore(
    (s) => s.setExecutionTraceCompactStats,
  );
  const showPinnedQuestion = useDisplayPreferencesStore((s) => s.showPinnedQuestion);
  const setShowPinnedQuestion = useDisplayPreferencesStore((s) => s.setShowPinnedQuestion);
  const foldLongMessages = useDisplayPreferencesStore((s) => s.foldLongMessages);
  const setFoldLongMessages = useDisplayPreferencesStore((s) => s.setFoldLongMessages);

  return (
    <section style={SS}>
      <h3 style={ST}>消息展示</h3>
      <SettingsOptionCardRow
        title="折叠执行过程"
        description="选择对话中思考、工具调用、读写文件等执行过程的折叠方式。段内每张卡片的展开态由下方「推理与工具调用」控制，但选「完全不折叠」时会覆盖那些细项（过程与卡片一并展开）。"
        options={EXECUTION_TRACE_MODE_OPTIONS}
        value={executionTraceMode}
        onChange={setExecutionTraceMode}
        ariaLabel="执行过程折叠方式"
        minCardWidth={160}
      />
      <div style={{ marginTop: 8 }}>
        <SettingRow
          title="折叠头使用紧凑统计行"
          description="开启后，折叠摘要显示为「+ 38 命令 · 62 编辑 · 40 思考」的紧凑计数；关闭后显示文字摘要（如「运行了 5 次命令 · 读取了 3 个文件」）。"
          checked={executionTraceCompactStats}
          onChange={setExecutionTraceCompactStats}
        />
      </div>
      <div style={{ marginTop: 8 }}>
        <SettingRow
          title="折叠超长消息"
          description="开启后，超过 1500 字符的用户 / 助手消息会折叠到约 60vh，底部显示「展开全部 · N 字符」；关闭后完整展示（默认关闭）。"
          checked={foldLongMessages}
          onChange={setFoldLongMessages}
        />
      </div>
      <div style={{ marginTop: 8 }}>
        <SettingRow
          title="吸顶显示提问"
          description="开启后，滚动查看回复时，当前轮的提问会固定显示在对话区域顶部；关闭后不显示。"
          checked={showPinnedQuestion}
          onChange={setShowPinnedQuestion}
        />
      </div>
    </section>
  );
}

function MessageLayoutSection() {
  const messageLayout = useDisplayPreferencesStore((s) => s.messageLayout);
  const setMessageLayout = useDisplayPreferencesStore((s) => s.setMessageLayout);

  const options: SettingsOptionCard<MessageLayoutMode>[] = MESSAGE_LAYOUT_OPTIONS.map((opt) => ({
    value: opt.value,
    label: opt.label,
    description: opt.description,
    preview: <MessageLayoutPreview mode={opt.value} />,
  }));

  return (
    <section style={SS}>
      <h3 style={ST}>消息布局</h3>
      <SettingsOptionCardRow
        description="选择消息流的排列方式，切换后即时生效"
        options={options}
        value={messageLayout}
        onChange={setMessageLayout}
        minCardWidth={180}
      />
    </section>
  );
}

// ── 可读宽度（内容列宽度上限）──────────────────────────────

type ChatColumnWidthMode = ChatColumnWidth['mode'];

const CHAT_COLUMN_WIDTH_MODE_OPTIONS: {
  value: ChatColumnWidthMode;
  label: string;
  description: string;
}[] = [
  {
    value: 'auto',
    label: '自适应',
    description: '随容器宽度铺开并居中，宽屏下正文行长会拉长（默认）',
  },
  {
    value: 'fixed',
    label: '固定上限',
    description: '超过设定宽度后居中留白，把行长收窄到更易读的范围',
  },
];

/**
 * 常用宽度快捷档。
 *
 * 520px 是排版学上的一个硬锚点：正文 13px 时约 40 个中文字符/行，正好是
 * WCAG 2.1 SC 1.4.8（AAA）对 CJK 的上限（`80 chars, 40 if CJK`）；
 * 720 / 900 则覆盖「要看代码 / diff」与「宽屏但不想太窄」两种常见取舍。
 */
const CHAT_COLUMN_WIDTH_QUICK_PICKS = [
  { px: 520, label: '可读 520' },
  { px: 720, label: '标准 720' },
  { px: 900, label: '宽松 900' },
] as const;

function ChatColumnWidthSection() {
  const chatColumnWidth = useDisplayPreferencesStore((s) => s.chatColumnWidth);
  const setChatColumnWidth = useDisplayPreferencesStore((s) => s.setChatColumnWidth);

  // 数字输入用本地草稿：`<input type="number">` 在清空 / 半输入（"-"、"1"）时
  // 不能立刻写 store——clamp 会把中间态反写成下限，用户连删带打会被自己的
  // 输入顶回来。只在失焦 / Enter / 点快捷档时提交。
  const [draftPx, setDraftPx] = useState(() => String(chatColumnWidth.px));

  // 外部值变化（远端下发 / 恢复默认 / 点快捷档）时同步草稿。
  useEffect(() => {
    setDraftPx(String(chatColumnWidth.px));
  }, [chatColumnWidth.px]);

  const commitPx = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) {
      setDraftPx(String(chatColumnWidth.px));
      return;
    }
    const clamped = Math.min(CHAT_COLUMN_WIDTH_MAX_PX, Math.max(CHAT_COLUMN_WIDTH_MIN_PX, parsed));
    setDraftPx(String(clamped));
    setChatColumnWidth({ mode: 'fixed', px: clamped });
  };

  const options: SettingsOptionCard<ChatColumnWidthMode>[] = CHAT_COLUMN_WIDTH_MODE_OPTIONS.map(
    (opt) => ({
      value: opt.value,
      label: opt.label,
      description: opt.description,
    }),
  );

  return (
    <section style={SS}>
      <h3 style={ST}>可读宽度</h3>
      <SettingsOptionCardRow
        description="控制消息流的行长。选「固定上限」后，容器比设定值窄时自动跟随容器，比它宽时居中留白"
        options={options}
        value={chatColumnWidth.mode}
        onChange={(mode) => setChatColumnWidth({ mode, px: chatColumnWidth.px })}
        minCardWidth={180}
      />
      {chatColumnWidth.mode === 'fixed' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <label
              htmlFor="chat-column-width-px"
              style={{ fontSize: 12, color: 'var(--fg-default)' }}
            >
              宽度上限
            </label>
            <input
              id="chat-column-width-px"
              type="number"
              inputMode="numeric"
              min={CHAT_COLUMN_WIDTH_MIN_PX}
              max={CHAT_COLUMN_WIDTH_MAX_PX}
              step={20}
              value={draftPx}
              onChange={(event) => setDraftPx(event.target.value)}
              onBlur={(event) => commitPx(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposingKeyboardEvent(event)) return;
                if (event.key === 'Enter') commitPx(event.currentTarget.value);
              }}
              style={{ ...IS, width: 96 }}
            />
            <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>px</span>
            {CHAT_COLUMN_WIDTH_QUICK_PICKS.map((pick) => (
              <button
                key={pick.px}
                type="button"
                onClick={() => {
                  setDraftPx(String(pick.px));
                  setChatColumnWidth({ mode: 'fixed', px: pick.px });
                }}
                style={BS_GHOST}
              >
                {pick.label}
              </button>
            ))}
          </div>
          <p style={{ margin: 0, fontSize: 11, lineHeight: 1.5, color: 'var(--fg-muted)' }}>
            可设范围 {CHAT_COLUMN_WIDTH_MIN_PX}–{CHAT_COLUMN_WIDTH_MAX_PX}px。520px 约等于中文一行
            40 字，是长文阅读较舒适的上限。
          </p>
        </div>
      ) : null}
    </section>
  );
}
