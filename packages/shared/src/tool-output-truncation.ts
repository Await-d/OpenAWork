/**
 * 「tool 输出被 recovery 瘦身截断」的标记格式。
 *
 * 服务端 `slimMessagesForRecovery`（services/agent-gateway/src/routes/session-route-helpers.ts）
 * 会在被裁剪的字符串末尾追加这个标记；前端需要把它识别出来、渲染成「已截断」徽标
 * 而不是当成正文。格式定义放在 shared 里，避免两侧各写一份而漂移。
 */

/** 标记正文（不含前导换行）。 */
export const TOOL_OUTPUT_TRUNCATION_MARKER_PREFIX = '…[truncated, ';
/** 标记结尾。 */
export const TOOL_OUTPUT_TRUNCATION_MARKER_SUFFIX = ' chars omitted]';

/**
 * 存储层（`normalizeToolResultOutputForStorage`，services/agent-gateway/src/tools/
 * tool-result-contract.ts）在工具输出超过持久化上限（20 万字符）时追加的提示。
 *
 * 与上面的 recovery 标记是**两回事**：recovery 标记描述「传输瘦身」，这个提示
 * 描述「落库时被裁剪」。两者都必须被前端识别——否则这行中文会作为正文原样铺
 * 出来，而它明显是内部状态、不是工具输出。定义收在 shared，服务端从这里 import，
 * 避免两侧各写一份而漂移。
 */
export const STORED_TOOL_OUTPUT_TRUNCATION_NOTICE =
  '\n\n[工具输出已截断 — 原始输出超过持久化上限。]';

/**
 * 单个字符串叶子的**传输预算**（字符）。
 *
 * 这是「一条字符串最多能走多远」的唯一来源，两侧必须共用同一个数字：
 * - **出口**：`slimMessagesForRecovery`（`routes/session-route-helpers.ts`）按它裁剪
 *   `/recovery` 的响应，保证单条消息不会把响应撑爆；
 * - **入口**：`traceFileDiffs`（`tools/modified-files-summary.ts`）按它裁剪
 *   `fileDiffs[].before` / `after` 后再落库。
 *
 * 为什么入口也要裁：`before` / `after` 是**整个文件的全文**，一次 401 个文件的改动
 * 能到 15 MB。出口裁到 8000 意味着**超出部分本来就永远传不出去**，把它留在
 * `part_v2` 里只是让库和浏览器内存白背一份死重量（实测单条消息在渲染进程里
 * 占 22 MiB 对象 + 25 MiB UTF-16 字符串，而卡片只显示文件名和 `+N / -N`）。
 * 完整内容另有通道：`GET /sessions/:id/file-changes?includeText=true` 从
 * `session_file_diffs` + 备份文件读，不受此预算影响。
 *
 * 改这个值必须同时确认出口与入口两侧，否则会出现「库里存了但传不出去」
 * 或「传出去了但库里被裁得更短」的错配。
 */
export const SLIM_STRING_MAX_CHARS = 8000;

/**
 * 文件 diff 里 `before` / `after` 的传输预算（字符）。
 *
 * 比 `SLIM_STRING_MAX_CHARS` 更紧，因为 diff 数据是**成对**出现的：一份 diff 同时
 * 带前后两份正文，401 个文件就是 802 个叶子。出口的 `slimDiffEntries` /
 * `slimDiffArray`（`routes/session-route-helpers.ts`）一直用 3000 裁 `fileDiffs`，
 * 入口的 `traceFileDiffs` 必须用同一个数字，否则库里存的前缀永远比客户端能看到的
 * 长 2.7 倍（实测 5.16 MiB → 1.94 MiB）。
 */
export const SLIM_DIFF_TEXT_MAX_CHARS = 3000;

/** 生成标记（含前导换行，与截断点原文以换行分隔）。 */
export function formatToolOutputTruncationMarker(omittedChars: number): string {
  return `\n${TOOL_OUTPUT_TRUNCATION_MARKER_PREFIX}${omittedChars}${TOOL_OUTPUT_TRUNCATION_MARKER_SUFFIX}`;
}

/**
 * 按传输预算裁剪单个字符串，超出时追加统一的截断标记。
 *
 * 与 `formatToolOutputTruncationMarker` 配对使用：前端 `hasTruncatedPatchSnapshot`
 * 依赖该标记识别「这是前缀，不是完整内容」并提示用户按需加载全文。
 */
export function truncateToSlimBudget(value: string, max = SLIM_STRING_MAX_CHARS): string {
  if (value.length <= max) return value;
  return value.slice(0, max) + formatToolOutputTruncationMarker(value.length - max);
}

/**
 * 匹配标记。前导 `\n` 可有可无：标记可能被序列化进 JSON 字符串再反序列化，
 * 也可能出现在字符串开头（例如整个输出就是一个被截断的叶子）。
 */
const TRUNCATION_MARKER_PATTERN = new RegExp(
  `\\n?${TOOL_OUTPUT_TRUNCATION_MARKER_PREFIX.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(\\d+)${TOOL_OUTPUT_TRUNCATION_MARKER_SUFFIX.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`,
  'gu',
);

/**
 * 找出文本中所有截断标记，返回被省略的字符总数。
 * 无标记时返回 `null`（用于「是否显示徽标」的判断，避免与 `0` 混淆）。
 *
 * 存储层提示（`STORED_TOOL_OUTPUT_TRUNCATION_NOTICE`）不带省略字符数，命中即
 * 视为「已截断」，省略量按 `0` 计——因此 `{ omittedChars: 0 }` 是合法结果，
 * 调用方不应把它当成「无截断」。
 */
export function findToolOutputTruncation(text: string): { omittedChars: number } | null {
  let omittedChars = 0;
  let matched = false;
  if (text.includes(TOOL_OUTPUT_TRUNCATION_MARKER_PREFIX)) {
    for (const match of text.matchAll(TRUNCATION_MARKER_PATTERN)) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed)) {
        omittedChars += parsed;
        matched = true;
      }
    }
  }
  if (text.includes(STORED_TOOL_OUTPUT_TRUNCATION_NOTICE)) {
    matched = true;
  }
  return matched ? { omittedChars } : null;
}

/**
 * 剥离文本中的截断标记，返回可读正文。
 *
 * 无标记时**返回同一引用**（调用方依赖引用相等来避免多余渲染），因此两种标记
 * 都要先判存在、再动手。
 */
export function stripToolOutputTruncation(text: string): string {
  if (
    !text.includes(TOOL_OUTPUT_TRUNCATION_MARKER_PREFIX) &&
    !text.includes(STORED_TOOL_OUTPUT_TRUNCATION_NOTICE)
  ) {
    return text;
  }
  let result = text;
  if (result.includes(TOOL_OUTPUT_TRUNCATION_MARKER_PREFIX)) {
    result = result.replace(TRUNCATION_MARKER_PATTERN, '');
  }
  if (result.includes(STORED_TOOL_OUTPUT_TRUNCATION_NOTICE)) {
    result = result.split(STORED_TOOL_OUTPUT_TRUNCATION_NOTICE).join('');
  }
  return result;
}

/** 递归收集任意输出里所有字符串，供深层扫描截断标记使用。 */
function collectOutputStrings(value: unknown, sink: string[], depth = 0): void {
  // 深度护栏：tool 输出理论上是有限树，但异常数据不应让扫描退化成栈溢出。
  if (depth > 12) {
    return;
  }
  if (typeof value === 'string') {
    sink.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectOutputStrings(item, sink, depth + 1);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectOutputStrings(item, sink, depth + 1);
    }
  }
}

/**
 * 在任意形状的 tool 输出里查找截断标记（含对象 / 数组内嵌套字符串）。
 *
 * 输出既可能是裸字符串（bash 的 stdout），也可能是 `{ stdout, stderr, ... }`
 * 这类对象，标记可能出现在任一叶子上，因此需要递归。
 */
export function findToolOutputTruncationDeep(output: unknown): { omittedChars: number } | null {
  const strings: string[] = [];
  collectOutputStrings(output, strings);
  let omittedChars = 0;
  let matched = false;
  for (const text of strings) {
    const found = findToolOutputTruncation(text);
    if (found) {
      omittedChars += found.omittedChars;
      matched = true;
    }
  }
  return matched ? { omittedChars } : null;
}

/** 递归剥离。`changed` 用于判断是否需要重建父容器（避免为无标记的树造新对象）。 */
function stripDeep(value: unknown, depth: number): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const stripped = stripToolOutputTruncation(value);
    return { changed: stripped !== value, value: stripped };
  }
  if (depth > 12) {
    return { changed: false, value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = stripDeep(item, depth + 1);
      changed ||= result.changed;
      return result.value;
    });
    return { changed, value: changed ? next : value };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const result = stripDeep(item, depth + 1);
      changed ||= result.changed;
      next[key] = result.value;
    }
    return { changed, value: changed ? next : value };
  }
  return { changed: false, value };
}

/**
 * 剥离任意形状输出里的截断标记，供 UI 渲染干净正文。
 *
 * 无标记时返回 `null`（调用方沿用原对象引用，不触发额外渲染）；有标记时返回重建后的
 * 结构与省略字符数，由调用方决定如何呈现徽标。
 */
export function stripToolOutputTruncationDeep(
  output: unknown,
): { omittedChars: number; value: unknown } | null {
  const found = findToolOutputTruncationDeep(output);
  if (!found) {
    return null;
  }
  const stripped = stripDeep(output, 0);
  return { omittedChars: found.omittedChars, value: stripped.value };
}
