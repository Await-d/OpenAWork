import { Effect, Schema } from 'effect';
import { Route } from '../route/client.js';
import { Auth } from '../route/auth.js';
import { Endpoint } from '../route/endpoint.js';
import { HttpTransport } from '../route/transport/index.js';
import { Framing } from '../route/framing.js';
import { Protocol } from '../route/protocol.js';
import {
  LLMEvent,
  Usage,
  type FinishReason,
  type JsonSchema,
  type LLMError,
  type LLMRequest,
  type MediaPart,
  type ReasoningPart,
  type TextPart,
  type ToolCallPart,
  type ToolDefinition,
  type ToolContent,
} from '../schema/index.js';
import { isRecord, JsonObject, optionalArray, optionalNull, ProviderShared } from './shared.js';
import { providerFailureClassification } from '../provider-error.js';
import {
  OpenAIReasoningEffort,
  OpenAIOptions,
  type OpenAIServiceTier,
} from './utils/openai-options.js';
import { Lifecycle } from './utils/lifecycle.js';
import { ToolSchemaProjection } from './utils/tool-schema.js';
import { ToolStream } from './utils/tool-stream.js';

const ADAPTER = 'openai-chat';
/**
 * 对齐参考库：思维链字段名不能与 OpenAI Chat 的保留字段冲突。
 */
const RESERVED_REASONING_FIELDS = new Set(['role', 'content', 'refusal', 'tool_calls']);
const IMAGE_MIMES = new Set<string>(ProviderShared.IMAGE_MIMES);
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const PATH = '/chat/completions';

// =============================================================================
// Request Body Schema
// =============================================================================
// The body schema is the provider-native JSON body. `fromRequest` below builds
// this shape from the common `LLMRequest`, then `Route.make` validates and
// JSON-encodes it before transport.
const OpenAIChatFunction = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  parameters: JsonObject,
  // 对齐参考库：仅在上游支持时显式下发 `strict: false`。
  strict: Schema.optional(Schema.Boolean),
});

const OpenAIChatTool = Schema.Struct({
  type: Schema.tag('function'),
  function: OpenAIChatFunction,
});
type OpenAIChatTool = Schema.Schema.Type<typeof OpenAIChatTool>;

export const OpenAIChatAssistantToolCall = Schema.Struct({
  id: Schema.String,
  type: Schema.tag('function'),
  function: Schema.Struct({
    name: Schema.String,
    arguments: Schema.String,
  }),
});
type OpenAIChatAssistantToolCall = Schema.Schema.Type<typeof OpenAIChatAssistantToolCall>;

// 对齐参考库：text part 可带 `cache_control`（提示缓存断点）。本地 lowering 不产出
// 它（OpenAI 家族不在 cacheFormat 白名单里），但 `http.body` overlay 传入的上游历史
// 可能带，因此解析侧必须容忍。
const OpenAIChatCacheControl = Schema.Struct({
  type: Schema.Literal('ephemeral'),
  ttl: Schema.optional(Schema.String),
});

const OpenAIChatTextContent = Schema.Struct({
  type: Schema.Literal('text'),
  text: Schema.String,
  cache_control: Schema.optional(OpenAIChatCacheControl),
});

const OpenAIChatUserContent = Schema.Union([
  OpenAIChatTextContent,
  Schema.Struct({
    type: Schema.Literal('image_url'),
    image_url: Schema.Struct({ url: Schema.String }),
  }),
]);

export const OpenAIChatMessage = Schema.Union([
  Schema.Struct({
    role: Schema.Literal('system'),
    content: Schema.Union([Schema.String, Schema.Array(OpenAIChatUserContent)]),
  }),
  Schema.Struct({
    role: Schema.Literal('user'),
    content: Schema.Union([Schema.String, Schema.Array(OpenAIChatUserContent)]),
  }),
  // 对齐 opencode 参考库：assistant 消息必须容忍并保留思维链字段变体
  // （`reasoning` / `reasoning_text` / `reasoning_details`）与未知扩展字段。
  // 严格 Struct 会在解析历史消息时静默剥掉它们，回传上游即丢失。
  Schema.StructWithRest(
    Schema.Struct({
      role: Schema.Literal('assistant'),
      // 兼容数组形态的 assistant 正文（带 cache_control 的 text part）。
      content: Schema.NullOr(Schema.Union([Schema.String, Schema.Array(OpenAIChatTextContent)])),
      tool_calls: optionalArray(OpenAIChatAssistantToolCall),
      reasoning_content: Schema.optional(Schema.String),
      reasoning: Schema.optional(Schema.String),
      reasoning_text: Schema.optional(Schema.String),
      reasoning_details: Schema.optional(Schema.Unknown),
    }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
  Schema.Struct({
    role: Schema.Literal('tool'),
    tool_call_id: Schema.String,
    // 工具结果同样可能是 text part 数组（带 cache_control）。
    content: Schema.Union([Schema.String, Schema.Array(OpenAIChatTextContent)]),
  }),
]).pipe(Schema.toTaggedUnion('role'));
type OpenAIChatMessage = Schema.Schema.Type<typeof OpenAIChatMessage>;

const OpenAIChatToolChoice = Schema.Union([
  Schema.Literals(['auto', 'none', 'required']),
  Schema.Struct({
    type: Schema.tag('function'),
    function: Schema.Struct({ name: Schema.String }),
  }),
]);

export const bodyFields = {
  model: Schema.String,
  messages: Schema.Array(OpenAIChatMessage),
  tools: optionalArray(OpenAIChatTool),
  tool_choice: Schema.optional(OpenAIChatToolChoice),
  stream: Schema.Literal(true),
  stream_options: Schema.optional(Schema.Struct({ include_usage: Schema.Boolean })),
  store: Schema.optional(Schema.Boolean),
  service_tier: Schema.optional(OpenAIOptions.OpenAIServiceTier),
  // 供应商自定义档位：已知值只作补全，运行期接受任意字符串（对齐上游）。
  reasoning_effort: Schema.optional(OpenAIReasoningEffort),
  reasoning: Schema.optional(JsonObject),
  thinking: Schema.optional(JsonObject),
  enable_thinking: Schema.optional(Schema.Boolean),
  thinking_budget: Schema.optional(Schema.Number),
  google: Schema.optional(JsonObject),
  max_tokens: Schema.optional(Schema.Number),
  // 对齐参考库：原生 OpenAI 新模型只接受 `max_completion_tokens`。
  max_completion_tokens: Schema.optional(Schema.Number),
  temperature: Schema.optional(Schema.Number),
  top_p: Schema.optional(Schema.Number),
  frequency_penalty: Schema.optional(Schema.Number),
  presence_penalty: Schema.optional(Schema.Number),
  seed: Schema.optional(Schema.Number),
  stop: optionalArray(Schema.String),
  // 对齐参考库：仅在 `supportsPromptCacheKey` 显式开启时下发。
  prompt_cache_key: Schema.optional(Schema.String),
  // 对齐参考库：ZAI / Zhipu 流式工具调用开关（`zaiToolStream` 探测命中时下发）。
  tool_stream: Schema.optional(Schema.Boolean),
};
const OpenAIChatBody = Schema.Struct(bodyFields);
export type OpenAIChatBody = Schema.Schema.Type<typeof OpenAIChatBody>;

// =============================================================================
// Streaming Event Schema
// =============================================================================
// The event schema is one decoded SSE `data:` payload. `Framing.sseWithDone`
// splits the byte stream into strings (keeping the `[DONE]` sentinel), then the
// union below decodes each string into this provider-native event shape.
// `StructWithRest` 容忍上游新增的计费字段：usage 是纯上报数据，遇到未知键应当
// 原样带过来（`providerMetadata` 会整体回传），而不是让整个事件解码失败。
const OpenAIChatUsage = Schema.StructWithRest(
  Schema.Struct({
    prompt_tokens: Schema.optional(Schema.Number),
    completion_tokens: Schema.optional(Schema.Number),
    total_tokens: Schema.optional(Schema.Number),
    // 提供方各自的缓存计费字段（对齐参考库的 Provider-specific cache accounting）。
    cached_tokens: optionalNull(Schema.Number),
    // DeepSeek 官方 API 用顶层 `prompt_cache_hit_tokens` 上报自动上下文缓存的
    // 命中量（不在 `prompt_tokens_details.cached_tokens` 里）。漏读会让直连
    // DeepSeek 的会话在 UI/usage 事件里永远显示 0% 命中（实测台账全 0）。
    prompt_cache_hit_tokens: optionalNull(Schema.Number),
    cache_read_input_tokens: optionalNull(Schema.Number),
    cache_created_input_tokens: optionalNull(Schema.Number),
    prompt_tokens_details: optionalNull(
      Schema.StructWithRest(
        Schema.Struct({
          cached_tokens: Schema.optional(Schema.Number),
          cache_write_tokens: optionalNull(Schema.Number),
        }),
        [Schema.Record(Schema.String, Schema.Unknown)],
      ),
    ),
    completion_tokens_details: optionalNull(
      Schema.StructWithRest(
        Schema.Struct({
          reasoning_tokens: Schema.optional(Schema.Number),
          accepted_prediction_tokens: optionalNull(Schema.Number),
          rejected_prediction_tokens: optionalNull(Schema.Number),
        }),
        [Schema.Record(Schema.String, Schema.Unknown)],
      ),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const OpenAIChatToolCallDeltaFunction = Schema.Struct({
  name: optionalNull(Schema.String),
  arguments: optionalNull(Schema.String),
});

const OpenAIChatToolCallDelta = Schema.Struct({
  // Some OpenAI-compatible gateways omit `index`; the parser resolves it from
  // the tool id / running position instead of failing the whole stream.
  index: optionalNull(Schema.Number),
  id: optionalNull(Schema.String),
  function: optionalNull(OpenAIChatToolCallDeltaFunction),
});
type OpenAIChatToolCallDelta = Schema.Schema.Type<typeof OpenAIChatToolCallDelta>;

const OpenAIChatDelta = Schema.StructWithRest(
  Schema.Struct({
    content: optionalNull(
      Schema.Union([
        Schema.String,
        Schema.Array(Schema.Struct({ type: Schema.Literal('text'), text: Schema.String })),
      ]),
    ),
    // 对齐 opencode 参考库：拒绝文本必须按正文渲染。
    // 严格 Struct 会静默丢弃未声明字段——上游把可见内容放在 `refusal`
    // 时，客户端会表现为「有思考、正文为空」。
    refusal: optionalNull(Schema.String),
    reasoning_content: optionalNull(Schema.String),
    // 对齐 opencode：兼容 `reasoning` / `reasoning_text` 字段名变体
    // （不同兼容网关对思维链字段的命名不一致）。
    reasoning: optionalNull(Schema.String),
    reasoning_text: optionalNull(Schema.String),
    // 对齐 opencode：`reasoning_details` 承载结构化思维链
    // （`reasoning.text` / `reasoning.summary`）。
    reasoning_details: optionalNull(Schema.Unknown),
    tool_calls: optionalNull(Schema.Array(OpenAIChatToolCallDelta)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const OpenAIChatChoice = Schema.StructWithRest(
  Schema.Struct({
    delta: optionalNull(OpenAIChatDelta),
    finish_reason: optionalNull(Schema.String),
    // Some gateways surface the provider-native reason here while normalizing
    // `finish_reason`.
    native_finish_reason: optionalNull(Schema.String),
    // 对齐 opencode：部分兼容网关（Moonshot 等）把 usage 挂在 choice 上。
    usage: optionalNull(OpenAIChatUsage),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

export const OpenAIChatEvent = Schema.StructWithRest(
  Schema.Struct({
    // Error-only bodies carry no `choices`; tolerate their absence.
    choices: optionalArray(OpenAIChatChoice),
    usage: optionalNull(OpenAIChatUsage),
    // 响应侧**不能**套请求侧白名单：`service_tier` 只是上游回显的元数据，兼容网关
    // 返回 `standard` / 数字 / 自定义档位都很常见。用 `Schema.Literals` 解码会让这类
    // 帧整体判为非法，正在输出的流被当场掐断（实测：自定义 provider 偶发
    // `Invalid custom/openai-compatible-chat stream event`）。这里接受任意字符串，
    // 由 `step()` 用 `isServiceTier` 窄化后再写进 providerMetadata。
    service_tier: optionalNull(Schema.Union([OpenAIOptions.OpenAIServiceTier, Schema.String])),
    // 200-with-error-body responses (rate limits, quota, invalid request) come
    // back as a top-level `error` object instead of an HTTP failure.
    error: Schema.optional(
      Schema.Struct({
        type: optionalNull(Schema.String),
        // 错误码可能不是字符串：兼容网关把连接中断上报成
        // `{"error":{"message":"...","type":"upstream_error","code":502}}`。
        // 只收字符串时整帧判成非法流事件，`step()` 走不到 `event.error` 分支，
        // 上游原话（中文）反而被埋进 `Invalid ... stream event` 的转义 JSON 里。
        code: optionalNull(Schema.Union([Schema.String, Schema.Number])),
        message: optionalNull(Schema.String),
      }),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
type OpenAIChatEvent = Schema.Schema.Type<typeof OpenAIChatEvent>;
type OpenAIChatRequestMessage = LLMRequest['messages'][number];

/**
 * 对齐参考库：`[DONE]` 是 OpenAI Chat 流的终止哨兵，必须作为独立帧保留
 * （见 `Framing.sseWithDone`），由 `stream.terminal` 停止读取。
 * 之前把它当保活帧在 framing 层丢弃，只能读到 HTTP body EOF 才知道流结束，
 * 上游发完 `[DONE]` 不关连接时会被误判为 STALL。
 */
const DONE = '[DONE]' as const;
const OpenAIChatStreamEvent = Schema.Union([
  Schema.Literal(DONE),
  Protocol.jsonEvent(OpenAIChatEvent),
]);
type OpenAIChatStreamEvent = Schema.Schema.Type<typeof OpenAIChatStreamEvent>;

export interface ParserState {
  /** 元数据命名空间（路由 `providerMetadataKey`，未配置时回退 provider 字符串）。 */
  readonly providerMetadataKey: string;
  readonly tools: ToolStream.State<number>;
  readonly pendingToolArguments: Partial<Record<number, string>>;
  readonly usage?: Usage;
  readonly finishReason?: FinishReason;
  readonly finishReasonRaw?: string;
  readonly serviceTier?: OpenAIServiceTier;
  // Tool-call index resolution when a gateway omits `tool_calls[].index`:
  // remember the id→index mapping and the running position so anonymous deltas
  // continue the current call and a new id opens the next one.
  readonly lastToolIndex?: number;
  readonly nextToolIndex?: number;
  readonly toolIndexById?: Readonly<Record<string, number>>;
  readonly lifecycle: Lifecycle.State;
  /**
   * 对齐 opencode：首个被识别的思维链字段名。
   *
   * 不同兼容网关对思维链字段命名不一致（`reasoning_content` / `reasoning` /
   * `reasoning_text`），记住首个命中项，避免同一响应内反复猜测字段，
   * 并让历史回传时按同一字段名写回。
   */
  readonly reasoningField?: string;
  /**
   * 对齐 opencode：累计的结构化思维链条目（`reasoning_details`）。
   *
   * 部分兼容网关要求把 `reasoning_details` 原样回传才能续接工具回合；
   * 它同时会作为 `reasoning-end` 的 providerMetadata 下发。
   */
  readonly reasoningDetails: ReadonlyArray<unknown>;
  /** 本响应是否出现过 `reasoning_details`（决定是否下发聚合元数据）。 */
  readonly reasoningDetailsObserved: boolean;
  /** 本响应是否已经产出过思维链事件（避免 `finishEvents` 重复开启空块）。 */
  readonly reasoningEmitted: boolean;
  /**
   * 对齐 opencode：流必须以 `finish_reason` 收尾（默认 true）。
   *
   * 缺失即视为「响应在终态事件前结束」，`finishEvents` 会产出
   * incomplete-stream 失败而不是静默收尾。
   */
  readonly requireFinishReason: boolean;
  /**
   * 本响应已产生 provider-error（顶层 error 体）。
   *
   * 参考库在此抛错让流直接失败；移植版以 provider-error 事件表达
   * （网关依赖它的 `context-overflow` 分类触发压缩），因此需要显式记录，
   * 让 `finishEvents` 不再叠加 incomplete-stream。
   */
  readonly providerFailed: boolean;
}

const invalid = ProviderShared.invalidRequest;

// =============================================================================
// Request Lowering
// =============================================================================
// Lowering is the only place that knows how common LLM messages map onto the
// OpenAI Chat wire format. Keep provider quirks here instead of leaking native
// fields into `LLMRequest`.
const isMistralModel = (modelID: string) =>
  ['mistral', 'devstral', 'codestral', 'pixtral', 'mixtral'].some((family) =>
    modelID.includes(family),
  );

/**
 * 对齐参考库：按 provider / baseURL 探测 `max_tokens` vs `max_completion_tokens`。
 *
 * 原生 OpenAI 新模型（o 系 / GPT-5）只接受 `max_completion_tokens`；下列
 * 兼容网关（models.dev 命名对齐）仍只认 `max_tokens`。
 *
 * 与参考库的差异：额外把 `custom` / `openai-compatible` 归入 `max_tokens`。
 * 参考库由 catalog 保证 provider 是具体厂商 id；移植版网关把用户自建的
 * 第三方中转统一标为 `custom`，这些中转普遍只认旧字段，保守处理避免 400。
 */
const detectMaxTokensField = (
  provider: string,
  baseURL: string | undefined,
): 'max_tokens' | 'max_completion_tokens' => {
  const p = provider.toLowerCase();
  const url = (baseURL ?? '').toLowerCase();
  if (
    p === 'custom' ||
    p === 'openai-compatible' ||
    p === 'deepseek' ||
    url.includes('deepseek.com') ||
    // Moonshot / Kimi：上游 provider id 是 `moonshot`（`providers/moonshot.ts`），
    // catalog 另用 `moonshotai` / `moonshotai-cn`；端点按 `api.moonshot.` 判定，
    // 国际站 `.ai` 与国内站 `.cn` 都命中（此前只匹配 `.ai`，国内站会误下发
    // `max_completion_tokens` 而被拒）。
    p === 'moonshot' ||
    p === 'moonshot-cn' ||
    p === 'moonshotai' ||
    p === 'moonshotai-cn' ||
    url.includes('api.moonshot.') ||
    p === 'togetherai' ||
    p === 'together' ||
    url.includes('api.together.') ||
    p === 'zai' ||
    p === 'zai-coding-plan' ||
    p === 'zhipuai' ||
    p === 'zhipuai-coding-plan' ||
    url.includes('api.z.ai') ||
    url.includes('open.bigmodel.cn') ||
    p === 'nvidia' ||
    url.includes('integrate.api.nvidia.com') ||
    p === 'cerebras' ||
    url.includes('cerebras.ai') ||
    url.includes('llm.chutes.ai') ||
    p === 'chutes' ||
    p === 'cloudflare-ai-gateway' ||
    url.includes('gateway.ai.cloudflare.com') ||
    p === 'cloudflare-workers-ai' ||
    url.includes('api.cloudflare.com')
  )
    return 'max_tokens';
  return 'max_completion_tokens';
};

/** 对齐参考库：下列网关不支持 `store` 字段，不能下发。 */
const detectSupportsStore = (provider: string, baseURL: string | undefined): boolean => {
  const p = provider.toLowerCase();
  const url = (baseURL ?? '').toLowerCase();
  const isNonStandard =
    // 与参考库的差异：移植版把用户自建的第三方中转（custom /
    // openai-compatible）按保守处理——不发 `store`，避免严格网关 400。
    p === 'custom' ||
    p === 'openai-compatible' ||
    p === 'nvidia' ||
    url.includes('integrate.api.nvidia.com') ||
    p === 'cerebras' ||
    url.includes('cerebras.ai') ||
    p === 'xai' ||
    url.includes('api.x.ai') ||
    p === 'togetherai' ||
    p === 'together' ||
    url.includes('api.together.') ||
    p === 'chutes' ||
    url.includes('chutes.ai') ||
    p === 'deepseek' ||
    url.includes('deepseek.com') ||
    p === 'zai' ||
    p === 'zai-coding-plan' ||
    p === 'zhipuai' ||
    p === 'zhipuai-coding-plan' ||
    url.includes('api.z.ai') ||
    url.includes('open.bigmodel.cn') ||
    p === 'moonshotai' ||
    p === 'moonshotai-cn' ||
    url.includes('api.moonshot.') ||
    p === 'opencode' ||
    url.includes('opencode.ai') ||
    p === 'cloudflare-workers-ai' ||
    url.includes('api.cloudflare.com') ||
    p === 'cloudflare-ai-gateway' ||
    url.includes('gateway.ai.cloudflare.com') ||
    p === 'vercel-ai-gateway' ||
    url.includes('ai-gateway.vercel.sh') ||
    url.includes('vercel.sh') ||
    p === 'ant-ling' ||
    url.includes('api.ant-ling.com') ||
    // 上游 `providers/venice.ts`（经 `venice-chat.ts:compatibility`）、
    // `meta.ts`、`minimax.ts` 都显式声明 `supportsStore: false`：这些端点不接受
    // `store` 字段，下发即 400。
    p === 'venice' ||
    url.includes('api.venice.ai') ||
    p === 'meta' ||
    url.includes('api.meta.ai') ||
    p === 'minimax' ||
    url.includes('api.minimax.io') ||
    // Gemini 的 OpenAI 兼容端点不接受 `store`（对齐参考库）。
    url.includes('generativelanguage.googleapis.com');
  return !isNonStandard;
};

/** 对齐参考库：下列网关拒绝工具定义上的 `strict` 字段。 */
const detectSupportsStrictMode = (provider: string, baseURL: string | undefined): boolean => {
  const p = provider.toLowerCase();
  const url = (baseURL ?? '').toLowerCase();
  // 与参考库的差异：用户自建的第三方中转（custom / openai-compatible）
  // 同样不下发 `strict`（此前行为是永不下发，保持兼容）。
  if (p === 'custom' || p === 'openai-compatible') return false;
  const isMoonshot =
    p === 'moonshot' ||
    p === 'moonshot-cn' ||
    p === 'moonshotai' ||
    p === 'moonshotai-cn' ||
    url.includes('api.moonshot.');
  const isTogether = p === 'togetherai' || p === 'together' || url.includes('api.together.');
  const isCloudflareAiGateway =
    p === 'cloudflare-ai-gateway' || url.includes('gateway.ai.cloudflare.com');
  const isNvidia = p === 'nvidia' || url.includes('integrate.api.nvidia.com');
  // 上游 `providers/minimax.ts` 声明 `supportsStrictMode: false`。
  const isMinimax = p === 'minimax' || url.includes('api.minimax.io');
  return !isMoonshot && !isTogether && !isCloudflareAiGateway && !isNvidia && !isMinimax;
};

/**
 * 对齐参考库：ZAI / Zhipu 的流式工具调用开关。
 *
 * 命中 `zai` / `zai-coding-plan` / `zhipuai` / `zhipuai-coding-plan` / `zhipu`
 * 或 z.ai / bigmodel.cn 端点时启用；GLM 4.5 系列不支持，保持关闭。
 */
const detectZaiToolStream = (
  provider: string,
  baseURL: string | undefined,
  modelID: string,
): boolean => {
  const p = provider.toLowerCase();
  const url = (baseURL ?? '').toLowerCase();
  const isZai =
    p === 'zai' ||
    p === 'zai-coding-plan' ||
    p === 'zhipuai' ||
    p === 'zhipuai-coding-plan' ||
    // 移植版网关的 provider catalog 用 `zhipu` 作为平台类型。
    p === 'zhipu' ||
    url.includes('api.z.ai') ||
    url.includes('open.bigmodel.cn');
  if (!isZai) return false;
  const id = modelID.toLowerCase();
  if (id === 'glm-4.5' || id === 'glm-4.5-air' || id === 'glm-4.5-flash' || id === 'glm-4.5v')
    return false;
  return true;
};

/**
 * 对齐参考库：工具调用 ID 的线上归一化（Mistral 9 位字母数字、Claude 字符集、
 * OpenAI 40 字符上限）。assistant 的 `tool_calls[].id` 与 `tool` 消息的
 * `tool_call_id` 必须使用同一映射。
 */
const toolCallIDNormalizer = (input: {
  readonly modelID: string;
  readonly provider: string;
}): ((id: string) => string) => {
  if (isMistralModel(input.modelID))
    return (id) =>
      id
        .replace(/[^a-zA-Z0-9]/g, '')
        .slice(0, 9)
        .padEnd(9, '0');
  if (input.modelID.includes('claude')) return (id) => id.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (
    input.provider === 'openai' ||
    input.provider === 'azure' ||
    input.modelID.startsWith('openai/')
  )
    return (id) => id.slice(0, 40);
  return (id) => id;
};

/**
 * 累积的参数文本是否已经是**完整**的 JSON 对象。
 *
 * 用于识别「代理重试把第二个 completion 接在同一流上」。一次工具调用的参数分片
 * 在流中途不可能自成完整 JSON，所以「已完整 + 又收到以 `{` 开头的分片」只可能来自
 * 第二个调用，不可能是同一个调用的续片。
 */
const isCompleteJsonObjectText = (text: string): boolean => {
  const trimmed = text.trim();
  if (trimmed.length === 0 || !trimmed.startsWith('{')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
};

const lowerTool = (
  tool: ToolDefinition,
  inputSchema: JsonSchema,
  supportsStrictMode: boolean,
): OpenAIChatTool => ({
  type: 'function',
  function: {
    name: tool.name,
    description: tool.description,
    parameters: ToolSchemaProjection.openAI(inputSchema),
    ...(supportsStrictMode ? { strict: false } : {}),
  },
});

const lowerToolChoice = (toolChoice: NonNullable<LLMRequest['toolChoice']>) =>
  ProviderShared.matchToolChoice('OpenAI Chat', toolChoice, {
    auto: () => 'auto' as const,
    none: () => 'none' as const,
    required: () => 'required' as const,
    tool: (name) => ({ type: 'function' as const, function: { name } }),
  });

const lowerToolCall = (
  part: ToolCallPart,
  toolCallID: (id: string) => string,
): OpenAIChatAssistantToolCall => ({
  id: toolCallID(part.id),
  type: 'function',
  function: {
    name: part.name,
    arguments: ProviderShared.encodeJson(part.input),
  },
});

const lowerMedia = Effect.fnUntraced(function* (part: MediaPart) {
  const media = yield* ProviderShared.validateMedia('OpenAI Chat', part, IMAGE_MIMES);
  return { type: 'image_url' as const, image_url: { url: media.dataUrl } };
});

const openAICompatibleReasoningContent = (native: unknown) =>
  isRecord(native) && typeof native.reasoning_content === 'string'
    ? native.reasoning_content
    : undefined;

/**
 * 对齐参考库 `reasoningMetadata`：思维链事件的 providerMetadata。
 *
 * `reasoningField` 记录字段名，`reasoningDetails` 携带累计的结构化条目；
 * 两者都会随 `reasoning-delta` / `reasoning-end` 下发，供上层持久化后
 * 在历史回传时原样写回上游。命名空间来自路由的 `providerMetadataKey`
 * （未配置时回退到 provider 字符串）。
 */
const reasoningMetadata = (
  key: string,
  field: string | undefined,
  details?: ReadonlyArray<unknown>,
) => ({
  [key]: {
    ...(field === undefined ? {} : { reasoningField: field }),
    ...(details === undefined ? {} : { reasoningDetails: details }),
  },
});

/** 从 reasoning part 的 providerMetadata 读回思维链字段名（历史回传）。 */
const reasoningFieldOf = (part: ReasoningPart, key: string): string | undefined => {
  const field = part.providerMetadata?.[key]?.['reasoningField'];
  return typeof field === 'string' ? field : undefined;
};

/**
 * 从 reasoning part 的 providerMetadata（`native.openaiCompatible` 兜底）
 * 读回结构化思维链条目。对齐参考库 `reasoningDetails`。
 */
const reasoningDetailsOf = (
  parts: ReadonlyArray<ReasoningPart>,
  native: unknown,
  key: string,
): ReadonlyArray<unknown> | undefined => {
  const observed = parts.flatMap((part) => {
    const details = part.providerMetadata?.[key]?.['reasoningDetails'];
    return Array.isArray(details) ? details : [];
  });
  if (parts.some((part) => Array.isArray(part.providerMetadata?.[key]?.['reasoningDetails'])))
    return observed;
  if (isRecord(native) && Array.isArray(native['reasoning_details']))
    return native['reasoning_details'];
  return undefined;
};

const lowerUserMessage = Effect.fnUntraced(function* (message: OpenAIChatRequestMessage) {
  const content: Array<Schema.Schema.Type<typeof OpenAIChatUserContent>> = [];
  for (const part of message.content) {
    if (part.type === 'text') {
      content.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'media') {
      content.push(yield* lowerMedia(part));
      continue;
    }
    return yield* ProviderShared.unsupportedContent('OpenAI Chat', 'user', ['text', 'media']);
  }
  if (content.every((part) => part.type === 'text'))
    return { role: 'user' as const, content: content.map((part) => part.text).join('') };
  return { role: 'user' as const, content };
});

/**
 * 协议 lowering 的可选钩子（对齐上游 `LoweringOptions`）。
 *
 * 供应商协议（Venice 等）在共享 Chat lowering 之上追加自己的字段：`assistant`
 * 拿到**本地来源消息**（可取 `providerMetadata`）与已 lowering 的消息，返回改写结果。
 * 只开放本轮有落点的 `assistant`；上游另有的 `cacheControl` / `toolCallID` 在本地
 * 已是内建形态（`cache` 字段与 `toolCallIDNormalizer`），不重复开口。
 */
export interface OpenAIChatLoweringOptions {
  readonly assistant?: (
    source: LLMRequest['messages'][number],
    message: OpenAIChatMessage,
  ) => OpenAIChatMessage;
}

const lowerAssistantMessage = Effect.fnUntraced(function* (
  message: OpenAIChatRequestMessage,
  configuredField: string | undefined,
  requireReasoning: boolean,
  providerMetadataKey: string,
  toolCallID: (id: string) => string,
) {
  const content: TextPart[] = [];
  const reasoning: ReasoningPart[] = [];
  const toolCalls: OpenAIChatAssistantToolCall[] = [];
  for (const part of message.content) {
    if (!ProviderShared.supportsContent(part, ['text', 'reasoning', 'tool-call']))
      return yield* ProviderShared.unsupportedContent('OpenAI Chat', 'assistant', [
        'text',
        'reasoning',
        'tool-call',
      ]);
    if (part.type === 'text') {
      content.push(part);
      continue;
    }
    if (part.type === 'reasoning') {
      reasoning.push(part);
      continue;
    }
    if (part.type === 'tool-call') {
      toolCalls.push(lowerToolCall(part, toolCallID));
      continue;
    }
  }
  const text = reasoning.map((part) => part.text).join('');
  const details = reasoningDetailsOf(
    reasoning,
    message.native?.openaiCompatible,
    providerMetadataKey,
  );
  const observedField = reasoning
    .map((part) => reasoningFieldOf(part, providerMetadataKey))
    .find((value) => value !== undefined);
  const nativeReasoning = openAICompatibleReasoningContent(message.native?.openaiCompatible);
  const fullyStructured = reasoning.every((part) =>
    Array.isArray(part.providerMetadata?.[providerMetadataKey]?.['reasoningDetails']),
  );
  // 对齐参考库的字段名选择：显式配置优先 → 回放观测到的字段名 → native /
  // `reasoning_content` 兜底。DeepSeek 系要求始终带字段（requireReasoning）。
  const field = (() => {
    if (
      configuredField !== undefined &&
      (requireReasoning || reasoning.length > 0 || nativeReasoning !== undefined)
    )
      return configuredField;
    if (reasoning.length === 0) return requireReasoning ? 'reasoning_content' : undefined;
    if (observedField !== undefined) return observedField;
    if (nativeReasoning !== undefined) return 'reasoning_content';
    if (!fullyStructured || requireReasoning) return 'reasoning_content';
    return undefined;
  })();
  const reasoningText = (() => {
    if (configuredField !== undefined)
      return reasoning.length === 0
        ? (nativeReasoning ?? (requireReasoning ? '' : undefined))
        : text;
    if (reasoning.length === 0) return nativeReasoning ?? (requireReasoning ? '' : undefined);
    return text;
  })();
  return {
    role: 'assistant' as const,
    // OpenAI Chat requires `content` or `tool_calls` to be set. A reasoning-only
    // turn (no text, no tool call) therefore uses an empty string rather than
    // `null`, which strict OpenAI-compatible gateways reject with
    // "Invalid assistant message: content or tool_calls must be set".
    content:
      content.length > 0 ? ProviderShared.joinText(content) : toolCalls.length > 0 ? null : '',
    tool_calls: toolCalls.length === 0 ? undefined : toolCalls,
    // 对齐参考库：结构化思维链条目原样回传（部分网关要求它才能续接工具回合）。
    ...(details === undefined ? {} : { reasoning_details: details }),
    // 对齐参考库：思维链按「原字段名」回传；字段名或文本缺失时省略该字段。
    ...(field === undefined || reasoningText === undefined ? {} : { [field]: reasoningText }),
  };
});

const lowerToolMessages = Effect.fnUntraced(function* (
  message: OpenAIChatRequestMessage,
  toolCallID: (id: string) => string,
) {
  const messages: OpenAIChatMessage[] = [];
  const images: Array<Schema.Schema.Type<typeof OpenAIChatUserContent>> = [];
  for (const part of message.content) {
    if (!ProviderShared.supportsContent(part, ['tool-result']))
      return yield* ProviderShared.unsupportedContent('OpenAI Chat', 'tool', ['tool-result']);
    if (part.result.type !== 'content') {
      messages.push({
        role: 'tool',
        tool_call_id: toolCallID(part.id),
        content: ProviderShared.toolResultText(part),
      });
      continue;
    }
    const content: ReadonlyArray<ToolContent> = part.result.value;
    const text = content
      .filter((item): item is Extract<ToolContent, { type: 'text' }> => item.type === 'text')
      .map((item) => item.text);
    messages.push({ role: 'tool', tool_call_id: toolCallID(part.id), content: text.join('\n') });
    const files = content.filter(
      (item): item is Extract<ToolContent, { type: 'file' }> => item.type === 'file',
    );
    images.push(
      ...(yield* Effect.forEach(files, (item) =>
        lowerMedia({ type: 'media', mediaType: item.mime, data: item.uri, filename: item.name }),
      )),
    );
  }
  return { messages, images };
});

const lowerMessage = Effect.fnUntraced(function* (
  message: OpenAIChatRequestMessage,
  configuredField: string | undefined,
  requireReasoning: boolean,
  providerMetadataKey: string,
  toolCallID: (id: string) => string,
  options: OpenAIChatLoweringOptions | undefined,
) {
  if (message.role === 'user') return [yield* lowerUserMessage(message)];
  if (message.role === 'assistant') {
    const lowered = yield* lowerAssistantMessage(
      message,
      configuredField,
      requireReasoning,
      providerMetadataKey,
      toolCallID,
    );
    // 钩子在共享 lowering **之后**执行，因此既能拿到 lowering 结果，也能回溯
    // 本地来源消息的 `providerMetadata`（供应商签名/加密推理等回传字段在此附加）。
    return [options?.assistant === undefined ? lowered : options.assistant(message, lowered)];
  }
  return (yield* lowerToolMessages(message, toolCallID)).messages;
});

const lowerMessages = Effect.fnUntraced(function* (
  request: LLMRequest,
  options?: OpenAIChatLoweringOptions,
) {
  const system: OpenAIChatMessage[] =
    request.system.length === 0
      ? []
      : [{ role: 'system', content: ProviderShared.joinText(request.system) }];
  const messages = [...system];
  // 对齐参考库：思维链字段名与「是否必须回传」由模型兼容配置决定；
  // 未配置时按 DeepSeek 系（provider / baseURL / 模型名）自动推断。
  const configuredField = request.model.compatibility?.reasoningField;
  const modelID = request.model.id.toLowerCase();
  const providerMetadataKey =
    request.model.route.providerMetadataKey ?? String(request.model.provider);
  const requireReasoning =
    request.model.compatibility?.requireReasoning ??
    (configuredField !== undefined ||
      request.model.provider === 'deepseek' ||
      (request.model.route.endpoint.baseURL ?? '').toLowerCase().includes('deepseek.com') ||
      modelID.includes('deepseek'));
  const toolCallID = toolCallIDNormalizer({ modelID, provider: String(request.model.provider) });
  // 对齐参考库：Mistral 系不接受「tool 消息紧跟 tool 消息」的历史形态，
  // 在下一个用户轮 / 图片轮之前桥接一条 assistant 消息。
  const requireAssistantAfterTool =
    request.model.compatibility?.requireAssistantAfterTool ?? isMistralModel(modelID);
  const bridgeTools = () => {
    if (requireAssistantAfterTool && messages.at(-1)?.role === 'tool')
      messages.push({ role: 'assistant', content: 'Done.' });
  };
  const pendingImages: Array<Schema.Schema.Type<typeof OpenAIChatUserContent>> = [];
  const flushImages = () => {
    if (pendingImages.length === 0) return;
    bridgeTools();
    messages.push({ role: 'user', content: pendingImages.splice(0) });
  };
  for (const message of request.messages) {
    if (message.role === 'user') bridgeTools();
    if (message.role === 'system') {
      const part = yield* ProviderShared.wrappedSystemUpdate('OpenAI Chat', message);
      if (pendingImages.length > 0) {
        messages.push({
          role: 'user',
          content: [...pendingImages.splice(0), { type: 'text', text: part.text }],
        });
        continue;
      }
      const previous = messages.at(-1);
      if (previous?.role === 'user' && typeof previous.content === 'string')
        messages[messages.length - 1] = {
          role: 'user',
          content: `${previous.content}\n${part.text}`,
        };
      else if (previous?.role === 'user' && Array.isArray(previous.content))
        messages[messages.length - 1] = {
          role: 'user',
          content: [...previous.content, { type: 'text', text: part.text }],
        };
      else messages.push({ role: 'user', content: part.text });
      continue;
    }
    // Assistant turns made up entirely of blank text carry nothing for the
    // model; drop them instead of emitting an empty message. Reasoning-only
    // turns are intentionally kept (they lower to `content: ""` plus the
    // reasoning field), matching the upstream OpenAI Chat protocol.
    if (
      message.role === 'assistant' &&
      message.content.every((part) => part.type === 'text' && part.text.trim() === '')
    )
      continue;
    if (message.role === 'tool') {
      const lowered = yield* lowerToolMessages(message, toolCallID);
      messages.push(...lowered.messages);
      pendingImages.push(...lowered.images);
      continue;
    }
    flushImages();
    messages.push(
      ...(yield* lowerMessage(
        message,
        configuredField,
        requireReasoning,
        providerMetadataKey,
        toolCallID,
        options,
      )),
    );
  }
  flushImages();
  return messages;
});

const lowerOptions = Effect.fnUntraced(function* (request: LLMRequest, supportsStore: boolean) {
  const store = OpenAIOptions.store(request);
  const serviceTier = OpenAIOptions.serviceTier(request);
  const reasoningEffort = OpenAIOptions.reasoningEffort(request);
  // 对齐参考库：`prompt_cache_key` 默认关闭（严格网关会对未知字段 400），
  // 仅在上游显式声明 `supportsPromptCacheKey` 时下发。优先取请求级
  // `promptCacheKey`，回退到既有的 `providerOptions.openai.promptCacheKey`
  // 生产者（网关历史上只为 Responses 路径注入后者）。
  const cacheKey =
    request.model.compatibility?.supportsPromptCacheKey === true
      ? (ProviderShared.promptCacheKey(request) ?? OpenAIOptions.promptCacheKey(request))
      : undefined;
  if (reasoningEffort && !OpenAIOptions.isReasoningEffort(reasoningEffort))
    return yield* invalid(
      `OpenAI Chat does not support reasoning effort ${String(reasoningEffort)}`,
    );
  return {
    ...(supportsStore && store !== undefined ? { store } : {}),
    // 对齐参考库：支持 `store` 的上游显式下发 `store: false`（原生 OpenAI
    // Chat 默认）；不支持的上游完全省略该字段，避免被 400 拒绝。
    ...(supportsStore && store === undefined ? { store: false } : {}),
    ...(cacheKey === undefined ? {} : { prompt_cache_key: cacheKey }),
    ...(serviceTier ? { service_tier: serviceTier } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
  };
});

/**
 * 厂商专属 body 字段：Gemini（`google.thinking_config`）、DeepSeek / Moonshot /
 * MiMo（`thinking`）、Qwen（`enable_thinking` / `thinking_budget`）等 OpenAI 兼容
 * 端点使用的扩展键。
 *
 * 这些键**只会**由 `buildProviderOptions` 的非 OpenAI 风格分支产出——原生
 * OpenAI 的 providerOptions 全为 camelCase（`reasoningEffort` / `reasoningSummary`
 * / `include` / `store` / `promptCacheKey`），不会与它们相撞。因此可以安全地拿
 * 「记录里是否出现这些键」作为「该 provider 其实是厂商兼容端点」的判据。
 */
const VENDOR_BODY_FIELDS: ReadonlySet<string> = new Set([
  'google',
  'thinking',
  'enable_thinking',
  'thinking_budget',
  'reasoning_effort',
]);

const pickVendorBodyFields = (record: Record<string, unknown>): Record<string, unknown> => {
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (VENDOR_BODY_FIELDS.has(key)) picked[key] = value;
  }
  return picked;
};

/**
 * 把 providerOptions 展开进 chat body。
 *
 * `openai-compatible-chat` 是 OpenAI 兼容家族的原生 route，整条记录都可以展开
 * （`providerOptions()` 已在产出时把 `body` 信封拍平）。
 *
 * 原生 `openai-chat` route 过去一律丢弃 providerOptions。但 providerType 是
 * `openai` 而 baseUrl 指向 Gemini / 其它兼容端点时，`resolveThinkingStyle` 会按
 * modelId 反推出厂商风格，`buildProviderOptions` **只**产出 `google.thinking_config`
 * 这类厂商字段（不再产出 `reasoning_effort`）——整块丢弃等于思考等级从未设置，
 * 上游回到自己的默认思考行为（实测：Gemini 收到的是「什么都没设」）。
 *
 * 这里只挑厂商专属字段放行：原生 OpenAI 严格端点不会收到未知键（400 风险不变），
 * 而 `store` / `promptCacheKey` 之类 OpenAI 语义字段仍按 `lowerOptions` 单独下发。
 */
const lowerCompatibleProviderOptions = (request: LLMRequest) => {
  const scoped = request.providerOptions?.[request.model.provider];
  if (scoped === null || scoped === undefined || typeof scoped !== 'object') return {};
  const record = scoped as Record<string, unknown>;
  if (request.model.route.id === 'openai-compatible-chat') return record;
  return pickVendorBodyFields(record);
};

export const fromRequest = Effect.fnUntraced(function* (
  request: LLMRequest,
  options?: OpenAIChatLoweringOptions,
) {
  // `fromRequest` returns the provider body only. Endpoint, auth, framing,
  // validation, and HTTP execution are composed by `Route.make`.
  const reasoningField = request.model.compatibility?.reasoningField;
  if (reasoningField !== undefined && RESERVED_REASONING_FIELDS.has(reasoningField))
    return yield* invalid(
      `OpenAI Chat reasoning field conflicts with reserved field ${reasoningField}`,
    );
  const generation = request.generation;
  // 对齐参考库：请求侧兼容开关先看显式配置，未配置时按 provider / baseURL 探测。
  const provider = String(request.model.provider);
  const baseURL = request.model.route.endpoint.baseURL;
  const maxTokensField =
    request.model.compatibility?.maxTokensField ?? detectMaxTokensField(provider, baseURL);
  const supportsStore =
    request.model.compatibility?.supportsStore ?? detectSupportsStore(provider, baseURL);
  const supportsUsageInStreaming = request.model.compatibility?.supportsUsageInStreaming ?? true;
  const supportsStrictMode =
    request.model.compatibility?.supportsStrictMode ?? detectSupportsStrictMode(provider, baseURL);
  const zaiToolStream =
    request.model.compatibility?.zaiToolStream ??
    detectZaiToolStream(provider, baseURL, request.model.id);
  // 对齐参考库：只有存在可用工具（且未被 tool_choice: none 禁用）时才发
  // `tool_stream`。
  const hasActiveTools = request.tools.length > 0 && request.toolChoice?.type !== 'none';
  return {
    ...lowerCompatibleProviderOptions(request),
    model: request.model.id,
    messages: yield* lowerMessages(request, options),
    tools:
      request.tools.length === 0
        ? undefined
        : request.tools.map((tool) => lowerTool(tool, tool.inputSchema, supportsStrictMode)),
    tool_choice: request.toolChoice ? yield* lowerToolChoice(request.toolChoice) : undefined,
    stream: true as const,
    ...(zaiToolStream && hasActiveTools ? { tool_stream: true } : {}),
    ...(supportsUsageInStreaming ? { stream_options: { include_usage: true } } : {}),
    ...(maxTokensField === 'max_completion_tokens'
      ? { max_completion_tokens: generation?.maxTokens }
      : { max_tokens: generation?.maxTokens }),
    temperature: generation?.temperature,
    top_p: generation?.topP,
    frequency_penalty: generation?.frequencyPenalty,
    presence_penalty: generation?.presencePenalty,
    seed: generation?.seed,
    stop: generation?.stop,
    ...(yield* lowerOptions(request, supportsStore)),
  };
});

// =============================================================================
// Stream Parsing
// =============================================================================
// Streaming parsers are small state machines: every event returns a new state
// plus the common `LLMEvent`s produced by that event. Tool calls are accumulated
// because OpenAI streams JSON arguments across multiple deltas.
/**
 * 对齐 opencode 参考库：不受支持的 `finish_reason` 不再静默降级。
 *
 * opencode 对 `error` / `network_error` / 未知值一律抛
 * `UnknownProviderError` / `ProviderInternalError`，由上层当作「上游异常」
 * 处理（可重试 / 可上报），而不是当成正常结束。移植版曾把未知值折叠成
 * `'unknown'` 并被网关映射为 `end_turn`——上游流异常时表现为「思考完就停止、
 * 没有回复」，且不会触发任何重试。
 *
 * 返回 `undefined` 表示该值不受支持，调用方必须转为可重试的上游错误。
 */
const mapFinishReason = (reason: string | null | undefined): FinishReason | undefined => {
  if (reason === 'stop' || reason === 'end') return 'stop';
  if (reason === 'length') return 'length';
  if (reason === 'content_filter') return 'content-filter';
  if (reason === 'function_call' || reason === 'tool_calls') return 'tool-calls';
  return undefined;
};

// OpenAI Chat reports `prompt_tokens` (inclusive total) with a
// `cached_tokens` subset, and `completion_tokens` (inclusive total) with
// a `reasoning_tokens` subset. We pass the inclusive totals through and
// derive the non-cached breakdown so the `LLM.Usage` contract is
// satisfied on both sides.
/**
 * 对齐 opencode 的 `reasoningDelta`：按优先级从 delta 中提取思维链文本。
 *
 * 不同兼容网关对思维链字段的命名不一致——`reasoning_content`（DeepSeek 系）、
 * `reasoning` / `reasoning_text`（部分网关）——只认 `reasoning_content` 会让
 * 其余命名下的思考内容被静默丢弃（严格 Struct 会先一步剥掉未声明字段）。
 */
function pickReasoningDelta(
  delta: Schema.Schema.Type<typeof OpenAIChatDelta> | null | undefined,
  configuredField?: string,
): { field: string; text: string } | undefined {
  if (!delta) return undefined;
  const record = delta as unknown as Record<string, unknown>;
  const fields = new Set<string | undefined>([
    configuredField,
    'reasoning_content',
    'reasoning',
    'reasoning_text',
  ]);
  for (const field of fields) {
    if (field === undefined) continue;
    const text = record[field];
    if (typeof text === 'string' && text.length > 0) return { field, text };
  }
  return undefined;
}

/**
 * 对齐 opencode 的 `detailText`：从 `reasoning_details` 的
 * `reasoning.text` / `reasoning.summary` 条目提取文本。
 */
function reasoningDetailText(details: unknown): string | undefined {
  if (!Array.isArray(details)) return undefined;
  const parts = details.flatMap((detail) => {
    if (!isRecord(detail)) return [];
    if (
      detail['type'] === 'reasoning.text' &&
      typeof detail['text'] === 'string' &&
      detail['text'].length > 0
    ) {
      return [detail['text']];
    }
    if (
      detail['type'] === 'reasoning.summary' &&
      typeof detail['summary'] === 'string' &&
      detail['summary'].length > 0
    ) {
      return [detail['summary']];
    }
    return [];
  });
  return parts.length > 0 ? parts.join('') : undefined;
}

const mapUsage = (
  usage: OpenAIChatEvent['usage'],
  providerMetadataKey: string,
): Usage | undefined => {
  if (!usage) return undefined;
  // 兼容多种上报口径：OpenAI 的 `prompt_tokens_details.cached_tokens`、部分网关的
  // 顶层 `cache_read_input_tokens` / `cached_tokens`，以及 DeepSeek 的顶层
  // `prompt_cache_hit_tokens`（按序回退）。
  const cached =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.cache_read_input_tokens ??
    usage.cached_tokens ??
    usage.prompt_cache_hit_tokens ??
    undefined;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  const cacheWrite =
    usage.cache_created_input_tokens ??
    usage.prompt_tokens_details?.cache_write_tokens ??
    undefined;
  const nonCached = ProviderShared.subtractTokens(
    ProviderShared.subtractTokens(usage.prompt_tokens, cached),
    cacheWrite,
  );
  return new Usage({
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    nonCachedInputTokens: nonCached,
    cacheReadInputTokens: cached,
    cacheWriteInputTokens: cacheWrite,
    reasoningTokens: reasoning,
    totalTokens: ProviderShared.totalTokens(
      usage.prompt_tokens,
      usage.completion_tokens,
      usage.total_tokens,
    ),
    providerMetadata: { [providerMetadataKey]: usage },
  });
};

// Compatible gateways can send a terminal error frame while keeping the HTTP body open.
const chatError = ({ error }: OpenAIChatEvent) =>
  error && (error.type != null || error.code != null || error.message != null) ? error : undefined;

const step = (state: ParserState, event: OpenAIChatEvent) =>
  Effect.gen(function* () {
    const events: LLMEvent[] = [];
    // 对齐 opencode：部分兼容网关（Moonshot 等）把 usage 挂在 choice 上。
    const choiceUsage = (event.choices?.[0] as unknown as { usage?: OpenAIChatEvent['usage'] })
      ?.usage;
    const usage =
      mapUsage(event.usage, state.providerMetadataKey) ??
      (choiceUsage ? mapUsage(choiceUsage, state.providerMetadataKey) : undefined) ??
      state.usage;
    // 未知档位（白名单外）直接忽略并沿用上一次的已知值，绝不因为一个元数据字段
    // 让整条流失败。
    const serviceTier = OpenAIOptions.isServiceTier(event.service_tier)
      ? event.service_tier
      : state.serviceTier;
    const error = chatError(event);
    if (error) {
      const { type, code, message } = error;
      const label = [code == null ? type : String(code), message].filter(Boolean).join(': ');
      const classification = providerFailureClassification(
        label,
        code == null ? undefined : Number(code),
      );
      // 兼容网关 / 中转常把 5xx 作为数字或数字字符串 `code` 放进流内 error 帧
      // （例如 `{ code: 504, message: "上游流式响应长时间无数据返回，已终止本次请求" }`）。
      // 这些是瞬时故障，必须标成可重试，否则外层重试策略看不到它们。
      const numericCode =
        typeof code === 'number'
          ? code
          : typeof code === 'string' && /^\d+$/.test(code)
            ? Number(code)
            : undefined;
      const transientStatus =
        numericCode !== undefined &&
        (numericCode >= 500 || numericCode === 408 || numericCode === 429);
      const upstreamInterrupted =
        type === 'upstream_error' &&
        (code === 502 ||
          code === '502' ||
          ((code == null || code === 'upstream_error') &&
            message?.trim().toLowerCase() === 'upstream response stream was interrupted'));
      return [
        // 已收到上游终态错误，不再补报 incomplete-stream。
        { ...state, providerFailed: true },
        [
          LLMEvent.providerError({
            message: label || 'OpenAI Chat provider error',
            classification,
            retryable:
              code === 'rate_limit_exceeded' ||
              code === 'insufficient_quota' ||
              code === 'server_error' ||
              type === 'server_error' ||
              transientStatus ||
              (classification === undefined && (upstreamInterrupted || type === 'upstream_error')),
          }),
        ],
      ] as const;
    }

    const choice = event.choices?.[0];
    // 终态只认第一帧：迟到尾块重复携带的 finish_reason 不能覆盖已经确定的
    // 终态，否则上层会按错误的 reason 决定续写 / 截断处理。
    const finishAlreadyObserved = state.finishReason !== undefined;
    // 对齐 opencode：不受支持的 finish_reason 是上游异常，必须显式失败，
    // 否则会被下游静默当作正常结束（详见 mapFinishReason 注释）。
    let finishReason = state.finishReason;
    if (choice?.finish_reason && !finishAlreadyObserved) {
      const mapped = mapFinishReason(choice.finish_reason);
      if (mapped === undefined) {
        return yield* ProviderShared.eventError(
          ADAPTER,
          `Provider finish_reason: ${choice.finish_reason}`,
          ProviderShared.encodeJson(event),
        );
      }
      finishReason = mapped;
    }
    const finishReasonRaw = finishAlreadyObserved
      ? state.finishReasonRaw
      : (choice?.native_finish_reason ?? choice?.finish_reason ?? state.finishReasonRaw);
    const delta = choice?.delta;
    const toolDeltas = delta?.tool_calls ?? [];

    // `finish_reason` 之后仍收到内容：协议不允许，但兼容网关普遍如此
    // （代理内部重试把第二个 completion 接在同一流上、思维链尾包、
    // 提前宣告 `tool_calls` 后再补参数分片）。此时回答已经完整，把它判成
    // 整轮失败会让一次成功的响应凭空消失，因此按通道分别降级：
    //   - 正文 / 拒绝文本 / 思维链：丢弃（只会把已输出的回答重复一遍）；
    //   - 工具调用分片：继续合并，统一在 `finishEvents` 收尾时 finalize。
    if (finishAlreadyObserved) {
      // `length` / `content-filter` 的残缺工具调用早已按定义丢弃，迟到分片
      // 同样不再接收——否则会拿半截 JSON 拼出一个不可用的调用。
      const discardTools =
        state.finishReason === 'length' || state.finishReason === 'content-filter';
      const hasLateToolDelta =
        !discardTools &&
        toolDeltas.some(
          (tool) =>
            Boolean(tool.id) || Boolean(tool.function?.name) || Boolean(tool.function?.arguments),
        );
      if (!hasLateToolDelta) return [{ ...state, usage }, events] as const;
    }
    // 迟到尾块里还有工具分片要合并时，正文/思维链通道一律关闭：
    // 它们只会造成重复输出，且此时对应的块早已关闭。
    const acceptTextChannels = !finishAlreadyObserved;

    let tools = state.tools;
    let pendingToolArguments = { ...state.pendingToolArguments };
    let lastToolIndex = state.lastToolIndex ?? -1;
    let nextToolIndex = state.nextToolIndex ?? 0;
    const toolIndexById = { ...state.toolIndexById };

    let lifecycle = state.lifecycle;

    // 对齐 opencode：`refusal`（模型拒绝文本）同样按正文渲染。
    // 严格 Struct 丢弃该字段时，整轮回答会表现为「有思考、正文为空」。
    const refusal = (delta as unknown as Record<string, unknown> | undefined)?.['refusal'];
    const hasRefusal = typeof refusal === 'string' && refusal.length > 0;

    // 思维链提取（对齐 opencode）：
    //   1. `reasoning_details`（结构化条目）优先，其次按字段名探测
    //      （`reasoning_content` / `reasoning` / `reasoning_text`）；
    //   2. 结构化条目累计进 state，并随 `reasoning-delta` 下发 providerMetadata
    //      （字段名 + 累计条目），供上层持久化后历史回传；
    //   3. 思维链是「响应级通道」——**保持打开**，由 `finishEvents` 统一关闭，
    //      这样迟到的思维链 delta 会并入同一块，而不是反复开关产生多个块。
    const pickedReasoning = acceptTextChannels
      ? pickReasoningDelta(delta, state.reasoningField)
      : undefined;
    const reasoningField = state.reasoningField ?? pickedReasoning?.field;
    const rawDetails = acceptTextChannels
      ? (delta as unknown as Record<string, unknown> | undefined)?.['reasoning_details']
      : undefined;
    const detailDelta = Array.isArray(rawDetails) ? rawDetails : undefined;
    const reasoningDetails =
      detailDelta === undefined
        ? state.reasoningDetails
        : [...state.reasoningDetails, ...detailDelta];
    const reasoningDetailsObserved = state.reasoningDetailsObserved || detailDelta !== undefined;
    const deltaMetadata = reasoningMetadata(state.providerMetadataKey, reasoningField);
    const detailText = reasoningDetailText(detailDelta);
    const reasoningText = detailText ?? pickedReasoning?.text;
    if (reasoningText !== undefined) {
      lifecycle = Lifecycle.reasoningDelta(
        lifecycle,
        events,
        'reasoning-0',
        reasoningText,
        deltaMetadata,
      );
    } else if (
      reasoningDetailsObserved &&
      !lifecycle.reasoning.has('reasoning-0') &&
      (Boolean(delta?.content) || hasRefusal || toolDeltas.length > 0)
    ) {
      // 只有结构化条目、没有可提取文本时，也要开启思维链块，
      // 让 `finishEvents` 能把完整元数据下发（对齐参考库）。
      lifecycle = Lifecycle.reasoningStart(lifecycle, events, 'reasoning-0', deltaMetadata);
    }
    const reasoningEmitted = state.reasoningEmitted || lifecycle.reasoning.has('reasoning-0');

    if (acceptTextChannels && delta?.content) {
      const text =
        typeof delta.content === 'string'
          ? delta.content
          : delta.content.map((part) => part.text).join('');
      lifecycle = Lifecycle.textDelta(lifecycle, events, 'text-0', text);
    }

    if (acceptTextChannels && hasRefusal) {
      lifecycle = Lifecycle.textDelta(lifecycle, events, 'text-0', refusal);
    }

    for (const tool of toolDeltas) {
      const toolId = tool.id?.trim() ? tool.id.trim() : undefined;
      const matchedById = toolId === undefined ? undefined : toolIndexById[toolId];
      const index =
        tool.index ??
        matchedById ??
        (toolId !== undefined && lastToolIndex >= 0 && tools[lastToolIndex]?.id !== toolId
          ? nextToolIndex
          : Math.max(lastToolIndex, 0));
      const current = tools[index];
      const toolName = tool.function?.name;
      const toolArguments = tool.function?.arguments ?? '';
      if (!current && toolId === undefined && !toolName && toolArguments.length === 0) continue;
      if (!current && toolId === undefined && !toolName?.trim() && toolArguments.length > 0) {
        pendingToolArguments[index] = `${pendingToolArguments[index] ?? ''}${toolArguments}`;
        if (toolId !== undefined) toolIndexById[toolId] = index;
        lastToolIndex = index;
        nextToolIndex = Math.max(nextToolIndex, index + 1);
        continue;
      }
      // 代理重试会把第二个 completion 接在同一流上：`tool_calls` 从 index 0 重新
      // 开始、id 全新、arguments 是**完整** JSON。此时 index 相同但 id 不同，照旧
      // 追加就会把两段完整 JSON 拼进同一个调用——下游只能看到 `{...}{...}` 这种解
      // 不出来的入参（审计日志里是 `{"raw":"{...}{...}"}`，工具以「参数校验失败」告终，
      // 而两个调用一个都没执行）。
      //
      // 判据「已有入参已完整 + 新分片以 `{` 开头」：单次调用的参数分片在流中途不可能
      // 自成完整 JSON，所以一旦完整就说明这个调用已经结束，再来的 `{` 必属另一个调用。
      // 由此不会把正常的分片流误拆成两个调用。
      const replayedCompletion =
        current !== undefined &&
        toolId !== undefined &&
        current.id !== toolId &&
        Boolean(toolName?.trim()) &&
        isCompleteJsonObjectText(current.input) &&
        toolArguments.trimStart().startsWith('{');
      // 重放时把**已完成**的旧调用挪到新槽位，让新调用接管 index：OpenAI Chat 只在
      // 首个分片带 id/name，后续分片不带 id，只有让它们继续落到 index 上才能追加到
      // 新调用（否则又会串回旧调用）。
      const slotIndex = replayedCompletion ? nextToolIndex : index;
      const displaced = replayedCompletion ? current : undefined;
      if (displaced !== undefined) {
        const movedTools = { ...tools };
        delete movedTools[index];
        movedTools[slotIndex] = displaced;
        tools = movedTools;
        toolIndexById[displaced.id] = slotIndex;
      }
      const bufferedArguments = pendingToolArguments[slotIndex] ?? '';
      delete pendingToolArguments[slotIndex];
      const result = ToolStream.appendOrStart(
        ADAPTER,
        tools,
        slotIndex,
        {
          id: tool.id ?? undefined,
          name: toolName ?? undefined,
          text: `${bufferedArguments}${toolArguments}`,
        },
        `OpenAI Chat tool call delta is missing id or name (index=${index}, hasCurrent=${String(current !== undefined)}, hasId=${String(toolId !== undefined)}, hasName=${String(Boolean(toolName?.trim()))}, argumentLength=${String(toolArguments.length)}, bufferedArgumentLength=${String(bufferedArguments.length)})`,
      );
      if (ToolStream.isError(result)) return yield* result;
      tools = result.tools;
      if (toolId !== undefined) toolIndexById[toolId] = index;
      lastToolIndex = index;
      nextToolIndex = Math.max(nextToolIndex, index + 1);
      if (result.events.length) lifecycle = Lifecycle.stepStart(lifecycle, events);
      events.push(...result.events);
    }

    // Truncation and content filtering terminate the response without ever
    // completing the pending tool calls, so their accumulated arguments are
    // partial by definition. Finalizing them would either fail the stream or —
    // worse — hand a half-written command to a local tool. Drop them instead
    // and let the caller's incomplete-stream continuation re-request.
    const incompleteTools = finishReason === 'length' || finishReason === 'content-filter';

    // 身份缺失的参数分片无法归属到任何工具调用：继续攒下去只会在收尾时
    // 静默丢失，于是在 `finish_reason` 边界直接显式失败。
    if (
      finishReason !== undefined &&
      !incompleteTools &&
      state.finishReason === undefined &&
      Object.keys(pendingToolArguments).length > 0
    )
      return yield* invalid(
        `OpenAI Chat tool call delta is missing id or name (unresolvedIndexes=${Object.keys(pendingToolArguments).join(',')})`,
      );
    // 兼容网关常在宣告 `tool_calls` 之后才补最后一片 arguments（甚至把第二个
    // completion 的 delta 接在后面），所以这里**不立即 finalize**：提前解析会
    // 把半截 JSON 交给工具，也堵死了迟到分片的合并。统一等 `finishEvents`。
    if (incompleteTools && state.finishReason === undefined) {
      tools = ToolStream.empty<number>();
      pendingToolArguments = {};
    }

    return [
      {
        providerMetadataKey: state.providerMetadataKey,
        tools,
        pendingToolArguments,
        usage,
        finishReason,
        finishReasonRaw,
        serviceTier,
        lastToolIndex,
        nextToolIndex,
        toolIndexById,
        lifecycle,
        reasoningField,
        reasoningDetails,
        reasoningDetailsObserved,
        reasoningEmitted,
        requireFinishReason: state.requireFinishReason,
        providerFailed: state.providerFailed,
      },
      events,
    ] as const;
  });

export const finishEvents = (
  state: ParserState,
): Effect.Effect<ReadonlyArray<LLMEvent>, LLMError> =>
  Effect.gen(function* () {
    // 已产生 provider-error（顶层 error 体）时视为已有终态：不再产出任何
    // 事件，否则会触发外层 `requireTerminalEvent` 的「终态之后仍有事件」失败。
    if (state.providerFailed) return [];
    // 对齐 opencode 参考库：流在终态事件前结束（无 `finish_reason`）即
    // 「不完整流」。以 `incomplete-stream` 失败整条流，让上层据此重试，
    // 而不是把截断的响应当成正常收尾。
    if (state.finishReason === undefined && state.requireFinishReason) {
      return yield* ProviderShared.incompleteStreamError(
        ADAPTER,
        'OpenAI Chat stream ended without finish_reason',
      );
    }
    const events: LLMEvent[] = [];
    // 对齐参考库：关闭思维链块时带上完整元数据（字段名 + 累计结构化条目），
    // 供上层持久化后历史回传；若只观测到结构化条目而从未产出过 delta，
    // 这里补一次 start，保证元数据仍能随 `reasoning-end` 下发。
    const reasoningMetadataValue = reasoningMetadata(
      state.providerMetadataKey,
      state.reasoningField,
      state.reasoningDetailsObserved ? [...state.reasoningDetails] : undefined,
    );
    const started =
      state.reasoningDetailsObserved && !state.reasoningEmitted
        ? Lifecycle.reasoningStart(
            state.lifecycle,
            events,
            'reasoning-0',
            reasoningMetadata(state.providerMetadataKey, state.reasoningField),
          )
        : state.lifecycle;
    const reasoned = Lifecycle.reasoningEnd(started, events, 'reasoning-0', reasoningMetadataValue);
    // 工具入参统一在流终止时 finalize：既覆盖 `requireFinishReason=false`
    // 没等到终态的情况，也覆盖 `finish_reason` 之后才补到的参数分片
    // （`length` / `content-filter` 的残缺工具已在 `step` 里丢弃）。
    const toolCallEvents =
      Object.keys(state.tools).length > 0
        ? (yield* ToolStream.finishAll(ADAPTER, state.tools)).events
        : [];
    const hasToolCalls = toolCallEvents.length > 0;
    const reason =
      state.finishReason === 'stop' && hasToolCalls
        ? 'tool-calls'
        : (state.finishReason ?? (hasToolCalls ? 'tool-calls' : 'stop'));
    const lifecycle = toolCallEvents.length ? Lifecycle.stepStart(reasoned, events) : reasoned;
    events.push(...toolCallEvents);
    Lifecycle.finish(lifecycle, events, {
      reason: { normalized: reason, raw: state.finishReasonRaw },
      usage: state.usage,
      ...(state.serviceTier === undefined
        ? {}
        : {
            providerMetadata: { [state.providerMetadataKey]: { serviceTier: state.serviceTier } },
          }),
    });
    return events;
  });

/**
 * 对齐参考库：`[DONE]` 是终止哨兵，不是内容帧；解析器把它当空操作，
 * 由 `terminal` 让客户端停止读取（不必等 HTTP body EOF）。
 */
const stepEvent = (
  state: ParserState,
  event: OpenAIChatStreamEvent,
): Effect.Effect<readonly [ParserState, ReadonlyArray<LLMEvent>], LLMError> =>
  event === DONE ? Effect.succeed([state, []]) : step(state, event);

// =============================================================================
// Protocol And OpenAI Route
// =============================================================================
/**
 * The OpenAI Chat protocol — request body construction, body schema, and the
 * streaming-event state machine. Reused by every route that speaks OpenAI Chat
 * over HTTP+SSE: native OpenAI, DeepSeek, TogetherAI, Cerebras, Baseten,
 * Fireworks, DeepInfra, and (once added) Azure OpenAI Chat.
 */
export const protocol = Protocol.make({
  id: ADAPTER,
  body: {
    schema: OpenAIChatBody,
    from: fromRequest,
  },
  stream: {
    event: OpenAIChatStreamEvent,
    initial: (request) => ({
      providerMetadataKey:
        request.model.route.providerMetadataKey ?? String(request.model.provider),
      tools: ToolStream.empty<number>(),
      pendingToolArguments: {},
      lifecycle: Lifecycle.initial(),
      // 对齐 opencode：思维链字段名可由模型兼容配置指定；
      // 未配置时由 delta 探测首个命中的字段。
      ...(request.model.compatibility?.reasoningField === undefined
        ? {}
        : { reasoningField: request.model.compatibility.reasoningField }),
      reasoningDetails: [],
      reasoningDetailsObserved: false,
      reasoningEmitted: false,
      requireFinishReason: request.model.compatibility?.requireFinishReason ?? true,
      providerFailed: false,
    }),
    step: stepEvent,
    terminal: (event) => event === DONE || chatError(event) !== undefined,
    onHalt: finishEvents,
  },
});

/** 对齐参考库：openai-chat 家族的规范 framing（保留 `[DONE]` 终止哨兵）。 */
export const framing = Framing.sseWithDone;

export const httpTransport = HttpTransport.sseJson.with<OpenAIChatBody>().with({ framing });

export const route = Route.make({
  id: ADAPTER,
  provider: 'openai',
  providerMetadataKey: 'openai',
  protocol,
  endpoint: Endpoint.path(PATH, { baseURL: DEFAULT_BASE_URL }),
  auth: Auth.none,
  transport: httpTransport,
});

export * as OpenAIChat from './openai-chat.js';
