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

export type BotRequestKind = 'question' | 'handoff' | 'status';
export type BotRequestStatus = 'pending' | 'answered' | 'expired' | 'denied';
export type BotRequestDirection = 'inbox' | 'outbox';

export interface BotRequestView {
  id: string;
  ownerUserId: string;
  fromBotId: string;
  toBotId: string;
  fromBotName: string | null;
  toBotName: string | null;
  kind: BotRequestKind;
  subject: string;
  body: string;
  chainDepth: number;
  parentRequestId: string | null;
  dedupeKey: string;
  status: BotRequestStatus;
  answer: string | null;
  answerSessionId: string | null;
  fromSessionId: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface ListBotRequestsParams {
  direction?: BotRequestDirection;
  status?: BotRequestStatus;
  limit?: number;
}

export interface CreateBotRequestInput {
  toBotId?: string;
  toBotName?: string;
  kind: BotRequestKind;
  subject: string;
  body: string;
  parentRequestId?: string;
}

export interface BotGroupMemberView {
  groupId: string;
  botId: string;
  botName: string;
  botAvatar: string | null;
  botStatus: BotStatus;
  joinedAt: string;
}

export interface BotGroupView {
  id: string;
  ownerUserId: string;
  name: string;
  avatar: string | null;
  sessionId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  members: BotGroupMemberView[];
}

export interface CreateBotGroupInput {
  name: string;
  avatar?: string | null;
  botIds: string[];
}

export interface UpdateBotGroupInput {
  name?: string;
  avatar?: string | null;
}

export interface SendBotGroupMessageInput {
  messageId: string;
  expectedRevision?: number;
  text: string;
}

export interface BotGroupMessageReplyView {
  botId: string;
  botName: string;
  text: string;
  error?: string;
}

export interface SendBotGroupMessageResultView {
  groupId: string;
  messageId: string;
  revision: number;
  audienceBotIds: string[];
  replies: BotGroupMessageReplyView[];
}

export interface BotMemoryRevisionView {
  id: string;
  botId: string;
  ownerUserId: string;
  memory: string;
  reason: string;
  createdAt: string;
}

export interface AssignToBotInput {
  kind: 'notification' | 'task';
  id: string;
}

export interface BotAutonomySettingsView {
  botId: string;
  ownerUserId: string;
  memoryUpkeepEnabled: boolean;
  memoryUpkeepIntervalMs: number;
  lookAroundEnabled: boolean;
  lookAroundIntervalMs: number;
  lastMemoryUpkeepAt: string | null;
  lastLookAroundAt: string | null;
  updatedAt: string;
}

export interface UpdateBotAutonomyInput {
  memoryUpkeepEnabled?: boolean;
  memoryUpkeepIntervalMs?: number;
  lookAroundEnabled?: boolean;
  lookAroundIntervalMs?: number;
}

export interface BotsClient {
  list(token: string, options?: { signal?: AbortSignal }): Promise<BotView[]>;
  create(token: string, input: CreateBotInput): Promise<BotView>;
  get(token: string, botId: string, options?: { signal?: AbortSignal }): Promise<BotDetailView>;
  update(token: string, botId: string, input: UpdateBotInput): Promise<BotView>;
  remove(token: string, botId: string): Promise<void>;
  /** 发起 Home Chat：新建一条绑定该 Bot 身份的会话并返回会话 id。 */
  startChat(token: string, botId: string): Promise<{ sessionId: string }>;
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
  listRequests(
    token: string,
    botId: string,
    params?: ListBotRequestsParams,
  ): Promise<BotRequestView[]>;
  createRequest(
    token: string,
    botId: string,
    input: CreateBotRequestInput,
  ): Promise<{ request: BotRequestView; duplicate: boolean }>;
  replyRequest(
    token: string,
    botId: string,
    requestId: string,
    body: string,
  ): Promise<{ request: BotRequestView; alreadyAnswered: boolean }>;
  listGroups(token: string): Promise<BotGroupView[]>;
  createGroup(token: string, input: CreateBotGroupInput): Promise<BotGroupView>;
  getGroup(token: string, groupId: string): Promise<BotGroupView>;
  updateGroup(token: string, groupId: string, input: UpdateBotGroupInput): Promise<BotGroupView>;
  removeGroup(token: string, groupId: string): Promise<void>;
  addGroupMember(token: string, groupId: string, botId: string): Promise<BotGroupView>;
  removeGroupMember(token: string, groupId: string, botId: string): Promise<BotGroupView>;
  sendGroupMessage(
    token: string,
    groupId: string,
    input: SendBotGroupMessageInput,
  ): Promise<SendBotGroupMessageResultView>;
  listMemoryRevisions(
    token: string,
    botId: string,
    limit?: number,
  ): Promise<BotMemoryRevisionView[]>;
  restoreMemoryRevision(
    token: string,
    botId: string,
    revisionId: string,
  ): Promise<{ bot: BotView; memory: string }>;
  triggerMemoryUpkeep(token: string, botId: string): Promise<{ sessionId: string }>;
  triggerLookAround(token: string, botId: string): Promise<{ sessionId: string }>;
  assignToBot(
    token: string,
    botId: string,
    input: AssignToBotInput,
  ): Promise<{ sessionId: string }>;
  getAutonomy(token: string, botId: string): Promise<BotAutonomySettingsView>;
  updateAutonomy(
    token: string,
    botId: string,
    input: UpdateBotAutonomyInput,
  ): Promise<BotAutonomySettingsView>;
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

function requireBotSessionId(
  actionLabel: string,
  data: { sessionId?: string },
): { sessionId: string } {
  if (typeof data.sessionId !== 'string' || data.sessionId.length === 0) {
    throw new Error(`${actionLabel}失败：网关未返回会话 ID。`);
  }
  return { sessionId: data.sessionId };
}

/**
 * 群聊室发送的超时预算。
 *
 * `POST /bot-groups/:groupId/messages` 在网关侧会**串行 await** 每个被选中的 Bot
 * 的完整后台会话（LLM 回合），不是 202 异步接口；默认 20s 的 `fetchWithTimeout`
 * 会在第一个 Bot 还没回复时就中止请求，前端误报失败而服务端仍在跑。
 * 这里给足 10 分钟；真实耗时超过预算时至少提示可重试。
 */
export const BOT_GROUP_SEND_TIMEOUT_MS = 10 * 60_000;

export function createBotsClient(baseUrl: string): BotsClient {
  const botUrl = (botId: string): string => `${baseUrl}/bots/${encodeURIComponent(botId)}`;
  const groupUrl = (groupId: string): string =>
    `${baseUrl}/bot-groups/${encodeURIComponent(groupId)}`;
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
    async startChat(token, botId) {
      const data = await performBotRequest<{ sessionId?: string }>('发起 Bot 对话', () =>
        fetchWithTimeout(`${botUrl(botId)}/chat`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({}),
        }),
      );
      return requireBotSessionId('发起 Bot 对话', data);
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
    async listRequests(token, botId, params) {
      const search = new URLSearchParams();
      if (params?.direction) search.set('direction', params.direction);
      if (params?.status) search.set('status', params.status);
      if (params?.limit !== undefined) search.set('limit', String(params.limit));
      const base = `${botUrl(botId)}/requests`;
      const url = search.size > 0 ? withQuery(base, search) : base;
      const data = await performBotRequest<{ requests?: BotRequestView[] }>('读取 Bot 请求', () =>
        fetchWithTimeout(url, { headers: authHeader(token) }),
      );
      return data.requests ?? [];
    },
    async createRequest(token, botId, input) {
      const data = await performBotRequest<{ request: BotRequestView; duplicate?: boolean }>(
        '发送 Bot 请求',
        () =>
          fetchWithTimeout(`${botUrl(botId)}/requests`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify(input),
          }),
      );
      return { request: data.request, duplicate: data.duplicate === true };
    },
    async replyRequest(token, botId, requestId, body) {
      const data = await performBotRequest<{
        request: BotRequestView;
        alreadyAnswered?: boolean;
      }>('回复 Bot 请求', () =>
        fetchWithTimeout(`${botUrl(botId)}/requests/${encodeURIComponent(requestId)}/reply`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({ body }),
        }),
      );
      return { request: data.request, alreadyAnswered: data.alreadyAnswered === true };
    },
    async listGroups(token) {
      const data = await performBotRequest<{ groups?: BotGroupView[] }>('读取群聊室列表', () =>
        fetchWithTimeout(`${baseUrl}/bot-groups`, { headers: authHeader(token) }),
      );
      return data.groups ?? [];
    },
    async createGroup(token, input) {
      const data = await performBotRequest<{ group: BotGroupView }>('创建群聊室', () =>
        fetchWithTimeout(`${baseUrl}/bot-groups`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify(input),
        }),
      );
      return data.group;
    },
    async getGroup(token, groupId) {
      const data = await performBotRequest<{ group: BotGroupView }>('读取群聊室', () =>
        fetchWithTimeout(groupUrl(groupId), { headers: authHeader(token) }),
      );
      return data.group;
    },
    async updateGroup(token, groupId, input) {
      const data = await performBotRequest<{ group: BotGroupView }>('更新群聊室', () =>
        fetchWithTimeout(groupUrl(groupId), {
          method: 'PATCH',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify(input),
        }),
      );
      return data.group;
    },
    async removeGroup(token, groupId) {
      await performBotRequest('删除群聊室', () =>
        fetchWithTimeout(groupUrl(groupId), {
          method: 'DELETE',
          headers: authHeader(token),
        }),
      );
    },
    async addGroupMember(token, groupId, botId) {
      const data = await performBotRequest<{ group: BotGroupView }>('添加群聊室成员', () =>
        fetchWithTimeout(`${groupUrl(groupId)}/members`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({ botId }),
        }),
      );
      return data.group;
    },
    async removeGroupMember(token, groupId, botId) {
      const data = await performBotRequest<{ group: BotGroupView }>('移除群聊室成员', () =>
        fetchWithTimeout(`${groupUrl(groupId)}/members/${encodeURIComponent(botId)}`, {
          method: 'DELETE',
          headers: authHeader(token),
        }),
      );
      return data.group;
    },
    async sendGroupMessage(token, groupId, input) {
      const data = await performBotRequest<{
        groupId: string;
        messageId: string;
        revision: number;
        audienceBotIds?: string[];
        replies?: BotGroupMessageReplyView[];
      }>('发送群聊室消息', () =>
        fetchWithTimeout(`${groupUrl(groupId)}/messages`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify(input),
          // 网关会等每个 Bot 的完整回合结束才返回，不能用默认 20s 超时。
          timeoutMs: BOT_GROUP_SEND_TIMEOUT_MS,
        }),
      );
      return {
        groupId: data.groupId,
        messageId: data.messageId,
        revision: data.revision,
        audienceBotIds: data.audienceBotIds ?? [],
        replies: data.replies ?? [],
      };
    },
    async listMemoryRevisions(token, botId, limit) {
      const search = new URLSearchParams();
      if (limit !== undefined) search.set('limit', String(limit));
      const base = `${botUrl(botId)}/memory/revisions`;
      const url = search.size > 0 ? withQuery(base, search) : base;
      const data = await performBotRequest<{ revisions?: BotMemoryRevisionView[] }>(
        '读取 Bot 记忆历史',
        () => fetchWithTimeout(url, { headers: authHeader(token) }),
      );
      return data.revisions ?? [];
    },
    async restoreMemoryRevision(token, botId, revisionId) {
      const data = await performBotRequest<{ bot: BotView; memory?: string }>(
        '恢复 Bot 记忆历史',
        () =>
          fetchWithTimeout(`${botUrl(botId)}/memory/restore/${encodeURIComponent(revisionId)}`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({}),
          }),
      );
      return { bot: data.bot, memory: data.memory ?? data.bot.memory };
    },
    async triggerMemoryUpkeep(token, botId) {
      const data = await performBotRequest<{ sessionId?: string }>('触发记忆整理', () =>
        fetchWithTimeout(`${botUrl(botId)}/memory/upkeep`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({}),
        }),
      );
      return requireBotSessionId('触发记忆整理', data);
    },
    async triggerLookAround(token, botId) {
      const data = await performBotRequest<{ sessionId?: string }>('触发巡检', () =>
        fetchWithTimeout(`${botUrl(botId)}/look-around`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({}),
        }),
      );
      return requireBotSessionId('触发巡检', data);
    },
    async assignToBot(token, botId, input) {
      const data = await performBotRequest<{ sessionId?: string }>('分配给 Bot', () =>
        fetchWithTimeout(`${botUrl(botId)}/assign`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify(input),
        }),
      );
      return requireBotSessionId('分配给 Bot', data);
    },
    async getAutonomy(token, botId) {
      const data = await performBotRequest<{ settings: BotAutonomySettingsView }>(
        '读取 Bot 自治配置',
        () => fetchWithTimeout(`${botUrl(botId)}/autonomy`, { headers: authHeader(token) }),
      );
      return data.settings;
    },
    async updateAutonomy(token, botId, input) {
      const data = await performBotRequest<{ settings: BotAutonomySettingsView }>(
        '更新 Bot 自治配置',
        () =>
          fetchWithTimeout(`${botUrl(botId)}/autonomy`, {
            method: 'PUT',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify(input),
          }),
      );
      return data.settings;
    },
  };
}
