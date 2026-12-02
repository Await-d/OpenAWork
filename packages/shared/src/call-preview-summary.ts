/**
 * 子调用 preview 的可读化。
 *
 * ## 为什么需要这一层
 *
 * 网关给每条子调用只带 `preview`：
 *
 * ```ts
 * // services/agent-gateway/src/tools/sandbox/handlers/code.ts
 * function buildPreview(output: unknown): string {
 *   const text = stringifyUnknown(output);          // ← JSON.stringify(output)
 *   return text.length <= 300 ? text : `${text.slice(0, 300)}…（预览已截断…）`;
 * }
 * ```
 *
 * 所以**每一条** preview 都是 `JSON.stringify` 的结果（不只是 `edit`/`write`：
 * `bash` 的 stdout、`read` 的文件内容同样如此）。两个后果：
 *
 * 1. **换行全是 `\n` 字面转义**（反斜杠 + n 两个字符）。`white-space: pre-wrap`
 *    只认**真实**换行符，于是多行输出被压成一行，视觉宽度翻倍——这就是「子调用
 *    被冲出本身宽度」的直接成因。
 * 2. **看不到用户关心的东西**：`edit` 的 key 顺序里 `before` 往往排第一，把整个
 *    原文件内容挤进那 300 字符，路径反而被截断在后半段。
 *
 * 因此这里做两件事：**还原转义**（对所有形态） + **给出一行能读完的摘要**（键名
 * 或路径）。不做 diff 行数统计——preview 已被截断，算出来的数字是错的，错数字
 * 比没数字更糟。
 */

/** preview 的形态。`empty` 表示这条调用没有输出可看。 */
export type CallPreviewKind = 'empty' | 'json' | 'text';

export interface CallPreviewSummary {
  kind: CallPreviewKind;
  /** 行内摘要：单行、已压缩空白、已截断。 */
  inline: string;
  /** 展开后的多行文本（转义已还原）。 */
  expanded: string;
  /** 展开是否比行内摘要多出信息。 */
  expandable: boolean;
}

/** 行内摘要上限。超过 40 条子调用时，每行多一个字都会让列表变难扫。 */
const INLINE_MAX_CHARS = 160;

/** 摘要里最多列几个键名。 */
const MAX_LISTED_KEYS = 4;

/** 从 JSON 片段里优先提取的路径字段名（按可能性排序）。 */
const PATH_KEYS = ['filePath', 'file_path', 'path', 'file', 'target', 'directory'];

/**
 * 不列进「字段名清单」的键：它们是**内容载体**，不是结论的维度。
 *
 * `edit` / `write` 返回的 `before` / `after` 各是整份文件内容。把它们列成
 * `a.ts · before, after, ok` 只是把「这里有两段文本」这件事说了一遍——而用户要的
 * 「改的是哪个文件」已经由路径表达了，具体改了什么由 diff 表达。列进来只会让
 * 一行摘要里塞满不承载信息的词。
 */
const CONTENT_KEYS = ['before', 'after'];

const EMPTY_SUMMARY: CallPreviewSummary = {
  kind: 'empty',
  inline: '',
  expanded: '',
  expandable: false,
};

/**
 * 还原 JSON 字符串里的转义序列。
 *
 * 不用 `JSON.parse('"' + text + '"')`：preview 是**被截断**的片段，末尾悬空，且
 * 内部可能含未转义的引号——直接 parse 必然抛错。这里逐字符扫描，遇到不认识的
 * 转义原样保留（宁可显示 `\x` 也不能吞字符，否则用户看到的就不是真实输出）。
 */
export function decodeEscapedText(text: string): string {
  if (!text.includes('\\')) return text;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (char !== '\\') {
      out += char;
      continue;
    }
    const next = text.charAt(i + 1);
    switch (next) {
      case '':
        // 末尾孤立的单个反斜杠：原样保留（截断点常落在这里）。
        out += char;
        i = text.length;
        break;
      case 'n':
        out += '\n';
        i += 1;
        break;
      case 'r':
        out += '\r';
        i += 1;
        break;
      case 't':
        out += '\t';
        i += 1;
        break;
      case '"':
        out += '"';
        i += 1;
        break;
      case "'":
        out += "'";
        i += 1;
        break;
      case '\\':
        out += '\\';
        i += 1;
        break;
      case '/':
        out += '/';
        i += 1;
        break;
      case 'u': {
        const hex = text.slice(i + 2, i + 6);
        const code = /^[0-9a-fA-F]{4}$/.test(hex) ? Number.parseInt(hex, 16) : Number.NaN;
        if (Number.isFinite(code)) {
          out += String.fromCharCode(code);
          i += 5;
        } else {
          out += char;
        }
        break;
      }
      case 'b':
        // `\b` 在 JSON 里是退格符；在代码输出里更可能是 `\b` 字面（正则）。
        out += '\\b';
        i += 1;
        break;
      default:
        // 不认识的转义：原样保留反斜杠，下一轮照常处理该字符。
        out += char;
        break;
    }
  }
  return out;
}

/**
 * 取 JSON 片段里的顶层键名。
 *
 * 只扫到第一层（`depth === 1`）：preview 可能只包含前几个键，嵌套结构里的键名对
 * 「这是什么」没有帮助。片段被截断到半个键名时停止，不产出残缺键。
 */
function readTopLevelKeys(text: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') {
        inString = false;
        // 键名后必须是冒号；否则这个字符串是值不是键。
        let probe = i + 1;
        while (probe < text.length && /\s/.test(text.charAt(probe))) probe += 1;
        if (text.charAt(probe) === ':' && depth === 1) {
          const key = text.slice(findStringStart(text, i), i);
          if (key.length > 0 && !keys.includes(key)) keys.push(key);
        }
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') depth = Math.max(0, depth - 1);
  }
  return keys;
}

/** 从闭合引号位置往回找开引号（只走单层，用于取键名原文）。 */
function findStringStart(text: string, endIndex: number): number {
  let index = endIndex - 1;
  while (index >= 0) {
    const char = text.charAt(index);
    if (char === '"' && text.charAt(index - 1) !== '\\') return index + 1;
    index -= 1;
  }
  return 0;
}

/**
 * 从 JSON 片段里取第一个命中 `PATH_KEYS` 的字符串值，**连同它的键名**。
 *
 * 返回键名不是为了好看：行内摘要既写路径、又列字段名，不把两者串起来的话
 * `path` 会同时以「路径」和「字段名」出现在同一行（`a.tsx · before, after, path`）
 * ——既是重复信息，也让「四个字段」读起来像五个。
 */
function readPathField(text: string): { key: string; value: string } | undefined {
  for (const key of PATH_KEYS) {
    // 值里允许转义引号：`"path":"a\"b.ts"`——用惰性匹配到未转义的引号。
    const pattern = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
    const match = pattern.exec(text);
    const rawValue = match?.[1];
    if (rawValue === undefined) continue;
    const value = decodeEscapedText(rawValue).trim();
    if (value.length > 0) return { key, value };
  }
  return undefined;
}

/** 压掉换行与连续空白，得到单行文本。 */
function toSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * 把一条子调用的 `preview` 归一成「行内摘要 + 展开正文」。
 *
 * 三种形态：
 * - `json`：识别出键名列表，能取到路径时优先显示路径（对 `edit` / `write` 来说
 *   路径才是用户要找的东西）；
 * - `text`：解码转义后取第一个非空行；
 * - `empty`：没有输出。
 */
export function summarizeCallPreview(raw: string): CallPreviewSummary {
  const text = raw.trim();
  if (text.length === 0) return EMPTY_SUMMARY;

  const expanded = decodeEscapedText(text).trim();
  const looksJson = text.startsWith('{') || text.startsWith('[');

  if (looksJson) {
    const keys = readTopLevelKeys(text);
    const pathField = readPathField(text);
    const parts: string[] = [];
    if (pathField !== undefined) parts.push(clip(pathField.value, 120));
    // 两层过滤各有理由：
    // - 已经作为路径显示的键不再列进字段名里（否则 `path` 一行出现两次）；
    // - 承载整份文本的内容字段不列（它的存在不构成「结论维度」）。
    const withoutPath = keys.filter((key) => key !== pathField?.key);
    const preferredKeys = withoutPath.filter((key) => !CONTENT_KEYS.includes(key));
    // **过滤后为空时退回 `withoutPath`，而不是 `keys`**。\
    //
    // 退回 `keys` 会把路径键重新引回来：`{ path, before }` 两项都被滤掉后，回退得到
    // `path, before`——路径值 `a.ts` 与字段名 `path` 同时出现，正是这条过滤要消除的重复。
    //
    // 退回 `withoutPath` 则只复活内容字段：`{ path: 'a.ts', before: '…' }` 得到
    // `a.ts · before`（信息：改了 a.ts，带一份原文），而 `{ before: '…' }` 得到
    // `before`（不能退化成「JSON 输出」，那更没信息量）。
    const listedKeys = preferredKeys.length > 0 ? preferredKeys : withoutPath;
    if (listedKeys.length > 0) {
      const shown = listedKeys.slice(0, MAX_LISTED_KEYS).join(', ');
      const rest = listedKeys.length - MAX_LISTED_KEYS;
      parts.push(rest > 0 ? `${shown} 等 ${listedKeys.length} 个字段` : shown);
    }
    const inline = parts.length > 0 ? clip(parts.join(' · '), INLINE_MAX_CHARS) : 'JSON 输出';
    return {
      kind: 'json',
      inline,
      expanded,
      expandable: expanded.length > inline.length,
    };
  }

  const [firstLine = ''] = expanded.split('\n', 1);
  const inline = clip(toSingleLine(firstLine), INLINE_MAX_CHARS);
  return {
    kind: 'text',
    inline,
    expanded,
    expandable: expanded.length > inline.length,
  };
}
