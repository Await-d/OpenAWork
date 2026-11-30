/**
 * HTML 预览的外部资源内联。
 *
 * 预览 iframe 用 `srcDoc` 承载内容，文档基址是 `about:srcdoc`：`<script
 * src="./app.js">`、`<link rel="stylesheet" href="./a.css">`、`<img
 * src="./logo.png">` 这类相对引用一律解析不到真实文件——页面会呈现成
 * 「结构对、样式和交互全丢」。
 *
 * 这里把 HTML 里指向同工作区的相对引用逐个读成字节，再以**内联文本**或
 * `data:` URL 回填进文档，让单文件预览也能跑起来。
 *
 * ## 为什么是 data: 而不是 blob:
 *
 * 预览 iframe 的 sandbox 只给 `allow-scripts`、不给 `allow-same-origin`
 * （理由见 `sanitize-preview-html.ts`），文档处于不透明源。blob URL 绑定在
 * 创建它的源上，从不透明源里读取会被浏览器拦掉；`data:` 没有这个限制。
 *
 * ## 为什么不在网关侧做静态资源服务
 *
 * 那条路必须把凭据带进 iframe 文档（`<base href="...?token=">` 之类）。不透明
 * 源里的脚本能读到 `document.baseURI`，等于把 token 交给预览内容自己，再由它
 * 转发出去。内联方案里 data URL 不含任何凭据。
 *
 * ## 明确不覆盖的引用形态（有意为之，改了要同步改这里）
 *
 * - `<script type="module">`：说明符由模块加载器解析，`import './x.js'` 与
 *   外链 `src` 内联后语义都会变（严格模式 / defer / 解析基址），因此整条跳过；
 * - CSS 内部的 `url(...)` / `@import`：内联成 `<style>` 后其相对基址仍然是
 *   `about:srcdoc`，要彻底解决得递归重写 CSS，本次不做；
 * - 运行时拼出来的路径（脚本里 `fetch('./data.json')`）：静态改写无法覆盖。
 */

/** 一次资源读取的结果；由调用方（组件）注入，便于单测替换。 */
export interface PreviewAssetPayload {
  readonly buffer: ArrayBuffer;
  readonly contentType: string;
}

/** 读取某绝对路径文件的原始字节；不可读时抛错（内联器会记入 skipped）。 */
export type PreviewAssetReader = (absolutePath: string) => Promise<PreviewAssetPayload>;

export interface InlinePreviewResourcesOptions {
  /** 预览文件自身的绝对路径，用于解析相对引用。 */
  readonly documentPath: string;
  readonly readAsset: PreviewAssetReader;
  /**
   * 会话绑定的工作区根，用于解析**根绝对**引用（`/assets/app.css`）。
   *
   * 缺省时根绝对引用一律跳过：它们在 URL 语义里是「站点根相对」，落到文件系统
   * 根之后必然在工作区之外（网关 403）。宁可少内联一个资源，也不要发一条注定
   * 被拒的请求——那只会把 403 噪声写进网关日志。
   */
  readonly workspaceRoot?: string | null;
  /** 最多内联多少个引用，默认 24。 */
  readonly maxAssets?: number;
  /** 内联资源的总字节上限，默认 12 MiB。 */
  readonly maxTotalBytes?: number;
}

export interface InlinePreviewResourcesResult {
  /** 内联后的 HTML；任何失败都退回原文，不会丢内容。 */
  readonly html: string;
  readonly inlinedCount: number;
  /** 读不到或被策略跳过的原始 URL，便于排查「为什么没加载」。 */
  readonly skipped: readonly string[];
}

const DEFAULT_MAX_ASSETS = 24;
const DEFAULT_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
/** `String.fromCharCode(...chunk)` 的安全分片大小，避免大文件爆栈。 */
const BASE64_CHUNK_SIZE = 0x8000;

const SCRIPT_EXTENSIONS = new Set(['js', 'mjs', 'cjs']);
const STYLE_EXTENSIONS = new Set(['css']);

/**
 * 会把浏览器的渲染模式切进 quirks mode 的 doctype。
 *
 * `outerHTML` 不回吐 doctype，序列化后必须自己补回去——否则 `<table>` 的
 * 盒模型、行高与字体继承都会和源文件不一致，预览也就失去参考价值。
 */
const DOCTYPE_PATTERN = /^\s*<!doctype[^>]*>/iu;

interface AssetSlot {
  readonly element: Element;
  readonly attribute: 'src' | 'href' | 'poster';
  readonly rawUrl: string;
  readonly absolutePath: string;
  readonly kind: 'script' | 'style' | 'binary';
}

export async function inlinePreviewResources(
  html: string,
  options: InlinePreviewResourcesOptions,
): Promise<InlinePreviewResourcesResult> {
  const { documentPath, readAsset } = options;
  const maxAssets = options.maxAssets ?? DEFAULT_MAX_ASSETS;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  // 非浏览器环境（SSR / 单测未装 jsdom）没有 DOMParser：直接原样返回，
  // 预览退化成「只有内联内容」——与本次改动前的行为一致。
  if (typeof DOMParser === 'undefined') {
    return { html, inlinedCount: 0, skipped: [] };
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const slots = collectAssetSlots(doc, documentPath, options.workspaceRoot ?? null);
  if (slots.length === 0) {
    return { html, inlinedCount: 0, skipped: [] };
  }

  const skipped: string[] = [];
  // 同一路径被引用多次（例如脚本与样式都指向同一文件）时只读一次。
  const cache = new Map<string, Promise<PreviewAssetPayload | null>>();
  const read = (absolutePath: string): Promise<PreviewAssetPayload | null> => {
    const cached = cache.get(absolutePath);
    if (cached) {
      return cached;
    }
    const pending = readAsset(absolutePath).catch(() => null);
    cache.set(absolutePath, pending);
    return pending;
  };

  let inlinedCount = 0;
  let consumedBytes = 0;

  for (const slot of slots) {
    if (inlinedCount >= maxAssets) {
      skipped.push(slot.rawUrl);
      continue;
    }

    const payload = await read(slot.absolutePath);
    if (!payload) {
      skipped.push(slot.rawUrl);
      continue;
    }

    if (consumedBytes + payload.buffer.byteLength > maxTotalBytes) {
      skipped.push(slot.rawUrl);
      continue;
    }

    const applied = applyAsset(doc, slot, payload);
    if (!applied) {
      skipped.push(slot.rawUrl);
      continue;
    }

    consumedBytes += payload.buffer.byteLength;
    inlinedCount += 1;
  }

  if (inlinedCount === 0) {
    return { html, inlinedCount: 0, skipped };
  }

  return {
    html: serializeDocument(html, doc),
    inlinedCount,
    skipped,
  };
}

/**
 * 收集所有可内联的引用。
 *
 * `<iframe src>` / `<object data>` / `<embed src>` 故意不收：它们会把预览变成
 * 嵌套文档，沙箱语义与尺寸同步（`RESIZE_SCRIPT`）都跟着失真。
 */
function collectAssetSlots(
  doc: Document,
  documentPath: string,
  workspaceRoot: string | null,
): AssetSlot[] {
  const slots: AssetSlot[] = [];

  for (const element of Array.from(doc.querySelectorAll('script[src]'))) {
    // 模块脚本的解析由加载器负责，内联会改变严格模式 / defer 语义。
    if ((element.getAttribute('type') ?? '').trim().toLowerCase() === 'module') {
      continue;
    }
    pushSlot(slots, element, 'src', documentPath, workspaceRoot);
  }

  for (const element of Array.from(doc.querySelectorAll('link[href]'))) {
    if (!isStylesheetLink(element)) {
      continue;
    }
    pushSlot(slots, element, 'href', documentPath, workspaceRoot);
  }

  for (const selector of ['img[src]', 'source[src]', 'audio[src]', 'video[src]'] as const) {
    for (const element of Array.from(doc.querySelectorAll(selector))) {
      pushSlot(slots, element, 'src', documentPath, workspaceRoot);
    }
  }

  for (const element of Array.from(doc.querySelectorAll('video[poster]'))) {
    pushSlot(slots, element, 'poster', documentPath, workspaceRoot);
  }

  return slots;
}

function isStylesheetLink(element: Element): boolean {
  const rel = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/u);
  return rel.includes('stylesheet');
}

function pushSlot(
  slots: AssetSlot[],
  element: Element,
  attribute: AssetSlot['attribute'],
  documentPath: string,
  workspaceRoot: string | null,
): void {
  const rawUrl = element.getAttribute(attribute);
  if (rawUrl === null) {
    return;
  }
  const absolutePath = resolveAssetPath(documentPath, rawUrl, workspaceRoot);
  if (absolutePath === null) {
    return;
  }
  slots.push({ element, attribute, rawUrl, absolutePath, kind: classifyAsset(absolutePath) });
}

/**
 * 把引用 URL 解析成工作区绝对路径；不属于「同工作区相对引用」时返回 `null`。
 *
 * 排除 `http(s):` / `data:` / `blob:` / `javascript:` 等自带 scheme 的 URL、
 * 协议相对 URL（`//cdn/...`）、纯锚点，以及解析后越过工作区根的 `../` 路径。
 */
export function resolveAssetPath(
  documentPath: string,
  rawUrl: string,
  workspaceRoot?: string | null,
): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('//')) {
    return null;
  }

  const normalizedDocumentPath = documentPath.replace(/\\/gu, '/');
  // Windows 盘符（`C:/...`）在 URL 语法里长得像 scheme，必须先于 scheme 判定。
  const isWindowsAbsolute = /^[a-z]:\//iu.test(trimmed);
  if (!isWindowsAbsolute && /^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    return null;
  }

  const withoutSuffix = trimmed.split(/[?#]/u, 1)[0] ?? '';
  if (withoutSuffix.length === 0) {
    return null;
  }

  const normalizedUrl = withoutSuffix.replace(/\\/gu, '/');
  // Windows 盘符是真正的文件系统绝对路径，原样采用。
  if (/^[a-z]:\//iu.test(normalizedUrl)) {
    return normalizePathSegments(normalizedUrl);
  }
  // 根绝对引用（`/assets/app.css`、`/registerSW.js`）在 URL 语义里是「站点根
  // 相对」，不是文件系统根。直接当文件系统路径用，结果必然落在工作区之外——
  // 网关一律 403（实测 `/assets/*.css`、`/registerSW.js` 全部如此），内联器还
  // 会把它记成一次「读取失败」。这里按工作区根解析；拿不到工作区根就跳过，
  // 不发一条注定被拒的请求。
  if (normalizedUrl.startsWith('/')) {
    const root = normalizeAssetWorkspaceRoot(workspaceRoot);
    if (root === null) {
      return null;
    }
    const joined = normalizePathSegments(`${root}/${normalizedUrl}`);
    // 折叠 `..` 之后仍可能落到工作区根之外（`/../etc/passwd`）。越界一律跳过：
    // 那不是「同工作区的相对引用」，发出去只会换来一条 403。
    return joined !== null && isWithinAssetRoot(joined, root) ? joined : null;
  }

  const lastSlash = normalizedDocumentPath.lastIndexOf('/');
  if (lastSlash < 0) {
    return null;
  }
  const baseDir = normalizedDocumentPath.slice(0, lastSlash);
  if (baseDir.length === 0) {
    return null;
  }

  return normalizePathSegments(`${baseDir}/${normalizedUrl}`);
}

/**
 * 归一化「用于解析根绝对引用」的工作区根。
 *
 * 只接受绝对根：相对根拼出来的路径在网关侧会被当成相对进程 cwd 的路径，含义
 * 不明；宁可不内联，也不要发一条注定被拒的请求。末尾斜杠去掉（保留单独的 `/`
 * 与 `C:/` 这种根本身）。
 */
function normalizeAssetWorkspaceRoot(workspaceRoot: string | null | undefined): string | null {
  const normalized = (workspaceRoot ?? '').trim().replace(/\\/gu, '/');
  if (normalized.length === 0) {
    return null;
  }
  const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized;
  if (trimmed.startsWith('/') || /^[a-z]:(?:\/|$)/iu.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/** 判断解析结果是否仍落在给定根内（按路径分隔符比对，避免 `/w` 命中 `/www`）。 */
function isWithinAssetRoot(targetPath: string, root: string): boolean {
  if (targetPath === root) {
    return true;
  }
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return targetPath.startsWith(prefix);
}

/** 折叠 `.` / `..`，保留前导 `/` 与盘符；越界时返回 `null`。 */
function normalizePathSegments(input: string): string | null {
  const hasDrive = /^[a-z]:\//iu.test(input);
  const drive = hasDrive ? input.slice(0, 2) : '';
  const isAbsolute = input.startsWith('/');
  const body = hasDrive ? input.slice(2) : input;

  const segments: string[] = [];
  for (const segment of body.split('/')) {
    if (segment.length === 0 || segment === '.') {
      continue;
    }
    if (segment === '..') {
      // 越过根的 `..` 说明引用逃出了工作区，直接放弃内联（不猜目标）。
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  const joined = segments.join('/');
  if (drive.length > 0) {
    return `${drive}/${joined}`;
  }
  if (isAbsolute) {
    return `/${joined}`;
  }
  return joined.length > 0 ? joined : null;
}

function classifyAsset(absolutePath: string): AssetSlot['kind'] {
  const extension = absolutePath.split('/').pop()?.split('.').pop()?.toLowerCase() ?? '';
  if (SCRIPT_EXTENSIONS.has(extension)) {
    return 'script';
  }
  if (STYLE_EXTENSIONS.has(extension)) {
    return 'style';
  }
  return 'binary';
}

function applyAsset(doc: Document, slot: AssetSlot, payload: PreviewAssetPayload): boolean {
  if (slot.kind === 'script') {
    const code = decodeUtf8(payload.buffer);
    if (code.length === 0) {
      return false;
    }
    slot.element.removeAttribute(slot.attribute);
    // `</script>` 出现在脚本文本里会提前闭合标签，必须转义成等价的
    // `<\/script>`（JS 字符串里两者语义相同）。
    slot.element.textContent = code.replace(/<\/script/giu, '<\\/script');
    return true;
  }

  if (slot.kind === 'style') {
    const css = decodeUtf8(payload.buffer);
    if (css.trim().length === 0) {
      return false;
    }
    const styleElement = doc.createElement('style');
    styleElement.textContent = css.replace(/<\/style/giu, '<\\/style');
    slot.element.replaceWith(styleElement);
    return true;
  }

  const dataUrl = `data:${payload.contentType || 'application/octet-stream'};base64,${toBase64(payload.buffer)}`;
  slot.element.setAttribute(slot.attribute, dataUrl);
  return true;
}

function decodeUtf8(buffer: ArrayBuffer): string {
  return new TextDecoder('utf-8').decode(buffer);
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_SIZE));
  }
  return btoa(binary);
}

/**
 * 序列化回 HTML。
 *
 * 全页文档必须保留 doctype（见 `DOCTYPE_PATTERN` 的说明）。
 *
 * 片段取 head + body 两段 innerHTML，不能只取 body：按 HTML 解析规范，出现在
 * 片段最前面的 `<script>` / `<link>` / `<style>` 会被塞进 `head`，只取
 * `body.innerHTML` 会让它们连同刚内联好的内容一起消失（`<link>` 换成
 * `<style>` 之后同样落在 head 里）。反过来也不能直接吐
 * `documentElement.outerHTML`：那会把片段升格成完整文档，
 * `buildPreviewDocument` 会误判成全页预览、丢掉统一的纸面样式。
 */
function serializeDocument(original: string, doc: Document): string {
  const isFullDocument = /^\s*<(?:!doctype|html)[\s>]/iu.test(original);
  if (!isFullDocument) {
    const head = doc.head.innerHTML.trim();
    const body = doc.body.innerHTML;
    return head.length > 0 ? `${head}\n${body}` : body;
  }
  const doctype = DOCTYPE_PATTERN.exec(original)?.[0]?.trim() ?? '<!DOCTYPE html>';
  return `${doctype}\n${doc.documentElement.outerHTML}`;
}
