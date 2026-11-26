import { afterEach, describe, expect, it, vi } from 'vitest';

import { changeAccount } from './auth.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('changeAccount', () => {
  it('成功时返回新令牌对与规范化账号，并带上 Bearer 与两个字段', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return {
        ok: true,
        json: async () => ({
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
          expiresIn: '900s',
          email: 'renamed-admin',
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const result = await changeAccount(
      'http://localhost:3000',
      'access-token',
      'old-pass-1234',
      '  Renamed-Admin  ',
    );

    expect(result.email).toBe('renamed-admin');
    expect(result.accessToken).toBe('new-access');
    expect(capturedUrl).toBe('http://localhost:3000/auth/change-account');
    expect(capturedInit?.method).toBe('POST');
    expect((capturedInit?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer access-token',
    );
    expect(JSON.parse(String(capturedInit?.body))).toEqual({
      currentPassword: 'old-pass-1234',
      newAccount: '  Renamed-Admin  ',
    });
  });

  it('服务端拒绝时透出服务端中文文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        json: async () => ({ error: '该账号已被占用。' }),
      } as unknown as Response;
    }) as typeof fetch;

    await expect(
      changeAccount('http://localhost:3000', 'access-token', 'old-pass-1234', 'taken'),
    ).rejects.toThrow('该账号已被占用。');
  });

  it('网络异常时转换成中文网络错误', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Failed to fetch');
    }) as typeof fetch;

    await expect(
      changeAccount('http://localhost:3000', 'access-token', 'old-pass-1234', 'new-admin'),
    ).rejects.toThrow('网络异常，修改账号失败。');
  });
});
