/**
 * 插件界面挂件的宿主（全站挂载，`<Routes>` 之外）。
 *
 * 数据流：
 *   `GET /plugins/ui`（web-client）→ 描述符
 *   → 每个状态的素材先取 Blob 再转 object URL（素材路由要 Bearer，`<img>` 带不了头）
 *   → `resolveOverlayPhase` 把会话运行态映射成标准状态
 *   → `<video>` / sprite / `<img>` 渲染
 *
 * 不变量：
 *   - **插件不执行任何前端代码**：这里只解释描述符，不 eval、不 innerHTML。
 *   - 素材取不到就隐藏该挂件（`console.warn` 一次），绝不阻断页面。
 *   - 位置是纯本机偏好，写 `localStorage`；恢复时夹取到视口内。
 *   - `<768px` 不渲染（与 build-code-badge 同口径）；`prefers-reduced-motion`
 *     只渲染当前状态的首帧。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPluginsClient, type PluginUiOverlay } from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import {
  isOverlayEnabled,
  pluginOverlayKey,
  usePluginOverlaysStore,
} from '../../stores/plugin-overlays.js';
import {
  getSessionPendingInteractionSnapshot,
  subscribeSessionRunState,
  type SessionRunState,
} from '../../utils/session/session-list-events.js';
import {
  pickStateAssetKey,
  resolveOverlayPhase,
  type OverlaySessionFacts,
  type PluginOverlayPhase,
} from './plugin-overlay-state.js';
import './PluginOverlayHost.css';

/** 视口内边距（px），anchor 定位与拖拽夹取共用。 */
const EDGE_PADDING = 24;
/** 移动端不渲染挂件（会遮挡输入框）。 */
const MIN_VIEWPORT_WIDTH = 768;

/**
 * 「回到页面时重新对齐描述符」的最小间隔。
 *
 * 切标签页 / 切窗口非常频繁，而插件描述符几乎不变；5s 足以覆盖「用户去设置页
 * 装插件再切回来」的实际耗时，又不会让来回切换变成请求风暴。
 */
const OVERLAY_REFRESH_MIN_INTERVAL_MS = 5_000;

/**
 * 素材 object URL 缓存（url → blob URL）。
 *
 * 刻意**不 revoke**：同一份素材会被多个挂件 / 多次重挂复用，revoke 早了会
 * 让正在播放的视频黑屏。页面刷新时浏览器自然回收。
 *
 * **已知限制（不是缺陷，别当 bug 修）**：缓存键是素材 URL，而 URL 只含
 * `installId` 与文件名——插件作者更新同一路径的素材后，本进程内仍复用旧
 * object URL，需刷新页面才看到新图。网关侧虽然对素材响应发 `no-cache` +
 * ETag，但这里一旦命中就**不再发请求**，ETag 无从生效。
 *
 * 之所以不按「描述符变化就清空」修：描述符在插件增删、启停、会话运行态
 * 任何一次 `GET /plugins/ui` 变化时都会换新对象，清空等于让所有挂件的素材
 * 反复重下（每张都是数百 KB），而「作者原地换素材」是低频事件。
 */
const assetCache = new Map<string, string>();

/**
 * 清空素材缓存（仅测试用）。
 *
 * 缓存**没有失效机制**：同一个 URL 重装插件换了内容后，页面会继续用旧 Blob 直到刷新。
 * 这是有意的取舍（素材走 `no-cache` + ETag，重装本来就是低频动作），但意味着
 * 跨用例复用同一份 URL 会让「素材取不到」这类断言失效——测试必须在用例间清掉它。
 */
export function resetPluginOverlayAssetCacheForTesting(): void {
  assetCache.clear();
}

interface StoredPosition {
  readonly left: number;
  readonly top: number;
}

function positionKey(key: string): string {
  return `openawork:plugin-overlay-pos:${key}`;
}

function readPosition(key: string): StoredPosition | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(positionKey(key));
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const left = record['left'];
    const top = record['top'];
    if (typeof left !== 'number' || typeof top !== 'number') return null;
    if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
    return { left, top };
  } catch {
    return null;
  }
}

function writePosition(key: string, position: StoredPosition): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(positionKey(key), JSON.stringify(position));
  } catch {
    // 偏好写入失败不影响渲染。
  }
}

function clampToViewport(position: StoredPosition, width: number, height: number): StoredPosition {
  const maxLeft = Math.max(EDGE_PADDING, window.innerWidth - width - EDGE_PADDING);
  const maxTop = Math.max(EDGE_PADDING, window.innerHeight - height - EDGE_PADDING);
  return {
    left: Math.min(maxLeft, Math.max(EDGE_PADDING, position.left)),
    top: Math.min(maxTop, Math.max(EDGE_PADDING, position.top)),
  };
}

function anchorPosition(overlay: PluginUiOverlay): StoredPosition {
  const { width, height } = overlay.size;
  switch (overlay.anchor) {
    case 'bottom-left':
      return { left: EDGE_PADDING, top: window.innerHeight - height - EDGE_PADDING };
    case 'top-right':
      return { left: window.innerWidth - width - EDGE_PADDING, top: EDGE_PADDING };
    case 'top-left':
      return { left: EDGE_PADDING, top: EDGE_PADDING };
    case 'bottom-right':
    default:
      return {
        left: window.innerWidth - width - EDGE_PADDING,
        top: window.innerHeight - height - EDGE_PADDING,
      };
  }
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** 取回一个挂件的全部状态素材（失败的状态直接缺席）。 */
async function loadOverlayAssets(
  token: string,
  gatewayUrl: string,
  overlay: PluginUiOverlay,
): Promise<Record<string, string>> {
  // 描述符里的素材 URL 是网关**路径**（`/plugins/...`）。Web 端同源可用，
  // 桌面端的页面 origin 不是网关，必须拼上 gatewayUrl 才能取到。
  const resolveAssetUrl = (url: string): string =>
    url.startsWith('http://') || url.startsWith('https://') ? url : `${gatewayUrl}${url}`;
  const client = createPluginsClient('');
  const entries = await Promise.all(
    Object.entries(overlay.states).map(async ([stateName, state]) => {
      const absolute = resolveAssetUrl(state.url);
      const cached = assetCache.get(absolute);
      if (cached !== undefined) return [stateName, cached] as const;
      try {
        const blob = await client.fetchUiAsset(token, absolute);
        const objectUrl = URL.createObjectURL(blob);
        assetCache.set(absolute, objectUrl);
        return [stateName, objectUrl] as const;
      } catch (error) {
        console.warn(
          `[plugin-overlay] 素材不可用（${overlay.pluginName}/${overlay.id}/${stateName}）：` +
            (error instanceof Error ? error.message : String(error)),
        );
        return null;
      }
    }),
  );
  const assets: Record<string, string> = {};
  for (const entry of entries) {
    if (entry !== null) assets[entry[0]] = entry[1];
  }
  return assets;
}

interface OverlayViewProps {
  readonly overlay: PluginUiOverlay;
  readonly assets: Readonly<Record<string, string>>;
  readonly phase: PluginOverlayPhase;
  readonly reducedMotion: boolean;
}

function OverlayView({ overlay, assets, phase, reducedMotion }: OverlayViewProps) {
  const available = Object.keys(assets);
  const stateKey = pickStateAssetKey(phase, available);
  const src = assets[stateKey];
  const frames = overlay.states[stateKey]?.frames ?? 1;

  if (src === undefined) return null;

  if (overlay.kind === 'video') {
    return (
      <video
        className="plugin-overlay__video"
        src={src}
        autoPlay={!reducedMotion}
        loop
        muted
        playsInline
        // 减少动态偏好下停在首帧：不 autoplay 即可，浏览器会渲染 poster 帧。
        aria-label={overlay.label}
      />
    );
  }

  if (overlay.kind === 'sprite' && frames > 1 && !reducedMotion) {
    return (
      <div
        className="plugin-overlay__sprite"
        role="img"
        aria-label={overlay.label}
        style={{
          backgroundImage: `url("${src}")`,
          // 横向 N 帧：background-size 拉成 N 倍宽，再用 steps(N) 逐帧推进。
          backgroundSize: `${frames * 100}% 100%`,
          animationDuration: `${frames * 120}ms`,
          ['--plugin-overlay-frames' as string]: String(frames),
        }}
      />
    );
  }

  return <img className="plugin-overlay__image" src={src} alt={overlay.label} draggable={false} />;
}

export function PluginOverlayHost() {
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const token = useAuthStore((s) => s.accessToken);
  const overlays = usePluginOverlaysStore((s) => s.overlays);
  const disabled = usePluginOverlaysStore((s) => s.disabled);
  const applyOverlays = usePluginOverlaysStore((s) => s.applyOverlays);
  const refreshRevision = usePluginOverlaysStore((s) => s.refreshRevision);

  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const wideViewport = useMediaQuery(`(min-width: ${MIN_VIEWPORT_WIDTH}px)`);

  const [assetsByKey, setAssetsByKey] = useState<Record<string, Record<string, string>>>({});
  const [sessionFacts, setSessionFacts] = useState<Map<string, OverlaySessionFacts>>(
    () => new Map(),
  );
  const [hasPendingInteraction, setHasPendingInteraction] = useState(
    () =>
      getSessionPendingInteractionSnapshot().pendingPermissionBySession.size > 0 ||
      getSessionPendingInteractionSnapshot().pendingQuestionBySession.size > 0,
  );

  // 1. 拉取描述符。
  //
  // 三个触发源，缺一就会出现「装了插件但页面上什么都没有」：
  //   - 挂载：登录态就绪后拉一次；
  //   - `token` 变化：换了账号；
  //   - `refreshRevision` 变化：设置页装 / 卸 / 重载 / 启停插件成功。
  //
  // **`refreshRevision` 不可省**：前两个触发源都不在「用户刚装完插件」时成立，
  // 而插件变更不会改 token。漏掉它的现场是用户装完插件、列表显示 active、
  // 页面上却始终没有挂件，只有整页刷新才出现（网关日志里 `/plugins/ui`
  // 最后一次请求早于安装时刻，这是最直接的判据）。
  useEffect(() => {
    if (token === null || token.length === 0) return undefined;
    let cancelled = false;
    const client = createPluginsClient(gatewayUrl);
    void client
      .getUiOverlays(token)
      .then((list) => {
        if (!cancelled) applyOverlays(list);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.warn(
          '[plugin-overlay] 读取插件挂件失败：' +
            (error instanceof Error ? error.message : String(error)),
        );
        applyOverlays([]);
      });
    return () => {
      cancelled = true;
    };
  }, [applyOverlays, gatewayUrl, refreshRevision, token]);

  // 1b. 回到页面时再对齐一次（兜底，不依赖设置页是否记得通知）。
  //
  // 覆盖两类场景：插件在**别的标签页 / 另一个端**被装上了；或者某条操作路径
  // 忘了调 `requestRefresh`。只监听「变回可见」与「窗口获得焦点」，并做 5s
  // 节流——切标签页很频繁，而描述符几乎不变。
  //
  // 刻意**不做定时轮询**：空闲页面每 30s 发一次请求换来的只是「可能晚 30s 发现」，
  // 而真正的变更信号（用户刚做完操作）本来就是现成的。
  useEffect(() => {
    if (token === null || token.length === 0) return undefined;
    let lastFetchAt = 0;
    const maybeRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastFetchAt < OVERLAY_REFRESH_MIN_INTERVAL_MS) return;
      lastFetchAt = now;
      usePluginOverlaysStore.getState().requestRefresh();
    };
    lastFetchAt = Date.now();
    document.addEventListener('visibilitychange', maybeRefresh);
    window.addEventListener('focus', maybeRefresh);
    return () => {
      document.removeEventListener('visibilitychange', maybeRefresh);
      window.removeEventListener('focus', maybeRefresh);
    };
  }, [token]);

  // 2. 预取素材（描述符变化时）。
  useEffect(() => {
    if (token === null || token.length === 0) return undefined;
    let cancelled = false;
    void (async () => {
      const next: Record<string, Record<string, string>> = {};
      for (const overlay of overlays) {
        const key = pluginOverlayKey(overlay);
        next[key] = await loadOverlayAssets(token, gatewayUrl, overlay);
      }
      if (!cancelled) setAssetsByKey(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, overlays, token]);

  // 3. 会话运行态 → 状态机输入。
  useEffect(() => {
    const unsubscribe = subscribeSessionRunState((sessionId, state: SessionRunState, outcome) => {
      setSessionFacts((previous) => {
        const next = new Map(previous);
        next.set(sessionId, {
          state,
          ...(outcome === undefined ? {} : { lastTurnStatus: outcome }),
        });
        return next;
      });
    });
    return unsubscribe;
  }, []);

  // 4. 待处理交互快照（审批 / 提问）→ waiting。
  useEffect(() => {
    const sync = () => {
      const snapshot = getSessionPendingInteractionSnapshot();
      setHasPendingInteraction(
        snapshot.pendingPermissionBySession.size > 0 || snapshot.pendingQuestionBySession.size > 0,
      );
    };
    sync();
    const timer = window.setInterval(sync, 2000);
    return () => window.clearInterval(timer);
  }, []);

  const phase = useMemo(
    () => resolveOverlayPhase({ sessions: sessionFacts, hasPendingInteraction }),
    [hasPendingInteraction, sessionFacts],
  );

  const visible = overlays.filter((overlay) => isOverlayEnabled(overlay, disabled));

  if (!wideViewport || visible.length === 0) return null;

  return (
    <div className="plugin-overlay-host" data-testid="plugin-overlay-host">
      {visible.map((overlay) => (
        <PluginOverlayItem
          key={pluginOverlayKey(overlay)}
          overlay={overlay}
          assets={assetsByKey[pluginOverlayKey(overlay)] ?? {}}
          phase={phase}
          reducedMotion={reducedMotion}
        />
      ))}
    </div>
  );
}

interface PluginOverlayItemProps {
  readonly overlay: PluginUiOverlay;
  readonly assets: Readonly<Record<string, string>>;
  readonly phase: PluginOverlayPhase;
  readonly reducedMotion: boolean;
}

function PluginOverlayItem({ overlay, assets, phase, reducedMotion }: PluginOverlayItemProps) {
  const key = pluginOverlayKey(overlay);
  const { width, height } = overlay.size;
  const [position, setPosition] = useState<StoredPosition>(() => {
    const stored = readPosition(key);
    return stored === null ? anchorPosition(overlay) : stored;
  });
  const dragRef = useRef<{ pointerId: number; offsetX: number; offsetY: number } | null>(null);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!overlay.interaction.draggable) return;
      dragRef.current = {
        pointerId: event.pointerId,
        offsetX: event.clientX - position.left,
        offsetY: event.clientY - position.top,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [overlay.interaction.draggable, position.left, position.top],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      setPosition(
        clampToViewport(
          { left: event.clientX - drag.offsetX, top: event.clientY - drag.offsetY },
          width,
          height,
        ),
      );
    },
    [height, width],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      dragRef.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
      writePosition(key, position);
    },
    [key, position],
  );

  // 一个素材都没加载成功（含「还在加载」与「全部 404」）时不渲染容器本身。
  // 放在所有 hooks 之后：早退不能让 hooks 数量在两次渲染之间变化。
  // 漏掉这条的现场是「页面上多了一个带投影的透明空盒子」——用户看不到任何东西，
  // 但它在右下角挡着点击，且没有任何报错。
  if (Object.keys(assets).length === 0) return null;

  return (
    <div
      className="plugin-overlay"
      data-plugin-overlay={key}
      data-phase={phase}
      style={{ left: `${position.left}px`, top: `${position.top}px`, width, height }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      title={overlay.label}
    >
      <OverlayView overlay={overlay} assets={assets} phase={phase} reducedMotion={reducedMotion} />
    </div>
  );
}
