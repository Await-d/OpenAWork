import type { InlineSegment } from './diff-types.js';

/**
 * 行内装饰合成：把「语法着色」与「词级差异」叠到同一行上。
 *
 * 为什么需要单独一层：这两个维度各自独立计算，直接二选一会互相覆盖——
 * 有词级片段就丢掉语法着色，行内高亮就退化成纯文本；反之保留着色就丢了精确差异。
 * 而「被改的那几行」恰恰是最需要同时看清「改了哪个词」和「它是什么语法结构」的地方。
 *
 * 做法是把语法 token 切成字符区间，再与词级片段求交，得到
 * `(classNames, changed)` 的复合片段。
 */

/** 语法高亮的一个 token（与 `DiffToken` 同形，独立声明以免反向依赖主组件）。 */
export interface DecorationToken {
  className?: string;
  text: string;
}

/** 最终交给渲染层的最小片段。 */
export interface LineDecoration {
  changed: boolean;
  className?: string;
  text: string;
}

function toPlainDecorations(
  text: string,
  segments: readonly InlineSegment[] | undefined,
): LineDecoration[] {
  if (segments && segments.length > 0) {
    return segments.map((segment) => ({ changed: segment.changed, text: segment.text }));
  }
  return [{ changed: false, text }];
}

/**
 * 合成一行的渲染片段。
 *
 * 三档：
 * - 没有词级片段 → 直接用语法 token（或整行纯文本）；
 * - 有片段但没有语法 token → 只用片段；
 * - 两者都有且**逐字对齐** → 求交后合并；对齐不上就退回只用片段，
 *   宁可少着色也不能让文字错位。
 *
 * 两条输入都必须与 `text` 逐字对齐（下面会校验），因为它们来自**另外的计算路径**：
 * `segments` 来自词级 diff，`highlightTokens` 来自语法高亮。任一方错配（例如相邻行
 * 的片段被传进来），按字符位置切分就会把**另一行的文字**画到当前行上——界面看起来
 * 完全正常，不报任何错，但内容已经错了。这种错误比「少一些着色」严重得多，
 * 所以宁可整体退回纯文本。
 */
export function composeLineDecorations(
  text: string,
  highlightTokens: readonly DecorationToken[] | undefined,
  segments: readonly InlineSegment[] | undefined,
): LineDecoration[] {
  // 片段先过对齐校验：不一致就当作没有片段。
  const alignedSegments =
    segments !== undefined &&
    segments.length > 0 &&
    segments.map((segment) => segment.text).join('') === text
      ? segments
      : undefined;
  const hasSegments = alignedSegments !== undefined;
  const hasTokens = highlightTokens !== undefined && highlightTokens.length > 0;

  if (!hasSegments) {
    if (!hasTokens) {
      return [{ changed: false, text }];
    }
    return highlightTokens.map((token) => ({
      changed: false,
      text: token.text,
      ...(token.className === undefined ? {} : { className: token.className }),
    }));
  }

  if (!hasTokens) {
    return toPlainDecorations(text, alignedSegments);
  }

  // 语法 token 同样要逐字一致；不一致说明两条计算路径的文本不同源，
  // 此时按字符位置求交会把文字切错，直接放弃着色。
  if (highlightTokens.map((token) => token.text).join('') !== text) {
    return toPlainDecorations(text, alignedSegments);
  }

  const decorations: LineDecoration[] = [];
  let tokenIndex = 0;
  let tokenStart = 0;
  let cursor = 0;

  for (const segment of alignedSegments) {
    const segmentEnd = cursor + segment.text.length;
    let offset = cursor;
    while (offset < segmentEnd) {
      const token = highlightTokens[tokenIndex];
      if (!token) break;
      const tokenEnd = tokenStart + token.text.length;
      if (offset >= tokenEnd) {
        tokenIndex += 1;
        tokenStart = tokenEnd;
        continue;
      }
      const take = Math.min(segmentEnd, tokenEnd) - offset;
      const piece = segment.text.slice(offset - cursor, offset - cursor + take);
      const previous = decorations[decorations.length - 1];
      if (
        previous &&
        previous.changed === segment.changed &&
        previous.className === token.className
      ) {
        previous.text += piece;
      } else {
        decorations.push({
          changed: segment.changed,
          text: piece,
          ...(token.className === undefined ? {} : { className: token.className }),
        });
      }
      offset += take;
    }
    cursor = segmentEnd;
  }

  return decorations;
}
