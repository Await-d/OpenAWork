/**
 * 固定提问条的摘要规范化（纯函数 + 有界缓存）。
 *
 * ## 为什么不能直接把 `message.content` 塞进条里
 *
 * 1. **长内容**：条只有 34px 单行，视觉上本来就在 `text-overflow: ellipsis`。
 *    但把 5 万字的报错日志整段塞进 DOM，每个流式帧都要 diff 一次大字符串，
 *    截断宽度也要按整段算 —— 成本与"看得见的内容"完全不成比例。
 * 2. **Markdown 语法**：`content` 是模型/用户原始输入，里面可能有 ``` 围栏、
 *    `inline code`、`[链接](url)`、`#` 标题、`-` 列表。单行渲染时这些标记会
 *    原样出现在条上（`#!/bin/bash` 与 Markdown 标题无法区分，只能一律剥离）。
 * 3. **多行/连续空白**：`white-space: nowrap` 下换行会塌成空格，粘贴的代码块
 *    会变成一串"看起来随机"的空格串。
 *
 * ## 缓存为什么必要
 *
 * 宿主是在 `messages` 的 `useMemo` 里逐条调用的，而流式期间 `messages` 每帧都变
 * （assistant 在长）。user 消息的 `content` 并不会变，所以按 `id + content 引用`
 * 命中缓存可以把每帧成本从「N 条 × 全量正则」降到「N 次 Map 查找」。
 *
 * 缓存存的是 `content` 的**引用**（不拷贝），因此必须设上限：超限直接整体清空，
 * 不做 LRU（这里没有"热数据"概念，清空后下一帧重建即可，代价可控）。
 */

/**
 * 摘要字符上限。
 *
 * 取值依据：34px 条在 1280px 视口下大约能显示 90 个中文字符，140 留出余量，
 * 保证「超宽容器 + 极长提问」时仍由 CSS 省略号收尾，而不是 JS 先把句子切断。
 */
export const PINNED_QUESTION_PREVIEW_MAX_CHARS = 140;

/** `content` 规范化后为空时（纯附件 / 纯图片消息）的占位文案。 */
export const PINNED_QUESTION_EMPTY_PREVIEW = '（无文本内容）';

/** 缓存条目上限。超过即整体清空 —— 单条内容通常只有几百字节，重算一次很便宜。 */
const PREVIEW_CACHE_LIMIT = 500;

/** 围栏代码块：连同语言标识一起去掉外壳，只留正文。 */
const FENCE_RE = /```[^\n]*\n?([\s\S]*?)```/g;
/**
 * 未闭合的围栏残留（用户还在输入 / 内容被截断）。
 *
 * 连语言标识一起剥离：`​```ts\nconst a = 1` 若只删三个反引号，摘要会以「ts」开头，
 * 看起来像提问的开头就是这个单词。用 `(?=\n|$)` 限定「`​``` 之后到行尾只有一个
 * 语言标识」，避免把「`​```const a = 1`」这种同行代码整行吃掉。
 */
const STRAY_FENCE_OPEN_RE = /```[ \t]*[A-Za-z0-9+#._-]*[ \t]*(?=\n|$)/g;
/** 兜底：其余裸 `​``` 残留。 */
const STRAY_FENCE_RE = /```/g;
/** 行内代码：保留被包裹的文字。 */
const INLINE_CODE_RE = /`([^`\n]*)`/g;
/** 图片：alt 与地址都不进摘要（alt 常常是空或文件名，没有阅读价值）。 */
const IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
/** 链接：保留可读文字，丢掉地址。 */
const LINK_RE = /\[([^\]]*)\]\([^)]*\)/g;
/** 标题前缀 `#`。 */
const HEADING_RE = /^#{1,6}[ \t]+/gm;
/** 引用前缀 `>`。 */
const QUOTE_RE = /^[ \t]*>[ \t]?/gm;
/** 无序列表前缀。 */
const BULLET_RE = /^[ \t]*[-*+][ \t]+/gm;
/** 有序列表前缀。 */
const ORDERED_RE = /^[ \t]*\d+[.)][ \t]+/gm;
/**
 * 强调符。
 *
 * 刻意**不处理单个下划线**：`user_id` / `session_composer_queue` 这类标识符在
 * 项目里的提问中出现频率极高，去掉 `_` 会把它们拼成一串不可读的长词。
 */
const EMPHASIS_RE = /(\*\*|~~|\*([^*\n]+)\*)/g;
const WHITESPACE_RE = /[\s\u00a0]+/g;

interface PreviewCacheEntry {
  /** 原文引用（不拷贝），用于判断 `content` 是否还是同一条内容。 */
  source: string;
  preview: string;
}

const previewCache = new Map<string, PreviewCacheEntry>();

/**
 * 把一条提问的原始内容压成「适合单行条展示」的摘要。
 *
 * @param text 原始 `message.content`
 * @param maxChars 字符上限，默认 {@link PINNED_QUESTION_PREVIEW_MAX_CHARS}
 */
export function buildPinnedQuestionPreview(
  text: string,
  maxChars: number = PINNED_QUESTION_PREVIEW_MAX_CHARS,
): string {
  if (text.length === 0) return '';

  const flattened = text
    // 先摘围栏外壳：`​``` 与语言标识本身不该进摘要。注意块内行首的 `#` / `-`
    // 仍会被后面的行级规则当作 Markdown 处理 —— 单行摘要不区分代码与正文，
    // 这是刻意取舍（否则 `​```bash 与语言名会直接露在条上）。
    .replace(FENCE_RE, (_match, body: string) => ` ${body} `)
    .replace(STRAY_FENCE_OPEN_RE, ' ')
    .replace(STRAY_FENCE_RE, ' ')
    .replace(IMAGE_RE, ' ')
    .replace(LINK_RE, (_match, label: string) => ` ${label} `)
    .replace(INLINE_CODE_RE, (_match, code: string) => ` ${code} `)
    .replace(HEADING_RE, '')
    .replace(QUOTE_RE, '')
    .replace(BULLET_RE, '')
    .replace(ORDERED_RE, '')
    .replace(EMPHASIS_RE, (_match, _whole: string, strong: string | undefined) => strong ?? '')
    .replace(WHITESPACE_RE, ' ')
    .trim();

  if (flattened.length <= maxChars) return flattened;
  // 截断时显式补省略号：超宽容器下 CSS 不会自己补，用户会以为句子到此为止
  return `${flattened.slice(0, maxChars).trimEnd()}…`;
}

/**
 * 带缓存的摘要入口：同一 `id` 且 `content` 引用未变时直接复用。
 *
 * 宿主在流式期间每帧都会调用它，因此这里是热路径 —— 命中时只做两次 Map 操作。
 */
export function resolvePinnedQuestionPreview(
  id: string,
  content: string,
  maxChars: number = PINNED_QUESTION_PREVIEW_MAX_CHARS,
): string {
  const cached = previewCache.get(id);
  if (cached && cached.source === content) return cached.preview;

  const preview = buildPinnedQuestionPreview(content, maxChars);
  if (previewCache.size >= PREVIEW_CACHE_LIMIT) {
    previewCache.clear();
  }
  previewCache.set(id, { source: content, preview });
  return preview;
}

/** 仅测试用：清空缓存，避免用例之间互相污染。 */
export function clearPinnedQuestionPreviewCache(): void {
  previewCache.clear();
}
