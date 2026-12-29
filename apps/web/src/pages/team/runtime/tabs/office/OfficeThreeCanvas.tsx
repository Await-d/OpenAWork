/**
 * team 页 3D 办公场景（office tab 与全屏视图共用）
 *
 * 用原生 WebGL 1 + 手写 GLSL + 多层 FBO 的「日光协作空间」替换旧 Three.js 场景：
 *   - 真实数据：useTeamRuntimeReferenceViewData 的 officeAgents / metricCards /
 *     footerStats / activityStats / topSummary / sessions、useOfficeLayerBinding 的
 *     layer/handoff 状态覆盖、useLayerStore 的层级节点，以及根会话团队编制
 *     （teamDefinition.memberSlots，AI 创建的角色与名称），映射到 4 个层级部门
 *     （规划 / 管控 / 执行 / 评审）圆桌的多个成员（部门内成员增减自动重排座位）。
 *   - 选中联动：selectedAgentId ↔ onSelectAgent 与 3D 点选 / 名册 / DOM 标签 /
 *     键盘 1–9 双向一致；层级节点扩展成员（非角色绑定）仅在 3D 视图内选中。
 *   - 覆盖层：团队名册（按部门分组）、渲染实验室（后处理开关 / FBO 管线 / 性能档位）、
 *     成员详情卡、相机 Dock、RAW 对比、截图与 WebGL 回退卡片。
 */

import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { usePageActivation } from '../../../../../components/common/routing/CachedRouteOutlet.js';
import { useHandoffStore, useLayerStore } from '../../../../../stores/team/team-events.js';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import { useTeamRuntimeReferenceViewData } from '../../data/team-runtime-reference-data.js';
import { useOfficeLayerBinding } from '../../hooks/use-office-layer-binding.js';
import { formatOfficeRuntimeStatus, resolveOfficeRuntimeStatus } from './office-canvas-textures.js';
import {
  createStudioController,
  type StudioController,
  type StudioFallbackState,
  type StudioParamsChangeReason,
} from './team-studio/studio-controller.js';
import {
  applyStudioAgentLatestMessages,
  buildStudioAgents,
  buildStudioSceneTextures,
  parseTeamRosterSlots,
  resolveDepartmentFromRole,
} from './team-studio/studio-data.js';
import { createDefaultStudioParams, parseStudioQuery } from './team-studio/params.js';
import { subscribeStudioSceneTheme } from './team-studio/scene-theme.js';
import { createStudioSharedState, type StudioSharedState } from './team-studio/shared-state.js';
import { registerTeamStudioApi, type TeamStudioGlobalApi } from './team-studio/global-api.js';
import {
  buildLiveSessions,
  buildMemberSessions,
  type StudioMemberSession,
} from './team-studio/live-sessions.js';
import { StudioLiveSessionPanel } from './team-studio/StudioLiveSession.js';
import { StudioMemberConversationPanel } from './team-studio/StudioMemberConversation.js';
import { TeamChatDock } from '../../shared/TeamChatDock.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import { notifySessionExternalActivity } from '../../../conversation/session-external-activity.js';
import { useTeamChatDock, type TeamChatDockOptions } from '../../shared/use-team-chat-dock.js';
import type {
  StudioCameraPreset,
  StudioCapabilities,
  StudioDepartmentId,
  StudioParams,
  StudioPerfStats,
} from './team-studio/types.js';
import {
  StudioCameraDock,
  StudioFallback,
  StudioRenderPanel,
  StudioRosterPanel,
  StudioSelectionCard,
  StudioTechDrawer,
  StudioTopStrip,
  type StudioLabTab,
} from './team-studio/TeamStudioOverlay.js';
import './team-studio/team-studio.css';

export interface OfficeThreeCanvasProps {
  selectedAgentId: string;
  runtimeStatus?: AgentTeamsSidebarTeam['status'] | null;
  selectedSessionTitle?: string | null;
  onSelectAgent: (id: string) => void;
  /** office tab 与全屏视图共享的相机 / 后处理参数状态。 */
  studioState?: StudioSharedState;
  /** 全屏浮层模式：ESC 由外层负责退出全屏，这里不再重复处理取消选择。 */
  fullscreen?: boolean;
  /** 团队主会话（接待层）id；传入后在 3D 视图右侧提供与画布视图同源的对话面板。 */
  receptionSessionId?: string | null;
  /** 对话面板是否允许发送消息（与画布视图 composerEnabled 同源）。 */
  composerEnabled?: boolean;
  classicWorkbench?: boolean;
  onOpenSession?: (sessionId: string) => void;
  /** 全屏浮层打开时由外层置 false，避免 office tab 与全屏同时挂载两份对话流。 */
  chatEnabled?: boolean;
}

/** 3D 视图对话面板布局配置：与画布视图共用 useTeamChatDock，独立持久化存储。 */
const CHAT_DOCK_OPTIONS: TeamChatDockOptions = {
  storagePrefix: 'teamV2.office3d',
  dockMinWidth: 1120,
  defaultWidth: 400,
  minWidth: 340,
  maxWidth: 560,
  minMainWidth: 600,
  overlayGap: 12,
};

const EMPTY_MEMBER_SESSIONS: readonly StudioMemberSession[] = [];

export function OfficeThreeCanvas({
  selectedAgentId,
  runtimeStatus,
  selectedSessionTitle,
  onSelectAgent,
  studioState,
  fullscreen = false,
  receptionSessionId = null,
  composerEnabled = false,
  classicWorkbench = false,
  onOpenSession,
  chatEnabled = true,
}: OfficeThreeCanvasProps) {
  const pageActive = usePageActivation();
  const {
    officeAgents: rawOfficeAgents,
    metricCards,
    topSummary,
    footerStats,
    activityStats,
    taskLanes,
    sessions,
  } = useTeamRuntimeReferenceViewData();
  const officeAgents = useOfficeLayerBinding(rawOfficeAgents);
  const layerNodes = useLayerStore((state) => state.nodes);
  const layerNodeList = useMemo(() => Array.from(layerNodes.values()), [layerNodes]);
  const handoffs = useHandoffStore((state) => state.handoffs);
  // 团队编制（根会话 metadata.teamDefinition.memberSlots）：AI 创建的角色与名称。
  const rosterSlots = useMemo(
    () => parseTeamRosterSlots(sessions, receptionSessionId),
    [sessions, receptionSessionId],
  );
  /** 对话面板上报的各角色实例消息（最新对话 / 流式状态）。 */
  const [layerMessages, setLayerMessages] = useState<readonly LayerMessages[]>([]);
  const pendingLayerMessagesRef = useRef<readonly LayerMessages[] | null>(null);
  const layerMessagesFrameRef = useRef<number | null>(null);
  const handleLayerMessagesChange = useCallback((layers: LayerMessages[]) => {
    // 流式输出可能按 token 连续上报：按帧合并到最新一份快照，再以过渡更新提交，
    // 避免同一帧内多次重建 3D 成员 / 会话数据，同时保证点击与 3D 渲染帧优先。
    pendingLayerMessagesRef.current = layers;
    if (layerMessagesFrameRef.current != null) return;
    layerMessagesFrameRef.current = window.requestAnimationFrame(() => {
      layerMessagesFrameRef.current = null;
      const next = pendingLayerMessagesRef.current;
      pendingLayerMessagesRef.current = null;
      if (!next) return;
      startTransition(() => {
        setLayerMessages(next);
      });
    });
  }, []);
  useEffect(
    () => () => {
      if (layerMessagesFrameRef.current != null) {
        window.cancelAnimationFrame(layerMessagesFrameRef.current);
        layerMessagesFrameRef.current = null;
      }
      pendingLayerMessagesRef.current = null;
    },
    [],
  );
  // 主对话收到会话树消息 / 流式更新后，通知同 session 的只读嵌入视图（成员对话面板）
  // 按节流节奏刷新快照，避免成员面板再单独开一份定时轮询。
  useEffect(() => {
    for (const entry of layerMessages) {
      for (const sessionId of entry.sessionIds) {
        notifySessionExternalActivity(sessionId);
      }
    }
  }, [layerMessages]);

  const effectiveRuntimeStatus = resolveOfficeRuntimeStatus({
    runtimeStatus,
    statusLabel: topSummary.status,
  });
  const runtimeLabel = formatOfficeRuntimeStatus(effectiveRuntimeStatus);

  // 应用主题切换（data-theme / data-mode）时重建成员强调色与场景贴图数据：
  // 部门主色由 CSS 变量解析而来，换主题后需要重新读取。
  const [themeRevision, setThemeRevision] = useState(0);
  useEffect(() => subscribeStudioSceneTheme(() => setThemeRevision((v) => v + 1)), []);

  // 成员基础结构（编制 + 层级节点 + 角色绑定）：不依赖流式 layerMessages，
  // 逐 token 更新期间保持引用稳定，仅状态 / 座位变化时才重建。
  const baseStudioAgents = useMemo(
    () =>
      buildStudioAgents({
        officeAgents,
        layerNodes: layerNodeList,
        rosterSlots,
        runtimeStatus,
        topSummaryStatus: topSummary.status,
      }),
    [officeAgents, layerNodeList, rosterSlots, runtimeStatus, topSummary.status, themeRevision],
  );
  // 成员列表：在基础结构上只应用最新对话 / 流式状态（未变化成员保持原对象引用）。
  // 控制器内部按内容差异处理：数据未变直接跳过，仅动作 / 对话变化时原地更新标签文本。
  const studioAgents = useMemo(
    () => applyStudioAgentLatestMessages(baseStudioAgents, layerNodeList, layerMessages),
    [baseStudioAgents, layerNodeList, layerMessages],
  );
  // 角色绑定成员（4 个核心角色槽位）→ 所属部门：编制模式下用于把父级角色选中映射到部门成员。
  const externalDepartmentById = useMemo(() => {
    const map = new Map<string, StudioDepartmentId>();
    officeAgents.forEach((agent, index) => {
      if (!agent.id || map.has(agent.id)) return;
      map.set(agent.id, resolveDepartmentFromRole(agent.role, index));
    });
    return map;
  }, [officeAgents]);
  const sceneTextures = useMemo(
    () =>
      buildStudioSceneTextures({
        topSummary,
        metricCards,
        footerStats,
        activityStats,
        agents: baseStudioAgents,
        taskLanes,
        runtimeStatus,
        selectedSessionTitle,
      }),
    [
      topSummary,
      metricCards,
      footerStats,
      activityStats,
      baseStudioAgents,
      taskLanes,
      runtimeStatus,
      selectedSessionTitle,
    ],
  );

  // 活跃会话：团队名称筛选器与右侧「会话实时渲染」面板的数据源。
  const [liveSessionId, setLiveSessionId] = useState<string | null>(null);
  const [livePanelOpen, setLivePanelOpen] = useState(false);
  const [memberPanelCollapsed, setMemberPanelCollapsed] = useState(false);
  const liveSessions = useMemo(
    () =>
      buildLiveSessions({
        layerNodes: layerNodeList,
        layerMessages,
        agents: baseStudioAgents,
      }),
    [layerNodeList, layerMessages, baseStudioAgents],
  );
  const liveSession = useMemo(
    () =>
      liveSessionId
        ? (liveSessions.find((session) => session.sessionId === liveSessionId) ?? null)
        : null,
    [liveSessions, liveSessionId],
  );
  const handleSelectLiveSession = useCallback((sessionId: string) => {
    setLiveSessionId(sessionId);
    setLivePanelOpen(true);
  }, []);
  const handleCloseLivePanel = useCallback(() => setLivePanelOpen(false), []);

  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const tagsRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<StudioController | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const onSelectAgentRef = useRef(onSelectAgent);
  const studioAgentsRef = useRef(studioAgents);
  const externalDepartmentRef = useRef(externalDepartmentById);
  /** 上一次看到的 handoff 状态快照：只在状态跃迁时触发跨层级交互动画。 */
  const handoffStateRef = useRef<Map<string, string> | null>(null);
  const sourceTokenRef = useRef({});
  /** 层级节点扩展成员（非角色绑定）的局部选中：不回写父级 selectedAgentId。 */
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  // 父级选中优先匹配场景成员；编制模式下父级选中的是角色绑定槽位，映射到该部门首位成员。
  const parentSelectedMemberId = useMemo(() => {
    const parent = selectedAgentId || '';
    if (!parent) return '';
    if (studioAgents.some((agent) => agent.id === parent)) return parent;
    const department = externalDepartmentById.get(parent);
    if (!department) return '';
    return studioAgents.find((agent) => agent.department === department)?.id ?? '';
  }, [selectedAgentId, studioAgents, externalDepartmentById]);
  const effectiveSelectedId = internalSelectedId ?? parentSelectedMemberId;
  const selectedAgent = studioAgents.find((agent) => agent.id === effectiveSelectedId) ?? null;
  const selectedMemberId = selectedAgent?.id ?? '';
  const selectedMemberName = selectedAgent?.name ?? '';
  const selectedMemberBaseName = selectedAgent?.baseName ?? selectedMemberName;
  const selectedMemberSessionId = selectedAgent?.sessionId ?? '';
  const selectedMemberDepartment = selectedAgent?.department ?? null;
  // 成员对话面板只需要会话元数据：先用层级节点匹配（流式更新期间保持引用稳定，
  // 不随 layerMessages 重建）；未命中时再用 layerMessages 兜底发现会话。
  // 消息正文由面板内的只读 TeamConversationView 按需加载，避免在 3D 视图层复制整份消息。
  const memberNodeSessions = useMemo(() => {
    if (!selectedMemberId) return EMPTY_MEMBER_SESSIONS;
    return buildMemberSessions({
      agent: {
        id: selectedMemberId,
        name: selectedMemberName,
        baseName: selectedMemberBaseName,
        sessionId: selectedMemberSessionId,
        department: selectedMemberDepartment,
      },
      layerNodes: layerNodeList,
    });
  }, [
    selectedMemberId,
    selectedMemberName,
    selectedMemberBaseName,
    selectedMemberSessionId,
    selectedMemberDepartment,
    layerNodeList,
  ]);
  const memberSessions = useMemo(() => {
    if (memberNodeSessions.length > 0) return memberNodeSessions;
    if (!selectedMemberId) return EMPTY_MEMBER_SESSIONS;
    return buildMemberSessions({
      agent: {
        id: selectedMemberId,
        name: selectedMemberName,
        baseName: selectedMemberBaseName,
        sessionId: selectedMemberSessionId,
        department: selectedMemberDepartment,
      },
      layerNodes: [],
      layerMessages,
    });
  }, [
    memberNodeSessions,
    selectedMemberId,
    selectedMemberName,
    selectedMemberBaseName,
    selectedMemberSessionId,
    selectedMemberDepartment,
    layerMessages,
  ]);
  // 切换查看成员时恢复展开态，并收起右侧「会话实时渲染」面板，避免两块面板信息重复。
  useEffect(() => {
    setMemberPanelCollapsed(false);
    if (selectedMemberId) setLivePanelOpen(false);
  }, [selectedMemberId]);
  const handleToggleMemberPanel = useCallback(() => {
    setMemberPanelCollapsed((collapsed) => !collapsed);
  }, []);
  const handleMemberPanelLayoutChange = useCallback(() => {
    controllerRef.current?.invalidateLayout();
  }, []);

  const [localStudioState] = useState<StudioSharedState>(createStudioSharedState);
  const sharedState = studioState ?? localStudioState;
  const [initialQuery] = useState(() =>
    parseStudioQuery(typeof window === 'undefined' ? '' : window.location.search),
  );
  const [initialParams] = useState<StudioParams>(() => sharedState.getParams());
  const [params, setParamsState] = useState<StudioParams>(initialParams);
  const [comparing, setComparingState] = useState(false);
  const [preset, setPreset] = useState<StudioCameraPreset>('overview');
  const [perf, setPerf] = useState<StudioPerfStats | null>(null);
  const [caps, setCaps] = useState<StudioCapabilities | null>(null);
  const [fallback, setFallback] = useState<StudioFallbackState | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [rosterOpen, setRosterOpen] = useState(!initialQuery.panelsHidden);
  const [labOpen, setLabOpen] = useState(
    !initialQuery.panelsHidden && initialQuery.initialTab != null,
  );
  const [labTab, setLabTab] = useState<StudioLabTab>(initialQuery.initialTab ?? 'effects');
  // 渲染实验室未打开时无需把每 0.5s 的 perf 回调写入 React state，避免整棵 3D 视图周期性重渲染。
  const labOpenRef = useRef(labOpen);
  labOpenRef.current = labOpen;
  const [focusGroup, setFocusGroup] = useState<string | null>(null);
  const [techOpen, setTechOpen] = useState(initialQuery.techOpen);
  const [debugMode, setDebugMode] = useState(initialQuery.debug);
  const chatDock = useTeamChatDock<HTMLDivElement>(CHAT_DOCK_OPTIONS);
  const chatAvailable = Boolean(receptionSessionId) && chatEnabled;
  // 窄屏浮层布局下主对话打开时，成员面板默认收起为窄轨（保留选中，可手动展开），
  // 避免两块面板并排占满 3D 场景。
  const overlayChatOpen = !chatDock.docked && chatDock.visible;
  useEffect(() => {
    if (overlayChatOpen) setMemberPanelCollapsed(true);
  }, [overlayChatOpen, selectedMemberId]);

  useEffect(() => {
    onSelectAgentRef.current = onSelectAgent;
  }, [onSelectAgent]);

  useEffect(() => {
    studioAgentsRef.current = studioAgents;
  }, [studioAgents]);

  useEffect(() => {
    externalDepartmentRef.current = externalDepartmentById;
  }, [externalDepartmentById]);

  // 父级选中变化（角色芯片 / 外部 API）优先于 3D 内的扩展成员局部选中。
  useEffect(() => {
    setInternalSelectedId(null);
  }, [selectedAgentId]);

  // 局部选中的成员被移出部门（会话结束 / 层级节点移除）时清理选中。
  useEffect(() => {
    if (internalSelectedId && !studioAgents.some((agent) => agent.id === internalSelectedId)) {
      setInternalSelectedId(null);
    }
  }, [studioAgents, internalSelectedId]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2200);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current);
    },
    [],
  );

  // 控制器只创建一次：首帧的 agents / textures / params / selected 通过闭包传入，
  // 后续更新由下面的同步 effect 推送。
  useEffect(() => {
    const root = rootRef.current;
    const viewport = viewportRef.current;
    const tagsRoot = tagsRef.current;
    if (!root || !viewport || !tagsRoot) return undefined;
    const token = sourceTokenRef.current;
    // 全局 API 传入的 id 可能是角色绑定槽位（编制模式下不在场景成员里）→ 映射到所属部门首位成员。
    const resolveSceneAgentId = (id: string | null): string | null => {
      if (!id) return null;
      const agentsNow = studioAgentsRef.current;
      if (agentsNow.some((agent) => agent.id === id)) return id;
      const department = externalDepartmentRef.current.get(id);
      if (!department) return null;
      return agentsNow.find((agent) => agent.department === department)?.id ?? null;
    };
    const dispatchStudioChange = (
      next: StudioParams,
      source: Exclude<StudioParamsChangeReason, 'init' | 'sync'>,
      keys: string[],
    ): void => {
      if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
      window.dispatchEvent(
        new CustomEvent('teamstudio:change', {
          detail: {
            source,
            keys,
            params: next,
            passStates: controllerRef.current?.getPasses() ?? [],
          },
        }),
      );
    };
    const controller = createStudioController({
      root,
      viewport,
      tagsRoot,
      layoutRoot: root.parentElement ?? root,
      agents: studioAgents,
      textures: sceneTextures,
      selectedAgentId: selectedAgentId || null,
      params: initialParams,
      pageActive,
      callbacks: {
        onSelectAgent: (id) => {
          const picked = id ? studioAgentsRef.current.find((agent) => agent.id === id) : undefined;
          // 层级节点扩展成员只在 3D 视图内选中，避免把父级角色绑定选中覆盖成未知 id。
          if (picked && picked.external === false) {
            setInternalSelectedId(id);
            return;
          }
          setInternalSelectedId(null);
          onSelectAgentRef.current(id);
        },
        onCameraPresetChange: (next) => {
          // 视角切换只更新相机 Dock 高亮：用过渡更新，避免切换瞬间整棵 3D 视图同步重渲染卡帧。
          startTransition(() => setPreset(next));
        },
        onCameraChange: (camera) => sharedState.setCamera(camera, token),
        onParamsChange: (next, meta) => {
          setParamsState(next);
          sharedState.setParams(next, token);
          // init 只同步初始值；sync 来自共享状态回放（另一实例已派发过事件）；
          // 其余来源按 Demo 契约派发 teamstudio:change（keys 仅含本次变更键）。
          if (meta.reason === 'init' || meta.reason === 'sync') return;
          if (meta.keys.length === 0 && meta.reason !== 'api') return;
          dispatchStudioChange(next, meta.reason, meta.keys);
        },
        onComparingChange: (on) => setComparingState(on),
        onPerf: (stats) => {
          if (labOpenRef.current) setPerf(stats);
        },
        onFallback: (next) => setFallback(next),
        onToast: (message) => showToast(message),
      },
    });
    controllerRef.current = controller;
    setCaps(controller.getCapabilities());
    const initialCamera = sharedState.getCamera();
    if (initialCamera) controller.restoreCameraSnapshot(initialCamera);
    const unsubscribeParams = sharedState.subscribeParams((next, source) => {
      if (source === token) return;
      setParamsState(next);
      controller.setParams(next, 'sync');
    });
    const unsubscribeCamera = sharedState.subscribeCamera((camera, source) => {
      if (source === token || !camera) return;
      controller.restoreCameraSnapshot(camera);
    });
    const api: TeamStudioGlobalApi = {
      setParams: (partial) => controller.setParams(partial),
      getParams: () => controller.getParams(),
      getCapabilities: () => controller.getCapabilities(),
      getState: () => controller.getState(),
      getPasses: () => controller.getPasses(),
      getAgents: () => controller.getState().agents,
      selectAgent: (id, opts) =>
        controller.setSelected(resolveSceneAgentId(id), {
          focus: Boolean(opts?.focus),
          silent: false,
        }),
      focusAgent: (id) => {
        const target = resolveSceneAgentId(id);
        return target ? controller.focusAgent(target) : false;
      },
      clearSelection: () => controller.setSelected(null),
      setCameraPreset: (name) => controller.setCameraPreset(name),
      setCamera: (view) => controller.setCamera(view),
      resetCamera: (opts) => controller.resetCamera(Boolean(opts?.immediate)),
      setAutoOrbit: (on) => controller.setAutoOrbit(on),
      setQuality: (q) => controller.setQuality(q),
      setComparing: (on) => controller.setComparing(on),
      screenshot: () => controller.screenshot(),
      togglePanel: (which, visible) => {
        if (which === 'roster') {
          setRosterOpen((current) => (visible == null ? !current : visible));
        } else {
          setLabOpen((current) => (visible == null ? !current : visible));
        }
      },
      switchTab: (name) => {
        setDebugMode(true);
        setLabTab(name);
        setLabOpen(true);
        setFocusGroup(null);
      },
      openTech: () => setTechOpen(true),
      closeTech: () => setTechOpen(false),
      resetParams: () => controller.resetParams(),
      resetAll: () => {
        controller.setParams(createDefaultStudioParams(), 'reset');
        controller.resetCamera(false);
        controller.setComparing(false);
      },
    };
    const unregisterApi = registerTeamStudioApi(api);
    const width = root.clientWidth;
    if (width > 0 && width < 760) setRosterOpen(false);
    return () => {
      unregisterApi();
      unsubscribeParams();
      unsubscribeCamera();
      controller.destroy();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setAgents(studioAgents);
  }, [studioAgents]);

  // 跨层级交互（handoff）状态变化 → 触发 3D 交互动画（数据包飞行 / 光环 / 成员转头 / 部门标签脉冲）。
  useEffect(() => {
    const nextStates = new Map<string, string>();
    for (const [id, handoff] of handoffs) nextStates.set(id, handoff.state);
    const prev = handoffStateRef.current;
    handoffStateRef.current = nextStates;
    // 首次挂载只记录已有交接，不回放历史动画。
    if (!prev) return;
    const controller = controllerRef.current;
    if (!controller) return;
    const activeStates = new Set(['pending', 'claimed', 'running']);
    for (const [id, handoff] of handoffs) {
      const before = prev.get(id);
      if (before === handoff.state) continue;
      if (activeStates.has(handoff.state)) {
        if (before != null && activeStates.has(before)) continue;
        controller.triggerHandoff({
          fromLayer: handoff.fromRoleLayer,
          toLayer: handoff.toRoleLayer,
          kind: 'dispatch',
        });
      } else if (handoff.state === 'completed') {
        controller.triggerHandoff({
          fromLayer: handoff.toRoleLayer,
          toLayer: handoff.fromRoleLayer,
          kind: 'return',
          tone: '#35c28f',
        });
      } else if (handoff.state === 'failed') {
        controller.triggerHandoff({
          fromLayer: handoff.toRoleLayer,
          toLayer: handoff.fromRoleLayer,
          kind: 'return',
          tone: '#e85a6a',
        });
      }
    }
  }, [handoffs]);

  useEffect(() => {
    controllerRef.current?.setSelected(effectiveSelectedId || null, { silent: true });
  }, [effectiveSelectedId]);

  // ?selected=<agentId> / ?selected=none 调试参数：等父级默认选择兜底 effect 之后再覆盖。
  useEffect(() => {
    const selected = initialQuery.selected;
    if (!selected) return undefined;
    const timer = window.setTimeout(() => {
      onSelectAgentRef.current(selected === 'none' ? '' : selected);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const lastTexturesSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    // 内容签名未变时跳过 controller.setTextures（避免无意义的 React effect / 纹理比对）。
    const signature = JSON.stringify(sceneTextures);
    if (lastTexturesSignatureRef.current === null) {
      lastTexturesSignatureRef.current = signature;
      return;
    }
    if (lastTexturesSignatureRef.current === signature) return;
    lastTexturesSignatureRef.current = signature;
    controllerRef.current?.setTextures(sceneTextures);
  }, [sceneTextures]);

  // 名册 / 渲染实验室 / 主对话 / 成员面板 / 实时面板开合或尺寸变化后重新测量标签避让区域：
  // 控制器不再按时间周期轮询 getBoundingClientRect；延迟 360ms 的一次用于覆盖面板过渡动画结束后的最终位置。
  useEffect(() => {
    controllerRef.current?.invalidateLayout();
    const timer = window.setTimeout(() => controllerRef.current?.invalidateLayout(), 360);
    return () => window.clearTimeout(timer);
  }, [
    rosterOpen,
    labOpen,
    labTab,
    debugMode,
    livePanelOpen,
    chatDock.visible,
    chatDock.effectiveWidth,
    selectedMemberId,
    memberPanelCollapsed,
  ]);

  // CachedRouteOutlet 不卸载缓存页：页面失活时停掉渲染循环并屏蔽快捷键。
  useEffect(() => {
    controllerRef.current?.setPageActive(pageActive);
  }, [pageActive]);

  useEffect(() => {
    if (!comparing) return undefined;
    const endCompare = (): void => {
      controllerRef.current?.setComparing(false);
    };
    window.addEventListener('pointerup', endCompare);
    window.addEventListener('blur', endCompare);
    return () => {
      window.removeEventListener('pointerup', endCompare);
      window.removeEventListener('blur', endCompare);
    };
  }, [comparing]);

  const handleRosterSelect = useCallback((id: string) => {
    controllerRef.current?.setSelected(id, { focus: true });
  }, []);

  const handleHover = useCallback((id: string | null) => {
    controllerRef.current?.setHovered(id);
  }, []);

  const handleFocusSelected = useCallback(() => {
    if (effectiveSelectedId) controllerRef.current?.focusAgent(effectiveSelectedId);
  }, [effectiveSelectedId]);

  const handleClearSelection = useCallback(() => {
    controllerRef.current?.setSelected(null);
  }, []);

  // office tab 内按 ESC：先关闭协作指南抽屉，否则取消选中（全屏时 ESC 归外层退出全屏）。
  useEffect(() => {
    if (fullscreen || !pageActive || (!effectiveSelectedId && !techOpen)) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(target?.isContentEditable)
      ) {
        return;
      }
      if (techOpen) {
        setTechOpen(false);
        event.preventDefault();
        return;
      }
      handleClearSelection();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen, pageActive, effectiveSelectedId, techOpen, handleClearSelection]);

  const handleSetParams = useCallback((partial: Partial<StudioParams>) => {
    controllerRef.current?.setParams(partial, 'ui');
  }, []);

  const handleResetParams = useCallback(() => {
    controllerRef.current?.resetParams();
    showToast('后处理参数已重置为默认值');
  }, [showToast]);

  const handleResetCamera = useCallback(() => {
    controllerRef.current?.resetCamera(false);
  }, []);

  const handlePreset = useCallback((name: Parameters<StudioController['setCameraPreset']>[0]) => {
    controllerRef.current?.setCameraPreset(name);
  }, []);

  const handleToggleAutoOrbit = useCallback(() => {
    controllerRef.current?.setParams({ autoOrbit: !params.autoOrbit });
  }, [params.autoOrbit]);

  const handleCompareStart = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch (_err) {
      /* ignore */
    }
    controllerRef.current?.setComparing(true);
  }, []);

  const handleCompareEnd = useCallback(() => {
    controllerRef.current?.setComparing(false);
  }, []);

  const handleScreenshot = useCallback(() => {
    controllerRef.current?.screenshot();
  }, []);

  const handleToggleRoster = useCallback(() => {
    const next = !rosterOpen;
    if (next && (rootRef.current?.clientWidth ?? Number.MAX_SAFE_INTEGER) < 640) setLabOpen(false);
    setRosterOpen(next);
  }, [rosterOpen]);

  const handleToggleLab = useCallback(() => {
    const next = !labOpen;
    if (next) {
      if ((rootRef.current?.clientWidth ?? Number.MAX_SAFE_INTEGER) < 640) setRosterOpen(false);
      // 浮层模式下对话面板与渲染实验室都在右侧，打开实验室时先收起对话避免重叠。
      if (chatDock.visible && !chatDock.docked) chatDock.close();
    }
    setLabOpen(next);
  }, [labOpen, chatDock.visible, chatDock.docked, chatDock.close]);

  const handleToggleChat = useCallback(() => {
    const willOpen = !chatDock.visible;
    if (willOpen && !chatDock.docked) setLabOpen(false);
    chatDock.toggle();
  }, [chatDock.visible, chatDock.docked, chatDock.toggle]);

  const handleToggleTech = useCallback(() => {
    setTechOpen((open) => !open);
  }, []);

  const handleCloseTech = useCallback(() => setTechOpen(false), []);

  const handleGuideSelectAgent = useCallback((id: string) => {
    setTechOpen(false);
    controllerRef.current?.setSelected(id, { focus: true });
  }, []);

  const handleLabTab = useCallback((next: StudioLabTab) => {
    setLabTab(next);
    setFocusGroup(null);
  }, []);

  const handleFocusGroup = useCallback((group: string) => {
    setFocusGroup(group);
    setLabTab('fbo');
  }, []);

  const workingCount = studioAgents.filter((agent) => agent.status === 'working').length;
  const title = selectedSessionTitle?.trim() || topSummary.title?.trim() || '团队 3D 视图';

  return (
    <div
      ref={chatDock.containerRef}
      className="team-studio"
      data-chat-layout={chatDock.docked ? 'docked' : 'overlay'}
      data-chat-open={chatAvailable && chatDock.visible ? 'true' : 'false'}
      style={{ '--team-chat-width': `${chatDock.effectiveWidth}px` } as CSSProperties}
    >
      <div ref={rootRef} className={`team-studio__scene${labOpen ? ' has-lab-open' : ''}`}>
        <div ref={viewportRef} className="team-studio__viewport" />
        <div ref={tagsRef} className="team-studio__tags" aria-label="场景成员标签" />

        <StudioTopStrip
          title={title}
          runtimeLabel={runtimeLabel}
          runtimeStatus={effectiveRuntimeStatus}
          workingCount={workingCount}
          rosterOpen={rosterOpen}
          labOpen={labOpen}
          debugMode={debugMode}
          techOpen={techOpen}
          chatAvailable={chatAvailable}
          chatOpen={chatDock.visible}
          liveSessions={liveSessions}
          liveSessionId={livePanelOpen ? liveSessionId : null}
          livePanelOpen={livePanelOpen && Boolean(liveSession)}
          onSelectLiveSession={handleSelectLiveSession}
          onToggleRoster={handleToggleRoster}
          onToggleLab={handleToggleLab}
          onToggleChat={handleToggleChat}
          onToggleTech={handleToggleTech}
          onScreenshot={handleScreenshot}
        />

        <StudioRosterPanel
          agents={studioAgents}
          selectedAgentId={effectiveSelectedId}
          open={rosterOpen}
          onSelect={handleRosterSelect}
          onHover={handleHover}
        />

        <StudioRenderPanel
          open={labOpen}
          tab={labTab}
          focusGroup={focusGroup}
          params={params}
          comparing={comparing}
          perf={perf}
          caps={caps}
          debug={debugMode}
          onTabChange={handleLabTab}
          onFocusGroup={handleFocusGroup}
          onSetParams={handleSetParams}
          onResetParams={handleResetParams}
          onResetCamera={handleResetCamera}
        />

        <StudioSelectionCard
          agent={selectedAgent}
          onFocus={handleFocusSelected}
          onClear={handleClearSelection}
        />

        <StudioLiveSessionPanel
          session={livePanelOpen ? liveSession : null}
          onClose={handleCloseLivePanel}
        />

        <StudioCameraDock
          preset={preset}
          autoOrbit={params.autoOrbit}
          comparing={comparing}
          onPreset={handlePreset}
          onToggleAutoOrbit={handleToggleAutoOrbit}
          onCompareStart={handleCompareStart}
          onCompareEnd={handleCompareEnd}
          onReset={handleResetCamera}
        />

        <div className="ts-hints" aria-hidden="true">
          <span>
            <b>拖拽</b> 旋转
          </span>
          <span>
            <b>右键 / Shift</b> 平移
          </span>
          <span>
            <b>滚轮</b> 缩放
          </span>
          <span>
            <b>双击</b> 聚焦 / 复位
          </span>
          <span>
            <b>1–9</b> 选择成员
          </span>
        </div>

        <div className={`ts-raw${comparing ? ' is-visible' : ''}`} aria-hidden={!comparing}>
          RAW · 后处理已旁路
        </div>
        <div className={`ts-toast${toast ? ' is-visible' : ''}`} role="status" aria-live="polite">
          {toast ?? ''}
        </div>
      </div>

      {chatAvailable && selectedAgent ? (
        <StudioMemberConversationPanel
          key={selectedAgent.id}
          agent={selectedAgent}
          sessions={memberSessions}
          collapsed={memberPanelCollapsed}
          onToggleCollapse={handleToggleMemberPanel}
          onLayoutChange={handleMemberPanelLayoutChange}
          onClose={handleClearSelection}
        />
      ) : null}

      {chatAvailable ? (
        <TeamChatDock
          dock={chatDock}
          sessionId={receptionSessionId}
          ariaLabel="3D 视图对话"
          composerEnabled={composerEnabled}
          classicWorkbench={classicWorkbench}
          onOpenSession={onOpenSession}
          onLayerMessagesChange={handleLayerMessagesChange}
        />
      ) : null}

      <StudioTechDrawer
        open={techOpen}
        onClose={handleCloseTech}
        agents={studioAgents}
        teamTitle={title}
        runtimeLabel={runtimeLabel}
        onSelectAgent={handleGuideSelectAgent}
      />

      {fallback ? <StudioFallback fallback={fallback} /> : null}
    </div>
  );
}
