/**
 * 压缩段的**可读渲染**（审计视图 / 导出）。
 *
 * ## 为什么需要
 *
 * 压缩在用户眼里目前是个黑盒：界面上只显示「已压缩上下文」，而「压掉了哪些轮次、摘要
 * 说了什么、为什么触发」全在一条 JSON marker 里。排障时（「为什么模型忘了我刚说的话」）
 * 唯一的办法是去库里翻 `message_v2`，而这恰恰是最该有入口的地方。
 *
 * ## 为什么不需要新表
 *
 * **压缩不删数据**——`message_v2` 里旧消息仍在，marker 只是「投影时从这里开始过滤」的
 * 锚点（`filterCompacted` 读它）。因此「某次压缩覆盖了哪些消息」是可以**从历史重算**的，
 * 落一张审计表只会多一份会漂移的真相。
 *
 * ## 段边界靠 `tailStartMessageId` 串起来，不能靠「marker 前一条」
 *
 * 压缩后的历史是 `[..., marker, ...tail]` —— marker 与 tail 之间**没有**消息。用「marker
 * 前一条」当段尾会把上一次的 tail 误算进本次的覆盖范围（第 2 次压缩会重复统计第 1 次保留
 * 的那一段）。正确做法是让每次压缩的 `tailStartMessageId` 既当「本次保留的起点」、又当
 * 「上次覆盖的终点」。
 *
 * ## 找不到 `tailStartMessageId` 时退到 marker 位置
 *
 * 旧版本写入的 marker 可能缺这个字段。此时退到「marker 之前」而不是「整段历史」——
 * **宁可少报也不要重复计算**：少报只是审计视图信息不全，重复计算会让统计数字直接错。
 */

import type { Message } from '@openAwork/shared';
import { formatServerDateTime } from '@openAwork/shared';
import {
  isCompactionMarkerMessageWithOptions,
  parseCompactionMarkerText,
  type CompactionMarkerRecord,
} from './compaction-marker.js';

/** 单条消息在轮次列表里的正文预览长度。 */
export const COMPACTION_PREVIEW_CHARS = 120;

/** 段内统计。 */
export interface CompactionSegmentStats {
  assistantMessages: number;
  /** 段内最晚一条消息的时间（epoch ms）；无消息时为 `undefined`。 */
  endedAt?: number;
  /** 段内最早一条消息的时间（epoch ms）；无消息时为 `undefined`。 */
  startedAt?: number;
  /** `assistant` 消息里的 `tool_call` 分片总数。 */
  toolCalls: number;
  /** `role === 'tool'` 的消息数（工具结果）。 */
  toolMessages: number;
  totalMessages: number;
  /** `role === 'synthetic'` 的合成消息数（子代理通知等），单独计。 */
  syntheticMessages: number;
  userMessages: number;
}

export interface CompactionSegment {
  /** 该次压缩覆盖掉的原始消息（可能为空：两次压缩之间没有新消息）。 */
  coveredMessages: Message[];
  /** 1 基序号，用于展示「压缩段 2」。 */
  index: number;
  marker: CompactionMarkerRecord;
  /** marker 自身那条消息的 id（排障时能直接定位）。 */
  markerMessageId: string;
  stats: CompactionSegmentStats;
}

interface CompactionMarkerCodecOptions {
  markerType?: string;
  source: string;
}

/**
 * 统计一段消息。
 *
 * `synthetic` 单独计而不是并进 `assistant`：它是网关注入的通知（子代理结果等），并进去会
 * 让「助手回了 N 条」虚高，而用户看审计视图时想知道的正是「我跟他来回了几轮」。
 */
export function computeCompactionSegmentStats(
  messages: readonly Message[],
): CompactionSegmentStats {
  let assistantMessages = 0;
  let syntheticMessages = 0;
  let toolCalls = 0;
  let toolMessages = 0;
  let userMessages = 0;
  let startedAt: number | undefined;
  let endedAt: number | undefined;

  for (const message of messages) {
    if (message.role === 'assistant') {
      assistantMessages += 1;
      for (const content of message.content) {
        if (content.type === 'tool_call') toolCalls += 1;
      }
    } else if (message.role === 'user') {
      userMessages += 1;
    } else if (message.role === 'tool') {
      toolMessages += 1;
    } else if (message.role === 'synthetic') {
      syntheticMessages += 1;
    }

    const createdAt = message.createdAt;
    if (typeof createdAt === 'number' && Number.isFinite(createdAt)) {
      if (startedAt === undefined || createdAt < startedAt) startedAt = createdAt;
      if (endedAt === undefined || createdAt > endedAt) endedAt = createdAt;
    }
  }

  return {
    assistantMessages,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    syntheticMessages,
    toolCalls,
    toolMessages,
    totalMessages: messages.length,
    userMessages,
  };
}

/**
 * 从一条完整历史里切出全部压缩段。
 *
 * 返回顺序与历史顺序一致（第 1 次压缩在最前）。非 marker 消息不影响切段。
 */
export function collectCompactionSegments(
  messages: readonly Message[],
  options: CompactionMarkerCodecOptions,
): CompactionSegment[] {
  const segments: CompactionSegment[] = [];
  /** 下一条段覆盖范围的起点。首次压缩从历史开头算起。 */
  let pendingStartIndex = 0;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (!isCompactionMarkerMessageWithOptions(message, options)) continue;

    let marker: CompactionMarkerRecord | null = null;
    for (const content of message.content) {
      if (content.type !== 'text') continue;
      marker = parseCompactionMarkerText(content.text, options);
      if (marker !== null) break;
    }
    if (marker === null) continue;

    // 段尾：本次保留的起点（= 上次覆盖的终点）。找不到就退到 marker 位置。
    const tailIndex = resolveTailStartIndex(messages, marker.tailStartMessageId);
    const end = tailIndex ?? index;
    const coveredMessages = messages
      .slice(Math.min(pendingStartIndex, end), Math.max(pendingStartIndex, end))
      // **必须滤掉 marker 消息自己**：它是压缩的**结果**，不是被压缩的内容。
      // 不滤会让每次统计都多出 1 条（连续两次压缩时第 1 段还会吞掉第 2 个 marker），
      // 并在「被压缩的轮次」里渲染出一段 JSON。
      .filter((item) => !isCompactionMarkerMessageWithOptions(item, options));

    segments.push({
      coveredMessages: [...coveredMessages],
      index: segments.length + 1,
      marker,
      markerMessageId: message.id,
      stats: computeCompactionSegmentStats(coveredMessages),
    });

    // 下一次从本次保留的起点继续。找不到 tail 时从 marker 之后继续（退化成「只切一次」）。
    pendingStartIndex = tailIndex ?? index + 1;
  }

  return segments;
}

function resolveTailStartIndex(
  messages: readonly Message[],
  tailStartMessageId: string | undefined,
): number | null {
  if (tailStartMessageId === undefined || tailStartMessageId.length === 0) return null;
  const index = messages.findIndex((message) => message.id === tailStartMessageId);
  return index >= 0 ? index : null;
}

/** 单行预览：压掉换行与多余空白，超长截断并加省略号。 */
function toPreviewLine(message: Message): string {
  const parts: string[] = [];
  for (const content of message.content) {
    if (content.type === 'text') {
      parts.push(content.text);
      continue;
    }
    if (content.type === 'tool_call') {
      parts.push(`[调用 ${content.toolName}]`);
      continue;
    }
    if (content.type === 'tool_result') {
      parts.push(`[结果${content.isError === true ? ' · 失败' : ''}]`);
      continue;
    }
    if (content.type === 'reasoning') {
      parts.push('[思考]');
    }
  }

  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length === 0) return '（无文本内容）';
  if (joined.length <= COMPACTION_PREVIEW_CHARS) return joined;
  return `${joined.slice(0, COMPACTION_PREVIEW_CHARS)}…`;
}

const ROLE_LABELS: Readonly<Record<Message['role'], string>> = {
  assistant: '助手',
  synthetic: '通知',
  system: '系统',
  tool: '工具',
  user: '用户',
};

function formatDuration(startedAt: number | undefined, endedAt: number | undefined): string {
  if (startedAt === undefined || endedAt === undefined) return '—';
  const totalMinutes = Math.max(0, Math.round((endedAt - startedAt) / 60_000));
  if (totalMinutes < 1) return '不到 1 分钟';
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分钟`;
}

/**
 * 渲染单个压缩段为**自包含** markdown。
 *
 * 「自包含」的要求来自用途：它会出现在导出文件里，离开系统后仍要能读懂——因此摘要正文
 * 完整给出，且不把 message id 当唯一线索（只在「保留起点」处保留 id 供排障）。
 */
export function renderCompactionSegmentMarkdown(segment: CompactionSegment): string {
  const { marker, stats } = segment;
  const lines: string[] = [];

  lines.push(`### 压缩段 ${segment.index} · ${marker.trigger}`);
  lines.push('');

  const roleBreakdown = [
    `用户 ${stats.userMessages}`,
    `助手 ${stats.assistantMessages}`,
    `工具 ${stats.toolMessages}`,
  ];
  if (stats.syntheticMessages > 0) roleBreakdown.push(`通知 ${stats.syntheticMessages}`);

  lines.push(`- 覆盖消息：${stats.totalMessages} 条（${roleBreakdown.join(' / ')}）`);
  lines.push(`- 工具调用：${stats.toolCalls} 次`);
  lines.push(
    `- 时间跨度：${formatServerDateTime(stats.startedAt ?? Number.NaN)} → ${formatServerDateTime(
      stats.endedAt ?? Number.NaN,
    )}（${formatDuration(stats.startedAt, stats.endedAt)}）`,
  );
  if (typeof marker.omittedMessages === 'number') {
    lines.push(`- 网关上报的省略条数：${marker.omittedMessages}`);
  }
  if (marker.tailStartMessageId !== undefined) {
    lines.push(`- 保留起点：\`${marker.tailStartMessageId}\``);
  }
  lines.push('');

  lines.push('#### 摘要');
  lines.push('');
  lines.push(marker.summary.trim().length > 0 ? marker.summary.trim() : '（摘要为空）');
  lines.push('');

  lines.push('#### 被压缩的轮次');
  lines.push('');
  if (segment.coveredMessages.length === 0) {
    lines.push('_本次压缩与上一次之间没有新消息（通常是连续两次压缩挤在一起）。_');
  } else {
    for (const message of segment.coveredMessages) {
      lines.push(`- **${ROLE_LABELS[message.role]}**：${toPreviewLine(message)}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

/** 渲染整份压缩历史（索引表 + 逐段正文）。 */
export function renderCompactionTranscriptMarkdown(input: {
  segments: readonly CompactionSegment[];
  /** 会话标题 / id，仅用于文档头。 */
  sessionLabel?: string;
}): string {
  const { segments } = input;
  const lines: string[] = [];

  lines.push('# 上下文压缩记录');
  lines.push('');
  if (input.sessionLabel !== undefined && input.sessionLabel.length > 0) {
    lines.push(`会话：${input.sessionLabel}`);
    lines.push('');
  }

  if (segments.length === 0) {
    lines.push('_该会话没有发生过上下文压缩。_');
    return `${lines.join('\n')}\n`;
  }

  lines.push(`共 ${segments.length} 次压缩。`);
  lines.push('');
  lines.push('| 段 | 触发 | 覆盖 | 工具调用 | 时间 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const segment of segments) {
    const time = formatServerDateTime(segment.stats.startedAt ?? Number.NaN);
    lines.push(
      `| ${segment.index} | ${segment.marker.trigger} | ${segment.stats.totalMessages} 条 | ${segment.stats.toolCalls} 次 | ${time} |`,
    );
  }
  lines.push('');

  for (const segment of segments) {
    lines.push(renderCompactionSegmentMarkdown(segment));
  }

  return lines.join('\n');
}
