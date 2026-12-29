/**
 * 团队工作流画布
 *
 * 把原来堆叠在 composer 上方的「团队动态」与「错误诊断简报」合并为一条可折叠的
 * 工作流画布：六个角色层节点 + 状态连线 + 最新动态 ticker，详情全部走浮层。
 * 画布展开高度约 160px、收起约 40px，不再随动态/失败条数无限撑高对话区。
 *
 * 行为约定（迁移自旧 ErrorDiagnosticsPanel / TeamDynamicStrip）：
 *   - 失败诊断仍按错误类别分组、可关闭项前置、每组最多内联 5 项、超出给批量关闭
 *   - 只有可恢复失败才渲染「一键重试失败任务」；无 handoff 级失败但有 taskFailed
 *     时回落会话级条目
 *   - 动态里的 suggestedActions 只读展示（时间线里是普通标签，不是按钮）
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { HandoffEntry, LayerNode } from '../../../../../stores/team/team-events.js';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import { getTeamMessagePreviewText } from '../../../conversation/extras/team-message-content.js';
import type { WorkflowBoardMessage } from './team-workflow-board-model.js';
import type { TeamDynamicEntry } from './team-dynamic-events.js';
import {
  WORKFLOW_LAYERS,
  buildTeamWorkflowCanvasModel,
  buildWorkflowErrorGroups,
  collectWorkflowDismissableHandoffIds,
  computeWorkflowOverlayMaxHeight,
  getWorkflowLayer,
  resolveTeamDynamicEntryLayer,
  type TeamWorkflowCanvasModel,
  type WorkflowLayerId,
  type WorkflowNodeModel,
  type WorkflowNodeStatus,
} from './team-workflow-canvas-model.js';
import {
  WorkflowDiagnosticsOverlay,
  WorkflowNodeInspectorOverlay,
  WorkflowTimelineOverlay,
} from './TeamWorkflowOverlays.js';
import './team-workflow-canvas.css';

const EMPTY_HANDOFFS: readonly HandoffEntry[] = [];
const EMPTY_LAYER_NODES: readonly LayerNode[] = [];
const EMPTY_IDS: readonly string[] = [];
const FALLBACK_GRAPH_WIDTH = 744;
const FALLBACK_GRAPH_HEIGHT = 28;

type TeamWorkflowRootStyle = CSSProperties & {
  '--team-wf-overlay-max-height'?: string;
};

export interface TeamWorkflowCanvasProps {
  readonly entries: readonly TeamDynamicEntry[];
  /** 当前作用域内全部 handoff（用于节点运行/完成状态推导）。 */
  readonly handoffs?: readonly HandoffEntry[];
  /** 失败诊断输入（与旧 ErrorDiagnosticsPanel 同口径：内部会过滤 state=failed）。 */
  readonly failedHandoffs?: readonly HandoffEntry[];
  readonly selectedTeam?: AgentTeamsSidebarTeam | null;
  readonly layerNodes?: readonly LayerNode[];
  readonly onRetryFailed?: () => void;
  readonly retrying?: boolean;
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly dismissingHandoffIds?: readonly string[];
  /** 打开完整画布视图（画布主 tab）。不传时不渲染入口。 */
  readonly onOpenCanvas?: () => void;
  readonly layerMessages?: readonly LayerMessages[];
}

type WorkflowOverlay =
  | { readonly kind: 'diagnostics' }
  | { readonly kind: 'node'; readonly layerId: WorkflowLayerId }
  | { readonly kind: 'timeline'; readonly layerFilter: WorkflowLayerId | 'all' };

interface WorkflowEdgeGeometry {
  readonly id: string;
  readonly d: string;
  readonly status: WorkflowNodeStatus;
}

function resolveEdgeStatus(
  source: WorkflowNodeStatus,
  target: WorkflowNodeStatus,
): WorkflowNodeStatus {
  if (source === 'failed' || target === 'failed') {
    return 'failed';
  }
  if (target === 'running') {
    return 'running';
  }
  if (target === 'done') {
    return 'done';
  }
  if (target === 'waiting') {
    return 'waiting';
  }
  return 'idle';
}

function buildFallbackEdges(nodes: readonly WorkflowNodeModel[]): WorkflowEdgeGeometry[] {
  const edges: WorkflowEdgeGeometry[] = [];
  if (nodes.length < 2) {
    return edges;
  }
  const column = FALLBACK_GRAPH_WIDTH / nodes.length;
  for (let index = 0; index < nodes.length - 1; index += 1) {
    const source = nodes[index];
    const target = nodes[index + 1];
    if (!source || !target) {
      continue;
    }
    const x1 = column * (index + 1) - 12;
    const x2 = column * (index + 1) + 12;
    const y = FALLBACK_GRAPH_HEIGHT / 2;
    edges.push({
      id: `${source.id}-${target.id}`,
      d: `M ${x1.toFixed(1)} ${y.toFixed(1)} C ${(x1 + 8).toFixed(1)} ${y.toFixed(1)}, ${(x2 - 8).toFixed(1)} ${y.toFixed(1)}, ${x2.toFixed(1)} ${y.toFixed(1)}`,
      status: resolveEdgeStatus(source.status, target.status),
    });
  }
  return edges;
}

function measureEdges(
  graph: HTMLElement,
  nodes: readonly WorkflowNodeModel[],
): WorkflowEdgeGeometry[] {
  const graphRect = graph.getBoundingClientRect();
  if (graphRect.width === 0) {
    return buildFallbackEdges(nodes);
  }
  const rectById = new Map<string, DOMRect>();
  for (const element of Array.from(graph.querySelectorAll<HTMLElement>('[data-wf-node-id]'))) {
    const id = element.getAttribute('data-wf-node-id');
    if (id) {
      rectById.set(id, element.getBoundingClientRect());
    }
  }
  const edges: WorkflowEdgeGeometry[] = [];
  for (let index = 0; index < nodes.length - 1; index += 1) {
    const source = nodes[index];
    const target = nodes[index + 1];
    if (!source || !target) {
      continue;
    }
    const sourceRect = rectById.get(source.id);
    const targetRect = rectById.get(target.id);
    if (!sourceRect || !targetRect || sourceRect.width === 0 || targetRect.width === 0) {
      return buildFallbackEdges(nodes);
    }
    const x1 = sourceRect.right - graphRect.left;
    const y1 = sourceRect.top - graphRect.top + sourceRect.height / 2;
    const x2 = targetRect.left - graphRect.left;
    const y2 = targetRect.top - graphRect.top + targetRect.height / 2;
    const control = Math.max(10, (x2 - x1) * 0.55);
    edges.push({
      id: `${source.id}-${target.id}`,
      d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + control).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - control).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`,
      status: resolveEdgeStatus(source.status, target.status),
    });
  }
  return edges;
}

interface WorkflowNodeButtonProps {
  readonly node: WorkflowNodeModel;
  readonly selected: boolean;
  readonly onClick: () => void;
}

function WorkflowNodeButton({ node, selected, onClick }: WorkflowNodeButtonProps) {
  const progress = node.status === 'running' ? 60 : node.status === 'done' ? 100 : 0;
  const activeDevelopers = node.sessions.filter(
    (session) => session.state === 'running' || session.state === 'claimed',
  );
  const developerTitle =
    node.sessions.length === 0
      ? '该层级暂无成员'
      : activeDevelopers.length > 0
        ? `活跃成员：${activeDevelopers.map((session) => session.label).join('、')}（共 ${node.sessions.length} 名）`
        : `暂无活跃成员（共 ${node.sessions.length} 名）`;
  return (
    <button
      type="button"
      className="team-wf-node"
      data-wf-node-id={node.id}
      data-wf-layer={node.id}
      data-status={node.status}
      aria-label={`${node.label}，${node.statusText}，点击查看详情`}
      aria-pressed={selected}
      onClick={onClick}
    >
      <span className="team-wf-node__top">
        <span className="team-wf-node__icon" aria-hidden="true" />
        <span className="team-wf-node__name">{node.label}</span>
        {node.failureCount > 0 ? (
          <span className="team-wf-node__badge" aria-label={`${node.failureCount} 项失败`}>
            {node.failureCount}
          </span>
        ) : null}
      </span>
      <span className="team-wf-node__meta">
        {/* 单行节点里失败计数已由徽标呈现，可见状态只写「失败」，避免长文案挤压层名；
            完整状态（阻塞 · N 项失败）仍保留在 aria-label 里供读屏 / 测试定位。 */}
        <span className="team-wf-node__meta-text">
          {node.status === 'failed' ? '失败' : node.statusText}
        </span>
        {node.sessions.length > 0 ? (
          <span
            className="team-wf-node__devs"
            data-active={activeDevelopers.length > 0 ? 'true' : 'false'}
            title={developerTitle}
          >
            <i aria-hidden="true" />
            {activeDevelopers.length}/{node.sessions.length}
          </span>
        ) : null}
      </span>
      <span className="team-wf-node__progress" aria-hidden="true">
        <i style={{ width: `${progress}%` }} />
      </span>
    </button>
  );
}

function overlayForNode(
  model: TeamWorkflowCanvasModel,
  layerId: WorkflowLayerId,
  options: {
    readonly layerMessages: readonly LayerMessages[];
    readonly retrying: boolean;
    readonly canRetry: boolean;
    readonly dismissingHandoffIds: readonly string[];
    readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
    readonly onRetryFailed?: () => void;
    readonly onClose: () => void;
    readonly onOpenTimeline: () => void;
  },
) {
  const node = model.nodes.find((item) => item.id === layerId);
  if (!node) {
    return null;
  }
  const nodeHandoffs = model.diagnostics.visibleFailedHandoffs.filter(
    (handoff) => handoff.toRoleLayer === layerId,
  );
  const groups = nodeHandoffs.length > 0 ? buildWorkflowErrorGroups(nodeHandoffs) : [];
  const dismissableIds = collectWorkflowDismissableHandoffIds(nodeHandoffs);
  const layerIndex = WORKFLOW_LAYERS.findIndex((layer) => layer.id === layerId);
  return (
    <WorkflowNodeInspectorOverlay
      node={node}
      messages={options.layerMessages
        .filter((layer) => layer.layer === layerId)
        .flatMap((layer) => {
          const author = layer.displayName?.trim() || getWorkflowLayer(layerId).label;
          const sessionId = layer.sessionIds[0] ?? layerId;
          const messages: WorkflowBoardMessage[] = layer.messages.map((message, index) => ({
            id: `${sessionId}-${message.id || index}`,
            time: '--:--',
            author: message.role === 'user' ? '你' : author,
            role: message.role === 'user' ? 'user' : 'agent',
            tag: message.role === 'user' ? '提问' : '消息',
            text: getTeamMessagePreviewText(message, 240),
          }));
          if (layer.streamingMessage) {
            messages.push({
              id: `streaming-${sessionId}`,
              time: '--:--',
              author,
              role: 'agent',
              tag: '实时',
              text: getTeamMessagePreviewText(layer.streamingMessage, 240),
              live: true,
            });
          }
          return messages;
        })
        .slice(-12)}
      align={layerIndex >= 3 ? 'right' : 'left'}
      groups={groups}
      dismissableIds={dismissableIds}
      dismissingHandoffIds={options.dismissingHandoffIds}
      onDismissFailed={options.onDismissFailed}
      onRetryFailed={options.onRetryFailed}
      retrying={options.retrying}
      canRetry={options.canRetry}
      onOpenTimeline={options.onOpenTimeline}
      onClose={options.onClose}
    />
  );
}

export function TeamWorkflowCanvas({
  entries,
  handoffs = EMPTY_HANDOFFS,
  failedHandoffs = EMPTY_HANDOFFS,
  selectedTeam = null,
  layerNodes = EMPTY_LAYER_NODES,
  onRetryFailed,
  retrying = false,
  onDismissFailed,
  dismissingHandoffIds = EMPTY_IDS,
  onOpenCanvas,
  layerMessages = [],
}: TeamWorkflowCanvasProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [overlay, setOverlay] = useState<WorkflowOverlay | null>(null);
  const [overlayMaxHeight, setOverlayMaxHeight] = useState<number | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const graphRef = useRef<HTMLDivElement | null>(null);
  const overlayWasOpenRef = useRef(false);
  const overlayTriggerRef = useRef<HTMLElement | null>(null);
  const restoreOverlayFocusRef = useRef(false);

  const model = useMemo(
    () =>
      buildTeamWorkflowCanvasModel({
        entries,
        handoffs,
        failedHandoffs,
        selectedTeam,
        layerNodes,
      }),
    [entries, failedHandoffs, handoffs, layerNodes, selectedTeam],
  );
  const [edges, setEdges] = useState<WorkflowEdgeGeometry[]>(() => buildFallbackEdges(model.nodes));

  useLayoutEffect(() => {
    if (collapsed) {
      return undefined;
    }
    const graph = graphRef.current;
    if (!graph) {
      return undefined;
    }
    const update = () => {
      setEdges(measureEdges(graph, model.nodes));
    };
    update();
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(update);
      observer.observe(graph);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [collapsed, model.nodes]);

  useLayoutEffect(() => {
    if (!overlay) {
      setOverlayMaxHeight(null);
      return undefined;
    }
    const root = rootRef.current;
    if (!root) {
      return undefined;
    }
    const update = () => {
      const rootRect = root.getBoundingClientRect();
      if (rootRect.height === 0) {
        setOverlayMaxHeight(null);
        return;
      }
      // 画布固定在输入框上方，浮层向上展开；找到最近的 overflow 裁剪祖先
      // （真实页面是对话主面板 / SPLIT_INNER），按其顶边约束浮层高度，
      // 避免浮层内容被裁剪祖先裁掉。
      let clipTop = 0;
      let ancestor = root.parentElement;
      while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
        const style = window.getComputedStyle(ancestor);
        if (style.overflowY !== 'visible') {
          clipTop = ancestor.getBoundingClientRect().top;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      setOverlayMaxHeight(computeWorkflowOverlayMaxHeight(rootRect.top, clipTop));
    };
    update();
    window.addEventListener('resize', update);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(update);
      observer.observe(root);
      if (root.parentElement) {
        observer.observe(root.parentElement);
      }
    }
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [overlay]);

  useEffect(() => {
    if (!overlay) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOverlay(null);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) {
        return;
      }
      // 点击外部关闭时把焦点交给被点击元素，不抢回原触发按钮。
      restoreOverlayFocusRef.current = false;
      setOverlay(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [overlay]);

  useEffect(() => {
    if (!overlay) {
      if (!overlayWasOpenRef.current) {
        return;
      }
      overlayWasOpenRef.current = false;
      const trigger = overlayTriggerRef.current;
      overlayTriggerRef.current = null;
      if (restoreOverlayFocusRef.current && trigger?.isConnected) {
        trigger.focus();
      }
      restoreOverlayFocusRef.current = false;
      return;
    }
    if (!overlayWasOpenRef.current) {
      overlayWasOpenRef.current = true;
      restoreOverlayFocusRef.current = true;
      const active = document.activeElement;
      overlayTriggerRef.current = active instanceof HTMLElement ? active : null;
    }
    const focusTarget = rootRef.current?.querySelector<HTMLElement>('.team-wf-overlay button');
    focusTarget?.focus();
  }, [overlay]);

  useEffect(() => {
    if (!overlay) {
      return;
    }
    if (overlay.kind === 'diagnostics' && model.diagnostics.totalFailed <= 0) {
      setOverlay(null);
    } else if (overlay.kind === 'timeline' && entries.length === 0) {
      setOverlay(null);
    }
  }, [entries.length, model.diagnostics.totalFailed, overlay]);

  const diagnostics = model.diagnostics;
  const hasActiveWorkflow = model.nodes.some(
    (node) => node.status === 'running' || node.status === 'waiting',
  );
  const hasContent = entries.length > 0 || diagnostics.totalFailed > 0 || hasActiveWorkflow;
  if (!hasContent) {
    return null;
  }

  const failedLayer = diagnostics.failedLayerId
    ? getWorkflowLayer(diagnostics.failedLayerId)
    : null;
  const latestEntry = model.latestEntry;
  const latestLayerId = latestEntry ? resolveTeamDynamicEntryLayer(latestEntry) : null;
  const latestLayerLabel = latestEntry
    ? latestLayerId
      ? getWorkflowLayer(latestLayerId).label
      : latestEntry.layerLabel
    : null;
  const canRetry =
    diagnostics.visibleFailedHandoffs.length === 0 || diagnostics.hasRetryableFailure;
  const selectedLayerId = overlay?.kind === 'node' ? overlay.layerId : null;

  const openDiagnostics = () => {
    setOverlay((current) => (current?.kind === 'diagnostics' ? null : { kind: 'diagnostics' }));
  };
  const openTimeline = (layerFilter: WorkflowLayerId | 'all' = 'all') => {
    setOverlay((current) =>
      current?.kind === 'timeline' && current.layerFilter === layerFilter
        ? null
        : { kind: 'timeline', layerFilter },
    );
  };
  const handleNodeClick = (layerId: WorkflowLayerId) => {
    setOverlay((current) =>
      current?.kind === 'node' && current.layerId === layerId ? null : { kind: 'node', layerId },
    );
  };
  const closeOverlay = () => setOverlay(null);
  const toggleCollapsed = () => {
    setCollapsed((current) => !current);
    setOverlay(null);
  };

  const rootStyle: TeamWorkflowRootStyle | undefined =
    overlayMaxHeight !== null
      ? { '--team-wf-overlay-max-height': `${overlayMaxHeight}px` }
      : undefined;

  return (
    <section
      className="team-wf-root"
      ref={rootRef}
      style={rootStyle}
      aria-label="团队工作流画布"
      data-testid="team-workflow-canvas"
    >
      <div className="team-wf-inner">
        <div className="team-wf-card" data-collapsed={collapsed ? 'true' : 'false'}>
          <header className="team-wf-head">
            <div className="team-wf-head__title">
              <span
                className="team-wf-live-dot"
                data-state={model.summary.liveState}
                aria-hidden="true"
              />
              <strong className="team-wf-title">工作流画布</strong>
              {collapsed ? (
                <span className="team-wf-mini" aria-hidden="true">
                  {model.nodes.map((node) => (
                    <i key={node.id} data-status={node.status} />
                  ))}
                </span>
              ) : null}
              <span className="team-wf-summary">{model.summary.text}</span>
            </div>
            <div className="team-wf-head__actions">
              {diagnostics.totalFailed > 0 ? (
                <button
                  type="button"
                  className="team-wf-pill team-wf-pill--danger"
                  aria-label={`错误诊断：${diagnostics.totalFailed} 个任务失败`}
                  aria-expanded={overlay?.kind === 'diagnostics'}
                  onClick={openDiagnostics}
                >
                  <span aria-hidden="true">✕</span>
                  <span>{diagnostics.totalFailed} 项失败</span>
                  {failedLayer ? (
                    <span className="team-wf-pill__sub">· {failedLayer.label}</span>
                  ) : null}
                </button>
              ) : null}
              {entries.length > 0 ? (
                <button
                  type="button"
                  className="team-wf-pill team-wf-pill--ghost"
                  aria-label={`团队动态：${model.dynamicCount} 条动态`}
                  aria-expanded={overlay?.kind === 'timeline'}
                  onClick={() => openTimeline('all')}
                >
                  <span aria-hidden="true">◷</span>
                  <span>团队动态</span>
                  <span className="team-wf-pill__count">{model.dynamicCount} 条</span>
                </button>
              ) : null}
              {onOpenCanvas ? (
                <button
                  type="button"
                  className="team-wf-pill team-wf-pill--ghost"
                  aria-label="打开画布"
                  title="打开完整工作流画布"
                  onClick={onOpenCanvas}
                >
                  打开画布
                </button>
              ) : null}
              <button
                type="button"
                className="team-wf-icon-btn"
                aria-expanded={!collapsed}
                aria-label={collapsed ? '展开工作流画布' : '收起工作流画布'}
                title={collapsed ? '展开工作流画布' : '收起工作流画布'}
                onClick={toggleCollapsed}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path
                    d={collapsed ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          </header>

          {!collapsed ? (
            <>
              <div className="team-wf-viewport">
                <div className="team-wf-graph" ref={graphRef}>
                  <svg className="team-wf-edges" aria-hidden="true">
                    {edges.map((edge) => (
                      <path
                        key={edge.id}
                        className={`team-wf-edge is-${edge.status}`}
                        d={edge.d}
                        data-wf-edge={edge.id}
                      />
                    ))}
                    {edges.map((edge) =>
                      edge.status === 'running' ? (
                        <circle
                          key={`${edge.id}-particle`}
                          className="team-wf-particle"
                          r="2.8"
                          aria-hidden="true"
                        >
                          <animateMotion path={edge.d} dur="1.6s" repeatCount="indefinite" />
                        </circle>
                      ) : null,
                    )}
                  </svg>
                  {model.nodes.map((node) => (
                    <WorkflowNodeButton
                      key={node.id}
                      node={node}
                      selected={selectedLayerId === node.id}
                      onClick={() => handleNodeClick(node.id)}
                    />
                  ))}
                </div>
              </div>
              {latestEntry ? (
                <footer className="team-wf-ticker">
                  <span
                    className="team-wf-ticker__dot"
                    data-tone={latestEntry.tone}
                    aria-hidden="true"
                  />
                  <time>{latestEntry.timeLabel}</time>
                  {latestLayerLabel ? (
                    <span className="team-wf-layer-chip" data-wf-layer={latestLayerId ?? undefined}>
                      {latestLayerLabel}
                    </span>
                  ) : null}
                  <span className="team-wf-ticker__text">
                    {latestEntry.title} · {latestEntry.summary}
                  </span>
                  <button
                    type="button"
                    className="team-wf-ticker__more"
                    onClick={() => openTimeline('all')}
                  >
                    全部动态 →
                  </button>
                </footer>
              ) : null}
            </>
          ) : null}
        </div>

        {overlay?.kind === 'diagnostics' && diagnostics.totalFailed > 0 ? (
          <WorkflowDiagnosticsOverlay
            diagnostics={diagnostics}
            dismissingHandoffIds={dismissingHandoffIds}
            onDismissFailed={onDismissFailed}
            onRetryFailed={onRetryFailed}
            retrying={retrying}
            canRetry={canRetry}
            onClose={closeOverlay}
          />
        ) : null}

        {overlay?.kind === 'node'
          ? overlayForNode(model, overlay.layerId, {
              layerMessages,
              retrying,
              canRetry,
              dismissingHandoffIds,
              onDismissFailed,
              onRetryFailed,
              onClose: closeOverlay,
              onOpenTimeline: () => openTimeline(overlay.layerId),
            })
          : null}

        {overlay?.kind === 'timeline' && entries.length > 0 ? (
          <WorkflowTimelineOverlay
            entries={entries}
            dynamicCount={model.dynamicCount}
            layerFilter={overlay.layerFilter}
            onLayerFilterChange={(layerFilter) => setOverlay({ kind: 'timeline', layerFilter })}
            onLocateNode={(layerId) => setOverlay({ kind: 'node', layerId })}
            onClose={closeOverlay}
          />
        ) : null}
      </div>
    </section>
  );
}
