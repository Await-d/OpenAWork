/**
 * LayerConversationDrawer · 层级对话抽屉
 *
 * 从团队主会话 / 卡片墙 / 状态栏打开某个层级角色实例的只读完整会话。
 * 重构要点：
 *   - 节点按当前团队会话作用域过滤（不再把所有团队的 layer 节点混进导航）；
 *   - 桌面端左侧按层级分组导航 + 右侧只读会话，窄屏收成横向层级胶囊；
 *   - 状态 / 子状态统一中文文案，不再把 `running` / `completed` 直接暴露给用户；
 *   - 顶部拖拽条可调整高度（键盘 ↑/↓ 也可调），Esc 关闭；
 *   - 头部折叠按钮、关闭按钮与导航项均为真实 button，带 aria 状态。
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useLayerStore } from '../../../../../stores/team/team-events.js';
import { TeamConversationView } from '../../../conversation/TeamConversationView.js';
import {
  buildLayerDrawerItems,
  groupLayerDrawerItems,
  resolveSelectedLayerDrawerSessionId,
} from './layer-conversation-drawer-model.js';
import './layer-conversation-drawer.css';

const DEFAULT_DRAWER_HEIGHT = 420;
const MIN_DRAWER_HEIGHT = 260;
const RESIZE_STEP = 24;

function clampDrawerHeight(value: number): number {
  const viewportMax = typeof window === 'undefined' ? 720 : Math.round(window.innerHeight * 0.86);
  const max = Math.max(MIN_DRAWER_HEIGHT + 40, viewportMax);
  return Math.min(Math.max(value, MIN_DRAWER_HEIGHT), max);
}

function iconBackground(color: string): string {
  return `color-mix(in srgb, ${color} 14%, transparent)`;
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
  const [drawerHeight, setDrawerHeight] = useState<number | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const dragStateRef = useRef<{ startY: number; startHeight: number } | null>(null);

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
    ? [selectedItem.layerLabel, selectedItem.stateLabel, selectedItem.substateLabel]
        .filter(Boolean)
        .join(' · ')
    : '';

  const readCurrentHeight = (): number =>
    drawerRef.current?.getBoundingClientRect().height ?? drawerHeight ?? DEFAULT_DRAWER_HEIGHT;

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    dragStateRef.current = { startY: event.clientY, startHeight: readCurrentHeight() };
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  };

  const handleResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const dragState = dragStateRef.current;
    if (!dragState) return;
    setDrawerHeight(clampDrawerHeight(dragState.startHeight + (dragState.startY - event.clientY)));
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
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const delta = event.key === 'ArrowUp' ? RESIZE_STEP : -RESIZE_STEP;
    setDrawerHeight(clampDrawerHeight(readCurrentHeight() + delta));
  };

  const rootStyle = !collapsed && drawerHeight !== null ? { height: drawerHeight } : undefined;

  return (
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
          aria-orientation="horizontal"
          aria-label="调整层级对话高度"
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
          <span className="team-layer-drawer__chevron" aria-hidden="true">
            {collapsed ? '▲' : '▼'}
          </span>
          <span className="team-layer-drawer__title">层级对话</span>
          <span className="team-layer-drawer__count">{items.length}</span>
        </button>
        <span className="team-layer-drawer__header-hint">
          {collapsed && selectedItem
            ? `${selectedItem.label} · ${selectedItem.stateLabel}`
            : '按层级查看角色会话'}
        </span>
        <button
          type="button"
          className="team-layer-drawer__icon-btn"
          aria-label="关闭层级对话"
          title="关闭"
          onClick={() => {
            if (onClose) {
              onClose();
            } else {
              setCollapsed(true);
            }
          }}
        >
          ×
        </button>
      </header>

      {!collapsed ? (
        <div className="team-layer-drawer__body">
          <nav className="team-layer-drawer__nav" aria-label="层级角色列表">
            {groups.map((group) => (
              <div key={group.key} className="team-layer-drawer__group">
                <div className="team-layer-drawer__group-title">{group.label}</div>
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
                      <span
                        className="team-layer-drawer__state-dot"
                        data-tone={item.stateTone}
                        aria-hidden="true"
                      />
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
                <div className="team-layer-drawer__context">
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
                    <span className="team-layer-drawer__context-label">{selectedItem.label}</span>
                    <span className="team-layer-drawer__context-meta">{selectedMeta}</span>
                  </div>
                  <span className="team-layer-drawer__readonly">只读</span>
                </div>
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
  );
}
