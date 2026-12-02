/**
 * BaseSessionRow — 会话列表行的共享骨架组件
 *
 * 提供统一的行容器、标题行（图标 + 标题 + 时间）、副行（元信息 / hover 操作切换）、
 * 以及可选的扩展内容插槽。chat 和 team 两侧通过 props/children 注入各自的差异化内容。
 *
 * 设计方向：
 * - 通过背景色 + 边框 + 阴影区分 active/hover 态（无额外色条）
 * - 微妙的浮起效果（hover 时 translateY + shadow）
 * - 圆角 10px，柔和现代感
 * - transition 使用 cubic-bezier 缓动，手感更有弹性
 *
 * 视觉结构：
 *   ┌──────────────────────────────────────────────────────┐
 *   │ [icon slot]  title ·······  [time ↔ hover 操作]      │  ← headRow（右侧槽位互斥显示）
 *   │ [meta slot]                                          │  ← metaRow（compact 时嵌在标题正下方）
 *   │ [extra slot]                                         │  ← optional
 *   └──────────────────────────────────────────────────────┘
 */

import React, {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { isImeComposingKeyboardEvent } from '@openAwork/shared-ui';
import {
  formatSessionTime,
  formatSessionTimeTitle,
  type SessionTimeInput,
} from '../../../utils/session/format-session-time.js';
import { useSessionRowClock } from './use-session-row-clock.js';
import './BaseSessionRow.css';

/** 触屏长按判定：按住 500ms 且位移不超过 8px 视为长按。 */
const LONG_PRESS_DELAY_MS = 500;
const LONG_PRESS_MOVE_TOLERANCE_PX = 8;

// ─── Density presets ─────────────────────────────────────────────────────────

export type BaseSessionRowDensity = 'compact' | 'cozy';

interface DensityTokens {
  rowGap: number;
  rowPadding: string;
  rowMargin: string;
  headGap: number;
  metaMinHeight: number;
}

const DENSITY: Record<BaseSessionRowDensity, DensityTokens> = {
  // 紧凑模式：chat 端使用，最大化每屏可见的会话条数
  compact: {
    rowGap: 0,
    rowPadding: '2px 6px',
    rowMargin: '0',
    headGap: 6,
    metaMinHeight: 14,
  },
  // 宽松模式：team 端使用，给进度条 / agent 头像留出呼吸空间
  cozy: {
    rowGap: 4,
    rowPadding: '7px 10px',
    rowMargin: '0 5px 2px',
    headGap: 8,
    metaMinHeight: 18,
  },
};

// ─── Styles ──────────────────────────────────────────────────────────────────

const TITLE_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  fontSize: 12,
  lineHeight: '1.35',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const TIME_STYLE: CSSProperties = {
  flexShrink: 0,
  fontSize: 10,
  color: 'var(--fg-muted)',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  lineHeight: '18px',
};

const META_ROW_BASE_STYLE: CSSProperties = {
  position: 'relative',
};

const ACTION_BTN_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 22,
  height: 22,
  borderRadius: 5,
  border: 'none',
  color: 'var(--fg-muted)',
  cursor: 'pointer',
  padding: 0,
  flexShrink: 0,
};

// ─── Types ───────────────────────────────────────────────────────────────────

export interface BaseSessionRowAction {
  key: string;
  title: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  /**
   * 该操作正在执行（如删除请求进行中）。
   * 用环形 spinner 替换图标，并标记 `aria-busy`，让用户点下去立刻看到反馈，
   * 而不是只有按钮变灰、等接口返回才发生变化。
   */
  loading?: boolean;
}

export interface BaseSessionRowProps {
  /** 唯一标识 */
  sessionId: string;
  /** 标题文本 */
  title: string;
  /** 时间显示文本 */
  timeLabel?: string;
  /** 时间 tooltip */
  timeTitle?: string;
  /**
   * 时间原值（`updated_at` 等）。提供时**优先于** `timeLabel` / `timeTitle`：
   * 文案由组件内部按本地时钟重算，所以「刚刚 / N分钟前」会随真实时间推进，
   * 而不是冻在「下一次列表刷新引起的重渲染」上（列表刷新在快照语义相等时
   * 会保留旧数组引用，根本不会触发重渲染）。
   *
   * 只传 `timeLabel` 是给「外部已格式化好、不需要动」的调用方保留的入口。
   */
  timeValue?: SessionTimeInput;
  /**
   * 会话是否处于**忙碌态**（`running` 或 `paused`，含子树聚合：子代理在跑也算）。
   *
   * 注意它不只是 `state_status === 'running'`——`paused`（等审批 / 等回答）同样算忙：
   * 那种情况下会话既不空闲、也不该被相对时间掩盖（`updated_at` 在等审批期间不会推进，
   * 文案会从「刚刚」一路走到「N分钟前」，让用户以为它已经停了）。具体显示什么字由
   * `stateLabel` 决定。
   *
   * 忙碌的行**不显示相对时间**，改显示 `stateLabel`：
   * `sessions.updated_at` 只在「状态写入 / 元数据写入 / 标题生成」时推进，而一轮里
   * 可能长时间没有这些写入（单轮长时间流式输出、等上游首 token、长命令执行），
   * 于是活跃会话的文案会从「刚刚」一路走到「N分钟前」，与「它正在跑」直接矛盾。
   * 相对时间对忙碌的行没有信息量；「这轮从什么时候开始的」由 tooltip 里的真实
   * 时间回答。
   *
   * 同时**停掉这一行的 ticker**（`useSessionRowClock(null)`）：文案不再随时间变化，
   * 继续每 10 秒 setState 只会让忙碌的行白重渲染。
   */
  running?: boolean;
  /**
   * 忙碌时时间槽位显示的文案。默认「进行中」。
   *
   * 调用方按真实状态传：`running` → 「进行中」，`paused` → 「等待处理」。不传则
   * 一律「进行中」（单跑工具的场景够用）。
   */
  stateLabel?: string;
  /** 是否选中态 */
  active?: boolean;
  /** 是否 hover 态 */
  hovered?: boolean;
  /** 图标插槽（左侧 icon box） */
  icon?: ReactNode;
  /**
   * 前导插槽：渲染在 icon 之前（如子代理折叠箭头）。
   * 内部为按钮时，`isNestedInteractiveTarget` 会阻止触发行选择。
   */
  leadingSlot?: ReactNode;
  /** 元信息插槽（标题下方，非 hover 时显示） */
  meta?: ReactNode;
  /** 额外内容插槽（meta 行下方，始终显示） */
  extra?: ReactNode;
  /** hover 时显示的操作按钮 */
  actions?: BaseSessionRowAction[];
  /** 是否在 hover 时隐藏 meta 行（切换为 actions） */
  hideMetaOnHover?: boolean;
  /** 点击行 */
  onSelect?: (sessionId: string) => void;
  /** 右键菜单 */
  onContextMenu?: (event: MouseEvent, sessionId: string) => void;
  /**
   * 长按（触屏 / 触摸板）回调，参数为触发位置。
   * 用于在没有 hover 能力的设备上打开与右键等价的菜单。
   */
  onLongPress?: (position: { x: number; y: number }) => void;
  /** hover 状态变化 */
  onHoverChange?: (sessionId: string | null) => void;
  /** 鼠标进入时的预加载回调 */
  onPreload?: (sessionId: string) => void;
  /** 指针位置变化（用于恢复 hover） */
  onPointerPositionChange?: (position: { x: number; y: number } | null) => void;
  /** 自定义 data 属性 */
  dataState?: string;
  /** aria-label */
  ariaLabel?: string;
  /** 是否正在重命名 */
  renaming?: boolean;
  /** 重命名输入框内容 */
  renameValue?: string;
  /** 重命名输入框变化 */
  onRenameChange?: (value: string) => void;
  /** 提交重命名 */
  onRenameCommit?: (sessionId: string) => void;
  /**
   * 标题插槽：当提供时，替换默认的 `<span>{title}</span>` 渲染，
   * 用于注入 InlineEditor 等自定义标题组件。当外部 `renaming=true` 时，
   * 仍然显示内置的重命名 input（保持动作按钮触发的重命名流程正常工作）。
   */
  titleSlot?: ReactNode;
  /**
   * 行密度。compact = chat 端紧凑模式，cozy = team 端宽松模式（默认）。
   * 影响内边距、行间距、meta 行最小高度。
   */
  density?: BaseSessionRowDensity;
  /**
   * 置顶态：标题前渲染一枚小图钉，行底色换成淡强调色。
   * 置顶只改变排序、不改变分组结构，所以必须给出行内标识——
   * 否则用户只能靠「这条排在前面」去猜，排序一变就完全看不出来。
   */
  pinned?: boolean;
  /**
   * 行级忙碌态（如删除请求进行中）：整体降透明、时间槽位换成环形 spinner。
   * 与 `actions[].loading` 互补——右键菜单触发时行内操作按钮并不可见，
   * 只靠按钮 spinner 会看不到任何反馈。
   */
  busy?: boolean;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function isNestedInteractiveTarget(target: EventTarget | null): target is Element {
  return target instanceof Element && target.closest('button, input, textarea, select, a') !== null;
}

// ─── Action button ───────────────────────────────────────────────────────────

interface SessionActionButtonProps {
  action: BaseSessionRowAction;
  /** compact 模式下按钮更小，贴合浮层高度 */
  compact?: boolean;
  /** 操作区是否可见；不可见时移出 tab 序列 */
  visible: boolean;
}

function SessionActionButton({ action, compact = false, visible }: SessionActionButtonProps) {
  return (
    <button
      type="button"
      className="base-session-action-btn"
      data-danger={action.danger ? 'true' : undefined}
      onClick={(event) => {
        event.stopPropagation();
        action.onClick();
      }}
      tabIndex={visible ? 0 : -1}
      disabled={action.disabled}
      title={action.title}
      aria-busy={action.loading ? 'true' : undefined}
      style={{
        ...ACTION_BTN_STYLE,
        ...(compact ? { width: 18, height: 16, borderRadius: 4 } : {}),
        color: action.danger ? 'var(--danger)' : ACTION_BTN_STYLE.color,
        opacity: action.loading ? 1 : action.disabled ? 0.45 : 1,
        cursor: action.loading ? 'progress' : action.disabled ? 'wait' : 'pointer',
      }}
    >
      {action.loading ? <span className="session-row-spinner" aria-hidden="true" /> : action.icon}
    </button>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

export function BaseSessionRow({
  sessionId,
  title,
  timeLabel,
  timeTitle,
  timeValue,
  running = false,
  stateLabel = '进行中',
  active = false,
  hovered = false,
  icon,
  leadingSlot,
  meta,
  extra,
  actions,
  hideMetaOnHover = true,
  onSelect,
  onContextMenu,
  onLongPress,
  onHoverChange,
  onPreload,
  onPointerPositionChange,
  dataState,
  ariaLabel,
  renaming = false,
  renameValue,
  onRenameChange,
  onRenameCommit,
  titleSlot,
  density = 'cozy',
  pinned = false,
  busy = false,
}: BaseSessionRowProps) {
  const tokens = DENSITY[density];
  // 时间文案必须由本组件自己算：`timeLabel` 是渲染期一次性求值的字符串，
  // 而这一行的数据可能很久不变（列表刷新在语义相等时保留旧引用 ⇒ 不重渲染），
  // 于是「刚刚」会一直停在「刚刚」。时钟按时档位推进，只在文案真会变时才唤醒。
  const clockNow = useSessionRowClock(running ? null : timeValue);
  const displayTimeLabel = running
    ? stateLabel
    : timeValue === undefined
      ? timeLabel
      : formatSessionTime(timeValue, clockNow);
  const displayTimeTitle = running
    ? `${stateLabel} · 最后活动 ${formatSessionTimeTitle(timeValue) || '未知'}`
    : timeValue === undefined
      ? timeTitle
      : formatSessionTimeTitle(timeValue);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTriggeredRef = useRef(false);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (longPressTriggeredRef.current) {
      // 长按已打开菜单：抑制随后的 click，避免误触打开会话。
      longPressTriggeredRef.current = false;
      return;
    }
    if (isNestedInteractiveTarget(event.target)) return;
    onSelect?.(sessionId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isNestedInteractiveTarget(event.target)) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect?.(sessionId);
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!onLongPress || event.button !== 0) return;
    if (isNestedInteractiveTarget(event.target)) return;

    const { clientX, clientY } = event;
    longPressTriggeredRef.current = false;
    longPressStartRef.current = { x: clientX, y: clientY };
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
    }
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      longPressTriggeredRef.current = true;
      onLongPress({ x: clientX, y: clientY });
    }, LONG_PRESS_DELAY_MS);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = longPressStartRef.current;
    if (!start) return;
    if (
      Math.abs(event.clientX - start.x) > LONG_PRESS_MOVE_TOLERANCE_PX ||
      Math.abs(event.clientY - start.y) > LONG_PRESS_MOVE_TOLERANCE_PX
    ) {
      cancelLongPress();
    }
  };

  const showActions = hovered && !renaming && !!actions && actions.length > 0;
  const hasActions = !!actions && actions.length > 0;
  // 紧凑模式：meta 与标题视觉上紧贴，嵌入到标题所在的列里
  const inlineMeta = density === 'compact';
  const hasInlineMetaContent = inlineMeta && (!!meta || hasActions);
  const hasOuterMetaContent = !inlineMeta && (!!meta || hasActions);

  return (
    <div
      role="button"
      tabIndex={0}
      className="base-session-row"
      data-session-id={sessionId}
      data-session-state={dataState}
      data-pinned={pinned ? 'true' : undefined}
      data-busy={busy ? 'true' : undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => {
        event.preventDefault();
        onContextMenu?.(event, sessionId);
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={cancelLongPress}
      onPointerLeave={cancelLongPress}
      onPointerCancel={cancelLongPress}
      onMouseEnter={(event) => {
        onPreload?.(sessionId);
        onPointerPositionChange?.({ x: event.clientX, y: event.clientY });
        onHoverChange?.(sessionId);
      }}
      onMouseMove={(event) => {
        onPointerPositionChange?.({ x: event.clientX, y: event.clientY });
      }}
      onMouseLeave={() => {
        onPointerPositionChange?.(null);
        onHoverChange?.(null);
      }}
      onFocusCapture={() => {
        onPreload?.(sessionId);
        onHoverChange?.(sessionId);
      }}
      onBlurCapture={(event) => {
        const nextTarget = event.relatedTarget;
        if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
          onHoverChange?.(null);
        }
      }}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: tokens.rowGap,
        padding: tokens.rowPadding,
        margin: tokens.rowMargin,
        borderRadius: 10,
        border: '1px solid transparent',
        cursor: 'pointer',
        transition:
          'background 160ms cubic-bezier(0.4, 0, 0.2, 1), border-color 160ms ease, box-shadow 160ms ease, transform 160ms ease, opacity 160ms ease',
        position: 'relative',
        // 态优先级：active > hovered > pinned > 默认。置顶只给淡强调底色，
        // 不抢选中态的主视觉，也不额外加左侧色条（与 active/hover 的现有区分方式保持一致）。
        background: active
          ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-overlay))'
          : hovered
            ? 'color-mix(in srgb, var(--fg-muted) 5%, transparent)'
            : pinned
              ? 'color-mix(in srgb, var(--accent) 7%, transparent)'
              : 'transparent',
        borderColor: active
          ? 'color-mix(in srgb, var(--accent) 28%, transparent)'
          : pinned
            ? 'color-mix(in srgb, var(--accent) 15%, transparent)'
            : 'transparent',
        boxShadow: active
          ? '0 1px 6px color-mix(in srgb, var(--accent) 14%, transparent)'
          : hovered
            ? 'var(--shadow-sm)'
            : 'none',
        transform: hovered && !active ? 'translateY(-1px)' : 'translateY(0)',
        opacity: busy ? 0.55 : 1,
      }}
      title={title}
      aria-current={active ? 'true' : undefined}
      aria-busy={busy ? 'true' : undefined}
      // 行自身是 role=button：带 aria-label 时子元素的 aria-label 不会被读屏播报，
      // 因此置顶信息必须并进行名，否则读屏用户拿不到这个状态。
      aria-label={ariaLabel ?? (pinned ? `${title}（已置顶）` : title)}
    >
      {/* Head row: icon + title (+ meta inline in compact) + time */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: tokens.headGap,
          minWidth: 0,
        }}
      >
        {leadingSlot}
        {icon}
        {pinned && (
          <span className="base-session-row__pin" role="img" aria-label="已置顶" title="已置顶">
            {PinIcon}
          </span>
        )}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: density === 'compact' ? 1 : 1,
            pointerEvents: 'none',
          }}
        >
          {renaming ? (
            <input
              className="session-rename-input"
              ref={(element) => element?.focus()}
              value={renameValue ?? ''}
              onChange={(event) => onRenameChange?.(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposingKeyboardEvent(event)) return;
                event.stopPropagation();
                if (event.key === 'Enter' || event.key === 'Escape') {
                  onRenameCommit?.(sessionId);
                }
              }}
              onBlur={() => onRenameCommit?.(sessionId)}
              style={{
                flex: 1,
                minWidth: 0,
                background: 'var(--bg-overlay)',
                border: '1px solid var(--accent)',
                borderRadius: 6,
                padding: '3px 6px',
                color: 'var(--fg-strong)',
                fontSize: 12,
              }}
            />
          ) : (
            (titleSlot ?? (
              <span
                style={{
                  ...TITLE_STYLE,
                  lineHeight: density === 'compact' ? '1.25' : '1.35',
                  fontWeight: active ? 600 : 400,
                  color: active ? 'var(--fg-strong)' : 'var(--fg-default)',
                  pointerEvents: 'auto',
                }}
              >
                {title}
              </span>
            ))
          )}

          {/* compact 模式下 meta 直接嵌入在标题正下方，与标题同 X 对齐；hover 操作位于标题行右侧槽位，不会与之重叠 */}
          {hasInlineMetaContent && !renaming && meta && (
            <div
              style={{
                position: 'relative',
                minHeight: 14,
                display: 'flex',
                alignItems: 'center',
                pointerEvents: 'auto',
              }}
            >
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                {meta}
              </span>
            </div>
          )}
        </div>
        {/*
          右侧槽位：时间与 hover 操作共用同一格（grid 叠放），
          槽位宽度取二者较大值 —— 既不会压住标题，也不会因 hover 导致行内宽度抖动。
        */}
        {(busy || displayTimeLabel || (inlineMeta && hasActions)) && (
          <div
            style={{
              flexShrink: 0,
              alignSelf: 'flex-start',
              display: 'grid',
              gridTemplateAreas: '"slot"',
              justifyItems: 'end',
              alignItems: 'center',
              height: 18,
            }}
          >
            {busy ? (
              // 忙碌时时间被 spinner 顶替：删除请求进行中也要有可见反馈，
              // 否则用户点完只能干等接口返回。
              <span
                className="session-row-spinner"
                style={{ gridArea: 'slot' }}
                aria-hidden="true"
              />
            ) : (
              displayTimeLabel && (
                <span
                  style={{
                    ...TIME_STYLE,
                    gridArea: 'slot',
                    opacity: inlineMeta && showActions ? 0 : 1,
                    transition: 'opacity 120ms ease-out',
                  }}
                  title={displayTimeTitle}
                >
                  {displayTimeLabel}
                </span>
              )
            )}
            {inlineMeta && hasActions && (
              <div
                className="session-actions"
                style={{
                  gridArea: 'slot',
                  display: 'flex',
                  justifyContent: 'flex-end',
                  alignItems: 'center',
                  gap: 2,
                  height: 16,
                  opacity: showActions ? 1 : 0,
                  transform: showActions ? 'translateY(0)' : 'translateY(2px)',
                  transition: 'opacity 120ms ease-out, transform 120ms ease-out',
                  pointerEvents: showActions ? 'auto' : 'none',
                  willChange: 'opacity, transform',
                }}
              >
                {actions!.map((action) => (
                  <SessionActionButton
                    key={action.key}
                    action={action}
                    compact
                    visible={showActions}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 非 compact 模式时才使用外层 meta 行 */}
      {hasOuterMetaContent && (
        <div style={{ ...META_ROW_BASE_STYLE, minHeight: tokens.metaMinHeight }}>
          {meta && (
            <span
              style={{
                position: hideMetaOnHover ? 'absolute' : 'relative',
                inset: hideMetaOnHover ? 0 : undefined,
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                opacity: hideMetaOnHover && showActions ? 0 : 1,
                transition: 'opacity 120ms ease-out',
                pointerEvents: hideMetaOnHover && showActions ? 'none' : 'auto',
                willChange: 'opacity',
              }}
            >
              {meta}
            </span>
          )}
          {hasActions && (
            <div
              className="session-actions"
              style={{
                position: hideMetaOnHover ? 'absolute' : 'relative',
                inset: hideMetaOnHover ? 0 : undefined,
                display: 'flex',
                justifyContent: 'flex-end',
                gap: 4,
                alignItems: 'center',
                opacity: showActions ? 1 : 0,
                transition: 'opacity 120ms ease-out',
                pointerEvents: showActions ? 'auto' : 'none',
                willChange: 'opacity',
              }}
            >
              {actions!.map((action) => (
                <SessionActionButton key={action.key} action={action} visible={showActions} />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Extra slot */}
      {extra}
    </div>
  );
}

// ─── Shared Icons ────────────────────────────────────────────────────────────

export const PinIcon = (
  <svg
    width="11"
    height="11"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <line x1="12" y1="17" x2="12" y2="22" />
    <path d="M5 17H19V15L17 9V4H18V2H6V4H7V9L5 15V17Z" />
  </svg>
);

export const RenameIcon = (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
  </svg>
);

export const ExportIcon = (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const DeleteIcon = (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6" />
    <path d="M14 11v6" />
  </svg>
);

export { ACTION_BTN_STYLE as baseSessionActionButtonStyle };
