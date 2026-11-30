/**
 * 子调用全文（`run_code` / `batch` 子调用被 spill 到磁盘的那份完整输出）的读取客户端。
 *
 * 网关侧的落盘与读取在 `tools/sandbox/sub-call-output-spill.ts`，HTTP 面是
 * `GET /sessions/:sessionId/sub-call-outputs/:toolCallId/:index`。模型只拿得到 300 字符
 * 预览，卡片要展示「完整输出」就必须能自己把全文取回来。
 *
 * ## 为什么 404 返回 `null` 而不是抛错
 *
 * spill 是**可丢弃的加速层**：写失败只告警、7 天过期、会话删除即清。所以「查不到」
 * 是完全正常的状态，调用方要做的是**静默回退到 preview**，而不是弹一个错误提示。
 * 把它抛成 `HttpError` 会让每一张「文件已过期」的旧卡片都跳一次红字 —— 用户既无法
 * 处理，也无从理解。
 *
 * 因此本方法的错误契约只有两档：
 *   - `null`：没有全文（404），**调用方负责回退**；
 *   - `throw`：真实失败（网络异常 / 认证失效 / 5xx / 响应格式不认识），文案已归一。
 *
 * 其余状态码一律抛错：4xx 里除 404 外的（400 序号非法、403 无权限）说明调用方把请求
 * 拼错了或权限出了问题，静默回退会把这个 bug 永远藏起来。
 */

import { HttpError } from './sessions.js';
import {
  authHeader,
  extractJsonErrorMessage,
  fetchWithTimeout,
  isGenericFetchErrorMessage,
  type JsonErrorData,
} from '../gateway/http.js';

/** 一条子调用的完整输出。`kind` 决定 `text` 该怎么消费。 */
export interface SubCallOutputRecord {
  /** `string`：`text` 就是原始文本；`json`：`text` 是 `JSON.stringify` 后的值。 */
  readonly kind: 'string' | 'json';
  readonly text: string;
}

export interface SubCallOutputClient {
  /**
   * 读取一条子调用的完整落盘输出。
   *
   * 没有全文时 resolve `null`（404）——调用方回退到 preview。
   * 只有真实失败（网络 / 认证 / 5xx / 格式异常）才 reject，且文案已归一。
   */
  read(
    token: string,
    input: { sessionId: string; toolCallId: string; index: number; signal?: AbortSignal },
  ): Promise<SubCallOutputRecord | null>;
}

const ACTION_LABEL = '读取子调用全文';

function buildActionErrorMessage(status: number, data: JsonErrorData | undefined): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return `认证失效或当前账号无权${ACTION_LABEL}。`;
  }
  if (status === 404) {
    return `目标子调用结果不存在，无法${ACTION_LABEL}。`;
  }
  return `${ACTION_LABEL}失败（HTTP ${status}）。`;
}

function normalizeError(error: unknown): Error {
  if (error instanceof HttpError) {
    const extracted = extractJsonErrorMessage(
      (error.data ?? undefined) as JsonErrorData | undefined,
    );
    if (extracted) {
      return new HttpError(extracted, error.status, error.data);
    }
    return error;
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0 && !isGenericFetchErrorMessage(message)) {
      return error;
    }
  }
  return new Error(`网络异常，${ACTION_LABEL}失败。`);
}

/**
 * 校验响应体形态。
 *
 * 网关的契约是 `{ kind, text }`；拿到别的东西（SPA 的 index.html 被 fetch 到、
 * 反向代理改写了响应）说明这条链路本身有问题，绝不能被当成「没有全文」吞掉 ——
 * 那会让「网关地址配错」表现为「所有子调用都只有预览」，排查方向被带偏。
 */
function toRecord(payload: unknown): SubCallOutputRecord | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const raw = payload as Record<string, unknown>;
  const kind = raw['kind'];
  const text = raw['text'];
  if ((kind === 'string' || kind === 'json') && typeof text === 'string') {
    return { kind, text };
  }
  return null;
}

export function createSubCallOutputClient(gatewayUrl: string): SubCallOutputClient {
  return {
    async read(token, input) {
      // 序号在本地先卡一道：`index` 是编程入参（不是用户输入），传进 `NaN` / 负数
      // 只可能是调用方写错了。放行会拼出 `/NaN` 这种路径，网关按 400/404 处理，
      // 而本方法把 404 折叠成 `null` —— 于是「传错了参数」会静默退化成「没有全文」，
      // 表现为「卡片上的完整输出按钮点了没反应」，极难定位。宁可当场抛错。
      if (!Number.isSafeInteger(input.index) || input.index < 0) {
        throw new Error(`子调用序号必须是非负整数，无法${ACTION_LABEL}。`);
      }

      // 两个 id 都来自服务端（UUID / toolCallId），正常不含需要转义的字符；
      // 仍然逐段编码：`toolCallId` 由上游模型生成，模型完全可能吐出含 `/` 的值，
      // 不编码会把它切成额外的路径段，请求落到另一条路由上（表现为莫名其妙的 404）。
      const url =
        `${gatewayUrl}/sessions/${encodeURIComponent(input.sessionId)}` +
        `/sub-call-outputs/${encodeURIComponent(input.toolCallId)}/${input.index}`;

      try {
        const res = await fetchWithTimeout(url, {
          method: 'GET',
          headers: authHeader(token),
          signal: input.signal,
        });

        // 「没有全文」是正常状态，不是错误 —— 见文件头。
        if (res.status === 404) {
          return null;
        }

        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as JsonErrorData | null;
          throw new HttpError(
            buildActionErrorMessage(res.status, data ?? undefined),
            res.status,
            data ?? undefined,
          );
        }

        const payload: unknown = await res.json().catch((error: unknown) => {
          // 解析失败必须往上抛：`fetchWithTimeout` 已把「响应是 HTML 而不是 JSON」
          // 包装成可执行文案（`describeNonJsonResponse`），这里吞掉就只剩「没有全文」。
          throw stripNonErrorToError(error);
        });
        const record = toRecord(payload);
        if (record === null) {
          throw new Error(`网关返回的子调用全文格式无效，无法${ACTION_LABEL}。`);
        }
        return record;
      } catch (error) {
        throw normalizeError(error);
      }
    },
  };
}

/** 把非 `Error` 形态的抛出物（少见，但 `res.json()` 的实现不受我们控制）收敛成 `Error`。 */
function stripNonErrorToError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
