/**
 * 浏览器 → 对话引用的纯格式化层与远端文本读取。
 *
 * 三条入口共用同一套格式：标签页链接、页面正文、页面选中内容。
 * 终端引用已有 `terminal-reference.ts`，浏览器侧独立成模块是为了不把
 * 终端专用语义（terminal_id / bash_output）带进浏览器。
 */

import type { BrowserLiveEnvelope, BrowserLivePageExtractPayload } from '@openAwork/shared';
import { deriveTabTitle } from './browser-storage.js';
import { isStartPageUrl } from './browser-start-page.js';
import type { BrowserLiveSession } from './hooks/use-browser-live-session.js';

export const BROWSER_REFERENCE_MAX_CHARS = 8_000;
export const BROWSER_REFERENCE_MAX_LINES = 200;
const BROWSER_REFERENCE_TITLE_MAX_CHARS = 80;
const BROWSER_PAGE_EXTRACT_TIMEOUT_MS = 5_000;

export interface BrowserReferenceLimits {
  maxChars: number;
  maxLines: number;
}

export const DEFAULT_BROWSER_REFERENCE_LIMITS: BrowserReferenceLimits = {
  maxChars: BROWSER_REFERENCE_MAX_CHARS,
  maxLines: BROWSER_REFERENCE_MAX_LINES,
};

export interface BrowserReferenceContent {
  text: string;
  truncated: boolean;
}

export type BrowserReferenceScope = 'selection' | 'page';

export interface BrowserReferenceTab {
  url: string;
  title?: string;
}

export interface FormatBrowserContentReferenceInput {
  tab: BrowserReferenceTab;
  scope: BrowserReferenceScope;
  content: string;
  truncated?: boolean;
}

function normalizeLines(raw: string): string[] {
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .split('\n');
  while (lines.length > 0 && (lines[0] ?? '').trim() === '') lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop();
  return lines;
}

function normalizeTitlePart(value: string | undefined): string {
  const singleLine = (value ?? '').replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return '';
  if (singleLine.length <= BROWSER_REFERENCE_TITLE_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, BROWSER_REFERENCE_TITLE_MAX_CHARS - 1)}…`;
}

export function resolveBrowserReferenceTitle(tab: BrowserReferenceTab): string {
  const url = tab.url.trim();
  return (
    normalizeTitlePart(tab.title) ||
    normalizeTitlePart(url ? deriveTabTitle(url) : '') ||
    normalizeTitlePart(url) ||
    '页面'
  );
}

/**
 * 浏览器引用块按头部保留（页面开头 / 选区起点通常是用户要引用的内容），
 * 超长时截断并标记；不截取尾部广告 / 页脚。
 */
export function capBrowserReferenceText(
  raw: string,
  limits: BrowserReferenceLimits = DEFAULT_BROWSER_REFERENCE_LIMITS,
): BrowserReferenceContent | null {
  if (limits.maxChars <= 0 || limits.maxLines <= 0) return null;
  const lines = normalizeLines(raw);
  if (lines.length === 0) return null;

  let truncated = false;
  let kept = lines;
  if (kept.length > limits.maxLines) {
    kept = kept.slice(0, limits.maxLines);
    truncated = true;
  }
  let text = kept.join('\n');
  if (text.length > limits.maxChars) {
    text = text.slice(0, limits.maxChars);
    truncated = true;
  }
  return { text, truncated };
}

/**
 * 标签页引用沿用既有「发送到对话」的期望格式 `[title](url)`；
 * 新标签页（about:blank / 空地址）没有可引用的页面，返回空串。
 */
export function formatBrowserTabReference(tab: BrowserReferenceTab): string {
  const url = tab.url.replace(/\s+/g, ' ').trim();
  if (url.length === 0 || isStartPageUrl(url)) return '';
  const title = resolveBrowserReferenceTitle({ ...tab, url }).replace(/[[\]\\]/g, '\\$&');
  return `[${title}](${url})`;
}

function chooseFence(content: string): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

export function formatBrowserContentReference(input: FormatBrowserContentReferenceInput): string {
  const lines = normalizeLines(input.content);
  if (lines.length === 0) return '';
  const content = lines.join('\n');
  const fence = chooseFence(content);
  const title = resolveBrowserReferenceTitle(input.tab);
  const scopeLabel = input.scope === 'selection' ? '选中内容' : '页面内容';
  const suffix = input.truncated ? ' · 已截断' : '';
  const parts: string[] = [`浏览器引用（${title} · ${scopeLabel}${suffix}）`];
  const url = input.tab.url.replace(/\s+/g, ' ').trim();
  if (url.length > 0) parts.push(`页面：${url}`);
  parts.push(`${fence}text\n${content}\n${fence}`);
  return parts.join('\n');
}

/**
 * 通过 `/browser-live` 请求远端页面文本。单次请求独立订阅、带超时，
 * 不共享全局 pending 状态：多个调用方各自等待自己的回包。
 */
export function requestLivePageExtract(
  session: Pick<BrowserLiveSession, 'send' | 'subscribe'>,
  scope: BrowserReferenceScope,
  timeoutMs: number = BROWSER_PAGE_EXTRACT_TIMEOUT_MS,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;

    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      unsubscribe?.();
      resolve(value);
    };

    timer = setTimeout(() => finish(null), timeoutMs);
    unsubscribe = session.subscribe((envelope: BrowserLiveEnvelope) => {
      if (envelope.ch !== 'pageExtract') return;
      const payload = envelope.payload as Partial<BrowserLivePageExtractPayload> | null;
      if (!payload || payload.scope !== scope || typeof payload.text !== 'string') return;
      finish(payload.text);
    });
    session.send({ ch: 'control', action: 'page.extract', scope });
  });
}

/**
 * 读取同源 iframe 的选中文本 / 主体文本；跨域或未挂载时返回 null（而不是空串），
 * 让调用方能区分「不可读」与「读到了但页面没内容」。
 */
export function readIframeReferenceText(
  iframe: HTMLIFrameElement | null,
  scope: BrowserReferenceScope,
): string | null {
  if (!iframe) return null;
  try {
    const win = iframe.contentWindow;
    const doc = iframe.contentDocument ?? win?.document ?? null;
    if (!win || !doc) return null;
    if (scope === 'selection') {
      return win.getSelection()?.toString() ?? '';
    }
    return doc.body?.innerText ?? doc.body?.textContent ?? doc.documentElement?.textContent ?? '';
  } catch {
    return null;
  }
}
