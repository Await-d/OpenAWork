import type {
  Message,
  SubagentNoticeMetadata,
  SubagentNoticeState,
  SyntheticNoticeSource,
  TextContent,
} from './message-schema.js';

/**
 * 通知正文被网关截断的信息。
 *
 * 网关（`formatSubagentNoticeText`）对超过 `MAX_SUBAGENT_NOTICE_CHARS` 的正文
 * 截断后会追加一段**给模型看**的方括号标记（引导模型去子会话读全文）。
 * 该标记对用户没有意义（裸 UUID、方括号日志形态），客户端解析时剥离，
 * 改由 UI 渲染成结构化的截断提示（`SubagentTruncationNotice`）。
 */
export interface SubagentNoticeTruncation {
  /** 标记里声明的子会话 id；解析不出时缺省（调用方回退 `targetSessionId`）。 */
  sessionId?: string;
}

/**
 * 网关注入通知的渲染契约（子代理完成 / 定时任务结果）。
 *
 * 对齐 opencode 的 notice 行：一行紧凑文本 + 可跳转到来源会话。
 * 由 `parseSyntheticNotice` 从 `role: 'synthetic'` 的网关注入消息中提取。
 *
 * 放在 `shared` 而非 `shared-ui`：Web / 桌面 / 移动端三个客户端都需要同一份语义，
 * 而移动端不依赖 `shared-ui`；且 Web 的测试环境会把 `shared-ui` 整体 mock 掉。
 */
export interface SubagentNotice {
  /** 源消息 id（用作列表 key）。 */
  id: string;
  /**
   * 通知来源。消费方必须按它分流文案与跳转语义：
   * `'subagent'` 是子代理完成、`'cron'` 是定时任务结果。
   */
  source: SyntheticNoticeSource;
  /** 来源名（子代理名 / 定时任务名）；缺失时回退为中性占位。 */
  agent: string;
  state: SubagentNoticeState;
  /** 短标签；`failed` 状态允许为空（强制可见）。 */
  description: string;
  /** 跳转目标会话 id；存在则可跳转。 */
  targetSessionId?: string;
  /**
   * 通知正文（来自 text parts）。**已剥离**网关的截断标记与 `<subagent>` 包裹，
   * 因此可以直接交给正文渲染器；截断事实见 `truncated`。
   */
  text: string;
  /** 正文被网关截断时存在；UI 据此渲染「已截断 / 查看完整内容」提示。 */
  truncated?: SubagentNoticeTruncation;
  /**
   * 源消息的创建时间（毫秒）。用于把通知**按位置**插入消息群组之间——
   * 与 opencode 把 notice 作为时间线行渲染的语义一致。
   */
  createdAt: number;
}

/** 来源名缺失时的中性占位（对齐上游的 `Subagent` 兜底）。 */
export const SUBAGENT_NOTICE_DEFAULT_AGENT = '子代理';

function isNoticeState(value: unknown): value is SubagentNoticeState {
  return value === 'done' || value === 'failed' || value === 'cancelled';
}

function isNoticeSource(value: unknown): value is SyntheticNoticeSource {
  return value === 'subagent' || value === 'cron';
}

function readSubagentMetadata(value: unknown): SubagentNoticeMetadata | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const source = record['source'];
  if (!isNoticeSource(source)) {
    return undefined;
  }

  const childID = record['childID'];
  const agent = record['agent'];
  const state = record['state'];

  return {
    source,
    ...(typeof childID === 'string' && childID.length > 0 ? { childID } : {}),
    ...(typeof agent === 'string' && agent.length > 0 ? { agent } : {}),
    ...(isNoticeState(state) ? { state } : {}),
  };
}

function readNoticeText(message: Message): string {
  return message.content
    .filter((part): part is TextContent => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/**
 * 剥离网关注入的 `<subagent …>…</subagent>` / `<cron …>…</cron>` 包裹
 * （参考库 `SubagentCompletion.deliver` 的标签形态），让客户端拿到纯正文。
 * 模型侧不受影响——解析器只服务客户端，模型请求直接读取 text parts
 * （`message-to-model-messages.ts`）。
 */
function stripSubagentNoticeWrapper(value: string): string {
  const trimmed = value.trim();
  // 两种标签都要剥：子代理通知是 `<subagent …>`，定时任务结果投递是 `<cron …>`
  // （见 `services/agent-gateway/src/cron/delivery.ts`）。只剥前者会让 cron 通知把
  // 原始标签当作正文显示给用户。
  const match = /^<(subagent|cron)\b[^>]*>\n?([\s\S]*?)\n?<\/\1>$/u.exec(trimmed);
  return match?.[2]?.trim() ?? trimmed;
}

/**
 * 网关截断标记（`services/agent-gateway/src/task/task-job-delivery.ts` 的
 * `formatSubagentNoticeText` 产出）：
 *
 *   [子代理完成通知过长，已截断 — 完整内容见子会话 sessionID: <childId>]
 *
 * 只匹配**正文末尾**的完整标记：该文本是网关在截断点后追加的，恒在末尾；
 * 要求收尾的 `]` 与行首 `[` 对齐，避免把子代理正文里恰好出现的同款字样吃掉。
 */
const TRUNCATION_MARKER_RE = /(?:\r?\n)*\[子代理完成通知过长，已截断[^\]]*\]\s*$/u;
const TRUNCATION_SESSION_ID_RE = /sessionID:\s*([^\]\s]+)/u;

/**
 * 剥离正文末尾的网关截断标记，并汇出被截断事实（含子会话 id）。
 *
 * 只影响**展示**：模型请求直接读 text parts（`message-to-model-messages.ts`），
 * 标记照旧留在库里，模型仍能看到「去子会话读全文」的指引。
 */
export function stripSubagentTruncationMarker(text: string): {
  text: string;
  truncation?: SubagentNoticeTruncation;
} {
  const match = TRUNCATION_MARKER_RE.exec(text);
  if (!match) {
    return { text };
  }

  const sessionId = TRUNCATION_SESSION_ID_RE.exec(match[0])?.[1];
  return {
    text: text.slice(0, match.index).trimEnd(),
    truncation: { ...(sessionId ? { sessionId } : {}) },
  };
}

/**
 * 把消息解析为网关注入通知（子代理完成 / 定时任务结果）；不是通知时返回 `null`。
 *
 * 可见性规则对齐上游（`session-ui/src/timeline/projection.ts` 的 `isNotice`
 * 与 `session-ui/src/timeline/detail.ts` 的 `timelineNoticeRequired`）：
 * 非空 `description` 才成形；`failed` 即使没有描述也强制可见。
 */
export function parseSyntheticNotice(message: Message): SubagentNotice | null {
  if (message.role !== 'synthetic') {
    return null;
  }

  const metadata = readSubagentMetadata(message.metadata);
  if (!metadata) {
    return null;
  }

  const state: SubagentNoticeState = metadata.state ?? 'done';
  const description = typeof message.description === 'string' ? message.description.trim() : '';
  if (description.length === 0 && state !== 'failed') {
    return null;
  }

  // 顺序不可颠倒：先剥 `<subagent>` 外壳（它锚定结尾），再剥外壳内部的截断标记。
  const body = stripSubagentTruncationMarker(stripSubagentNoticeWrapper(readNoticeText(message)));

  return {
    id: message.id,
    source: metadata.source,
    agent: metadata.agent ?? SUBAGENT_NOTICE_DEFAULT_AGENT,
    state,
    description,
    ...(metadata.childID ? { targetSessionId: metadata.childID } : {}),
    text: body.text,
    ...(body.truncation ? { truncated: body.truncation } : {}),
    createdAt: message.createdAt,
  };
}

/**
 * @deprecated 用 `parseSyntheticNotice`：本函数只认子代理通知，会把定时任务
 * 结果投递（`source: 'cron'`）判为「非通知」而静默丢弃。保留导出仅为兼容旧调用方。
 */
export function parseSubagentNotice(message: Message): SubagentNotice | null {
  const notice = parseSyntheticNotice(message);
  return notice?.source === 'subagent' ? notice : null;
}
