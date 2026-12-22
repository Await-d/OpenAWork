/**
 * @bot 提及解析（261221-Bot能力加强实施方案 · P0）。
 *
 * 纯函数：从用户消息文本中提取被 @ 的 Bot，返回按出现顺序去重的 Bot id。
 * 规则：
 * - 忽略围栏代码块（```...```）、行内代码（`...`）、URL 与邮箱；
 * - 忽略被反斜杠转义的 `\@`；
 * - `@name` 大小写不敏感，同时支持 `@id`；
 * - 名称 / id 之后必须是 token 边界（后面不能紧跟 ASCII 单词字符）。
 */

/** 将匹配到的片段替换为等长空格，保留原始下标以便后续定位 @。 */
function maskMatches(source: string, pattern: RegExp): string {
  return source.replace(pattern, (match) => ' '.repeat(match.length));
}

/** 屏蔽代码块 / 行内代码 / URL / 邮箱，避免其中的 @ 被误判为提及。 */
function maskIgnoredSegments(message: string): string {
  let masked = message;
  // 围栏代码块：未闭合时屏蔽到消息结尾，避免把半截代码当正文解析。
  masked = maskMatches(masked, /```[\s\S]*?(?:```|$)/g);
  // 行内代码。
  masked = maskMatches(masked, /`[^`\n]*`/g);
  // URL（含 www. 形式）。
  masked = maskMatches(masked, /https?:\/\/[^\s<>"'`]+/gi);
  masked = maskMatches(masked, /www\.[^\s<>"'`]+/gi);
  // 邮箱地址。
  masked = maskMatches(masked, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g);
  return masked;
}

/** 判断指定位置的 `@` 是否被奇数个反斜杠转义。 */
function isEscapedAt(source: string, atIndex: number): boolean {
  let backslashes = 0;
  for (let index = atIndex - 1; index >= 0 && source[index] === '\\'; index -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

const WORD_CHAR_RE = /[A-Za-z0-9_]/;

/**
 * 解析消息中的 @bot 提及。
 *
 * @param message 用户输入文本
 * @param bots 候选 Bot 列表（通常为当前会话用户名下的 active Bot）
 * @returns 去重后的 Bot id，按首次出现顺序排列
 */
export function parseBotMentions(
  message: string,
  bots: Array<{ id: string; name: string }>,
): string[] {
  if (message.length === 0 || bots.length === 0) {
    return [];
  }
  const masked = maskIgnoredSegments(message);
  const lowerMessage = masked.toLowerCase();
  const candidates = bots
    .map((bot) => ({
      id: bot.id,
      tokens: [bot.name.trim(), bot.id.trim()].filter((token) => token.length > 0),
    }))
    .filter((candidate) => candidate.tokens.length > 0);

  const result: string[] = [];
  const seen = new Set<string>();
  let index = 0;
  while (index < masked.length) {
    if (masked[index] !== '@') {
      index += 1;
      continue;
    }
    if (isEscapedAt(masked, index)) {
      index += 1;
      continue;
    }
    // 前一个字符是 ASCII 单词字符时（如 foo@bar）不视为提及；邮箱已在上方屏蔽。
    if (index > 0 && WORD_CHAR_RE.test(masked[index - 1] ?? '')) {
      index += 1;
      continue;
    }
    const start = index + 1;
    let bestId: string | null = null;
    let bestLength = 0;
    for (const candidate of candidates) {
      for (const token of candidate.tokens) {
        const tokenLower = token.toLowerCase();
        if (!lowerMessage.startsWith(tokenLower, start)) {
          continue;
        }
        const end = start + tokenLower.length;
        const nextChar = masked[end];
        if (nextChar !== undefined && WORD_CHAR_RE.test(nextChar)) {
          continue;
        }
        // 同一位置多个候选命中时取最长 token，避免短名称截断长名称。
        if (tokenLower.length > bestLength) {
          bestLength = tokenLower.length;
          bestId = candidate.id;
        }
      }
    }
    if (bestId !== null) {
      if (!seen.has(bestId)) {
        seen.add(bestId);
        result.push(bestId);
      }
      index = start + bestLength;
      continue;
    }
    index += 1;
  }
  return result;
}
