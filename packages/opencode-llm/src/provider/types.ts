import { z } from 'zod';
import type { ProviderID } from '../schema/ids.js';

/**
 * 提供者配置 Schema
 */
const providerConfigShape = z.object({
  /** API Key */
  apiKey: z.string().min(1, 'API Key 不能为空'),
  /** Base URL */
  baseUrl: z.string().url('Base URL 必须是有效的 URL').optional(),
  /**
   * @deprecated Base URL 不再按主机名/网段设限，本字段仅为兼容既有配置保留。
   */
  allowInsecureLocalhost: z.boolean().optional(),
  /** 超时时间（毫秒） */
  timeout: z.number().int().positive().default(60000),
  /** 最大重试次数 */
  maxRetries: z.number().int().nonnegative().default(3),
  /** 自定义请求头 */
  headers: z.record(z.string(), z.string()).optional(),
  /** 其他自定义配置 */
  extra: z.record(z.string(), z.unknown()).optional(),
});

/**
 * @deprecated Base URL 不再按主机名/网段设限，本选项已无效果，仅为兼容既有调用方保留。
 */
export interface ProviderBaseUrlValidationOptions {
  readonly allowInsecureLocalhost?: boolean;
}

/**
 * 校验 Provider Base URL。
 *
 * 只保证 URL 可解析且协议是 http/https —— **不再按主机名/网段设限**。本机回环、
 * 私有网段（RFC1918 / CGNAT / IPv6 ULA）、link-local、云 metadata 端点、
 * `host.docker.internal` 等地址一律放行：自建 Ollama / vLLM / 局域网中转 /
 * Tailscale 出口等部署形态都要求能直填这些地址，由用户自己填的 baseUrl 属于
 * 可信配置，不应被当成 SSRF 面拦截。
 *
 * 需要 SSRF 防护的链路（web_fetch、入站图片下载、公网 URL 抓取等）在各自入口
 * 单独做守卫，不复用本函数。
 */
export function validateProviderBaseUrl(
  baseUrl: string | undefined,
  _options: ProviderBaseUrlValidationOptions = {},
): void {
  if (baseUrl === undefined) return;
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Base URL 必须使用 http 或 https 协议');
  }
}

export const ProviderConfigSchema = providerConfigShape.superRefine((value, context) => {
  if (value.baseUrl === undefined) return;
  try {
    validateProviderBaseUrl(value.baseUrl, {
      allowInsecureLocalhost: value.allowInsecureLocalhost,
    });
  } catch (error) {
    if (error instanceof Error) {
      context.addIssue({ code: 'custom', path: ['baseUrl'], message: error.message });
      return;
    }
    throw error;
  }
});

export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/**
 * 提供者元数据
 */
export interface ProviderMetadata {
  /** 提供者 ID */
  readonly id: ProviderID;
  /** 显示名称 */
  readonly displayName: string;
  /** 描述 */
  readonly description?: string;
  /** 支持的模型列表 */
  readonly supportedModels?: readonly string[];
  /** 默认 Base URL */
  readonly defaultBaseUrl?: string;
  /** 是否需要 API Key */
  readonly requiresApiKey: boolean;
}

/**
 * 提供者状态
 */
export type ProviderStatus = 'active' | 'inactive' | 'error';

/**
 * 提供者信息
 */
export interface ProviderInfo extends ProviderMetadata {
  /** 当前状态 */
  readonly status: ProviderStatus;
  /** 配置是否有效 */
  readonly isConfigured: boolean;
  /** 错误信息（如果有） */
  readonly error?: string;
}
