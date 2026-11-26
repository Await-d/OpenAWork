import type { InlineSegment } from './diff-types.js';

/**
 * 行内词级差异。
 *
 * 为什么需要它：整行「红底 / 绿底」是 `diff` 的原始表达——它只告诉你「这行变了」，
 * 不告诉你「这行改了哪几个字」。一次「把单行 import 拆成多行」的改写，在整行涂色下
 * 会被读成「整行被替换」，用户得自己在两行之间做字符级比对。
 *
 * 这里在对齐过的删除行 / 新增行之间做一次 token 级最长公共子序列，把真正改写的
 * 片段标出来，未变化的前后缀保持中性——这才符合「变更摘要」而非「diff 回显」的定位。
 */

/**
 * 切分粒度：标识符 / 数字 / 空白 / 其余符号各成一类。
 *
 * 不按普通空白切分的原因：缩进变化常常是唯一差异（重新缩进、缩进层级调整），
 * 把空白并进相邻 token 会让这类改动整行标红却看不出原因。
 *
 * **符号必须逐字切分**（不加 `+`）：`);` 粘成一个 token 时，它与 `;` 不相等，
 * 于是「`f();` → `g(1 + r);`」这种改写会把行尾分号也标成改写片段——两边的 `;`
 * 明明一模一样。逐字切分后 `)` 与 `;` 各自参与 LCS，只有真正变化的符号会被标出。
 */
const TOKEN_PATTERN = /[\w$]+|\s+|[^\s\w$]/g;

/** 单行超过该长度就不做词级分析——超长行（压缩代码、超长字符串）做 LCS 得不偿失。 */
const MAX_INLINE_DIFF_CHARS = 2000;

/**
 * token 数上限（两侧各算），控制 DP 表规模。
 *
 * 符号逐字切分后 token 密度约为「每两个字符一个」，400 对应约 800 字符的单行，
 * 已远超常规代码行长度；超限只是退回整行标色，不影响正确性。
 */
const MAX_INLINE_DIFF_TOKENS = 400;

/**
 * 两侧共有 token 占比低于该值就不做词级高亮。
 *
 * 理由：两行若是「毫不相干的两句」，LCS 仍会凑出零星的相同 token（`{`、`;`、
 * 变量名的一部分），把这些零碎位置高亮出来只会制造噪声。此时整行标色更诚实。
 */
const MIN_INLINE_SIMILARITY = 0.34;

/** 按 `TOKEN_PATTERN` 切分文本，供词级差异使用。 */
export function tokenizeInline(text: string): string[] {
  return text.match(TOKEN_PATTERN) ?? [];
}

interface TokenMatch {
  afterIndex: number;
  beforeIndex: number;
}

/**
 * 计算两个 token 序列的最长公共子序列匹配对（升序）。
 *
 * 返回的匹配对用于「哪些 token 没变」，未匹配的 token 即视为改写片段。
 */
function computeTokenMatches(before: readonly string[], after: readonly string[]): TokenMatch[] {
  const beforeCount = before.length;
  const afterCount = after.length;
  const stride = afterCount + 1;
  // 从后往前填 LCS 长度表，再从头回溯——避免保存完整决策路径，内存只用一张计数表。
  const table = new Uint32Array((beforeCount + 1) * stride);
  for (let i = beforeCount - 1; i >= 0; i -= 1) {
    for (let j = afterCount - 1; j >= 0; j -= 1) {
      table[i * stride + j] =
        before[i] === after[j]
          ? (table[(i + 1) * stride + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * stride + j] ?? 0, table[i * stride + j + 1] ?? 0);
    }
  }

  const matches: TokenMatch[] = [];
  let beforeIndex = 0;
  let afterIndex = 0;
  while (beforeIndex < beforeCount && afterIndex < afterCount) {
    if (before[beforeIndex] === after[afterIndex]) {
      matches.push({ beforeIndex, afterIndex });
      beforeIndex += 1;
      afterIndex += 1;
      continue;
    }
    const skipBefore = table[(beforeIndex + 1) * stride + afterIndex] ?? 0;
    const skipAfter = table[beforeIndex * stride + afterIndex + 1] ?? 0;
    if (skipBefore >= skipAfter) {
      beforeIndex += 1;
    } else {
      afterIndex += 1;
    }
  }
  return matches;
}

/** 把 token 序列按 `changed` 标记聚合成尽量少的片段。 */
function buildSegments(
  tokens: readonly string[],
  changedFlags: readonly boolean[],
): InlineSegment[] {
  const segments: InlineSegment[] = [];
  tokens.forEach((token, index) => {
    const changed = changedFlags[index] === true;
    const previous = segments[segments.length - 1];
    if (previous && previous.changed === changed) {
      previous.text += token;
      return;
    }
    segments.push({ text: token, changed });
  });
  return segments;
}

export interface InlineDiffResult {
  after: InlineSegment[];
  before: InlineSegment[];
}

/**
 * 计算一行删除 / 一行新增之间的词级差异。
 *
 * 返回 `undefined` 表示「不适合做词级高亮」——调用方应退回整行标色。触发条件：
 * - 任一侧超过长度 / token 预算；
 * - 两侧除空白外没有差异（纯缩进变化不值得涂色）；
 * - 相似度低于阈值（两行本就不相干）。
 */
export function computeInlineDiff(
  beforeText: string,
  afterText: string,
): InlineDiffResult | undefined {
  if (beforeText === afterText) return undefined;
  if (beforeText.length > MAX_INLINE_DIFF_CHARS || afterText.length > MAX_INLINE_DIFF_CHARS) {
    return undefined;
  }

  const beforeTokens = tokenizeInline(beforeText);
  const afterTokens = tokenizeInline(afterText);
  if (beforeTokens.length === 0 || afterTokens.length === 0) return undefined;
  if (beforeTokens.length > MAX_INLINE_DIFF_TOKENS || afterTokens.length > MAX_INLINE_DIFF_TOKENS) {
    return undefined;
  }

  const matches = computeTokenMatches(beforeTokens, afterTokens);
  const matchedCharsBefore = matches.reduce(
    (total, match) => total + (beforeTokens[match.beforeIndex]?.length ?? 0),
    0,
  );
  const matchedCharsAfter = matches.reduce(
    (total, match) => total + (afterTokens[match.afterIndex]?.length ?? 0),
    0,
  );
  const denominator = Math.max(beforeText.length, afterText.length);
  if (denominator === 0) return undefined;
  const similarity = (matchedCharsBefore + matchedCharsAfter) / (denominator * 2);
  if (similarity < MIN_INLINE_SIMILARITY) return undefined;

  const beforeChanged = new Array<boolean>(beforeTokens.length).fill(true);
  const afterChanged = new Array<boolean>(afterTokens.length).fill(true);
  for (const match of matches) {
    beforeChanged[match.beforeIndex] = false;
    afterChanged[match.afterIndex] = false;
  }

  // 差异只有空白时不做高亮：`\t` 与两个空格的区别用底色表达没有意义。
  const hasMeaningfulRemoval = beforeTokens.some(
    (token, index) => beforeChanged[index] === true && token.trim().length > 0,
  );
  const hasMeaningfulAdd = afterTokens.some(
    (token, index) => afterChanged[index] === true && token.trim().length > 0,
  );
  if (!hasMeaningfulRemoval && !hasMeaningfulAdd) return undefined;

  return {
    before: buildSegments(beforeTokens, beforeChanged),
    after: buildSegments(afterTokens, afterChanged),
  };
}
