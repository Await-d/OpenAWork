/**
 * 网关 `/health` 探活客户端：返回 `true` 表示服务可达。
 *
 * 不要求鉴权——桌面端 sidecar 启动时 / 移动端 onboarding 也会调用，
 * 这些场景下 token 不一定就绪。
 *
 * 超时走 {@link fetchWithTimeout}（AbortController + setTimeout），
 * **禁止** `AbortSignal.timeout`：React Native 的 AbortSignal polyfill
 * （`abort-controller@3`）没有 `.timeout`，一调用就 TypeError，
 * 会被 catch 吞掉后恒返回 false，手机端表现为“无法连接到网关”。
 */

import { fetchWithTimeout } from '../gateway/http.js';

const DEFAULT_HEALTH_TIMEOUT_MS = 2_500;

export interface HealthClient {
  check(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<boolean>;
}

/**
 * 读取 `/health` 响应体并加一层固定超时：`fetchWithTimeout` 只覆盖到响应头
 * 返回，若对面（例如占用端口的其他程序）发完响应头后卡住响应体，直接
 * `response.json()` 会把探活永远挂住。
 */
function readHealthPayload(response: Response, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(
      () => reject(new Error('health response body timeout')),
      timeoutMs,
    );
    response.json().then(
      (payload) => {
        globalThis.clearTimeout(timer);
        resolve(payload);
      },
      (error: unknown) => {
        globalThis.clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export function createHealthClient(baseUrl: string): HealthClient {
  return {
    async check(options) {
      try {
        const timeoutMs = options?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
        const response = await fetchWithTimeout(`${baseUrl}/health`, {
          signal: options?.signal,
          timeoutMs,
        });
        if (!response.ok) {
          return false;
        }
        // 不能只看 HTTP 2xx：端口可能被其他程序占用，而对方恰好也在 /health
        // 返回 200（例如 `{"status":"healthy"}`）。OpenAWork 网关的健康端点
        // 固定返回 `{"status":"ok"}`，校验响应体才能确认对面确实是网关。
        const payload = await readHealthPayload(response, timeoutMs);
        return (
          typeof payload === 'object' &&
          payload !== null &&
          (payload as { status?: unknown }).status === 'ok'
        );
      } catch {
        return false;
      }
    },
  };
}

export async function isGatewayHealthy(
  baseUrl: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<boolean> {
  return createHealthClient(baseUrl).check(options);
}
