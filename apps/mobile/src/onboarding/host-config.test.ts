import { describe, expect, it } from 'vitest';
import {
  formatHostWorkspaceLabel,
  maskHostApiKey,
  resolvePostLoginDestination,
  validateHostProviderDraft,
} from './host-config';

describe('resolvePostLoginDestination', () => {
  it('首次登录进入 Host 初始化配置', () => {
    expect(resolvePostLoginDestination(false)).toBe('/onboarding/host');
  });

  it('已完成 onboarding 的用户直接进入首页', () => {
    expect(resolvePostLoginDestination(true)).toBe('/home');
  });
});

describe('validateHostProviderDraft', () => {
  const base = {
    providerId: 'openai',
    providerName: 'OpenAI',
    apiKey: 'sk-test',
    hasExistingApiKey: false,
    baseUrlInput: '',
    baseUrlRequired: false,
  };

  it('内置预设允许留空 Base URL（沿用默认）', () => {
    expect(validateHostProviderDraft(base)).toEqual({ ok: true });
  });

  it('缺少 API Key 且网关没有已有密钥时拒绝', () => {
    expect(validateHostProviderDraft({ ...base, apiKey: '   ' })).toEqual({
      ok: false,
      message: '请填写 OpenAI 的 API Key。',
    });
    expect(validateHostProviderDraft({ ...base, apiKey: '', hasExistingApiKey: true })).toEqual({
      ok: true,
    });
  });

  it('自定义 Provider 必填合法 http(s) Base URL', () => {
    expect(
      validateHostProviderDraft({ ...base, providerId: 'custom', baseUrlRequired: true }),
    ).toEqual({
      ok: false,
      message: 'OpenAI 需要填写 http(s) 基础地址。',
    });
    expect(
      validateHostProviderDraft({
        ...base,
        providerId: 'custom',
        baseUrlInput: 'https://api.example.com/v1',
        baseUrlRequired: true,
      }),
    ).toEqual({ ok: true, baseUrl: 'https://api.example.com/v1' });
  });

  it('非法 Base URL 返回校验错误', () => {
    expect(
      validateHostProviderDraft({ ...base, baseUrlInput: 'ftp://api.example.com' }),
    ).toMatchObject({ ok: false });
  });

  it('未选择 Provider 时拒绝', () => {
    expect(validateHostProviderDraft({ ...base, providerId: ' ' })).toEqual({
      ok: false,
      message: '请选择 Provider。',
    });
  });
});

describe('maskHostApiKey', () => {
  it('输入新密钥时显示末 4 位', () => {
    expect(maskHostApiKey('sk-proj-1234abcd')).toBe('••••••••abcd');
    expect(maskHostApiKey('abc')).toBe('••••••••');
  });

  it('留空时沿用已有脱敏占位或显示未填写', () => {
    expect(maskHostApiKey('', 'sk-****abcd')).toBe('sk-****abcd');
    expect(maskHostApiKey('  ')).toBe('未填写');
  });
});

describe('formatHostWorkspaceLabel', () => {
  it('空路径显示网关默认工作区', () => {
    expect(formatHostWorkspaceLabel('  ')).toBe('网关默认工作区');
    expect(formatHostWorkspaceLabel(' /repo ')).toBe('/repo');
  });
});
