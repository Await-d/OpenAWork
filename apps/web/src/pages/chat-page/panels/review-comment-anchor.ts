import type { SessionReviewCommentView } from '@openAwork/web-client';

export interface ReviewPanelCommentTarget {
  side: 'old' | 'new';
  lineNumber: number;
  /** 被评论行的原始文本（不含行号 / ± 标记）。 */
  text: string;
}

/**
 * 行内容指纹（FNV-1a 64 位，两个 32 位种子）。
 *
 * 只用于「diff 漂移后把评论重新锚回同一行」，不是安全用途——因此刻意不依赖
 * `crypto.subtle`：它只在安全上下文（HTTPS / localhost）存在，经内网 http 访问时
 * 为 undefined，会让评论功能在部署环境里静默失效。
 *
 * **刻意不把行号算进指纹**：行号会随 diff 漂移，算进去会让「同一行内容上移/下移」
 * 被误判成 stale；行号只作为「优先从原位置开始找」的提示。
 */
export function computeReviewCommentAnchorHash(
  input: Pick<ReviewPanelCommentTarget, 'side' | 'text'>,
): string {
  const payload = `${input.side}:${input.text}`;
  const first = fnv1a32(payload, 0x811c9dc5);
  const second = fnv1a32(payload, 0x9e3779b9);
  return `${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`;
}

function fnv1a32(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

const REANCHOR_SEARCH_RADIUS = 80;

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/\r?\n/);
}

function findMatchingLine(
  lines: readonly string[],
  expectedHash: string,
  side: 'old' | 'new',
  center: number,
  radius: number,
): number | null {
  const start = Math.max(0, center - radius);
  const end = Math.min(lines.length - 1, center + radius);
  for (let index = start; index <= end; index += 1) {
    if (index === center) {
      continue;
    }
    const hash = computeReviewCommentAnchorHash({ side, text: lines[index] ?? '' });
    if (hash === expectedHash) {
      return index;
    }
  }
  return null;
}

/**
 * 按当前 diff 重新锚定评论。
 *
 * 先看原行号是否仍匹配；不匹配则在附近 ±80 行找同一内容，再退到整文件查找。
 * 找不到就标 `stale`——绝不把评论硬挂在原行号上，否则用户会以为「这一行有人
 * 评论过」，而实际内容已经换成了别的代码。
 */
export function reanchorReviewComments(input: {
  afterText: string;
  beforeText: string;
  comments: readonly SessionReviewCommentView[];
  filePath: string | null;
}): SessionReviewCommentView[] {
  if (input.filePath === null) {
    return [...input.comments];
  }
  const beforeLines = splitLines(input.beforeText);
  const afterLines = splitLines(input.afterText);

  return input.comments.map((comment) => {
    if (comment.filePath !== input.filePath) {
      return comment;
    }
    const lines = comment.side === 'old' ? beforeLines : afterLines;
    if (lines.length === 0) {
      return comment.anchorStatus === 'stale' ? comment : { ...comment, anchorStatus: 'stale' };
    }

    const targetIndex = Math.max(0, Math.min(lines.length - 1, comment.lineStart - 1));
    const expectedHash = computeReviewCommentAnchorHash({
      side: comment.side,
      text: comment.anchorText,
    });
    if (
      computeReviewCommentAnchorHash({ side: comment.side, text: lines[targetIndex] ?? '' }) ===
      expectedHash
    ) {
      return comment.anchorStatus === 'ok' ? comment : { ...comment, anchorStatus: 'ok' };
    }

    const found =
      findMatchingLine(lines, expectedHash, comment.side, targetIndex, REANCHOR_SEARCH_RADIUS) ??
      findMatchingLine(lines, expectedHash, comment.side, targetIndex, lines.length);
    if (found === null) {
      return comment.anchorStatus === 'stale' ? comment : { ...comment, anchorStatus: 'stale' };
    }

    const delta = found - targetIndex;
    return {
      ...comment,
      anchorStatus: 'ok',
      lineEnd: Math.max(1, Math.min(lines.length, comment.lineEnd + delta)),
      lineStart: Math.max(1, Math.min(lines.length, comment.lineStart + delta)),
    };
  });
}

export interface ReviewCommentFileContent {
  readonly beforeText: string;
  readonly afterText: string;
}

/**
 * 跨文件重新锚定评论。
 *
 * 批量发送会带上所有未解决评论，而界面此前只按「当前选中文件」重锚定；其它文件
 * 的评论会带着创建时的 `anchorStatus` 进入消息，文件后续被修改后就会以 `ok` 的
 * 假象发送一个已经漂移的行号。这里按每条评论所属文件的当前 diff 内容统一重算；
 * 拿不到该文件 diff 内容时无法证明原行仍有效，保守标成 `stale`。
 */
export function reanchorReviewCommentsAcrossFiles(input: {
  comments: readonly SessionReviewCommentView[];
  files: ReadonlyMap<string, ReviewCommentFileContent>;
}): SessionReviewCommentView[] {
  return input.comments.map((comment) => {
    const file = input.files.get(comment.filePath);
    if (!file) {
      return comment.anchorStatus === 'stale' ? comment : { ...comment, anchorStatus: 'stale' };
    }
    return (
      reanchorReviewComments({
        afterText: file.afterText,
        beforeText: file.beforeText,
        comments: [comment],
        filePath: comment.filePath,
      })[0] ?? comment
    );
  });
}

/**
 * 当前文件的行评论计数，key 为 `${side}:${lineStart}`。
 *
 * 只统计锚点仍有效的评论：`stale` 评论在 diff 上的位置已不可信，画到某一行上
 * 会让用户以为「这一行有人评论过」，而实际原文已经变了。
 */
export function buildReviewCommentCounts(
  comments: readonly SessionReviewCommentView[],
  filePath: string | null,
): Record<string, number> {
  if (filePath === null) {
    return {};
  }
  const counts: Record<string, number> = {};
  for (const comment of comments) {
    if (comment.filePath !== filePath || comment.anchorStatus !== 'ok') {
      continue;
    }
    const key = `${comment.side}:${comment.lineStart}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
 * 某一行（区间包含该行）的有效评论，按创建时间正序。
 *
 * 与 `buildReviewCommentCounts` 同口径：只返回锚点仍有效的评论。`stale` 评论的
 * 行号已不可信，放进该行弹窗会让用户以为这一行被评论过，而实际原文已经变了。
 */
export function selectCommentsForTarget(
  comments: readonly SessionReviewCommentView[],
  filePath: string,
  target: ReviewPanelCommentTarget,
): SessionReviewCommentView[] {
  return comments
    .filter(
      (comment) =>
        comment.filePath === filePath &&
        comment.anchorStatus === 'ok' &&
        comment.side === target.side &&
        comment.lineStart <= target.lineNumber &&
        comment.lineEnd >= target.lineNumber,
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}
