// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GatewayRuntimeConfig, GatewayStorageInfo } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';

/**
 * 非桌面端（浏览器 / Docker 部署）的口径。
 *
 * 这里钉住的**不是**「隐藏了哪些节」——隐藏是上一版的做法，已被否决：用户要的是
 * 「能看到当前配置、能改的必须真能改」，不是让整块消失。因此本用例断言：
 * 1. 桌面端专属节**仍然可见**（关闭行为 / 更新渠道 / 灵动岛 / 开机自启 / 解锁 PIN）；
 * 2. 说明块解释「点击修改会提示仅在桌面端生效」，而不是假装它们可用；
 * 3. 「数据根目录」在浏览器里渲染的是**可操作**的部署面板（迁移 + 端口），
 *    而不是只读的路径展示。
 */

const { read, readConfig } = vi.hoisted(() => ({
  read: vi.fn(),
  readConfig: vi.fn(),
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
  bootstrapPath: '/root/.config/OpenAWork/gateway-bootstrap.json',
  bootstrapPersistent: false,
  pendingCleanupState: 'none',
};

const RUNTIME_CONFIG: GatewayRuntimeConfig = {
  bootstrap: null,
  bootstrapPath: '/root/.config/OpenAWork/gateway-bootstrap.json',
  bootstrapPersistent: false,
  effective: {
    port: 3000,
    dataDir: '/var/lib/openawork',
    dataDirSource: 'env',
  },
  pendingKeys: [],
};

vi.mock('../shared/settings-page-helpers.js', () => ({
  isTauri: false,
  tauriInvoke: vi.fn(),
}));
vi.mock('react-router', () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));
vi.mock('@openAwork/web-client', async (original) => ({
  ...(await original<typeof import('@openAwork/web-client')>()),
  createGatewayStorageClient: () => ({ read, readConfig }),
  getPairingQr: vi.fn(),
}));
vi.mock('@openAwork/shared-ui', () => ({ QRCodeDisplay: () => null }));
vi.mock('../../../components/common/modal/PinInput.js', () => ({ PinInput: () => null }));
vi.mock('./desktop-web-access-section.js', () => ({ DesktopWebAccessSection: () => null }));
vi.mock('../../../components/layout/file-tree/file-tree-actions.js', () => ({
  copyTextToClipboard: vi.fn(),
}));
vi.mock('../../../utils/gateway/desktop-gateway.js', () => ({
  authenticateDesktopGateway: vi.fn(),
  DESKTOP_DEFAULT_EMAIL: 'admin@test',
  localGatewayUrl: (port: number) => `http://127.0.0.1:${port}`,
  waitForGatewayHealth: vi.fn(),
}));

const { DesktopTabContent } = await import('./desktop-tab-content.js');

beforeEach(() => {
  read.mockResolvedValue(CONTAINER_INFO);
  readConfig.mockResolvedValue(RUNTIME_CONFIG);
  useAuthStore.setState({
    gatewayUrl: 'http://gateway.test',
    accessToken: 'token-1',
    email: 'admin@test',
  });
});
afterEach(cleanup);

it('浏览器里桌面端专属节仍然可见，并说明「仅在桌面端生效」', async () => {
  const view = render(<DesktopTabContent />);

  for (const title of ['关闭行为', '更新渠道', '灵动岛', '开机自启', '解锁 PIN']) {
    expect(view.getByText(title)).toBeTruthy();
  }

  // 说明块解释原因，而不是让用户面对点不动的控件却不知道为什么不生效。
  expect(view.getByText(/仅在桌面端应用内生效/)).toBeTruthy();
});

it('数据根目录在浏览器里是可操作面板（迁移 + 端口），不是只读展示', async () => {
  const view = render(<DesktopTabContent />);

  expect(view.getByText('数据根目录')).toBeTruthy();
  expect(await view.findByText('/var/lib/openawork')).toBeTruthy();

  // 可操作能力：迁移输入框、端口输入框、保存按钮。
  expect(view.getByLabelText('迁移目标目录')).toBeTruthy();
  expect(view.getByRole('button', { name: '开始迁移' })).toBeTruthy();
  expect(view.getByLabelText('网关监听端口')).toBeTruthy();
  expect(view.getByRole('button', { name: '保存端口' })).toBeTruthy();

  // 容器部署必须提示「容器内路径 + 卷映射」，否则用户会把数据迁到容器可写层。
  expect(view.getByText(/容器内路径/)).toBeTruthy();
});
