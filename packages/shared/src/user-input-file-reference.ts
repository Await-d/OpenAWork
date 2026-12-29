/**
 * 用户长输入「文件索引」的**纯函数**视图（零 I/O、零 DB、零框架依赖）。
 *
 * 背景：用户一次输入的内容非常多时（阈值见网关
 * `services/agent-gateway/src/session/user-input-file-offload.ts`），原文会被落盘成
 * 工作区里的一个文件，模型请求里只带这份**索引**（路径 / 大小 / 章节 / 开头摘录 +
 * 读取指引），由模型按需用 `read` 工具读取原文。这样一轮对话省下的是原文的绝大
 * 部分 token，而原文一字不丢地留在文件里。
 *
 * 放在 `@openAwork/shared` 的原因：**网关（模型视图）与前端（消息气泡 / 上下文用量
 * 估算）必须渲染同一份索引文本**。两边各写一份字符串，迟早漂移成「气泡说 300
 * token、模型看到 280 token」，prompt-cache 的字节稳定性也无从谈起。
 *
 * 三条不变量：
 * 1. **客户端仍看到原文**：`part.text` 保持用户原文（UI 照常渲染），索引只在
 *    模型视图（`message-to-model-messages.ts` 的 `buildUserInput`）里替换。
 * 2. **索引必须逐字节稳定**：它只由持久化的 `metadata.userInputFile` 推导，
 *    不读文件、不取当前时间 —— 否则同一段历史在相邻两轮渲染出不同字节，
 *    Anthropic / OpenAI 的 prompt-cache 前缀会从这条消息起整段失效。
 * 3. **元数据损坏必须降级为原文**：`readUserInputFileMeta` 校验不过就返回
 *    null，调用方回落到 `part.text`，绝不让一条坏元数据把用户输入变成空白。
 */

/** `TextPart.metadata` 中承载文件索引信息的键名。 */
export const USER_INPUT_FILE_METADATA_KEY = 'userInputFile';

/** 开头摘录的最大字符数（模型据此判断是否需要读文件）。 */
export const USER_INPUT_FILE_PREVIEW_MAX_CHARS = 160;
/** 章节索引最多列出的标题条数。 */
export const USER_INPUT_FILE_OUTLINE_MAX_ENTRIES = 12;
/** 单条标题的最大字符数。 */
export const USER_INPUT_FILE_OUTLINE_ENTRY_MAX_CHARS = 80;

/** 落盘后写进 `TextPart.metadata.userInputFile` 的结构（校验后使用）。 */
export interface UserInputFileMeta {
  /** 相对会话工作区根的路径（正斜杠分隔），`read` 工具可直接使用。 */
  readonly path: string;
  /** 原文字符数（JS `length`，与消息上限同口径）。 */
  readonly chars: number;
  /** 原文 UTF-8 字节数。 */
  readonly bytes: number;
  /** 原文行数。 */
  readonly lines: number;
  /** 原文 SHA-256（十六进制小写，完整 64 位）。 */
  readonly sha256: string;
  /** 开头摘录（已压平空白，不含换行）。 */
  readonly preview: string;
  /** 原文中的 Markdown 标题（按出现顺序，已去重/截断）。 */
  readonly outline: readonly string[];
}

function isFiniteNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * 从 `TextPart.metadata` 读取并校验文件索引元数据。
 *
 * 任何字段缺失 / 类型不对都返回 `null`（调用方回落到原文），而不是抛错：
 * 渲染路径在每一轮都会跑，坏元数据绝不能把整轮请求打断。
 */
export function readUserInputFileMeta(
  metadata: Record<string, unknown> | undefined,
): UserInputFileMeta | null {
  if (!metadata) return null;
  const raw = metadata[USER_INPUT_FILE_METADATA_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  const path = record['path'];
  const chars = record['chars'];
  const bytes = record['bytes'];
  const lines = record['lines'];
  const sha256 = record['sha256'];
  const preview = record['preview'];
  const outline = record['outline'];

  if (typeof path !== 'string' || path.trim().length === 0) return null;
  if (!isFiniteNonNegativeInteger(chars)) return null;
  if (!isFiniteNonNegativeInteger(bytes)) return null;
  if (!isFiniteNonNegativeInteger(lines)) return null;
  if (typeof sha256 !== 'string' || sha256.length === 0) return null;
  if (typeof preview !== 'string') return null;
  if (!Array.isArray(outline) || outline.some((entry) => typeof entry !== 'string')) return null;

  return {
    path,
    chars,
    bytes,
    lines,
    sha256,
    preview,
    outline: outline as string[],
  };
}

/** 千分位数字（不依赖 `toLocaleString` 的 ICU 环境，保证逐字节稳定）。 */
function formatInteger(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 人类可读体积（1024 进制，保留一位小数）。 */
export function formatUserInputFileBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * 生成模型视图里的「文件索引」文本。
 *
 * 逐字节确定性：同样的 `UserInputFileMeta` 永远产出同样的字符串（prompt-cache
 * 前缀稳定性的前提，见文件头不变量 2）。
 */
export function buildUserInputFileIndexText(
  meta: UserInputFileMeta,
  options?: { readToolAvailable?: boolean },
): string {
  const lines: string[] = [
    '[用户长输入已自动转为文件索引]',
    `本轮用户输入的正文共 ${formatInteger(meta.chars)} 字符 / ${formatInteger(meta.lines)} 行（${formatUserInputFileBytes(meta.bytes)}），已保存为工作区文件，未内联到消息中，以节省上下文 token。`,
    `- 文件路径（相对工作区根）：${meta.path}`,
  ];

  if (meta.outline.length > 0) {
    lines.push('- 章节索引：');
    meta.outline.forEach((entry, index) => {
      lines.push(`  ${index + 1}) ${entry}`);
    });
  }

  if (meta.preview.length > 0) {
    lines.push(`- 开头摘录：${meta.preview}`);
  }

  lines.push(
    options?.readToolAvailable === false
      ? '完整原文保存在上述工作区文件；具备文件读取能力的执行层可按需读取该文件，当前请基于以上索引与节选处理，不要凭空猜测未读到的部分。'
      : '请先用 read 工具读取该文件（path 传上面的相对路径；内容较长时用 offset / limit 分段读取；若 read 工具不可用可改用 bash 读取）了解完整内容后再回答；不要凭空猜测未读到的部分。',
  );

  return lines.join('\n');
}

/**
 * 提取原文里的 Markdown 标题（ATX `#` 形式）作为章节索引。
 *
 * 代码围栏（``` / ~~~）内的 `#` 注释不算标题——日志 / 脚本里遍地是 `#`，
 * 不跳过围栏会把索引撑成一堆无意义的注释行。
 */
export function extractUserInputFileOutline(text: string): string[] {
  const outline: string[] = [];
  const seen = new Set<string>();
  let fenceMarker: string | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (fenceMarker !== null) {
      if (line.startsWith(fenceMarker)) {
        fenceMarker = null;
      }
      continue;
    }
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      fenceMarker = fenceMatch[1] ?? null;
      continue;
    }

    if (!/^#{1,6}\s+\S/.test(line)) continue;
    const entry = line.slice(0, USER_INPUT_FILE_OUTLINE_ENTRY_MAX_CHARS);
    if (seen.has(entry)) continue;
    seen.add(entry);
    outline.push(entry);
    if (outline.length >= USER_INPUT_FILE_OUTLINE_MAX_ENTRIES) break;
  }

  return outline;
}

/** 生成开头摘录：压平空白后截断到 {@link USER_INPUT_FILE_PREVIEW_MAX_CHARS}。 */
export function buildUserInputFilePreview(text: string): string {
  const flattened = text.replace(/\s+/g, ' ').trim();
  if (flattened.length <= USER_INPUT_FILE_PREVIEW_MAX_CHARS) return flattened;
  return `${flattened.slice(0, USER_INPUT_FILE_PREVIEW_MAX_CHARS)}…`;
}
