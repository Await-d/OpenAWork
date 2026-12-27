// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ChatSettingsProvider } from '../../utils/chat/chat-session-defaults.js';
import { useProviderFastMode } from './useProviderFastMode.js';

function makeProviders(): ChatSettingsProvider[] {
  return [
    {
      id: 'openai',
      name: 'OpenAI',
      type: 'openai',
      enabled: true,
      defaultModels: [],
    },
  ];
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useProviderFastMode', () => {
  it('切换 Fast 模式写回设置服务并就地更新本地 provider', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: true, providerId: 'openai', openaiFastMode: true }),
    );
    vi.stubGlobal('fetch', fetchMock);
    let providers = makeProviders();
    const setProviders = vi.fn((updater: unknown) => {
      providers =
        typeof updater === 'function'
          ? (updater as (current: ChatSettingsProvider[]) => ChatSettingsProvider[])(providers)
          : (updater as ChatSettingsProvider[]);
    });

    const { result } = renderHook(() =>
      useProviderFastMode({
        activeProviderType: 'openai',
        effectiveProviderId: 'openai',
        gatewayUrl: 'https://gw.test',
        setProviders,
        token: 'tok-1',
      }),
    );

    await act(async () => {
      await result.current(true);
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gw.test/settings/providers/fast-mode',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ providerId: 'openai', enabled: true }),
      }),
    );
    expect(providers[0]?.openaiFastMode).toBe(true);
  });

  it('非 openai provider 直接报错且不发请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const setProviders = vi.fn();

    const { result } = renderHook(() =>
      useProviderFastMode({
        activeProviderType: 'anthropic',
        effectiveProviderId: 'anthropic',
        gatewayUrl: 'https://gw.test',
        setProviders,
        token: 'tok-1',
      }),
    );

    await expect(result.current(true)).rejects.toThrow('当前没有可配置的 OpenAI Provider。');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(setProviders).not.toHaveBeenCalled();
  });
});
