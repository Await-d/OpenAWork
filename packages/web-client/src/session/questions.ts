import type { DialogueMode } from '@openAwork/shared';
import { HttpError } from './sessions.js';
import {
  normalizePendingQuestionRequest,
  normalizePendingQuestionRequests,
} from './question-normalization.js';
import {
  extractJsonErrorMessage,
  isGenericFetchErrorMessage,
  type JsonErrorData,
  fetchWithTimeout,
} from '../gateway/http.js';

export interface PendingQuestionOption {
  label: string;
  description: string;
  preview?: string;
  recommended?: boolean;
}

export interface PendingQuestionItem {
  header: string;
  multiple?: boolean;
  options: PendingQuestionOption[];
  question: string;
  nodeId?: string;
  round?: number;
}

export interface PendingQuestionRequest {
  createdAt: string;
  questions: PendingQuestionItem[];
  requestId: string;
  sessionId: string;
  status: 'pending' | 'answered' | 'dismissed';
  title: string;
  toolName: string;
}

/**
 * 回答问题的结果。`dialogueMode` 只在服务端改动了会话对话模式时出现——
 * 典型场景是澄清模式的共识确认 / 计划批准触发了「自动切换到编程模式」。
 *
 * `alreadyResolved` 是网关的幂等收口信号：请求已被另一端回答 / 跳过时返回
 * `true`（响应体 `{ ok: true, alreadyResolved: true }`）。旧网关不返回该字段，
 * 消费端必须按缺失 / false 处理以保持向后兼容。
 */
export interface QuestionReplyResult {
  alreadyResolved?: boolean;
  dialogueMode?: DialogueMode;
}

export interface QuestionsClient {
  listPending(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<PendingQuestionRequest[]>;
  reply(
    token: string,
    sessionId: string,
    payload: { answers?: string[][]; requestId: string; status: 'answered' | 'dismissed' },
  ): Promise<QuestionReplyResult>;
}

function authHeader(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

function toDialogueMode(value: unknown): DialogueMode | undefined {
  return value === 'clarify' || value === 'coding' || value === 'programmer' ? value : undefined;
}

/**
 * 网关所有返回待处理问题的地方给的都是**原始 JSON 透传**：多选标记的字段名是工具
 * 入参的 `multiSelect`，而本文件的模型用 `multiple`。归一化实现放在
 * `./question-normalization.js`（`sessions.ts` 的 `getStatus` / `getRecovery` /
 * `getSharedWithMe` 也要用，留在本文件会与 `sessions.js` 形成循环导入）。
 *
 * 这里重新导出，保持既有消费者（`index.ts` 的公开出口、recovery 读模型）的导入路径
 * 不变。
 */
export { normalizePendingQuestionRequest, normalizePendingQuestionRequests };

function buildQuestionsActionErrorMessage(
  actionLabel: string,
  status: number,
  data: JsonErrorData | undefined,
): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return `认证失效或当前账号无权${actionLabel}。`;
  }
  if (status === 404) {
    return `目标问题请求资源不存在，无法${actionLabel}。`;
  }
  if (status === 409) {
    return `当前状态不允许${actionLabel}。`;
  }
  return `${actionLabel}失败（HTTP ${status}）。`;
}

function isGenericQuestionsNetworkErrorMessage(message: string): boolean {
  return isGenericFetchErrorMessage(message);
}

function normalizeQuestionsError(actionLabel: string, error: unknown): Error {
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
    if (message.length > 0 && !isGenericQuestionsNetworkErrorMessage(message)) {
      return error;
    }
  }
  return new Error(`网络异常，${actionLabel}失败。`);
}

async function performQuestionsRequest<T>(input: {
  actionLabel: string;
  parseJson?: boolean;
  request: () => Promise<Response>;
}): Promise<T> {
  try {
    const res = await input.request();
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as JsonErrorData | null;
      throw new HttpError(
        buildQuestionsActionErrorMessage(input.actionLabel, res.status, data ?? undefined),
        res.status,
        data ?? undefined,
      );
    }
    if (input.parseJson === false || res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  } catch (error) {
    throw normalizeQuestionsError(input.actionLabel, error);
  }
}

export function createQuestionsClient(gatewayUrl: string): QuestionsClient {
  return {
    async listPending(token, sessionId, options) {
      const data = await performQuestionsRequest<{ requests?: unknown[] }>({
        actionLabel: '读取待处理问题请求',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/questions/pending`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      // 网关按原始 JSON 透传，多选标记的字段名（`multiSelect`）与前端模型
      // （`multiple`）不一致，必须在这里归一化，否则一律按单选渲染 / 提交。
      return normalizePendingQuestionRequests(data.requests);
    },

    async reply(token, sessionId, payload) {
      const data = await performQuestionsRequest<{
        alreadyResolved?: unknown;
        dialogueMode?: unknown;
      }>({
        actionLabel: '回复问题请求',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/questions/reply`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify(payload),
          }),
      });
      const dialogueMode = toDialogueMode(data?.dialogueMode);
      const alreadyResolved = data?.alreadyResolved === true;
      return {
        ...(alreadyResolved ? { alreadyResolved: true } : {}),
        ...(dialogueMode ? { dialogueMode } : {}),
      };
    },
  };
}
