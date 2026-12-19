/**
 * 浏览器实时预览的 source map 解析器。
 *
 * 实时预览的 console / pageerror 事件携带的是 **生成后** 脚本里的调用点（CDP
 * `Runtime.CallFrame`），在 Vite / webpack dev server 下通常指向
 * `http://host:port/src/main.tsx` 或 `/assets/index-abc.js`。这些位置只有套用被服务脚本
 * 的 `//# sourceMappingURL` 才可读，因此本模块负责：
 *
 * 1. 抓取被服务的脚本，定位 inline（data: base64）或 external（相对脚本 URL 解析）
 *    形式的 source map；
 * 2. 用 Node 24 内置的 `module.SourceMap` 把 `{line, column}` 映射回原始位置；
 * 3. 只返回位置与文件名——**不下发源码全文**，理由见 `ResolvedStackFrame`。
 *
 * **零新增依赖**：只用 `node:module` 的 `SourceMap`（Node 24 提供），不引入任何第三方包。
 *
 * 坐标约定（与 CDP 对齐）：`RawStackFrame.line` / `column` 均为 **0-based**；本模块
 * 直接把该 0-based 位置喂给 `SourceMap.findEntry()`（其入参也是 0-based），并把返回的
 * `originalLine` / `originalColumn`（同样 0-based）写入 `sourceLine` / `sourceColumn`。
 * 不在此处做 1-based 转换，交由消费端按需展示。
 */

import { Buffer } from 'node:buffer';
import { SourceMap } from 'node:module';
import type { SourceMapPayload } from 'node:module';

/** 生成后脚本中的一个原始栈帧；`line` / `column` 均为 0-based（CDP 约定）。 */
export interface RawStackFrame {
  url: string;
  /** 0-based 行号，对齐 CDP `Runtime.CallFrame.lineNumber`。 */
  line: number;
  /** 0-based 列号，对齐 CDP `Runtime.CallFrame.columnNumber`。 */
  column: number;
  functionName?: string;
}

/**
 * 套用 source map 后的栈帧。
 *
 * - `line` / `column`：原始（生成后）位置，0-based，原样回传；
 * - `sourceLine` / `sourceColumn`：映射出的原始源码位置，0-based；
 * - `sourceName`：原始源码路径（map 的 `sources[i]`）；无法解析时为 `null`；
 * - `mapped`：是否真正命中了一条映射。
 *
 * **刻意不携带 `sourcesContent` 源码全文**：一条 console 事件最多 12 帧，每帧都带
 * 一份源文件就意味着单条日志可能几十 KB，而这些字节要经 CDP → 网关 → WS 全链路
 * serialize / 传输，正是「页面一打日志画面就卡」的来源。展示层只需要位置（文件名 +
 * 行列），源码按需另取。
 */
export interface ResolvedStackFrame {
  url: string;
  line: number;
  column: number;
  functionName?: string;
  sourceLine: number | null;
  sourceColumn: number | null;
  sourceName: string | null;
  mapped: boolean;
}

export interface ResolveStackFramesOptions {
  /** 测试注入用 fetch；缺省使用全局 `fetch`。 */
  fetchImpl?: typeof fetch;
  /** 只解析前 N 帧，默认 `DEFAULT_SOURCE_MAP_MAX_FRAMES`。 */
  maxFrames?: number;
  /** 单次网络抓取超时（毫秒），默认 `DEFAULT_SOURCE_MAP_TIMEOUT_MS`。 */
  timeoutMs?: number;
}

export const DEFAULT_SOURCE_MAP_MAX_FRAMES = 12;
export const DEFAULT_SOURCE_MAP_TIMEOUT_MS = 3_000;

/** 缓存的 source map 上限；超出按 LRU 淘汰最旧的一条。 */
export const SOURCE_MAP_CACHE_LIMIT = 32;

/**
 * 脚本 URL → sourceMappingURL 缓存上限。
 *
 * 旧实现无界：dev server / HMR 每次更新都会生成新的脚本 URL（如 `?t=...`），
 * 每个 key 又缓存一份完整 inline source map data URL，长时间预览会把网关内存
 * 越堆越大。现在按条数 LRU 淘汰，且超大 inline data URL 解析后不留在缓存里。
 */
export const SCRIPT_MAPPING_URL_CACHE_LIMIT = 64;

/** inline source map data URL 超过该字符数时不留在脚本映射缓存里。 */
export const SCRIPT_MAPPING_URL_INLINE_CACHE_MAX_CHARS = 256_000;

interface LoadedSourceMap {
  map: SourceMap;
  sources: string[];
}

/**
 * 脚本 URL → 其 sourceMappingURL（已解析为绝对 URL 或 inline data URL）。
 * 用 Promise 缓存以合并同 URL 的并发抓取；有界 LRU。
 */
const scriptMappingUrlCache = new Map<string, Promise<string | null>>();

/** sourceMappingURL → 构建好的 SourceMap；有界 LRU（见 `SOURCE_MAP_CACHE_LIMIT`）。 */
const sourceMapCache = new Map<string, Promise<LoadedSourceMap | null>>();

function touchLru<V>(cache: Map<string, V>, key: string, value: V): void {
  cache.delete(key);
  cache.set(key, value);
}

function trimLru<V>(cache: Map<string, V>, limit: number): void {
  while (cache.size > limit) {
    const oldest = cache.keys().next();
    if (oldest.done) {
      break;
    }
    cache.delete(oldest.value);
  }
}

/** 清空脚本 / source map 缓存（测试用）。 */
export function resetSourceMapCaches(): void {
  scriptMappingUrlCache.clear();
  sourceMapCache.clear();
}

/**
 * 把一批原始栈帧解析为源映射后的帧。
 *
 * 只处理 `http(s)` 帧（`data:` / `blob:` / `about:` / `chrome-*` / 扩展等一律跳过），
 * 且只解析前 `maxFrames` 帧。**永不抛错**：任何单帧失败都回退为 `mapped: false`。
 */
export async function resolveStackFrames(
  frames: RawStackFrame[],
  options: ResolveStackFramesOptions = {},
): Promise<ResolvedStackFrame[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxFrames = normalizePositiveInt(options.maxFrames, DEFAULT_SOURCE_MAP_MAX_FRAMES);
  const timeoutMs = normalizePositiveInt(options.timeoutMs, DEFAULT_SOURCE_MAP_TIMEOUT_MS);

  const limited = frames.slice(0, maxFrames);
  return await Promise.all(limited.map((frame) => resolveFrame(frame, fetchImpl, timeoutMs)));
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function buildBaseFrame(frame: RawStackFrame): ResolvedStackFrame {
  return {
    url: frame.url,
    line: frame.line,
    column: frame.column,
    ...(frame.functionName !== undefined ? { functionName: frame.functionName } : {}),
    sourceLine: null,
    sourceColumn: null,
    sourceName: null,
    mapped: false,
  };
}

function isResolvableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

async function resolveFrame(
  frame: RawStackFrame,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ResolvedStackFrame> {
  const base = buildBaseFrame(frame);
  if (!isResolvableUrl(frame.url)) {
    return base;
  }

  try {
    const mapUrl = await loadScriptMappingUrl(frame.url, fetchImpl, timeoutMs);
    if (mapUrl === null) {
      return base;
    }

    const loaded = await loadSourceMap(mapUrl, fetchImpl, timeoutMs);
    if (loaded === null) {
      return base;
    }

    // findEntry 入参为 0-based；命中失败返回空对象。
    const entry = loaded.map.findEntry(frame.line, frame.column);
    if (!('originalSource' in entry)) {
      return base;
    }

    return {
      ...base,
      sourceLine: entry.originalLine,
      sourceColumn: entry.originalColumn,
      sourceName: entry.originalSource.length > 0 ? entry.originalSource : null,
      mapped: true,
    };
  } catch {
    return base;
  }
}

function loadScriptMappingUrl(
  scriptUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | null> {
  const cached = scriptMappingUrlCache.get(scriptUrl);
  if (cached) {
    touchLru(scriptMappingUrlCache, scriptUrl, cached);
    return cached;
  }

  const pending = (async (): Promise<string | null> => {
    const source = await fetchText(scriptUrl, fetchImpl, timeoutMs);
    if (source === null) {
      return null;
    }

    const mappingUrl = findSourceMappingUrl(source);
    if (mappingUrl === null) {
      return null;
    }
    if (mappingUrl.startsWith('data:')) {
      return mappingUrl;
    }

    try {
      // 外部 map 路径相对脚本 URL 解析。
      return new URL(mappingUrl, scriptUrl).toString();
    } catch {
      return null;
    }
  })();

  scriptMappingUrlCache.set(scriptUrl, pending);
  trimLru(scriptMappingUrlCache, SCRIPT_MAPPING_URL_CACHE_LIMIT);
  // 超大 inline data URL 只在本次解析里复用：解析完成后从缓存移除，避免
  // 每个 HMR 版本各留一份完整 map 文本；外部 map URL 很短，正常缓存。
  void pending.then((value) => {
    if (
      value !== null &&
      value.startsWith('data:') &&
      value.length > SCRIPT_MAPPING_URL_INLINE_CACHE_MAX_CHARS &&
      scriptMappingUrlCache.get(scriptUrl) === pending
    ) {
      scriptMappingUrlCache.delete(scriptUrl);
    }
  });
  return pending;
}

function loadSourceMap(
  mapUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<LoadedSourceMap | null> {
  const cached = sourceMapCache.get(mapUrl);
  if (cached) {
    touchLru(sourceMapCache, mapUrl, cached);
    return cached;
  }

  const pending = (async (): Promise<LoadedSourceMap | null> => {
    const raw = mapUrl.startsWith('data:')
      ? decodeInlineSourceMap(mapUrl)
      : await fetchText(mapUrl, fetchImpl, timeoutMs);
    if (raw === null) {
      return null;
    }
    return buildSourceMap(raw);
  })();

  sourceMapCache.set(mapUrl, pending);
  trimLru(sourceMapCache, SOURCE_MAP_CACHE_LIMIT);
  return pending;
}

const SOURCE_MAPPING_URL_PATTERN = /[#@]\s*sourceMappingURL=([^\s'"]+)/;

function findSourceMappingUrl(source: string): string | null {
  const match = SOURCE_MAPPING_URL_PATTERN.exec(source);
  const url = match?.[1];
  if (url === undefined) {
    return null;
  }
  // `/*# sourceMappingURL=x.map */` 形式下最后一个 token 可能带上 `*/` 的 `*`。
  return url.replace(/\*+$/, '');
}

function decodeInlineSourceMap(dataUrl: string): string | null {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    return null;
  }
  const metadata = dataUrl.slice(0, commaIndex);
  const payload = dataUrl.slice(commaIndex + 1);
  try {
    if (metadata.includes('base64')) {
      return Buffer.from(payload, 'base64').toString('utf8');
    }
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

function buildSourceMap(raw: string): LoadedSourceMap | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const mappings = record['mappings'];
  const sourcesRaw = record['sources'];
  if (typeof mappings !== 'string' || !Array.isArray(sourcesRaw)) {
    return null;
  }

  const sources = sourcesRaw.map((entry) => (typeof entry === 'string' ? entry : ''));
  const contentRaw = record['sourcesContent'];
  const sourcesContent = Array.isArray(contentRaw)
    ? contentRaw.map((entry) => (typeof entry === 'string' ? entry : null))
    : [];
  const namesRaw = record['names'];

  const payload: SourceMapPayload = {
    version: typeof record['version'] === 'number' ? record['version'] : 3,
    file: typeof record['file'] === 'string' ? record['file'] : '',
    sourceRoot: typeof record['sourceRoot'] === 'string' ? record['sourceRoot'] : '',
    sources,
    sourcesContent: sourcesContent.map((entry) => entry ?? ''),
    names: Array.isArray(namesRaw)
      ? namesRaw.map((entry) => (typeof entry === 'string' ? entry : ''))
      : [],
    mappings,
  };

  try {
    // `sources` 之外不保留任何副本：源码全文只留在 `SourceMap` 实例内部（缓存上限 32 条），
    // 不再被逐帧拷进事件对象和 WS 载荷。
    return { map: new SourceMap(payload), sources };
  } catch {
    return null;
  }
}

async function fetchText(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return null;
  }
  if (!response.ok) {
    return null;
  }
  try {
    return await response.text();
  } catch {
    return null;
  }
}
