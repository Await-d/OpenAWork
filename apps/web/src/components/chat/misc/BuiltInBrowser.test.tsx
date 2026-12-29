// @vitest-environment jsdom

import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserLiveCallbacks, BrowserLiveStatus } from '@openAwork/web-client';
import { BuiltInBrowser } from './BuiltInBrowser.js';
import { COMPOSER_INSERT_EVENT } from './browser/browser-clipboard.js';
import { requestBrowserOpen } from './browser/browser-open-request.js';
import {
  BROWSER_PREVIEW_SHORTCUTS,
  browserPreviewShortcutTitle,
  type BrowserPreviewShortcutId,
} from './browser/hooks/use-browser-preview-shortcuts.js';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';

const STORAGE_KEY_PREFIX = 'openawork:builtin-browser:tabs:v1';
const LEGACY_DEFAULT_URL = 'http://localhost:3000';

/** 控制台按钮 title 由快捷键描述符派生，测试与实现共用同一份文案。 */
const consoleTitleOpen = browserPreviewShortcutTitle('打开控制台', 'toggleConsole');

const liveMocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  connect: vi.fn(),
  installBrowser: vi.fn(),
  getInstallStatus: vi.fn(),
}));

/**
 * Tauri 原生 webview 的模块替身：Tauri 模式下 `useTauriWebview` 会动态 import
 * 这些模块。测试只关心采集链路，这里让创建流程安静完成（不触发 created/error
 * 回调），避免真实 Tauri API 在 jsdom 里抛错。
 */
const tauriMocks = vi.hoisted(() => {
  class FakeWebview {
    readonly close = vi.fn(async (): Promise<void> => undefined);
    readonly setPosition = vi.fn(async (_position: unknown): Promise<void> => undefined);
    readonly setSize = vi.fn(async (_size: unknown): Promise<void> => undefined);

    once(_event: string, _handler: unknown): Promise<() => void> {
      return Promise.resolve(() => undefined);
    }
  }
  return { FakeWebview };
});

vi.mock('@tauri-apps/api/webview', () => ({ Webview: tauriMocks.FakeWebview }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main' }) }));
vi.mock('@tauri-apps/api/dpi', () => ({
  LogicalPosition: class LogicalPosition {
    constructor(
      public readonly x: number,
      public readonly y: number,
    ) {}
  },
  LogicalSize: class LogicalSize {
    constructor(
      public readonly width: number,
      public readonly height: number,
    ) {}
  },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (): Promise<boolean> => true) }));

vi.mock('@openAwork/web-client', () => ({
  HttpError: class HttpError extends Error {
    constructor(
      message: string,
      public readonly status: number,
      public readonly data?: unknown,
    ) {
      super(message);
    }
  },
  createBrowserLiveClient: () => ({
    getStatus: liveMocks.getStatus,
    connect: liveMocks.connect,
    start: vi.fn(),
    stop: vi.fn(),
    screenshot: vi.fn(),
    installBrowser: liveMocks.installBrowser,
    getInstallStatus: liveMocks.getInstallStatus,
  }),
  // 工作区索引版本轮询（预览自动刷新）依赖它；返回稳定版本，避免触发重载。
  createWorkspaceClient: () => ({
    getFileIndexVersion: vi.fn(async () => ({ root: '', version: 0 })),
  }),
}));

beforeEach(() => {
  localStorage.clear();
  liveMocks.getStatus.mockReset();
  liveMocks.connect.mockReset();
  liveMocks.installBrowser.mockReset();
  liveMocks.getInstallStatus.mockReset();
  useAuthStore.setState({ accessToken: null });
});

afterEach(() => {
  cleanup();
  useAuthStore.setState({ accessToken: null });
});

describe('BuiltInBrowser · 设备预设持久化', () => {
  const WS = 'E:\\01.Projects\\OpenAWork';

  /** 选中的设备预设必须写进 UI store（随工作台现场同步），而不是只活在组件状态里。 */
  it('切换设备预设写进 UI store，刷新后仍是同一个预设', () => {
    useUIStateStore.setState({ browserDevicePresetId: 'responsive' });
    const view = render(<BuiltInBrowser workspacePath={WS} />);

    const select = screen.getByLabelText('设备预设') as HTMLSelectElement;
    expect(select.value).toBe('responsive');

    fireEvent.change(select, { target: { value: 'phone-375' } });

    expect(useUIStateStore.getState().browserDevicePresetId).toBe('phone-375');
    expect((screen.getByLabelText('设备预设') as HTMLSelectElement).value).toBe('phone-375');

    // 模拟刷新：卸载后重新挂载，预设仍然生效（值来自 store，不是组件局部状态）。
    view.unmount();
    render(<BuiltInBrowser workspacePath={WS} />);
    expect((screen.getByLabelText('设备预设') as HTMLSelectElement).value).toBe('phone-375');
  });

  /** 已下线 / 脏数据的预设 id 不能把下拉框变成空值：读的时候统一收敛回默认档。 */
  it('未知的设备预设 id 收敛回默认档', () => {
    useUIStateStore.setState({ browserDevicePresetId: 'device-that-no-longer-exists' });

    render(<BuiltInBrowser workspacePath={WS} />);

    expect((screen.getByLabelText('设备预设') as HTMLSelectElement).value).toBe('responsive');
  });
});

describe('BuiltInBrowser · 标签持久化', () => {
  const WS = 'E:\\01.Projects\\OpenAWork';
  const KEY = `openawork:builtin-browser:tabs:v1:${WS}`;

  it('同步挂载时能恢复上次的标签与地址', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 1,
        activeTabId: 'tab-keep',
        tabs: [
          {
            id: 'tab-keep',
            url: 'https://example.test/kept',
            title: 'Kept',
            history: ['https://example.test/kept'],
            historyIndex: 0,
          },
        ],
      }),
    );

    render(<BuiltInBrowser workspacePath={WS} />);

    expect(screen.getByDisplayValue('https://example.test/kept')).toBeTruthy();
  });

  /**
   * 冷启动的关键回归：`workspacePath` 先是 `null`（工作目录尚未解析），随后才有值。
   *
   * 旧实现在 `null` 阶段按 `__default__` 读（读不到），于是新建一个空白标签，并在
   * 真实路径到位后把这个占位标签**写进了真实 workspace 的 key**，把历史覆盖掉
   * ——用户看到的就是「重启后什么都没有了」。
   */
  it('workspace 晚就绪时不会覆盖已有历史', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 1,
        activeTabId: 'tab-a',
        tabs: [
          {
            id: 'tab-a',
            url: 'https://example.test/important',
            title: 'Important',
            history: ['https://example.test/important'],
            historyIndex: 0,
          },
        ],
      }),
    );

    const view = render(<BuiltInBrowser workspacePath={null} />);
    // 就绪前不做任何落盘：真实 key 必须原封不动。
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').tabs?.[0]?.url).toBe(
      'https://example.test/important',
    );

    view.rerender(<BuiltInBrowser workspacePath={WS} />);

    // 就绪后读回真实历史，而不是占位空白标签。
    expect(screen.getByDisplayValue('https://example.test/important')).toBeTruthy();
    // 关键断言：历史没有被占位标签覆盖（覆盖发生在写盘，不在渲染）。
    const persisted = JSON.parse(localStorage.getItem(KEY) ?? '{}') as {
      tabs?: Array<{ url: string }>;
    };
    expect(persisted.tabs?.map((tab) => tab.url)).toEqual(['https://example.test/important']);
  });

  /**
   * 早期版本把标签误写进 `__default__` 桶：就绪时迁移回来，避免历史彻底消失。
   */
  it('把误写进 __default__ 桶的历史迁移到真实 workspace', () => {
    localStorage.setItem(
      'openawork:builtin-browser:tabs:v1:__default__',
      JSON.stringify({
        version: 1,
        activeTabId: 'tab-lost',
        tabs: [
          {
            id: 'tab-lost',
            url: 'https://example.test/lost',
            title: 'Lost',
            history: ['https://example.test/lost'],
            historyIndex: 0,
          },
        ],
      }),
    );

    render(<BuiltInBrowser workspacePath={WS} />);

    expect(screen.getByDisplayValue('https://example.test/lost')).toBeTruthy();
    // 迁移后临时桶被清掉，真实桶拿到数据。
    expect(localStorage.getItem('openawork:builtin-browser:tabs:v1:__default__')).toBeNull();
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').tabs?.[0]?.url).toBe(
      'https://example.test/lost',
    );
  });

  it('标签图标会被持久化', () => {
    render(<BuiltInBrowser workspacePath={WS} previewUrl="http://localhost:5173" />);

    const raw = localStorage.getItem(KEY);
    expect(raw).not.toBeNull();
    const persisted = JSON.parse(raw ?? '{}') as { tabs?: Array<{ faviconUrl?: string }> };
    expect(persisted.tabs?.[0]?.faviconUrl).toBe('http://localhost:5173/favicon.ico');
  });
});

describe('BuiltInBrowser', () => {
  it('新标签页展示开始页而不是白板，地址栏不再显示 about:blank', () => {
    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    // 开始页铺在占位 iframe 之上；iframe 本身仍停在占位页，避免请求网关根路径。
    expect(screen.getByTestId('browser-start-page')).toBeTruthy();
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('about:blank');

    const addressInput = screen.getByPlaceholderText('输入网址或搜索…') as HTMLInputElement;
    expect(addressInput.value).toBe('');
  });

  /**
   * 回归：输入法组合态下按 Enter 属于「确认候选词」，不能当成地址栏导航。
   *
   * 中文 / 日文输入法选词时回车会冒泡到地址栏 keydown，若不加组合态守卫，
   * 半成品网址会被直接提交出去。
   */
  it('IME 组合态下按 Enter 不导航，普通 Enter 才导航', () => {
    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    const input = screen.getByPlaceholderText('输入网址或搜索…');
    fireEvent.change(input, { target: { value: 'example.test' } });

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('about:blank');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('https://example.test');
  });

  /**
   * 回归：地址栏最常见的手输地址是本地 dev server（`主机:端口`）。
   *
   * 旧解析只把「含点的域名」当地址，`localhost:5173` / `127.0.0.1:3000` /
   * `192.168.x.x:8080` 全被塞进搜索引擎——用户看到的就是「输入自定义地址被重定向」。
   */
  it('地址栏输入 主机:端口 时按地址打开而不是搜索', () => {
    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    const input = screen.getByPlaceholderText('输入网址或搜索…');
    fireEvent.change(input, { target: { value: 'localhost:5173' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('http://localhost:5173');
    expect(screen.getByDisplayValue('http://localhost:5173')).toBeTruthy();
  });

  /**
   * 回归：预览空态提交新地址必须真的打开它。
   *
   * `previewUrl` 只在「值变化」时导航（刷新时不能覆盖已恢复的现场），而首次挂载时
   * 组件优先恢复 localStorage 里的旧标签。于是只写地址桶不发一次性请求的宿主，
   * 会让该 workspace 第一次访问过的地址永久赢下之后所有输入——现象就是「输入什么
   * 都被重定向回上次那个页面」。这里锁住一次性请求（`requestBrowserOpen`）能覆盖它。
   */
  it('一次性打开请求会覆盖持久化标签里的旧地址', async () => {
    const workspacePath = 'E:\\01.Projects\\OpenAWork';
    localStorage.setItem(
      `openawork:builtin-browser:tabs:v1:${workspacePath}`,
      JSON.stringify({
        version: 1,
        tabs: [
          {
            id: 'old-tab',
            url: 'http://localhost:1111',
            title: 'old',
            history: ['http://localhost:1111'],
            historyIndex: 0,
          },
        ],
        activeTabId: 'old-tab',
      }),
    );

    render(<BuiltInBrowser workspacePath={workspacePath} />);
    // 既有行为：挂载时恢复上次现场。
    expect(screen.getByDisplayValue('http://localhost:1111')).toBeTruthy();

    act(() => {
      requestBrowserOpen(workspacePath, 'http://localhost:2222', 'currentTab');
    });

    await waitFor(() => {
      expect(screen.getByDisplayValue('http://localhost:2222')).toBeTruthy();
    });
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('http://localhost:2222');
  });

  /**
   * 回归：关掉最后一个标签必须重建内容区。
   *
   * 旧实现只重置 `tabs`、没有同步 `activeTabId`，iframe 的 key（含 `activeTabId`）
   * 不变 → 旧文档不会被卸载，页面里的音视频继续播——用户看到的就是
   * 「标签都关了，内容还在放」。
   */
  it('关闭最后一个标签会重建内容区，旧页面被卸载', () => {
    render(
      <BuiltInBrowser
        workspacePath="E:\\01.Projects\\OpenAWork"
        previewUrl="http://localhost:5173"
      />,
    );

    const before = screen.getByTitle('内置浏览器');
    expect(before.getAttribute('src')).toBe('http://localhost:5173');

    fireEvent.click(screen.getByLabelText('关闭标签'));

    const after = screen.getByTitle('内置浏览器');
    // key 变化 → 旧 iframe 节点销毁，页面里的播放随之停止。
    expect(after).not.toBe(before);
    expect(after.getAttribute('src')).toBe('about:blank');
  });

  it('页面内部导航写回地址栏（oaw-navigate）', () => {
    render(
      <BuiltInBrowser
        workspacePath="E:\\01.Projects\\OpenAWork"
        previewUrl="http://localhost:5173"
      />,
    );
    expect(screen.getByDisplayValue('http://localhost:5173')).toBeTruthy();

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'oaw-navigate',
            url: 'http://localhost:5173/about',
            title: 'About',
          },
        }),
      );
    });

    expect(screen.getByDisplayValue('http://localhost:5173/about')).toBeTruthy();
  });

  it('iframe 的新窗口请求在内置浏览器中新建标签，并拒绝非网页协议', () => {
    render(
      <BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" previewUrl="https://a.test" />,
    );

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'oaw-open-tab', url: 'https://b.test/path' },
        }),
      );
    });

    expect(screen.getByDisplayValue('https://b.test/path')).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(2);

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'oaw-open-tab', url: 'javascript:alert(1)' },
        }),
      );
    });

    expect(screen.getAllByRole('tab')).toHaveLength(2);
  });

  it('将已持久化的旧网关默认页迁移为空白页', () => {
    const workspacePath = 'E:\\01.Projects\\OpenAWork';
    localStorage.setItem(
      `${STORAGE_KEY_PREFIX}:${workspacePath}`,
      JSON.stringify({
        version: 1,
        tabs: [
          {
            id: 'legacy-tab',
            url: LEGACY_DEFAULT_URL,
            title: 'localhost:3000',
            history: [LEGACY_DEFAULT_URL],
            historyIndex: 0,
          },
        ],
        activeTabId: 'legacy-tab',
      }),
    );

    render(<BuiltInBrowser workspacePath={workspacePath} />);

    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('about:blank');
    expect(screen.getByTestId('browser-start-page')).toBeTruthy();

    const addressInput = screen.getByPlaceholderText('输入网址或搜索…') as HTMLInputElement;
    expect(addressInput.value).toBe('');
  });

  /**
   * 网络上报是分三段（request → response → body）到达的，宿主必须按
   * networkId 归并成**一条**记录并把各阶段字段补齐——否则一个请求会占三行，
   * 且响应体会丢失（后到的那条没有请求信息）。
   */
  it('同一个网络请求的三段上报归并成一条记录', async () => {
    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);
    fireEvent.click(screen.getByTitle(consoleTitleOpen));

    const base = {
      type: 'oaw-network',
      networkId: 'net-42',
      source: 'fetch',
      method: 'POST',
      url: 'http://localhost:3000/api/login',
    };
    const emit = (payload: Record<string, unknown>): void => {
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data: { ...base, ...payload } }));
      });
    };

    emit({
      requestHeaders: { 'content-type': 'application/json' },
      requestBody: '{"user":"ada"}',
    });
    emit({ status: 200, statusText: 'OK', ok: true, durationMs: 12 });
    emit({ responseBody: '{"token":"abc"}' });

    await waitFor(() => expect(screen.getAllByTestId('console-entry').length).toBe(1));
    expect(screen.getByText(/⟵ 200 POST http:\/\/localhost:3000\/api\/login/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    // 请求体来自第一阶段、响应体来自第三阶段，都要在同一行里能找到。
    expect(screen.getAllByText(/ada/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/token/).length).toBeGreaterThan(0);
    expect(screen.getByText('请求')).toBeTruthy();
    expect(screen.getByText('响应')).toBeTruthy();
  });

  it('网络请求失败时记录错误原因而不是留在请求中', async () => {
    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);
    fireEvent.click(screen.getByTitle(consoleTitleOpen));

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'oaw-network',
            networkId: 'net-err',
            source: 'fetch',
            method: 'GET',
            url: 'http://localhost:3000/api/missing',
            durationMs: 3,
            errorMessage: 'Failed to fetch',
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByText(/Failed to fetch/)).toBeTruthy());
    expect(screen.getByText(/✗ GET http:\/\/localhost:3000\/api\/missing/)).toBeTruthy();
  });

  it('点击发送错误按钮把控制台错误摘要插入输入框', async () => {
    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    const details: Array<{ text: string; mode: string }> = [];
    const listener = (event: Event): void => {
      details.push((event as CustomEvent<{ text: string; mode: string }>).detail);
    };
    window.addEventListener(COMPOSER_INSERT_EVENT, listener);

    try {
      fireEvent.click(screen.getByTitle(consoleTitleOpen));

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'oaw-console', level: 'error', message: 'boom-error' },
          }),
        );
      });

      await waitFor(() => {
        const sendButton = screen.getByTitle('发送 1 条错误/失败请求到输入框');
        expect((sendButton as HTMLButtonElement).disabled).toBe(false);
      });

      fireEvent.click(screen.getByTitle('发送 1 条错误/失败请求到输入框'));

      expect(details.length).toBe(1);
      expect(details[0]?.text).toContain('boom-error');
    } finally {
      window.removeEventListener(COMPOSER_INSERT_EVENT, listener);
    }
  });

  /**
   * 回归：控制台关闭时的日志只在缓冲里累积，不参与渲染；打开面板后必须一次回填。
   *
   * 旧实现每批（80ms）都把日志写进 React 状态，页面加载时的 console/network 风暴
   * 会持续重渲染整个浏览器 UI，与实时画面绘制、点击反馈抢主线程。
   */
  it('控制台关闭期间的日志仍会累积，打开后一次回填且不影响徽章计数', async () => {
    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    expect(screen.queryAllByTestId('console-entry')).toHaveLength(0);

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'oaw-console', level: 'error', message: 'closed-period-error' },
        }),
      );
    });

    // 关闭状态下只有轻量计数参与渲染：工具栏徽章仍要立刻反映出来。
    await waitFor(() => {
      expect(screen.getByTitle('发送 1 条错误/失败请求到输入框')).toBeTruthy();
    });
    expect(screen.queryAllByTestId('console-entry')).toHaveLength(0);

    fireEvent.click(screen.getByTitle(consoleTitleOpen));

    await waitFor(() => expect(screen.getAllByTestId('console-entry').length).toBe(1));
    expect(screen.getByText(/closed-period-error/)).toBeTruthy();
  });

  it('实时预览不可用（browser-missing）时保持 iframe 路径并给出安装提示', async () => {
    liveMocks.getStatus.mockResolvedValue({
      available: false,
      engine: null,
      screencast: false,
      reason: 'browser-missing',
      installable: true,
      source: null,
      expectedRevision: null,
      executablePath: null,
    } satisfies BrowserLiveStatus);
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });

    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    await waitFor(() => {
      expect(screen.getByText(/安装 Chrome\/Edge/)).toBeTruthy();
    });
    expect(screen.getByText(/npx playwright install chromium/)).toBeTruthy();
    expect(screen.getByTitle('内置浏览器')).toBeTruthy();
    expect(liveMocks.connect).not.toHaveBeenCalled();
  });

  it('实时预览不可用（browser-outdated）时保持 iframe 路径并提示重新安装', async () => {
    liveMocks.getStatus.mockResolvedValue({
      available: false,
      engine: 'chromium',
      screencast: false,
      reason: 'browser-outdated',
      installable: true,
      source: 'managed',
      expectedRevision: '1208',
      executablePath: '/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
    } satisfies BrowserLiveStatus);
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });

    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    await waitFor(() => {
      expect(screen.getByText(/调试浏览器版本与当前 Playwright 不匹配/)).toBeTruthy();
    });
    expect(screen.getByText(/重新执行 npx playwright install chromium/)).toBeTruthy();
    expect(screen.getByTitle('内置浏览器')).toBeTruthy();
    expect(liveMocks.connect).not.toHaveBeenCalled();
  });

  it('browser-missing 且可安装时展示安装按钮，仅在点击后触发安装与轮询', async () => {
    liveMocks.getStatus.mockResolvedValue({
      available: false,
      engine: null,
      screencast: false,
      reason: 'browser-missing',
      installable: true,
      source: null,
      expectedRevision: null,
      executablePath: null,
    } satisfies BrowserLiveStatus);
    liveMocks.installBrowser.mockResolvedValue(undefined);
    liveMocks.getInstallStatus.mockResolvedValue({
      state: 'running',
      startedAt: 1,
      finishedAt: null,
      tailLog: ['正在下载 chromium 50%'],
      error: null,
      browsersPath: '/data/browsers',
    });
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });

    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    const button = await screen.findByRole('button', { name: '安装调试浏览器' });
    expect(liveMocks.installBrowser).not.toHaveBeenCalled();
    expect(liveMocks.getInstallStatus).not.toHaveBeenCalled();

    fireEvent.click(button);

    await waitFor(() => expect(liveMocks.installBrowser).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId('browser-install-progress').textContent).toContain(
        '正在下载 chromium 50%',
      ),
    );
  });

  it('安装成功后重探可用性（无需刷新页面）', async () => {
    const missing = {
      available: false,
      engine: null,
      screencast: false,
      reason: 'browser-missing',
      installable: true,
      source: null,
      expectedRevision: null,
      executablePath: null,
    } satisfies BrowserLiveStatus;
    liveMocks.getStatus.mockResolvedValue(missing);
    liveMocks.installBrowser.mockResolvedValue(undefined);
    liveMocks.getInstallStatus.mockResolvedValue({
      state: 'succeeded',
      startedAt: 1,
      finishedAt: 2,
      tailLog: ['done'],
      error: null,
      browsersPath: '/data/browsers',
    });
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });

    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);
    const button = await screen.findByRole('button', { name: '安装调试浏览器' });
    const statusCallsBefore = liveMocks.getStatus.mock.calls.length;

    fireEvent.click(button);

    await waitFor(() => expect(screen.getByRole('button', { name: '已安装' })).toBeTruthy());
    // 安装成功后 hook 递增 nonce，可用性 effect 必须重新请求 /browser-live/status。
    await waitFor(() =>
      expect(liveMocks.getStatus.mock.calls.length).toBeGreaterThan(statusCallsBefore),
    );
  });

  it('安装失败（CLI 不可用）时展示错误与手动命令', async () => {
    liveMocks.getStatus.mockResolvedValue({
      available: false,
      engine: null,
      screencast: false,
      reason: 'browser-missing',
      installable: true,
      source: null,
      expectedRevision: null,
      executablePath: null,
    } satisfies BrowserLiveStatus);
    liveMocks.installBrowser.mockResolvedValue(undefined);
    liveMocks.getInstallStatus.mockResolvedValue({
      state: 'unavailable',
      startedAt: null,
      finishedAt: 2,
      tailLog: [],
      error: '当前运行环境未内置 Playwright 安装器',
      browsersPath: null,
    });
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });

    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);
    fireEvent.click(await screen.findByRole('button', { name: '安装调试浏览器' }));

    await waitFor(() => {
      const error = screen.getByTestId('browser-install-error');
      expect(error.textContent).toContain('未内置 Playwright 安装器');
      expect(error.textContent).toContain('npx playwright install chromium');
    });
  });

  it('disabled runtime 时不展示安装按钮', async () => {
    liveMocks.getStatus.mockResolvedValue({
      available: false,
      engine: null,
      screencast: false,
      reason: 'browser live view is disabled in this runtime',
    } satisfies BrowserLiveStatus);
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });

    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    await waitFor(() => expect(screen.getByText(/OPENAWORK_BROWSER_LIVE=1/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /安装调试浏览器/ })).toBeNull();
  });

  it('工具栏控件的 title 与快捷键浮层共用 BROWSER_PREVIEW_SHORTCUTS，不会漂移', () => {
    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    const controlTitles: ReadonlyArray<readonly [string, BrowserPreviewShortcutId]> = [
      ['刷新', 'reload'],
      ['打开控制台', 'toggleConsole'],
      ['放大', 'zoomIn'],
      ['缩小', 'zoomOut'],
      ['重置缩放为 100%', 'zoomReset'],
      ['设备预设：模拟目标设备的视口尺寸', 'cycleDevicePreset'],
    ];
    for (const [base, id] of controlTitles) {
      expect(
        screen.getByTitle(browserPreviewShortcutTitle(base, id)),
        `${id} 控件应展示组合键`,
      ).toBeTruthy();
    }

    // 提示不再常驻占位：默认收起，点击键盘图标才展开浮层。
    expect(screen.queryByTestId('browser-shortcut-hints')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '预览快捷键' }));
    const hints = screen.getByTestId('browser-shortcut-hints');
    expect(hints.textContent).toContain('预览聚焦时可用');
    for (const shortcut of BROWSER_PREVIEW_SHORTCUTS) {
      expect(hints.textContent).toContain(shortcut.label);
      expect(hints.textContent).toContain(shortcut.combination);
    }

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('browser-shortcut-hints')).toBeNull();
  });

  it('根节点在 flex 宿主中可增长且允许收缩，避免内容区被 chrome 挤成 0', () => {
    const view = render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    // jsdom 没有布局引擎，这里钉住的是「宿主高度不足时内容区不被 chrome 挤成 0」
    // 所依赖的契约：flex-grow 吃掉剩余高度、min-height/min-width 允许真正收缩。
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.style.flexGrow).toBe('1');
    expect(root.style.flexShrink).toBe('1');
    expect(root.style.minHeight).toBe('0px');
    expect(root.style.minWidth).toBe('0px');
  });
});

/**
 * 标签打开 / 关闭的回归：tabs 与 activeTabId 必须原子更新。
 *
 * 旧实现把 `setActiveTabId` 放进 `setTabs` 的 updater 里——React 要求 updater 是纯函数，
 * StrictMode 下会双调用、并发渲染下可能重放，后果是新标签没有被激活（所有标签都不带
 * `aria-selected=true`），随后地址栏导航写不到任何标签上，关闭标签也无法切换激活项。
 * 桌面端 dev 入口带 StrictMode，这里必须用 StrictMode 包住渲染才能锁住该行为。
 */
describe('BuiltInBrowser · 标签打开与关闭', () => {
  const WS = 'E:\\01.Projects\\OpenAWork';

  function navigateViaAddress(url: string): void {
    const input = screen.getByPlaceholderText('输入网址或搜索…');
    fireEvent.change(input, { target: { value: url } });
    fireEvent.keyDown(input, { key: 'Enter' });
  }

  function tabSnapshot(): Array<{ title: string | null; selected: string | null }> {
    return screen.getAllByRole('tab').map((tab) => ({
      title: tab.getAttribute('title'),
      selected: tab.getAttribute('aria-selected'),
    }));
  }

  it('StrictMode 下新建、导航与关闭标签始终保持激活标签一致', () => {
    render(
      <StrictMode>
        <BuiltInBrowser workspacePath={WS} />
      </StrictMode>,
    );

    navigateViaAddress('https://a.test');
    expect(tabSnapshot()).toEqual([{ title: 'https://a.test', selected: 'true' }]);

    fireEvent.click(screen.getByTitle('新建标签页'));
    expect(tabSnapshot()).toEqual([
      { title: 'https://a.test', selected: 'false' },
      { title: 'about:blank', selected: 'true' },
    ]);
    expect(screen.getByTestId('browser-start-page')).toBeTruthy();
    expect((screen.getByPlaceholderText('输入网址或搜索…') as HTMLInputElement).value).toBe('');

    // 新标签必须真的是激活标签：地址栏导航只作用于它，不能改到上一个标签。
    navigateViaAddress('https://b.test');
    expect(tabSnapshot()).toEqual([
      { title: 'https://a.test', selected: 'false' },
      { title: 'https://b.test', selected: 'true' },
    ]);
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('https://b.test');

    // 关闭当前激活标签：回落到左侧标签，地址栏与 iframe 一起切换。
    const activeTab = screen.getByTitle('https://b.test');
    fireEvent.click(activeTab.querySelector('button')!);
    expect(tabSnapshot()).toEqual([{ title: 'https://a.test', selected: 'true' }]);
    expect((screen.getByPlaceholderText('输入网址或搜索…') as HTMLInputElement).value).toBe(
      'https://a.test',
    );
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('https://a.test');

    // 关闭最后一个标签：重建为空白新标签并保持激活态。
    fireEvent.click(screen.getByLabelText('关闭标签'));
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getAllByRole('tab')[0]?.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('browser-start-page')).toBeTruthy();
  });

  it('StrictMode 下右键菜单的关闭右侧 / 关闭其他标签能正确更新激活标签', () => {
    render(
      <StrictMode>
        <BuiltInBrowser workspacePath={WS} />
      </StrictMode>,
    );

    navigateViaAddress('https://a.test');
    fireEvent.click(screen.getByTitle('新建标签页'));
    navigateViaAddress('https://b.test');
    fireEvent.click(screen.getByTitle('新建标签页'));
    navigateViaAddress('https://c.test');

    // 激活标签 c 位于 b 右侧：关闭右侧标签后应回落到命中的 b。
    fireEvent.contextMenu(screen.getByTitle('https://b.test'));
    fireEvent.click(screen.getByRole('menuitem', { name: '关闭右侧标签' }));
    expect(tabSnapshot()).toEqual([
      { title: 'https://a.test', selected: 'false' },
      { title: 'https://b.test', selected: 'true' },
    ]);
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('https://b.test');

    // 关闭其他标签：只保留 a 并激活它。
    fireEvent.contextMenu(screen.getByTitle('https://a.test'));
    fireEvent.click(screen.getByRole('menuitem', { name: '关闭其他标签' }));
    expect(tabSnapshot()).toEqual([{ title: 'https://a.test', selected: 'true' }]);
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('https://a.test');
  });

  it('外部 newTab 打开请求会新建标签并激活它', () => {
    render(<BuiltInBrowser workspacePath={WS} previewUrl="https://a.test" />);
    expect(tabSnapshot()).toEqual([{ title: 'https://a.test', selected: 'true' }]);

    act(() => {
      window.dispatchEvent(
        new CustomEvent('openawork:browser:open-url', {
          detail: { url: 'https://b.test', mode: 'newTab' },
        }),
      );
    });

    expect(tabSnapshot()).toEqual([
      { title: 'https://a.test', selected: 'false' },
      { title: 'https://b.test', selected: 'true' },
    ]);
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('https://b.test');
  });

  it('同一工作区的不同会话各自使用独立的标签历史（切换会话不串页）', () => {
    const keyA = `openawork:builtin-browser:tabs:v1:__session__:session-a`;
    const keyB = `openawork:builtin-browser:tabs:v1:__session__:session-b`;
    const view = render(
      <BuiltInBrowser
        workspacePath={WS}
        browserScopeKey="__session__:session-a"
        previewUrl="https://a.test"
      />,
    );
    expect(tabSnapshot()).toEqual([{ title: 'https://a.test', selected: 'true' }]);

    // 会话 A 里继续浏览到下一页并落盘。
    navigateViaAddress('https://a.test/next');
    expect(JSON.parse(localStorage.getItem(keyA) ?? '{}').tabs?.[0]?.url).toBe(
      'https://a.test/next',
    );
    expect(localStorage.getItem(keyB)).toBeNull();

    // 同一工作区切到会话 B：必须从 B 自己的空桶开始，看不到 A 的页面。
    view.rerender(
      <BuiltInBrowser
        workspacePath={WS}
        browserScopeKey="__session__:session-b"
        previewUrl="https://b.test"
      />,
    );
    expect(tabSnapshot()).toEqual([{ title: 'https://b.test', selected: 'true' }]);
    expect((screen.getByPlaceholderText('输入网址或搜索…') as HTMLInputElement).value).toBe(
      'https://b.test',
    );
    expect(JSON.parse(localStorage.getItem(keyB) ?? '{}').tabs?.[0]?.url).toBe('https://b.test');
    // A 的桶保持原样，没有被 B 的写入覆盖。
    expect(JSON.parse(localStorage.getItem(keyA) ?? '{}').tabs?.[0]?.url).toBe(
      'https://a.test/next',
    );

    // 切回会话 A：恢复 A 自己的激活页；切作用域时 previewUrl 只做基线，不强制导航。
    view.rerender(
      <BuiltInBrowser
        workspacePath={WS}
        browserScopeKey="__session__:session-a"
        previewUrl="https://a.test"
      />,
    );
    expect(tabSnapshot()).toEqual([{ title: 'https://a.test/next', selected: 'true' }]);
  });

  it('一次性打开请求按会话作用域隔离：B 的请求不会落到 A 的标签上', () => {
    vi.useFakeTimers();
    try {
      const view = render(
        <BuiltInBrowser
          workspacePath={WS}
          browserScopeKey="__session__:session-a"
          previewUrl="https://a.test"
        />,
      );
      expect(tabSnapshot()).toEqual([{ title: 'https://a.test', selected: 'true' }]);

      act(() => {
        requestBrowserOpen('__session__:session-b', 'https://b.test', 'newTab');
      });
      act(() => {
        vi.runOnlyPendingTimers();
      });
      // 当前是会话 A：B 的打开请求不得改动 A 的标签。
      expect(tabSnapshot()).toEqual([{ title: 'https://a.test', selected: 'true' }]);

      // 切到会话 B 后才消费 B 自己的打开请求，新标签激活且成为当前页。
      view.rerender(
        <BuiltInBrowser
          workspacePath={WS}
          browserScopeKey="__session__:session-b"
          previewUrl="https://b-native.test"
        />,
      );
      act(() => {
        vi.runOnlyPendingTimers();
      });
      expect(
        tabSnapshot().some((tab) => tab.title === 'https://b.test' && tab.selected === 'true'),
      ).toBe(true);
      expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('https://b.test');
    } finally {
      vi.useRealTimers();
    }
  });

  it('会话作用域不回读旧 workspace 桶的记录', () => {
    localStorage.setItem(
      `openawork:builtin-browser:tabs:v1:${WS}`,
      JSON.stringify({
        version: 1,
        activeTabId: 'legacy',
        tabs: [
          {
            id: 'legacy',
            url: 'https://other-session.test',
            title: 'other',
            history: ['https://other-session.test'],
            historyIndex: 0,
          },
        ],
      }),
    );

    render(
      <BuiltInBrowser
        workspacePath={WS}
        browserScopeKey="__session__:session-c"
        previewUrl="https://c.test"
      />,
    );

    expect(tabSnapshot()).toEqual([{ title: 'https://c.test', selected: 'true' }]);
  });

  it('旧标签 iframe 的迟到导航上报不会覆盖当前标签', () => {
    render(<BuiltInBrowser workspacePath={WS} previewUrl="https://a.test" />);
    const staleFrame = document.createElement('iframe');
    document.body.appendChild(staleFrame);
    try {
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'oaw-navigate', url: 'https://stale.test', title: 'stale' },
            source: staleFrame.contentWindow,
          }),
        );
      });
    } finally {
      staleFrame.remove();
    }

    expect(tabSnapshot()).toEqual([{ title: 'https://a.test', selected: 'true' }]);
    expect(screen.getByTitle('内置浏览器').getAttribute('src')).toBe('https://a.test');
  });
});

interface FakeLiveConnectionEntry {
  callbacks: BrowserLiveCallbacks;
  connection: {
    send: ReturnType<typeof vi.fn>;
    readyState: number;
    close: ReturnType<typeof vi.fn>;
  };
}

/** 用假连接驱动实时通道（与 `use-browser-live-session.test.ts` 同一套形状）。 */
function installFakeLiveConnections(): FakeLiveConnectionEntry[] {
  const connections: FakeLiveConnectionEntry[] = [];
  liveMocks.connect.mockImplementation(
    (input: {
      token: string;
      callbacks: BrowserLiveCallbacks;
    }): FakeLiveConnectionEntry['connection'] => {
      const connection = { send: vi.fn(), readyState: 1, close: vi.fn() };
      connections.push({ callbacks: input.callbacks, connection });
      return connection;
    },
  );
  return connections;
}

/**
 * 导航回报的标签归属。
 *
 * 真实缺陷：新建空白标签 → 切到前面已打开的标签（它已有地址）→ 再切回空白标签，
 * 空白标签的地址被替换成前一个标签的。原因是网关的 `nav` 回报是延迟的（要等主文档
 * 提交 + settle + 读 title），用户切标签之后才到达，而宿主无条件写回「当前激活标签」。
 */
describe('BuiltInBrowser · 导航回报归属', () => {
  function liveReadyStatus(): BrowserLiveStatus {
    return {
      available: true,
      engine: 'chromium',
      screencast: true,
      reason: 'ready',
      installable: false,
      source: 'managed',
      expectedRevision: '1208',
      executablePath: '/usr/bin/chromium',
    };
  }

  async function mountLiveBrowser(): Promise<FakeLiveConnectionEntry> {
    localStorage.setItem('openawork:builtin-browser:native-render:v3', '0');
    liveMocks.getStatus.mockResolvedValue(liveReadyStatus());
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });
    const connections = installFakeLiveConnections();

    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    await waitFor(() => expect(connections.length).toBe(1));
    const entry = connections[0];
    if (!entry) throw new Error('未建立实时连接');
    act(() => {
      entry.callbacks.onOpen?.();
      entry.callbacks.onEnvelope({
        ch: 'hello',
        seq: 0,
        ts: 1,
        payload: { available: true, engine: 'chromium', screencast: true },
      });
    });
    return entry;
  }

  /**
   * 打开第二个标签并导航到给定地址（模拟「前面已打开的标签」）。
   *
   * 地址栏用 placeholder 定位：预览里还有一个承载 IME 的隐藏 textarea，
   * 两者都是 `textbox` 角色，按角色查询会命中多个。
   */
  function openTabWithUrl(url: string): void {
    fireEvent.click(screen.getByTitle('新建标签页'));
    const input = screen.getByPlaceholderText('输入网址或搜索…');
    fireEvent.change(input, { target: { value: url } });
    fireEvent.keyDown(input, { key: 'Enter' });
  }

  it('切回空白标签后，上个标签迟到的 nav 不会覆盖它', async () => {
    const entry = await mountLiveBrowser();

    // 1) 新建标签 → 导航到 app 并让远端确认。
    openTabWithUrl('https://example.test/app');
    act(() => {
      entry.callbacks.onEnvelope({
        ch: 'nav',
        seq: 1,
        ts: 2,
        payload: { url: 'https://example.test/app', title: 'App', generation: 1 },
      });
    });
    expect(screen.getByDisplayValue('https://example.test/app')).toBeTruthy();

    // 2) 切回第一个（空白）标签：地址栏留空，开始页重新出现。
    const tabs = screen.getAllByRole('tab');
    act(() => {
      fireEvent.click(tabs[0] as HTMLElement);
    });
    expect(screen.getByTestId('browser-start-page')).toBeTruthy();

    // 3) 上个标签的 nav 迟到：地址是 app，但当前标签是空白页 —— 必须丢弃。
    act(() => {
      entry.callbacks.onEnvelope({
        ch: 'nav',
        seq: 2,
        ts: 3,
        payload: { url: 'https://example.test/app', title: 'App', generation: 1 },
      });
    });

    expect(screen.getByTestId('browser-start-page')).toBeTruthy();
  });

  it('空白标签自己的回报仍然会写回（不能过度过滤）', async () => {
    const entry = await mountLiveBrowser();

    act(() => {
      entry.callbacks.onEnvelope({
        ch: 'nav',
        seq: 1,
        ts: 2,
        payload: { url: 'about:blank', title: '空白页标题', generation: 1 },
      });
    });

    // 地址没变时写回只更新标题：标签栏出现新标题即证明这条回报被接受。
    expect(screen.getByText('空白页标题')).toBeTruthy();
  });
});

/**
 * 实时分支的后退 / 前进必须按**当前标签自己的历史**导航。
 *
 * 真实缺陷：CDP 实时分支只有一个远端页面，`control.goBack` 操作的是远端那条跨标签
 * 共享的历史栈。打开新标签后点后退会退到上一个标签的页面，再经 `nav` 回报写进新
 * 标签的 history —— 各标签的后退 / 前进记录混在一起。
 */
describe('BuiltInBrowser · 标签历史隔离（实时分支）', () => {
  function liveReadyStatus(): BrowserLiveStatus {
    return {
      available: true,
      engine: 'chromium',
      screencast: true,
      reason: 'ready',
      installable: false,
      source: 'managed',
      expectedRevision: '1208',
      executablePath: '/usr/bin/chromium',
    };
  }

  async function mountLiveBrowser(): Promise<FakeLiveConnectionEntry> {
    localStorage.setItem('openawork:builtin-browser:native-render:v3', '0');
    liveMocks.getStatus.mockResolvedValue(liveReadyStatus());
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });
    const connections = installFakeLiveConnections();

    render(<BuiltInBrowser workspacePath="E:\\01.Projects\\OpenAWork" />);

    await waitFor(() => expect(connections.length).toBe(1));
    const entry = connections[0];
    if (!entry) throw new Error('未建立实时连接');
    act(() => {
      entry.callbacks.onOpen?.();
      entry.callbacks.onEnvelope({
        ch: 'hello',
        seq: 0,
        ts: 1,
        payload: { available: true, engine: 'chromium', screencast: true },
      });
    });
    return entry;
  }

  function navigateViaAddress(url: string): void {
    const input = screen.getByPlaceholderText('输入网址或搜索…');
    fireEvent.change(input, { target: { value: url } });
    fireEvent.keyDown(input, { key: 'Enter' });
  }

  function sentMessages(entry: FakeLiveConnectionEntry): Array<Record<string, unknown>> {
    return entry.connection.send.mock.calls.map((call) => call[0] as Record<string, unknown>);
  }

  function backButton(): HTMLButtonElement {
    return screen.getByTitle('后退') as HTMLButtonElement;
  }

  function forwardButton(): HTMLButtonElement {
    return screen.getByTitle('前进') as HTMLButtonElement;
  }

  function addressValue(): string {
    return (screen.getByPlaceholderText('输入网址或搜索…') as HTMLInputElement).value;
  }

  it('新标签的后退 / 前进按钮不可点，不会沿用上一个标签的历史', async () => {
    const entry = await mountLiveBrowser();

    // 标签 1：导航 a → b，拥有自己的历史（[about:blank, a, b]）。
    navigateViaAddress('https://example.test/a');
    navigateViaAddress('https://example.test/b');
    expect(backButton().disabled).toBe(false);
    expect(forwardButton().disabled).toBe(true);

    // 新建标签：只有当前页（about:blank），没有可回退 / 前进的记录。
    fireEvent.click(screen.getByTitle('新建标签页'));
    expect(backButton().disabled).toBe(true);
    expect(forwardButton().disabled).toBe(true);

    // 新标签导航到 c：后退只能回到新标签自己的空白页，不会串到标签 1 的 b。
    navigateViaAddress('https://example.test/c');
    expect(backButton().disabled).toBe(false);

    const before = sentMessages(entry).length;
    fireEvent.click(backButton());
    const after = sentMessages(entry).slice(before);

    // 下发的是按标签历史定位的 navigate，而不是远端共享历史的 goBack。
    expect(after).not.toContainEqual({ ch: 'control', action: 'goBack' });
    expect(after).toContainEqual({
      ch: 'control',
      action: 'navigate',
      url: 'about:blank',
    });
    expect(addressValue()).toBe('');
    expect(screen.getByTestId('browser-start-page')).toBeTruthy();

    // 切回标签 1：它仍停在自己的 b，且后退记录没有被新标签污染。
    const tabs = screen.getAllByRole('tab');
    act(() => {
      fireEvent.click(tabs[0] as HTMLElement);
    });
    expect(addressValue()).toBe('https://example.test/b');
    expect(backButton().disabled).toBe(false);

    fireEvent.click(backButton());
    expect(addressValue()).toBe('https://example.test/a');
  });

  it('标签内后退再前进按标签自身历史往返，不依赖远端历史栈', async () => {
    const entry = await mountLiveBrowser();

    navigateViaAddress('https://example.test/a');
    navigateViaAddress('https://example.test/b');
    navigateViaAddress('https://example.test/c');

    const before = sentMessages(entry).length;
    fireEvent.click(backButton());
    expect(addressValue()).toBe('https://example.test/b');
    expect(forwardButton().disabled).toBe(false);

    fireEvent.click(backButton());
    expect(addressValue()).toBe('https://example.test/a');
    expect(backButton().disabled).toBe(false);

    // 再后退回到标签初始的空白页，此时后退按钮才不可点。
    fireEvent.click(backButton());
    expect(addressValue()).toBe('');
    expect(backButton().disabled).toBe(true);

    fireEvent.click(forwardButton());
    expect(addressValue()).toBe('https://example.test/a');
    expect(forwardButton().disabled).toBe(false);

    const after = sentMessages(entry).slice(before);
    expect(after.some((message) => message['action'] === 'goBack')).toBe(false);
    expect(after.some((message) => message['action'] === 'goForward')).toBe(false);
    expect(after).toContainEqual({
      ch: 'control',
      action: 'navigate',
      url: 'https://example.test/b',
    });
    expect(after).toContainEqual({
      ch: 'control',
      action: 'navigate',
      url: 'https://example.test/a',
    });
  });

  it('远端页面内导航回历史里已有的地址按新导航压入，不把指针拉回去', async () => {
    const entry = await mountLiveBrowser();

    navigateViaAddress('https://example.test/a');
    navigateViaAddress('https://example.test/b');

    // 页面内点链接回到历史里已有的 a：这是新导航（压入 a），不是后退。
    act(() => {
      entry.callbacks.onEnvelope({
        ch: 'nav',
        seq: 1,
        ts: 2,
        payload: { url: 'https://example.test/a', title: 'A', generation: 1 },
      });
    });

    expect(addressValue()).toBe('https://example.test/a');
    // 后退应回到刚离开的 b（若被当作后退移指针，就会退到 about:blank 或丢失 b）。
    expect(backButton().disabled).toBe(false);
    expect(forwardButton().disabled).toBe(true);
    fireEvent.click(backButton());
    expect(addressValue()).toBe('https://example.test/b');
  });
});

/**
 * Tauri 原生窗口的采集链路。
 *
 * 原生 webview 无法注入脚本，画面与采集彻底分离：控制台 / 网络必须由网关侧
 * CDP 引擎采集，导航则由 `useBrowserLiveNavigation` 把当前标签页 URL 下发到
 * 远端采集页面。这里把这条链路端到端钉住，防止回归成「永远空控制台」。
 */
describe('BuiltInBrowser · Tauri 原生窗口采集', () => {
  const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;

  beforeEach(() => {
    // `isTauriEnv()` 读 `__TAURI_INTERNALS__`，必须在 render 之前存在。
    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    // 让容器有非零矩形：`useTauriWebview` 会等待布局完成，jsdom 恒为 0 会走超时分支。
    Element.prototype.getBoundingClientRect = (): DOMRect =>
      ({
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        top: 0,
        left: 0,
        right: 800,
        bottom: 600,
        toJSON: () => ({}),
      }) as DOMRect;
  });

  afterEach(() => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  });

  it('接入实时通道：导航下发给远端页面，控制台与网络照常入面板', async () => {
    liveMocks.getStatus.mockResolvedValue({
      available: true,
      engine: 'chromium',
      screencast: true,
    } satisfies BrowserLiveStatus);
    const connections = installFakeLiveConnections();
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });

    render(
      <BuiltInBrowser
        workspacePath="E:\\01.Projects\\OpenAWork"
        previewUrl="https://example.test/app"
      />,
    );
    // 不渲染 iframe：画面由实时引擎（或原生 webview）接管。
    // 这条断言区分不了两者——原生 webview 分支同样不渲染 iframe。「谁在接管」由
    // 下面那条用例（`getByLabelText('浏览器实时预览')`）单独钉住。
    expect(screen.queryByTitle('内置浏览器')).toBeNull();

    fireEvent.click(screen.getByTitle(consoleTitleOpen));
    await waitFor(() => expect(connections.length).toBe(1));
    const entry = connections[0];
    if (!entry) throw new Error('未建立实时连接');

    act(() => {
      entry.callbacks.onOpen?.();
      entry.callbacks.onEnvelope({
        ch: 'hello',
        seq: 0,
        ts: 1,
        payload: { available: true, engine: 'chromium', screencast: true, viewport: null },
      });
    });

    // 导航在挂载期已进待发队列，hello 后补发——远端页面才不会停在空白页。
    await waitFor(() =>
      expect(entry.connection.send).toHaveBeenCalledWith({
        ch: 'control',
        action: 'navigate',
        url: 'https://example.test/app',
      }),
    );

    act(() => {
      entry.callbacks.onEnvelope({
        ch: 'console',
        seq: 1,
        ts: 2,
        payload: { level: 'error', text: 'tauri-boom', timestamp: 2 },
      });
      entry.callbacks.onEnvelope({
        ch: 'network',
        seq: 2,
        ts: 3,
        payload: {
          phase: 'response',
          requestId: 'req-1',
          method: 'GET',
          url: 'https://example.test/api/data',
          status: 200,
          statusText: 'OK',
          durationMs: 12,
        },
      });
    });

    await waitFor(() => expect(screen.getAllByTestId('console-entry').length).toBe(2));
    expect(screen.getByText(/tauri-boom/)).toBeTruthy();
    expect(screen.getByText(/example\.test\/api\/data/)).toBeTruthy();
  });

  /**
   * Web 端默认由 iframe 直接处理输入，CDP 实时画面留作显式调试模式。
   * 这验证正常浏览器交互不再依赖截图坐标回传，同时切换仍然可用。
   */
  it('实时引擎可用时默认保留 iframe 原生交互，可显式切到 CDP 调试画面', async () => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    localStorage.removeItem('openawork:builtin-browser:native-render:v3');
    liveMocks.getStatus.mockResolvedValue({
      available: true,
      engine: 'chromium',
      screencast: true,
    } satisfies BrowserLiveStatus);
    installFakeLiveConnections();
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });

    render(
      <BuiltInBrowser
        workspacePath="E:\\01.Projects\\OpenAWork"
        previewUrl="https://example.test/app"
      />,
    );

    await waitFor(() => expect(screen.getByTitle('内置浏览器')).toBeTruthy());
    expect(screen.queryByLabelText('浏览器实时预览')).toBeNull();

    const toggle = screen.getByTitle('原生交互（iframe）：点击切换到 CDP 实时调试画面');
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByLabelText('浏览器实时预览')).toBeTruthy());
  });
});

describe('BuiltInBrowser · 引用到对话', () => {
  const WS = 'E:\\01.Projects\\OpenAWork';
  const KEY = `${STORAGE_KEY_PREFIX}:${WS}`;

  function captureComposerInsertTexts(): { texts: string[]; dispose: () => void } {
    const texts: string[] = [];
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent<{ text?: string }>).detail;
      if (typeof detail?.text === 'string') texts.push(detail.text);
    };
    window.addEventListener(COMPOSER_INSERT_EVENT, listener);
    return {
      texts,
      dispose: () => window.removeEventListener(COMPOSER_INSERT_EVENT, listener),
    };
  }

  it('标签页右键菜单「引用到对话」把该标签的标题与链接插入输入框', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 1,
        activeTabId: 'tab-a',
        tabs: [
          {
            id: 'tab-a',
            url: 'https://example.test/a',
            title: '页面 A',
            history: ['about:blank', 'https://example.test/a'],
            historyIndex: 1,
          },
        ],
      }),
    );
    const captured = captureComposerInsertTexts();
    try {
      render(<BuiltInBrowser workspacePath={WS} />);
      fireEvent.contextMenu(screen.getByRole('tab'));
      fireEvent.click(screen.getByText('引用到对话'));
      expect(captured.texts).toEqual(['[页面 A](https://example.test/a)']);
    } finally {
      captured.dispose();
    }
  });

  it('实时预览下引用页面内容 / 选中内容走 page.extract 并插入引用块', async () => {
    localStorage.setItem('openawork:builtin-browser:native-render:v3', '0');
    localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 1,
        activeTabId: 'tab-a',
        tabs: [
          {
            id: 'tab-a',
            url: 'https://example.test/app',
            title: '示例应用',
            history: ['https://example.test/app'],
            historyIndex: 0,
          },
        ],
      }),
    );
    liveMocks.getStatus.mockResolvedValue({
      available: true,
      engine: 'chromium',
      screencast: true,
      reason: 'ready',
      installable: false,
      source: 'managed',
      expectedRevision: '1208',
      executablePath: '/usr/bin/chromium',
    } satisfies BrowserLiveStatus);
    useAuthStore.setState({ accessToken: 'live-token', gatewayUrl: 'http://gateway.test' });
    const connections = installFakeLiveConnections();
    const captured = captureComposerInsertTexts();

    try {
      render(<BuiltInBrowser workspacePath={WS} />);

      await waitFor(() => expect(connections.length).toBe(1));
      const entry = connections[0];
      if (!entry) throw new Error('未建立实时连接');
      act(() => {
        entry.callbacks.onOpen?.();
        entry.callbacks.onEnvelope({
          ch: 'hello',
          seq: 0,
          ts: 1,
          payload: { available: true, engine: 'chromium', screencast: true },
        });
      });

      await waitFor(() => expect(screen.getByLabelText('浏览器实时预览')).toBeTruthy());
      fireEvent.click(screen.getByTitle('引用到对话'));
      const pageItem = screen.getByRole('menuitem', { name: '引用页面内容到对话' });
      expect((pageItem as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(pageItem);
      expect(entry.connection.send).toHaveBeenCalledWith({
        ch: 'control',
        action: 'page.extract',
        scope: 'page',
      });
      act(() => {
        entry.callbacks.onEnvelope({
          ch: 'pageExtract',
          seq: 1,
          ts: 2,
          payload: { scope: 'page', text: '页面正文内容' },
        });
      });
      await waitFor(() => expect(captured.texts).toHaveLength(1));
      expect(captured.texts[0]).toContain('浏览器引用（示例应用 · 页面内容）');
      expect(captured.texts[0]).toContain('页面：https://example.test/app');
      expect(captured.texts[0]).toContain('页面正文内容');

      fireEvent.click(screen.getByTitle('引用到对话'));
      fireEvent.click(screen.getByRole('menuitem', { name: '引用选中内容到对话' }));
      expect(entry.connection.send).toHaveBeenLastCalledWith({
        ch: 'control',
        action: 'page.extract',
        scope: 'selection',
      });
      act(() => {
        entry.callbacks.onEnvelope({
          ch: 'pageExtract',
          seq: 2,
          ts: 3,
          payload: { scope: 'selection', text: '选中的句子' },
        });
      });
      await waitFor(() => expect(captured.texts).toHaveLength(2));
      expect(captured.texts[1]).toContain('浏览器引用（示例应用 · 选中内容）');
      expect(captured.texts[1]).toContain('选中的句子');
    } finally {
      captured.dispose();
    }
  });
});
