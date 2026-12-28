/**
 * 从 Markdown 原文中提取标题大纲。
 *
 * 只做行级解析：跳过 frontmatter 与围栏代码块（``` / ~~~），支持 ATX
 * （`# 标题`）与 Setext（`标题` + `===` / `---`）两种写法，标题文本会剥离
 * 常见的行内标记（链接、图片、强调、行内代码、HTML 标签）。
 *
 * 行号与 react-markdown 标题节点 `position.start.line` 对齐（1-based），
 * 供预览组件给对应标题节点挂 `data-heading-id` 并实现大纲跳转。
 */
export interface MarkdownOutlineHeading {
  /** 文档内唯一 id（按出现顺序编号，重复标题也不会冲突） */
  id: string;
  depth: 1 | 2 | 3 | 4 | 5 | 6;
  /** 去掉行内标记后的展示文本 */
  text: string;
  /** 1-based 源文件行号（ATX 标题所在行 / Setext 标题文本所在行） */
  line: number;
}

/** 去掉标题里的行内 Markdown 标记，只留可读文本。 */
function stripInlineMarkdown(value: string): string {
  let text = value;
  // 图片先于链接处理：避免 `![alt](url)` 被链接规则拆坏。
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
  text = text.replace(/`+([^`]*)`+/g, '$1');
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/\*([^*]+)\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  // 单词内部的 `_`（如 foo_bar）不是强调，只剥两端被空白 / 标点包住的下划线强调。
  text = text.replace(/(^|[\s([{])_([^_]+)_(?=[\s)\]}.,!?:;]|$)/g, '$1$2');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/<[^>]+>/g, '');
  text = text.replace(/\\([\\`*_{}\[\]()#+\-.!>])/g, '$1');
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 若文档以 YAML（`---`）/ TOML（`+++`）frontmatter 开头，返回其结束后的下一行下标。
 * 要求 frontmatter 内至少有一行像 `key: value` / `key = value`，避免把普通
 * 分隔线误判成 frontmatter 而吞掉正文。
 */
function findFrontmatterEnd(lines: string[]): number {
  const first = lines[0]?.trim();
  if (first !== '---' && first !== '+++') return 0;
  const marker = first;
  const limit = Math.min(lines.length, 80);
  for (let i = 1; i < limit; i++) {
    const candidate = lines[i]?.trim() ?? '';
    if (candidate !== marker && !(marker === '---' && candidate === '...')) continue;
    const body = lines.slice(1, i);
    const looksLikeFrontmatter = body.some((line) =>
      marker === '---'
        ? /^[A-Za-z0-9_.-]+\s*:/.test(line.trim())
        : /^[A-Za-z0-9_.-]+\s*=/.test(line.trim()),
    );
    return looksLikeFrontmatter ? i + 1 : 0;
  }
  return 0;
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT_BLOCK_MARKER = /^ {0,3}(>|[-+*]\s|\d+[.)]\s|\||<)/;

export function extractMarkdownHeadings(content: string): MarkdownOutlineHeading[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const headings: MarkdownOutlineHeading[] = [];
  let fence: { char: string; length: number } | null = null;

  for (let i = findFrontmatterEnd(lines); i < lines.length; i++) {
    const line = lines[i] ?? '';
    const fenceMatch = FENCE_LINE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '';
      if (fence === null) {
        fence = { char: marker[0] ?? '`', length: marker.length };
        continue;
      }
      const rest = fenceMatch[2] ?? '';
      if (marker[0] === fence.char && marker.length >= fence.length && rest.trim() === '') {
        fence = null;
        continue;
      }
    }
    if (fence !== null) continue;

    const atx = ATX_HEADING.exec(line);
    if (atx) {
      const depth = (atx[1]?.length ?? 1) as MarkdownOutlineHeading['depth'];
      const raw = (atx[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      const text = stripInlineMarkdown(raw);
      if (text) {
        headings.push({
          id: `md-heading-${headings.length}`,
          depth,
          text,
          line: i + 1,
        });
      }
      continue;
    }

    const next = lines[i + 1] ?? '';
    const setext = SETEXT_UNDERLINE.exec(next);
    if (
      setext &&
      line.trim() !== '' &&
      !/^( {4}|\t)/.test(line) &&
      !SETEXT_BLOCK_MARKER.test(line) &&
      !THEMATIC_BREAK.test(line)
    ) {
      const text = stripInlineMarkdown(line.trim());
      if (text) {
        headings.push({
          id: `md-heading-${headings.length}`,
          depth: setext[1]?.[0] === '=' ? 1 : 2,
          text,
          line: i + 1,
        });
        i += 1;
        continue;
      }
    }
  }

  return headings;
}
