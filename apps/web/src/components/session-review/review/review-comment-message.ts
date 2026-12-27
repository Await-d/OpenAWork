import type { SessionReviewCommentView } from '@openAwork/web-client';

/**
 * 把未解决的审查评论合成为一条发给 agent 的用户消息。
 *
 * 只发 `open`：`resolved` 是已经处理过的结论，`stale` 仍发但显式标注
 * 「原行已变化」——静默丢掉会让用户以为意见已送达，而 agent 却不知道
 * 该按哪一版内容判断。
 */
export function buildReviewCommentMessage(comments: readonly SessionReviewCommentView[]): string {
  const openComments = comments.filter((comment) => comment.status === 'open');
  if (openComments.length === 0) {
    return '';
  }

  const byFile = new Map<string, SessionReviewCommentView[]>();
  for (const comment of openComments) {
    const list = byFile.get(comment.filePath) ?? [];
    list.push(comment);
    byFile.set(comment.filePath, list);
  }

  const lines: string[] = ['请根据以下审查意见修改代码。', ''];
  for (const filePath of [...byFile.keys()].sort((left, right) => left.localeCompare(right))) {
    const fileComments = (byFile.get(filePath) ?? []).sort(
      (left, right) =>
        left.lineStart - right.lineStart ||
        left.side.localeCompare(right.side) ||
        left.createdAt.localeCompare(right.createdAt),
    );
    lines.push(`文件：${filePath}`);
    for (const comment of fileComments) {
      const range =
        comment.lineEnd !== comment.lineStart
          ? `${comment.lineStart}–${comment.lineEnd}`
          : `${comment.lineStart}`;
      const sideLabel = comment.side === 'old' ? '旧侧' : '新侧';
      const staleLabel = comment.anchorStatus === 'stale' ? '，原行已变化' : '';
      lines.push(`- 第 ${range} 行（${sideLabel}${staleLabel}）`);
      const anchorText = comment.anchorText.trim();
      if (anchorText.length > 0) {
        lines.push(`  原文：${anchorText}`);
      }
      lines.push(`  意见：${comment.body.trim()}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}
