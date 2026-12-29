import { Buffer } from 'node:buffer';

import type { CDPSession, Frame, Page, PageScreenshotOptions, Request, Response } from 'playwright';

import {
  BrowserAutomationError,
  DesktopBrowserAutomation,
  type NavigateOptions,
  type SupportedBrowserEngine,
} from './index.js';
import type {
  BrowserLiveA11yNodeLike,
  BrowserLiveA11ySnapshotResult,
  BrowserLiveConsoleLevel,
  BrowserLiveDeviceMetrics,
  BrowserLiveDomNodeLike,
  BrowserLiveDomTreeResult,
  BrowserLiveEvent,
  BrowserLiveInputEvent,
  BrowserLiveNodeAtPointOptions,
  BrowserLiveNodeInfo,
  BrowserLiveScreencastOptions,
  BrowserLiveScrollMetrics,
  BrowserLiveSelectorStrategy,
  BrowserLiveSessionOptions,
} from './live-session-types.js';
import {
  BROWSER_LIVE_A11Y_MAX_NODES,
  BROWSER_LIVE_DOM_DEFAULT_DEPTH,
  BROWSER_LIVE_DOM_MAX_DEPTH,
  BROWSER_LIVE_DOM_MAX_NODES,
} from './live-session-types.js';
import {
  ScreencastConvergence,
  readJpegDimensions,
  readPngDimensions,
} from './screencast-convergence.js';
import { resolveStackFrames, type RawStackFrame } from './source-map-resolver.js';

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'proxy-authorization',
  'x-auth-token',
]);

const NAVIGATION_SETTLE_DELAY_MS = 150;
const NAVIGATION_TITLE_RETRY_DELAY_MS = 50;

/**
 * console 采集只走 CDP 一条通道（`Runtime.consoleAPICalled`）。
 *
 * 早期实现是双通道：Playwright 的 `page.on('console')` 提供 text、CDP 提供 stack，
 * 两者靠「按 level 从 64 条 FIFO 里找第一条同 level 的样本」配对。那本质上是启发式——
 * 同 level 连续多条时可能错配或退化为无栈，`Runtime.enable` 的重放还会往 FIFO 里
 * 混入旧样本。CDP 事件本身就同时携带 `type` / `args` / `stackTrace`，因此改为单通道：
 * 自己在本地把 `args` 序列化成 text，text 与 stack 天然属于同一条消息，不存在配对。
 */

/**
 * 单条 console 参数的文本上限（字符）。CDP 的 `preview` / `description` 对大对象可能
 * 给出几 KB 的串，而一条日志里通常有多个参数；不截断会让单条日志撑爆 WS 帧。
 */
const CONSOLE_ARG_MAX_CHARS = 400;

/** 单条 console 日志拼装后的总长度上限。 */
const CONSOLE_TEXT_MAX_CHARS = 8_000;

/**
 * 待 flush 的 console / pageerror 事件上限。
 *
 * 页面日志洪峰（dev server 首屏、错误循环）时 CDP 事件可能比 flush 快得多；旧实现
 * 用无界数组暂存，长生命周期页面会把网关内存越堆越大。超过上限丢弃最旧事件，
 * 保留最新上下文，同时避免日志风暴把事件循环和 WS 缓冲一起拖垮。
 */
export const PENDING_CONSOLE_EVENT_LIMIT = 500;
export const PENDING_PAGE_ERROR_EVENT_LIMIT = 500;

/** 单轮 flush 最多处理的事件数；超过时让出事件循环，避免日志洪峰阻塞帧转发。 */
export const CONSOLE_FLUSH_BATCH_LIMIT = 100;

/** 有界入队：超过上限时丢弃最旧事件（保留最新）。 */
export function pushBoundedPendingEvent<T>(queue: T[], event: T, limit: number): void {
  queue.push(event);
  if (queue.length > limit) {
    queue.splice(0, queue.length - limit);
  }
}

/** `preview.properties` 最多展开几项，超出用 `…` 收尾。 */
const CONSOLE_PREVIEW_MAX_PROPS = 20;

/** 「不可滚动」的兜底指标：读取失败 / 页面还没有文档时返回。 */
const EMPTY_SCROLL_METRICS: BrowserLiveScrollMetrics = {
  scrollY: 0,
  maxScrollY: 0,
  viewportHeight: 0,
  contentHeight: 0,
};

/**
 * 一次求值取回全部滚动几何。
 *
 * `document.scrollingElement` 在标准模式下是 `<html>`、quirk 模式下是 `<body>`，
 * 单取任一个都会在部分页面上得到 0；两个 `scrollHeight` 取最大值最稳。数字统一取整
 * 并夹到非负，避免 NaN / Infinity 经 WS 传给前端后把滚动条几何算成 NaN。
 */
const READ_SCROLL_METRICS_EXPRESSION = `(() => {
  const root = document.scrollingElement || document.documentElement;
  const body = document.body;
  const viewportHeight = Math.max(1, Math.round(window.innerHeight));
  const contentHeight = Math.max(
    viewportHeight,
    Math.round(Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0)),
  );
  return {
    scrollY: Math.max(0, Math.round(window.scrollY || (root ? root.scrollTop : 0))),
    viewportHeight,
    contentHeight,
    maxScrollY: Math.max(0, contentHeight - viewportHeight),
  };
})()`;

/**
 * 哪些 console 级别值得付 source map 的解析成本。
 *
 * 只保留 `error`：用户会为了定位报错去展开调用栈，而 `log` / `info` / `debug` 通常
 * 只关心输出内容、不看位置。日志密集的页面（dev server 首屏动辄上千条）省下这部分，
 * 实时画面的帧通道才不会被日志挤掉。
 */
function shouldResolveSourceMap(level: BrowserLiveConsoleLevel): boolean {
  return level === 'error';
}

function isNavigationContextError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes('Execution context was destroyed') ||
    error.message.includes('most likely because of a navigation')
  );
}

interface ScreencastFramePayload {
  data: string;
  sessionId: number;
  metadata: {
    offsetTop: number;
    pageScaleFactor: number;
    deviceWidth: number;
    deviceHeight: number;
    scrollOffsetX: number;
    scrollOffsetY: number;
    timestamp?: number;
  };
}

function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    sanitized[name] = SENSITIVE_HEADERS.has(name.toLowerCase()) ? '***' : value;
  }
  return sanitized;
}

/** CDP `Runtime.CallFrame` 的子集；`lineNumber` / `columnNumber` 为 0-based。 */
interface CdpCallFrame {
  functionName?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

interface CdpStackTrace {
  callFrames?: CdpCallFrame[];
}

interface CdpConsoleApiCalledEvent {
  type?: string;
  /** 调用参数；序列化后就是日志正文。 */
  args?: CdpRemoteObject[];
  stackTrace?: CdpStackTrace;
}

interface CdpExceptionThrownEvent {
  exceptionDetails?: {
    /** `Uncaught` / `Uncaught (in promise)` 这类描述，没有 `exception` 时的兜底。 */
    text?: string;
    stackTrace?: CdpStackTrace;
    /** 抛出的异常对象；`description` 形如 `Error: boom\n    at …`。 */
    exception?: CdpRemoteObject;
  };
}

/**
 * CDP `Runtime.RemoteObject` 的子集：只声明序列化用得到的字段。
 *
 * 不引入 `devtools-protocol` 的类型包——这里的契约是「CDP 可能不给我们任何字段」，
 * 全部按可选处理，缺失时退化为可读占位而不是抛错。
 */
interface CdpRemoteObject {
  type?: string;
  subtype?: string;
  className?: string;
  value?: unknown;
  /** `NaN` / `Infinity` / `-0` / bigint 这类 JSON 表达不了的值。 */
  unserializableValue?: string;
  description?: string;
  preview?: CdpObjectPreview;
}

interface CdpObjectPreview {
  overflow?: boolean;
  properties?: Array<{
    name?: string;
    type?: string;
    subtype?: string;
    value?: string;
  }>;
}

/** 把 CDP 栈归一为线路/解析器共用的 `RawStackFrame`（保持 0-based）。 */
function normalizeCdpCallFrames(stackTrace: CdpStackTrace | undefined): RawStackFrame[] {
  const frames: RawStackFrame[] = [];
  for (const frame of stackTrace?.callFrames ?? []) {
    frames.push({
      url: frame.url ?? '',
      line: frame.lineNumber ?? 0,
      column: frame.columnNumber ?? 0,
      ...(frame.functionName !== undefined && frame.functionName !== ''
        ? { functionName: frame.functionName }
        : {}),
    });
  }
  return frames;
}

interface PendingConsoleEvent {
  level: BrowserLiveConsoleLevel;
  text: string;
  timestamp: number;
  /** 与 `text` 同源的调用栈：单通道下不存在配对，拿到即属于这条日志。 */
  stack: RawStackFrame[] | null;
}

interface PendingPageErrorEvent {
  message: string;
  timestamp: number;
  stack: RawStackFrame[] | null;
}

function normalizeConsoleLevel(type: string): BrowserLiveConsoleLevel {
  switch (type) {
    case 'warn':
    case 'warning':
      return 'warn';
    case 'info':
      return 'info';
    case 'error':
      return 'error';
    case 'debug':
      return 'debug';
    default:
      return 'log';
  }
}

/** 按字符数截断并补省略号；不处理代理对——只求不把 WS 帧撞爆。 */
function truncateText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/**
 * 把一个 CDP `RemoteObject` 转成可读文本。
 *
 * **纯本地拼装，不额外发 CDP 命令**：对象的详细结构需要 `Runtime.callFunctionOn`
 * 才能拿到，而一条日志里可能带多个对象、日志又是成百上千条的量级——逐条往返会把
 * 网关 CPU 与 WS 带宽一起吃掉，直接压低实时画面帧率。因此只用 CDP 随事件送来的
 * `value` / `unserializableValue` / `preview` / `description` 三档信息。
 */
function formatRemoteObject(remote: CdpRemoteObject | undefined): string {
  if (remote === undefined) return 'undefined';
  if (remote.type === 'undefined') return 'undefined';
  // `typeof null === 'object'`，只能靠 subtype 区分。
  if (remote.type === 'object' && remote.subtype === 'null') return 'null';
  if (remote.unserializableValue !== undefined) return remote.unserializableValue;

  const value = remote.value;
  if (typeof value === 'string') return truncateText(value, CONSOLE_ARG_MAX_CHARS);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value !== undefined) {
    try {
      const serialized = JSON.stringify(value);
      // `JSON.stringify` 对函数 / symbol 返回 `undefined`：这类值没有 JSON 形态。
      if (typeof serialized === 'string') {
        return truncateText(serialized, CONSOLE_ARG_MAX_CHARS);
      }
    } catch {
      // 循环引用 / BigInt：CDP 一般已用 `preview` 表达结构，这里只需一个明确占位，
      // 不要退回 `String(value)`——那会得到没有信息量的 `[object Object]`。
    }
    return '[unserializable]';
  }

  // 没有 `value` 的对象：优先用 preview 拼一个 `{a: 1, b: "x"}` 形状，
  // 它与 DevTools 控制台看到的一致，且不需要额外往返。
  const properties = remote.preview?.properties;
  if (properties !== undefined && properties.length > 0) {
    const shown = properties.slice(0, CONSOLE_PREVIEW_MAX_PROPS);
    const parts = shown.map((property) => {
      const name = property.name ?? '?';
      const rendered = property.value ?? property.subtype ?? property.type ?? '';
      return `${name}: ${rendered}`;
    });
    const overflow = properties.length > shown.length || remote.preview?.overflow === true;
    const body = `${parts.join(', ')}${overflow ? ', …' : ''}`;
    return truncateText(`{${body}}`, CONSOLE_ARG_MAX_CHARS);
  }

  if (typeof remote.description === 'string' && remote.description.length > 0) {
    return truncateText(remote.description, CONSOLE_ARG_MAX_CHARS);
  }
  if (typeof remote.className === 'string' && remote.className.length > 0) {
    return truncateText(remote.className, CONSOLE_ARG_MAX_CHARS);
  }
  return remote.type ?? 'unknown';
}

/**
 * 把 `Runtime.consoleAPICalled` 的 `args` 拼成日志正文。
 *
 * 多参数用空格连接，与浏览器 DevTools 与 Playwright 的 `message.text()` 一致；
 * 字符串不加引号（否则最常见的 `console.log('hello')` 会变成 `'hello'`）。
 */
function formatConsoleArgs(args: CdpRemoteObject[] | undefined): string {
  if (args === undefined || args.length === 0) return '';
  const joined = args.map((arg) => formatRemoteObject(arg)).join(' ');
  return truncateText(joined, CONSOLE_TEXT_MAX_CHARS);
}

/**
 * 从 `Runtime.exceptionThrown` 提取异常消息。
 *
 * `exception.description` 形如 `Error: boom\n    at foo (x.js:2:9)`，取第一行就是
 * Playwright `pageerror` 的 `error.message`；没有 `exception` 时回落到 `text`
 * （`Uncaught` / `Uncaught (in promise)`）。
 */
function formatExceptionMessage(details: CdpExceptionThrownEvent['exceptionDetails']): string {
  const description = details?.exception?.description;
  if (typeof description === 'string' && description.length > 0) {
    const firstLine = description.split('\n')[0]?.trim();
    if (firstLine !== undefined && firstLine.length > 0) {
      return truncateText(firstLine, CONSOLE_TEXT_MAX_CHARS);
    }
  }
  const text = details?.text;
  if (typeof text === 'string' && text.length > 0) {
    return truncateText(text, CONSOLE_TEXT_MAX_CHARS);
  }
  return 'Uncaught error';
}

function toAttributeRecord(attributes: string[] | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!attributes) return record;
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    const name = attributes[index];
    const value = attributes[index + 1];
    if (name === undefined || value === undefined) continue;
    record[name] = value;
  }
  return record;
}

const IMPLICIT_ROLE_BY_TAG: Record<string, string> = {
  button: 'button',
  select: 'combobox',
  textarea: 'textbox',
  img: 'img',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
};

const IMPLICIT_ROLE_BY_INPUT_TYPE: Record<string, string> = {
  button: 'button',
  checkbox: 'checkbox',
  email: 'textbox',
  radio: 'radio',
  reset: 'button',
  search: 'searchbox',
  submit: 'button',
  text: 'textbox',
};

function escapeDoubleQuotedValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveNodeRole(tagName: string, attributes: Record<string, string>): string | null {
  const explicitRole = attributes['role'];
  if (explicitRole !== undefined && explicitRole.trim() !== '') {
    return explicitRole.trim();
  }
  if (tagName === 'a') {
    return attributes['href'] !== undefined ? 'link' : null;
  }
  if (tagName === 'input') {
    const type = (attributes['type'] ?? 'text').toLowerCase();
    return IMPLICIT_ROLE_BY_INPUT_TYPE[type] ?? 'textbox';
  }
  return IMPLICIT_ROLE_BY_TAG[tagName] ?? null;
}

function resolveAccessibleName(attributes: Record<string, string>, text: string): string | null {
  const ariaLabel = attributes['aria-label'];
  if (ariaLabel !== undefined && ariaLabel.trim() !== '') {
    return ariaLabel.trim();
  }
  const normalizedText = text.replace(/\s+/g, ' ').trim();
  return normalizedText !== '' ? normalizedText : null;
}

function buildRoleNameSelector(
  tagName: string,
  attributes: Record<string, string>,
  text: string,
): string | null {
  const role = resolveNodeRole(tagName, attributes);
  if (role === null) return null;
  const name = resolveAccessibleName(attributes, text);
  if (name === null) return null;
  return `role=${role}[name="${escapeDoubleQuotedValue(name)}"]`;
}

async function countSelectorMatches(page: Page, selector: string): Promise<number> {
  try {
    return await page.locator(selector).count();
  } catch (error) {
    console.debug(
      `[browser-live-session] selector failed to resolve: ${selector}`,
      error instanceof Error ? error.message : String(error),
    );
    return 0;
  }
}

interface NodeSelectorResolution {
  selectorHint: string;
  selectorStrategy: BrowserLiveSelectorStrategy;
  selectorUnique: boolean;
}

interface NodeSelectorInput {
  x: number;
  y: number;
  nodeName: string;
  attributes: Record<string, string>;
  text: string;
}

interface SelectorCandidate {
  strategy: BrowserLiveSelectorStrategy;
  selector: string;
}

interface CdpDomNodeLike {
  nodeId: number;
  backendNodeId: number;
  nodeName: string;
  attributes?: string[];
  childNodeCount?: number;
  children?: CdpDomNodeLike[];
}

interface DomTraversalState {
  remaining: number;
  truncated: boolean;
}

function normalizeDomDepth(depth: number | undefined): number {
  if (depth === undefined || !Number.isFinite(depth)) {
    return BROWSER_LIVE_DOM_DEFAULT_DEPTH;
  }
  return Math.min(Math.max(Math.floor(depth), 1), BROWSER_LIVE_DOM_MAX_DEPTH);
}

function mapDomNode(node: CdpDomNodeLike, state: DomTraversalState): BrowserLiveDomNodeLike | null {
  if (state.remaining <= 0) {
    state.truncated = true;
    return null;
  }
  state.remaining -= 1;

  const childCount = node.childNodeCount ?? node.children?.length ?? 0;
  const mapped: BrowserLiveDomNodeLike = {
    nodeId: node.nodeId,
    backendNodeId: node.backendNodeId,
    nodeName: node.nodeName,
    attributes: toAttributeRecord(node.attributes),
    childCount,
  };

  const children = node.children ?? [];
  if (children.length > 0) {
    const mappedChildren: BrowserLiveDomNodeLike[] = [];
    for (const child of children) {
      const mappedChild = mapDomNode(child, state);
      if (!mappedChild) {
        break;
      }
      mappedChildren.push(mappedChild);
    }
    if (mappedChildren.length > 0) {
      mapped.children = mappedChildren;
    }
  }

  if (childCount > (mapped.children?.length ?? 0)) {
    state.truncated = true;
  }

  return mapped;
}

interface CdpAxValueLike {
  value?: unknown;
}

interface CdpAxPropertyLike {
  name: string;
  value: CdpAxValueLike;
}

interface CdpAxNodeLike {
  nodeId: string;
  ignored: boolean;
  role?: CdpAxValueLike;
  name?: CdpAxValueLike;
  value?: CdpAxValueLike;
  description?: CdpAxValueLike;
  properties?: CdpAxPropertyLike[];
  parentId?: string;
  childIds?: string[];
}

interface AxTraversalState {
  remaining: number;
  count: number;
}

function readAxString(source: CdpAxValueLike | undefined): string {
  const value = source?.value;
  return typeof value === 'string' ? value : '';
}

function readAxOptionalString(source: CdpAxValueLike | undefined): string | undefined {
  const value = source?.value;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readAxProperties(node: CdpAxNodeLike): Map<string, unknown> {
  const properties = new Map<string, unknown>();
  for (const property of node.properties ?? []) {
    properties.set(property.name, property.value.value);
  }
  return properties;
}

function readAxOptionalBoolean(
  properties: Map<string, unknown>,
  name: string,
): boolean | undefined {
  const value = properties.get(name);
  return typeof value === 'boolean' ? value : undefined;
}

function readAxChecked(properties: Map<string, unknown>): boolean | 'mixed' | undefined {
  const value = properties.get('checked');
  if (value === 'mixed') return 'mixed';
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function readAxLevel(properties: Map<string, unknown>): number | undefined {
  const value = properties.get('level');
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function mapAxNode(
  node: CdpAxNodeLike,
  byId: Map<string, CdpAxNodeLike>,
  state: AxTraversalState,
  seen: Set<string>,
): BrowserLiveA11yNodeLike | null {
  if (state.remaining <= 0 || seen.has(node.nodeId)) {
    return null;
  }
  state.remaining -= 1;
  state.count += 1;
  seen.add(node.nodeId);

  const properties = readAxProperties(node);
  const mapped: BrowserLiveA11yNodeLike = {
    role: readAxString(node.role),
    name: readAxString(node.name),
    ignored: node.ignored,
  };

  const value = readAxOptionalString(node.value);
  if (value !== undefined) mapped.value = value;
  const description = readAxOptionalString(node.description);
  if (description !== undefined) mapped.description = description;
  const focused = readAxOptionalBoolean(properties, 'focused');
  if (focused !== undefined) mapped.focused = focused;
  const disabled = readAxOptionalBoolean(properties, 'disabled');
  if (disabled !== undefined) mapped.disabled = disabled;
  const expanded = readAxOptionalBoolean(properties, 'expanded');
  if (expanded !== undefined) mapped.expanded = expanded;
  const selected = readAxOptionalBoolean(properties, 'selected');
  if (selected !== undefined) mapped.selected = selected;
  const checked = readAxChecked(properties);
  if (checked !== undefined) mapped.checked = checked;
  const level = readAxLevel(properties);
  if (level !== undefined) mapped.level = level;

  for (const childId of node.childIds ?? []) {
    const child = byId.get(childId);
    if (!child) continue;
    const mappedChild = mapAxNode(child, byId, state, seen);
    if (!mappedChild) continue;
    (mapped.children ??= []).push(mappedChild);
  }

  return mapped;
}

export class BrowserLiveSession {
  private readonly options: BrowserLiveSessionOptions;
  private automation: DesktopBrowserAutomation | null = null;
  private page: Page | null = null;
  private cdp: CDPSession | null = null;
  private screencastActive = false;
  private screencastOptions: BrowserLiveScreencastOptions = {};
  private deviceConvergence: ScreencastConvergence | null = null;

  private readonly eventListeners = new Set<(event: BrowserLiveEvent) => void>();
  private readonly detachers: Array<() => void> = [];
  private readonly requestIds = new WeakMap<Request, string>();
  private readonly requestStartTimes = new WeakMap<Request, number>();
  private requestIdCounter = 0;
  private navigationGeneration = 0;
  private navigationSettleTimer: ReturnType<typeof setTimeout> | null = null;
  /** 弹窗接管串行化：连点多个链接时按出现顺序导航，避免互相打断。 */
  private popupChain: Promise<void> = Promise.resolve();

  private readonly pendingConsoleEvents: PendingConsoleEvent[] = [];
  private readonly pendingPageErrorEvents: PendingPageErrorEvent[] = [];
  private consoleFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushingPendingEvents = false;

  constructor(options: BrowserLiveSessionOptions = {}) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.automation) {
      throw new BrowserAutomationError('Browser live session is already started.');
    }

    const automation = new DesktopBrowserAutomation({
      engine: this.options.engine ?? 'chromium',
      launchOptions: this.options.launchOptions,
      contextOptions: this.options.contextOptions,
      storageStatePath: this.options.storageStatePath,
    });

    try {
      await automation.start(this.options.startUrl);
      const page = automation.getCurrentPage();
      const cdp = await page.context().newCDPSession(page);

      this.automation = automation;
      this.page = page;
      this.cdp = cdp;
      this.attachPageListeners(page);
      this.attachContextListeners(page);
      this.attachCdpListeners(cdp);
      await cdp.send('Runtime.enable');
    } catch (error) {
      await closeQuietly(automation);
      throw error;
    }
  }

  isStarted(): boolean {
    return Boolean(this.automation && this.page && !this.page.isClosed());
  }

  getEngine(): SupportedBrowserEngine {
    return this.options.engine ?? 'chromium';
  }

  /**
   * 获取当前活跃的 Playwright `Page`。
   *
   * 与 `DesktopBrowserAutomation.getCurrentPage()` 同构：供包内实时逻辑与集成测试
   * 直接复用底层页面（例如校验选择器唯一性）。
   *
   * @throws {BrowserAutomationError} 会话尚未启动时抛出。
   */
  getCurrentPage(): Page {
    return this.requirePage();
  }

  supportsScreencast(): boolean {
    return this.getEngine() === 'chromium';
  }

  onEvent(handler: (event: BrowserLiveEvent) => void): () => void {
    this.eventListeners.add(handler);
    return () => {
      this.eventListeners.delete(handler);
    };
  }

  async goto(url: string, options: NavigateOptions = {}): Promise<void> {
    await this.requirePage().goto(url, options);
  }

  async reload(): Promise<void> {
    await this.requirePage().reload();
  }

  /** 浏览器历史后退（保留 SPA state，与 `goto` 重新加载语义不同）。 */
  async goBack(): Promise<void> {
    await this.requirePage().goBack();
  }

  async goForward(): Promise<void> {
    await this.requirePage().goForward();
  }

  /**
   * 读取页面当前选中文本（`control.copySelection` 用）。
   *
   * 实时画面里的选区在远端页面，前端拿不到；这里用一次 `Runtime.evaluate` 取回
   * 纯文本。任何失败都返回空串——复制失败不该让整条控制通道报错。
   */
  async selectedText(): Promise<string> {
    try {
      const cdp = this.requireCdp();
      const evaluation = (await cdp.send('Runtime.evaluate', {
        expression: 'window.getSelection()?.toString() ?? ""',
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      const value = evaluation.result?.value;
      return typeof value === 'string' ? value : '';
    } catch (error) {
      console.warn('[browser-live-session] failed to read selection', error);
      return '';
    }
  }

  /**
   * 读取主文档可见正文（`control.page.extract` 的 `scope='page'` 用）。
   *
   * 与 `selectedText` 同口径：取 `document.body.innerText`（保留可见文本的换行），
   * 任何失败返回空串，不让一次内容读取失败打断控制通道。长度上限由路由层裁剪。
   */
  async pageText(): Promise<string> {
    try {
      const cdp = this.requireCdp();
      const evaluation = (await cdp.send('Runtime.evaluate', {
        expression: 'document.body?.innerText ?? ""',
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      const value = evaluation.result?.value;
      return typeof value === 'string' ? value : '';
    } catch (error) {
      console.warn('[browser-live-session] failed to read page text', error);
      return '';
    }
  }

  /**
   * 读取主文档滚动几何（`control.scroll.metrics` 用）。
   *
   * 实时画面不渲染浏览器滚动条，前端需要这些数字才能画出一条按比例、可拖动的
   * 滚动条。任何失败都归一成「不可滚动」，不打断控制通道。
   */
  async scrollMetrics(): Promise<BrowserLiveScrollMetrics> {
    try {
      const cdp = this.requireCdp();
      const evaluation = (await cdp.send('Runtime.evaluate', {
        expression: READ_SCROLL_METRICS_EXPRESSION,
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      return normalizeScrollMetrics(evaluation.result?.value);
    } catch (error) {
      console.warn('[browser-live-session] failed to read scroll metrics', error);
      return EMPTY_SCROLL_METRICS;
    }
  }

  /**
   * 把主文档滚动到指定位置（`control.scrollTo` 用）。
   *
   * 用 `behavior: 'instant'` 覆盖页面可能设置的 `scroll-behavior: smooth`：拖滚动条
   * 需要的是「拖到哪就停在哪」，平滑滚动会让拖拽手感变成追尾。
   */
  async scrollTo(y: number): Promise<void> {
    const cdp = this.requireCdp();
    const top = Number.isFinite(y) ? Math.max(0, Math.round(y)) : 0;
    await cdp.send('Runtime.evaluate', {
      expression: `window.scrollTo({ top: ${top}, left: window.scrollX, behavior: 'instant' })`,
      returnByValue: true,
    });
  }

  async currentUrl(): Promise<string> {
    return this.requirePage().url();
  }

  async currentTitle(): Promise<string> {
    return this.requirePage().title();
  }

  async startScreencast(options: BrowserLiveScreencastOptions = {}): Promise<void> {
    if (!this.supportsScreencast()) {
      throw new BrowserAutomationError(
        `Screencast is only supported on chromium, current engine: ${this.getEngine()}.`,
      );
    }
    const cdp = this.requireCdp();
    await cdp.send('Page.startScreencast', {
      format: options.format ?? 'jpeg',
      ...(options.format !== 'png' && options.quality !== undefined
        ? { quality: options.quality }
        : {}),
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
      everyNthFrame: options.everyNthFrame,
    });
    this.screencastActive = true;
    this.screencastOptions = { ...options };
    this.deviceConvergence?.updateBitmapBounds(this.screencastOptions);
  }

  async ackScreencastFrame(frameSessionId: number): Promise<void> {
    await this.requireCdp().send('Page.screencastFrameAck', { sessionId: frameSessionId });
  }

  async stopScreencast(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || !this.screencastActive) return;

    this.stopDeviceConvergence();
    this.screencastActive = false;
    try {
      await cdp.send('Page.stopScreencast');
    } catch (error) {
      console.warn('[browser-live-session] failed to stop screencast', error);
    }
    this.emit({ type: 'screencastEnd' });
  }

  async setDeviceMetricsOverride(metrics: BrowserLiveDeviceMetrics): Promise<void> {
    await this.requireCdp().send('Emulation.setDeviceMetricsOverride', {
      width: metrics.width,
      height: metrics.height,
      deviceScaleFactor: metrics.deviceScaleFactor ?? 1,
      mobile: metrics.mobile ?? false,
    });
    this.startDeviceConvergence(metrics);
  }

  async clearDeviceMetricsOverride(): Promise<void> {
    await this.requireCdp().send('Emulation.clearDeviceMetricsOverride');
    await this.rearmScreencast();
  }

  /**
   * 覆写设备指标后驱动 screencast 收敛到目标视口。
   *
   * 只重开一次 screencast 并不够：过渡帧可能带着新尺寸的元数据、位图却仍缩放在旧
   * 视口上（见 `screencast-convergence.ts`）。这里交给有界控制器，按帧校验位图与
   * 元数据，直到收敛或用尽次数/截止时间。
   */
  private startDeviceConvergence(metrics: BrowserLiveDeviceMetrics): void {
    this.stopDeviceConvergence();
    if (!this.screencastActive) return;

    const convergence = new ScreencastConvergence({
      target: {
        width: Math.round(metrics.width),
        height: Math.round(metrics.height),
        // 只有 maxWidth / maxHeight 参与期望位图推算：起流盒子由调用方定档，
        // 判定必须与它一致，否则位图会「永远不等于目标尺寸」而空转到预算耗尽。
        bitmapBounds: this.screencastOptions,
      },
      rearm: () => this.startScreencast(this.screencastOptions),
      isActive: () => this.screencastActive && this.isStarted(),
    });
    this.deviceConvergence = convergence;
    convergence.start();
  }

  private stopDeviceConvergence(): void {
    this.deviceConvergence?.dispose();
    this.deviceConvergence = null;
  }

  /**
   * 设备指标覆写后重开 screencast，强制以当前视口产出一帧。
   *
   * Chromium 的 screencast 只在页面产生新 damage、且上一帧已 ack 时推送新帧：覆写
   * 视口时若恰有帧在途，这次 resize 的 damage 会被合并/丢弃，此后静态页面不再产生
   * damage，画面就永远停在覆写前的旧尺寸。`Page.startScreencast` 是幂等的，重发会
   * 立即按当前（新）视口推一帧并恢复后续产帧。
   */
  /**
   * 重新武装 screencast（沿用当前帧盒 / 质量），**立即产出一帧**。
   *
   * `Page.startScreencast` 幂等；重发会按当前视口立刻推一帧，因此这是「静态页面
   * 不再产生 damage」时唯一能主动补帧的手段。设备覆写与客户端的 `screencast.refresh`
   * 共用这一份实现。
   */
  async rearmScreencast(): Promise<void> {
    if (!this.screencastActive) return;
    await this.startScreencast(this.screencastOptions);
  }

  /**
   * 覆写远端浏览器的 User-Agent；`null` / 空串表示恢复浏览器默认 UA。
   *
   * UA 与设备指标一样属于 `Emulation` 域的纯覆写命令，不需要 enable。
   */
  async setUserAgentOverride(userAgent: string | null): Promise<void> {
    await this.requireCdp().send('Emulation.setUserAgentOverride', {
      userAgent: userAgent ?? '',
    });
  }

  async dispatchInput(event: BrowserLiveInputEvent): Promise<void> {
    const cdp = this.requireCdp();
    switch (event.kind) {
      case 'mouse': {
        await cdp.send('Input.dispatchMouseEvent', {
          type: event.type,
          x: event.x,
          y: event.y,
          ...(event.button !== undefined ? { button: event.button } : {}),
          ...(event.clickCount !== undefined ? { clickCount: event.clickCount } : {}),
          // 按键位掩码：`mouseMoved` 缺了它，Blink 会把这段移动当成「没有按下的
          // 悬停」，按下时建立的选择锚点立刻作废 —— 拖选文本 / 拖拽元素在第一次
          // 移动后就断。按下时必须包含刚按下的键，松开时按 Playwright 的语义已清位。
          ...(event.buttons !== undefined ? { buttons: event.buttons } : {}),
        });
        return;
      }
      case 'wheel': {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: event.x,
          y: event.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
        });
        return;
      }
      case 'touch': {
        // 触摸输入（移动端手指滑动 / 点按 / 多指）：直接透传当前触点集合，由
        // Chromium 自己处理滚动、惯性、touch 事件与双指手势。`touchEnd` 的
        // `points` 是抬手后剩余的触点（单指为空数组），CDP 按差集推断抬起的是谁。
        await cdp.send('Input.dispatchTouchEvent', {
          type: event.type,
          touchPoints: event.points.map((point) => ({
            x: point.x,
            y: point.y,
            ...(point.id !== undefined ? { id: point.id } : {}),
            ...(point.radiusX !== undefined ? { radiusX: point.radiusX } : {}),
            ...(point.radiusY !== undefined ? { radiusY: point.radiusY } : {}),
            ...(point.force !== undefined ? { force: point.force } : {}),
          })),
        });
        return;
      }
      case 'key': {
        await cdp.send('Input.dispatchKeyEvent', {
          type: event.type,
          ...(event.key !== undefined ? { key: event.key } : {}),
          ...(event.text !== undefined ? { text: event.text } : {}),
          ...(event.code !== undefined ? { code: event.code } : {}),
          ...(event.windowsVirtualKeyCode !== undefined
            ? { windowsVirtualKeyCode: event.windowsVirtualKeyCode }
            : {}),
          // 修饰键位掩码：缺了它，`Shift+Enter` / `Shift+方向键` 到页面就变味了。
          ...(event.modifiers !== undefined ? { modifiers: event.modifiers } : {}),
          // 编辑命令（selectAll / undo / redo / cut）：CDP 不会因为按键自动执行
          // 浏览器原生编辑行为，必须显式带上。
          ...(event.commands !== undefined && event.commands.length > 0
            ? { commands: event.commands }
            : {}),
        });
        return;
      }
      case 'text': {
        // 输入法组合结果 / 粘贴：一条完整插入，避免逐字符 `char` 把词拆散。
        await cdp.send('Input.insertText', { text: event.text });
        return;
      }
      default: {
        const unreachable: never = event;
        throw new BrowserAutomationError(
          `Unsupported live input event: ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }

  async nodeAtPoint(
    x: number,
    y: number,
    options: BrowserLiveNodeAtPointOptions = {},
  ): Promise<BrowserLiveNodeInfo | null> {
    const cdp = this.requireCdp();
    // 视口刚覆写、画面还在收敛时，调用方给的坐标是按**旧画面**换算出来的：服务端此刻
    // 的 DOM 已按新视口布局，两者不是同一个坐标系。此时**不能等**——等收敛完成也不会
    // 让旧坐标变正确，只会把「偏移的结果」推迟几百毫秒再返回。直接拒绝，让用户等画面
    // 稳定后重新点一次，比给一个对不上的元素好。
    const convergence = this.deviceConvergence;
    if (convergence !== null && !convergence.isSettled()) {
      throw new BrowserAutomationError(
        'Element picking is paused while the preview viewport is still converging; retry once the picture settles.',
      );
    }
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    await cdp.send('DOM.getDocument', { depth: 0 });

    let backendNodeId: number;
    try {
      const hit = await cdp.send('DOM.getNodeForLocation', { x, y });
      backendNodeId = hit.backendNodeId;
    } catch (error) {
      console.warn('[browser-live-session] no node found at point', error);
      return null;
    }

    const pushed = await cdp.send('DOM.pushNodesByBackendIdsToFrontend', {
      backendNodeIds: [backendNodeId],
    });
    const nodeId = pushed.nodeIds[0];
    if (nodeId === undefined || nodeId === 0) return null;

    const described = await cdp.send('DOM.describeNode', { nodeId });
    const node = described.node;
    const attributes = toAttributeRecord(node.attributes);
    const style = await cdp.send('CSS.getComputedStyleForNode', { nodeId });
    const computedStyles: Record<string, string> = {};
    for (const entry of style.computedStyle) {
      computedStyles[entry.name] = entry.value;
    }

    const text = await this.readNodeText(backendNodeId);
    const selector = await this.resolveNodeSelector({
      x,
      y,
      nodeName: node.nodeName,
      attributes,
      text,
    });

    const info: BrowserLiveNodeInfo = {
      selectorHint: selector.selectorHint,
      selectorStrategy: selector.selectorStrategy,
      selectorUnique: selector.selectorUnique,
      nodeName: node.nodeName,
      attributes,
      text,
      computedStyles,
    };
    if (options.fullComputedStyles) {
      info.fullComputedStyles = computedStyles;
    }
    return info;
  }

  async domTree(options: { depth?: number } = {}): Promise<BrowserLiveDomTreeResult> {
    const cdp = this.requireCdp();
    await cdp.send('DOM.enable');
    const depth = normalizeDomDepth(options.depth);
    const document = await cdp.send('DOM.getDocument', { depth });
    const state: DomTraversalState = {
      remaining: BROWSER_LIVE_DOM_MAX_NODES,
      truncated: false,
    };
    const root = mapDomNode(document.root, state);
    if (!root) {
      throw new BrowserAutomationError('DOM.getDocument returned no root node.');
    }
    return { root, truncated: state.truncated };
  }

  /**
   * 读取当前页面的无障碍树。
   *
   * Playwright 1.58 已移除 `page.accessibility.snapshot()`（运行时为 undefined），
   * 因此直接走 CDP `Accessibility.getFullAXTree`（本会话本就只在 chromium 下可用）。
   */
  async accessibilitySnapshot(): Promise<BrowserLiveA11ySnapshotResult> {
    const cdp = this.requireCdp();
    await cdp.send('Accessibility.enable');
    const result = await cdp.send('Accessibility.getFullAXTree');
    const nodes = result.nodes ?? [];
    if (nodes.length === 0) {
      return { root: null, nodeCount: 0 };
    }

    const byId = new Map<string, CdpAxNodeLike>();
    for (const node of nodes) {
      byId.set(node.nodeId, node);
    }

    const rootNode =
      nodes.find((node) => readAxString(node.role) === 'RootWebArea') ??
      nodes.find((node) => node.parentId === undefined) ??
      nodes[0];
    if (!rootNode) {
      return { root: null, nodeCount: 0 };
    }

    const state: AxTraversalState = { remaining: BROWSER_LIVE_A11Y_MAX_NODES, count: 0 };
    const root = mapAxNode(rootNode, byId, state, new Set<string>());
    return { root, nodeCount: state.count };
  }

  async screenshot(
    options: { fullPage?: boolean; type?: 'png' | 'jpeg'; quality?: number } = {},
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const type = options.type ?? 'png';
    const screenshotOptions: PageScreenshotOptions = { type, fullPage: options.fullPage };
    if (options.quality !== undefined) {
      screenshotOptions.quality = options.quality;
    }
    const buffer = await this.requirePage().screenshot(screenshotOptions);
    return {
      buffer: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer),
      mimeType: type === 'jpeg' ? 'image/jpeg' : 'image/png',
    };
  }

  async close(): Promise<void> {
    this.clearNavigationSettleTimer();
    this.clearConsoleFlushTimer();
    this.pendingConsoleEvents.length = 0;
    this.pendingPageErrorEvents.length = 0;
    this.stopDeviceConvergence();

    const automation = this.automation;
    if (!automation) {
      this.detachListeners();
      return;
    }

    this.automation = null;
    await this.stopScreencast();
    this.detachListeners();
    this.page = null;
    this.cdp = null;
    this.eventListeners.clear();
    await automation.close();
  }

  /**
   * 监听上下文级的新页面：`target=_blank` 链接与 `window.open` 都会在这里出现。
   *
   * 实时画面只绑定一个 `Page` + 一个 CDP session，新 target 不会自动进入画面——
   * 用户看到的就是「点了没反应」。内置预览没有标签栏，因此把弹窗的 URL 接回
   * 当前页面（等价于「在当前标签打开」），再关闭弹窗，避免后台堆积。
   */
  private attachContextListeners(page: Page): void {
    const context = page.context();
    const onPage = (popup: Page): void => {
      // `context.newPage()`（自动化主动开页）没有 opener，不能当用户弹窗处理。
      if (popup.opener() === null) return;
      this.popupChain = this.popupChain
        .then(() => this.adoptPopup(popup))
        .catch((error: unknown) => {
          console.warn('[browser-live-session] failed to adopt popup', error);
        });
    };
    context.on('page', onPage);
    this.detachers.push(() => context.off('page', onPage));
  }

  /** 把弹窗导航接回当前预览页；串行执行（见 `popupChain`）。 */
  private async adoptPopup(popup: Page): Promise<void> {
    const url = await waitForPopupUrl(popup);
    await popup.close().catch(() => undefined);
    if (url === null) return;
    const current = this.page;
    if (!current || current.isClosed()) return;
    if (current.url() === url) return;
    await current.goto(url, { waitUntil: 'load' }).catch(() => undefined);
  }

  private attachPageListeners(page: Page): void {
    // console / pageerror 不在这里采：它们是 `Runtime.consoleAPICalled` /
    // `Runtime.exceptionThrown` 的职责（见 `attachCdpListeners`）。两条通道并存时
    // text 与 stack 分属不同事件、只能靠 level 猜配对，因此已收归 CDP 单通道。
    const onRequest = (request: Request): void => {
      this.requestStartTimes.set(request, Date.now());
      this.emitRequest(request);
    };
    page.on('request', onRequest);
    this.detachers.push(() => page.off('request', onRequest));

    const onResponse = (response: Response): void => {
      this.emitResponse(response, response.request());
    };
    page.on('response', onResponse);
    this.detachers.push(() => page.off('response', onResponse));

    const onRequestFailed = (request: Request): void => {
      this.emitRequestFailed(request);
    };
    page.on('requestfailed', onRequestFailed);
    this.detachers.push(() => page.off('requestfailed', onRequestFailed));

    const onFrameNavigated = (frame: Frame): void => {
      this.scheduleNavigation(frame);
    };
    page.on('framenavigated', onFrameNavigated);
    this.detachers.push(() => page.off('framenavigated', onFrameNavigated));
  }

  private attachCdpListeners(cdp: CDPSession): void {
    const onScreencastFrame = (payload: ScreencastFramePayload): void => {
      const convergence = this.deviceConvergence;
      if (convergence) {
        if (convergence.isSettled()) {
          // 收敛结束后立刻摘掉控制器：`readJpegDimensions` 要对整帧 base64 做一次
          // Buffer 解码（O(帧大小)），每帧都跑纯属浪费，帧越大越伤。
          this.deviceConvergence = null;
        } else {
          const bitmap =
            this.screencastOptions.format === 'png'
              ? readPngDimensions(payload.data)
              : readJpegDimensions(payload.data);
          convergence.noteFrame({
            metadataWidth: payload.metadata.deviceWidth,
            metadataHeight: payload.metadata.deviceHeight,
            bitmapWidth: bitmap?.width ?? null,
            bitmapHeight: bitmap?.height ?? null,
          });
        }
      }

      this.emit({
        type: 'screencastFrame',
        data: payload.data,
        deviceWidth: payload.metadata.deviceWidth,
        deviceHeight: payload.metadata.deviceHeight,
        offsetTop: payload.metadata.offsetTop,
        pageScaleFactor: payload.metadata.pageScaleFactor,
        scrollOffsetX: payload.metadata.scrollOffsetX,
        scrollOffsetY: payload.metadata.scrollOffsetY,
        frameSessionId: payload.sessionId,
        timestamp: payload.metadata.timestamp ?? Date.now(),
        // 带上产出这一帧时的页面代次：客户端据此丢弃「属于旧文档」的迟到帧。
        generation: this.navigationGeneration,
      });
    };
    cdp.on('Page.screencastFrame', onScreencastFrame);
    this.detachers.push(() => cdp.off('Page.screencastFrame', onScreencastFrame));

    const onRuntimeConsole = (payload: CdpConsoleApiCalledEvent): void => {
      // text 与 stack 来自同一个 CDP 事件，天然属于同一条日志：不需要 FIFO 配对，
      // 也不存在「同 level 连续多条时错配」这类失败模式。
      const stack = normalizeCdpCallFrames(payload.stackTrace);
      pushBoundedPendingEvent(
        this.pendingConsoleEvents,
        {
          level: normalizeConsoleLevel(payload.type ?? 'log'),
          text: formatConsoleArgs(payload.args),
          timestamp: Date.now(),
          stack: stack.length > 0 ? stack : null,
        },
        PENDING_CONSOLE_EVENT_LIMIT,
      );
      this.scheduleConsoleFlush();
    };
    cdp.on('Runtime.consoleAPICalled', onRuntimeConsole);
    this.detachers.push(() => cdp.off('Runtime.consoleAPICalled', onRuntimeConsole));

    const onRuntimeException = (payload: CdpExceptionThrownEvent): void => {
      const stack = normalizeCdpCallFrames(payload.exceptionDetails?.stackTrace);
      pushBoundedPendingEvent(
        this.pendingPageErrorEvents,
        {
          message: formatExceptionMessage(payload.exceptionDetails),
          timestamp: Date.now(),
          stack: stack.length > 0 ? stack : null,
        },
        PENDING_PAGE_ERROR_EVENT_LIMIT,
      );
      this.scheduleConsoleFlush();
    };
    cdp.on('Runtime.exceptionThrown', onRuntimeException);
    this.detachers.push(() => cdp.off('Runtime.exceptionThrown', onRuntimeException));
  }

  private detachListeners(): void {
    const detachers = this.detachers.splice(0, this.detachers.length);
    for (const detach of detachers) {
      try {
        detach();
      } catch (error) {
        console.warn('[browser-live-session] failed to remove listener', error);
      }
    }
  }

  /**
   * 把 console / pageerror 的 emit 推到下一个宏任务。
   *
   * 单通道之后不再需要「等配对」，延迟的唯一作用是**批量**：首屏日志洪峰时把成百条
   * 事件合并成一轮 `Promise.all`，避免逐条 `await resolveStackFrames` 把网关事件循环
   * 切碎。
   */
  private scheduleConsoleFlush(): void {
    if (this.consoleFlushTimer !== null) {
      return;
    }
    this.consoleFlushTimer = setTimeout(() => {
      this.consoleFlushTimer = null;
      void this.flushPendingEvents();
    }, 0);
  }

  private clearConsoleFlushTimer(): void {
    if (this.consoleFlushTimer === null) {
      return;
    }
    clearTimeout(this.consoleFlushTimer);
    this.consoleFlushTimer = null;
  }

  private async flushPendingEvents(): Promise<void> {
    if (this.flushingPendingEvents) {
      return;
    }
    this.flushingPendingEvents = true;
    try {
      // 循环而不是单次：flush 期间新到达的事件会在下一轮被吃掉，不会滞留在队列里
      // 等下一次 timer（那可能永远不会来——`scheduleConsoleFlush` 在 timer 已存在时
      // 会早退）。
      for (;;) {
        const consoles = this.pendingConsoleEvents.splice(0, CONSOLE_FLUSH_BATCH_LIMIT);
        const pageErrors = this.pendingPageErrorEvents.splice(0, CONSOLE_FLUSH_BATCH_LIMIT);
        if (consoles.length === 0 && pageErrors.length === 0) {
          return;
        }

        // `Promise.all` 保序：source map 解析是并发的，emit 顺序仍是产生顺序。
        const consoleEvents = await Promise.all(
          consoles.map((pending) => this.buildConsoleEvent(pending)),
        );
        for (const event of consoleEvents) {
          this.emit(event);
        }

        const pageErrorEvents = await Promise.all(
          pageErrors.map((pending) => this.buildPageErrorEvent(pending)),
        );
        for (const event of pageErrorEvents) {
          this.emit(event);
        }

        // 还有积压时先让出事件循环：日志洪峰下不能让 CDP / 帧事件被一条长链饿死。
        if (this.pendingConsoleEvents.length > 0 || this.pendingPageErrorEvents.length > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    } finally {
      this.flushingPendingEvents = false;
    }
  }

  /**
   * 构造 console 事件。
   *
   * source map **只对 error 级别**解析：解析要抓脚本、抓 map、跑 `SourceMap.findEntry`，
   * 一次最多 12 帧；而 `log` / `info` / `debug` 在真实页面上是成百上千条的量级，
   * 每条都解析会让网关 CPU 与 WS 带宽一起被日志吃掉，实时画面的帧率随之掉下来。
   * 错误日志才是用户真正会展开看位置的那一档，其余保留 CDP 原始栈。
   */
  private async buildConsoleEvent(
    pending: PendingConsoleEvent,
  ): Promise<Extract<BrowserLiveEvent, { type: 'console' }>> {
    const event: Extract<BrowserLiveEvent, { type: 'console' }> = {
      type: 'console',
      level: pending.level,
      text: pending.text,
      timestamp: pending.timestamp,
      // 带上产出这条日志时的页面代次：客户端据此丢弃「属于上一个页面」的迟到日志。
      generation: this.navigationGeneration,
    };
    if (pending.stack !== null && pending.stack.length > 0) {
      event.stack = pending.stack;
      if (shouldResolveSourceMap(pending.level)) {
        event.sourceMappedStack = await resolveStackFrames(pending.stack);
      }
    }
    return event;
  }

  private async buildPageErrorEvent(
    pending: PendingPageErrorEvent,
  ): Promise<Extract<BrowserLiveEvent, { type: 'pageerror' }>> {
    const event: Extract<BrowserLiveEvent, { type: 'pageerror' }> = {
      type: 'pageerror',
      message: pending.message,
      timestamp: pending.timestamp,
    };
    if (pending.stack !== null && pending.stack.length > 0) {
      event.stack = pending.stack;
      event.sourceMappedStack = await resolveStackFrames(pending.stack);
    }
    return event;
  }

  private async readNodeText(backendNodeId: number): Promise<string> {
    const cdp = this.requireCdp();
    try {
      const resolved = await cdp.send('DOM.resolveNode', { backendNodeId });
      const objectId = resolved.object.objectId;
      if (!objectId) return '';
      const result = await cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { return this.textContent || ""; }',
        returnByValue: true,
      });
      const value = result.result.value;
      return typeof value === 'string' ? value : '';
    } catch (error) {
      console.warn('[browser-live-session] failed to read node text', error);
      return '';
    }
  }

  private requestIdFor(request: Request): string {
    const existing = this.requestIds.get(request);
    if (existing) return existing;
    this.requestIdCounter += 1;
    const next = `req-${this.requestIdCounter}`;
    this.requestIds.set(request, next);
    return next;
  }

  private emitRequest(request: Request): void {
    this.emit({
      type: 'network',
      phase: 'request',
      requestId: this.requestIdFor(request),
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      requestHeadersSanitized: sanitizeHeaders(request.headers()),
      generation: this.navigationGeneration,
    });
  }

  private emitResponse(response: Response, request: Request): void {
    const startedAt = this.requestStartTimes.get(request);
    this.emit({
      type: 'network',
      phase: 'response',
      requestId: this.requestIdFor(request),
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      status: response.status(),
      statusText: response.statusText(),
      durationMs: startedAt === undefined ? undefined : Date.now() - startedAt,
      responseHeadersSanitized: sanitizeHeaders(response.headers()),
    });
  }

  private emitRequestFailed(request: Request): void {
    const startedAt = this.requestStartTimes.get(request);
    const failure = request.failure();
    this.emit({
      type: 'network',
      phase: 'failed',
      requestId: this.requestIdFor(request),
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      durationMs: startedAt === undefined ? undefined : Date.now() - startedAt,
      ...(failure ? { errorText: failure.errorText } : {}),
      generation: this.navigationGeneration,
    });
  }

  private scheduleNavigation(frame: Frame): void {
    const page = this.page;
    if (!page || frame !== page.mainFrame()) return;

    this.navigationGeneration += 1;
    const generation = this.navigationGeneration;
    const url = frame.url();

    this.clearNavigationSettleTimer();
    this.navigationSettleTimer = setTimeout(() => {
      this.navigationSettleTimer = null;
      void this.emitNavigation(generation, url);
    }, NAVIGATION_SETTLE_DELAY_MS);
  }

  private clearNavigationSettleTimer(): void {
    if (this.navigationSettleTimer === null) return;
    clearTimeout(this.navigationSettleTimer);
    this.navigationSettleTimer = null;
  }

  private async emitNavigation(generation: number, url: string): Promise<void> {
    const page = this.page;
    if (!page || generation !== this.navigationGeneration) return;

    const title = await this.readTitleAfterNavigation(page);

    if (generation !== this.navigationGeneration) return;
    // 带上**精确**代次：客户端据此设置可接受门槛，不必靠「上一代 + 1」猜测
    // （猜高了会把后续所有帧拒收，画面永久空白）。
    this.emit({ type: 'nav', url, title, timestamp: Date.now(), generation });
  }

  private async readTitleAfterNavigation(page: Page): Promise<string> {
    try {
      return await page.title();
    } catch (error) {
      if (isNavigationContextError(error)) {
        console.debug(error instanceof Error ? error.message : String(error));
      } else {
        console.warn('[browser-live-session] failed to read page title after navigation', error);
      }
    }

    await new Promise<void>((resolve) => {
      setTimeout(() => resolve(), NAVIGATION_TITLE_RETRY_DELAY_MS);
    });

    try {
      return await page.title();
    } catch {
      return '';
    }
  }

  private emit(event: BrowserLiveEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn('[browser-live-session] event listener threw', error);
      }
    }
  }

  private async resolveNodeSelector(input: NodeSelectorInput): Promise<NodeSelectorResolution> {
    const page = this.requirePage();
    const tagName = input.nodeName.toLowerCase();
    const candidates: SelectorCandidate[] = [];

    const testId = input.attributes['data-testid'];
    if (testId !== undefined && testId !== '') {
      candidates.push({
        strategy: 'data-testid',
        selector: `[data-testid="${escapeDoubleQuotedValue(testId)}"]`,
      });
    }

    const id = input.attributes['id'];
    if (id !== undefined && id !== '') {
      candidates.push({
        strategy: 'id',
        selector: `[id="${escapeDoubleQuotedValue(id)}"]`,
      });
    }

    const roleNameSelector = buildRoleNameSelector(tagName, input.attributes, input.text);
    if (roleNameSelector !== null) {
      candidates.push({ strategy: 'role-name', selector: roleNameSelector });
    }

    for (const candidate of candidates) {
      if ((await countSelectorMatches(page, candidate.selector)) === 1) {
        return {
          selectorHint: candidate.selector,
          selectorStrategy: candidate.strategy,
          selectorUnique: true,
        };
      }
    }

    const cssPath = (await this.buildCssPathFromPoint(input.x, input.y)) ?? tagName;
    const cssPathUnique = (await countSelectorMatches(page, cssPath)) === 1;
    return {
      selectorHint: cssPath,
      selectorStrategy: 'css-path',
      selectorUnique: cssPathUnique,
    };
  }

  private async buildCssPathFromPoint(x: number, y: number): Promise<string | null> {
    const page = this.requirePage();
    return await page.evaluate(
      (point: { x: number; y: number }): string | null => {
        const target = document.elementFromPoint(point.x, point.y);
        if (!target) return null;
        const segments: string[] = [];
        let current: Element | null = target;
        while (current) {
          const element: Element = current;
          const tag = element.tagName.toLowerCase();
          const parent: Element | null = element.parentElement;
          if (!parent) {
            segments.unshift(tag);
            break;
          }
          const sameTagSiblings = Array.from(parent.children).filter(
            (child) => child.tagName === element.tagName,
          );
          const index = sameTagSiblings.indexOf(element) + 1;
          segments.unshift(`${tag}:nth-of-type(${index})`);
          current = parent;
        }
        return segments.length > 0 ? segments.join(' > ') : null;
      },
      { x, y },
    );
  }

  private requirePage(): Page {
    if (!this.page) {
      throw new BrowserAutomationError('Browser live session is not started. Call start() first.');
    }
    return this.page;
  }

  private requireCdp(): CDPSession {
    if (!this.cdp) {
      throw new BrowserAutomationError('Browser live session is not started. Call start() first.');
    }
    return this.cdp;
  }
}

async function closeQuietly(automation: DesktopBrowserAutomation): Promise<void> {
  try {
    await automation.close();
  } catch (error) {
    console.warn('[browser-live-session] failed to close automation after start failure', error);
  }
}

/**
 * 等弹窗拿到真实 URL。
 *
 * `window.open()` 刚创建时往往还是 `about:blank`，目标地址要等一次导航才出现。
 * 轮询 `page.url()` 比等 `framenavigated` 更稳：同步 `window.open(url)` 时事件
 * 可能在我们挂上监听之前就已经发生了。
 */
/** 把 JS 求值结果归一成合法的滚动指标（字段缺失 / 非数字一律按 0 处理）。 */
function normalizeScrollMetrics(value: unknown): BrowserLiveScrollMetrics {
  if (typeof value !== 'object' || value === null) {
    return EMPTY_SCROLL_METRICS;
  }
  const record = value as Record<string, unknown>;
  return {
    scrollY: readNonNegativeNumber(record['scrollY']),
    maxScrollY: readNonNegativeNumber(record['maxScrollY']),
    viewportHeight: readNonNegativeNumber(record['viewportHeight']),
    contentHeight: readNonNegativeNumber(record['contentHeight']),
  };
}

function readNonNegativeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

async function waitForPopupUrl(page: Page, timeoutMs = 3_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const url = page.url();
      if (url.length > 0 && url !== 'about:blank') {
        return url;
      }
    } catch {
      // 页面在等待期间被关闭：下面的 sleep 会继续到超时，最终返回 null。
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}
