// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GatewayStorageInfo } from '@openAwork/web-client';
import { GatewayStorageFacts, buildDeploymentHint } from './gateway-storage-facts.js';
import { describeStorageSource, useGatewayStorageConsole } from './use-gateway-storage-info.js';

const { read, readConfig } = vi.hoisted(() => ({
  read: vi.fn(),
  readConfig: vi.fn(),
}));
vi.mock('@openAwork/web-client', async (original) => ({
  ...(await original<typeof import('@openAwork/web-client')>()),
  createGatewayStorageClient: () => ({ read, readConfig }),
}));

const CONTAINER_INFO: GatewayStorageInfo = {
  dataDir: '/var/lib/openawork',
  dataDirSource: 'env',
  databasePath: '/var/lib/openawork/openAwork.db',
  databasePathSource: 'default',
  containerized: true,
  platform: 'linux',
  bootedDataDir: '/var/lib/openawork',
  pendingRestart: false,
  bootstrapPath: '/etc/openawork/gateway-bootstrap.json',
  bootstrapPersistent: true,
  pendingCleanupState: 'none',
};

const HOST_INFO: GatewayStorageInfo = {
  ...CONTAINER_INFO,
  dataDir: '/home/me/.local/share/OpenAWork/agent-gateway',
  dataDirSource: 'default',
  containerized: false,
};

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);

it('数据目录来源分四档，bootstrap 与 env 不能混为一谈', () => {
  expect(describeStorageSource('bootstrap')).toContain('重启后生效');
  expect(describeStorageSource('env')).toBe('由环境变量指定');
  expect(describeStorageSource('legacy')).toContain('DATABASE_URL');
  expect(describeStorageSource('default')).toBe('平台默认位置');
});

it('容器环境提示要改卷与环境变量，非容器环境提示改启动配置', () => {
  const containerHints = buildDeploymentHint(CONTAINER_INFO);
  expect(containerHints.join('\n')).toContain('volumes');
  expect(containerHints.join('\n')).toContain('OPENAWORK_DATA_DIR');
  expect(containerHints.join('\n')).toContain('docker compose up -d --force-recreate');
  // 只改 env 不改卷会把数据写进容器可写层——这条必须说明，否则用户会静默丢数据。
  expect(containerHints.join('\n')).toContain('容器可写层');

  const hostHints = buildDeploymentHint(HOST_INFO);
  expect(hostHints.join('\n')).toContain('systemd');
  expect(hostHints.join('\n')).not.toContain('volumes');

  expect(buildDeploymentHint(null)).toEqual([]);
});

it('渲染网关进程实际使用的路径与来源，容器环境给出容器提示', () => {
  const view = render(
    <GatewayStorageFacts
      state={{ info: CONTAINER_INFO, loading: false, error: null, reload: () => {} }}
    />,
  );
  expect(view.getByText('/var/lib/openawork')).toBeTruthy();
  expect(view.getByText('/var/lib/openawork/openAwork.db')).toBeTruthy();
  expect(view.getByText('由环境变量指定')).toBeTruthy();
  expect(view.getByText('平台默认位置')).toBeTruthy();
  expect(view.getByText(/已检测到容器运行时/)).toBeTruthy();
  // 默认不展示部署指引（桌面端自己说明迁移流程）。
  expect(view.queryByText('怎么修改这个目录')).toBeNull();
});

it('showDeploymentHint 时展示修改指引', () => {
  const view = render(
    <GatewayStorageFacts
      state={{ info: CONTAINER_INFO, loading: false, error: null, reload: () => {} }}
      showDeploymentHint
    />,
  );
  expect(view.getByText('怎么修改这个目录')).toBeTruthy();
  expect(view.getByText(/docker compose up -d --force-recreate/)).toBeTruthy();
});

it('加载中只显示进度，不显示空路径框', () => {
  const view = render(
    <GatewayStorageFacts state={{ info: null, loading: true, error: null, reload: () => {} }} />,
  );
  expect(view.getByText('正在读取网关存储信息…')).toBeTruthy();
  expect(view.queryByText('数据目录（网关进程实际使用）')).toBeNull();
});

it('失败时展示原因并允许重试', () => {
  const reload = vi.fn();
  const view = render(
    <GatewayStorageFacts
      state={{ info: null, loading: false, error: '网络异常，读取网关存储信息失败。', reload }}
    />,
  );
  expect(view.getByRole('alert').textContent).toContain('网络异常');
  fireEvent.click(view.getByText('重试'));
  expect(reload).toHaveBeenCalledTimes(1);
});

it('没有网关连接时明确说明，而不是渲染空白', () => {
  const view = render(
    <GatewayStorageFacts state={{ info: null, loading: false, error: null, reload: () => {} }} />,
  );
  expect(view.getByText('当前没有可用的网关连接。')).toBeTruthy();
});

it('hook 从网关读取真实路径，未登录时不发请求', async () => {
  read.mockResolvedValue(CONTAINER_INFO);
  readConfig.mockResolvedValue({
    bootstrap: null,
    bootstrapPath: '/etc/openawork/gateway-bootstrap.json',
    bootstrapPersistent: true,
    effective: { port: 3000, dataDir: '/var/lib/openawork', dataDirSource: 'env' },
    pendingKeys: [],
  });
  const Probe = (props: { token: string | null }): React.JSX.Element => {
    const state = useGatewayStorageConsole('http://gateway.test', props.token);
    return (
      <div>
        <span data-testid="path">{state.info?.dataDir ?? 'none'}</span>
        <span data-testid="loading">{String(state.loading)}</span>
      </div>
    );
  };

  const view = render(<Probe token={null} />);
  expect(view.getByTestId('path').textContent).toBe('none');
  expect(read).not.toHaveBeenCalled();

  view.rerender(<Probe token="token-1" />);
  await waitFor(() => {
    expect(view.getByTestId('path').textContent).toBe('/var/lib/openawork');
  });
  expect(read).toHaveBeenCalledWith(
    'token-1',
    expect.objectContaining({ signal: expect.anything() }),
  );
});
