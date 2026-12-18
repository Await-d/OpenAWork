import { parseSyntheticNotice, SUBAGENT_NOTICE_DEFAULT_AGENT } from '@openAwork/shared';
import type { Message, SubagentNotice, SubagentNoticeState } from '@openAwork/shared';

export interface MobileChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  inputImages?: MobileInputImage[];
  reasoningBlocks?: string[];
  /** 该消息（assistant trace）关联的回合键，用于回退时定位受影响快照。 */
  clientRequestIds?: string[];
  /** 消息创建时间（毫秒）；用于按时间过滤受影响快照，缺失时不参与过滤。 */
  createdAtMs?: number;
  /** `run_code` 调用的结构化数据；渲染成卡片而不是一行工具名。 */
  runCodeCalls?: MobileRunCodeCall[];
  /**
   * 工具调用摘要（按模型发出顺序）；渲染折叠统计行「+ N 命令 · M 编辑 · K 思考」
   * 与展开后的工具名列表。
   *
   * 与 `content` 里的 `工具：xxx` 文本行**互斥**：归一化时工具行不再拼进 `content`，
   * 全部收进这里——否则折叠行明明写着「已折叠」、气泡里却已经能读到全部工具名。
   */
  toolCalls?: MobileToolCallSummary[];
  /** 有效思考块数量（供折叠统计行的「N 思考」）。 */
  thoughtCount?: number;
}

/**
 * 单个工具调用的移动端摘要。
 *
 * 只带折叠行与名字行需要的字段（`toolName` + 状态）；`input` / `output` 仍由
 * `run_code` 卡片单独结构化，其它工具不保留大载荷（移动端一次拉完整历史消息
 * 的体积敏感）。
 */
export interface MobileToolCallSummary {
  toolName: string;
  status?: string;
  isError?: boolean;
}

export interface MobileInputImage {
  artifactId?: string;
  fileName?: string;
  imageUrl?: string;
  mimeType?: string;
}

/**
 * 一次 `run_code` 调用的移动端形状。
 *
 * 只挑 `run_code` 出来结构化，其它工具仍走现有的文本行（`工具：xxx`）：
 * 移动端没有通用工具卡基础设施，为单个工具新建一套通用设施不划算，
 * 而 `run_code` 恰恰是唯一「一行工具名完全不够用」的（它自己编排了多次子调用、
 * 有独立结论与失败归类）。
 */
export interface MobileRunCodeCall {
  toolCallId: string;
  input: Record<string, unknown>;
  output?: unknown;
  isError: boolean;
  durationMs?: number;
}

export type MobileSubagentNoticeState = SubagentNoticeState;

/**
 * 子代理完成通知的移动端形状。
 *
 * **直接复用 `@openAwork/shared` 的 SSOT 类型**（Web / 桌面 / 移动三端同一份语义），
 * 移动端只负责「原始行 → `Message` 形状」的适配，可见性规则不在本文件实现。
 */
export type MobileSubagentNotice = SubagentNotice;

/** 子代理名缺失时的中性占位（与 shared / shared-ui 共用同一常量）。 */
export const DEFAULT_SUBAGENT_AGENT = SUBAGENT_NOTICE_DEFAULT_AGENT;

export function normalizeMobileChatMessages(rawMessages: unknown): MobileChatMessage[] {
  if (!Array.isArray(rawMessages)) {
    return [];
  }

  const seenIds = new Set<string>();
  return rawMessages.flatMap((rawMessage) => {
    const normalized = normalizeMobileChatMessage(rawMessage);
    if (!normalized || seenIds.has(normalized.id)) {
      return [];
    }
    seenIds.add(normalized.id);
    return [normalized];
  });
}

export function extractRuntimeTextDelta(value: unknown): string {
  return collectTextFragments(value).join('');
}

export function extractRuntimeThinkingDelta(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  return collectReasoningFragments(value).join('');
}

/** 把原始行适配成 `Message` 形状；`content` 只取 text part 拼接（其它 part 一律忽略）。 */
function toSubagentNoticeMessage(record: Record<string, unknown>, id: string): Message {
  const parts = Array.isArray(record['content']) ? record['content'] : [];
  const text = parts
    .flatMap((part) => {
      if (!part || typeof part !== 'object' || Array.isArray(part)) {
        return [];
      }
      const partRecord = part as Record<string, unknown>;
      return partRecord['type'] === 'text' && typeof partRecord['text'] === 'string'
        ? [partRecord['text']]
        : [];
    })
    .join('\n')
    .trim();

  const description = record['description'];
  const metadata = record['metadata'];

  return {
    id,
    role: 'synthetic',
    content: text.length > 0 ? [{ type: 'text', text }] : [],
    createdAt: 0,
    ...(typeof description === 'string' ? { description } : {}),
    ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? { metadata: metadata as Record<string, unknown> }
      : {}),
  };
}

/**
 * 从网关返回的原始会话行解析「子代理完成通知」；不是通知时返回 `null`。
 *
 * **语义不在本文件实现**：只做「原始行 → `Message` 形状」适配，然后委托
 * `@openAwork/shared` 的 `parseSyntheticNotice`（Web / 桌面 / 移动三端同一份 SSOT），
 * 避免可见性规则在三端漂移。
 *
 * 测试环境通过 `apps/mobile/vitest.config.ts` 把 `@openAwork/shared` 别名到源码，
 * 因此纯逻辑单测不依赖 `dist/` 构建顺序。
 */
export function parseMobileSubagentNotice(rawMessage: unknown): MobileSubagentNotice | null {
  if (!rawMessage || typeof rawMessage !== 'object' || Array.isArray(rawMessage)) {
    return null;
  }

  const record = rawMessage as Record<string, unknown>;
  if (record['role'] !== 'synthetic') {
    return null;
  }

  const id = record['id'];
  if (typeof id !== 'string' || id.length === 0) {
    return null;
  }

  // 语义（可见性规则、状态回落、agent 兜底）统一由 `@openAwork/shared` 的
  // `parseSyntheticNotice` 决定，移动端只做输入形状适配，避免三端语义漂移。
  // 必须用新函数：旧 `parseSubagentNotice` 只认 `source: 'subagent'`，会把
  // 定时任务结果投递（`source: 'cron'`）判为「非通知」而静默丢弃。
  return parseSyntheticNotice(toSubagentNoticeMessage(record, id));
}

/** 按出现顺序收集子代理完成通知；非通知行被忽略。 */
export function collectMobileSubagentNotices(rawMessages: unknown): MobileSubagentNotice[] {
  if (!Array.isArray(rawMessages)) {
    return [];
  }

  return rawMessages.flatMap((rawMessage) => {
    const notice = parseMobileSubagentNotice(rawMessage);
    return notice ? [notice] : [];
  });
}

/**
 * 合并两次「通知快照」：已展示的保持原顺序，新出现的按 `incoming` 顺序追加；
 * 同一 id（通知身份 `task-job:<child>:<updatedAt>`）只保留一份，以 `incoming` 为准。
 *
 * 实时通道会在流式期间反复重算同一会话的通知列表（子代理结算事件 + 流结束），
 * 因此合并必须**幂等**：重复解析不会产生重复行，也不会因为一次残缺快照丢掉
 * 已经展示过的通知。非对象 / 缺 id 的脏数据直接跳过（历史加载已经做过一次
 * 校验，这里是防御性兜底）。
 */
export function mergeMobileSubagentNotices(
  existing: readonly (MobileSubagentNotice | null | undefined)[] | null | undefined,
  incoming: readonly (MobileSubagentNotice | null | undefined)[] | null | undefined,
): MobileSubagentNotice[] {
  const merged: MobileSubagentNotice[] = [];
  const indexById = new Map<string, number>();

  for (const notice of [...(existing ?? []), ...(incoming ?? [])]) {
    if (!notice || typeof notice.id !== 'string' || notice.id.length === 0) {
      continue;
    }

    const knownIndex = indexById.get(notice.id);
    if (knownIndex === undefined) {
      indexById.set(notice.id, merged.length);
      merged.push(notice);
      continue;
    }

    merged[knownIndex] = notice;
  }

  return merged;
}

/**
 * 归一化消息创建时间：网关主路径是毫秒 epoch（`session_messages.created_at_ms`），
 * 但历史数据 / 兼容路径可能是 ISO 字符串——两种都要接受，否则会退化成
 * 「无时间信息 → 全部快照成为影响面」（影响面与恢复基线双双放大）。
 */
function toCreatedAtMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function normalizeMobileChatMessage(rawMessage: unknown): MobileChatMessage | null {
  if (!rawMessage || typeof rawMessage !== 'object') {
    return null;
  }

  const record = rawMessage as Record<string, unknown>;
  const id = typeof record['id'] === 'string' ? record['id'] : null;
  // Transcript roles. `synthetic` (gateway-injected subagent completion
  // notices) is intentionally excluded: it is not user input and must not
  // render as a chat bubble. Mobile surfaces it through the dedicated notice
  // channel instead of the transcript.
  const role =
    record['role'] === 'user' || record['role'] === 'assistant' || record['role'] === 'tool'
      ? record['role']
      : null;

  if (!id || !role) {
    return null;
  }

  const normalizedContent = normalizeMobileMessageContent(record['content']);
  if (
    normalizedContent.content.length === 0 &&
    (normalizedContent.inputImages?.length ?? 0) === 0 &&
    (normalizedContent.reasoningBlocks?.length ?? 0) === 0 &&
    // 工具清单也是「有内容」：正文空、只剩普通工具的消息（工具行不再拼进 content
    // 之后）以前会在这里被整条丢掉，表现就是「执行了但什么痕迹都没有」。
    (normalizedContent.toolCalls?.length ?? 0) === 0 &&
    // 只有 run_code 的消息正文可能为空（结论在卡片里），不能因此把整条消息丢掉。
    (normalizedContent.runCodeCalls?.length ?? 0) === 0
  ) {
    return null;
  }

  const rawClientRequestId =
    typeof record['clientRequestId'] === 'string' && record['clientRequestId'].length > 0
      ? record['clientRequestId']
      : null;
  const clientRequestIds = [
    ...(rawClientRequestId ? [rawClientRequestId] : []),
    ...(normalizedContent.clientRequestIds ?? []),
  ].filter((requestId, index, items) => items.indexOf(requestId) === index);

  const rawCreatedAt = record['createdAt'];
  const createdAtMs = toCreatedAtMs(rawCreatedAt);

  return {
    id,
    role: role === 'user' ? 'user' : 'assistant',
    content: normalizedContent.content,
    ...(normalizedContent.inputImages && normalizedContent.inputImages.length > 0
      ? { inputImages: normalizedContent.inputImages }
      : {}),
    ...(normalizedContent.reasoningBlocks && normalizedContent.reasoningBlocks.length > 0
      ? { reasoningBlocks: normalizedContent.reasoningBlocks }
      : {}),
    ...(normalizedContent.toolCalls && normalizedContent.toolCalls.length > 0
      ? { toolCalls: normalizedContent.toolCalls }
      : {}),
    ...(normalizedContent.thoughtCount && normalizedContent.thoughtCount > 0
      ? { thoughtCount: normalizedContent.thoughtCount }
      : {}),
    ...(normalizedContent.runCodeCalls && normalizedContent.runCodeCalls.length > 0
      ? { runCodeCalls: normalizedContent.runCodeCalls }
      : {}),
    ...(clientRequestIds.length > 0 ? { clientRequestIds } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
  };
}

function normalizeMobileMessageContent(content: unknown): {
  content: string;
  inputImages?: MobileInputImage[];
  reasoningBlocks?: string[];
  toolCalls?: MobileToolCallSummary[];
  thoughtCount?: number;
  clientRequestIds?: string[];
  runCodeCalls?: MobileRunCodeCall[];
} {
  if (typeof content === 'string') {
    const assistantTrace = parseAssistantTraceContent(content);
    if (assistantTrace) {
      return {
        // 工具行不再拼进正文：折叠统计行负责展现它们（否则折叠形同虚设）。
        content: assistantTrace.content,
        ...(assistantTrace.reasoningBlocks.length > 0
          ? { reasoningBlocks: assistantTrace.reasoningBlocks }
          : {}),
        ...(assistantTrace.thoughtCount > 0 ? { thoughtCount: assistantTrace.thoughtCount } : {}),
        ...(assistantTrace.toolCalls.length > 0 ? { toolCalls: assistantTrace.toolCalls } : {}),
        ...(assistantTrace.clientRequestIds.length > 0
          ? { clientRequestIds: assistantTrace.clientRequestIds }
          : {}),
        ...(assistantTrace.runCodeCalls.length > 0
          ? { runCodeCalls: assistantTrace.runCodeCalls }
          : {}),
      };
    }
    return { content };
  }

  const text = collectTextFragments(content).join('\n').trim();
  const inputImages = collectInputImages(content);
  const normalizedReasoning = collectReasoningFragments(content)
    .map((item) => normalizeReasoningText(item))
    .filter((item) => item.length > 0);
  const reasoningBlocks = normalizedReasoning.filter(
    (item, index, items) => items.indexOf(item) === index,
  );
  const toolCalls = collectToolCallSummaries(content);

  const runCodeCalls = collectRunCodeCalls(content);

  return {
    content: text,
    ...(inputImages.length > 0 ? { inputImages } : {}),
    ...(reasoningBlocks.length > 0 ? { reasoningBlocks } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    // 思考计数用「去重前的有效块数」：去重只服务展示，统计行要的是原始块数。
    ...(normalizedReasoning.length > 0 ? { thoughtCount: normalizedReasoning.length } : {}),
    ...(runCodeCalls.length > 0 ? { runCodeCalls } : {}),
  };
}

function collectTextFragments(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.trim().length > 0 ? [value] : [];
  }

  if (Array.isArray(value)) {
    const fragments = value.flatMap((item) => collectTextFragments(item));
    return fragments;
  }

  if (!value || typeof value !== 'object') {
    return [];
  }

  const record = value as Record<string, unknown>;
  const type = record['type'];

  if (isReasoningRecord(record)) {
    return [];
  }

  if (record['type'] === 'input_image') {
    return [];
  }

  if (
    (type === 'text' || type === 'input_text' || type === 'output_text') &&
    typeof record['text'] === 'string'
  ) {
    return record['text'].trim().length > 0 ? [record['text']] : [];
  }

  const candidateFields = [
    record['text'],
    record['content'],
    record['details'],
    record['markdown'],
    record['summary'],
    record['value'],
    record['title'],
    record['path'],
    record['command'],
    record['output'],
  ];

  const fragments = candidateFields.flatMap((item) => collectTextFragments(item));
  return fragments;
}

function collectInputImages(value: unknown): MobileInputImage[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectInputImages(item));
  }

  if (!value || typeof value !== 'object') {
    return [];
  }

  const record = value as Record<string, unknown>;
  if (record['type'] !== 'input_image') {
    return [];
  }

  return [
    {
      ...(typeof record['artifactId'] === 'string' ? { artifactId: record['artifactId'] } : {}),
      ...(typeof record['fileName'] === 'string' ? { fileName: record['fileName'] } : {}),
      ...(typeof record['imageUrl'] === 'string' ? { imageUrl: record['imageUrl'] } : {}),
      ...(typeof record['mimeType'] === 'string' ? { mimeType: record['mimeType'] } : {}),
    },
  ];
}

function collectReasoningFragments(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.trim().length > 0 ? [value] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectReasoningFragments(item));
  }

  if (!value || typeof value !== 'object') {
    return [];
  }

  const record = value as Record<string, unknown>;
  if (!isReasoningRecord(record)) {
    return [];
  }

  return collectReasoningCandidateFields(record).flatMap((item) => collectTextFragments(item));
}

function collectReasoningCandidateFields(record: Record<string, unknown>): unknown[] {
  return [
    record['text'],
    record['content'],
    record['details'],
    record['markdown'],
    record['reasoning'],
    record['reasoningText'],
    record['summary'],
    record['value'],
  ];
}

function isReasoningRecord(record: Record<string, unknown>): boolean {
  const type = record['type'];
  const field = record['field'];

  return (
    type === 'reasoning' ||
    type === 'thinking' ||
    type === 'thought' ||
    type === 'thoughts' ||
    field === 'reasoning_content' ||
    field === 'reasoning_details'
  );
}

function normalizeReasoningText(value: string): string {
  return value.replaceAll('[REDACTED]', '').trim();
}

function parseAssistantTraceContent(content: string): {
  content: string;
  reasoningBlocks: string[];
  thoughtCount: number;
  toolCalls: MobileToolCallSummary[];
  clientRequestIds: string[];
  runCodeCalls: MobileRunCodeCall[];
} | null {
  try {
    const parsed = JSON.parse(content) as {
      type?: unknown;
      payload?: {
        text?: unknown;
        reasoningBlocks?: unknown;
        toolCalls?: unknown;
        modifiedFilesSummary?: { files?: unknown };
      };
    };

    if (parsed.type !== 'assistant_trace' || !parsed.payload) {
      return null;
    }

    const text = typeof parsed.payload.text === 'string' ? parsed.payload.text : '';
    const reasoningBlocks = Array.isArray(parsed.payload.reasoningBlocks)
      ? parsed.payload.reasoningBlocks
          .filter((item): item is string => typeof item === 'string')
          .map((item) => normalizeReasoningText(item))
          .filter((item) => item.length > 0)
      : [];
    // trace 的 `toolCalls` 就是工具分片数组（与 parts 路径 `type:'tool'` 字段同源）。
    const toolCalls = collectToolCallSummariesFromParts(parsed.payload.toolCalls);

    const runCodeCalls = collectRunCodeCalls(parsed.payload.toolCalls);

    // 回退检测用的回合键：toolCalls 与变更摘要里的 clientRequestId。
    const clientRequestIds: string[] = [];
    const pushRequestId = (value: unknown): void => {
      if (typeof value === 'string' && value.length > 0 && !clientRequestIds.includes(value)) {
        clientRequestIds.push(value);
      }
    };
    if (Array.isArray(parsed.payload.toolCalls)) {
      for (const item of parsed.payload.toolCalls) {
        if (item && typeof item === 'object') {
          pushRequestId((item as Record<string, unknown>)['clientRequestId']);
        }
      }
    }
    const summaryFiles = parsed.payload.modifiedFilesSummary?.files;
    if (Array.isArray(summaryFiles)) {
      for (const item of summaryFiles) {
        if (item && typeof item === 'object') {
          pushRequestId((item as Record<string, unknown>)['clientRequestId']);
        }
      }
    }

    return {
      content: text,
      reasoningBlocks,
      thoughtCount: reasoningBlocks.length,
      toolCalls,
      clientRequestIds,
      runCodeCalls,
    };
  } catch {
    return null;
  }
}

/**
 * 工具分片 → 折叠统计行用的摘要清单（保持原始顺序）。
 *
 * 同时服务两条路径：assistant trace 的 `payload.toolCalls` 与 parts `content`
 * 数组。两处的工具分片字段同源（`toolName` / `status` / `isError`），但 `type` 不同
 * （trace 里没有 `type`；持久化 content 是 `tool_call`；web parts 是 `tool`），
 * 所以有 `toolName` 字符串即认。
 */
function collectToolCallSummariesFromParts(value: unknown): MobileToolCallSummary[] {
  if (!Array.isArray(value)) return [];
  const collected: MobileToolCallSummary[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const toolName = record['toolName'];
    if (typeof toolName !== 'string' || toolName.length === 0) continue;
    const status = typeof record['status'] === 'string' ? record['status'] : undefined;
    collected.push({
      toolName,
      ...(status ? { status } : {}),
      ...(record['isError'] === true ? { isError: true } : {}),
    });
  }
  return collected;
}

/** 持久化消息 content 数组里的工具分片（`tool_call` / 旧 parts 的 `tool`）。 */
function collectToolCallSummaries(value: unknown): MobileToolCallSummary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    const type = record['type'];
    if (type !== 'tool_call' && type !== 'tool') return [];
    return collectToolCallSummariesFromParts([record]);
  });
}

/**
 * 把工具分片里属于 `run_code` 的挑出来。
 *
 * 入参是「工具分片数组」：assistant trace 里叫 `toolCalls`，消息 parts 里是
 * `type === 'tool'` 的条目，字段同源，因此同一份解析可服务两条路径。
 */
function collectRunCodeCalls(value: unknown): MobileRunCodeCall[] {
  if (!Array.isArray(value)) return [];
  const collected: MobileRunCodeCall[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (record['toolName'] !== 'run_code') continue;
    const toolCallId = record['toolCallId'];
    if (typeof toolCallId !== 'string' || toolCallId.length === 0) continue;
    const rawInput = record['input'];
    const durationMs = record['durationMs'];
    collected.push({
      toolCallId,
      input: rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {},
      ...(record['output'] === undefined ? {} : { output: record['output'] }),
      isError: record['isError'] === true,
      ...(typeof durationMs === 'number' ? { durationMs } : {}),
    });
  }
  return collected;
}
