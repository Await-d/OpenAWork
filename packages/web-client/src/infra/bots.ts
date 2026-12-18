/**
 * Bot / 数字同事客户端（BOT）。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  fetchWithTimeout,
  HttpError,
  isGenericFetchErrorMessage,
  jsonAuthHeaders,
  readJsonErrorData,
  withQuery,
  type JsonErrorData,
} from '../gateway/http.js';

export type BotStatus = 'active' | 'paused' | 'archived';
export type BotTriggerType = 'channel' | 'schedule' | 'github' | 'webhook';
export type BotWhoCanAskSubjectType = 'owner' | 'anyone' | 'user' | 'role' | 'team';

export interface BotView {
  id: string;
  ownerUserId: string;
  name: string;
  avatar: string | null;
  purpose: string;
  persona: string;
  memory: string;
  agentId: string | null;
  providerId: string | null;
  workspaceRoot: string | null;
  status: BotStatus;
  createdAt: string;
  updatedAt: string;
}

export interface BotTriggerView {
  id: string;
  botId: string;
  type: BotTriggerType;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BotWhoCanAskRuleView {
  id: number;
  botId: string;
  subjectType: BotWhoCanAskSubjectType;
  subjectId: string;
}

export interface BotHomeItemView {
  kind: 'notification' | 'task' | 'session';
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  sessionId: string | null;
  detail?: string;
}

export interface BotHomeView {
  needsYou: BotHomeItemView[];
  inProgress: BotHomeItemView[];
  planned: BotHomeItemView[];
  closed: BotHomeItemView[];
}

export interface BotDetailView {
  bot: BotView;
  triggers: BotTriggerView[];
  whoCanAsk: BotWhoCanAskRuleView[];
}

export interface BotHomeResponseView extends BotDetailView {
  home: BotHomeView;
}

export interface BotAuditLogView {
  id: string;
  action: string;
  summary: string;
  detail: string | null;
  sessionId: string | null;
  actorUserId: string | null;
  actorEmail: string | null;
  createdAt: string;
}

export interface CreateBotInput {
  name: string;
  avatar?: string | null;
  purpose?: string;
  persona?: string;
  memory?: string;
  agentId?: string | null;
  providerId?: string | null;
  workspaceRoot?: string | null;
  status?: BotStatus;
  whoCanAsk?: Array<{ subjectType: BotWhoCanAskSubjectType; subjectId?: string }>;
}

export interface UpdateBotInput {
  name?: string;
  avatar?: string | null;
  purpose?: string;
  persona?: string;
  memory?: string;
  agentId?: string | null;
  providerId?: string | null;
  workspaceRoot?: string | null;
  status?: BotStatus;
}

export interface CreateBotTriggerInput {
  type: BotTriggerType;
  config: Record<string, unknown>;
  enabled?: boolean;
}

export interface BotsClient {
  list(token: string, options?: { signal?: AbortSignal }): Promise<BotView[]>;
  create(token: string, input: CreateBotInput): Promise<BotView>;
  get(token: string, botId: string, options?: { signal?: AbortSignal }): Promise<BotDetailView>;
  update(token: string, botId: string, input: UpdateBotInput): Promise<BotView>;
  remove(token: string, botId: string): Promise<void>;
  getMemory(token: string, botId: string): Promise<string>;
  putMemory(token: string, botId: string, memory: string): Promise<string>;
  getHome(
    token: string,
    botId: string,
    options?: { signal?: AbortSignal },
  ): Promise<BotHomeResponseView>;
  listTriggers(token: string, botId: string): Promise<BotTriggerView[]>;
  createTrigger(
    token: string,
    botId: string,
    input: CreateBotTriggerInput,
  ): Promise<{ trigger: BotTriggerView; cronJobId?: string }>;
  deleteTrigger(token: string, botId: string, triggerId: string): Promise<void>;
  getWhoCanAsk(token: string, botId: string): Promise<BotWhoCanAskRuleView[]>;
  putWhoCanAsk(
    token: string,
    botId: string,
    rules: Array<{ subjectType: BotWhoCanAskSubjectType; subjectId?: string }>,
  ): Promise<BotWhoCanAskRuleView[]>;
  getAudit(token: string, botId: string, limit?: number): Promise<BotAuditLogView[]>;
}

function buildBotErrorMessage(
  actionLabel: string,
  status: number,
  data: JsonErrorData | undefined,
): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) return extracted;
  const record = data as { error?: unknown } | undefined;
  if (typeof record?.error === 'string' && record.error.length > 0) return record.error;
  if (status === 401 || status === 403) return `认证失效或当前账号无权${actionLabel}。`;
  if (status === 404) return '目标 Bot 不存在。';
  return `${actionLabel}失败（HTTP ${status}）。`;
}

async function performBotRequest<T>(
  actionLabel: string,
  request: () => Promise<Response>,
): Promise<T> {
  try {
    const response = await request();
    if (!response.ok) {
      const data = await readJsonErrorData<JsonErrorData>(response);
      throw new HttpError(
        buildBotErrorMessage(actionLabel, response.status, data),
        response.status,
        data,
      );
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof Error && isGenericFetchErrorMessage(error.message)) {
      throw new HttpError(`${actionLabel}失败：网络异常，请检查网关连接。`, 0);
    }
    throw error;
  }
}

export function createBotsClient(baseUrl: string): BotsClient {
  const botUrl = (botId: string): string => `${baseUrl}/bots/${encodeURIComponent(botId)}`;
  return {
    async list(token, options) {
      const data = await performBotRequest<{ bots?: BotView[] }>('读取 Bot 列表', () =>
        fetchWithTimeout(`${baseUrl}/bots`, {
          headers: authHeader(token),
          signal: options?.signal,
        }),
      );
      return data.bots ?? [];
    },
    async create(token, input) {
      const data = await performBotRequest<{ bot: BotView }>('创建 Bot', () =>
        fetchWithTimeout(`${baseUrl}/bots`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify(input),
        }),
      );
      return data.bot;
    },
    async get(token, botId, options) {
      return performBotRequest<BotDetailView>('读取 Bot 详情', () =>
        fetchWithTimeout(botUrl(botId), {
          headers: authHeader(token),
          signal: options?.signal,
        }),
      );
    },
    async update(token, botId, input) {
      const data = await performBotRequest<{ bot: BotView }>('更新 Bot', () =>
        fetchWithTimeout(botUrl(botId), {
          method: 'PATCH',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify(input),
        }),
      );
      return data.bot;
    },
    async remove(token, botId) {
      await performBotRequest('删除 Bot', () =>
        fetchWithTimeout(botUrl(botId), {
          method: 'DELETE',
          headers: authHeader(token),
        }),
      );
    },
    async getMemory(token, botId) {
      const data = await performBotRequest<{ memory?: string }>('读取 Bot 记忆', () =>
        fetchWithTimeout(`${botUrl(botId)}/memory`, { headers: authHeader(token) }),
      );
      return data.memory ?? '';
    },
    async putMemory(token, botId, memory) {
      const data = await performBotRequest<{ memory?: string }>('保存 Bot 记忆', () =>
        fetchWithTimeout(`${botUrl(botId)}/memory`, {
          method: 'PUT',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({ memory }),
        }),
      );
      return data.memory ?? memory;
    },
    async getHome(token, botId, options) {
      return performBotRequest<BotHomeResponseView>('读取 Bot Home', () =>
        fetchWithTimeout(`${botUrl(botId)}/home`, {
          headers: authHeader(token),
          signal: options?.signal,
        }),
      );
    },
    async listTriggers(token, botId) {
      const data = await performBotRequest<{ triggers?: BotTriggerView[] }>('读取 Bot 触发器', () =>
        fetchWithTimeout(`${botUrl(botId)}/triggers`, { headers: authHeader(token) }),
      );
      return data.triggers ?? [];
    },
    async createTrigger(token, botId, input) {
      return performBotRequest<{ trigger: BotTriggerView; cronJobId?: string }>(
        '创建 Bot 触发器',
        () =>
          fetchWithTimeout(`${botUrl(botId)}/triggers`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify(input),
          }),
      );
    },
    async deleteTrigger(token, botId, triggerId) {
      await performBotRequest('删除 Bot 触发器', () =>
        fetchWithTimeout(`${botUrl(botId)}/triggers/${encodeURIComponent(triggerId)}`, {
          method: 'DELETE',
          headers: authHeader(token),
        }),
      );
    },
    async getWhoCanAsk(token, botId) {
      const data = await performBotRequest<{ rules?: BotWhoCanAskRuleView[] }>(
        '读取 who-can-ask',
        () => fetchWithTimeout(`${botUrl(botId)}/who-can-ask`, { headers: authHeader(token) }),
      );
      return data.rules ?? [];
    },
    async putWhoCanAsk(token, botId, rules) {
      const data = await performBotRequest<{ rules?: BotWhoCanAskRuleView[] }>(
        '更新 who-can-ask',
        () =>
          fetchWithTimeout(`${botUrl(botId)}/who-can-ask`, {
            method: 'PUT',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ rules }),
          }),
      );
      return data.rules ?? [];
    },
    async getAudit(token, botId, limit) {
      const params = new URLSearchParams();
      if (limit !== undefined) params.set('limit', String(limit));
      const url =
        params.size > 0 ? withQuery(`${botUrl(botId)}/audit`, params) : `${botUrl(botId)}/audit`;
      const data = await performBotRequest<{ logs?: BotAuditLogView[] }>('读取 Bot 审计', () =>
        fetchWithTimeout(url, { headers: authHeader(token) }),
      );
      return data.logs ?? [];
    },
  };
}
