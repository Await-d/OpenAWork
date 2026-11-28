/**
 * 优化候选正文的分块解析（纯函数，不含 JSX）。
 *
 * 网关的 `PromptOptimizerImpl` 按元提示词要求输出 **LangGPT 结构**的候选正文：
 *
 * ```
 * ## Role
 * 你是一名后端工程师
 *
 * ## Constraints
 * - 必须使用参数化查询
 * - 禁止拼接 SQL
 * ```
 *
 * 原先这块被 `white-space: pre-wrap` 原样铺出来，用户看到的就是带 `##` 号的纯文本 ——
 * 结构信息全丢，且在窄面板里挤成一坨。这里把「块级结构」抽出来，交给渲染层做层级
 * （小节标题 / 列表 / 段落），**不做 inline markdown**：提示词里的 `**`、`EXPLAIN`、
 * 路径都不是给人读的装饰，误伤比不处理更糟。
 *
 * 只认三种可预测的形态：ATX 标题（`#`…`######`）、整行加粗（`**Role**`）、列表标记
 * （`-` / `*` / `•` / `1.`）。其余一律当段落原文保留。
 */

/** 候选正文的一个块。 */
export type PromptSection =
  | { kind: 'heading'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'paragraph'; text: string };

/** ATX 标题：`## Role` / `# Role`（`###` 及以上同待遇，面板里不再分级）。 */
const HEADING_PATTERN = /^#{1,6}\s+(.+)$/;

/**
 * 整行加粗当标题：`**Role**` / `**Role：**`。
 *
 * 不少模型不写 `##`，而是用「整行加粗」当节标题——这种行如果当段落处理，
 * 它会和紧跟的正文同色同号，层级就消失了。
 */
const BOLD_HEADING_PATTERN = /^\*\*([^*]+)\*\*[:：]?$/;

/** 无序列表：`- x` / `* x` / `• x`。 */
const BULLET_PATTERN = /^[-*•]\s+(.+)$/;

/** 有序列表：`1. x` / `1) x`。 */
const ORDERED_PATTERN = /^\d+[.)]\s+(.+)$/;

/**
 * 把候选正文切成块。
 *
 * 连续的同类型列表项合并成一个 `list`；空行强制断块（提示词里空行就是分段意图）。
 */
export function parsePromptSections(raw: string): PromptSection[] {
  const sections: PromptSection[] = [];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return sections;
  }

  let paragraphLines: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    sections.push({ kind: 'paragraph', text: paragraphLines.join('\n') });
    paragraphLines = [];
  };
  const flushList = () => {
    if (list === null) return;
    sections.push({ kind: 'list', ordered: list.ordered, items: list.items });
    list = null;
  };
  const flushPending = () => {
    flushParagraph();
    flushList();
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      flushPending();
      continue;
    }

    const heading = HEADING_PATTERN.exec(trimmed) ?? BOLD_HEADING_PATTERN.exec(trimmed);
    if (heading) {
      flushPending();
      // 末尾冒号一律剥掉：`**Role：**`（冒号在星号内）与 `**Role**：`（冒号在外）
      // 是同一件事的两种写法；标题里留着冒号会让人以为小节名被截断了。
      sections.push({
        kind: 'heading',
        text: (heading[1] ?? '').trim().replace(/[:：]+$/, ''),
      });
      continue;
    }

    const bullet = BULLET_PATTERN.exec(trimmed);
    if (bullet) {
      flushParagraph();
      if (list === null || list.ordered) {
        flushList();
        list = { ordered: false, items: [] };
      }
      list.items.push((bullet[1] ?? '').trim());
      continue;
    }

    const ordered = ORDERED_PATTERN.exec(trimmed);
    if (ordered) {
      flushParagraph();
      if (list === null || !list.ordered) {
        flushList();
        list = { ordered: true, items: [] };
      }
      list.items.push((ordered[1] ?? '').trim());
      continue;
    }

    // 普通行：先结束列表，再并入当前段落（连续行合并成一段，保留原换行）。
    flushList();
    paragraphLines.push(trimmed);
  }

  flushPending();
  return sections;
}

/**
 * 按「字符」计长度（中文一个字算一个）。
 *
 * 用 `[...text].length` 而不是 `text.length`：后者按 UTF-16 码元计数，emoji / 生僻字
 * 会被算成 2，而「原文 20 字 → 优化后 145 字」这种提示要的是人眼读到的字数。
 */
export function countPromptChars(text: string): number {
  return [...text.trim()].length;
}
