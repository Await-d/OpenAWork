/**
 * `run_code` 结论的**扁平字段列表**。
 *
 * ## 为什么需要这个形状
 *
 * 模型常把「一次工具调用的 return」原样 `return` 回来：
 *
 * ```ts
 * const r = await tools.edit({ filePath, oldString, newString });
 * return r;                          // → { before, after, path, ok }
 * ```
 *
 * 这种结论会被 `result-shape.ts` 判定到 `json` 兜底。兜底本身没错，但它的
 * 渲染层级是「一棵可折叠的 JSON 树」—— 用户看到的是 `{ before: "…" }` 这样的
 * 结构语法，而不是「一个字段一行」的结论。而 `before` / `after` 各是一整份
 * 文件内容，摊开就是刷屏。
 *
 * 所以这里补一个形状：**顶层键全是标量、或超长内容字符串的对象**，一行一个字段。
 * 它比 `metrics`（指标条）窄——不放大数字、不做色档；又比 `json` 树宽——不需要
 * 点开就能读全。
 *
 * ## 与 `metrics` 的分工不能合并
 *
 * `metrics` 的视觉把值放大、键缩小，适合「12 / passed」这种一眼扫的计数；
 * 而 `{ path: 'a.tsx', changed: 'const x = 1' }` 里路径和改动内容都需要正文字号
 * 才读得懂，放大反而更难读。两个形状的判据因此**互斥**：有容器值（数组 / 对象）
 * 一律不进 fields，而那些正是 metrics 无法承载的。
 *
 * ## 内容字段必须收起来
 *
 * `before` / `after` 是整份文件内容。逐字铺出来既有几百行，又没有信息量——
 * 用户要看的是「改了哪个文件、改了什么」，那不是这两个字段。所以它们只显示
 * 体量与首行，其余折叠。这与网关 `buildPreview` 的摘要化是同一套判断
 * （`shrinkOpaquePreviewFields`），只是这里给的是可展开的入口而不是纯替换。
 */

import { clip, MAX_CELL_CHARS, MAX_KEY_CHARS } from './result-shape.js';

/** 值里含换行、或长度超过该值，就当作「大段内容」折叠。 */
const MULTILINE_MIN_CHARS = 80;

/** 折叠态首行最多展示多少字符。 */
const FIRST_LINE_MAX_CHARS = 120;

/** 最多列出多少个字段：再多就该退回键值树了。 */
export const MAX_FIELD_ROWS = 12;

/**
 * 一个字段的展示形态。
 *
 * `text` 是普通标量（数字 / 布尔 / 短字符串），`content` 是被折叠的大段内容。
 * 两者分开是因为折叠态要额外显示「N 行 / M 字符」与展开入口——把体量塞进
 * `value` 里会让「值」这个词失去意义。
 */
export interface RunCodeResultField {
  key: string;
  kind: 'text' | 'content' | 'grouped';
  /** 展示文本：`text` 是完整值，`content` 是首行摘要。 */
  value: string;
  /** 仅 `content`：行数。 */
  lineCount?: number;
  /** 仅 `content`：字符数。 */
  charCount?: number;
  /** 仅 `content`：原始全文（展开时渲染）。 */
  fullText?: string;
  /** 仅 `grouped`：数组长度。 */
  itemCount?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 标量 → 展示文本。与 `result-shape.ts` 的 `formatScalar` 保持同一套口语。 */
function formatScalar(value: unknown): string {
  if (value === null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  return String(value);
}

/**
 * 把一段文本折成首行摘要。
 *
 * `lineCount` 用 `split('\n').length` 而不是「1 + 换行数」：末尾带换行的文件
 * （几乎所有源文件）两者差一，而用户数的是「这份内容有几行」。
 */
function summarizeContent(
  text: string,
): Pick<RunCodeResultField, 'value' | 'lineCount' | 'charCount'> {
  const lines = text.split('\n');
  const firstLine = (lines[0] ?? '').trim();
  return {
    value: clip(firstLine.length > 0 ? firstLine : '（空）', FIRST_LINE_MAX_CHARS),
    lineCount: lines.length,
    charCount: text.length,
  };
}

/**
 * 判定一个值是否该折叠。
 *
 * 只对**字符串**折叠：数字再大也就几个字符，数组与对象不是标量（根本进不来）。
 * `clip` 与 `MULTILINE_MIN_CHARS` 两条都判，因为短的单行字符串（`'ok'` /
 * 一个路径）本身就是最好的展示，折叠它只会多一次点击。
 */
function isContentValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return value.includes('\n') || value.length > MULTILINE_MIN_CHARS;
}

/**
 * 顶层对象 → 字段列表；不满足条件时返回 `null`。
 *
 * 判据（**全部满足**）：
 * 1. 纯对象；
 * 2. 1..`MAX_FIELD_ROWS` 个键 —— 0 个是空结论（另有文案），多了退回键值树；
 * 3. **全是标量**（数字 / 布尔 / null / 字符串）。
 *
 * ## 第 3 条为什么是「全标量」就够了
 *
 * 这里唯一要挡住的是**容器值**：数组或对象被 `String()` 会变成 `[object Object]`，
 * 那是丢信息。而多行字符串**也是标量** —— 它就靠 `kind: 'content'` 折叠来承载，
 * 不需要因此把整份结论退回 JSON 树。
 *
 * `edit` 的真实返回 `{ before, after, path, ok }` 四个值全是字符串 / 布尔，
 * 因此自然满足这条 —— 之前误以为要「允许内容字段混进来」，其实内容字段本身
 * 就是标量，多加一条配额判据只会误伤 `{ before, after, extra, ok }` 这类同样
 * 合理的结论（它们不过是有三段文本要折叠）。
 *
 * 而 `{ files: [...], matches: [...] }` 因为含数组，仍然被挡在外面。
 */
export function buildResultFieldShape(value: unknown): RunCodeResultField[] | null {
  if (!isPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > MAX_FIELD_ROWS) return null;

  // 容器在 `fields` 里只能显示成「数组 · N 项 / 对象 · N 个字段」，内容要展开
  // 得点「原始 JSON」。所以**只接受数组容器，不接受嵌套对象**：
  //
  // - `{ count: 2, sample: [...] }` —— 该进。数组是一次查询的样本/清单，逐条内容
  //   本来就该去原始 JSON 或独立视图看，这里只需要知道「有多少条」；
  // - `{ alpha: 1, nested: { beta: 2 } }` —— **不该进**。嵌套对象是结论的**结构**，
  //   `nested · 对象 · 1 个字段` 等于把 `beta: 2` 藏起来，而它就是全部内容。
  //   键值树能直接展开看到。两者的字段数完全一样，靠数量比区分不了，只能看类型。
  const hasNestedObject = entries.some(
    ([, item]) => item !== null && typeof item === 'object' && !Array.isArray(item),
  );
  if (hasNestedObject) return null;
  // **数组也不能占多数**。`{ a: 1, b: [1], c: [2], d: [3] }` 是 1 标量 + 3 数组，
  // 进 fields 会渲染成三行「数组 · 1 项」——比键值树更差：数组内容全藏起来，
  // 只剩计数。fields 的价值在于「标量一眼可读」，一旦容器占多数，这份结论的
  // 主体就成了那些容器，应该交回键值树让用户展开来看。
  const arrayCount = entries.filter(([, item]) => Array.isArray(item)).length;
  if (arrayCount > entries.length - arrayCount) return null;
  // 纯容器对象（0 个标量）同样交回键值树：每行都只是「数组 · N 项」，没有可读的值。
  if (!entries.some(([, item]) => item === null || typeof item !== 'object')) return null;

  return entries.map(([key, item]) => {
    const fieldKey = clip(key, MAX_KEY_CHARS);
    if (isContentValue(item)) {
      return {
        key: fieldKey,
        kind: 'content' as const,
        fullText: item,
        ...summarizeContent(item),
      };
    }
    // 只有数组会走到这里（嵌套对象在上面被整份拒收）。
    if (Array.isArray(item)) {
      return {
        key: fieldKey,
        kind: 'grouped' as const,
        // 不铺内容：逐条内容该看「原始 JSON」。这里只回答「有多少条」。
        value: `数组 · ${item.length} 项`,
        itemCount: item.length,
      };
    }
    return {
      key: fieldKey,
      kind: 'text' as const,
      value: clip(formatScalar(item), MAX_CELL_CHARS),
    };
  });
}
