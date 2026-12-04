/**
 * hooks 配置的 zod schema 与归一化。
 *
 * ## 接受的三种写法
 *
 * 1. **扁平对象式**（本仓库推荐写法）
 *    ```json
 *    { "PreToolUse": [{ "name": "guard", "command": "./guard.sh", "matcher": "bash" }] }
 *    ```
 * 2. **`hooks` 包裹式**（Claude Code 的 `settings.json` 形状）
 *    ```json
 *    { "hooks": { "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "x" }] }] } }
 *    ```
 * 3. **Cursor 的 `.cursor/hooks.json`**：与第 2 种同形状（`matcher` 分组 + 内层 `hooks` 数组），
 *    因此 `.cursor/hooks.json` 可以直接被本项目读取。
 *
 * **不支持 TOML**：本项目没有 TOML 解析依赖，而硬约束禁止新增依赖。写 TOML 的文件会被当作
 * JSON 解析失败、给出「不是合法 JSON」的告警并整体跳过——这是刻意的取舍，比手写一个半吊子
 * TOML 解析器更安全。
 *
 * ## 三条归一化策略
 *
 * - **未知事件名：跳过并告警**（不整份作废）。理由：一个拼错的事件名不该让同一文件里其它
 *   正常 hook 一起失效；而且「新版本写的配置被旧版本读到」时，跳过是唯一能向前兼容的行为。
 * - **`timeout` 单位是秒**，夹到 `[1, 600]`。这是 Cursor / Claude Code 的既有单位，用户从
 *   别处搬过来的配置不该被当成毫秒（写成 `timeout: 30` 若按毫秒理解会变成 30ms，hook 必然
 *   被杀，而用户完全看不出为什么）。
 * - **`enabled: false` 保留在结果里**（而不是直接丢弃），这样排障时能解释「为什么这条没跑」。
 */

import { z } from 'zod';
import {
  type HookEvent,
  type HookSourceLayer,
  type HookSpec,
  normalizeHookEventName,
} from './types.js';

/** 超时下限：1 秒。低于这个值 hook 连 shell 都起不来。 */
export const HOOK_TIMEOUT_MIN_MS = 1_000;
/** 超时上限：10 分钟。与参考实现的「验证门」档一致（构建 / 测试 / lint 需要这个量级）。 */
export const HOOK_TIMEOUT_MAX_MS = 600_000;

/**
 * 每个事件的默认超时（毫秒）。
 *
 * 分档依据是「这道门在关键路径上挡多久」：
 *   - `PreToolUse` 是策略门，每次工具调用都要过，5s 足够跑一个静态检查脚本；
 *   - `PostToolUse` / `Stop` / `SubagentStop` 是验证门（构建、测试、lint），给满 10 分钟；
 *   - `UserPromptSubmit` / `SessionStart` 是信息性事件，取中间值，避免一条卡住的脚本拖慢
 *     用户发第一条消息。
 */
export const DEFAULT_HOOK_TIMEOUT_MS_BY_EVENT: Readonly<Record<HookEvent, number>> = {
  PreToolUse: 5_000,
  PostToolUse: HOOK_TIMEOUT_MAX_MS,
  Stop: HOOK_TIMEOUT_MAX_MS,
  SubagentStop: HOOK_TIMEOUT_MAX_MS,
  UserPromptSubmit: 30_000,
  SessionStart: 10_000,
};

/** 单个 hook 条目的原始形状（扁平写法；嵌套写法由 `hooks` 字段承载）。 */
const rawHookEntrySchema = z
  .object({
    name: z.string().optional(),
    event: z.string().optional(),
    matcher: z.string().optional(),
    enabled: z.boolean().optional(),
    /** Claude / Cursor 写法的 handler 类型；只支持 `command`。 */
    type: z.string().optional(),
    handler_type: z.string().optional(),
    command: z.string().optional(),
    /** 秒。字符串数字也接受（手写配置里常见）。 */
    timeout: z.union([z.number(), z.string()]).optional(),
    /** 嵌套写法：`{ matcher, hooks: [...] }`。 */
    hooks: z.array(z.unknown()).optional(),
  })
  .passthrough();

type RawHookEntry = z.infer<typeof rawHookEntrySchema>;

/** 一次解析的产物。`warnings` 是「跳过了什么、为什么」，必须能进日志。 */
export interface HookConfigParseResult {
  readonly specs: HookSpec[];
  readonly warnings: string[];
}

export interface ParseHookConfigInput {
  readonly content: string;
  /** 声明该 hook 的文件绝对路径（只用于日志与 `HookSpec.sourcePath`）。 */
  readonly sourcePath: string;
  readonly source: HookSourceLayer;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 把 `timeout`（秒）解析成毫秒并夹到合法区间。
 *
 * 非法值（NaN / 负数 / 非数字）回落到事件默认值并告警——**不要**把非法值夹成下限：
 * `timeout: 0` 在参考实现里表示「不设超时」，而我们一律不允许无超时（见下方常量说明），
 * 夹成 1s 会让用户以为 hook 坏了，回落到默认值更可解释。
 */
export function resolveHookTimeoutMs(event: HookEvent, rawSeconds: unknown): number {
  const fallback = DEFAULT_HOOK_TIMEOUT_MS_BY_EVENT[event];
  if (rawSeconds === undefined || rawSeconds === null) return fallback;
  const seconds =
    typeof rawSeconds === 'number'
      ? rawSeconds
      : typeof rawSeconds === 'string'
        ? Number(rawSeconds.trim())
        : Number.NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return fallback;
  return Math.min(HOOK_TIMEOUT_MAX_MS, Math.max(HOOK_TIMEOUT_MIN_MS, Math.round(seconds * 1000)));
}

/** 从文件路径派生一个稳定的名字前缀（`/a/b/user-hooks.json` → `user-hooks`）。 */
function deriveNamePrefix(sourcePath: string): string {
  const base = sourcePath.replace(/\\/g, '/').split('/').pop() ?? 'hooks';
  const stem = base.endsWith('.json') ? base.slice(0, -'.json'.length) : base;
  return stem === '' ? 'hooks' : stem;
}

interface NormalizeContext {
  readonly namePrefix: string;
  readonly sourcePath: string;
  readonly source: HookSourceLayer;
  readonly warnings: string[];
}

/** 把一条 handler 条目归一成 `HookSpec`；不可用时写告警并返回 `null`。 */
function normalizeHandler(
  entry: unknown,
  input: {
    event: HookEvent;
    matcher?: string;
    name: string;
    context: NormalizeContext;
  },
): HookSpec | null {
  const { context } = input;
  const parsed = rawHookEntrySchema.safeParse(entry);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    context.warnings.push(
      `[hooks] ${context.sourcePath} 的 ${input.name} 条目形状非法，已跳过（${issues.join('; ')}）`,
    );
    return null;
  }

  const raw: RawHookEntry = parsed.data;

  const handlerType = raw.type ?? raw.handler_type;
  if (handlerType !== undefined && handlerType !== 'command') {
    context.warnings.push(
      `[hooks] ${context.sourcePath} 的 ${input.name} 声明了不支持的类型 "${handlerType}"，已跳过（当前只支持 command）`,
    );
    return null;
  }

  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  if (command === '') {
    context.warnings.push(
      `[hooks] ${context.sourcePath} 的 ${input.name} 缺少非空 command，已跳过`,
    );
    return null;
  }

  // 条目自带 event 时以条目为准（扁平写法允许 `[{ "event": "Stop", "command": ... }]` 混写），
  // 但仍必须与容器键一致才生效——不一致时按「条目显式声明」处理，并记一条告警，
  // 否则用户会疑惑「为什么写在 PreToolUse 下却按 Stop 跑」。
  const explicitEvent = raw.event === undefined ? null : normalizeHookEventName(raw.event);
  if (raw.event !== undefined && explicitEvent === null) {
    context.warnings.push(
      `[hooks] ${context.sourcePath} 的 ${input.name} 声明了未知事件 "${raw.event}"，已跳过`,
    );
    return null;
  }
  const event = explicitEvent ?? input.event;
  if (explicitEvent !== null && explicitEvent !== input.event) {
    context.warnings.push(
      `[hooks] ${context.sourcePath} 的 ${input.name} 写在 ${input.event} 下却声明 event=${explicitEvent}，按 ${explicitEvent} 处理`,
    );
  }

  const matcherSource = raw.matcher ?? input.matcher;
  const matcher =
    matcherSource === undefined || matcherSource.trim() === '' ? undefined : matcherSource;

  return {
    name: raw.name ?? input.name,
    event,
    command,
    ...(matcher === undefined ? {} : { matcher }),
    enabled: raw.enabled ?? true,
    timeoutMs: resolveHookTimeoutMs(event, raw.timeout),
    source: context.source,
    sourcePath: context.sourcePath,
  };
}

/** 展开一个事件下的条目数组（同时处理扁平与 `{matcher, hooks}` 嵌套两种形状）。 */
function normalizeEventEntries(
  event: HookEvent,
  eventKey: string,
  entries: readonly unknown[],
  context: NormalizeContext,
): HookSpec[] {
  const specs: HookSpec[] = [];
  entries.forEach((entry, index) => {
    const groupLabel = `${context.namePrefix}:${eventKey}[${index}]`;

    if (!isPlainObject(entry)) {
      context.warnings.push(`[hooks] ${context.sourcePath} 的 ${groupLabel} 不是对象，已跳过`);
      return;
    }

    const parsedGroup = rawHookEntrySchema.safeParse(entry);
    const nested = parsedGroup.success ? parsedGroup.data.hooks : undefined;

    if (nested !== undefined) {
      const groupMatcher = parsedGroup.success ? parsedGroup.data.matcher : undefined;
      nested.forEach((handler, handlerIndex) => {
        const spec = normalizeHandler(handler, {
          event,
          ...(groupMatcher === undefined ? {} : { matcher: groupMatcher }),
          name: `${groupLabel}.hooks[${handlerIndex}]`,
          context,
        });
        if (spec) specs.push(spec);
      });
      return;
    }

    const spec = normalizeHandler(entry, { event, name: groupLabel, context });
    if (spec) specs.push(spec);
  });
  return specs;
}

/**
 * 解析一份 hook 配置文件的文本内容。
 *
 * 任何结构问题都只写 `warnings`，**永不抛错**——配置文件坏掉时正确行为是「这条 hook 不生效
 * 并留下一条日志」，而不是让网关在加载阶段崩掉。
 */
export function parseHookConfigContent(input: ParseHookConfigInput): HookConfigParseResult {
  const warnings: string[] = [];
  const context: NormalizeContext = {
    namePrefix: deriveNamePrefix(input.sourcePath),
    sourcePath: input.sourcePath,
    source: input.source,
    warnings,
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(input.content) as unknown;
  } catch (error) {
    warnings.push(
      `[hooks] ${input.sourcePath} 不是合法 JSON，已整体跳过（${error instanceof Error ? error.message : String(error)}）`,
    );
    return { specs: [], warnings };
  }

  if (!isPlainObject(parsed)) {
    warnings.push(`[hooks] ${input.sourcePath} 的顶层不是对象，已整体跳过`);
    return { specs: [], warnings };
  }

  // `hooks` 包裹式：内层必须是对象，否则按「形状写错」整体跳过。
  let container: Record<string, unknown> = parsed;
  if (parsed['hooks'] !== undefined) {
    if (!isPlainObject(parsed['hooks'])) {
      warnings.push(`[hooks] ${input.sourcePath} 的 "hooks" 字段不是对象，已整体跳过`);
      return { specs: [], warnings };
    }
    container = parsed['hooks'];
  }

  const specs: HookSpec[] = [];
  for (const [rawEventKey, value] of Object.entries(container)) {
    if (rawEventKey === 'hooks') continue;
    if (!Array.isArray(value)) {
      // 非数组的同级键（`version` / `$schema` 之类的元数据）静默忽略：它们不是事件声明，
      // 每次都告警只会把真正重要的「事件名拼错了」淹没掉。
      continue;
    }

    const event = normalizeHookEventName(rawEventKey);
    if (event === null) {
      warnings.push(
        `[hooks] ${input.sourcePath} 含未知事件 "${rawEventKey}"，该组已跳过（支持：PreToolUse / PostToolUse / UserPromptSubmit / SessionStart / Stop / SubagentStop）`,
      );
      continue;
    }

    specs.push(...normalizeEventEntries(event, rawEventKey, value, context));
  }

  return { specs, warnings };
}
