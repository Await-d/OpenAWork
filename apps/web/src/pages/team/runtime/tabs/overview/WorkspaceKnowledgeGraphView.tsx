/**
 * 260530-team-page · Wave 4 · WorkspaceKnowledgeGraphView（F1 知识图谱视图）
 *
 * 把 buildKnowledgeGraph 派生的节点/边渲染成工作区知识资产图：
 *   - 工作区根节点连接架构、规则、记忆、产物分类；
 *   - 指令栈中的 architecture / constitution / memory 片段作为知识节点；
 *   - artifact 作为知识产物节点，并用 parentArtifactId 建立派生关系；
 *   - 支持实时力模拟、缩放、拖拽平移、节点拖拽和局部图裁剪。
 *
 * 规模化聚合：生产图谱常达 1000+ 节点，全量铺环不可读。视图把结构计算（搜索过滤 / 局部深度）
 * 交给纯模块，再用 `projectVisibleGraph` 投影出**有界**的可见子集：折叠聚合按需展开，
 * 搜索自动展开命中祖先，超过渲染上限时强制收起更深层而不是拒绝渲染。
 * Canvas 负责图谱绘制，React 保留工具栏、详情面板、可访问标签和入库操作。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { buildKnowledgeGraph, type GraphRoleLayer } from '../../data/build-knowledge-graph.js';
import { workspaceKnowledgeRoleLayerFromSearchTerm } from '../../data/workspace-knowledge-key-classification.js';
import { useTeamWorkspaceKnowledge } from '../../hooks/use-team-workspace-knowledge.js';
import { useTeamTabState } from '../../../hooks/team-session-view-state-context.js';
import { TabContainer } from '../TabContainer.js';
import { EmptyState } from '../../shared/content-kit/index.js';
import type {
  KnowledgeGraphColorMode,
  KnowledgeGraphLabelDensity,
} from './graph/knowledge-graph-canvas.js';
import { ROLE_LAYER_ORDER } from './graph/knowledge-graph-constants.js';
import { projectVisibleGraph } from './graph/knowledge-graph-aggregation.js';
import { filterGraphByLocalDepth } from './graph/knowledge-graph-local-graph.js';
import type { GraphViewportSize } from './graph/knowledge-graph-layered-layout.js';
import { filterGraphByQuery, filterGraphSemanticOrphans } from './graph/knowledge-graph-search.js';
import { KnowledgeNodeInspector } from './workspace-knowledge-graph-inspector.js';
import { KnowledgeGraphNoMatchView } from './workspace-knowledge-graph-no-match-view.js';
import { WorkspaceKnowledgeGraphFooter } from './workspace-knowledge-graph-footer.js';
import { WorkspaceKnowledgeGraphStage } from './workspace-knowledge-graph-stage.js';
import { WorkspaceKnowledgeMap } from './workspace-knowledge-map.js';
import {
  buildKnowledgeMapModel,
  filterGraphByPersisted,
  knowledgeMapCategoryLabel,
  type KnowledgeMapCategory,
} from './workspace-knowledge-map-model.js';
import {
  GraphToolbar,
  type GraphExpandGroupControl,
  type GraphToolbarProps,
  type KnowledgeGraphViewMode,
  type LocalGraphDepth,
} from './workspace-knowledge-graph-toolbar.js';
import { SegmentedToggle } from '../../shared/content-kit/SegmentedToggle.js';
import { useKnowledgeGraphExpansion } from './use-workspace-knowledge-graph-expansion.js';
import {
  canPersistNode,
  defaultLocalGraphDepthForNode,
  defaultRoleLayersForNode,
  knowledgeValueForNode,
  nextAutoLocalGraphDepth,
  priorityForMemoryType,
} from './workspace-knowledge-graph-view-helpers.js';

/**
 * 可见节点渲染上限。聚合投影保证渲染节点恒有界：超过上限时强制收起更深层，
 * 因此这里不再拒绝渲染（旧的「图谱过大」空态已移除）。
 */
const MAX_RENDER_NODES = 1200;
/** 逐组展开控件的上限：每次求值都要投影一次可见集，控件过多会拖慢重渲染。 */
const EXPAND_GROUP_CONTROL_LIMIT = 6;
type LocalGraphSelectionMode = 'auto' | 'manual';

export interface WorkspaceKnowledgeGraphViewProps {
  activeWorkspaceName?: string;
  teamWorkspaceId?: string | null;
}

/**
 * 知识入库的统一包装：置 saving / 清提示 → try → catch 交给 `onError` → finally 清 saving。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，也不支持 try 内
 * 的值块（`...(cond ? … : {})`）。语义逐字照搬。
 */
async function runSaveKnowledgeOnce(ctx: {
  onStart: () => void;
  onError: (error: unknown) => void;
  onFinally: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.onStart();
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.onFinally();
  }
}

export function WorkspaceKnowledgeGraphView({
  activeWorkspaceName,
  teamWorkspaceId,
}: WorkspaceKnowledgeGraphViewProps) {
  const [queryDraft, setQueryDraft] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  // 持久化层用 '' 表示「全部层级」（TeamTabStateValue 不支持 null），渲染期映射回 activeRoleLayer。
  const [activeRoleLayerValue, setActiveRoleLayerValue] = useTeamTabState<GraphRoleLayer | ''>(
    'graph.activeRoleLayer',
    '',
  );
  const activeRoleLayer: GraphRoleLayer | null =
    activeRoleLayerValue === '' ? null : activeRoleLayerValue;
  const {
    artifacts: workspaceArtifacts,
    error: workspaceKnowledgeError,
    instructionSegments,
    loading: workspaceKnowledgeLoading,
    persistedKnowledge,
    persistedKnowledgeTruncated,
    saveKnowledge,
    storedKnowledge,
  } = useTeamWorkspaceKnowledge(teamWorkspaceId ?? null, {
    roleLayer: activeRoleLayer ?? undefined,
    search: appliedQuery,
  });

  const graph = useMemo(() => {
    return buildKnowledgeGraph({
      artifacts: workspaceArtifacts.map((a) => ({
        content: a.content,
        id: a.id,
        parentArtifactId: a.parentArtifactId,
        phase: a.phase,
        title: a.title,
        type: a.type,
      })),
      instructionSegments,
      persistedKnowledge: persistedKnowledge.map((item) => ({
        enabled: item.enabled,
        id: item.id,
        key: item.key,
        roleLayers: item.roleLayers,
        source: item.source,
        type: item.type,
        value: item.value,
      })),
      storedKnowledge: storedKnowledge.map((item) => ({
        enabled: item.enabled,
        id: item.id,
        key: item.key,
        roleLayers: item.roleLayers,
        source: item.source,
        type: item.type,
        value: item.value,
      })),
      workspace: {
        id: teamWorkspaceId,
        name: activeWorkspaceName,
      },
    });
  }, [
    activeWorkspaceName,
    instructionSegments,
    persistedKnowledge,
    storedKnowledge,
    teamWorkspaceId,
    workspaceArtifacts,
  ]);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [resetVersion, setResetVersion] = useState(0);
  const [viewMode, setViewMode] = useTeamTabState<KnowledgeGraphViewMode>('graph.viewMode', 'map');
  const [persistedOnly, setPersistedOnly] = useTeamTabState<boolean>('graph.persistedOnly', false);
  const [activeCategoryValue, setActiveCategoryValue] = useTeamTabState<KnowledgeMapCategory | ''>(
    'graph.mapCategory',
    '',
  );
  const activeCategory: KnowledgeMapCategory | null =
    activeCategoryValue === '' ? null : activeCategoryValue;
  const [labelDensity, setLabelDensity] = useTeamTabState<KnowledgeGraphLabelDensity>(
    'graph.labelDensity',
    'auto',
  );
  const [colorMode, setColorMode] = useTeamTabState<KnowledgeGraphColorMode>(
    'graph.colorMode',
    'group',
  );
  const [hideOrphans, setHideOrphans] = useTeamTabState<boolean>('graph.hideOrphans', false);
  const [localGraphDepth, setLocalGraphDepth] = useTeamTabState<LocalGraphDepth>(
    'graph.localGraphDepth',
    0,
  );
  const [localGraphSelectionMode, setLocalGraphSelectionMode] =
    useTeamTabState<LocalGraphSelectionMode>('graph.localGraphSelectionMode', 'auto');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [savingNodeId, setSavingNodeId] = useState<string | null>(null);
  const [selectedRoleLayers, setSelectedRoleLayers] = useState<GraphRoleLayer[] | null>(null);
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [viewportSize, setViewportSize] = useState<GraphViewportSize | null>(null);

  // 展开不再被容量拒绝（力导向布局密度由斥力与聚合默认值控制）；渲染上限由投影层优雅降级。
  const {
    expandedIds,
    descendantCounts,
    toggleExpand,
    expandAll,
    collapseAll,
    expandAllBlocked,
    forceVisibleIds,
    capacityNotice,
    capacityBlockedIds,
    isExpandBlocked,
  } = useKnowledgeGraphExpansion(graph, appliedQuery, teamWorkspaceId ?? null, { viewportSize });

  const expandAllDisabled = expandAllBlocked;
  const expandAllDisabledReason = '展开全部当前不可用。';
  const handleExpandAll = useCallback(() => {
    if (expandAllDisabled) {
      return;
    }
    expandAll();
  }, [expandAll, expandAllDisabled]);

  const queryFilteredGraph = useMemo(
    () => filterGraphByQuery(graph, appliedQuery),
    [appliedQuery, graph],
  );
  const graphBeforeLocalDepth = useMemo(
    () => (hideOrphans ? filterGraphSemanticOrphans(queryFilteredGraph) : queryFilteredGraph),
    [hideOrphans, queryFilteredGraph],
  );
  const mapGraph = useMemo(
    () => (persistedOnly ? filterGraphByPersisted(queryFilteredGraph) : queryFilteredGraph),
    [persistedOnly, queryFilteredGraph],
  );
  const mapModel = useMemo(() => buildKnowledgeMapModel(mapGraph, graph), [graph, mapGraph]);
  const localGraphEnabled = selectedNodeId
    ? graphBeforeLocalDepth.nodes.some((node) => node.id === selectedNodeId)
    : false;
  const effectiveLocalGraphDepth = localGraphEnabled ? localGraphDepth : 0;

  const projection = useMemo(
    () =>
      projectVisibleGraph(
        filterGraphByLocalDepth(graphBeforeLocalDepth, selectedNodeId, effectiveLocalGraphDepth),
        expandedIds,
        {
          counts: descendantCounts,
          expandAll: effectiveLocalGraphDepth > 0,
          forceVisibleIds,
          maxNodes: MAX_RENDER_NODES,
        },
      ),
    [
      descendantCounts,
      effectiveLocalGraphDepth,
      expandedIds,
      forceVisibleIds,
      graphBeforeLocalDepth,
      selectedNodeId,
    ],
  );
  const visibleGraph = projection.graph;
  const collapsedIds = projection.collapsedIds;

  // 逐组展开控件：禁用态由**当前**视口容量决定（`isExpandBlocked`），放大窗口后自动恢复可用。
  const expandGroups = useMemo<readonly GraphExpandGroupControl[]>(
    () =>
      visibleGraph.nodes
        .filter((node) => collapsedIds.has(node.id))
        .slice(0, EXPAND_GROUP_CONTROL_LIMIT)
        .map((node) => ({
          id: node.id,
          label: node.label,
          blocked: isExpandBlocked(node.id),
        })),
    [collapsedIds, isExpandBlocked, visibleGraph.nodes],
  );

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setResetVersion((version) => version + 1);
  }, []);

  const selectedNode = useMemo(() => {
    if (!selectedNodeId) {
      return null;
    }
    const nodes = viewMode === 'graph' ? visibleGraph.nodes : mapGraph.nodes;
    return nodes.find((node) => node.id === selectedNodeId) ?? null;
  }, [mapGraph.nodes, selectedNodeId, viewMode, visibleGraph.nodes]);
  const selectedRelations = selectedNodeId
    ? (mapModel.relationsByNode.get(selectedNodeId) ?? null)
    : null;

  const clearSelectionContext = useCallback(() => {
    setSelectedNodeId(null);
    setSelectedRoleLayers(null);
    setLocalGraphDepth(0);
    setLocalGraphSelectionMode('auto');
    setOperationError(null);
    setOperationMessage(null);
  }, [setLocalGraphDepth, setLocalGraphSelectionMode]);

  const handleApplyQuery = useCallback(() => {
    const normalizedQuery = queryDraft.trim();
    const inferredRoleLayer = workspaceKnowledgeRoleLayerFromSearchTerm(normalizedQuery);
    const nextAppliedQuery = inferredRoleLayer === undefined ? normalizedQuery : '';
    const roleLayerUnchanged =
      inferredRoleLayer === undefined || inferredRoleLayer === activeRoleLayer;
    if (nextAppliedQuery === appliedQuery && roleLayerUnchanged) {
      return;
    }
    if (inferredRoleLayer !== undefined) {
      setActiveRoleLayerValue(inferredRoleLayer ?? '');
      setQueryDraft('');
    }
    setAppliedQuery(nextAppliedQuery);
    clearSelectionContext();
  }, [activeRoleLayer, appliedQuery, clearSelectionContext, queryDraft, setActiveRoleLayerValue]);

  const handleClearQuery = useCallback(() => {
    if (workspaceKnowledgeRoleLayerFromSearchTerm(appliedQuery) !== undefined) {
      setActiveRoleLayerValue('');
    }
    setQueryDraft('');
    setAppliedQuery('');
    clearSelectionContext();
  }, [appliedQuery, clearSelectionContext, setActiveRoleLayerValue]);

  const handleHideOrphansChange = useCallback(
    (hide: boolean) => {
      setHideOrphans(hide);
      clearSelectionContext();
    },
    [clearSelectionContext, setHideOrphans],
  );

  useEffect(() => {
    if (!selectedNodeId) {
      return;
    }
    if (viewMode === 'graph') {
      const selectedNodeStillVisible = graphBeforeLocalDepth.nodes.some(
        (node) => node.id === selectedNodeId,
      );
      if (!selectedNodeStillVisible) {
        clearSelectionContext();
      }
      return;
    }
    const selectedNodeVisibleInMap = mapModel.sections.some(
      (section) =>
        (activeCategory === null || section.group === activeCategory) &&
        section.rows.some((row) => row.node.id === selectedNodeId),
    );
    if (!selectedNodeVisibleInMap) {
      clearSelectionContext();
    }
  }, [
    activeCategory,
    clearSelectionContext,
    graphBeforeLocalDepth.nodes,
    mapModel.sections,
    selectedNodeId,
    viewMode,
  ]);

  // 搜索 / 仅已入库过滤后，当前分类若已无节点但其他分类有结果，自动退回全部分类，避免空目录挡住结果。
  useEffect(() => {
    if (!activeCategory || mapModel.sections.length === 0) {
      return;
    }
    if (!mapModel.sections.some((section) => section.group === activeCategory)) {
      setActiveCategoryValue('');
    }
  }, [activeCategory, mapModel.sections, setActiveCategoryValue]);

  const handleSelectRoleLayer = useCallback(
    (roleLayer: GraphRoleLayer | null) => {
      if (roleLayer === activeRoleLayer) {
        return;
      }
      setActiveRoleLayerValue(roleLayer ?? '');
      setSelectedRoleLayers(defaultRoleLayersForNode(selectedNode, roleLayer));
      setOperationError(null);
      setOperationMessage(null);
    },
    [activeRoleLayer, selectedNode, setActiveRoleLayerValue],
  );

  const handleSelectNode = useCallback(
    (nodeId: string) => {
      const nodes = viewMode === 'graph' ? visibleGraph.nodes : mapGraph.nodes;
      const node = nodes.find((item) => item.id === nodeId) ?? null;
      setSelectedNodeId(nodeId);
      setSelectedRoleLayers(defaultRoleLayersForNode(node, activeRoleLayer));
      if (viewMode === 'graph' && localGraphSelectionMode === 'auto') {
        setLocalGraphDepth(
          nextAutoLocalGraphDepth(localGraphDepth, defaultLocalGraphDepthForNode(node)),
        );
      }
      setOperationError(null);
      setOperationMessage(null);
    },
    [
      activeRoleLayer,
      localGraphDepth,
      localGraphSelectionMode,
      mapGraph.nodes,
      setLocalGraphDepth,
      viewMode,
      visibleGraph.nodes,
    ],
  );

  const handleViewModeChange = useCallback(
    (mode: KnowledgeGraphViewMode) => {
      setViewMode(mode);
    },
    [setViewMode],
  );

  const handleSelectCategory = useCallback(
    (category: KnowledgeMapCategory | null) => {
      setActiveCategoryValue(category ?? '');
    },
    [setActiveCategoryValue],
  );

  const handleLocalGraphDepthChange = useCallback(
    (depth: LocalGraphDepth) => {
      setLocalGraphSelectionMode('manual');
      setLocalGraphDepth(depth);
    },
    [setLocalGraphDepth, setLocalGraphSelectionMode],
  );

  const handleUseAutoLocalGraph = useCallback(() => {
    setLocalGraphSelectionMode('auto');
    setLocalGraphDepth(defaultLocalGraphDepthForNode(selectedNode));
  }, [selectedNode, setLocalGraphDepth, setLocalGraphSelectionMode]);

  const handleToggleRoleLayer = useCallback((roleLayer: GraphRoleLayer) => {
    setSelectedRoleLayers((current) => {
      if (current === null) {
        return [roleLayer];
      }
      const base = current;
      if (base.includes(roleLayer)) {
        const next = base.filter((item) => item !== roleLayer);
        return next.length === 0 ? null : next;
      }
      return ROLE_LAYER_ORDER.filter((item) => item === roleLayer || base.includes(item));
    });
  }, []);

  const handleUseAllRoleLayers = useCallback(() => {
    setSelectedRoleLayers(null);
  }, []);

  const handlePersistSelectedNode = useCallback(async () => {
    if (!selectedNode || !canPersistNode(selectedNode)) {
      return;
    }
    const value = knowledgeValueForNode(selectedNode);
    if (!value) {
      setOperationError('该节点没有可入库内容。');
      setOperationMessage(null);
      return;
    }
    // 置 saving / 清提示 与 try/catch/finally 一起下沉到模块级 `runSaveKnowledgeOnce`。
    await runSaveKnowledgeOnce({
      onStart: () => {
        setSavingNodeId(selectedNode.id);
        setOperationError(null);
        setOperationMessage(null);
      },
      onError: (error) => {
        setOperationError(error instanceof Error ? error.message : '知识入库失败。');
      },
      onFinally: () => {
        setSavingNodeId(null);
      },
      run: async () => {
        const knowledgeInput = {
          key: selectedNode.sourceRef,
          roleLayers: selectedRoleLayers,
          type: selectedNode.memoryType,
          value,
          ...(selectedNode.persistedMemoryId
            ? {}
            : {
                confidence: 1,
                priority: priorityForMemoryType(selectedNode.memoryType),
                source: 'manual' as const,
              }),
        };
        const result = await saveKnowledge(knowledgeInput);
        setOperationMessage(result.created ? '已入库知识。' : '已更新已入库知识。');
        setSelectedNodeId(selectedNode.id);
      },
    });
  }, [saveKnowledge, selectedNode, selectedRoleLayers]);

  const visiblePersistedNodeCount =
    viewMode === 'graph'
      ? visibleGraph.nodes.filter((node) => node.persistedMemoryId).length
      : mapModel.totalPersistedCount;
  const persistedNodeCount = persistedKnowledge.filter((item) => item.enabled !== false).length;
  const graphSubtitle = '按分类浏览工作区知识、记忆、架构与产物链，支持入库与派生关系查看。';
  const graphFilterActive =
    Boolean(appliedQuery) ||
    activeRoleLayer !== null ||
    (viewMode === 'graph' ? hideOrphans : persistedOnly);
  const noVisibleNodes =
    viewMode === 'graph' ? visibleGraph.nodes.length === 0 : mapModel.totalContentCount === 0;
  const activeCategoryLabel = activeCategory
    ? (mapModel.sections.find((section) => section.group === activeCategory)?.label ??
      knowledgeMapCategoryLabel(activeCategory))
    : null;
  const footerVisibleNodeCount =
    viewMode === 'graph' ? visibleGraph.nodes.length : mapGraph.nodes.length;
  const footerVisibleEdgeCount =
    viewMode === 'graph' ? visibleGraph.edges.length : mapGraph.edges.length;
  const viewSwitch = (
    <SegmentedToggle
      size="sm"
      ariaLabel="知识展示方式"
      value={viewMode}
      onChange={handleViewModeChange}
      options={[
        { value: 'map', label: '全景', title: '按分类与派生层级浏览知识' },
        { value: 'graph', label: '关系图', title: '在力导向关系图中查看节点连接' },
      ]}
    />
  );
  const localGraphAutoApplied = localGraphSelectionMode === 'auto' && localGraphDepth > 0;
  const toolbarProps: GraphToolbarProps = {
    activeRoleLayer,
    appliedQuery,
    colorMode,
    hideOrphans,
    mode: viewMode,
    persistedOnly,
    labelDensity,
    localGraphAutoApplied,
    localGraphEnabled,
    localGraphDepth,
    queryDraft,
    onApplyQuery: handleApplyQuery,
    onCollapseAll: collapseAll,
    onColorModeChange: setColorMode,
    onClearQuery: handleClearQuery,
    onExpandAll: handleExpandAll,
    expandAllDisabled,
    expandAllDisabledReason,
    expandGroups,
    onExpandGroup: toggleExpand,
    onHideOrphansChange: handleHideOrphansChange,
    onLabelDensityChange: setLabelDensity,
    onLocalGraphDepthChange: handleLocalGraphDepthChange,
    onPersistedOnlyChange: setPersistedOnly,
    onUseAutoLocalGraph: handleUseAutoLocalGraph,
    onSelectRoleLayer: handleSelectRoleLayer,
    onQueryDraftChange: setQueryDraft,
  };

  if (workspaceKnowledgeLoading && graph.nodes.length === 0 && !graphFilterActive) {
    return (
      <TabContainer title="知识图谱" subtitle={graphSubtitle}>
        <EmptyState
          emoji="🕸️"
          title="加载图谱中…"
          description="正在拉取工作区知识、记忆、架构与产物链。"
        />
      </TabContainer>
    );
  }

  if (workspaceKnowledgeError && graph.nodes.length === 0 && !graphFilterActive) {
    return (
      <TabContainer title="知识图谱" subtitle={graphSubtitle}>
        <EmptyState emoji="⚠️" title="图谱加载失败" description={workspaceKnowledgeError} />
      </TabContainer>
    );
  }

  if (graph.nodes.length === 0) {
    if (graphFilterActive) {
      return (
        <KnowledgeGraphNoMatchView
          actions={viewSwitch}
          graphSubtitle={graphSubtitle}
          toolbar={toolbarProps}
          workspaceKnowledgeError={workspaceKnowledgeError}
          workspaceKnowledgeLoading={workspaceKnowledgeLoading}
        />
      );
    }
    return (
      <TabContainer title="知识图谱" subtitle={graphSubtitle} actions={viewSwitch}>
        <EmptyState
          emoji="🕸️"
          title="暂无图谱数据"
          description="配置架构说明、项目记忆、团队宪法或产生工作区 artifact 后，这里会展示它们之间的知识关系。"
        />
      </TabContainer>
    );
  }

  if (noVisibleNodes) {
    return (
      <KnowledgeGraphNoMatchView
        actions={viewSwitch}
        graphSubtitle={graphSubtitle}
        toolbar={toolbarProps}
        workspaceKnowledgeError={workspaceKnowledgeError}
        workspaceKnowledgeLoading={workspaceKnowledgeLoading}
      />
    );
  }

  return (
    <TabContainer title="知识图谱" subtitle={graphSubtitle} scroll={false} actions={viewSwitch}>
      <div className="workspace-knowledge-graph-content">
        <GraphToolbar {...toolbarProps} />
        {workspaceKnowledgeError ? (
          <span className="workspace-knowledge-graph-inline-alert" role="status">
            图谱数据可能不完整：{workspaceKnowledgeError}
          </span>
        ) : null}
        {viewMode === 'graph' && capacityNotice ? (
          <span className="workspace-knowledge-graph-capacity-notice" role="status">
            {capacityNotice}
          </span>
        ) : null}
        {viewMode === 'graph' ? (
          <WorkspaceKnowledgeGraphStage
            capacityBlockedIds={capacityBlockedIds}
            collapsedIds={collapsedIds}
            colorMode={colorMode}
            counts={projection.hiddenCounts}
            graph={visibleGraph}
            labelDensity={labelDensity}
            pan={pan}
            resetVersion={resetVersion}
            selectedNodeId={selectedNodeId}
            zoom={zoom}
            inspector={
              <KnowledgeNodeInspector
                error={operationError}
                message={operationMessage}
                node={selectedNode}
                activeRoleLayer={activeRoleLayer}
                onPersist={handlePersistSelectedNode}
                onToggleRoleLayer={handleToggleRoleLayer}
                onUseAllRoleLayers={handleUseAllRoleLayers}
                onLocalGraphDepthChange={handleLocalGraphDepthChange}
                onUseAutoLocalGraph={handleUseAutoLocalGraph}
                localGraphAutoApplied={localGraphAutoApplied}
                localGraphDepth={effectiveLocalGraphDepth}
                persistable={selectedNode ? canPersistNode(selectedNode) : false}
                selectedRoleLayers={selectedRoleLayers}
                saving={savingNodeId === selectedNode?.id}
              />
            }
            onPanChange={setPan}
            onResetView={resetView}
            onSelectNode={handleSelectNode}
            onToggleExpand={toggleExpand}
            onViewportSizeChange={setViewportSize}
            onZoomChange={setZoom}
            onZoomIn={() => setZoom((z) => Math.min(2.8, z + 0.2))}
            onZoomOut={() => setZoom((z) => Math.max(0.35, z - 0.2))}
          />
        ) : (
          <WorkspaceKnowledgeMap
            activeCategory={activeCategory}
            model={mapModel}
            selectedNodeId={selectedNodeId}
            onSelectCategory={handleSelectCategory}
            onSelectNode={handleSelectNode}
            inspector={
              <KnowledgeNodeInspector
                mode="map"
                error={operationError}
                message={operationMessage}
                node={selectedNode}
                activeRoleLayer={activeRoleLayer}
                onPersist={handlePersistSelectedNode}
                onSelectRelatedNode={handleSelectNode}
                onToggleRoleLayer={handleToggleRoleLayer}
                onUseAllRoleLayers={handleUseAllRoleLayers}
                persistable={selectedNode ? canPersistNode(selectedNode) : false}
                relations={selectedRelations}
                selectedRoleLayers={selectedRoleLayers}
                saving={savingNodeId === selectedNode?.id}
              />
            }
          />
        )}
        <WorkspaceKnowledgeGraphFooter
          activeCategoryLabel={activeCategoryLabel}
          activeRoleLayer={activeRoleLayer}
          effectiveLocalGraphDepth={effectiveLocalGraphDepth}
          labelDensity={labelDensity}
          mode={viewMode}
          persistedNodeCount={persistedNodeCount}
          persistedOnly={persistedOnly}
          persistedTruncated={persistedKnowledgeTruncated}
          persistedVisibleCount={visiblePersistedNodeCount}
          totalNodeCount={graph.nodes.length}
          visibleEdgeCount={footerVisibleEdgeCount}
          visibleNodeCount={footerVisibleNodeCount}
        />
      </div>
    </TabContainer>
  );
}
