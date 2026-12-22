/**
 * Bot 工具定义（P1/P4 · 261221-Bot能力加强实施方案）。
 *
 * 模型可见工具：`bot_ask` / `bot_reply` / `bot_inbox` / `bot_memory_replace`。
 * 仅在 Bot 会话中实际可用（handler 会校验 `metadata.botId`），非 Bot 会话调用
 * 返回明确错误。
 */

import { z } from 'zod';
import { BOT_REQUEST_KINDS, BOT_REQUEST_STATUSES } from '../bot/bot-request-store.js';

export const BOT_ASK_TOOL_NAME = 'bot_ask';
export const BOT_REPLY_TOOL_NAME = 'bot_reply';
export const BOT_INBOX_TOOL_NAME = 'bot_inbox';
export const BOT_MEMORY_REPLACE_TOOL_NAME = 'bot_memory_replace';

/**
 * 会话 metadata 是否携带 Bot 身份（`metadata.botId` 非空字符串）。
 *
 * Bot 专用工具只在 Bot 会话中有意义；工具装配层按此判断是否下发，
 * 避免普通 / 团队会话看到用不了的 4 个 Bot 工具（handler 仍会二次校验）。
 */
export function isBotSessionMetadata(metadata: Record<string, unknown>): boolean {
  const botId = metadata['botId'];
  return typeof botId === 'string' && botId.trim().length > 0;
}

export const botAskInputSchema = z
  .object({
    toBot: z.string().trim().min(1).max(200),
    kind: z.enum(BOT_REQUEST_KINDS),
    subject: z.string().max(500),
    body: z.string().min(1).max(20_000),
    parentRequestId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export type BotAskInput = z.infer<typeof botAskInputSchema>;

export const botReplyInputSchema = z
  .object({
    requestId: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(20_000),
  })
  .strict();

export type BotReplyInput = z.infer<typeof botReplyInputSchema>;

export const botInboxInputSchema = z
  .object({
    status: z.enum(BOT_REQUEST_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export type BotInboxInput = z.infer<typeof botInboxInputSchema>;

export const botAskTool = {
  name: BOT_ASK_TOOL_NAME,
  description: `向同账号下的另一个 Bot 发送请求（仅 Bot 会话可用）。

## 何时使用
- 需要其他数字同事提供信息、确认或接手工作时。

## 请求类型
- question：提问，会唤醒接收方并要求其用 bot_reply 回复；
- handoff：移交工作，会唤醒接收方并要求其用 bot_reply 回复；
- status：只记录状态，不唤醒接收方、不需要回复。

## 字段
- toBot：目标 Bot 的 id 或名称（同账号内精确匹配）；
- kind：question / handoff / status；
- subject：简短主题；
- body：请求正文；
- parentRequestId：可选，父请求 id（请求链最多 4 层）。`,
} as const;

export const botReplyTool = {
  name: BOT_REPLY_TOOL_NAME,
  description: `回复发给当前 Bot 的请求（仅 Bot 会话可用）。

只有接收方 Bot 可以回复；只记录首次回复（后续回复不会覆盖已有答案）。

## 字段
- requestId：要回复的请求 id；
- body：回复正文（1–20000 字符）。`,
} as const;

export const botInboxTool = {
  name: BOT_INBOX_TOOL_NAME,
  description: `查看当前 Bot 收到的请求列表（仅 Bot 会话可用）。

## 字段
- status：可选，按状态过滤：pending / answered / expired / denied；
- limit：可选，最多返回条数（1–100）。`,
} as const;

export const BOT_TOOLS = [botAskTool, botReplyTool, botInboxTool] as const;

export const botMemoryReplaceInputSchema = z
  .object({
    memory: z.string().trim().min(1).max(100_000),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export type BotMemoryReplaceInput = z.infer<typeof botMemoryReplaceInputSchema>;

export const botMemoryReplaceTool = {
  name: BOT_MEMORY_REPLACE_TOOL_NAME,
  description: `替换当前 Bot 的 MEMORY.md（仅 Bot 会话可用）。

## 何时使用
- 记忆整理（memory upkeep）会话中，把整理后的完整记忆写回；
- 其他需要显式更新 Bot 长期记忆的场景。

## 字段
- memory：新的 MEMORY.md 全文（1–100000 字符）；覆盖前会自动保存旧版本历史；
- reason：可选，变更原因（最多 500 字符）。`,
} as const;

export const ALL_BOT_TOOLS = [
  botAskTool,
  botReplyTool,
  botInboxTool,
  botMemoryReplaceTool,
] as const;

export const ALL_BOT_TOOL_NAMES: ReadonlySet<string> = new Set(
  ALL_BOT_TOOLS.map((tool) => tool.name),
);
