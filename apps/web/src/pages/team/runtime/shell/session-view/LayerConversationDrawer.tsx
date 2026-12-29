/**
 * LayerConversationDrawer · 层级对话面板
 *
 * 从团队主会话 / 卡片墙 / 状态栏打开某个层级角色实例的只读完整会话。
 * 视觉与交互要点：
 *   - 右侧浮动面板（带遮罩），默认接近整页高度，给完整会话足够的阅读空间；
 *   - 桌面端左侧按层级分组的导航 + 右侧上下文头 + 内嵌会话卡片，窄屏收成全屏；
 *   - 左边缘可拖拽 / 键盘调整宽度，Esc、遮罩、关闭按钮均可关闭；
 *   - 状态 / 子状态统一中文文案，不再把 `running` / `completed` 直接暴露给用户；
 *   - 头部折叠按钮、关闭按钮与导航项均为真实 button，带 aria 状态。
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react';
import { useLayerStore } from '../../../../../stores/team/team-events.js';
import { TeamConversationView } from '../../../conversation/TeamConversationView.js';
import {
  buildLayerDrawerItems,
  groupLayerDrawerItems,
  resolveSelectedLayerDrawerSessionId,
} from './layer-conversation-drawer-model.js';
import './layer-conversation-drawer.css';

const DEFAULT_DRAWER_WIDTH = 1040;
const MIN_DRAWER_WIDTH = 560;
const DRAWER_VIEWPORT_MARGIN = 24;
const RESIZE_STEP = 32;

function clampDrawerWidth(value: number, containerWidth?: number): number {
  const fallbackViewport = typeof window === 'undefined' ? 1280 : window.innerWidth;
  const available = containerWidth && containerWidth > 0 ? containerWidth : fallbackViewport;
  const max = Math.max(320, Math.round(available - DRAWER_VIEWPORT_MARGIN));
  const min = Math.min(MIN_DRAWER_WIDTH, max);
  return Math.min(Math.max(value, min), max);
}

function iconBackground(color: string): string {
  return `color-mix(in srgb, ${color} 15%, transparent)`;
}

function LayersIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
      <path d="m3 13 9 5 9-5" />
    </svg>
  );
}

function ChevronDownIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function CloseIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

function LockIcon(): ReactElement {
  return (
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
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

export interface LayerConversationDrawerProps {
  visible?: boolean;
  onClose?: () => void;
  /**
   * 指定要展开查看的角色实例 —— 卡片墙「完整会话」入口的落点。
   *
   * 每次请求都带一个新的 nonce：只传 sessionId 的话，「收起抽屉后再点同一张卡片」
   * 时 props 没有任何变化，effect 不会触发，用户会觉得按钮点了没反应。
   */
  target?: { sessionId: string; nonce: number } | null;
  /**
   * 当前团队会话根 id；传入后只展示该会话子树内的角色实例。
   * 不传时保持全量（兼容无团队上下文的嵌入场景）。
   */
  scopeSessionId?: string | null;
}

export function LayerConversationDrawer({
  visible = false,
  onClose,
  target,
  scopeSessionId = null,
}: LayerConversationDrawerProps) {
  const nodes = useLayerStore((s) => s.nodes);
  const [collapsed, setCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<string | null>(() => target?.sessionId ?? null);
  const [drawerWidth, setDrawerWidth] = useState<number | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const targetSessionId = target?.sessionId ?? null;
  const targetNonce = target?.nonce ?? null;

  const { items, groups } = useMemo(() => {
    const nextItems = buildLayerDrawerItems({
      nodes: nodes.values(),
      scopeSessionId,
      targetSessionId,
    });
    return { items: nextItems, groups: groupLayerDrawerItems(nextItems) };
  }, [nodes, scopeSessionId, targetSessionId]);

  // 打开抽屉时默认展开；用户手动收起后只要 visible 不变就不会被重新弹开。
  useEffect(() => {
    if (visible) {
      setCollapsed(false);
    }
  }, [visible]);

  // 外部点名了角色实例：展开抽屉并切到该实例。
  // 注意这个 effect 必须在下面的早退之前声明 —— 目标可能在抽屉还不可见时就被设置，
  // 等 visible 变真时展开态已经就位，不会闪一帧收起态。
  useEffect(() => {
    if (!targetSessionId) return;
    setCollapsed(false);
    setActiveTab(targetSessionId);
  }, [targetSessionId, targetNonce]);

  const dismiss = () => {
    if (onClose) {
      onClose();
    } else {
      setCollapsed(true);
    }
  };

  // Esc 关闭抽屉（未提供 onClose 时退回收起）。
  useEffect(() => {
    if (!visible || collapsed) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (onClose) {
        onClose();
      } else {
        setCollapsed(true);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [collapsed, onClose, visible]);

  if (!visible || items.length === 0) return null;

  const selectedSessionId = resolveSelectedLayerDrawerSessionId(items, activeTab);
  const selectedItem = selectedSessionId
    ? (items.find((item) => item.sessionId === selectedSessionId) ?? null)
    : null;
  const selectedMeta = selectedItem
    ? [
        selectedItem.label === selectedItem.layerLabel ? null : selectedItem.layerLabel,
        selectedItem.substateLabel,
      ]
        .filter(Boolean)
        .join(' · ') || '完整会话记录'
    : '';
  const headerContext = selectedItem
    ? `${selectedItem.label} · ${selectedItem.stateLabel}${selectedItem.substateLabel ? ` · ${selectedItem.substateLabel}` : ''}`
    : '按层级查看角色会话';

  const readCurrentWidth = (): number =>
    drawerRef.current?.getBoundingClientRect().width || drawerWidth || DEFAULT_DRAWER_WIDTH;

  const resolveMaxContainerWidth = (): number | undefined => {
    const container = drawerRef.current?.parentElement;
    if (!container) return undefined;
    const { width } = container.getBoundingClientRect();
    return width > 0 ? width : undefined;
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    dragStateRef.current = { startX: event.clientX, startWidth: readCurrentWidth() };
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  };

  const handleResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const dragState = dragStateRef.current;
    if (!dragState) return;
    setDrawerWidth(
      clampDrawerWidth(
        dragState.startWidth + (dragState.startX - event.clientX),
        resolveMaxContainerWidth(),
      ),
    );
  };

  const handleResizePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragStateRef.current = null;
    if (
      typeof event.currentTarget.hasPointerCapture === 'function' &&
      event.currentTarget.hasPointerCapture(event.pointerId)
    ) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const delta = event.key === 'ArrowLeft' ? RESIZE_STEP : -RESIZE_STEP;
    setDrawerWidth(clampDrawerWidth(readCurrentWidth() + delta, resolveMaxContainerWidth()));
  };

  const rootStyle = !collapsed && drawerWidth !== null ? { width: drawerWidth } : undefined;

  return (
    <div className="team-layer-drawer-layer" data-collapsed={collapsed ? 'true' : 'false'}>
      {!collapsed ? (
        <div className="team-layer-drawer__backdrop" aria-hidden="true" onClick={dismiss} />
      ) : null}
      <section
        ref={drawerRef}
        className="team-layer-drawer"
        data-collapsed={collapsed ? 'true' : 'false'}
        style={rootStyle}
        aria-label="层级对话"
      >
        {!collapsed ? (
          <div
            className="team-layer-drawer__resize-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整层级对话宽度"
            tabIndex={0}
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizePointerUp}
            onKeyDown={handleResizeKeyDown}
          />
        ) : null}

        <header className="team-layer-drawer__header">
          <button
            type="button"
            className="team-layer-drawer__toggle"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            <span className="team-layer-drawer__brand-icon" aria-hidden="true">
              <LayersIcon />
            </span>
            <span className="team-layer-drawer__title">层级对话</span>
            <span className="team-layer-drawer__count" title={`共 ${items.length} 个角色实例`}>
              {items.length}
            </span>
          </button>
          {collapsed ? (
            <span className="team-layer-drawer__header-context" title={headerContext}>
              {headerContext}
            </span>
          ) : null}
          {!collapsed ? (
            <button
              type="button"
              className="team-layer-drawer__icon-btn"
              aria-label="收起层级对话"
              title="收起"
              onClick={() => setCollapsed(true)}
            >
              <ChevronDownIcon />
            </button>
          ) : null}
          <button
            type="button"
            className="team-layer-drawer__icon-btn"
            aria-label="关闭层级对话"
            title="关闭"
            onClick={dismiss}
          >
            <CloseIcon />
          </button>
        </header>

        {!collapsed ? (
          <div className="team-layer-drawer__body">
            <nav className="team-layer-drawer__nav" aria-label="层级角色列表">
              {groups.map((group) => (
                <div key={group.key} className="team-layer-drawer__group">
                  <div className="team-layer-drawer__group-head">
                    <span
                      className="team-layer-drawer__group-dot"
                      aria-hidden="true"
                      style={{ background: group.color }}
                    />
                    <span className="team-layer-drawer__group-title">{group.label}</span>
                    <span className="team-layer-drawer__group-count">{group.items.length}</span>
                  </div>
                  {group.items.map((item) => {
                    const isActive = item.sessionId === selectedSessionId;
                    const meta = [item.stateLabel, item.substateLabel].filter(Boolean).join(' · ');
                    const accessibleName =
                      item.label === item.layerLabel
                        ? `${item.label} · ${item.stateLabel}`
                        : `${item.layerLabel} · ${item.label} · ${item.stateLabel}`;
                    return (
                      <button
                        key={item.sessionId}
                        type="button"
                        className="team-layer-drawer__item"
                        data-active={isActive ? 'true' : 'false'}
                        data-state-tone={item.stateTone}
                        aria-current={isActive ? 'true' : undefined}
                        aria-label={accessibleName}
                        title={accessibleName}
                        onClick={() => setActiveTab(item.sessionId)}
                      >
                        <span
                          className="team-layer-drawer__item-icon"
                          aria-hidden="true"
                          style={{
                            color: item.layerColor,
                            background: iconBackground(item.layerColor),
                          }}
                        >
                          {item.layerIcon}
                        </span>
                        <span className="team-layer-drawer__item-main">
                          <span className="team-layer-drawer__item-label">{item.label}</span>
                          <span className="team-layer-drawer__item-meta">{meta}</span>
                        </span>
                        <span className="team-layer-drawer__state" aria-hidden="true">
                          <span className="team-layer-drawer__state-dot" />
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>

            <div
              className="team-layer-drawer__content"
              role="region"
              aria-label={
                selectedItem ? `${selectedItem.layerLabel} ${selectedItem.label}` : '层级会话'
              }
            >
              {selectedItem ? (
                <>
                  <header className="team-layer-drawer__context">
                    <span
                      className="team-layer-drawer__context-icon"
                      aria-hidden="true"
                      style={{
                        color: selectedItem.layerColor,
                        background: iconBackground(selectedItem.layerColor),
                      }}
                    >
                      {selectedItem.layerIcon}
                    </span>
                    <div className="team-layer-drawer__context-main">
                      <div className="team-layer-drawer__context-title-row">
                        <span className="team-layer-drawer__context-label">
                          {selectedItem.label}
                        </span>
                        <span
                          className="team-layer-drawer__context-state"
                          data-tone={selectedItem.stateTone}
                        >
                          {selectedItem.stateLabel}
                        </span>
                      </div>
                      <span className="team-layer-drawer__context-meta">{selectedMeta}</span>
                    </div>
                    <span className="team-layer-drawer__readonly" title="该会话以只读方式展示">
                      <LockIcon />
                      只读
                    </span>
                  </header>
                  <div className="team-layer-drawer__conversation">
                    <TeamConversationView
                      key={selectedItem.sessionId}
                      sessionId={selectedItem.sessionId}
                      compact
                      readOnly
                      soloMode
                      topBar={null}
                    />
                  </div>
                </>
              ) : (
                <div className="team-layer-drawer__empty">选择一个层级会话查看详情</div>
              )}
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
