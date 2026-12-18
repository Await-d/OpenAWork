/**
 * 助手消息的**整条空白**判定（「简洁」档专用，见文末调用约束）。
 *
 * ## 缺陷背景
 *
 * 「简洁」档此前是「不渲染过程，只保留最终回答 + 必须可见项」：内容层
 * （`AssistantPartsContent` / `AssistantTraceContent`）对纯过程消息返回了 `null`，
 * 但 `MessageRow` 的**行壳**不感知这件事 —— 头像列、消息头（模型名 / 时间）、
 * hover 复制按钮、上下 padding 照常渲染，每条空内容消息留下一行 12–30px 的空白。
 * 一个连跑 5 轮工具的回合就是 5 条空白行，界面上表现为「这一段对话什么都看不见」
 * （只在 hover 时才暴露出复制按钮）。
 *
 * 修复方式：在列表装配层（`chat-message-group-list.tsx`）把这类消息换成
 * 零高度锚点（同 `MergedToolAnchor` 的 `data-message-id` 保留策略），
 * 并把组头（消息头 + 组级动作）转移到第一个**可见**条目上。
 *
 * ## 判据（2026-12 收窄）
 *
 * 「简洁」档已改成 opencode compact 口径：过程按「连续同类」折成一行摘要渲染
 * （见 `use-execution-trace-collapse`）。于是**有段就有可见内容** —— 纯工具 /
 * 纯思考轮不再是空白消息，本模块的判据因此收紧成「一个段都没有」：
 *
 * - parts 路径：`groupMessageParts` + `groupExecutionSegments`（与
 *   `AssistantPartsContent` 同一条链），段数为 0 才算空白；
 * - trace 路径：`readAssistantTracePayload` + `groupConsecutiveTools`（与
 *   `AssistantTraceContent` 同一条链），无正文且无过程项才算空白。
 *
 * 判据必须与渲染层同源：两处各写一份「什么算可见」，分叉的结果是「算了说有、
 * 渲染出来是空」——屏幕上一条空白行，或者反过来整条真实消息被吞掉。
 *
 * **保守取向**：拿不准的一律判「可见」（返回 false）——判错吞掉一条真实消息
 * 的代价远大于留一行空白。具体地：
 * - 非 assistant 角色、流式中、带 `modifiedFilesSummary` → 可见；
 * - content 是结构化 JSON 形态（generative UI 卡 / 复制的工具卡 / compaction 卡）
 *   → 可见（这类 content 渲染成卡片，本就不是空白）；
 * - 非空白正文（parts text / trace text / 纯文本 content）→ 可见。
 */

import type { ChatMessage } from '../../conversation-runtime/messages/support.js';
import { readAssistantTracePayload } from '../../conversation-runtime/messages/trace-codec.js';
import { groupConsecutiveTools } from '../tool-call/shared/group-consecutive-tools.js';
import { groupMessageParts } from '../session/parts-grouping-helper.js';
import {
  groupExecutionSegments,
  type ExecutionProcessItem,
} from '../execution-trace/group-execution-segments.js';
import { shouldSuppressQuestionToolCall } from '../tool-call/shared/question-tool-suppression.js';
import { isCompactionMessage } from '../../conversation-runtime/messages/support.js';

/** 非空白正文（trim 后非空）即视为有可见内容。 */
function hasVisibleText(text: string | undefined): boolean {
  return (text ?? '').trim().length > 0;
}

/**
 * trace 载荷是否整条空白：无正文、也没有任何过程项。
 *
 * 过程项构造与 `AssistantTraceContent` 同序（思考 → 工具）——「有过程项就有可见
 * 内容」（「简洁」档会渲染一行组头），因此判据直接看 `processItems.length`。
 */
function isBlankTracePayload(payload: ReturnType<typeof readAssistantTracePayload>): boolean {
  if (!payload) return false;
  if (hasVisibleText(payload.text)) return false;
  const processItems: ExecutionProcessItem[] = [];
  const reasoningBlocks = payload.reasoningBlocks ?? [];
  for (let index = 0; index < reasoningBlocks.length; index += 1) {
    const block = reasoningBlocks[index];
    if (!block || block.trim().length === 0) continue;
    processItems.push({
      type: 'reasoning',
      part: { id: `reasoning-${index}`, type: 'reasoning', text: block },
    });
  }
  for (const entry of groupConsecutiveTools(payload.toolCalls)) {
    if (entry.kind === 'group') {
      processItems.push({
        type: 'tool-group',
        groupKey: entry.groupKey,
        toolName: entry.toolName,
        calls: entry.calls.map((call, callIndex) => ({
          id: call.toolCallId ?? `trace-tool-${entry.startIndex}-${callIndex}`,
          type: 'tool',
          toolCallId: call.toolCallId ?? `trace-tool-${entry.startIndex}-${callIndex}`,
          toolName: call.toolName,
          input: call.input,
          ...(call.kind ? { kind: call.kind } : {}),
          ...(call.output !== undefined ? { output: call.output } : {}),
          ...(call.isError !== undefined ? { isError: call.isError } : {}),
          ...(call.status ? { status: call.status } : {}),
          ...(call.pendingPermissionRequestId
            ? { pendingPermissionRequestId: call.pendingPermissionRequestId }
            : {}),
        })),
        startIndex: entry.startIndex,
      });
      continue;
    }
    processItems.push({
      type: 'tool-single',
      part: {
        id: entry.call.toolCallId ?? `trace-tool-${entry.index}`,
        type: 'tool',
        toolCallId: entry.call.toolCallId ?? `trace-tool-${entry.index}`,
        toolName: entry.call.toolName,
        input: entry.call.input,
        ...(entry.call.kind ? { kind: entry.call.kind } : {}),
        ...(entry.call.output !== undefined ? { output: entry.call.output } : {}),
        ...(entry.call.isError !== undefined ? { isError: entry.call.isError } : {}),
        ...(entry.call.status ? { status: entry.call.status } : {}),
        ...(entry.call.pendingPermissionRequestId
          ? { pendingPermissionRequestId: entry.call.pendingPermissionRequestId }
          : {}),
      },
    });
  }
  return processItems.length === 0;
}

/** content 是否是「渲染层会画成卡片」的结构化 JSON 形态（保守：一律判可见）。 */
function looksLikeStructuredJson(content: string): boolean {
  const normalized = content.trim();
  return normalized.startsWith('{') && (normalized.includes('"type"') || normalized.endsWith('}'));
}

/**
 * 该助手消息在「简洁」档下是否**整条不渲染任何内容**（连空白气泡都没有）。
 *
 * 返回 `true` 时列表装配层应把它换成零高度锚点；返回 `false` 时照常渲染。
 * 非 minimal 档**不要调用**——其他档位过程段始终可见，不存在空白消息。
 */
export function isBlankAssistantContentInMinimalMode(message: ChatMessage): boolean {
  if (message.role !== 'assistant') return false;
  // 流式中的消息随时可能长出正文，且正在生成的占位气泡本身可见。
  if (message.status === 'streaming') return false;
  // 文件变更卡独立于正文渲染，且属于「改动结果」而不是过程。
  if (message.modifiedFilesSummary) return false;
  // 压缩标记是会话级系统事件，渲染成通栏卡片。
  if (isCompactionMessage(message)) return false;

  if (Array.isArray(message.parts) && message.parts.length > 0) {
    // 判据必须与渲染层同源：等待回答的提问在数据层已被剔除（见 `AssistantPartsContent`），
    // 这里用同一纯函数过滤，否则「只有一次未结算提问」的消息会被判成有内容。
    const parts = message.parts.filter(
      (part) =>
        part.type !== 'tool' ||
        !shouldSuppressQuestionToolCall({
          toolName: part.toolName,
          isError: part.isError,
          output: part.output,
          status: part.status,
        }),
    );
    if (parts.length === 0) return true;
    const groupedParts = groupMessageParts(parts);
    const segments = groupExecutionSegments(groupedParts);
    // 有段就有内容：正文段各自成行，过程段折成一行组头（含「简洁」档）。
    return segments.length === 0;
  }

  const content = message.content.trim();
  // content 为空且无 parts：渲染层只剩一个空壳。
  if (content.length === 0) return true;
  // trace 载荷必须**先于**结构化 JSON 判定：trace 的 content 也是
  // `{ "type": "assistant_trace", ... }`，先判 JSON 会把它误判成「卡片可见」，
  // 空白 trace 消息就漏网了（与渲染层一致：trace content 最终走
  // AssistantTraceContent，纯过程消息在那里返回 null）。
  const trace = readAssistantTracePayload(message);
  if (trace) return isBlankTracePayload(trace);
  // 结构化 JSON（generative UI / 复制的工具卡 / compaction 卡）渲染成卡片，
  // 保守判可见——哪怕 parse 失败也会退化成代码块，仍不是空白。
  if (looksLikeStructuredJson(content)) return false;
  // 非 trace 的纯文本 content：markdown 正文，可见。
  return false;
}
