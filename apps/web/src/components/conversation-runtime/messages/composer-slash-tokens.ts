import type { SlashCommandItem } from './composer.js';

/**
 * 斜杠 token 的展示与发送契约。
 *
 * 输入框里只保存、展示形如 `/git-master ` 的 token（高亮强调），发送给模型时
 * 再按 `promptText` 展开成语义指令（例如 `使用技能「git-master」：`）。这样
 * 输入体验对齐 grok-build / opencode 的「保留命令原文并突出显示」，同时不改变
 * 模型实际收到的提示词。
 */
export interface ComposerSlashTokenEntry {
  /** 规范 token：小写、以 `/` 开头、不含尾随空格。 */
  token: string;
  /** 发送时替换成的模型指令文本；缺省表示原样发送。 */
  promptText?: string;
  source: SlashCommandItem['source'];
}

export interface ComposerSlashHighlightRange {
  start: number;
  end: number;
}

export interface ComposerSlashHighlightSegment {
  text: string;
  highlighted: boolean;
}

export interface ComposerSlashTokenDeletion {
  start: number;
  end: number;
}

/** 把展示 label 归一成斜杠 token：去前导 `/`、空白折叠为 `-`，再补回单个 `/`。 */
export function toComposerSlashToken(label: string): string {
  const compact = label.trim().replace(/^\/+/, '').replace(/\s+/g, '-');
  return compact.length > 0 ? `/${compact}` : '';
}

/** 比较用规范形式：统一小写与单个前导 `/`。 */
export function normalizeComposerSlashToken(token: string): string {
  const compact = token.trim().replace(/^\/+/, '');
  return compact.length > 0 ? `/${compact}`.toLowerCase() : '';
}

function resolveItemToken(item: SlashCommandItem): string {
  if (item.token && item.token.trim().length > 0) {
    return item.token.trim();
  }
  const insert = item.insertText?.trim() ?? '';
  if (insert.startsWith('/')) {
    const [first] = insert.split(/\s+/, 1);
    if (first) return first;
  }
  const label = item.label.trim();
  if (label.startsWith('/')) {
    return label;
  }
  return item.source === 'command' || item.source === 'quick' ? toComposerSlashToken(label) : '';
}

/**
 * 把斜杠条目列表收成 token 表（同 token 保留先出现者，与菜单去重顺序一致）。
 * 没有 `promptText` 的条目（服务端命令 / 快捷动作）也保留，用于输入框高亮。
 */
export function buildComposerSlashTokenEntries(
  items: readonly SlashCommandItem[],
): ComposerSlashTokenEntry[] {
  const seen = new Set<string>();
  const entries: ComposerSlashTokenEntry[] = [];
  for (const item of items) {
    const token = normalizeComposerSlashToken(resolveItemToken(item));
    if (token.length <= 1 || seen.has(token)) {
      continue;
    }
    seen.add(token);
    const promptText = item.promptText?.trim();
    entries.push({
      token,
      ...(promptText ? { promptText } : {}),
      source: item.source,
    });
  }
  return entries;
}

function isWhitespaceChar(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

/**
 * 发送前展开：把空白分隔的、命中 token 表的 `/token` 替换成 `promptText`。
 * 命中后吞掉紧跟的一个半角空格，让 `使用技能「x」：需求` 自然衔接；
 * 未命中的 token 原样保留，不干扰普通文本或服务端命令。
 */
export function expandComposerSlashTokens(
  text: string,
  entries: readonly ComposerSlashTokenEntry[],
): string {
  if (text.length === 0 || entries.length === 0) {
    return text;
  }
  const promptByToken = new Map<string, string>();
  for (const entry of entries) {
    if (entry.promptText) {
      promptByToken.set(entry.token, entry.promptText);
    }
  }
  if (promptByToken.size === 0) {
    return text;
  }

  let result = '';
  let cursor = 0;
  let replaced = false;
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
    const promptText = rawToken.startsWith('/')
      ? promptByToken.get(normalizeComposerSlashToken(rawToken))
      : undefined;
    if (promptText) {
      result += text.slice(cursor, start) + promptText;
      replaced = true;
      cursor = end;
      if (text[end] === ' ') {
        cursor = end + 1;
      }
    }
    index = end;
  }
  if (!replaced) {
    return text;
  }
  return result + text.slice(cursor);
}

/** 找出输入框中应高亮的 token 区间：已识别的完整 token + 当前 `/` 菜单正在输入的 token。 */
export function collectComposerSlashHighlightRanges(
  text: string,
  tokens: readonly string[],
  activeRange?: { start: number; end: number } | null,
): ComposerSlashHighlightRange[] {
  const ranges: ComposerSlashHighlightRange[] = [];
  const tokenSet = new Set<string>();
  for (const token of tokens) {
    const normalized = normalizeComposerSlashToken(token);
    if (normalized.length > 1) {
      tokenSet.add(normalized);
    }
  }

  if (tokenSet.size > 0) {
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
      if (rawToken.startsWith('/') && tokenSet.has(normalizeComposerSlashToken(rawToken))) {
        ranges.push({ start, end });
      }
      index = end;
    }
  }

  if (activeRange) {
    const start = Math.max(0, activeRange.start);
    const end = Math.min(text.length, activeRange.end);
    if (start < end && text.slice(start, end).startsWith('/')) {
      ranges.push({ start, end });
    }
  }

  if (ranges.length <= 1) {
    return ranges;
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: ComposerSlashHighlightRange[] = [];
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

/**
 * 计算 Backspace / Delete 在斜杠 token 上的整体删除区间。
 *
 * - 仅处理已识别的完整 token（与高亮同一份 token 表），不处理菜单输入中的半截 token；
 * - 选区非折叠时返回 `null`，交回浏览器原生删除；
 * - 删除 token 时一并吞掉它后面紧跟的一个半角空格，避免删完残留孤立空格。
 */
export function resolveComposerSlashTokenDeletion(
  text: string,
  tokens: readonly string[],
  options: {
    key: 'Backspace' | 'Delete';
    selectionStart: number;
    selectionEnd: number;
  },
): ComposerSlashTokenDeletion | null {
  if (options.selectionStart !== options.selectionEnd) {
    return null;
  }
  const caret = options.selectionStart;
  const ranges = collectComposerSlashHighlightRanges(text, tokens, null);
  for (const range of ranges) {
    const deleteEnd = text[range.end] === ' ' ? range.end + 1 : range.end;
    if (options.key === 'Backspace') {
      const caretAfterTrailingSpace = text[range.end] === ' ' && caret === range.end + 1;
      if ((caret > range.start && caret <= range.end) || caretAfterTrailingSpace) {
        return { start: range.start, end: deleteEnd };
      }
      continue;
    }
    if (caret >= range.start && caret < range.end) {
      return { start: range.start, end: deleteEnd };
    }
  }
  return null;
}

/** 把输入文本按高亮区间切成普通 / 高亮片段，供 textarea 背后的高亮层渲染。 */
export function splitComposerSlashHighlightSegments(
  text: string,
  tokens: readonly string[],
  activeRange?: { start: number; end: number } | null,
): ComposerSlashHighlightSegment[] {
  const ranges = collectComposerSlashHighlightRanges(text, tokens, activeRange);
  if (ranges.length === 0) {
    return text.length > 0 ? [{ text, highlighted: false }] : [];
  }
  const segments: ComposerSlashHighlightSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      segments.push({ text: text.slice(cursor, range.start), highlighted: false });
    }
    segments.push({ text: text.slice(range.start, range.end), highlighted: true });
    cursor = range.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false });
  }
  return segments;
}
