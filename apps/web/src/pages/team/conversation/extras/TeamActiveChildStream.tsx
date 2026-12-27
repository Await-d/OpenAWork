/**
 * TeamActiveChildStream · 主对话里的「当前子会话实时流」
 *
 * 团队会话的主对话绑定 reception session；真正执行任务的子会话（pm1/pm2/executor/...）
 * 各自的流式输出原本只在「分层并排」/ 子会话详情里可见，主对话只有接待层的静态消息，
 * 页面开着也像没有在动。
 *
 * 这里复用 use-team-conversation-state-streaming 已经维护好的 `childSessions`
 * （每个子会话的 messages，含 multi-attach 期间追加的 `streaming:<childId>` 占位消息），
 * 把当前正在运行的子会话的实时输出内联到主对话底部，让接待层空闲时主对话也能看到
 * 逐 token 流出的执行内容；点「完整会话」可切到子会话详情。
 *
 * 多个子会话并行时顶部提供可切换的活跃流列表 + 收起/展开，避免只看得到其中一个。
 * 只负责展示，不建立新连接，也不修改消息列表。
 *
 * 展示口径：主对话底部是「状态提示」不是完整会话阅读区 —— 卡片左对齐、最大宽 520px，
 * 状态并入标题行，正文最多展示两行纯文本预览，完整内容走「完整会话」。
 */

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import type { LayerNode } from '../../../../stores/team/team-events.js';
import { getRoleLayerIdentity } from '../../runtime/data/role-layer-identity.js';
import { getTeamMessagePreviewText } from './team-message-content.js';

export interface TeamActiveChildStreamProps {
  childSessions: ReadonlyArray<{
    id: string;
    role_layer?: string | null;
    messages: ChatMessage[];
    displayName?: string | null;
  }>;
  layerNodes: ReadonlyMap<string, LayerNode>;
  visible: boolean;
  onOpenSession?: (sessionId: string) => void;
}

const PANEL_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  alignSelf: 'flex-start',
  width: '100%',
  maxWidth: 520,
  boxSizing: 'border-box',
  margin: '6px 0 2px',
  padding: '8px 10px',
  borderRadius: 10,
  minWidth: 0,
};

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 6,
  rowGap: 4,
  minWidth: 0,
};

const BADGE_STYLE: CSSProperties = {
  display: 'inline-grid',
  placeItems: 'center',
  width: 22,
  height: 22,
  borderRadius: 7,
  fontSize: 11,
  fontWeight: 800,
  lineHeight: 1,
  flexShrink: 0,
};

const TITLE_STYLE: CSSProperties = {
  flex: '1 1 140px',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 12,
  fontWeight: 700,
  color: 'var(--fg-strong)',
};

const STATUS_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  fontSize: 10,
  fontWeight: 600,
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const META_STYLE: CSSProperties = {
  fontSize: 10,
  color: 'var(--fg-muted)',
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const HEADER_BUTTON_STYLE: CSSProperties = {
  flexShrink: 0,
  padding: '2px 7px',
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 600,
  lineHeight: 1.5,
  cursor: 'pointer',
};

const OPEN_BUTTON_STYLE: CSSProperties = {
  ...HEADER_BUTTON_STYLE,
  border: '1px solid color-mix(in srgb, var(--accent) 35%, transparent)',
  color: 'var(--accent)',
};

const COLLAPSE_BUTTON_STYLE: CSSProperties = {
  ...HEADER_BUTTON_STYLE,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
  border: '1px solid color-mix(in srgb, var(--border-default) 55%, transparent)',
  color: 'var(--fg-muted)',
};

const SWITCHER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0,
  overflowX: 'auto',
  paddingBottom: 2,
  scrollbarWidth: 'thin',
};

const SWITCHER_BUTTON_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  flexShrink: 0,
  padding: '2px 8px 3px',
  borderRadius: 999,
  border: '1px solid transparent',
  borderBottomWidth: 2,
  borderBottomStyle: 'solid',
  borderBottomColor: 'transparent',
  fontSize: 10.5,
  fontWeight: 600,
  lineHeight: 1.45,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
};

const SWITCHER_BADGE_STYLE: CSSProperties = {
  display: 'inline-grid',
  placeItems: 'center',
  width: 16,
  height: 16,
  borderRadius: 5,
  fontSize: 9,
  fontWeight: 800,
  lineHeight: 1,
  flexShrink: 0,
};

const BODY_STYLE: CSSProperties = {
  minWidth: 0,
  fontSize: 12,
  lineHeight: 1.55,
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
};

function ThinkingDots({ color }: { color: string }): ReactElement {
  return (
    <span aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
      {[0, 0.2, 0.4].map((delay) => (
        <span
          key={delay}
          style={{
            width: 3,
            height: 3,
            borderRadius: '50%',
            background: color,
            animation: 'team-typing-bounce 1.15s ease-in-out infinite',
            animationDelay: `${delay}s`,
          }}
        />
      ))}
    </span>
  );
}

interface ActiveChildStream {
  child: TeamActiveChildStreamProps['childSessions'][number];
  layer: string;
  layerLabel: string;
  latestPreview: string | null;
  node: LayerNode | undefined;
  streamingMessage: ChatMessage | null;
  displayName: string;
}

function selectActiveChildStreams(
  childSessions: TeamActiveChildStreamProps['childSessions'],
  layerNodes: ReadonlyMap<string, LayerNode>,
): ActiveChildStream[] {
  const active: ActiveChildStream[] = [];
  for (const child of childSessions) {
    const streamingId = `streaming:${child.id}`;
    const streamingMessage =
      child.messages.findLast((message) => message.id === streamingId) ?? null;
    const node = layerNodes.get(child.id);
    const nodeRunning = node?.state === 'running' || node?.state === 'claimed';
    if (streamingMessage === null && !nodeRunning) {
      continue;
    }
    const layer = child.role_layer?.trim() || node?.roleLayer || 'executor';
    const identity = getRoleLayerIdentity(layer);
    const latestAssistant = child.messages.findLast(
      (message) =>
        message.role === 'assistant' &&
        message.id !== streamingId &&
        message.content.trim().length > 0,
    );
    active.push({
      child,
      layer,
      layerLabel: identity.label,
      latestPreview: latestAssistant ? getTeamMessagePreviewText(latestAssistant, 220) : null,
      node,
      streamingMessage,
      displayName: child.displayName?.trim() || node?.displayName || identity.label,
    });
  }
  active.sort((left, right) => {
    const leftHasText = left.streamingMessage?.content.trim().length ? 1 : 0;
    const rightHasText = right.streamingMessage?.content.trim().length ? 1 : 0;
    if (leftHasText !== rightHasText) {
      return rightHasText - leftHasText;
    }
    const leftStreaming = left.streamingMessage ? 1 : 0;
    const rightStreaming = right.streamingMessage ? 1 : 0;
    if (leftStreaming !== rightStreaming) {
      return rightStreaming - leftStreaming;
    }
    return (right.node?.updatedAt ?? 0) - (left.node?.updatedAt ?? 0);
  });
  return active;
}

export function TeamActiveChildStream({
  childSessions,
  layerNodes,
  onOpenSession,
  visible,
}: TeamActiveChildStreamProps): ReactElement | null {
  const activeStreams = useMemo(
    () => (visible ? selectActiveChildStreams(childSessions, layerNodes) : []),
    [childSessions, layerNodes, visible],
  );
  const [selectedChildId, setSelectedChildId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const bodyId = useId();
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const selected =
    activeStreams.find((item) => item.child.id === selectedChildId) ?? activeStreams[0] ?? null;
  const selectedStreamingText = selected?.streamingMessage?.content.trim() ?? '';
  const selectedPreviewText = selected
    ? selectedStreamingText.length > 0 && selected.streamingMessage
      ? getTeamMessagePreviewText(selected.streamingMessage, 240)
      : selected.latestPreview
    : null;
  const previewTextLength = selectedPreviewText?.length ?? -1;

  // 切换子会话或新 token 到达时保持贴底（仅在展开态存在 body 节点）。
  useEffect(() => {
    const node = bodyRef.current;
    if (!node || collapsed) return;
    node.scrollTop = node.scrollHeight;
  }, [collapsed, previewTextLength, selected?.child.id]);

  if (!visible || !selected) {
    return null;
  }

  const identity = getRoleLayerIdentity(selected.layer);
  const hasStreamingText = selectedStreamingText.length > 0;
  const previewText = selectedPreviewText;
  const activeCount = activeStreams.length;

  const panelStyle: CSSProperties = {
    ...PANEL_STYLE,
    border: `1px solid color-mix(in srgb, ${identity.color} 30%, transparent)`,
    background: `color-mix(in srgb, ${identity.color} 5%, var(--bg-overlay))`,
  };

  return (
    <section
      aria-label="团队实时执行流"
      data-testid="team-active-child-stream"
      data-session-id={selected.child.id}
      data-collapsed={collapsed ? 'true' : 'false'}
      style={panelStyle}
    >
      <div style={HEADER_STYLE}>
        <span
          aria-hidden="true"
          style={{
            ...BADGE_STYLE,
            color: identity.color,
            background: `linear-gradient(145deg, color-mix(in srgb, ${identity.color} 26%, var(--bg-overlay)), color-mix(in srgb, ${identity.color} 10%, var(--bg-overlay)))`,
            border: `1px solid color-mix(in srgb, ${identity.color} 52%, transparent)`,
            boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${identity.color} 18%, transparent)`,
          }}
        >
          {identity.initials}
        </span>
        <span style={TITLE_STYLE}>
          {selected.layerLabel} · {selected.displayName}
        </span>
        <span
          style={{
            ...STATUS_STYLE,
            color: identity.color,
            padding: '2px 8px',
            borderRadius: 999,
            background: `color-mix(in srgb, ${identity.color} 12%, transparent)`,
            border: `1px solid color-mix(in srgb, ${identity.color} 30%, transparent)`,
          }}
        >
          <span aria-hidden="true">●</span>
          {hasStreamingText ? '正在实时输出' : '正在执行'}
          {!hasStreamingText ? <ThinkingDots color={identity.color} /> : null}
        </span>
        {activeCount > 1 ? <span style={META_STYLE}>另有 {activeCount - 1} 个运行中</span> : null}
        {onOpenSession ? (
          <button
            type="button"
            className="team-v2-control team-v2-control--surface"
            style={OPEN_BUTTON_STYLE}
            onClick={() => onOpenSession(selected.child.id)}
          >
            完整会话
          </button>
        ) : null}
        <button
          type="button"
          className="team-v2-control team-v2-control--transparent"
          style={COLLAPSE_BUTTON_STYLE}
          aria-expanded={!collapsed}
          aria-controls={collapsed ? undefined : bodyId}
          aria-label={collapsed ? '展开实时执行流' : '收起实时执行流'}
          onClick={() => setCollapsed((previous) => !previous)}
        >
          <span aria-hidden="true">{collapsed ? '▾' : '▴'}</span>
          <span>{collapsed ? '展开' : '收起'}</span>
        </button>
      </div>

      {!collapsed && activeCount > 1 ? (
        <div
          role="group"
          aria-label="切换活跃子会话"
          data-testid="team-active-child-stream-switcher"
          style={SWITCHER_STYLE}
        >
          {activeStreams.map((item) => {
            const itemIdentity = getRoleLayerIdentity(item.layer);
            const itemSelected = item.child.id === selected.child.id;
            const itemHasText = Boolean(item.streamingMessage?.content.trim().length);
            return (
              <button
                key={item.child.id}
                type="button"
                className="team-v2-control team-v2-control--transparent"
                aria-pressed={itemSelected}
                title={`${item.layerLabel} · ${item.displayName}`}
                style={{
                  ...SWITCHER_BUTTON_STYLE,
                  color: itemSelected ? itemIdentity.color : 'var(--fg-muted)',
                  borderBottomColor: itemSelected ? itemIdentity.color : 'transparent',
                  fontWeight: itemSelected ? 700 : 600,
                }}
                onClick={() => {
                  setSelectedChildId(item.child.id);
                  setCollapsed(false);
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    ...SWITCHER_BADGE_STYLE,
                    color: itemIdentity.color,
                    background: `color-mix(in srgb, ${itemIdentity.color} 16%, var(--bg-overlay))`,
                    border: `1px solid color-mix(in srgb, ${itemIdentity.color} 38%, transparent)`,
                  }}
                >
                  {itemIdentity.initials}
                </span>
                <span>
                  {item.layerLabel} · {item.displayName}
                </span>
                {itemHasText ? (
                  <span aria-hidden="true" style={{ color: itemIdentity.color }}>
                    ●
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {!collapsed ? (
        <div
          id={bodyId}
          ref={bodyRef}
          style={{
            ...BODY_STYLE,
            ...(previewText
              ? {
                  color: hasStreamingText ? 'var(--fg-default)' : 'var(--fg-muted)',
                  WebkitLineClamp: hasStreamingText ? 2 : 1,
                }
              : null),
            ...(!previewText
              ? {
                  color: 'var(--fg-muted)',
                  WebkitLineClamp: 1,
                }
              : null),
          }}
        >
          {previewText ?? '正在准备输出…'}
        </div>
      ) : null}
    </section>
  );
}
