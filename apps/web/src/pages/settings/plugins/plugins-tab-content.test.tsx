// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { PluginsTabContent } from './plugins-tab-content.js';
import type { PluginSettings } from './plugins-tab-content.js';

const settingsClientMocks = vi.hoisted(() => ({
  getPlugins: vi.fn(async (): Promise<unknown> => ({})),
  putPlugins: vi.fn(async (_token: string, _payload: unknown) => undefined),
  getMcpWorkspaceScopes: vi.fn(async (): Promise<unknown> => ({
    scopes: {},
    workspaceRoots: [],
  })),
  putMcpWorkspaceScopes: vi.fn(
    async (_token: string, payload: { scopes: Record<string, string[]> }) => ({
      ok: true,
      scopes: payload.scopes,
      workspaceRoots: [],
    }),
  ),
}));

vi.mock('@openAwork/shared-ui', () => ({
  McpServerManager: ({
    servers,
    statuses = [],
    title,
    showAddForm = true,
  }: {
    servers: Array<{ id: string }>;
    statuses?: Array<{ id: string }>;
    title?: string;
    showAddForm?: boolean;
  }) => (
    <div>
      {title ?? 'MCP 配置表单'}:{servers.map((server) => server.id).join(',')}
      {statuses.length > 0 ? <span> 状态:{statuses.map((s) => s.id).join(',')}</span> : null}
      {showAddForm ? <span>显示新增</span> : <span>隐藏新增</span>}
    </div>
  ),
}));

const desktopAutomationClientMocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
}));

const browserLiveClientMocks = vi.hoisted(() => ({
  installBrowser: vi.fn(async (_token: string) => undefined),
  getInstallStatus: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  HttpError: class HttpError extends Error {
    status: number;
    data?: unknown;

    constructor(message: string, status: number, data?: unknown) {
      super(message);
      this.status = status;
      this.data = data;
    }
  },
  createBrowserLiveClient: () => ({
    installBrowser: browserLiveClientMocks.installBrowser,
    getInstallStatus: browserLiveClientMocks.getInstallStatus,
  }),
  createDesktopAutomationClient: () => ({
    getStatus: desktopAutomationClientMocks.getStatus,
  }),
  createSettingsClient: () => ({
    getPlugins: settingsClientMocks.getPlugins,
    putPlugins: settingsClientMocks.putPlugins,
    getMcpWorkspaceScopes: settingsClientMocks.getMcpWorkspaceScopes,
    putMcpWorkspaceScopes: settingsClientMocks.putMcpWorkspaceScopes,
    getWebsearch: vi.fn(async () => ({ providers: [], rolloutMode: 'sequential' })),
  }),
  createPluginsClient: () => ({
    list: vi.fn(async () => []),
    install: vi.fn(async () => null),
    remove: vi.fn(async () => undefined),
    reload: vi.fn(async () => ({ reloaded: true })),
    disable: vi.fn(async () => undefined),
    enable: vi.fn(async () => ({ enabled: true })),
    listMarketSources: vi.fn(async () => []),
    addMarketSource: vi.fn(async () => null),
    removeMarketSource: vi.fn(async () => undefined),
    searchMarket: vi.fn(async () => ({ entries: [], failedSources: [] })),
    getMarketEntry: vi.fn(async () => null),
    installFromGithub: vi.fn(async () => null),
  }),
  refreshAccessToken: vi.fn(async () => ({
    accessToken: 'refreshed-token',
    refreshToken: 'refresh-token',
    expiresIn: '15m',
  })),
}));

vi.mock('./skills-plugin-panel.js', () => ({
  SkillsPluginPanel: () => <div>技能管理面板</div>,
}));

vi.mock('../connection/websearch-section.js', () => ({
  WebsearchSection: () => <div>Web 搜索策略</div>,
}));

vi.mock('../connection/use-settings-websearch.js', () => ({
  useSettingsWebsearch: () => ({
    loadWebsearchPolicy: vi.fn(async () => undefined),
    saveWebsearchPolicy: vi.fn(async () => undefined),
    savedPolicy: { providers: [], rolloutMode: 'sequential' },
    saving: false,
    setPolicy: vi.fn(),
    policy: { providers: [], rolloutMode: 'sequential' },
  }),
}));

vi.mock('../connection/use-mcp-servers.js', () => ({
  useMcpServers: () => ({
    mcpServers: [
      {
        id: 'open_websearch',
        name: 'Open WebSearch',
        builtin: true,
        builtinKind: 'adapter',
        source: 'builtin',
        enabled: true,
      },
      {
        id: 'websearch',
        name: 'Exa Web Search',
        builtin: true,
        builtinKind: 'system',
        source: 'builtin',
        enabled: false,
      },
      {
        id: 'codegraph',
        name: 'codegraph',
        builtin: true,
        builtinKind: 'virtual',
        source: 'builtin',
        enabled: true,
      },
    ],
    setMcpServers: vi.fn(),
    mcpStatuses: [
      {
        id: 'open_websearch',
        name: 'Open WebSearch',
        status: 'connected',
        toolCount: 3,
        tools: [],
      },
      { id: 'websearch', name: 'Exa Web Search', status: 'disabled', toolCount: 0, tools: [] },
      { id: 'codegraph', name: 'codegraph', status: 'connected', toolCount: 4, tools: [] },
    ],
    onRetryMcp: vi.fn(),
  }),
}));

function renderPluginsTab(initialEntry: string): void {
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <PluginsTabContent providers={[]} />
    </MemoryRouter>,
  );
}

describe('PluginsTabContent', () => {
  beforeEach(() => {
    useAuthStore.setState({
      accessToken: 'test-token',
      gatewayUrl: 'https://gateway.test',
    });
    desktopAutomationClientMocks.getStatus.mockReset();
    browserLiveClientMocks.installBrowser.mockReset();
    browserLiveClientMocks.getInstallStatus.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useAuthStore.setState({ accessToken: null, gatewayUrl: 'http://localhost:3000' });
  });

  it('根据 plugin=skills 直达技能管理面', async () => {
    renderPluginsTab('/settings/plugins?plugin=skills');

    await waitFor(() => {
      expect(screen.getByText('技能管理面板')).toBeTruthy();
    });
  });

  it('根据 plugin=mcp 直达 MCP 管理面', async () => {
    renderPluginsTab('/settings/plugins?plugin=mcp');

    await waitFor(() => {
      expect(screen.getAllByText('MCP 服务器').length).toBeGreaterThan(0);
    });
    // 配置与运行状态合并进同一个管理列表，且排除搜索 MCP。
    expect(screen.getByText(/MCP 配置表单:codegraph/)).toBeTruthy();
    expect(screen.getByText(/状态:codegraph/)).toBeTruthy();
    expect(screen.queryByText(/open_websearch/)).toBeNull();
  });

  it('根据 plugin=websearch 直达统一搜索管理面', async () => {
    renderPluginsTab('/settings/plugins?plugin=websearch');

    await waitFor(() => {
      expect(screen.getAllByText('Web 搜索').length).toBeGreaterThan(0);
    });
    expect(screen.getByText(/搜索 MCP:open_websearch,websearch/)).toBeTruthy();
    expect(screen.getByText(/状态:open_websearch,websearch/)).toBeTruthy();
    expect(screen.getByText('隐藏新增')).toBeTruthy();
    expect(screen.getByText('Web 搜索策略')).toBeTruthy();
  });

  it('根据 plugin=market 直达插件市场', async () => {
    renderPluginsTab('/settings/plugins?plugin=market');

    await waitFor(() => {
      expect(screen.getByText(/从 GitHub 源浏览并一键安装插件/)).toBeTruthy();
    });
    await waitFor(() => {
      expect(screen.getByText('市场里还没有可安装的插件')).toBeTruthy();
    });
  });

  it('根据 plugin=third-party 直达已安装插件管理面', async () => {
    renderPluginsTab('/settings/plugins?plugin=third-party');

    await waitFor(() => {
      expect(screen.getByText(/管理网关级插件平台/)).toBeTruthy();
    });
    expect(screen.getByText('安装新插件')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText('还没有安装第三方插件')).toBeTruthy();
    });
  });

  it('根据 plugin=desktop-automation 直达浏览器自动化管理面', async () => {
    renderPluginsTab('/settings/plugins?plugin=desktop-automation');

    await waitFor(() => {
      expect(screen.getByText(/为 Agent 提供网页导航、点击、填写与截图 Tool/)).toBeTruthy();
    });
    expect(screen.getByText('desktop_automation')).toBeTruthy();
    expect(screen.getByRole('switch', { name: '启用插件' })).toBeTruthy();
  });

  it('切换 desktop-automation 开关会保存 desktopAutomation.enabled 且不影响 desktopControl', async () => {
    settingsClientMocks.getPlugins.mockResolvedValueOnce({
      desktopAutomation: { enabled: false },
      desktopControl: { enabled: true },
    });

    renderPluginsTab('/settings/plugins?plugin=desktop-automation');

    const toggle = await screen.findByRole('switch', { name: '启用插件' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(settingsClientMocks.putPlugins).toHaveBeenCalled();
    });
    const payload = settingsClientMocks.putPlugins.mock.calls.at(-1)?.[1] as PluginSettings;
    expect(payload.desktopAutomation?.enabled).toBe(true);
    // 两个桌面插件是独立开关：启用 desktop_automation 不得改动 desktop_control。
    expect(payload.desktopControl?.enabled).toBe(true);
  });

  it('desktop-automation 检测环境显示支持使用', async () => {
    settingsClientMocks.getPlugins.mockResolvedValueOnce({
      desktopAutomation: { enabled: true },
    });
    desktopAutomationClientMocks.getStatus.mockResolvedValueOnce({
      enabled: true,
      started: false,
      pluginEnabled: true,
      supported: true,
      browser: {
        available: true,
        engine: 'chromium',
        reason: 'ready',
        installable: false,
        source: 'managed',
        executablePath: '/usr/bin/chromium',
      },
      liveView: {
        available: true,
        engine: 'chromium',
        screencast: true,
        source: 'managed',
        executablePath: '/usr/bin/chromium',
      },
    });

    renderPluginsTab('/settings/plugins?plugin=desktop-automation');

    fireEvent.click(await screen.findByRole('button', { name: '检测环境' }));

    await waitFor(() => {
      expect(screen.getByText('支持使用')).toBeTruthy();
    });
    expect(desktopAutomationClientMocks.getStatus).toHaveBeenCalledWith('test-token');
    expect(screen.getByText('/usr/bin/chromium')).toBeTruthy();
    expect(screen.getByText('已开启')).toBeTruthy();
  });

  it('desktop-automation 插件未开启时提示打开插件开关', async () => {
    settingsClientMocks.getPlugins.mockResolvedValueOnce({
      desktopAutomation: { enabled: false },
    });
    desktopAutomationClientMocks.getStatus.mockResolvedValueOnce({
      enabled: true,
      started: false,
      pluginEnabled: false,
      supported: false,
      browser: {
        available: true,
        engine: 'chromium',
        reason: 'ready',
      },
      liveView: {
        available: true,
        engine: 'chromium',
        screencast: true,
      },
    });

    renderPluginsTab('/settings/plugins?plugin=desktop-automation');

    fireEvent.click(await screen.findByRole('button', { name: '检测环境' }));

    await waitFor(() => {
      expect(screen.getByText('暂不支持')).toBeTruthy();
    });
    expect(screen.getByText('请先打开上方「浏览器自动化」插件开关。')).toBeTruthy();
  });

  it('desktop-automation 检测环境提示浏览器缺失原因', async () => {
    settingsClientMocks.getPlugins.mockResolvedValueOnce({
      desktopAutomation: { enabled: true },
    });
    desktopAutomationClientMocks.getStatus.mockResolvedValueOnce({
      enabled: true,
      started: false,
      pluginEnabled: true,
      supported: false,
      browser: {
        available: false,
        engine: null,
        reason: 'browser-missing',
      },
      liveView: {
        available: false,
        engine: null,
        screencast: false,
        reason: 'browser-missing',
      },
    });

    renderPluginsTab('/settings/plugins?plugin=desktop-automation');

    fireEvent.click(await screen.findByRole('button', { name: '检测环境' }));

    await waitFor(() => {
      expect(screen.getByText('暂不支持')).toBeTruthy();
    });
    expect(screen.getByText(/未检测到可用 Chromium/)).toBeTruthy();
  });

  it('desktop-automation 浏览器缺失时可一键安装并重新检测', async () => {
    settingsClientMocks.getPlugins.mockResolvedValueOnce({
      desktopAutomation: { enabled: true },
    });
    desktopAutomationClientMocks.getStatus
      .mockResolvedValueOnce({
        enabled: true,
        started: false,
        pluginEnabled: true,
        supported: false,
        browser: {
          available: false,
          engine: null,
          reason: 'browser-missing',
          installable: true,
        },
        liveView: {
          available: false,
          engine: null,
          screencast: false,
          reason: 'browser-missing',
          installable: true,
        },
      })
      .mockResolvedValueOnce({
        enabled: true,
        started: false,
        pluginEnabled: true,
        supported: true,
        browser: {
          available: true,
          engine: 'chromium',
          reason: 'ready',
          source: 'managed',
          executablePath: '/usr/bin/chromium',
        },
        liveView: {
          available: true,
          engine: 'chromium',
          screencast: true,
          source: 'managed',
          executablePath: '/usr/bin/chromium',
        },
      });
    browserLiveClientMocks.getInstallStatus.mockResolvedValueOnce({
      state: 'succeeded',
      startedAt: 1,
      finishedAt: 2,
      tailLog: [],
      error: null,
      browsersPath: '/browsers',
    });

    renderPluginsTab('/settings/plugins?plugin=desktop-automation');

    fireEvent.click(await screen.findByRole('button', { name: '检测环境' }));
    fireEvent.click(await screen.findByRole('button', { name: '安装调试浏览器' }));

    await waitFor(() => {
      expect(screen.getByText('支持使用')).toBeTruthy();
    });
    expect(browserLiveClientMocks.installBrowser).toHaveBeenCalledWith('test-token');
    expect(desktopAutomationClientMocks.getStatus).toHaveBeenCalledTimes(2);
  });
});
