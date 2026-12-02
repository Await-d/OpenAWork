/**
 * `tool_invoke` → 内层工具的归一化（纯函数）。
 *
 * ## 为什么需要它
 *
 * 网关在 `executeToolCall` 里把 `tool_invoke` **解包成内层工具**执行
 * （`tools/tool-sandbox.ts`：名称归一 / 白名单 / 权限阶梯 / 插件 hook 全部按内层
 * 工具走），但**呈报名仍然是 `tool_invoke`** —— `ToolCallResult.toolName` 取的是
 * `request.toolName`，而 `__tests__/routes/stream-permission-safe-siblings.test.ts`
 * 更是直接断言 `toolName: 'tool_invoke'`。所以前端工具卡拿到的是「外层名 + 内层输出」
 * 这个错配组合。
 *
 * 后果是**同一个工具换一个入口就失去可视化**：
 * - `tool_invoke({ tool: 'codegraph_search' })` 的输出落进通用字段表，
 *   而**直接调** `codegraph_search` 有专属结果卡；
 * - 折叠行只写「调用了折叠工具」，用户看不出到底调的是哪个能力。
 *
 * 这里把三件套一次换掉：工具名 → 内层名、入参 → `arguments`、输出 → 原样
 * （`tool_invoke` 的 output 就是内层工具的 output，网关没有再包一层信封）。
 * 归一后下游所有内置分支与 `resolveMcpBuiltinBridge` 天然生效，不必为每个折叠工具
 * 单独补一段「解包 + 派发」。
 *
 * ## 与 `mcp-builtin-alias.ts` 的关系
 *
 * 两者是**串联**的两级，不可合并：`tool_invoke` 解出的是真实工具名（可能本身就是
 * 扁平 MCP 名 `mcp__lsp__hover`），再由 MCP 归一决定有没有内置对应。调用方先过这里、
 * 再过 MCP 归一，顺序反过来会拿不到内层参数。
 */

import { parseMaybeJsonPayload } from './mcp-builtin-alias.js';

/** `tool_invoke` 的工具名（与网关 `TOOL_INVOKE_TOOL_NAME` 同值）。 */
const TOOL_INVOKE_NAME = 'tool_invoke';

/**
 * 不能作为内层目标的名字：网关侧明确拒绝嵌套（`tool-folding.ts` 的
 * `resolveToolInvokeRequest`），前端同样不认——否则一次归一后又会回到同一张
 * 通用卡，等于白做。
 */
const NON_NESTABLE_NAMES = new Set([TOOL_INVOKE_NAME, 'tool_search']);

export interface ToolInvokeBridge {
  /** 内层工具名（保留原始大小写，交给下游判定各自 `trim().toLowerCase()`）。 */
  toolName: string;
  /** 内层工具的实际入参（`tool_invoke` 的 `arguments`）。 */
  input: Record<string, unknown>;
  /** 内层工具的输出（`tool_invoke` 的 output 本身就是它，没有额外信封）。 */
  output: unknown;
}

/**
 * 识别一次 `tool_invoke` 调用并解出内层三件套；不是 `tool_invoke`、或入参不足以
 * 判定内层工具时返回 null（调用方据此保持原有渲染路径）。
 */
export function resolveToolInvokeBridge(
  toolName: string,
  output: unknown,
  input?: Record<string, unknown>,
): ToolInvokeBridge | null {
  if (toolName.trim().toLowerCase() !== TOOL_INVOKE_NAME) return null;

  const innerTool = readTrimmed(input?.['tool']);
  if (!innerTool || NON_NESTABLE_NAMES.has(innerTool.trim().toLowerCase())) return null;

  return {
    toolName: innerTool,
    input: readArguments(input?.['arguments']),
    output,
  };
}

/**
 * `arguments` 读成对象。
 *
 * 模型偶尔会把参数写成 JSON 字符串（与上游 `function.arguments` 同形），这里顺带
 * 还原一次——否则内层参数恒为 `{}`，下游「读 `input.query` / `input.filePath`」的
 * 分支全部失效，卡片会渲染成空内容而没有任何报错。
 */
function readArguments(value: unknown): Record<string, unknown> {
  const parsed = parseMaybeJsonPayload(value);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

function readTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
