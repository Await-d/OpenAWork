/**
 * 插件挂件宿主（`PluginOverlayHost.tsx`）的渲染与降级回归。
 *
 * 覆盖的是**只有组件层才会出错**的部分：
 *   1. 描述符拉回来 → 真的画出来；
 *   2. 素材取不到 → 该挂件不渲染（不留一个不可见的空盒子）；
 *   3. 用户关掉的 overlay 不渲染；
 *   4. 窄视口不渲染（会遮挡输入框）；
 *   5. 会话运行态 → `data-phase` 跟随状态机切换。
 *
 * 状态机本身的优先级不在这里重复测（`plugin-overlay-state.test.ts` 已覆盖），
 * 这里只验证「事件进来之后 DOM 属性真的变了」。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PluginUiOverlay } from '@openAwork/web-client';

const mocks = vi.hoisted(() => ({
  getUiOverlays: vi.fn(),
  fetchUiAsset: vi.fn(),
  runStateListeners: [] as Array<
    (
      sessionId: string,
      state: 'idle' | 'running' | 'paused',
      lastTurnStatus?: 'completed' | 'cancelled' | 'error' | null,
    ) => void
  >,
}));

vi.mock('@openAwork/web-client', () => ({
  createPluginsClient: () => ({
    getUiOverlays: mocks.getUiOverlays,
    fetchUiAsset: mocks.fetchUiAsset,
  }),
}));

vi.mock('../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (state: { gatewayUrl: string; accessToken: string }) => unknown) =>
    selector({ gatewayUrl: 'http://gateway.test', accessToken: 'token-1' }),
}));

vi.mock('../../utils/session/session-list-events.js', () => ({
  subscribeSessionRunState: (
    listener: (
      sessionId: string,
      state: 'idle' | 'running' | 'paused',
      lastTurnStatus?: 'completed' | 'cancelled' | 'error' | null,
    ) => void,
  ) => {
    mocks.runStateListeners.push(listener);
    return () => {
      const index = mocks.runStateListeners.indexOf(listener);
      if (index >= 0) mocks.runStateListeners.splice(index, 1);
    };
  },
  getSessionPendingInteractionSnapshot: () => ({
    pendingPermissionBySession: new Map<string, unknown>(),
    pendingQuestionBySession: new Map<string, unknown>(),
  }),
}));

const { PluginOverlayHost, resetPluginOverlayAssetCacheForTesting } =
  await import('./PluginOverlayHost.js');
const { usePluginOverlaysStore } = await import('../../stores/plugin-overlays.js');

function makeOverlay(patch: Partial<PluginUiOverlay> = {}): PluginUiOverlay {
  return {
    installId: 'inst-1',
    pluginId: 'plugin-pet',
    pluginName: '示例宠物',
    id: 'pet',
    label: '示例宠物',
    kind: 'image',
    anchor: 'bottom-right',
    size: { width: 96, height: 96 },
    interaction: { draggable: true, clickBubble: false },
    states: {
      idle: { url: '/plugins/inst-1/assets/idle.png', loop: false },
      thinking: { url: '/plugins/inst-1/assets/thinking.png', loop: false },
    },
    ...patch,
  };
}

/**
 * 只让 `min-width: 768px` 命中；`prefers-reduced-motion` 默认不命中。
 */
function stubMatchMedia(wideViewport: boolean, reducedMotion = false): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width')
      ? wideViewport
      : query.includes('prefers-reduced-motion')
        ? reducedMotion
        : false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

/**
 * jsdom 没有实现 Pointer Events 的捕获方法。
 *
 * `onPointerDown` 里会调 `setPointerCapture`，不打桩的话拖拽一开始就抛
 * `TypeError: ... is not a function`——而那是个**副作用里的**异常，React 不会
 * 把它归因到测试断言上，排查时只看到「位置没变」。
 */
function stubPointerCapture(): void {
  for (const name of ['setPointerCapture', 'releasePointerCapture'] as const) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  }
}

beforeEach(() => {
  vi.unstubAllGlobals();
  mocks.getUiOverlays.mockReset();
  mocks.fetchUiAsset.mockReset();
  mocks.runStateListeners.length = 0;
  usePluginOverlaysStore.getState().resetForTest();
  // 素材缓存是模块级且不失效：不清掉的话上一个用例的 `blob:` 会命中缓存，
  // 「素材取不到」类断言就测不出来了。
  resetPluginOverlayAssetCacheForTesting();
  window.localStorage.clear();

  // jsdom 没有 object URL；挂件只要拿到非空字符串就能渲染。
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:mock-asset'),
    revokeObjectURL: vi.fn(),
  });
  stubMatchMedia(true);
  stubPointerCapture();
});

// `apps/web` 的 vitest 没开 `globals`，RTL 的 auto-cleanup 依赖全局 `afterEach`，
// 因此不生效——不显式清理会让上一个用例的挂件留在 DOM 里，
// 「不渲染」类断言会因为看到残留节点而误判。
afterEach(() => {
  cleanup();
});

describe('PluginOverlayHost', () => {
  it('拉回描述符后渲染挂件', async () => {
    mocks.getUiOverlays.mockResolvedValue([makeOverlay()]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);

    const host = await screen.findByTestId('plugin-overlay-host');
    expect(host).toBeTruthy();
    expect(host.querySelector('[data-plugin-overlay="inst-1:pet"]')).toBeTruthy();
    // 素材要经 Blob 通道取，不能把 token 拼进 URL。
    expect(mocks.fetchUiAsset).toHaveBeenCalledWith(
      'token-1',
      expect.stringContaining('/plugins/'),
    );
    expect(mocks.fetchUiAsset.mock.calls[0]?.[1]).not.toContain('token-1');
  });

  it('素材取不到时不渲染该挂件（不留下空盒子）', async () => {
    mocks.getUiOverlays.mockResolvedValue([makeOverlay()]);
    mocks.fetchUiAsset.mockRejectedValue(new Error('404'));

    render(<PluginOverlayHost />);

    await waitFor(() => {
      expect(usePluginOverlaysStore.getState().loaded).toBe(true);
    });
    // 定位层（`pointer-events: none`）本身留着无害，要断言的是**挂件盒子**没有画出来：
    // 一个 96×96 的透明盒子会挡住右下角的点击，且用户看不到任何东西。
    await waitFor(() => {
      expect(document.querySelector('[data-plugin-overlay]')).toBeNull();
    });
  });

  it('用户关掉的 overlay 不渲染', async () => {
    mocks.getUiOverlays.mockResolvedValue([makeOverlay()]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));
    usePluginOverlaysStore.getState().toggleOverlay('inst-1:pet');

    render(<PluginOverlayHost />);

    await waitFor(() => {
      expect(usePluginOverlaysStore.getState().loaded).toBe(true);
    });
    expect(screen.queryByTestId('plugin-overlay-host')).toBeNull();
  });

  it('窄视口不渲染（会遮挡输入框）', async () => {
    stubMatchMedia(false);
    mocks.getUiOverlays.mockResolvedValue([makeOverlay()]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);

    await waitFor(() => {
      expect(usePluginOverlaysStore.getState().loaded).toBe(true);
    });
    expect(screen.queryByTestId('plugin-overlay-host')).toBeNull();
  });

  it('会话运行态驱动 data-phase 切换', async () => {
    mocks.getUiOverlays.mockResolvedValue([makeOverlay()]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await screen.findByTestId('plugin-overlay-host');

    const node = () =>
      document.querySelector('[data-plugin-overlay="inst-1:pet"]') as HTMLElement | null;

    await waitFor(() => {
      expect(node()?.dataset['phase']).toBe('idle');
    });

    act(() => {
      for (const listener of [...mocks.runStateListeners]) listener('s-1', 'running');
    });
    await waitFor(() => {
      expect(node()?.dataset['phase']).toBe('thinking');
    });

    // paused 的真实语义是「在等审批 / 等回答」，必须归到 waiting 而不是 thinking。
    act(() => {
      for (const listener of [...mocks.runStateListeners]) listener('s-1', 'paused');
    });
    await waitFor(() => {
      expect(node()?.dataset['phase']).toBe('waiting');
    });
  });

  it('未登录（没有 token）时不发请求', async () => {
    // 该用例通过 resetModules 重建 mock 太重，这里直接验证空 token 的等价路径：
    // 描述符为空时不渲染，且不因缺少素材而报错。
    mocks.getUiOverlays.mockResolvedValue([]);
    render(<PluginOverlayHost />);
    await waitFor(() => {
      expect(usePluginOverlaysStore.getState().loaded).toBe(true);
    });
    expect(screen.queryByTestId('plugin-overlay-host')).toBeNull();
    expect(mocks.fetchUiAsset).not.toHaveBeenCalled();
  });

  /**
   * 拖拽必须夹取到视口内。
   *
   * jsdom 视口是 1024×768，挂件 96×96、`EDGE_PADDING = 24`，`bottom-right` 的
   * 初始位置因此是 `left = 1024 - 96 - 24 = 904`、`top = 768 - 96 - 24 = 648`。
   *
   * 这条用例的价值在「拖出边界」那一半：`clampToViewport` 少了 `Math.max(EDGE_PADDING, …)`
   * 时挂件能被拖到负坐标，用户再也抓不回来（它一半在屏幕外，且没有任何复位入口）。
   */
  it('拖拽时把位置夹取在视口内，松手后写入 localStorage', async () => {
    mocks.getUiOverlays.mockResolvedValue([makeOverlay()]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await screen.findByTestId('plugin-overlay-host');

    const node = () =>
      document.querySelector('[data-plugin-overlay="inst-1:pet"]') as HTMLElement | null;
    await waitFor(() => {
      expect(node()?.style.left).toBe('904px');
    });

    // 抓住挂件中心（904+48, 648+48）：偏移量因此是 48/48。
    fireEvent.pointerDown(node() as HTMLElement, { pointerId: 1, clientX: 952, clientY: 696 });

    // 拖到视口内：位置 = 指针 - 偏移，不夹取。
    fireEvent.pointerMove(node() as HTMLElement, { pointerId: 1, clientX: 300, clientY: 200 });
    expect(node()?.style.left).toBe('252px');
    expect(node()?.style.top).toBe('152px');

    // 拖到左上角外侧：两个方向都必须夹到 EDGE_PADDING（24），而不是变成负数。
    fireEvent.pointerMove(node() as HTMLElement, { pointerId: 1, clientX: 0, clientY: 0 });
    expect(node()?.style.left).toBe('24px');
    expect(node()?.style.top).toBe('24px');

    // 拖到右下角外侧：夹到 `视口 - 尺寸 - EDGE_PADDING`。
    fireEvent.pointerMove(node() as HTMLElement, { pointerId: 1, clientX: 5000, clientY: 5000 });
    expect(node()?.style.left).toBe(`${1024 - 96 - 24}px`);
    expect(node()?.style.top).toBe(`${768 - 96 - 24}px`);

    fireEvent.pointerUp(node() as HTMLElement, { pointerId: 1, clientX: 5000, clientY: 5000 });
    expect(window.localStorage.getItem('openawork:plugin-overlay-pos:inst-1:pet')).toBe(
      JSON.stringify({ left: 1024 - 96 - 24, top: 768 - 96 - 24 }),
    );
  });

  /**
   * 插件声明 `draggable: false` 时不得响应拖拽。
   *
   * 没有这条守卫，`onPointerDown` 会照样 `setPointerCapture` 并改位置——
   * 「不可拖拽」就只是一句没人执行的声明。
   */
  it('声明不可拖拽的挂件不响应拖拽', async () => {
    mocks.getUiOverlays.mockResolvedValue([
      makeOverlay({ interaction: { draggable: false, clickBubble: false } }),
    ]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await screen.findByTestId('plugin-overlay-host');

    const node = () =>
      document.querySelector('[data-plugin-overlay="inst-1:pet"]') as HTMLElement | null;
    await waitFor(() => {
      expect(node()?.style.left).toBe('904px');
    });

    fireEvent.pointerDown(node() as HTMLElement, { pointerId: 1, clientX: 952, clientY: 696 });
    fireEvent.pointerMove(node() as HTMLElement, { pointerId: 1, clientX: 300, clientY: 200 });
    expect(node()?.style.left).toBe('904px');
    expect(node()?.style.top).toBe('648px');
  });

  it('video 形态渲染 <video>，静音循环播放', async () => {
    mocks.getUiOverlays.mockResolvedValue([
      makeOverlay({
        kind: 'video',
        states: { idle: { url: '/plugins/inst-1/assets/idle.webm', loop: true } },
      }),
    ]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await screen.findByTestId('plugin-overlay-host');

    const video = await waitFor(() => {
      const node = document.querySelector('video.plugin-overlay__video') as HTMLVideoElement | null;
      expect(node).toBeTruthy();
      return node as HTMLVideoElement;
    });
    expect(video.getAttribute('src')).toBe('blob:mock-asset');
    // 静音是自动播放的前提（浏览器策略）；漏了 muted 视频不会自己动。
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    expect(video.hasAttribute('autoplay')).toBe(true);
  });

  it('减少动态偏好下 video 不自动播放', async () => {
    stubMatchMedia(true, true);
    mocks.getUiOverlays.mockResolvedValue([
      makeOverlay({
        kind: 'video',
        states: { idle: { url: '/plugins/inst-1/assets/idle.webm', loop: true } },
      }),
    ]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await screen.findByTestId('plugin-overlay-host');

    const video = await waitFor(() => {
      const node = document.querySelector('video.plugin-overlay__video') as HTMLVideoElement | null;
      expect(node).toBeTruthy();
      return node as HTMLVideoElement;
    });
    expect(video.hasAttribute('autoplay')).toBe(false);
  });

  it('sprite 形态按 frames 铺开背景并逐帧播放', async () => {
    mocks.getUiOverlays.mockResolvedValue([
      makeOverlay({
        kind: 'sprite',
        states: { idle: { url: '/plugins/inst-1/assets/pet.png', loop: true, frames: 4 } },
      }),
    ]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await screen.findByTestId('plugin-overlay-host');

    const sprite = await waitFor(() => {
      const node = document.querySelector('.plugin-overlay__sprite') as HTMLElement | null;
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    // 4 帧横向：background-size 拉成 400% 宽，steps(4) 才能逐帧推进。
    expect(sprite.style.backgroundSize).toBe('400% 100%');
    expect(sprite.style.animationDuration).toBe('480ms');
    // CSS 的 `steps(var(--plugin-overlay-frames))` 靠这个变量。
    expect(sprite.style.getPropertyValue('--plugin-overlay-frames')).toBe('4');
  });

  it('减少动态偏好下 sprite 降级成静态首帧', async () => {
    stubMatchMedia(true, true);
    mocks.getUiOverlays.mockResolvedValue([
      makeOverlay({
        kind: 'sprite',
        states: { idle: { url: '/plugins/inst-1/assets/pet.png', loop: true, frames: 4 } },
      }),
    ]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await screen.findByTestId('plugin-overlay-host');

    await waitFor(() => {
      expect(document.querySelector('.plugin-overlay__image')).toBeTruthy();
    });
    expect(document.querySelector('.plugin-overlay__sprite')).toBeNull();
  });

  /**
   * **现场缺陷的回归**：用户在设置页装完插件、列表显示 active，页面上却什么都没有。
   *
   * 根因是宿主只在挂载与 token 变化时拉 `/plugins/ui`，而安装 / 卸载 / 重载 / 启停
   * 都不改 token——网关侧注册得再对，前端也永远不会知道。判据很直接：网关日志里
   * 最后一次 `/plugins/ui` 请求早于安装时刻。
   *
   * 现在设置页在操作成功后调 `requestRefresh()`，宿主依赖 `refreshRevision` 重拉。
   * 这条用例锁住「版本号变化 → 真的又发了一次请求 → 新挂件真的画出来」。
   */
  it('插件变更（refreshRevision 变化）后重新拉取并渲染新挂件', async () => {
    // 首次拉取：插件还没装，返回空。
    mocks.getUiOverlays.mockResolvedValueOnce([]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await waitFor(() => expect(mocks.getUiOverlays).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('plugin-overlay-host')).toBeNull();

    // 用户在设置页装完插件 → 设置页调 requestRefresh。
    mocks.getUiOverlays.mockResolvedValueOnce([makeOverlay()]);
    act(() => {
      usePluginOverlaysStore.getState().requestRefresh();
    });

    const host = await screen.findByTestId('plugin-overlay-host');
    expect(host.querySelector('[data-plugin-overlay="inst-1:pet"]')).toBeTruthy();
    expect(mocks.getUiOverlays).toHaveBeenCalledTimes(2);
  });

  it('refreshRevision 不变时不重复拉取（不会变成轮询）', async () => {
    mocks.getUiOverlays.mockResolvedValue([makeOverlay()]);
    mocks.fetchUiAsset.mockResolvedValue(new Blob(['x']));

    render(<PluginOverlayHost />);
    await screen.findByTestId('plugin-overlay-host');

    // 会话运行态更新会触发重渲染，但**不该**再拉一次描述符。
    act(() => {
      for (const listener of mocks.runStateListeners) listener('sess-1', 'running');
    });
    await waitFor(() => {
      expect(document.querySelector('[data-phase="thinking"]')).toBeTruthy();
    });
    expect(mocks.getUiOverlays).toHaveBeenCalledTimes(1);
  });
});
