import { validateProviderBaseUrlInput } from '../providers/providerSettingsGateway';

export type PostLoginDestination = '/home' | '/onboarding/host';

/**
 * 登录完成后的落地页：首次完成登录（此前未标记 onboarded）进入 Host 初始化配置，
 * 已引导过的用户直接回工作台首页。
 */
export function resolvePostLoginDestination(wasOnboarded: boolean): PostLoginDestination {
  return wasOnboarded ? '/home' : '/onboarding/host';
}

export interface HostProviderDraftInput {
  providerId: string;
  providerName: string;
  apiKey: string;
  hasExistingApiKey: boolean;
  baseUrlInput: string;
  baseUrlRequired: boolean;
}

export interface HostProviderDraftValidation {
  ok: boolean;
  baseUrl?: string;
  message?: string;
}

/** 校验首次 Host 配置里的 Provider 草稿（未填写 Base URL 且内置预设允许为空时沿用默认）。 */
export function validateHostProviderDraft(
  input: HostProviderDraftInput,
): HostProviderDraftValidation {
  const providerId = input.providerId.trim();
  if (providerId.length === 0) {
    return { ok: false, message: '请选择 Provider。' };
  }
  if (input.apiKey.trim().length === 0 && !input.hasExistingApiKey) {
    const name = input.providerName.trim() || '所选 Provider';
    return { ok: false, message: `请填写 ${name} 的 API Key。` };
  }
  const baseValidation = validateProviderBaseUrlInput(input.baseUrlInput, {
    allowEmpty: !input.baseUrlRequired,
    requiredMessage: `${input.providerName.trim() || '所选 Provider'} 需要填写 http(s) 基础地址。`,
  });
  if (!baseValidation.valid) {
    return { ok: false, message: baseValidation.message ?? '基础地址无效。' };
  }
  return {
    ok: true,
    ...(baseValidation.value.length > 0 ? { baseUrl: baseValidation.value } : {}),
  };
}

/** 配置摘要中的密钥掩码：仅展示末 4 位；未输入时沿用网关已有脱敏占位或显示未填写。 */
export function maskHostApiKey(apiKey: string, existingMasked?: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) {
    const existing = existingMasked?.trim() ?? '';
    return existing.length > 0 ? existing : '未填写';
  }
  const tail = trimmed.length > 4 ? trimmed.slice(-4) : '';
  return `••••••••${tail}`;
}

/** 统一展示工作区：空表示使用网关默认工作区。 */
export function formatHostWorkspaceLabel(workspacePath: string): string {
  const trimmed = workspacePath.trim();
  return trimmed.length > 0 ? trimmed : '网关默认工作区';
}
