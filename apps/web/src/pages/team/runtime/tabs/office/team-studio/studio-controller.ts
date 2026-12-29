/**
 * team-studio · 控制器（非 React 层）
 *
 * 负责：WebGL 1 上下文获取、渲染循环、指针 / 键盘输入、DOM 投影标签、
 * 上下文丢失恢复、多实例激活栈（office tab 与全屏视图同时挂载时仅最新实例
 * 运行渲染循环），以及对外暴露参数 / 相机 / 截图等命令式接口。
 */

import type {
  StudioAgent,
  StudioCameraPreset,
  StudioCameraSnapshot,
  StudioCapabilities,
  StudioDepartmentId,
  StudioDepartmentTag,
  StudioHandoffTrigger,
  StudioParams,
  StudioPassInfo,
  StudioPerfStats,
  StudioQualityKey,
  StudioSceneTextures,
  StudioStateSnapshot,
} from './types.js';
import {
  STUDIO_QUALITY,
  buildStudioPassInfos,
  createDefaultStudioParams,
  normalizeStudioParam,
  parseStudioQuery,
  prefersReducedMotion,
} from './params.js';
import { CAMERA_PRESETS, type CameraPresetName, type StudioCameraViewInput } from './camera.js';
import {
  CORE_BOARD,
  DEPT_TAG_HEIGHT,
  STATUS_META,
  buildStudioDepartmentTags,
  getSeatLayout,
  resolveLayerDepartment,
} from './studio-data.js';
import { createStudioRenderer, type StudioRenderer } from './renderer.js';
import {
  resolveStudioSceneTheme,
  subscribeStudioSceneTheme,
  type StudioSceneTheme,
} from './scene-theme.js';

export interface StudioFallbackState {
  title: string;
  message: string;
  loading: boolean;
}

export type StudioParamsChangeReason = 'init' | 'api' | 'ui' | 'reset' | 'keyboard' | 'sync';

export interface StudioParamsChangeMeta {
  reason: StudioParamsChangeReason;
  /** 本次实际发生变化的参数键（init / 无变化时为空数组）。 */
  keys: Array<keyof StudioParams>;
}

export interface StudioControllerCallbacks {
  onSelectAgent: (id: string) => void;
  onCameraPresetChange: (preset: StudioCameraPreset) => void;
  onCameraChange?: (camera: StudioCameraSnapshot) => void;
  onParamsChange: (params: StudioParams, meta: StudioParamsChangeMeta) => void;
  onComparingChange: (comparing: boolean) => void;
  onPerf: (stats: StudioPerfStats) => void;
  onFallback: (fallback: StudioFallbackState | null) => void;
  onToast: (message: string) => void;
}

export interface StudioControllerOptions {
  root: HTMLElement;
  viewport: HTMLElement;
  tagsRoot: HTMLElement;
  /** 包含 3D 场景与右侧主对话 / 成员面板 / 实时面板的外层容器（用于标签避让测量）。 */
  layoutRoot?: HTMLElement;
  agents: StudioAgent[];
  textures: StudioSceneTextures;
  selectedAgentId: string | null;
  params?: Partial<StudioParams>;
  forceSdr?: boolean;
  /** 页面激活态（CachedRouteOutlet 缓存页为 false 时暂停渲染循环与快捷键）。 */
  pageActive?: boolean;
  callbacks: StudioControllerCallbacks;
}

export interface StudioController {
  setAgents(agents: StudioAgent[]): void;
  setTextures(textures: StudioSceneTextures): void;
  setSelected(id: string | null, opts?: { focus?: boolean; silent?: boolean }): void;
  setHovered(id: string | null): void;
  /** 面板开合 / 内容变化后使标签布局测量缓存失效（下一次 updateTags 重新测量一次）。 */
  invalidateLayout(): void;
  setParams(partial: Partial<StudioParams>, reason?: StudioParamsChangeReason): StudioParams;
  getParams(): StudioParams;
  resetParams(): StudioParams;
  setComparing(on: boolean): boolean;
  /** 触发一次跨层级交互动画（数据包飞行 / 光环 / 部门标签脉冲）。 */
  triggerHandoff(trigger: StudioHandoffTrigger): void;
  setCameraPreset(name: CameraPresetName): boolean;
  focusAgent(id: string): boolean;
  resetCamera(immediate?: boolean): void;
  setCamera(view: StudioCameraViewInput): boolean;
  restoreCameraSnapshot(snapshot: StudioCameraSnapshot): boolean;
  setAutoOrbit(on: boolean): boolean;
  setQuality(q: StudioQualityKey): StudioQualityKey;
  screenshot(): void;
  getState(): StudioStateSnapshot;
  getPasses(): StudioPassInfo[];
  getCapabilities(): StudioCapabilities | null;
  setActive(active: boolean): void;
  setPageActive(active: boolean): void;
  destroy(): void;
}

const activeStack: StudioController[] = [];

function syncActiveStack(): void {
  const top = activeStack[activeStack.length - 1];
  for (const controller of activeStack) {
    controller.setActive(controller === top);
  }
}

/** 成员数据是否完全一致（轮询 / 无意义刷新时跳过渲染器与标签更新，避免标签闪动）。 */
function sameAgentData(current: StudioAgent[], next: StudioAgent[]): boolean {
  if (current === next) return true;
  if (current.length !== next.length) return false;
  for (let i = 0; i < current.length; i++) {
    const a = current[i]!;
    const b = next[i]!;
    if (
      a.id !== b.id ||
      a.sessionId !== b.sessionId ||
      a.department !== b.department ||
      a.departmentLabel !== b.departmentLabel ||
      a.departmentShort !== b.departmentShort ||
      a.departmentColor !== b.departmentColor ||
      a.departmentAccentHex !== b.departmentAccentHex ||
      a.seat !== b.seat ||
      a.name !== b.name ||
      a.baseName !== b.baseName ||
      a.role !== b.role ||
      a.task !== b.task ||
      a.note !== b.note ||
      a.extraNote !== b.extraNote ||
      a.status !== b.status ||
      a.statusLabel !== b.statusLabel ||
      a.action !== b.action ||
      a.latestMessage !== b.latestMessage ||
      a.latestMessageId !== b.latestMessageId ||
      a.latestMessageStreaming !== b.latestMessageStreaming ||
      a.pose !== b.pose ||
      a.holdSeat !== b.holdSeat ||
      a.progress !== b.progress ||
      a.accent !== b.accent ||
      a.accentHex !== b.accentHex ||
      a.accentSoft !== b.accentSoft ||
      a.crown !== b.crown ||
      a.phase !== b.phase ||
      a.speed !== b.speed ||
      a.styleIndex !== b.styleIndex ||
      a.external !== b.external
    ) {
      return false;
    }
  }
  return true;
}

/** 标签静态结构签名：成员集合 / 顺序 / 姓名 / 角色 / 部门 / 强调色变化时才重建标签 DOM。 */
function tagStructureKey(agents: StudioAgent[]): string {
  return agents
    .map((a) => `${a.id}|${a.seat}|${a.name}|${a.role}|${a.departmentLabel}|${a.accent}`)
    .join('§');
}

/** 渲染器相关签名：只有座位 / 姿态 / 状态 / 造型 / 配色变化时才需要同步渲染器。 */
function renderAgentsKey(agents: StudioAgent[]): string {
  return agents
    .map(
      (a) =>
        `${a.id}|${a.seat}|${a.status}|${a.pose}|${a.styleIndex}|${a.accentHex}|${a.departmentAccentHex}|${a.crown ? 1 : 0}`,
    )
    .join('§');
}

interface TagPanelRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** 标签布局测量缓存：面板矩形存为相对 root 的坐标，避免每帧 getBoundingClientRect 强制回流。 */
interface TagLayoutCache {
  cssW: number;
  cssH: number;
  panels: TagPanelRect[];
}

/** 仅在 class 实际变化时写入，避免每帧对 DOM 做无效的属性变更。 */
function setClass(el: Element, name: string, on: boolean): void {
  if (el.classList.contains(name) !== on) el.classList.toggle(name, on);
}

export function createStudioController(options: StudioControllerOptions): StudioController {
  const { root, viewport, tagsRoot, callbacks, layoutRoot } = options;
  const panelQueryRoot = layoutRoot ?? root;
  const PANEL_AVOID_SELECTOR =
    '[data-studio-panel], .team-chat-dock, .ts-member-panel, .ts-live-panel';
  const canvas = document.createElement('canvas');
  canvas.className = 'team-studio__canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', '团队 3D 协作空间场景');
  viewport.appendChild(canvas);
  const query = parseStudioQuery(typeof window === 'undefined' ? '' : window.location.search);
  const forceSdr = options.forceSdr ?? query.forceSdr;

  let params: StudioParams = {
    ...createDefaultStudioParams(),
    ...query.partial,
    ...(options.params ?? {}),
  };
  let agents: StudioAgent[] = options.agents.slice();
  let textures: StudioSceneTextures = options.textures;
  let selectedId: string | null = options.selectedAgentId;
  let hoveredId: string | null = null;
  let comparing = false;
  let glLost = false;
  let destroyed = false;
  let stackActive = false;
  let pageActive = options.pageActive !== false;
  let rafId = 0;
  let lastNowSec = 0;
  let lastPerfNotify = 0;
  let lastCameraNotify = 0;
  let lastCameraKey = '';
  let resizeObserver: ResizeObserver | null = null;

  let gl: WebGLRenderingContext | null = null;
  let renderer: StudioRenderer | null = null;
  let sceneTheme: StudioSceneTheme = resolveStudioSceneTheme();
  const applySceneTheme = (next: StudioSceneTheme): void => {
    sceneTheme = next;
    root.style.setProperty('--ts-scene-bg', next.canvasBackground);
    renderer?.setTheme(next);
  };
  applySceneTheme(sceneTheme);
  const unsubscribeTheme = subscribeStudioSceneTheme(applySceneTheme);
  const onWindowResize = (): void => {
    renderer?.resize(false);
    invalidateTagLayout();
  };

  const pulseTimers = new Set<number>();
  const tagEls = new Map<string, HTMLButtonElement>();
  const tagParts = new Map<
    string,
    {
      nameEl: HTMLSpanElement;
      statusEl: HTMLSpanElement;
      actionEl: HTMLSpanElement;
      roleEl: HTMLSpanElement;
      msgEl: HTMLSpanElement;
    }
  >();
  const deptTagEls = new Map<StudioDepartmentId, HTMLDivElement>();
  let deptTags: StudioDepartmentTag[] = [];
  let tagLayoutCache: TagLayoutCache | null = null;
  const tagTransformCache = new Map<string, string>();
  const deptTransformCache = new Map<StudioDepartmentId, string>();

  /**
   * 标签层 / 面板布局只在尺寸或面板开关变化时重测：测量缓存由 invalidateLayout 显式失效，
   * 不再按时间周期轮询 getBoundingClientRect（流式 DOM 更新后读取布局会触发整页强制回流）。
   */
  function measureTagLayout(): TagLayoutCache {
    if (tagLayoutCache) return tagLayoutCache;
    const rootRect = root.getBoundingClientRect();
    const cssW = canvas.clientWidth || 1;
    const cssH = canvas.clientHeight || 1;
    const panels: TagPanelRect[] = [];
    panelQueryRoot.querySelectorAll<HTMLElement>(PANEL_AVOID_SELECTOR).forEach((panel) => {
      if (
        panel.classList.contains('is-hidden') ||
        panel.hasAttribute('hidden') ||
        panel.getAttribute('aria-hidden') === 'true'
      ) {
        return;
      }
      const r = panel.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        panels.push({
          left: r.left - rootRect.left,
          right: r.right - rootRect.left,
          top: r.top - rootRect.top,
          bottom: r.bottom - rootRect.top,
        });
      }
    });
    tagLayoutCache = { cssW, cssH, panels };
    return tagLayoutCache;
  }

  function invalidateTagLayout(): void {
    tagLayoutCache = null;
  }

  /* ── tags layer ────────────────────────────────────────────────────── */

  function rebuildTags(): void {
    tagsRoot.textContent = '';
    tagEls.clear();
    tagParts.clear();
    deptTagEls.clear();
    tagTransformCache.clear();
    deptTransformCache.clear();
    tagLayoutCache = null;
    deptTags = buildStudioDepartmentTags(agents);
    for (const tag of deptTags) {
      const el = document.createElement('div');
      el.className = 'team-studio__dept-tag';
      el.dataset.department = tag.id;
      el.style.setProperty('--dept', tag.color);
      el.setAttribute('aria-hidden', 'true');

      const dot = document.createElement('span');
      dot.className = 'team-studio__dept-dot';
      const name = document.createElement('span');
      name.className = 'team-studio__dept-name';
      name.textContent = tag.label;
      const count = document.createElement('span');
      count.className = 'team-studio__dept-count';
      count.textContent = `${tag.count} 人`;
      el.append(dot, name, count);

      tagsRoot.appendChild(el);
      deptTagEls.set(tag.id, el);
    }
    for (const agent of agents) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'team-studio__tag';
      btn.dataset.agent = agent.id;
      btn.style.setProperty('--status', STATUS_META[agent.status].color);
      btn.classList.toggle('is-working', agent.status === 'working');
      const tagRole = agent.role && agent.role !== agent.name ? agent.role : agent.departmentLabel;
      btn.setAttribute('aria-label', `选择 ${agent.name}，${tagRole}`);

      const row = document.createElement('span');
      row.className = 'team-studio__tag-row';
      const dot = document.createElement('span');
      dot.className = 'team-studio__tag-dot';
      dot.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'team-studio__tag-name';
      name.textContent = agent.name;
      // 工作状态徽标：仅工作态显示，让「工作中」在场景标签上一眼可辨。
      const status = document.createElement('span');
      status.className = 'team-studio__tag-status';
      status.textContent = agent.statusLabel;
      // 实时动作（substate 文案 / 状态文案）常显在姓名右侧。
      const action = document.createElement('span');
      action.className = 'team-studio__tag-action';
      action.textContent = agent.action;
      const role = document.createElement('span');
      role.className = 'team-studio__tag-role';
      role.textContent = tagRole;
      row.append(dot, name, status, action, role);
      // 最新对话：选中 / 悬停时在姓名下方展开一行摘要。
      const msg = document.createElement('span');
      msg.className = 'team-studio__tag-msg';
      msg.textContent = agent.latestMessage
        ? `${agent.latestMessageStreaming ? '正在输入 · ' : ''}${agent.latestMessage}`
        : '';
      btn.append(row, msg);

      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        selectAgent(agent.id, { focus: true, silent: false });
        try {
          canvas.focus({ preventScroll: true });
        } catch (_err) {
          /* ignore */
        }
      });
      btn.addEventListener('mouseenter', () => setHovered(agent.id));
      btn.addEventListener('mouseleave', () => clearHovered(agent.id));
      tagsRoot.appendChild(btn);
      tagEls.set(agent.id, btn);
      tagParts.set(agent.id, {
        nameEl: name,
        statusEl: status,
        actionEl: action,
        roleEl: role,
        msgEl: msg,
      });
      syncTagContent(agent);
    }
  }

  /** 把成员的实时动作 / 最新对话 / 工作状态同步到已存在的标签 DOM（不重建标签）。 */
  function syncTagContent(agent: StudioAgent): void {
    const el = tagEls.get(agent.id);
    const parts = tagParts.get(agent.id);
    if (!el || !parts) return;
    const action = agent.action ?? '';
    const roleText = agent.role && agent.role !== agent.name ? agent.role : agent.departmentLabel;
    const msgLine = agent.latestMessage
      ? `${agent.latestMessageStreaming ? '正在输入 · ' : ''}${agent.latestMessage}`
      : '';
    if (parts.actionEl.textContent !== action) parts.actionEl.textContent = action;
    if (parts.roleEl.textContent !== roleText) parts.roleEl.textContent = roleText;
    if (parts.msgEl.textContent !== msgLine) parts.msgEl.textContent = msgLine;
    if (parts.statusEl.textContent !== agent.statusLabel) {
      parts.statusEl.textContent = agent.statusLabel;
    }
    const statusColor = STATUS_META[agent.status].color;
    if (el.style.getPropertyValue('--status') !== statusColor) {
      el.style.setProperty('--status', statusColor);
    }
    setClass(el, 'is-working', agent.status === 'working');
    setClass(el, 'is-streaming', Boolean(agent.latestMessageStreaming));
    setClass(el, 'has-msg', Boolean(agent.latestMessage));
  }

  function coveredByPanels(
    absX: number,
    absY: number,
    half: number,
    rects: Array<{ left: number; right: number; top: number; bottom: number }>,
  ): boolean {
    for (const r of rects) {
      if (
        absX + half > r.left &&
        absX - half < r.right &&
        absY > r.top - 4 &&
        absY - 26 < r.bottom + 4
      ) {
        return true;
      }
    }
    return false;
  }

  function updateTags(): void {
    if (!renderer || glLost) {
      for (const el of tagEls.values()) setClass(el, 'is-visible', false);
      for (const el of deptTagEls.values()) {
        setClass(el, 'is-visible', false);
        setClass(el, 'is-crowded', false);
      }
      return;
    }
    const cam = renderer.camera;
    const layout = measureTagLayout();
    const rects = layout.panels;
    const cssW = layout.cssW;
    const cssH = layout.cssH;
    type TagBox = { left: number; right: number; top: number; bottom: number };
    // 已占用的标签包围盒（css px）：中央看板 > 选中 / 悬停 / 工作态标签 > 部门标签 > 其余成员。
    const occupied: TagBox[] = [];
    const overlaps = (a: TagBox, b: TagBox, margin: number): boolean =>
      a.left < b.right + margin &&
      a.right + margin > b.left &&
      a.top < b.bottom + margin &&
      a.bottom + margin > b.top;

    // 中央全息看板屏幕包围盒：作为最高优先级占位，避免 DOM 标签压在看板数据上。
    const coreRect = cam.projectBillboardRect(
      [CORE_BOARD.x, CORE_BOARD.y, CORE_BOARD.z],
      CORE_BOARD.w,
      CORE_BOARD.h,
      cssW,
      cssH,
    );
    const coreBox: TagBox | null = coreRect.visible
      ? {
          left: coreRect.left - 8,
          right: coreRect.right + 8,
          top: coreRect.top - 8,
          bottom: coreRect.bottom + 8,
        }
      : null;
    if (coreBox) occupied.push(coreBox);

    const candidates = renderer
      .getFrameAgents()
      .map((fa) => {
        const agent = agentById(fa.id);
        const selected = fa.selected;
        const hovered = fa.hovered;
        const working = agent?.status === 'working';
        const priority = selected
          ? 4
          : hovered
            ? 3
            : working
              ? 2
              : agent && agent.status !== 'resting'
                ? 1
                : 0;
        return { fa, agent, selected, hovered, working, priority };
      })
      .sort(
        (a, b) => b.priority - a.priority || (a.fa.id < b.fa.id ? -1 : a.fa.id > b.fa.id ? 1 : 0),
      );

    /** 放置成员标签：先同步内容与选中态，再按优先级做避让（工作态允许水平让位到看板外侧）。 */
    const placeMember = (candidate: (typeof candidates)[number], allowNudge: boolean): void => {
      const { fa, agent, selected, hovered } = candidate;
      const el = tagEls.get(fa.id);
      if (!el) return;
      const p = cam.projectToScreen(fa.anchor, cssW, cssH);
      setClass(el, 'is-selected', selected);
      setClass(el, 'is-hovered', hovered);
      const expanded = selected || hovered;
      const parts = tagParts.get(fa.id);
      const action = agent?.action ?? '';
      const msg = agent?.latestMessage ?? '';
      const msgLine = msg ? `${agent?.latestMessageStreaming ? '正在输入 · ' : ''}${msg}` : '';
      const roleText = agent
        ? agent.role && agent.role !== agent.name
          ? agent.role
          : agent.departmentLabel
        : '';
      if (parts) {
        if (parts.actionEl.textContent !== action) parts.actionEl.textContent = action;
        if (parts.roleEl.textContent !== roleText) parts.roleEl.textContent = roleText;
        if (parts.msgEl.textContent !== msgLine) parts.msgEl.textContent = msgLine;
        const statusText = agent?.statusLabel ?? '';
        if (parts.statusEl.textContent !== statusText) parts.statusEl.textContent = statusText;
      }
      setClass(el, 'is-working', candidate.working);
      setClass(el, 'is-streaming', Boolean(agent?.latestMessageStreaming));
      setClass(el, 'has-msg', Boolean(msg));
      const nameLen = agent?.name.length ?? 1;
      const statusExtra = candidate.working ? 44 : 0;
      const baseW = Math.max(52, nameLen * 10 + action.length * 8.5 + statusExtra + 44);
      const expandedW = expanded
        ? Math.max(
            baseW + (roleText.length > 0 ? roleText.length * 8.5 + 8 : 0),
            msg ? Math.min(224, msgLine.length * 9.5 + 28) : 0,
          )
        : baseW;
      const half = expandedW / 2;
      const height = expanded && msg ? 46 : 25;
      const hide = (cls: 'is-offscreen' | 'is-crowded'): void => {
        setClass(el, 'is-visible', false);
        setClass(el, 'is-offscreen', cls === 'is-offscreen');
        setClass(el, 'is-crowded', cls === 'is-crowded');
      };
      if (!p.visible || p.x < half || p.x > cssW - half) {
        hide('is-offscreen');
        return;
      }
      if (coveredByPanels(p.x, p.y, half, rects)) {
        hide('is-offscreen');
        return;
      }
      let drawX = p.x;
      let drawY = p.y;
      const box: TagBox = { left: p.x - half, right: p.x + half, top: p.y - height, bottom: p.y };
      // 纯确定性贪心避让（不依赖上一帧状态）：固定边距 + 固定排序，避免标签逐帧互挤闪动。
      if (coreBox && overlaps(box, coreBox, 4)) {
        if (expanded) {
          // 选中 / 悬停标签不隐藏：整体上移到看板上沿之外。
          const shift = box.bottom - (coreBox.top - 4);
          if (shift > 0) {
            drawY = p.y - shift;
            box.top -= shift;
            box.bottom -= shift;
          }
        } else if (allowNudge) {
          // 工作态标签优先保持可见：向远离看板中轴的一侧水平让位。
          const rightShift = coreBox.right + 6 - box.left;
          const leftShift = box.right - (coreBox.left - 6);
          if (drawX >= cssW / 2 && box.right + rightShift <= cssW - 4) {
            drawX += rightShift;
            box.left += rightShift;
            box.right += rightShift;
          } else if (drawX < cssW / 2 && box.left - leftShift >= 4) {
            drawX -= leftShift;
            box.left -= leftShift;
            box.right -= leftShift;
          } else {
            hide('is-crowded');
            return;
          }
        } else {
          hide('is-crowded');
          return;
        }
      }
      if (allowNudge) {
        // 高优先级标签（选中 / 悬停 / 工作态）与已占用标签冲突时，先向下 / 向上寻找空位，
        // 避免多个工作态标签被同一块看板边缘挤到同一点后互相隐藏。
        let guard = 0;
        while (guard < 6) {
          const conflict = occupied.find((other) => overlaps(box, other, 4));
          if (!conflict || expanded) break;
          const down = conflict.bottom + 4 - box.top;
          const up = box.bottom - (conflict.top - 4);
          if (box.bottom + down <= cssH - 4) {
            drawY += down;
            box.top += down;
            box.bottom += down;
          } else if (box.top - up >= 4) {
            drawY -= up;
            box.top -= up;
            box.bottom -= up;
          } else {
            break;
          }
          guard += 1;
        }
      }
      if (occupied.some((other) => overlaps(box, other, 4))) {
        if (!expanded) {
          hide('is-crowded');
          return;
        }
      }
      occupied.push(box);
      setClass(el, 'is-offscreen', false);
      setClass(el, 'is-crowded', false);
      setClass(el, 'is-visible', true);
      const transform = `translate3d(${drawX.toFixed(1)}px, ${drawY.toFixed(1)}px, 0) translate(-50%, -100%)`;
      if (tagTransformCache.get(fa.id) !== transform) {
        tagTransformCache.set(fa.id, transform);
        el.style.transform = transform;
      }
    };

    // 1 · 高优先级成员标签（选中 / 悬停 / 工作态）：先占位，确保「工作中」状态不被部门标签挤掉。
    for (const candidate of candidates) {
      if (candidate.priority >= 2) placeMember(candidate, true);
    }

    // 2 · 部门标签：投影在各部门圆桌中心上方，展示「部门名 + 人数」。
    for (const tag of deptTags) {
      const el = deptTagEls.get(tag.id);
      if (!el) continue;
      const p = cam.projectToScreen([tag.center[0], DEPT_TAG_HEIGHT, tag.center[1]], cssW, cssH);
      const half = Math.max(52, 44 + tag.label.length * 10 + String(tag.count).length * 7);
      const hide = (cls: 'is-offscreen' | 'is-crowded'): void => {
        setClass(el, 'is-visible', false);
        setClass(el, 'is-offscreen', cls === 'is-offscreen');
        setClass(el, 'is-crowded', cls === 'is-crowded');
      };
      if (!p.visible || p.x < half || p.x > cssW - half) {
        hide('is-offscreen');
        continue;
      }
      if (coveredByPanels(p.x, p.y, half, rects)) {
        hide('is-offscreen');
        continue;
      }
      let drawY = p.y;
      const box: TagBox = { left: p.x - half, right: p.x + half, top: p.y - 23, bottom: p.y };
      // 与高优先级成员标签轻微重叠时上下寻找空位，尽量保留部门标签。
      for (let guard = 0; guard < 4; guard++) {
        const conflict = occupied.find((other) => overlaps(box, other, 2));
        if (!conflict) break;
        const up = box.bottom - (conflict.top - 4);
        const down = conflict.bottom + 4 - box.top;
        const upBox: TagBox = { ...box, top: box.top - up, bottom: box.bottom - up };
        const downBox: TagBox = { ...box, top: box.top + down, bottom: box.bottom + down };
        const upOk =
          box.top - up >= 4 &&
          !(coreBox && overlaps(upBox, coreBox, 6)) &&
          !occupied.some((other) => other !== conflict && overlaps(upBox, other, 2));
        const downOk =
          box.bottom + down <= cssH - 4 &&
          !(coreBox && overlaps(downBox, coreBox, 6)) &&
          !occupied.some((other) => other !== conflict && overlaps(downBox, other, 2));
        if (upOk) {
          drawY -= up;
          box.top -= up;
          box.bottom -= up;
        } else if (downOk) {
          drawY += down;
          box.top += down;
          box.bottom += down;
        } else {
          break;
        }
      }
      if (coreBox && overlaps(box, coreBox, 6)) {
        hide('is-crowded');
        continue;
      }
      if (occupied.some((other) => overlaps(box, other, 2))) {
        hide('is-crowded');
        continue;
      }
      occupied.push(box);
      setClass(el, 'is-offscreen', false);
      setClass(el, 'is-crowded', false);
      setClass(el, 'is-visible', true);
      const transform = `translate3d(${p.x.toFixed(1)}px, ${drawY.toFixed(1)}px, 0) translate(-50%, -100%)`;
      if (deptTransformCache.get(tag.id) !== transform) {
        deptTransformCache.set(tag.id, transform);
        el.style.transform = transform;
      }
    }

    // 3 · 其余成员标签：空间不足时按优先级贪心避让，被避让的标签不遮挡其他成员。
    for (const candidate of candidates) {
      if (candidate.priority < 2) placeMember(candidate, false);
    }
  }

  /* ── selection / hover ─────────────────────────────────────────────── */

  function agentById(id: string | null): StudioAgent | undefined {
    if (id == null) return undefined;
    return agents.find((a) => a.id === id);
  }

  function agentSeatPose(agent: StudioAgent): { x: number; z: number; yaw: number; seatY: number } {
    const seat = getSeatLayout(agent.seat);
    return { x: seat.pos[0], z: seat.pos[1], yaw: seat.yaw, seatY: seat.seatY };
  }

  function emitCamera(force = false): void {
    if (!renderer || !callbacks.onCameraChange) return;
    const now = typeof performance === 'undefined' ? Date.now() : performance.now();
    if (!force && now - lastCameraNotify < 150) return;
    const snapshot = renderer.camera.getSnapshot();
    const key = [
      snapshot.preset,
      snapshot.yaw.toFixed(4),
      snapshot.pitch.toFixed(4),
      snapshot.radius.toFixed(4),
      snapshot.target[0].toFixed(3),
      snapshot.target[1].toFixed(3),
      snapshot.target[2].toFixed(3),
    ].join('|');
    if (key === lastCameraKey) return;
    lastCameraKey = key;
    lastCameraNotify = now;
    callbacks.onCameraChange(snapshot);
  }

  function focusCameraOn(id: string): boolean {
    const agent = agentById(id);
    if (!agent || !renderer) return false;
    const pose = renderer.getAgentPose(id) ?? agentSeatPose(agent);
    const ok = renderer.camera.focusAgent({
      id: agent.id,
      x: pose.x,
      z: pose.z,
      yaw: pose.yaw,
      seatY: pose.seatY,
    });
    emitCamera(true);
    return ok;
  }

  function selectAgent(id: string | null, opts: { focus?: boolean; silent?: boolean } = {}): void {
    if (id != null && !agentById(id)) return;
    selectedId = id;
    if (id == null) {
      hoveredId = null;
      renderer?.setHovered(null);
    }
    renderer?.setSelected(selectedId);
    if (selectedId && opts.focus) focusCameraOn(selectedId);
    if (!opts.silent) callbacks.onSelectAgent(selectedId ?? '');
  }

  function setHovered(id: string | null): void {
    if (id != null && !agentById(id)) return;
    if (hoveredId === id) return;
    hoveredId = id;
    renderer?.setHovered(id);
    canvas.classList.toggle('is-hovering', Boolean(id));
  }

  function clearHovered(id?: string): void {
    if (id != null && hoveredId !== id) return;
    if (hoveredId == null) return;
    hoveredId = null;
    renderer?.setHovered(null);
    canvas.classList.remove('is-hovering');
  }

  /* ── camera controls ───────────────────────────────────────────────── */

  function setCameraPreset(name: CameraPresetName): boolean {
    if (!renderer) return false;
    const ok = renderer.camera.setPreset(name);
    emitCamera(true);
    return ok;
  }

  function resetCamera(immediate = false): void {
    renderer?.camera.reset(immediate);
    emitCamera(true);
  }

  /* ── loop ──────────────────────────────────────────────────────────── */

  function isEffectivelyActive(): boolean {
    return stackActive && pageActive;
  }

  function syncLoopState(): void {
    if (destroyed || glLost || !renderer || !isEffectivelyActive()) {
      stopLoop();
      return;
    }
    if (!rafId) startLoop();
  }

  function loop(ts: number): void {
    if (destroyed || !isEffectivelyActive() || glLost || !renderer) {
      rafId = 0;
      return;
    }
    rafId = window.requestAnimationFrame(loop);
    const now = ts / 1000;
    let rawDt = now - lastNowSec;
    lastNowSec = now;
    if (!(rawDt > 0)) rawDt = 1 / 60;
    if (rawDt > 0.25) rawDt = 0.25;

    const dt = Math.min(rawDt, 0.05);
    renderer.renderFrame(dt, true, Math.min(rawDt, 0.25));
    updateTags();
    emitCamera(false);
    renderer.updatePerf(rawDt);
    if (now - lastPerfNotify > 0.5) {
      lastPerfNotify = now;
      callbacks.onPerf(renderer.getPerfStats());
    }
  }

  function startLoop(): void {
    if (rafId) window.cancelAnimationFrame(rafId);
    lastNowSec = performance.now() / 1000;
    rafId = window.requestAnimationFrame(loop);
  }

  function stopLoop(): void {
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  /* ── renderer lifecycle ────────────────────────────────────────────── */

  function buildRenderer(): boolean {
    if (!gl) return false;
    try {
      renderer = createStudioRenderer({
        canvas,
        gl,
        params,
        forceSdr,
        agents,
        textures,
        theme: sceneTheme,
        onResize: () => {
          updateTags();
          callbacks.onPerf(renderer?.getPerfStats() ?? emptyPerf());
        },
        onPresetChange: (preset) => callbacks.onCameraPresetChange(preset),
      });
      // 上下文恢复 / 首帧重建后按当前 agent 姿态重新同步角色网格（默认网格使用
      // 座位默认姿态，运行态可能已被 layer/handoff 覆盖）。
      renderer.setAgents(agents);
      renderer.setSelected(selectedId);
      renderer.setHovered(hoveredId);
      renderer.setComparing(comparing);
      return true;
    } catch (err) {
      console.error('[TeamStudio] renderer init failed:', err);
      renderer = null;
      callbacks.onFallback({
        title: '渲染管线初始化失败',
        message: err instanceof Error ? err.message : String(err),
        loading: false,
      });
      return false;
    }
  }

  function emptyPerf(): StudioPerfStats {
    return {
      fps: 0,
      ms: 0,
      width: 1,
      height: 1,
      format: 'RGBA8',
      hdr: false,
      draws: 0,
      triangles: 0,
      activePasses: 0,
      totalPasses: 9,
      particles: 0,
    };
  }

  function onContextLost(event: Event): void {
    event.preventDefault();
    glLost = true;
    stopLoop();
    renderer?.destroy();
    renderer = null;
    callbacks.onFallback({
      title: 'WebGL 上下文丢失',
      message: '渲染上下文被系统回收，正在等待浏览器恢复…',
      loading: true,
    });
  }

  function onContextRestored(): void {
    try {
      glLost = false;
      if (!buildRenderer()) return;
      callbacks.onFallback(null);
      callbacks.onCameraPresetChange(renderer?.camera.preset ?? 'overview');
      syncLoopState();
      callbacks.onToast('WebGL 上下文已恢复');
    } catch (err) {
      console.error('[TeamStudio] context restore failed:', err);
      callbacks.onFallback({
        title: 'WebGL 恢复失败',
        message:
          '渲染资源重建失败，请刷新页面重试。' +
          (err instanceof Error && err.message ? ` (${err.message})` : ''),
        loading: false,
      });
    }
  }

  function initGl(): void {
    const ctxOpts: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: true,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    };
    try {
      gl =
        (canvas.getContext('webgl', ctxOpts) as WebGLRenderingContext | null) ??
        (canvas.getContext('experimental-webgl', ctxOpts) as WebGLRenderingContext | null);
    } catch (err) {
      console.error('[TeamStudio] getContext failed:', err);
      gl = null;
    }
    if (!gl) {
      callbacks.onFallback({
        title: '无法初始化 WebGL 1',
        message:
          '当前浏览器或设备没有可用的 WebGL 上下文。请开启浏览器硬件加速，或改用较新的 Chrome / Edge / Firefox / Safari。',
        loading: false,
      });
      return;
    }
    canvas.addEventListener('webglcontextlost', onContextLost, false);
    canvas.addEventListener('webglcontextrestored', onContextRestored, false);
    if (buildRenderer()) {
      callbacks.onCameraPresetChange(renderer?.camera.preset ?? 'overview');
      callbacks.onParamsChange({ ...params }, { reason: 'init', keys: [] });
      if (!prefersReducedMotion()) {
        const overview = CAMERA_PRESETS.overview;
        renderer?.camera.setPreset('overview', { immediate: true });
        renderer!.camera.yaw = overview.yaw - 0.18;
        renderer!.camera.pitch = overview.pitch + 0.06;
        renderer!.camera.radius = overview.radius * 1.08;
        renderer!.camera.dyaw = renderer!.camera.yaw;
        renderer!.camera.dpitch = renderer!.camera.pitch;
        renderer!.camera.dradius = renderer!.camera.radius;
        renderer!.camera.tweenTo(overview, 1.7);
        renderer!.camera.preset = 'overview';
        callbacks.onCameraPresetChange('overview');
      }
    }
  }

  /* ── input ─────────────────────────────────────────────────────────── */

  const controls = {
    pointers: new Map<number, { x: number; y: number }>(),
    dragging: false,
    mode: 'rotate' as 'rotate' | 'pan',
    pinching: false,
    pinch: null as { dist: number; radius: number; cx: number; cy: number } | null,
    moved: false,
    downX: 0,
    downY: 0,
    lastX: 0,
    lastY: 0,
  };

  function pickAt(clientX: number, clientY: number): string | null {
    if (!renderer) return null;
    const rect = canvas.getBoundingClientRect();
    const targets = agents.map((agent) => {
      const pose = renderer?.getAgentPose(agent.id) ?? agentSeatPose(agent);
      return { id: agent.id, ...pose };
    });
    return renderer.camera.pickAgent(clientX, clientY, rect, targets);
  }

  function onPointerDown(event: PointerEvent): void {
    if (!renderer) return;
    if (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 2) return;
    event.preventDefault();
    try {
      canvas.focus({ preventScroll: true });
    } catch (_err) {
      /* ignore */
    }
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch (_err) {
      /* ignore */
    }
    controls.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (controls.pointers.size === 1) {
      controls.dragging = true;
      controls.pinching = false;
      controls.pinch = null;
      controls.mode =
        event.pointerType === 'mouse' && (event.button === 2 || event.shiftKey) ? 'pan' : 'rotate';
      controls.moved = false;
      controls.downX = controls.lastX = event.clientX;
      controls.downY = controls.lastY = event.clientY;
      renderer.camera.dragging = true;
      canvas.classList.add('is-dragging');
    } else if (controls.pointers.size === 2) {
      controls.dragging = false;
      controls.pinching = true;
      controls.moved = true;
      renderer.camera.pinching = true;
      canvas.classList.add('is-dragging');
      const pts = Array.from(controls.pointers.values());
      const p0 = pts[0]!;
      const p1 = pts[1]!;
      const dx = p0.x - p1.x;
      const dy = p0.y - p1.y;
      controls.pinch = {
        dist: Math.max(1, Math.hypot(dx, dy)),
        radius: renderer.camera.tween ? renderer.camera.tween.to.radius : renderer.camera.dradius,
        cx: (p0.x + p1.x) / 2,
        cy: (p0.y + p1.y) / 2,
      };
      renderer.camera.beginInteraction();
    }
  }

  function onPointerMove(event: PointerEvent): void {
    if (!renderer) return;
    if (controls.pointers.has(event.pointerId)) {
      controls.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }

    if (controls.pinching && controls.pointers.size >= 2 && controls.pinch) {
      const pts = Array.from(controls.pointers.values());
      const p0 = pts[0]!;
      const p1 = pts[1]!;
      const dx = p0.x - p1.x;
      const dy = p0.y - p1.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const cx = (p0.x + p1.x) / 2;
      const cy = (p0.y + p1.y) / 2;
      const pinch = controls.pinch;
      renderer.camera.dradius = Math.min(30, Math.max(5, (pinch.radius * pinch.dist) / dist));
      renderer.camera.panBy(cx - pinch.cx, cy - pinch.cy, 1.15);
      pinch.cx = cx;
      pinch.cy = cy;
      return;
    }

    if (!controls.dragging) {
      if (event.pointerType !== 'touch') {
        const id = pickAt(event.clientX, event.clientY);
        if (id) setHovered(id);
        else clearHovered();
      }
      return;
    }

    const dx = event.clientX - controls.lastX;
    const dy = event.clientY - controls.lastY;
    if (!controls.moved) {
      if (Math.hypot(event.clientX - controls.downX, event.clientY - controls.downY) < 4) return;
      controls.moved = true;
      renderer.camera.beginInteraction();
    }
    controls.lastX = event.clientX;
    controls.lastY = event.clientY;

    if (controls.mode === 'rotate') renderer.camera.rotateBy(dx, dy);
    else renderer.camera.panBy(dx, dy, 1.0);
  }

  function onPointerUp(event: PointerEvent): void {
    if (!controls.pointers.has(event.pointerId)) return;
    controls.pointers.delete(event.pointerId);
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (_err) {
      /* ignore */
    }

    if (controls.pinching) {
      if (controls.pointers.size < 2) {
        controls.pinching = false;
        controls.pinch = null;
        if (renderer) renderer.camera.pinching = false;
        if (controls.pointers.size === 1) {
          const p = controls.pointers.values().next().value as { x: number; y: number } | undefined;
          controls.dragging = true;
          controls.moved = true;
          controls.mode = 'rotate';
          if (p) {
            controls.lastX = p.x;
            controls.lastY = p.y;
            controls.downX = p.x;
            controls.downY = p.y;
          }
        } else {
          controls.dragging = false;
          if (renderer) renderer.camera.dragging = false;
          canvas.classList.remove('is-dragging');
          const id = pickAt(event.clientX, event.clientY);
          if (id) setHovered(id);
          else clearHovered();
        }
      }
      return;
    }

    if (!controls.dragging) return;
    const wasClick = !controls.moved;
    controls.dragging = false;
    controls.moved = false;
    if (renderer) renderer.camera.dragging = false;
    canvas.classList.remove('is-dragging');

    if (wasClick) {
      const id = pickAt(event.clientX, event.clientY);
      // 点击空白处与名册/标签一致地通知上层取消选择。
      selectAgent(id, { focus: false, silent: false });
    } else {
      const id = pickAt(event.clientX, event.clientY);
      if (id) setHovered(id);
      else clearHovered();
    }
    emitCamera(true);
  }

  function onWheel(event: WheelEvent): void {
    if (!renderer) return;
    event.preventDefault();
    renderer.camera.beginInteraction();
    renderer.camera.zoomBy(event.deltaY);
  }

  function onDoubleClick(event: MouseEvent): void {
    if (!renderer) return;
    const id = pickAt(event.clientX, event.clientY);
    if (id) selectAgent(id, { focus: true, silent: false });
    else resetCamera(false);
  }

  function onPointerLeave(): void {
    if (!controls.dragging && !controls.pinching) clearHovered();
  }

  function onContextMenu(event: Event): void {
    event.preventDefault();
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!isEffectivelyActive() || destroyed || glLost) return;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName ?? '';
    const editing =
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      Boolean(target?.isContentEditable);
    if (editing) return;
    if (event.key >= '1' && event.key <= '9') {
      const index = Number(event.key) - 1;
      const agent = agents[index];
      if (agent) {
        selectAgent(agent.id, { focus: true, silent: false });
        event.preventDefault();
      }
    } else if (event.key === 'r' || event.key === 'R') {
      resetCamera(false);
      event.preventDefault();
    } else if (event.key === 'g' || event.key === 'G') {
      applyParams({ autoOrbit: !params.autoOrbit }, 'keyboard');
      event.preventDefault();
    }
  }

  /* ── params ────────────────────────────────────────────────────────── */

  function applyParams(
    partial: Partial<StudioParams>,
    reason: StudioParamsChangeReason = 'api',
  ): StudioParams {
    const changed = partial as unknown as Record<string, unknown>;
    const next: StudioParams = { ...params };
    const changedKeys: Array<keyof StudioParams> = [];
    for (const key of Object.keys(changed)) {
      const normalized = normalizeStudioParam(key, changed[key]);
      if (normalized === undefined) continue;
      if ((next as unknown as Record<string, unknown>)[key] === normalized) continue;
      (next as unknown as Record<string, unknown>)[key] = normalized;
      changedKeys.push(key as keyof StudioParams);
    }
    params = next;
    renderer?.setParams(params);
    callbacks.onParamsChange({ ...params }, { reason, keys: changedKeys });
    return { ...params };
  }

  function setComparing(on: boolean): boolean {
    const next = Boolean(on);
    if (comparing === next) return comparing;
    comparing = next;
    renderer?.setComparing(comparing);
    callbacks.onComparingChange(comparing);
    return comparing;
  }

  function triggerHandoff(trigger: StudioHandoffTrigger): void {
    renderer?.triggerHandoff(trigger);
    // 部门标签脉冲反馈：来源与目标部门（reception 对应中央数据核心，无部门标签）。
    for (const layer of [trigger.fromLayer, trigger.toLayer]) {
      const dept = resolveLayerDepartment(layer);
      if (!dept) continue;
      const el = deptTagEls.get(dept);
      if (!el) continue;
      el.classList.remove('is-pulse');
      void el.offsetWidth;
      el.classList.add('is-pulse');
      const timer = window.setTimeout(() => {
        el.classList.remove('is-pulse');
        pulseTimers.delete(timer);
      }, 1100);
      pulseTimers.add(timer);
    }
  }

  /* ── public API ────────────────────────────────────────────────────── */

  function screenshot(): void {
    if (!renderer || !gl || glLost) return;
    try {
      renderer.renderFrame(0, false);
      gl.finish();
    } catch (err) {
      console.warn('[TeamStudio] render before screenshot failed:', err);
    }
    const finish = (blob: Blob | null): void => {
      if (!blob) {
        callbacks.onToast('截图导出失败，请检查浏览器下载权限');
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'openawork-team-3d.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      callbacks.onToast('场景截图已保存（仅 3D 画面，不含界面）');
    };
    try {
      canvas.toBlob(finish, 'image/png');
    } catch (err) {
      console.warn('[TeamStudio] toBlob failed:', err);
      callbacks.onToast('截图导出失败');
    }
  }

  function getState(): StudioStateSnapshot {
    const q = STUDIO_QUALITY[params.quality] ?? STUDIO_QUALITY.balanced;
    const res = renderer?.getResolution();
    const caps = renderer?.getCaps();
    const perf = renderer?.getPerfStats() ?? emptyPerf();
    const passStates = renderer
      ? getPassStatesSafe()
      : buildStudioPassInfos(
          params,
          comparing,
          { full: '1×1', half: '1×1', quarter: '1×1' },
          'RGBA8',
        );
    return {
      params: { ...params },
      selectedAgent: selectedId,
      hoveredAgent: hoveredId,
      comparing,
      camera: renderer
        ? renderer.camera.getSnapshot()
        : { preset: 'overview', yaw: 0, pitch: 0, radius: 0, target: [0, 0, 0], eye: [0, 0, 0] },
      agents: agents.map((a) => ({ ...a })),
      quality: {
        key: q.key,
        label: q.label,
        dprCap: q.dpr,
        bloomLevels: q.bloomLevels,
        particles: q.particles,
        effectiveDpr: res?.dpr ?? 1,
      },
      resolution: {
        width: res?.viewW ?? 1,
        height: res?.viewH ?? 1,
        cssWidth: res?.cssW ?? 1,
        cssHeight: res?.cssH ?? 1,
        dpr: res?.dpr ?? 1,
        hdr: caps?.hdr ?? false,
        format: caps?.colorFormat ?? 'RGBA8',
      },
      passes: passStates.map((p) => ({ id: p.id, active: p.active, tag: p.tag })),
      stats: {
        fps: perf.fps,
        frameMs: perf.ms,
        draws: perf.draws,
        triangles: perf.triangles,
        lines: 0,
        points: perf.particles,
      },
    };
  }

  function getPassStatesSafe(): StudioPassInfo[] {
    const res = renderer?.getResolution();
    const caps = renderer?.getCaps();
    const fmt = caps?.hdr ? 'RGBA16F' : 'RGBA8';
    const labels = {
      full: `${res?.viewW ?? 1}×${res?.viewH ?? 1}`,
      half: `${res?.halfW ?? 1}×${res?.halfH ?? 1}`,
      quarter: `${res?.quarterW ?? 1}×${res?.quarterH ?? 1}`,
    };
    return buildStudioPassInfos(params, comparing, labels, fmt);
  }

  function bindInput(): void {
    canvas.addEventListener('contextmenu', onContextMenu);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDoubleClick);
    window.addEventListener('keydown', onKeyDown);
  }

  function unbindInput(): void {
    canvas.removeEventListener('contextmenu', onContextMenu);
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointercancel', onPointerUp);
    canvas.removeEventListener('pointerleave', onPointerLeave);
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('dblclick', onDoubleClick);
    window.removeEventListener('keydown', onKeyDown);
  }

  const controller: StudioController = {
    setAgents(nextAgents: StudioAgent[]): void {
      if (nextAgents === agents) return;
      // 数据内容未变化（轮询 / 无关重渲染）：不做任何事，避免标签重建闪动。
      if (sameAgentData(agents, nextAgents)) return;
      const prevStructure = tagStructureKey(agents);
      const prevRender = renderAgentsKey(agents);
      agents = nextAgents.slice();
      if (renderAgentsKey(agents) !== prevRender) {
        renderer?.setAgents(agents);
      }
      if (selectedId && !agentById(selectedId)) {
        selectedId = null;
        renderer?.setSelected(null);
      }
      if (hoveredId && !agentById(hoveredId)) hoveredId = null;
      if (tagStructureKey(agents) !== prevStructure) {
        // 成员集合 / 顺序 / 姓名 / 角色 / 配色变化：重建标签与部门标签。
        rebuildTags();
      } else {
        // 仅实时动作 / 最新对话 / 状态文案变化：原地更新标签文本，不重建 DOM。
        for (const agent of agents) syncTagContent(agent);
      }
    },
    setTextures(nextTextures: StudioSceneTextures): void {
      if (nextTextures === textures) return;
      textures = nextTextures;
      renderer?.setTextures(nextTextures);
    },
    setSelected(id: string | null, opts?: { focus?: boolean; silent?: boolean }): void {
      const exists = id == null ? false : Boolean(agentById(id));
      const next = exists ? id : null;
      if (next === selectedId && !opts?.focus) return;
      selectedId = next;
      renderer?.setSelected(selectedId);
      if (selectedId && opts?.focus) focusCameraOn(selectedId);
      if (!opts?.silent) callbacks.onSelectAgent(selectedId ?? '');
    },
    setHovered,
    invalidateLayout(): void {
      tagLayoutCache = null;
    },
    setParams(
      partial: Partial<StudioParams>,
      reason: StudioParamsChangeReason = 'api',
    ): StudioParams {
      return applyParams(partial, reason);
    },
    getParams(): StudioParams {
      return { ...params };
    },
    resetParams(): StudioParams {
      const defaults = createDefaultStudioParams();
      const next: Partial<StudioParams> = {
        ...defaults,
        quality: params.quality,
        autoOrbit: params.autoOrbit,
      };
      return applyParams(next, 'reset');
    },
    setComparing,
    triggerHandoff,
    setCameraPreset,
    focusAgent(id: string): boolean {
      if (!agentById(id)) return false;
      selectAgent(id, { focus: true, silent: false });
      return true;
    },
    resetCamera,
    setCamera(view: StudioCameraViewInput): boolean {
      if (!renderer) return false;
      const ok = renderer.camera.applyView(view);
      emitCamera(true);
      return ok;
    },
    restoreCameraSnapshot(snapshot: StudioCameraSnapshot): boolean {
      if (!renderer) return false;
      const cam = renderer.camera;
      cam.cancelTween();
      cam.yaw = cam.dyaw = snapshot.yaw;
      cam.pitch = cam.dpitch = snapshot.pitch;
      cam.radius = cam.dradius = snapshot.radius;
      cam.tx = cam.dtx = snapshot.target[0];
      cam.ty = cam.dty = snapshot.target[1];
      cam.tz = cam.dtz = snapshot.target[2];
      cam.preset = snapshot.preset;
      cam.update(0, false);
      callbacks.onCameraPresetChange(snapshot.preset);
      emitCamera(true);
      return true;
    },
    setAutoOrbit(on: boolean): boolean {
      applyParams({ autoOrbit: Boolean(on) }, 'api');
      return params.autoOrbit;
    },
    setQuality(q: StudioQualityKey): StudioQualityKey {
      applyParams({ quality: q }, 'api');
      return params.quality;
    },
    screenshot,
    getState,
    getPasses(): StudioPassInfo[] {
      return getPassStatesSafe();
    },
    getCapabilities(): StudioCapabilities | null {
      return renderer ? renderer.getCaps() : null;
    },
    setActive(next: boolean): void {
      stackActive = Boolean(next);
      syncLoopState();
    },
    setPageActive(next: boolean): void {
      const active = Boolean(next);
      if (pageActive === active) return;
      pageActive = active;
      syncLoopState();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      stackActive = false;
      stopLoop();
      for (const timer of pulseTimers) window.clearTimeout(timer);
      pulseTimers.clear();
      unbindInput();
      window.removeEventListener('resize', onWindowResize);
      unsubscribeTheme();
      resizeObserver?.disconnect();
      resizeObserver = null;
      const idx = activeStack.indexOf(controller);
      if (idx >= 0) activeStack.splice(idx, 1);
      if (gl) {
        canvas.removeEventListener('webglcontextlost', onContextLost);
        canvas.removeEventListener('webglcontextrestored', onContextRestored);
      }
      renderer?.destroy();
      renderer = null;
      try {
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
      } catch (_err) {
        /* ignore */
      }
      gl = null;
      canvas.remove();
      tagsRoot.textContent = '';
      tagEls.clear();
      deptTagEls.clear();
      deptTags = [];
      syncActiveStack();
    },
  };

  rebuildTags();
  bindInput();
  initGl();

  if (renderer) {
    resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            renderer?.resize(false);
            invalidateTagLayout();
            updateTags();
          })
        : null;
    resizeObserver?.observe(root);
    // 名册 / 渲染实验室 / 主对话 / 成员面板 / 实时面板尺寸变化时使标签布局缓存失效
    //（不依赖定时轮询，也不在每帧读取 getBoundingClientRect）。
    panelQueryRoot.querySelectorAll<HTMLElement>(PANEL_AVOID_SELECTOR).forEach((panel) => {
      resizeObserver?.observe(panel);
    });
    window.addEventListener('resize', onWindowResize);
    activeStack.push(controller);
    syncActiveStack();
  }

  return controller;
}

/** 供测试与调试：当前处于激活栈中的实例数。 */
export function getActiveStudioCount(): number {
  return activeStack.length;
}
