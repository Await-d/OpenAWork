/**
 * Message role.
 *
 * `synthetic` marks gateway-authored messages that are injected into a session
 * by the gateway itself rather than authored by the end user. The canonical
 * producer is subagent completion delivery (a finished child session reports
 * back into its parent), mirroring opencode's first-class `synthetic` message
 * type (`packages/schema/src/session-inbox.ts` → `SyntheticPayload`).
 *
 * Semantics:
 *   - visible to the model (lowered to the upstream `user` role when building
 *     the provider request),
 *   - never rendered as user input in any client,
 *   - carries `description` + `metadata` so clients can render a compact notice
 *     (opencode renders `metadata.source === 'subagent'` as a one-line notice
 *     that links to the child session).
 */
export type MessageRole = 'user' | 'assistant' | 'tool' | 'system' | 'synthetic';

/**
 * Completion state of a subagent notice. Mirrors the `metadata.state` values
 * produced by the gateway's task-job settlement, which in turn map onto
 * opencode's `Job.Status` (`completed | error | cancelled`).
 */
export type SubagentNoticeState = 'done' | 'failed' | 'cancelled';

/**
 * `role: 'synthetic'` 通知的**来源判别字段**。
 *
 * 网关会注入两类合成通知，共用同一条渲染通道但语义不同：
 *   - `'subagent'`：子代理完成通知（`task-job-delivery`），可跳转到子会话；
 *   - `'cron'`：定时任务执行结果投递（`cron/agent-handler`），可跳转到目标会话
 *     或该任务的执行现场。
 *
 * 客户端必须按本字段分流：新增来源时同步扩这里与各端解析器，
 * 否则新来源会被误当作子代理通知渲染（文案与跳转目标都会错）。
 */
export type SyntheticNoticeSource = 'subagent' | 'cron';

/**
 * Notice contract for `role: 'synthetic'` messages injected by the gateway.
 *
 * Mirrors opencode's `SubagentCompletion.deliver` metadata
 * (`packages/core/src/session/subagent-completion.ts`). Clients render it as a
 * compact notice row — never as user input.
 */
export type SubagentNoticeMetadata = {
  source: SyntheticNoticeSource;
  /** 跳转目标会话 id（子代理是子会话，cron 是投递目标会话）；存在则通知可点击。 */
  childID?: string;
  /** 来源名（子代理名 / 定时任务名）。 */
  agent?: string;
  /** 子代理通知对应的父会话委派调用 ID。 */
  sourceToolCallId?: string;
  state?: SubagentNoticeState;
};

/**
 * Anchor contract for `role: 'synthetic'` messages that pin an interactive
 * card into the timeline (currently: dispatch plan cards).
 *
 * 与 `SubagentNoticeMetadata` **刻意不共用** `source` 枚举：
 *
 * - `isNoticeSource` 是白名单（只认 `'subagent' | 'cron'`），`'dispatch'` 天然落在
 *   白名单外 → notice 收集器不会抓走锚点，同一条消息不会被渲染两次；
 * - 若把 `'dispatch'` 塞进 `SyntheticNoticeSource`，`parseSyntheticNotice` 就会认领它，
 *   结果 notice 行与卡片各渲染一次。
 *
 * 客户端必须按 `source === 'dispatch'` 分流到卡片渲染器，绝不当作通知行。
 */
export type DispatchAnchorMetadata = {
  source: 'dispatch';
  /** 锚点指向的派工 id；卡片状态一律由客户端凭它轮询，消息本身不随状态变化。 */
  dispatchId: string;
  /** 锚点生成时的事项数量，供折叠态估算高度；展开后以实时数据为准。 */
  itemCount: number;
};

/** 网关合成消息可携带的全部元数据类型。 */
export type SyntheticMessageMetadata = SubagentNoticeMetadata | DispatchAnchorMetadata;

export interface TextContent {
  type: 'text';
  text: string;
  /**
   * Synthetic content authored by the gateway (e.g. capability context,
   * keyword-detector reminder, companion prompt) rather than the user.
   * Persisting this as a separate part with a stable marker keeps the
   * upstream Anthropic / OpenAI prompt-cache prefix byte-stable across
   * turns: each user message carries its own snapshot of the synthetic
   * block instead of having it re-prepended to whichever message
   * currently happens to be the latest user turn.
   *
   * Mirrors opencode's `synthetic: true` text-part flag (see
   * `temp/opencode/packages/opencode/src/session/prompt.ts insertReminders`,
   * which writes synthetic parts back through `sessions.updatePart()`).
   */
  synthetic?: boolean;
  /**
   * Part 级附加元数据（原样落库到 `part_v2.data`）。
   *
   * 目前唯一的生产者：用户长输入自动落盘（`metadata.userInputFile`，见
   * `services/agent-gateway/src/session/user-input-file-offload.ts`）。
   * 此时 `text` 仍是**用户原文**（客户端可展开查看），模型视图改由
   * `@openAwork/shared` 的 `user-input-file-reference.ts` 生成的文件索引替代。
   */
  metadata?: Record<string, unknown>;
}

export interface InputImageContent {
  type: 'input_image';
  artifactId?: string;
  detail?: 'auto' | 'high' | 'low' | 'original';
  fileId?: string;
  fileName?: string;
  /**
   * 网关把内联图片落盘到会话工作区后的本地绝对路径。
   *
   * 渠道入站图片（QQ / Telegram / Slack 等）只有内联 base64、没有 artifact，
   * 模型虽然能看到图片内容，却拿不到可读取 / 发送的原图文件。网关在落库前把
   * 这类图片写入 `.openAwork/user-input/` 并在模型视图里附带该路径，供模型
   * 直接复用原图（例如读取、转发或作为发布素材）。
   */
  filePath?: string;
  imageUrl?: string;
  mimeType?: string;
}

export interface ToolCallContent {
  type: 'tool_call';
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  rawArguments?: string;
  /**
   * Provider-attached metadata captured from the upstream `tool-call`
   * stream chunk's `providerMetadata`. The OpenAI Responses API in
   * particular emits an `openai.itemId` (`fc_xxx`) that is *separate*
   * from the call_id surfaced as `toolCallId` (`call_xxx`); both must
   * round-trip across turns or the AI SDK falls back to using the
   * call_id as the function_call.id, OpenAI re-keys the item, and
   * the entire prompt-cache prefix from that function_call onward
   * misses on every subsequent request.
   *
   * Persisted as-is (a free-form record keyed by provider name)
   * mirroring AI SDK 5's `tool-call.providerMetadata` shape.
   */
  providerMetadata?: Record<string, Record<string, unknown>>;
}

export interface ToolCallObservabilityAnnotation {
  presentedToolName?: string;
  canonicalToolName?: string;
  adapterVersion?: string;
}

export type FileChangeGuaranteeLevel = 'strong' | 'medium' | 'weak';

export type FileChangeSourceKind =
  | 'structured_tool_diff'
  | 'session_snapshot'
  | 'restore_replay'
  | 'workspace_reconcile'
  | 'manual_revert';

export type FileBackupKind = 'before_write' | 'after_write' | 'snapshot_base';

export interface FileBackupRef {
  backupId: string;
  kind: FileBackupKind;
  storagePath?: string;
  artifactId?: string;
  contentHash?: string;
}

export interface FileDiffContent {
  file: string;
  before: string;
  after: string;
  additions: number;
  deletions: number;
  status?: 'added' | 'deleted' | 'modified';
  clientRequestId?: string;
  requestId?: string;
  toolName?: string;
  toolCallId?: string;
  sourceKind?: FileChangeSourceKind;
  guaranteeLevel?: FileChangeGuaranteeLevel;
  backupBeforeRef?: FileBackupRef;
  backupAfterRef?: FileBackupRef;
  observability?: ToolCallObservabilityAnnotation;
}

export interface ToolResultContent {
  type: 'tool_result';
  toolCallId: string;
  toolName?: string;
  clientRequestId?: string;
  output: unknown;
  rawOutput?: string;
  isError: boolean;
  reason?: string;
  attachments?: InputImageContent[];
  fileDiffs?: FileDiffContent[];
  pendingPermissionRequestId?: string;
  resumedAfterApproval?: boolean;
  observability?: ToolCallObservabilityAnnotation;
  outputKind?: 'binary-reference' | 'html' | 'image-reference' | 'json' | 'log' | 'table' | 'text';
  outputSummary?: string;
}

export interface ModifiedFilesSummaryContent {
  type: 'modified_files_summary';
  title: string;
  summary: string;
  files: FileDiffContent[];
}

export interface ReasoningContent {
  type: 'reasoning';
  text: string;
  /** For Responses API: the reasoning output item id needed for replay. */
  itemId?: string;
  /** For Responses API: the encrypted_content from the upstream response, needed for multi-turn. */
  encryptedContent?: string;
  /** For Responses API: the reasoning summary from the upstream response. */
  summary?: string;
  /** For Responses API: the response.id, used as previous_response_id for prompt caching. */
  responseId?: string;
  /** UNIX millis when the upstream first emitted thinking delta for this block. */
  startedAt?: number;
  /** UNIX millis when the upstream signalled (or fail-safe inferred) the block was complete. */
  endedAt?: number;
  /**
   * Anthropic extended-thinking signature for this block. Required to be
   * replayed verbatim on subsequent turns; without it Anthropic rejects the
   * assistant turn (`thinking ids found without signature` 400 error).
   */
  signature?: string;
  /**
   * OpenAI Chat 兼容网关的思维链字段名（`reasoning_content` / `reasoning` /
   * `reasoning_text`）。历史回传时按同名写回，避免网关因字段名不匹配而丢弃
   * 思维链上下文。
   */
  reasoningField?: string;
  /**
   * 结构化思维链条目（上游 `reasoning_details`）。部分兼容网关要求原样回传
   * 才能续接工具回合。
   */
  reasoningDetails?: ReadonlyArray<unknown>;
  /**
   * `reasoningField` / `reasoningDetails` 的元数据命名空间（路由
   * `providerMetadataKey`，未配置时按 `openai` 兜底）。持久化与回传都按它
   * 读写，使不同 provider 的元数据互不混淆。
   */
  providerMetadataKey?: string;
}

export interface InputAudioContent {
  type: 'input_audio';
  artifactId?: string;
  fileId?: string;
  fileName?: string;
  audioUrl?: string;
  mimeType?: string;
  duration?: number;
  transcript?: string;
}

export interface InputVideoContent {
  type: 'input_video';
  artifactId?: string;
  fileId?: string;
  fileName?: string;
  videoUrl?: string;
  mimeType?: string;
  duration?: number;
  thumbnailUrl?: string;
  width?: number;
  height?: number;
}

export type MessageContent =
  | TextContent
  | InputImageContent
  | InputAudioContent
  | InputVideoContent
  | ReasoningContent
  | ToolCallContent
  | ToolResultContent
  | ModifiedFilesSummaryContent;

export interface Message {
  id: string;
  role: MessageRole;
  content: MessageContent[];
  createdAt: number;
  agentId?: string;
  clientRequestId?: string;
  /**
   * 持久化状态（V2 `MessageInfo.status`）：`final` = 已完成；`error` = 上游失败；
   * `streaming` = 仍在流式写入。
   *
   * 读路径（`v2ToV1Message`）必须回传它：请求重放 / 清理判定依赖
   * `getSessionMessageByRequestId` 返回的 `status`（`stored.status === 'error'`），
   * 漏传会让判定**静默失效**（恒为 final，失败请求被误当作可重放结果）。
   */
  status?: 'final' | 'error' | 'streaming';
  /**
   * Short human-readable label. For `role: 'synthetic'` this is the notice
   * label (e.g. the subagent task description). Aligns with opencode's
   * `message.description` on synthetic messages.
   */
  description?: string;
  /**
   * Structured notice payload. For `role: 'synthetic'` with
   * `metadata.source === 'subagent'` the shape is
   * `{ source, childID, agent, state }`, matching opencode's
   * `SubagentCompletion.deliver` metadata and the client notice contract.
   */
  metadata?: Record<string, unknown>;
  model?: string;
  providerId?: string;
  durationMs?: number;
  firstTokenLatencyMs?: number;
  providerUsage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    reasoningTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** Missing means an older persisted usage record with unknown provenance. */
    source?: 'provider' | 'estimated';
  };
}
