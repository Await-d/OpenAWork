import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { SessionCheckpointFrameValue } from '@openAwork/web-client';
import DialogueModeToggle from '../../../pages/chat-page/mode/DialogueModeToggle.js';
import RunCodeToggle from '../../../pages/chat-page/mode/RunCodeToggle.js';
import DialogueModeSwitchButton from '../../../pages/chat-page/mode/DialogueModeSwitchButton.js';
import type { DialogueMode } from '../../../pages/chat-page/mode/dialogue-mode.js';
import type { ComposerPermissionMode } from '../composer/ComposerPermissionModeSelect.js';
import {
  ChatTodoFloatingPanel,
  ChatTopBarTodoSlot,
  type ChatTodoController,
  type TodoPanelDensity,
} from '../../conversation-runtime/views/todo-bar.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import { formatSessionCheckpointPhase } from '../../../utils/session/session-checkpoint.js';
import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';
import './ChatTopBar.css';

/**
 * 工作区绑定 chip 的可控状态。
 *
 * - 提供 `onSelect`：会话尚未产生消息（新建态），chip 可点击直接调整绑定。
 * - 省略 `onSelect`：会话已开始对话，绑定锁定，chip 只读展示。
 */
export interface WorkspaceBindingChipState {
  /** 展示名：工作区路径末段，或「未指定工作区」。 */
  label: string;
  /** 完整路径，用于 tooltip；未绑定时为 null。 */
  fullPath?: string | null;
  /** 当前 host 展示名（本机 / SSH · 连接名），用于在顶栏明示执行位置。 */
  hostLabel?: string | null;
  /** 可调整时的点击回调（打开工作区选择器）。 */
  onSelect?: () => void;
}

export interface ChatTopBarProps {
  dialogueMode: DialogueMode;
  onChangeDialogueMode: (mode: DialogueMode) => void;
  /**
   * 会话级「PTC 模式」开关（`run_code`）。与对话模式**正交**——任何模式下都能
   * 单独关掉 PTC 模式，两者互不覆盖。关掉后该工具从本会话工具面移除，下一轮生效。
   */
  runCodeDisabled?: boolean;
  onRunCodeDisabledChange?: (disabled: boolean) => void;
  /**
   * 「确认转换」CTA（仅澄清模式渲染）：确认方案完成并切到编程模式。
   * 省略该回调时不渲染按钮（team 等场景）。
   */
  onConfirmClarifySwitch?: () => void;
  clarifySwitchPending?: boolean;
  /**
   * 审批方式档位只读标识：`auto-edit` 渲染中性（aux）chip，`ask` / `yolo`
   * 不渲染任何内容（YOLO 已在输入框内可调，顶栏不再重复提示）。
   */
  permissionMode?: ComposerPermissionMode;
  /**
   * 经典（非 Fusion）布局的分屏编辑器开关。Fusion 统一面板已接管编辑器入口，
   * 不传则顶栏不渲染该按钮。
   */
  editorMode?: boolean;
  onToggleEditorMode?: () => void;
  rightOpen: boolean;
  onToggleRightOpen: () => void;
  /**
   * 经典布局的编辑器全屏开关。Fusion 的「放大」动作位于统一面板内，不传则
   * 顶栏不渲染该按钮。
   */
  editorFullScreen?: boolean;
  onToggleEditorFullScreen?: () => void;
  editorPaneTab?: 'code' | 'browser';
  onActivateCodeTab?: () => void;
  onActivateBrowserTab?: () => void;
  terminalsChip?: ReactNode;
  quickTerminalToggle?: ReactNode;
  onOpenCommandPalette?: () => void;
  bookmarkCount?: number;
  multiSelectActive?: boolean;
  onToggleMultiSelect?: () => void;
  /**
   * 经典布局的浏览器预览入口。Fusion 的预览统一从会话面板进入，不传则顶栏
   * 不渲染该按钮。
   */
  onOpenBrowser?: () => void;
  browserActive?: boolean;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  density?: 'normal' | 'compact';
  todoController?: ChatTodoController;
  todoDetailsId?: string;
  /**
   * 只读来源标识（渠道：「渠道：飞书」/ 定时任务：「定时任务」）。
   *
   * 传非空值时顶栏用只读 chip 取代三模式切换器与「确认转换」按钮——来源会话
   * （`metadata.source` 为 channel / cron）没有对话模式，其模式由来源侧配置决定。
   */
  sourceBadgeLabel?: string | null;
  /**
   * 对话模式是否已可交互。
   *
   * 已有会话路由但会话 metadata 尚未水合时为 false：这一窗口内 `dialogueMode` 只是
   * 「用户默认值」这个假值，渲染出的切换器既可能显示错误模式（来源会话没有对话模式），
   * 又是**可写的**。故未水合时一律不渲染模式控件与「确认转换」。
   * 无会话的草稿态下本地模式就是真值，调用方应传 true。
   */
  dialogueModeReady?: boolean;
  hideRightPanelToggle?: boolean;
  /** 会话信息 slot：标题 + 模型 + 模式，合并展示在左侧 */
  sessionInfo?: {
    title: string;
    modelLabel?: string | null;
    modeLabel?: string | null;
  };
  /** 当前会话进度检查点（阶段 + 一句话进展）。 */
  checkpoint?: SessionCheckpointFrameValue | null;
  /**
   * 工作区绑定 chip：新建（尚未产生消息）的会话可点击快速调整绑定，
   * 一旦产生消息则只读展示、不再允许调整。
   */
  workspaceBinding?: WorkspaceBindingChipState;
  /** 会话面板切换（Fusion 统一面板 / classic 审查面板共用同一入口） */
  reviewPanelOpened?: boolean;
  onToggleReviewPanel?: () => void;
  /** 终端面板切换（从 SessionHeaderBar 迁移） */
  terminalPanelOpened?: boolean;
  onToggleTerminalPanel?: () => void;
}

/**
 * 收敛阈值一律按**顶栏自身实测宽度**判断，不看视口宽度。
 *
 * 平板（768–1179px）上常驻侧栏会吃掉 64（Rail）+ 244（Panel），顶栏实际只剩
 * 460–700px —— 按视口断点（≤640）判断会漏掉整整一档，于是手机上已修好的溢出
 * 重叠会在平板上原样复现。实测宽度把「侧栏展开/收起」「面板拖宽」全都算进去了。
 */
const COMPACT_BAR_WIDTH_THRESHOLD = 720;
const NARROW_BAR_WIDTH_THRESHOLD = 520;

/** 「编辑自动」铅笔图标：与输入框档位控件的中档字形保持一致。 */
function AutoEditPencilGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
    </svg>
  );
}

/** 「渠道 / 定时任务」来源图标：外链式会话来源，与模式图标区分开。 */
function SourceOriginGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}

/**
 * 只读的会话来源标识（渠道 / 定时任务）。
 *
 * 这些会话**没有**「澄清 / 编程 / 程序员」对话模式——它们的工具面由渠道配置决定，
 * 故这里必须替换掉可写的三模式切换器：模式切换器不仅能改本地状态，其变更会随
 * `buildSessionMetadata` 落库，被误写成 `clarify` 会让该会话在渠道侧被澄清只读
 * 白名单收敛掉全部回复工具（见 utils/session/session-origin 的说明）。
 */
function ReadonlySourceChip({ label }: { label: string }) {
  return (
    <span
      data-testid="chat-top-bar-source-chip"
      data-readonly="true"
      data-tone="info"
      title="该会话的模式与工具由来源侧配置决定，此处只读"
      style={{
        height: 26,
        padding: '0 7px',
        borderRadius: 5,
        border: 'none',
        background: 'color-mix(in srgb, var(--aux) 18%, var(--bg-overlay))',
        color: 'var(--aux)',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--aux) 42%, var(--border-default))',
        fontSize: 10,
        fontWeight: 600,
        flexShrink: 0,
        letterSpacing: '0.04em',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        userSelect: 'none',
        maxWidth: 160,
      }}
    >
      <SourceOriginGlyph />
      <span
        style={{
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {label}
      </span>
    </span>
  );
}

/**
 * 只读的「编辑自动」标识：文件编辑 / 写入自动执行，其余工具仍需确认。
 * 使用 aux（info）中性语义——琥珀警示色只属于免审批档，避免中档被误读为危险。
 */
function ReadonlyAutoEditChip() {
  return (
    <span
      data-testid="chat-top-bar-auto-edit-chip"
      data-readonly="true"
      data-tone="info"
      title="编辑自动（在输入框中切换）"
      style={{
        height: 26,
        padding: '0 7px',
        borderRadius: 5,
        border: 'none',
        background: 'color-mix(in srgb, var(--aux) 18%, var(--bg-overlay))',
        color: 'var(--aux)',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--aux) 42%, var(--border-default))',
        fontSize: 10,
        fontWeight: 600,
        flexShrink: 0,
        letterSpacing: '0.04em',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        userSelect: 'none',
      }}
    >
      <AutoEditPencilGlyph />
      编辑自动
    </span>
  );
}

export function ChatTopBar({
  dialogueMode,
  onChangeDialogueMode,
  runCodeDisabled = false,
  onRunCodeDisabledChange,
  onConfirmClarifySwitch,
  clarifySwitchPending = false,
  permissionMode,
  editorMode = false,
  onToggleEditorMode,
  rightOpen,
  onToggleRightOpen,
  editorFullScreen = false,
  onToggleEditorFullScreen,
  editorPaneTab,
  onActivateCodeTab,
  onActivateBrowserTab,
  terminalsChip,
  quickTerminalToggle,
  onOpenCommandPalette,
  bookmarkCount = 0,
  multiSelectActive = false,
  onToggleMultiSelect,
  onOpenBrowser,
  browserActive = false,
  sidebarOpen,
  onToggleSidebar,
  density = 'normal',
  todoController,
  todoDetailsId,
  sourceBadgeLabel = null,
  dialogueModeReady = true,
  hideRightPanelToggle = false,
  sessionInfo,
  checkpoint,
  workspaceBinding,
  reviewPanelOpened = false,
  onToggleReviewPanel,
  terminalPanelOpened = false,
  onToggleTerminalPanel,
}: ChatTopBarProps) {
  const showCommandPaletteButton = useDisplayPreferencesStore((s) => s.showCommandPaletteButton);
  const showTerminalButton = useDisplayPreferencesStore((s) => s.showTerminalButton);
  const compactDensity = density === 'compact';
  const barRef = useRef<HTMLDivElement>(null);
  const todoAnchorRef = useRef<HTMLDivElement>(null);
  /** 顶栏实测内容宽度；`null` = 尚未测量（首帧 / 无 ResizeObserver 环境）。 */
  const [barWidth, setBarWidth] = useState<number | null>(null);

  // 一次测量同时服务三处：入口收敛档位、副文案档位、todo slot 形态。
  useEffect(() => {
    const node = barRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width;
        // 亚像素抖动不触发重渲染（拖拽侧栏时每帧都会回调）。
        setBarWidth((prev) => (prev !== null && Math.abs(prev - width) < 1 ? prev : width));
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const compactByViewport = useMediaQuery(MEDIA.compactMobile);
  const narrowByViewport = useMediaQuery(MEDIA.narrowMobile);
  /**
   * 待办浮层的宽度档位。
   *
   * 判据是**视口宽度**（`MEDIA.belowDesktop`，≤1179），不是上面的
   * `compactViewport`（顶栏实测宽度）—— 两者语义不同：768px 平板收起侧栏时
   * 顶栏有 768px，入口按钮仍是完整摘要，但浮层必须走紧凑档，否则按
   * `max-content` 撑到 440px 会占掉平板一屏的 44%，在手机上更会越出视口左边。
   */
  const todoDensity: TodoPanelDensity = useMediaQuery(MEDIA.belowDesktop) ? 'compact' : 'roomy';

  /**
   * 测量前（首帧 / 无 ResizeObserver 环境）回落到视口档位。
   *
   * 回落**不能**再用「视口 < 1180 就先当紧凑」这类保守判断：window.matchMedia
   * 不可用时（SSR、jsdom 测试）所有媒体查询都返回 false，那样会把桌面也判成
   * 紧凑、把桌面端功能误藏起来。宁可在平板首帧画一次满配，等 ResizeObserver
   * 回调后立刻收敛。
   */
  const compactViewport =
    barWidth === null ? compactByViewport : barWidth < COMPACT_BAR_WIDTH_THRESHOLD;
  /** 更窄一档：连会话信息里的模型 / 模式副文案也收起。 */
  const narrowViewport =
    barWidth === null ? narrowByViewport : barWidth < NARROW_BAR_WIDTH_THRESHOLD;

  /**
   * 右侧 pill 里「状态 chip」与「操作按钮」必须分组。
   *
   * 终端计数 chip（`>_ 16`，打开会话终端列表）和终端面板开关（`>_ 终端`）用的是
   * **同一个 `>_` 字形**，两者只隔 2px 并排时会读成同一个控件——现场观感就是
   * 「右上角一簇挤在一起，分不清彼此」。因此只要 chip 后面还有任何操作按钮，
   * 就在两者之间插一条分隔线，把这一簇读成「状态 | 操作」两组。
   */
  const showTerminalsChip = showTerminalButton && terminalsChip != null;
  const rightPillHasActions =
    Boolean(onToggleTerminalPanel) ||
    Boolean(onToggleReviewPanel) ||
    Boolean(onToggleEditorMode) ||
    Boolean(onOpenBrowser) ||
    Boolean(onToggleEditorFullScreen) ||
    !hideRightPanelToggle;

  return (
    <div
      ref={barRef}
      data-testid="chat-controls-bar"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        // 一定不换行 — 一旦换行右侧 pill 会跑到下一行,而 SessionTerminalsPanel
        // 等 popover 是相对 pill 定位的,跟随换行就会显示在错乱位置。
        flexWrap: 'nowrap',
        // 最右的「会话面板」原本只有 8px 内边距打底，紧挨着 pill 描边读起来像贴边；
        // 10px 让最右按钮与面板边缘之间留出可辨的呼吸。
        padding: sessionInfo ? '4px 10px' : compactDensity ? '4px 10px' : '6px 12px',
        borderBottom: '1px solid var(--border-subtle)',
        flexShrink: 0,
        background: 'var(--bg-overlay)',
        minHeight: sessionInfo ? 36 : compactDensity ? 36 : 44,
        // 让中间 group 在窄屏时可被压缩,但本行不换。
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minWidth: 0,
          flex: '1 1 0',
          flexWrap: 'nowrap',
          overflow: 'hidden',
        }}
      >
        {onToggleSidebar && (
          <button
            type="button"
            onClick={onToggleSidebar}
            title={sidebarOpen ? '收起会话列表' : '展开会话列表'}
            aria-label={sidebarOpen ? '收起会话列表' : '展开会话列表'}
            aria-pressed={!!sidebarOpen}
            style={{
              width: 26,
              height: 26,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              border: sidebarOpen
                ? '1px solid color-mix(in oklch, var(--accent) 30%, var(--border-default))'
                : '1px solid var(--border-subtle)',
              borderRadius: 6,
              background: sidebarOpen
                ? 'color-mix(in oklch, var(--accent) 12%, transparent)'
                : 'transparent',
              color: sidebarOpen ? 'var(--accent)' : 'var(--fg-default)',
              cursor: 'pointer',
              flexShrink: 0,
              fontSize: 0,
            }}
          >
            <svg
              aria-hidden="true"
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="9" y1="3" x2="9" y2="21" />
            </svg>
          </button>
        )}

        {/* 会话信息：标题 + 模型/模式（来自 SessionHeaderBar 合并）；工作区由绑定 chip 单独渲染 */}
        {sessionInfo && (
          <>
            <span
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: 'var(--fg-strong)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                flexShrink: 1,
                minWidth: 0,
                maxWidth: 160,
              }}
              title={sessionInfo.title}
            >
              {sessionInfo.title}
            </span>
            {/* 超窄屏收起模型 / 模式副文案：这两段是「信息」而非「操作」，
                在 375px 上会把标题挤到只剩两三个字符。 */}
            {!narrowViewport && (
              <span
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 11,
                  color: 'var(--fg-muted)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  flexShrink: 1,
                  minWidth: 0,
                }}
              >
                {sessionInfo.modelLabel && (
                  <span
                    style={{
                      color: 'var(--aux)',
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {sessionInfo.modelLabel}
                  </span>
                )}
                {sessionInfo.modeLabel && (
                  <>
                    <span>·</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {sessionInfo.modeLabel}
                    </span>
                  </>
                )}
              </span>
            )}
          </>
        )}

        {checkpoint && (
          <span
            style={{
              alignItems: 'center',
              color: 'var(--fg-muted)',
              display: 'inline-flex',
              flexShrink: 1,
              fontSize: 10,
              gap: 4,
              minWidth: 0,
              overflow: 'hidden',
              whiteSpace: 'nowrap',
            }}
            title={`${formatSessionCheckpointPhase(checkpoint.phase)}：${checkpoint.note}${
              checkpoint.blockedReason ? `（阻塞：${checkpoint.blockedReason}）` : ''
            }`}
          >
            <span
              style={{
                color: checkpoint.phase === 'blocked' ? 'var(--danger)' : 'var(--accent)',
                flexShrink: 0,
                fontWeight: 600,
              }}
            >
              {formatSessionCheckpointPhase(checkpoint.phase)}
            </span>
            {!narrowViewport && (
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {checkpoint.note}
              </span>
            )}
          </span>
        )}

        {workspaceBinding && (
          <WorkspaceBindingChip binding={workspaceBinding} compact={narrowViewport} />
        )}

        {(sessionInfo || workspaceBinding) && (
          <>
            {/* 分隔线 */}
            <span
              style={{
                width: 1,
                height: 14,
                background: 'var(--border-subtle)',
                flexShrink: 0,
              }}
            />
          </>
        )}

        {/* 来源会话（渠道 / 定时任务）用只读 chip；metadata 未水合时两者都不渲染。 */}
        {sourceBadgeLabel !== null ? (
          <ReadonlySourceChip label={sourceBadgeLabel} />
        ) : dialogueModeReady ? (
          <>
            <DialogueModeToggle
              mode={dialogueMode}
              onChange={onChangeDialogueMode}
              style={{ flexShrink: compactViewport ? 0 : 1, minWidth: 0 }}
            />
            {onRunCodeDisabledChange ? (
              <RunCodeToggle
                disabled={runCodeDisabled}
                onChange={onRunCodeDisabledChange}
                style={{ flexShrink: 0 }}
              />
            ) : null}
          </>
        ) : null}

        {/* 「确认转换」只在澄清模式有意义：未水合 / 来源会话一律不渲染。 */}
        {onConfirmClarifySwitch && dialogueModeReady && sourceBadgeLabel === null ? (
          <DialogueModeSwitchButton
            mode={dialogueMode}
            onConfirm={onConfirmClarifySwitch}
            pending={clarifySwitchPending}
            style={{ marginLeft: 4 }}
          />
        ) : null}

        {/* Command palette trigger */}
        {onOpenCommandPalette && showCommandPaletteButton && !compactViewport && (
          <button
            type="button"
            onClick={onOpenCommandPalette}
            title="命令面板 (⌘K)"
            style={{
              height: 24,
              padding: '0 8px',
              borderRadius: 5,
              border: '1px solid var(--border-subtle)',
              background: 'transparent',
              color: 'var(--fg-muted)',
              fontSize: 10,
              fontWeight: 500,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              flexShrink: 0,
            }}
          >
            <svg
              aria-hidden="true"
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.35-4.35" />
            </svg>
            ⌘K
          </button>
        )}

        {/* Bookmark count indicator */}
        {bookmarkCount > 0 && !compactViewport && (
          <span
            title={`当前会话有 ${bookmarkCount} 条收藏消息`}
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: 'var(--fg-muted)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              flexShrink: 0,
            }}
          >
            ⭐ {bookmarkCount}
          </span>
        )}

        {/* Multi-select toggle */}
        {onToggleMultiSelect && !compactViewport && (
          <button
            type="button"
            onClick={onToggleMultiSelect}
            aria-pressed={multiSelectActive}
            title={multiSelectActive ? '退出多选模式 (⌘⇧M)' : '多选消息 (⌘⇧M)'}
            style={{
              height: 24,
              padding: '0 7px',
              borderRadius: 5,
              border: multiSelectActive
                ? '1px solid var(--accent)'
                : '1px solid var(--border-subtle)',
              background: multiSelectActive
                ? 'color-mix(in oklch, var(--accent) 12%, transparent)'
                : 'transparent',
              color: multiSelectActive ? 'var(--accent)' : 'var(--fg-muted)',
              fontSize: 10,
              fontWeight: 500,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              flexShrink: 0,
            }}
          >
            ☑ 多选
          </button>
        )}
      </div>

      {todoController && todoDetailsId ? (
        <div ref={todoAnchorRef} className="chat-todo-topbar-anchor">
          <ChatTopBarTodoSlot
            controller={todoController}
            detailsId={todoDetailsId}
            compact={compactViewport}
          />
          <ChatTodoFloatingPanel
            controller={todoController}
            detailsId={todoDetailsId}
            anchorRef={todoAnchorRef}
            density={todoDensity}
          />
        </div>
      ) : null}

      {/* Right group: 状态 chip + 面板开关 — unified pill container */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          // 这一簇原来只有 2px 间距 + 7px 内边距，四个 26px 的小控件连成一片，
          // 现场观感是「挤成一排、分不清彼此」。4px 间距让每个控件的可点区域读得出来。
          gap: 4,
          // todo anchor 存在时由其 margin-left:auto 把右 pill 一起推到右侧；
          // anchor 不存在时右 pill 自己负责对齐。
          marginLeft: todoController && todoDetailsId ? undefined : 'auto',
          flexShrink: 0,
          padding: '2px 4px',
          borderRadius: 8,
          background: 'var(--bg-overlay)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        {showTerminalsChip ? terminalsChip : null}
        {/* 状态 chip 与面板开关之间的分组线：两者都用 `>_` 字形，不分隔会读成一个控件。 */}
        {showTerminalsChip && rightPillHasActions ? (
          <span
            aria-hidden="true"
            data-testid="chat-top-bar-pill-divider"
            className="chat-top-bar__pill-divider"
          />
        ) : null}
        {/* 终端面板切换 */}
        {onToggleTerminalPanel && (
          <button
            type="button"
            onClick={onToggleTerminalPanel}
            title={terminalPanelOpened ? '收起终端面板' : '展开终端面板'}
            className={`icon-btn${terminalPanelOpened ? ' active' : ''}`}
            style={{
              height: 26,
              padding: '0 7px',
              borderRadius: 5,
              border: 'none',
              background: terminalPanelOpened
                ? 'color-mix(in oklch, var(--accent) 12%, transparent)'
                : 'transparent',
              color: terminalPanelOpened ? 'var(--accent)' : 'var(--fg-muted)',
              fontSize: 10,
              fontWeight: 600,
              cursor: 'pointer',
              flexShrink: 0,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
            }}
          >
            <svg
              aria-hidden="true"
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
            {compactViewport ? null : '终端'}
          </button>
        )}
        {/* 会话面板切换 */}
        {onToggleReviewPanel && (
          <button
            type="button"
            onClick={onToggleReviewPanel}
            title={reviewPanelOpened ? '收起会话面板' : '展开会话面板'}
            className={`icon-btn${reviewPanelOpened ? ' active' : ''}`}
            style={{
              height: 26,
              padding: '0 7px',
              borderRadius: 5,
              border: 'none',
              background: reviewPanelOpened
                ? 'color-mix(in oklch, var(--accent) 12%, transparent)'
                : 'transparent',
              color: reviewPanelOpened ? 'var(--accent)' : 'var(--fg-muted)',
              fontSize: 10,
              fontWeight: 600,
              cursor: 'pointer',
              flexShrink: 0,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
            }}
          >
            <svg
              aria-hidden="true"
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="15" y1="3" x2="15" y2="21" />
            </svg>
            {compactViewport ? null : '会话面板'}
          </button>
        )}
        {permissionMode === 'auto-edit' && !compactViewport && <ReadonlyAutoEditChip />}
        {onToggleEditorMode && (
          <button
            type="button"
            data-testid="chat-top-bar-editor-toggle"
            onClick={() => {
              if (onActivateCodeTab) {
                onActivateCodeTab();
                return;
              }
              onToggleEditorMode();
            }}
            title={
              editorMode && editorPaneTab === 'code'
                ? '关闭代码编辑器'
                : editorMode
                  ? '切换到代码编辑器'
                  : '打开代码编辑器'
            }
            className={`icon-btn${editorMode && (editorPaneTab === undefined || editorPaneTab === 'code') ? ' active' : ''}`}
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              border: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="16 18 22 12 16 6" />
              <polyline points="8 6 2 12 8 18" />
            </svg>
          </button>
        )}
        {onOpenBrowser && (
          <button
            type="button"
            data-testid="chat-top-bar-browser-toggle"
            onClick={() => {
              if (onActivateBrowserTab) {
                onActivateBrowserTab();
                return;
              }
              onOpenBrowser();
            }}
            title={
              editorMode && editorPaneTab === 'browser'
                ? '关闭浏览器预览'
                : editorMode
                  ? '切换到浏览器预览'
                  : '打开浏览器预览'
            }
            className={`icon-btn${editorMode && editorPaneTab === 'browser' ? ' active' : ''}`}
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              border: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="2" y1="12" x2="22" y2="12" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
          </button>
        )}
        {onToggleEditorFullScreen && (
          <button
            type="button"
            data-testid="chat-top-bar-fullscreen-toggle"
            onClick={onToggleEditorFullScreen}
            aria-pressed={editorFullScreen}
            title={
              editorFullScreen ? '退出全屏 · 恢复分屏对话' : '全屏编辑器/浏览器 · 占据整个内容区'
            }
            className={`icon-btn${editorFullScreen ? ' active' : ''}`}
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              border: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {editorFullScreen ? (
              <svg
                aria-hidden="true"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="4 14 10 14 10 20" />
                <polyline points="20 10 14 10 14 4" />
                <line x1="14" y1="10" x2="21" y2="3" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            ) : (
              <svg
                aria-hidden="true"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            )}
          </button>
        )}
        {hideRightPanelToggle ? null : (
          <button
            type="button"
            onClick={onToggleRightOpen}
            title={rightOpen ? '收起面板' : '展开面板'}
            className={`icon-btn${rightOpen ? ' active' : ''}`}
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              border: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <svg
              aria-hidden="true"
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="15" y1="3" x2="15" y2="21" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * 工作区绑定 chip。
 *
 * 新建（未产生消息）的会话渲染为可点击按钮，一键调整绑定的工作区；
 * 已开始对话后渲染为只读态（无 `onSelect`），并把锁定原因放进 tooltip。
 */
function WorkspaceBindingChip({
  binding,
  compact = false,
}: {
  binding: WorkspaceBindingChipState;
  /** 窄屏只留图标：标签最长 160px，在 375px 顶栏里放不下。 */
  compact?: boolean;
}) {
  const fullPath = binding.fullPath ?? null;
  const hostLabel = binding.hostLabel ?? null;
  const content = (
    <>
      <svg
        aria-hidden="true"
        width="11"
        height="11"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
      </svg>
      {compact ? null : hostLabel ? (
        <span
          data-testid="chat-top-bar-host-label"
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            maxWidth: 120,
            color: hostLabel.startsWith('SSH') ? 'var(--aux)' : 'var(--fg-muted)',
            fontWeight: 600,
          }}
        >
          {hostLabel}
        </span>
      ) : null}
      {!compact && hostLabel ? <span aria-hidden="true">·</span> : null}
      {compact ? null : (
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            maxWidth: 160,
          }}
        >
          {binding.label}
        </span>
      )}
      {binding.onSelect ? (
        <svg
          aria-hidden="true"
          width="9"
          height="9"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      ) : null}
    </>
  );

  if (!binding.onSelect) {
    return (
      <span
        className="chat-top-bar__workspace-chip"
        data-interactive="false"
        data-testid="chat-top-bar-workspace-binding"
        title={
          fullPath
            ? `${hostLabel ? `Host：${hostLabel} · ` : ''}工作区：${fullPath}（已开始对话，绑定已锁定）`
            : `${hostLabel ? `Host：${hostLabel} · ` : ''}未指定工作区（已开始对话，绑定已锁定）`
        }
      >
        {content}
      </span>
    );
  }

  const actionLabel = fullPath
    ? `调整绑定工作区：${hostLabel ? `${hostLabel} · ` : ''}${fullPath}`
    : '选择要绑定的工作区';
  return (
    <button
      type="button"
      className="chat-top-bar__workspace-chip"
      data-interactive="true"
      data-testid="chat-top-bar-workspace-binding"
      onClick={binding.onSelect}
      title={actionLabel}
      aria-label={actionLabel}
    >
      {content}
    </button>
  );
}
