// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authStore = {
  accessToken: null as string | null,
  gatewayUrl: 'http://localhost:3000',
  webPort: 3000,
  setAuth: vi.fn(),
  setGatewayUrl: vi.fn(),
  setWebAccess: vi.fn(),
};

const gatewayMocks = vi.hoisted(() => ({
  desktopGatewayModeForUrl: vi.fn(() => 'local'),
  isTauriRuntime: vi.fn(() => true),
  localGatewayUrl: vi.fn((port: number) => `http://127.0.0.1:${port}`),
  normalizeGatewayUrl: vi.fn((value: string) => value.trim().replace(/\/+$/, '')),
  parseGatewayPort: vi.fn((value: string, fallback: number) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }),
  readDesktopGatewayMode: vi.fn(() => 'local'),
  readGatewayPortFromUrl: vi.fn(() => 3000),
  startDesktopGateway: vi.fn(async () => undefined),
  stopDesktopGateway: vi.fn(async () => undefined),
  waitForGatewayHealth: vi.fn(async () => false),
  writeDesktopGatewayMode: vi.fn(),
}));

vi.mock('../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (state: typeof authStore) => unknown) => selector(authStore),
}));

vi.mock('react-router', () => ({
  Navigate: () => null,
  useNavigate: () => vi.fn(),
}));

vi.mock('../../routes/preloadable-route-modules.js', () => ({
  preloadRouteModuleByPath: vi.fn(),
}));

/**
 * 与真实 `@openAwork/web-client` 保持**同名同形**：`LoginPage` 的 `performLogin`
 * 用 `instanceof` 判别两个两步验证中间态，mock 里缺了它们会在「登录失败」分支抛
 * `Right-hand side of 'instanceof' is not an object`（而不是走到错误文案）。
 *
 * 用 `vi.hoisted` 定义是为了让用例能 `new` 出这两个错误实例来驱动阶段切换；
 * 两步验证的两个子组件还会 import 各自的接口，一并给出避免 `undefined is not a function`。
 */
const webClientMocks = vi.hoisted(() => {
  class TwoFactorRequiredError extends Error {
    constructor(
      readonly challengeToken: string,
      readonly expiresInSeconds: number,
    ) {
      super('该账号已启用两步验证，请输入验证器中的动态验证码。');
      this.name = 'TwoFactorRequiredError';
    }
  }
  class TwoFactorSetupRequiredError extends Error {
    constructor(
      readonly setupToken: string,
      readonly expiresInSeconds: number,
    ) {
      super('当前访问来源要求先绑定两步验证，请按页面指引完成绑定。');
      this.name = 'TwoFactorSetupRequiredError';
    }
  }
  return {
    login: vi.fn(),
    verifyLoginTotp: vi.fn(),
    beginLoginTotpSetup: vi.fn(),
    confirmLoginTotpSetup: vi.fn(),
    TwoFactorRequiredError,
    TwoFactorSetupRequiredError,
  };
});

vi.mock('@openAwork/web-client', () => ({
  login: webClientMocks.login,
  verifyLoginTotp: webClientMocks.verifyLoginTotp,
  beginLoginTotpSetup: webClientMocks.beginLoginTotpSetup,
  confirmLoginTotpSetup: webClientMocks.confirmLoginTotpSetup,
  TwoFactorRequiredError: webClientMocks.TwoFactorRequiredError,
  TwoFactorSetupRequiredError: webClientMocks.TwoFactorSetupRequiredError,
}));

vi.mock('@openAwork/shared-ui', () => ({
  BrandLogo: () => null,
}));

vi.mock('../../utils/gateway/desktop-gateway.js', () => ({
  DEFAULT_GATEWAY_PORT: 3000,
  desktopGatewayModeForUrl: gatewayMocks.desktopGatewayModeForUrl,
  isTauriRuntime: gatewayMocks.isTauriRuntime,
  localGatewayUrl: gatewayMocks.localGatewayUrl,
  normalizeGatewayUrl: gatewayMocks.normalizeGatewayUrl,
  parseGatewayPort: gatewayMocks.parseGatewayPort,
  readDesktopGatewayMode: gatewayMocks.readDesktopGatewayMode,
  readGatewayPortFromUrl: gatewayMocks.readGatewayPortFromUrl,
  startDesktopGateway: gatewayMocks.startDesktopGateway,
  stopDesktopGateway: gatewayMocks.stopDesktopGateway,
  waitForGatewayHealth: gatewayMocks.waitForGatewayHealth,
  writeDesktopGatewayMode: gatewayMocks.writeDesktopGatewayMode,
}));

import LoginPage from './LoginPage.js';

beforeEach(() => {
  authStore.accessToken = null;
  authStore.gatewayUrl = 'http://localhost:3000';
  authStore.webPort = 3000;
  authStore.setAuth.mockReset();
  authStore.setGatewayUrl.mockReset();
  authStore.setWebAccess.mockReset();
  gatewayMocks.desktopGatewayModeForUrl.mockReset().mockReturnValue('local');
  gatewayMocks.isTauriRuntime.mockReset().mockReturnValue(true);
  gatewayMocks.localGatewayUrl
    .mockReset()
    .mockImplementation((port: number) => `http://127.0.0.1:${port}`);
  gatewayMocks.normalizeGatewayUrl
    .mockReset()
    .mockImplementation((value: string) => value.trim().replace(/\/+$/, ''));
  gatewayMocks.parseGatewayPort
    .mockReset()
    .mockImplementation((value: string, fallback: number) => {
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : fallback;
    });
  gatewayMocks.readDesktopGatewayMode.mockReset().mockReturnValue('local');
  gatewayMocks.readGatewayPortFromUrl.mockReset().mockReturnValue(3000);
  gatewayMocks.startDesktopGateway.mockReset().mockResolvedValue(undefined);
  gatewayMocks.stopDesktopGateway.mockReset().mockResolvedValue(undefined);
  gatewayMocks.waitForGatewayHealth.mockReset().mockResolvedValue(false);
  gatewayMocks.writeDesktopGatewayMode.mockReset();
});

afterEach(() => {
  // 必须显式 cleanup：RTL 的自动清理只在**全局** `afterEach` 存在时注册，而本文件
  // 从 vitest 显式导入了 `afterEach`（`globals` 未开），于是上一个用例渲染的 DOM 会
  // 留到下一个用例，`getByRole('button', { name: '登录' })` 会命中两个节点。
  cleanup();
  vi.restoreAllMocks();
});

describe('LoginPage', () => {
  it('本地服务端健康检查失败时展示错误信息', async () => {
    render(<LoginPage />);

    fireEvent.click(screen.getByRole('button', { name: '服务器设置' }));
    fireEvent.click(screen.getByRole('button', { name: '使用本地服务端' }));

    await waitFor(() => {
      expect(screen.getByText('本地服务端已启动，但健康检查暂未通过。')).toBeTruthy();
    });
  });

  it('账号已启用两步验证时切到动态码界面，且不落地登录态', async () => {
    webClientMocks.login.mockRejectedValueOnce(
      new webClientMocks.TwoFactorRequiredError('challenge-abc', 300),
    );
    render(<LoginPage />);

    fireEvent.change(screen.getByLabelText('账号'), { target: { value: 'user@example.com' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password-1234' } });
    fireEvent.click(screen.getByRole('button', { name: /^登录$/u }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '两步验证' })).toBeTruthy();
    });
    // 关键：拿到挑战令牌**不等于**登录成功，绝不能写入 accessToken。
    expect(authStore.setAuth).not.toHaveBeenCalled();
  });

  it('远程访问被要求先绑定时切到绑定界面', async () => {
    webClientMocks.login.mockRejectedValueOnce(
      new webClientMocks.TwoFactorSetupRequiredError('setup-abc', 300),
    );
    webClientMocks.beginLoginTotpSetup.mockResolvedValueOnce({
      secret: 'JBSWY3DPEHPK3PXP',
      otpauthUri: 'otpauth://totp/OpenAWork:user?secret=JBSWY3DPEHPK3PXP',
      qrDataUrl: 'data:image/png;base64,AAAA',
    });
    render(<LoginPage />);

    fireEvent.change(screen.getByLabelText('账号'), { target: { value: 'user@example.com' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password-1234' } });
    fireEvent.click(screen.getByRole('button', { name: /^登录$/u }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '需要先绑定两步验证' })).toBeTruthy();
    });
    // 二维码与手抄密钥都要给出来（无法扫码时的兜底）。
    await waitFor(() => {
      expect(screen.getByAltText('两步验证绑定二维码')).toBeTruthy();
    });
    expect(screen.getByDisplayValue('JBSWY3DPEHPK3PXP')).toBeTruthy();
    expect(authStore.setAuth).not.toHaveBeenCalled();
  });
});
