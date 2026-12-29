import { collectComposerMentionHighlightRanges } from './composer-mention-highlights.js';
import { collectComposerSlashHighlightRanges } from './composer-slash-tokens.js';

export type ComposerHighlightKind = 'slash' | 'mention';

export interface ComposerHighlightSegment {
  text: string;
  /** `null` 表示普通文本；`slash` / `mention` 对应两种高亮样式。 */
  kind: ComposerHighlightKind | null;
}

export interface SplitComposerHighlightSegmentsInput {
  text: string;
  slashTokens: readonly string[];
  slashActiveRange?: { start: number; end: number } | null;
  mentionActiveRange?: { start: number; end: number } | null;
}

/**
 * 把输入文本按「斜杠 token 高亮 + @ 引用 token 高亮」统一切成片段，供 textarea
 * 背后的高亮层渲染。两类区间都来自空白分隔的 token，互不重叠；万一因活动菜单
 * 区间出现重叠，保留先出现的 kind 并合并到最大 end，避免片段错位。
 */
export function splitComposerHighlightSegments(
  input: SplitComposerHighlightSegmentsInput,
): ComposerHighlightSegment[] {
  const { text, slashTokens, slashActiveRange = null, mentionActiveRange = null } = input;
  const ranges: Array<{ start: number; end: number; kind: ComposerHighlightKind }> = [
    ...collectComposerSlashHighlightRanges(text, slashTokens, slashActiveRange).map((range) => ({
      ...range,
      kind: 'slash' as const,
    })),
    ...collectComposerMentionHighlightRanges(text, mentionActiveRange).map((range) => ({
      ...range,
      kind: 'mention' as const,
    })),
  ];
  if (ranges.length === 0) {
    return text.length > 0 ? [{ text, kind: null }] : [];
  }

  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: Array<{ start: number; end: number; kind: ComposerHighlightKind }> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start < last.end) {
      if (range.end > last.end) {
        last.end = range.end;
      }
      continue;
    }
    merged.push({ ...range });
  }

  const segments: ComposerHighlightSegment[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) {
      segments.push({ text: text.slice(cursor, range.start), kind: null });
    }
    segments.push({ text: text.slice(range.start, range.end), kind: range.kind });
    cursor = range.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), kind: null });
  }
  return segments;
}
