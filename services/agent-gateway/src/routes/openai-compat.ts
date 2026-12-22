/**
 * OpenAI / Anthropic 兼容出口（`/v1/*`）。
 *
 * 网关自身只服务自家 Web / Desktop（`/sessions`、`/stream`…），没有推理出口。
 * 而 `oaw`（OpenAWork CLI）这类客户端只认 `/v1/chat/completions`、`/v1/responses`、
 * `/v1/messages` 与 `/v1/models`。本文件把「用户已配置的 provider × model」投影成
 * 标准模型目录，并把推理请求**原样透传**给对应上游——协议由 provider 的
 * `upstreamProtocol` 决定，网关只做路由与凭据注入，不改写协议语义。
 *
 * 三条不变量：
 * 1. **没有 `OPENAWORK_CLI_API_KEY` 就整体 503**。网关默认监听 0.0.0.0，缺省放行
 *    等于把用户的模型额度暴露给整个局域网。
 * 2. **模型键带 provider 前缀**（`<providerId>::<modelId>`）。不同 provider 存在
 *    同名模型，裸 modelId 的归属是不确定的；解析时允许裸 id 回退，但只在唯一命中时生效。
 * 3. **响应必须真正结束**。`oaw` 的 `chat_completions` / `responses` 客户端在
 *    `[DONE]` / `response.completed` 之后仍会等连接关闭；这里一律 `Connection: close`。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import type { AIModelConfig, AIProvider, UpstreamPrefixRule } from '@openAwork/agent-core';
import { sqliteAll, sqliteGet } from '../infra/db.js';
import { materializeProviderConfig } from '../provider/provider-config.js';
import { resolveModelRouteFromProvider } from '../provider/model-router.js';
import { loadGlobalUpstreamPrefixRules } from '../provider/upstream-prefix-rules-store.js';
import type { UpstreamProtocol } from './upstream-protocol.js';

/** 缺省关闭：未配置即拒绝服务。 */
const CLI_TOKEN_ENV = 'OPENAWORK_CLI_API_KEY';
/** 可选：多用户部署下指定 CLI 归属的账号（默认取唯一配置了 provider 的账号）。 */
const CLI_USER_EMAIL_ENV = 'OPENAWORK_CLI_USER_EMAIL';

const MODEL_KEY_SEPARATOR = '::';
const REQUEST_BODY_LIMIT = 40 * 1024 * 1024;
const ANTHROPIC_DEFAULT_VERSION = '2023-06-01';

/** 对外路径 → 上游协议。 */
const PATH_PROTOCOL: Readonly<Record<string, UpstreamProtocol>> = Object.freeze({
  '/v1/chat/completions': 'chat_completions',
  '/v1/responses': 'responses',
  '/v1/messages': 'anthropic_messages',
});

/** 上游协议 → 追加到 base URL 的路径。 */
const PROTOCOL_SUFFIX: Readonly<Record<UpstreamProtocol, string>> = Object.freeze({
  chat_completions: '/chat/completions',
  responses: '/responses',
  anthropic_messages: '/messages',
});

/** 上游协议 → `oaw` 在 `/v1/models` 里认识的 `api_backend` 字面量。 */
const PROTOCOL_API_BACKEND: Readonly<Record<UpstreamProtocol, string>> = Object.freeze({
  chat_completions: 'chat_completions',
  responses: 'responses',
  anthropic_messages: 'messages',
});

interface UserSettingRow {
  value: string;
}

interface ModelTarget {
  readonly provider: AIProvider;
  readonly model: AIModelConfig;
}

const parseStoredJson = (value: string | undefined): unknown => {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
};

const readCliToken = (): string => (globalThis.process?.env[CLI_TOKEN_ENV] ?? '').trim();

/**
 * 定长比较：把两边都摘要成 32 字节再比，避免长度差异泄露密钥长度。
 */
const tokenMatches = (expected: string, actual: string): boolean => {
  const left = createHash('sha256').update(expected).digest();
  const right = createHash('sha256').update(actual).digest();
  return timingSafeEqual(left, right);
};

/** 从 `Authorization: Bearer <t>` 或 `x-api-key: <t>` 取调用方凭据。 */
const readRequestToken = (request: FastifyRequest): string => {
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) return match[1].trim();
  }
  const headerKey = request.headers['x-api-key'];
  if (typeof headerKey === 'string') return headerKey.trim();
  return '';
};

/**
 * 鉴权失败时直接写响应并返回 `false`。
 *
 * 未配置密钥 → 503（部署问题，不是调用方问题）；配置了但没对上 → 401。
 */
const authorize = (request: FastifyRequest, reply: FastifyReply): boolean => {
  const expected = readCliToken();
  if (expected.length === 0) {
    void reply.code(503).send({
      error: {
        type: 'configuration_error',
        message: `Gateway CLI egress is disabled: set ${CLI_TOKEN_ENV} in the gateway environment file and restart.`,
      },
    });
    return false;
  }
  const actual = readRequestToken(request);
  if (actual.length === 0 || !tokenMatches(expected, actual)) {
    void reply.code(401).send({
      error: {
        type: 'invalid_request_error',
        code: 'invalid_api_key',
        message: 'Invalid API key for the gateway /v1 egress.',
      },
    });
    return false;
  }
  return true;
};

/**
 * 解析 CLI 归属账号。
 *
 * 显式配置优先；否则取「唯一配置过 provider 的账号」。多个账号且没有显式指定时
 * 直接失败——猜错账号会让 CLI 用别人的模型额度。
 */
/**
 * 解析 CLI 请求归属哪个账号。
 *
 * `external-mirror` 也用它 —— 镜像记录必须落在同一个账号下，否则 CLI 建的 session
 * 和它发的事件会分属两个 owner。
 */
export const resolveCliUserId = (): { userId: string } | { error: string } => {
  const email = (globalThis.process?.env[CLI_USER_EMAIL_ENV] ?? '').trim();
  if (email.length > 0) {
    const row = sqliteGet<{ id: string }>('SELECT id FROM users WHERE email = ?', [email]);
    if (!row) return { error: `No user with email ${email} (${CLI_USER_EMAIL_ENV}).` };
    return { userId: row.id };
  }

  const rows = sqliteAll<{ user_id: string }>(
    `SELECT user_id FROM user_settings WHERE key = 'providers' ORDER BY rowid LIMIT 2`,
  );
  if (rows.length === 0) {
    return {
      error: 'No provider configuration found; configure a model provider in OpenAWork first.',
    };
  }
  if (rows.length > 1) {
    return {
      error: `Multiple accounts have provider configuration; set ${CLI_USER_EMAIL_ENV} to pick one.`,
    };
  }
  return { userId: rows[0]!.user_id };
};

/**
 * 读取「用户真正配置过」的 provider。
 *
 * `materializeProviderConfig` 会按 `BUILTIN_PROVIDER_TYPES` 把**所有内置平台**补进
 * 结果里（用户没配过的也算），读设置页时这是想要的；但对推理出口是灾难——那会把
 * 几十个没有凭据的模型摆给 CLI，选中就 401。因此这里用落库的 provider id 集合做交集。
 */
const loadProviders = async (userId: string): Promise<AIProvider[]> => {
  const providersRow = sqliteGet<UserSettingRow>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = 'providers'`,
    [userId],
  );
  const selectionRow = sqliteGet<UserSettingRow>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = 'active_selection'`,
    [userId],
  );
  const rawProviders = parseStoredJson(providersRow?.value);
  const savedIds = new Set(
    (Array.isArray(rawProviders) ? rawProviders : [])
      .map((entry) => (entry as { id?: unknown } | null)?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );

  const { providers } = await materializeProviderConfig(
    rawProviders,
    parseStoredJson(selectionRow?.value),
  );
  return providers
    .filter((provider) => provider.enabled && savedIds.has(provider.id))
    .map((provider) => ({
      ...provider,
      defaultModels: provider.defaultModels.filter((model) => model.enabled),
    }))
    .filter((provider) => provider.defaultModels.length > 0);
};

const protocolForProvider = (
  provider: AIProvider,
  model: AIModelConfig,
  globalUpstreamPrefixRules?: readonly UpstreamPrefixRule[],
): UpstreamProtocol =>
  resolveModelRouteFromProvider(provider, model, { temperature: 0 }, { globalUpstreamPrefixRules })
    .upstreamProtocol;

/** `<providerId>::<modelId>`；缺前缀时按裸 id 唯一匹配。 */
const resolveModelTarget = (providers: readonly AIProvider[], key: string): ModelTarget | null => {
  const separatorAt = key.indexOf(MODEL_KEY_SEPARATOR);
  if (separatorAt > 0) {
    const providerId = key.slice(0, separatorAt);
    const modelId = key.slice(separatorAt + MODEL_KEY_SEPARATOR.length);
    const provider = providers.find((candidate) => candidate.id === providerId);
    const model = provider?.defaultModels.find((candidate) => candidate.id === modelId);
    if (provider && model) return { provider, model };
  }

  const matches: ModelTarget[] = [];
  for (const provider of providers) {
    for (const model of provider.defaultModels) {
      if (model.id === key) matches.push({ provider, model });
    }
  }
  return matches.length === 1 ? matches[0]! : null;
};

const listModelEntries = (
  providers: readonly AIProvider[],
  globalUpstreamPrefixRules?: readonly UpstreamPrefixRule[],
): Record<string, unknown>[] =>
  providers.flatMap((provider) =>
    provider.defaultModels.map((model) => {
      const protocol = protocolForProvider(provider, model, globalUpstreamPrefixRules);
      return {
        id: `${provider.id}${MODEL_KEY_SEPARATOR}${model.id}`,
        object: 'model',
        created: 0,
        owned_by: provider.id,
        // `model` 与 `id` 同为带前缀的目录键：出口在转发前会把它改写回真实模型名，
        // 带上 provider 前缀才能消歧（同名模型可能同时存在于多个 provider）。
        model: `${provider.id}${MODEL_KEY_SEPARATOR}${model.id}`,
        name: model.label,
        api_backend: PROTOCOL_API_BACKEND[protocol],
        ...(model.contextWindow ? { context_window: model.contextWindow } : {}),
      };
    }),
  );

/**
 * 上游 base URL + 协议后缀。
 *
 * provider 的 baseUrl 可能已经带 `/v1`（多数 OpenAI 兼容端点如此），也可能只到
 * 主机名。后者补 `/v1`；已是 `/v1` 的不重复拼接。
 */
const buildUpstreamUrl = (baseUrl: string, protocol: UpstreamProtocol): string => {
  const url = new URL(baseUrl);
  if (!/\/v1$/i.test(url.pathname.replace(/\/+$/, ''))) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1`;
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${PROTOCOL_SUFFIX[protocol]}`;
  return url.toString();
};

const buildUpstreamHeaders = (input: {
  readonly protocol: UpstreamProtocol;
  readonly apiKey: string;
  readonly overrides: Readonly<Record<string, string>> | undefined;
  readonly request: FastifyRequest;
}): Record<string, string> => {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: input.request.headers.accept ?? 'application/json',
  };

  if (input.apiKey.length > 0) {
    if (input.protocol === 'anthropic_messages') {
      headers['x-api-key'] = input.apiKey;
      headers['anthropic-version'] =
        (typeof input.request.headers['anthropic-version'] === 'string'
          ? input.request.headers['anthropic-version']
          : undefined) ?? ANTHROPIC_DEFAULT_VERSION;
    } else {
      headers.authorization = `Bearer ${input.apiKey}`;
    }
  }

  for (const [name, value] of Object.entries(input.overrides ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  return headers;
};

/**
 * 透传上游响应头。
 *
 * `fetch`（undici）已经解压过响应体，因此 `content-encoding` / `content-length`
 * 必须丢弃——原样带出去会让客户端按压缩字节解读明文。
 */
const forwardHeaders = (upstream: Response): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [name, value] of upstream.headers.entries()) {
    const lower = name.toLowerCase();
    if (lower === 'content-encoding' || lower === 'content-length') continue;
    if (lower === 'transfer-encoding' || lower === 'connection') continue;
    headers[lower] = value;
  }
  return headers;
};

const errorPayload = (status: number, message: string): Record<string, unknown> => ({
  error: { type: status >= 500 ? 'api_error' : 'invalid_request_error', message },
});

/**
 * 上游 SSE 归一化（仅 `chat_completions`）。
 *
 * 相当一部分 OpenAI 兼容中转的流式 chunk 不带 `created` / `object`，而 `oaw` 的
 * chunk 解析器把 `created` 当**必填**字段——直接透传会让它在已经收到正文之后抛
 * `missing field 'created'`，表现为「内容打印出来了，但退出码 1」。这里逐行补默认
 * 值，其余字节（包括 `[DONE]` 与注释行）原样透传。
 */
const normalizeChatCompletionSse = (upstreamModelId: string): Transform => {
  const createdAt = Math.floor(Date.now() / 1000);
  const fallbackId = `chatcmpl-${Math.random().toString(36).slice(2, 10)}`;
  let buffered = '';

  const fixLine = (line: string): string => {
    if (!line.startsWith('data:')) return line;
    const payload = line.slice('data:'.length).trim();
    if (payload.length === 0 || payload === '[DONE]') return line;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return line;
      // oaw 的 `ChatCompletionChunk`（xai-grok-sampling-types）把这五个字段定为必填：
      // id / object / created / model / choices。缺任何一个都会在**正文已收到之后**
      // 反序列化失败，所以这里全部兜底。
      let changed = false;
      const ensure = (key: string, value: unknown): void => {
        if (parsed[key] === undefined) {
          parsed[key] = value;
          changed = true;
        }
      };
      ensure('id', fallbackId);
      ensure('object', 'chat.completion.chunk');
      ensure('created', createdAt);
      ensure('model', upstreamModelId);
      ensure('choices', []);
      return changed ? `data: ${JSON.stringify(parsed)}` : line;
    } catch {
      return line;
    }
  };

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      buffered += chunk.toString('utf8');
      let newlineAt = buffered.indexOf('\n');
      while (newlineAt >= 0) {
        this.push(`${fixLine(buffered.slice(0, newlineAt))}\n`);
        buffered = buffered.slice(newlineAt + 1);
        newlineAt = buffered.indexOf('\n');
      }
      callback();
    },
    flush(callback) {
      if (buffered.length > 0) this.push(fixLine(buffered));
      callback();
    },
  });
};

/** 把上游响应原样写回；流式走 raw pipe，非流式整块返回。 */
const relayResponse = async (
  upstream: Response,
  reply: FastifyReply,
  abortController: AbortController,
  protocol: UpstreamProtocol,
  upstreamModelId: string,
): Promise<void> => {
  const headers = forwardHeaders(upstream);
  // 必须真正结束连接：oaw 的 chat_completions / responses 客户端在终止事件之后
  // 仍会等 EOF，keep-alive 下会一直挂到超时。
  headers.connection = 'close';

  if (!upstream.body) {
    reply.hijack();
    reply.raw.writeHead(upstream.status, headers);
    reply.raw.end();
    return;
  }

  reply.hijack();
  reply.raw.writeHead(upstream.status, headers);

  const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  const body =
    protocol === 'chat_completions'
      ? source.pipe(normalizeChatCompletionSse(upstreamModelId))
      : source;
  body.on('error', () => {
    abortController.abort();
    reply.raw.destroy();
  });
  reply.raw.on('close', () => {
    abortController.abort();
    body.destroy();
  });
  body.pipe(reply.raw);
};

const handleProxy = async (
  request: FastifyRequest,
  reply: FastifyReply,
  protocol: UpstreamProtocol,
): Promise<void> => {
  if (!authorize(request, reply)) return;

  const user = resolveCliUserId();
  if ('error' in user) {
    void reply.code(500).send(errorPayload(500, user.error));
    return;
  }

  const body = request.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    void reply.code(400).send(errorPayload(400, 'Request body must be a JSON object.'));
    return;
  }

  const providers = await loadProviders(user.userId);
  const requestedModel =
    typeof (body as { model?: unknown }).model === 'string'
      ? (body as { model: string }).model
      : '';
  if (requestedModel.length === 0) {
    void reply.code(400).send(errorPayload(400, 'Missing "model" in request body.'));
    return;
  }

  const target = resolveModelTarget(providers, requestedModel);
  if (!target) {
    void reply
      .code(404)
      .send(
        errorPayload(
          404,
          `Unknown model "${requestedModel}". Use GET /v1/models to list available models.`,
        ),
      );
    return;
  }

  const globalUpstreamPrefixRules = loadGlobalUpstreamPrefixRules(user.userId);
  const targetProtocol = protocolForProvider(
    target.provider,
    target.model,
    globalUpstreamPrefixRules,
  );
  if (targetProtocol !== protocol) {
    void reply
      .code(400)
      .send(
        errorPayload(
          400,
          `Model "${requestedModel}" speaks ${PROTOCOL_API_BACKEND[targetProtocol]}, not ${PROTOCOL_API_BACKEND[protocol]}.`,
        ),
      );
    return;
  }

  // temperature 只是 ModelRequest 的必填占位：出口不改写采样参数，原样透传客户端 body。
  const route = resolveModelRouteFromProvider(
    target.provider,
    target.model,
    { temperature: 0 },
    { globalUpstreamPrefixRules },
  );
  const upstreamUrl = buildUpstreamUrl(route.apiBaseUrl, protocol);
  const upstreamBody = {
    ...(body as Record<string, unknown>),
    ...(route.requestOverrides.body ?? {}),
    model: target.model.id,
  };

  const abortController = new AbortController();
  request.raw.on('close', () => abortController.abort());

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: buildUpstreamHeaders({
        protocol,
        apiKey: route.apiKey,
        overrides: route.requestOverrides.headers,
        request,
      }),
      body: JSON.stringify(upstreamBody),
      signal: abortController.signal,
    });
  } catch (error) {
    if (abortController.signal.aborted) return;
    void reply
      .code(502)
      .send(
        errorPayload(
          502,
          `Upstream request failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    return;
  }

  await relayResponse(upstream, reply, abortController, protocol, target.model.id);
};

export async function openaiCompatRoutes(app: FastifyInstance): Promise<void> {
  app.get('/v1/models', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!authorize(request, reply)) return;

    const user = resolveCliUserId();
    if ('error' in user) {
      void reply.code(500).send(errorPayload(500, user.error));
      return;
    }

    const providers = await loadProviders(user.userId);
    return reply.send({
      object: 'list',
      data: listModelEntries(providers, loadGlobalUpstreamPrefixRules(user.userId)),
    });
  });

  for (const [path, protocol] of Object.entries(PATH_PROTOCOL)) {
    app.post(
      path,
      { bodyLimit: REQUEST_BODY_LIMIT },
      async (request: FastifyRequest, reply: FastifyReply) => handleProxy(request, reply, protocol),
    );
  }
}

/** 供测试直接验证的纯函数（不经过 HTTP）。 */
export const __testing = {
  listModelEntries,
  resolveModelTarget,
  buildUpstreamUrl,
  protocolForProvider,
  MODEL_KEY_SEPARATOR,
};
