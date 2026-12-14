/**
 * blame 栏 — 纯逻辑
 * ─────────────────
 *
 * 把「可见区间 + 已拿到的 blame 行」算成「每一行该显示什么」。全部是纯函数，
 * 因为这部分最容易出错（区间错位、连续行合并、未提交行），而它一旦错就是
 * 「作者名标到了别人的代码上」——比不显示更糟。
 *
 * 三条刻意的取舍：
 *
 *  1. **连续同一提交 + 同一作者的行合并显示**。逐行重复「张三」在视觉上是一堵墙，
 *     VS Code 的 git lens 也是合并的。合并的判据是 **commit hash 相同**，不是作者名
 *     相同——同一个人两次提交是两段，必须断开。
 *  2. **未提交行不合并**。它们的 hash 是全零（同一个值），按 hash 合并会把整片未提交
 *     改动并成一条，看起来像「一大段都是同一次提交」。
 *  3. **可见区间两侧各留一屏的余量**。滚动时贴着边缘的行会立刻需要数据；只取严格可见
 *     区间会让每次滚动都触发一次请求。余量按「一屏行数」算，不是固定行数——大字号下
 *     一屏只有 20 行，固定留 200 行等于白拉。
 */

import type { GitBlameLineView } from '@openAwork/web-client';

/** 一次 blame 请求的最大行数，与网关 `MAX_BLAME_LINES` 对齐。 */
export const BLAME_MAX_LINES = 400;

export interface BlameVisibleRange {
  /** 1 基，含。 */
  readonly start: number;
  /** 1 基，含。 */
  readonly end: number;
}

/**
 * 由可见行区间推算要请求的区间。
 *
 * - 两侧各扩 `lineCount`（一屏）作为预取余量；
 * - 夹到 `[1, totalLines]`；
 * - 超过 `BLAME_MAX_LINES` 时**以可见区间的中点为中心**截取，而不是从 start 截
 *   ——否则用户滚到文件末尾时拿到的全是上方预取，可见行反而缺数据。
 */
export function computeBlameRequestRange(
  visible: BlameVisibleRange,
  totalLines: number,
  lineCount: number,
): BlameVisibleRange | null {
  if (totalLines <= 0) return null;
  const start = Math.max(1, visible.start - lineCount);
  const end = Math.min(totalLines, visible.end + lineCount);
  if (end < start) return null;
  const span = end - start + 1;
  if (span <= BLAME_MAX_LINES) return { start, end };

  // **可见区必须完整落在结果里**，这是这条函数唯一的硬约束。
  // 居中截取在可见区跨度本身接近上限时会把边缘切掉（实测：可见 11 行、上限
  // 400 时，居中后可见区尾部被挤出），于是用户正看着的行反而没有 blame。
  // 所以先把可见区夹进文件范围，再用剩余额度向两侧补。
  const visStart = Math.min(Math.max(1, visible.start), totalLines);
  const visEnd = Math.min(Math.max(visStart, visible.end), totalLines);
  const visSpan = visEnd - visStart + 1;
  if (visSpan >= BLAME_MAX_LINES) {
    // 可见区本身就超上限（超长屏 / 极高缩放）：只能以可见区为准，截到上限。
    return { end: visStart + BLAME_MAX_LINES - 1, start: visStart };
  }

  const budget = BLAME_MAX_LINES - visSpan;
  const before = Math.min(visStart - 1, Math.floor(budget / 2));
  const after = Math.min(totalLines - visEnd, budget - before);
  // 一侧不够时把余额全部给另一侧（例如滚到文件头 / 尾）。
  const extraBefore = Math.min(visStart - 1 - before, budget - before - after);
  return { end: visEnd + after, start: visStart - before - extraBefore };
}

/** 已覆盖的行区间集合；用「合并区间」表示，避免逐行 Set 在长文件上膨胀。 */
export type BlameCoverage = readonly BlameVisibleRange[];

export function isRangeCovered(coverage: BlameCoverage, range: BlameVisibleRange): boolean {
  return coverage.some((item) => item.start <= range.start && item.end >= range.end);
}

/**
 * 把新区间并入已覆盖集合（相邻或重叠即合并）。
 *
 * 只有「已覆盖」才跳过请求；只是部分重叠仍要请求，因为缺口部分还没有数据。
 */
export function mergeCoverage(coverage: BlameCoverage, range: BlameVisibleRange): BlameCoverage {
  const merged: BlameVisibleRange[] = [];
  const sorted = [...coverage, range].sort((left, right) => left.start - right.start);
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && item.start <= last.end + 1) {
      merged[merged.length - 1] = {
        start: last.start,
        end: Math.max(last.end, item.end),
      };
      continue;
    }
    merged.push(item);
  }
  return merged;
}

/** 一行 blame 在侧栏里的展示片段。 */
export interface BlameAnnotation {
  readonly line: number;
  /** 作者缩写（中文 2 字 / 其它 8 字符），未提交行是「未提交」。 */
  readonly author: string;
  /** 相对时间短文案，如 `3 天前`。 */
  readonly when: string;
  /** 完整说明，放 tooltip。 */
  readonly title: string;
  /** 这一段的第一行才显示文字，其余行只占位（视觉上像 VS Code 的合并块）。 */
  readonly isBlockStart: boolean;
  readonly uncommitted: boolean;
}

/** 从 ISO 时间算相对时间短文案。解析失败返回空串（宁可不显示，也不显示 `NaN 天前`）。 */
export function formatRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const deltaMs = nowMs - parsed;
  // 未来时间（时钟偏差 / 时区错配）统一显示「刚刚」，不显示「-1 天前」。
  if (deltaMs <= 0) return '刚刚';
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

/** 作者缩写：中文取前 2 字、其它取前 8 字符；空名回落到短 hash。 */
export function abbreviateBlameAuthor(line: GitBlameLineView): string {
  if (line.uncommitted) return '未提交';
  const name = line.authorName.trim();
  if (name.length === 0) return line.shortCommit;
  if (/[\u4e00-\u9fff]/.test(name)) return name.slice(0, 2);
  return name.slice(0, 8);
}

/**
 * 把 blame 行算成逐行的展示片段。
 *
 * `isBlockStart` 的判据：**上一行不是同一提交**。未提交行永远 `isBlockStart = true`
 * （见文件头第 2 条）。
 */
export function buildBlameAnnotations(
  lines: readonly GitBlameLineView[],
  nowMs: number = Date.now(),
): BlameAnnotation[] {
  const annotations: BlameAnnotation[] = [];
  let previousCommit: string | null = null;
  let previousUncommitted = false;

  for (const line of lines) {
    const sameBlock =
      !line.uncommitted &&
      !previousUncommitted &&
      previousCommit === line.commit &&
      previousCommit !== null;
    const when = line.uncommitted ? '' : formatRelativeTime(line.authorDate, nowMs);
    const author = abbreviateBlameAuthor(line);
    annotations.push({
      author,
      isBlockStart: !sameBlock,
      line: line.line,
      title: line.uncommitted
        ? '这一行还没有提交'
        : [`${line.shortCommit} · ${line.authorName}`, line.authorDate, when]
            .filter((part) => part.length > 0)
            .join('\n'),
      uncommitted: line.uncommitted,
      when,
    });
    previousCommit = line.commit;
    previousUncommitted = line.uncommitted;
  }

  return annotations;
}

/**
 * 把注解按行号索引，供渲染时按可见行查表。
 *
 * 用 Map 而不是数组：blame 结果可能是「只覆盖可见区间」的片段，行号不从 1 开始。
 */
export function indexAnnotationsByLine(
  annotations: readonly BlameAnnotation[],
): ReadonlyMap<number, BlameAnnotation> {
  const map = new Map<number, BlameAnnotation>();
  for (const annotation of annotations) map.set(annotation.line, annotation);
  return map;
}
