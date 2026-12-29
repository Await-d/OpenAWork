/**
 * `@` 引用 token 的高亮区间计算（与 `/` 斜杠 token 高亮对齐）。
 *
 * 输入框里识别「空白边界后的 `@xxx`」：`@路径`、`@Bot`、`@ssh:配置名`
 * 以及正在输入中的 `@` 菜单片段都会被高亮；邮箱（`a@b.com`）等 `@` 前不是
 * 空白边界的片段不处理。`@ssh:` 引用后紧跟的 `(user@host:port)` 端点一并
 * 高亮，让整条 SSH 引用作为一个整体呈现。
 */

export interface ComposerMentionHighlightRange {
  start: number;
  end: number;
}

const SSH_ENDPOINT_SUFFIX_PATTERN = /^ \([^)]*\)/;

function isWhitespaceChar(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

/** 找出输入框中应高亮的 `@` 引用区间 + 当前 `@` 菜单正在输入的半截 token。 */
export function collectComposerMentionHighlightRanges(
  text: string,
  activeRange?: { start: number; end: number } | null,
): ComposerMentionHighlightRange[] {
  const ranges: ComposerMentionHighlightRange[] = [];

  let index = 0;
  while (index < text.length) {
    let start = index;
    while (start < text.length && isWhitespaceChar(text[start])) {
      start += 1;
    }
    if (start >= text.length) {
      break;
    }
    let end = start;
    while (end < text.length && !isWhitespaceChar(text[end])) {
      end += 1;
    }
    const rawToken = text.slice(start, end);
    if (rawToken.startsWith('@') && rawToken.length > 1) {
      if (rawToken.toLowerCase().startsWith('@ssh:')) {
        const suffix = SSH_ENDPOINT_SUFFIX_PATTERN.exec(text.slice(end));
        if (suffix) {
          end += suffix[0].length;
        }
      }
      ranges.push({ start, end });
    }
    index = end;
  }

  if (activeRange) {
    const start = Math.max(0, activeRange.start);
    const end = Math.min(text.length, activeRange.end);
    if (start < end && text.slice(start, end).startsWith('@')) {
      ranges.push({ start, end });
    }
  }

  if (ranges.length <= 1) {
    return ranges;
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: ComposerMentionHighlightRange[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      if (range.end > last.end) {
        merged[merged.length - 1] = { start: last.start, end: range.end };
      }
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}
