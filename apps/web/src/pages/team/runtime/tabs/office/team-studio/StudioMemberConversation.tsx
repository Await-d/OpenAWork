/**
 * team-studio · 成员对话详情面板
 *
 * 选中 3D 成员时展示在主对话面板（TeamChatDock）左侧：
 *   - 复用与主对话完全一致的 <TeamConversationView/>（只读 / 单会话 / 紧凑模式），
 *     由会话状态 hook 自行加载历史消息（首屏限量 + 上滑继续加载）、流式输出与
 *     同一套消息渲染（Markdown / 工具调用 / 推理块 / 权限交互等）；
 *   - 面板层只保留成员 / 会话元数据，不复制消息数组；仅挂载当前查看成员的会话，
 *     并延迟到下一帧再挂载完整会话视图，避免选中瞬间同步挂载整棵对话树阻塞点击
 *     与 3D 渲染；
 *   - 支持折叠（保留选中，折叠时卸载会话视图）与拖动调宽（宽度持久化）；
 *   - 切换成员或取消选中时立即卸载，停止该会话的订阅。
 */

import {
  memo,
  startTransition,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react';
import { TeamConversationView } from '../../../../conversation/TeamConversationView.js';
import type { StudioAgent } from './types.js';
import type { StudioMemberSession } from './live-sessions.js';

const MEMBER_PANEL_WIDTH_KEY = 'teamV2.office3d.memberPanelWidth';
const MEMBER_PANEL_MIN_WIDTH = 240;
const MEMBER_PANEL_MAX_WIDTH = 460;

function readStoredPanelWidth(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(MEMBER_PANEL_WIDTH_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return null;
    return Math.max(MEMBER_PANEL_MIN_WIDTH, Math.min(MEMBER_PANEL_MAX_WIDTH, Math.round(parsed)));
  } catch (_err) {
    /* 持久化读取失败时回落到自适应宽度 */
    return null;
  }
}

function persistPanelWidth(width: number | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (width == null) window.localStorage.removeItem(MEMBER_PANEL_WIDTH_KEY);
    else window.localStorage.setItem(MEMBER_PANEL_WIDTH_KEY, String(width));
  } catch (_err) {
    /* 持久化失败不影响本次调整 */
  }
}

export interface StudioMemberConversationPanelProps {
  agent: StudioAgent;
  sessions: readonly StudioMemberSession[];
  collapsed: boolean;
  onToggleCollapse: () => void;
  onLayoutChange?: () => void;
  onClose: () => void;
}

function memberInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '·';
  return Array.from(trimmed)[0] ?? '·';
}

function memberStatusColor(status: StudioAgent['status']): string {
  if (status === 'working') return '#2f9fe8';
  if (status === 'discussing') return '#ff9a5c';
  return '#35c28f';
}

/**
 * 对话正文与主对话共用 TeamConversationView（只读 / 单会话 / 紧凑模式）。
 * 单独 memo：成员流式状态变化导致面板头部重渲染时，不会连带重渲染整棵会话视图；
 * 会话自身的流式与快照更新仍由 TeamConversationView 内部状态正常驱动。
 */
const MemberConversationView = memo(function MemberConversationView({
  sessionId,
}: {
  sessionId: string;
}) {
  return (
    <TeamConversationView
      sessionId={sessionId}
      compact
      readOnly
      soloMode
      topBar={null}
      snapshotPolling={false}
    />
  );
});

function areMemberPanelPropsEqual(
  prev: StudioMemberConversationPanelProps,
  next: StudioMemberConversationPanelProps,
): boolean {
  if (
    prev.sessions !== next.sessions ||
    prev.collapsed !== next.collapsed ||
    prev.onClose !== next.onClose ||
    prev.onToggleCollapse !== next.onToggleCollapse ||
    prev.onLayoutChange !== next.onLayoutChange
  ) {
    return false;
  }
  const a = prev.agent;
  const b = next.agent;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.role === b.role &&
    a.departmentLabel === b.departmentLabel &&
    a.departmentShort === b.departmentShort &&
    a.departmentColor === b.departmentColor &&
    a.accent === b.accent &&
    a.accentSoft === b.accentSoft &&
    a.status === b.status &&
    a.statusLabel === b.statusLabel &&
    a.task === b.task &&
    a.crown === b.crown &&
    Boolean(a.latestMessageStreaming) === Boolean(b.latestMessageStreaming)
  );
}

export const StudioMemberConversationPanel = memo(function StudioMemberConversationPanel({
  agent,
  sessions,
  collapsed,
  onToggleCollapse,
  onLayoutChange,
  onClose,
}: StudioMemberConversationPanelProps): ReactElement {
  const panelRef = useRef<HTMLElement>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    () => sessions[0]?.sessionId ?? null,
  );
  const [customWidth, setCustomWidth] = useState<number | null>(() => readStoredPanelWidth());

  useEffect(() => {
    if (sessions.length === 0) {
      setSelectedSessionId(null);
      return;
    }
    if (
      !selectedSessionId ||
      !sessions.some((session) => session.sessionId === selectedSessionId)
    ) {
      setSelectedSessionId(sessions[0]!.sessionId);
    }
  }, [sessions, selectedSessionId]);

  const activeSession =
    sessions.find((session) => session.sessionId === selectedSessionId) ?? sessions[0] ?? null;
  const activeSessionId = activeSession?.sessionId ?? null;

  // 延迟一帧挂载完整会话视图：先让成员头部与轻量占位完成绘制，避免点击选中时
  // 同步挂载 TeamConversationView（快照加载 + 消息分组渲染）拖慢交互与 3D 帧。
  // 折叠时卸载会话视图，停止该会话的订阅与后台刷新。
  const [mountedSessionId, setMountedSessionId] = useState<string | null>(null);
  useEffect(() => {
    if (collapsed || !activeSessionId) {
      setMountedSessionId(null);
      return undefined;
    }
    setMountedSessionId(null);
    const frame = window.requestAnimationFrame(() => {
      startTransition(() => setMountedSessionId(activeSessionId));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeSessionId, collapsed]);

  useEffect(() => {
    onLayoutChange?.();
  }, [collapsed, customWidth, onLayoutChange]);

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = panelRef.current?.getBoundingClientRect().width ?? customWidth ?? 320;
    let latest = Math.round(startWidth);
    const onMove = (moveEvent: PointerEvent): void => {
      const next = Math.max(
        MEMBER_PANEL_MIN_WIDTH,
        Math.min(MEMBER_PANEL_MAX_WIDTH, Math.round(startWidth + (startX - moveEvent.clientX))),
      );
      latest = next;
      setCustomWidth(next);
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      persistPanelWidth(latest);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleResizeReset = (): void => {
    setCustomWidth(null);
    persistPanelWidth(null);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const current =
      customWidth ?? Math.round(panelRef.current?.getBoundingClientRect().width ?? 320);
    const delta = event.key === 'ArrowLeft' ? 24 : -24;
    const next = Math.max(
      MEMBER_PANEL_MIN_WIDTH,
      Math.min(MEMBER_PANEL_MAX_WIDTH, current + delta),
    );
    setCustomWidth(next);
    persistPanelWidth(next);
  };

  const roleExtra =
    agent.role &&
    agent.role !== agent.departmentLabel &&
    agent.role !== agent.departmentShort &&
    agent.role !== agent.name
      ? agent.role
      : '';
  const streaming = Boolean(agent.latestMessageStreaming) || Boolean(activeSession?.streaming);
  const style = {
    ['--accent' as string]: agent.accent,
    ['--accent-soft' as string]: agent.accentSoft,
    ['--status' as string]: memberStatusColor(agent.status),
    ...(customWidth != null ? { ['--ts-member-width' as string]: `${customWidth}px` } : {}),
  } as CSSProperties;

  if (collapsed) {
    return (
      <aside
        ref={panelRef}
        className="ts-member-panel is-collapsed"
        aria-label="成员对话详情（已收起）"
        style={style}
      >
        <button
          type="button"
          className="ts-member-panel__expand"
          aria-label="展开成员对话详情"
          title="展开成员对话详情"
          onClick={onToggleCollapse}
        >
          <span className="ts-member-panel__avatar" aria-hidden="true">
            {memberInitial(agent.name)}
          </span>
          <span className="ts-member-panel__expand-label">成员对话</span>
          <span className="ts-member-panel__expand-caret" aria-hidden="true">
            ‹
          </span>
        </button>
      </aside>
    );
  }

  return (
    <aside ref={panelRef} className="ts-member-panel" aria-label="成员对话详情" style={style}>
      <div
        className="ts-member-panel__resizer"
        role="separator"
        aria-label="调整成员对话面板宽度"
        aria-orientation="vertical"
        aria-valuemin={MEMBER_PANEL_MIN_WIDTH}
        aria-valuemax={MEMBER_PANEL_MAX_WIDTH}
        tabIndex={0}
        title="拖动调整宽度，双击恢复自适应"
        onPointerDown={handleResizePointerDown}
        onDoubleClick={handleResizeReset}
        onKeyDown={handleResizeKeyDown}
      />
      <header className="ts-member-panel__head">
        <p className="ts-member-panel__eyebrow">MEMBER CONVERSATION · 成员对话详情</p>
        <div className="ts-member-panel__title-row">
          <span className="ts-member-panel__avatar" aria-hidden="true">
            {memberInitial(agent.name)}
          </span>
          <div className="ts-member-panel__title-wrap">
            <div className="ts-member-panel__title-line">
              <h2 className="ts-member-panel__title" title={agent.name}>
                {agent.name}
              </h2>
              {agent.crown ? <span className="ts-lead-chip">LEAD</span> : null}
            </div>
            <div className="ts-member-panel__meta">
              <span
                className="ts-dept-chip"
                style={{ ['--dept' as string]: agent.departmentColor }}
              >
                {agent.departmentLabel}
              </span>
              {roleExtra ? (
                <span className="ts-member-panel__role" title={roleExtra}>
                  {roleExtra}
                </span>
              ) : null}
              <span className="ts-member-panel__state">
                <i aria-hidden="true" />
                {agent.statusLabel}
              </span>
            </div>
          </div>
          <div className="ts-member-panel__actions">
            <button
              type="button"
              className="ts-member-panel__collapse"
              aria-label="收起成员对话详情"
              title="收起成员对话详情"
              onClick={onToggleCollapse}
            >
              ›
            </button>
            <button
              type="button"
              className="ts-member-panel__close"
              aria-label="关闭成员对话详情"
              title="关闭并取消选择"
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </div>
        {agent.task ? (
          <p className="ts-member-panel__task" title={agent.task}>
            <b>当前任务</b> · {agent.task}
          </p>
        ) : null}
      </header>

      {activeSession ? (
        <div className="ts-member-panel__session-bar">
          <span className="ts-member-panel__layer">{activeSession.layerLabel}</span>
          <h3
            className="ts-member-panel__session-title"
            title={activeSession.title || activeSession.name}
          >
            {activeSession.title || activeSession.name}
          </h3>
          {streaming ? <span className="ts-member-panel__streaming">正在实时输出</span> : null}
          <span className={`ts-member-panel__session-state is-${activeSession.state}`}>
            {activeSession.stateLabel}
          </span>
        </div>
      ) : null}

      {sessions.length > 1 ? (
        <div className="ts-member-panel__sessions" role="tablist" aria-label="成员会话">
          {sessions.map((session) => {
            const active = session.sessionId === activeSessionId;
            return (
              <button
                key={session.sessionId}
                type="button"
                role="tab"
                aria-selected={active}
                className={`ts-member-panel__session-tab${active ? ' is-active' : ''}`}
                title={session.title || session.name}
                onClick={() => setSelectedSessionId(session.sessionId)}
              >
                <span>{session.layerLabel}</span>
                <strong>{session.title || session.name}</strong>
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="ts-member-panel__body">
        {!activeSessionId ? (
          <div className="ts-member-panel__empty">
            <p>该成员暂未关联会话</p>
            <span>开始协作后，这里会展示该成员的完整对话详情。</span>
          </div>
        ) : mountedSessionId === activeSessionId ? (
          <MemberConversationView key={activeSessionId} sessionId={activeSessionId} />
        ) : (
          <div className="ts-member-panel__loading" role="status" aria-live="polite">
            <span className="ts-member-panel__spinner" aria-hidden="true" />
            <span>正在加载会话…</span>
          </div>
        )}
      </div>
    </aside>
  );
}, areMemberPanelPropsEqual);
