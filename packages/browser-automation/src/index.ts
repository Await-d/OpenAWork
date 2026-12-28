import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  chromium,
  firefox,
  webkit,
  type CDPSession,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type BrowserType,
  type Cookie,
  type Geolocation,
  type LaunchOptions,
  type Locator,
  type Page,
  type PageScreenshotOptions,
  type Request,
  type Response,
  type ViewportSize,
} from 'playwright';

import {
  A11yRefStore,
  buildCompactA11ySnapshot,
  UNIQUE_SELECTOR_FUNCTION,
  type BrowserA11yCompactSnapshot,
  type CdpA11yNodeInput,
} from './a11y-refs.js';
import { withHeadedEnvOverride } from './launch-options.js';
import {
  pairNetworkRequests,
  trimPendingNetworkState,
  type PendingCdpRequest,
  type PendingNetworkMatch,
} from './network-pairing.js';

export type SupportedBrowserEngine = 'chromium' | 'firefox' | 'webkit';

export interface StartBrowserAutomationOptions {
  engine?: SupportedBrowserEngine;
  launchOptions?: LaunchOptions;
  contextOptions?: BrowserContextOptions;
  /**
   * 可选：把浏览器上下文状态（cookies / localStorage）持久化到该 JSON 文件，
   * 下次启动时自动恢复；关闭会话时原子写回（0600 权限）。缺省不持久化。
   */
  storageStatePath?: string;
  startUrl?: string;
}

export interface NavigateOptions {
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
  timeout?: number;
}

export interface WaitForSelectorOptions {
  state?: 'attached' | 'detached' | 'visible' | 'hidden';
  timeout?: number;
}

export interface TypeTextOptions {
  delay?: number;
}

export interface FillOptions {
  timeout?: number;
  force?: boolean;
}

export interface ClickOptions {
  timeout?: number;
  force?: boolean;
  clickCount?: number;
  delay?: number;
  button?: 'left' | 'right' | 'middle';
}

export interface SelectOptions {
  timeout?: number;
}

export interface BrowserAutomationSnapshot {
  currentPageId: string;
  openPages: string[];
  url: string;
  title: string;
}

export interface EvaluatePageFunctionResult<T> {
  value: T;
}

/** 控制台消息级别（已把 Playwright 的 `warning` 归一为 `warn`）。 */
export type BrowserAutomationConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

export interface BrowserAutomationConsoleSource {
  readonly url: string;
  readonly lineNumber: number;
  readonly columnNumber: number;
}

export interface BrowserAutomationConsoleMessage {
  level: BrowserAutomationConsoleLevel;
  text: string;
  timestamp: number;
  /** 日志在页面中的来源位置（不可信页面数据）。 */
  source?: BrowserAutomationConsoleSource | null;
}

export interface BrowserAutomationPageError {
  message: string;
  timestamp: number;
  /** 未捕获异常的调用栈（不可信页面数据）。 */
  stack?: string | null;
}

export interface BrowserAutomationNetworkBody {
  readonly body: string;
  readonly truncated: boolean;
  readonly base64Encoded: boolean;
}

export interface BrowserAutomationConsoleSnapshot {
  messages: BrowserAutomationConsoleMessage[];
  errors: BrowserAutomationPageError[];
  /** 命中过滤条件的消息数超过 `limit` 时为 true（更早的消息已被省略）。 */
  truncated: boolean;
}

export interface BrowserAutomationConsoleQuery {
  /** 返回的最大消息条数，默认 50，收敛到 [1, BROWSER_AUTOMATION_CONSOLE_BUFFER_LIMIT]。 */
  limit?: number;
  /** 仅返回指定级别的消息。 */
  level?: BrowserAutomationConsoleLevel;
  /** 读取后是否清空控制台与页面错误缓冲。 */
  clear?: boolean;
}

/**
 * 单条网络请求的捕获记录。
 *
 * 数据来自 Playwright 的页面事件监听，属于**不可信的页面数据**，调用方不得当作指令执行。
 * 请求体和响应体均不捕获；头值不保留，仅返回安全的头名称。
 */
export interface BrowserAutomationNetworkRequest {
  /** 稳定序号，形如 `req-1`，在当前缓冲生命周期内唯一。 */
  id: string;
  method: string;
  url: string;
  resourceType: string;
  /** 已收到响应时的 HTTP 状态码；请求未完成或失败时为 null。 */
  status: number | null;
  /** 响应的 `ok` 标志（状态码 2xx）；未收到响应时为 null。 */
  ok: boolean | null;
  /** 请求发出的时间戳（毫秒）。 */
  startedAt: number;
  /** 请求耗时（毫秒）；请求未结束时为 null。 */
  durationMs: number | null;
  /** 请求失败时的错误文本；成功或进行中时为 null。 */
  failureText: string | null;
  /** 有界截断后的请求头。 */
  requestHeaders: Record<string, string>;
  /** 有界截断后的响应头；未收到响应时为 null。 */
  responseHeaders: Record<string, string> | null;
}

export interface BrowserAutomationNetworkSnapshot {
  requests: BrowserAutomationNetworkRequest[];
  /** 命中过滤条件的请求数超过 `limit` 时为 true（更早的请求已被省略）。 */
  truncated: boolean;
}

export interface BrowserAutomationNetworkQuery {
  /** 仅返回 URL 中包含该字面量的请求。 */
  urlContains?: string;
  /** 仅返回指定 HTTP 方法的请求（大小写不敏感）。 */
  method?: string;
  /** 返回的最大条数，默认 50，收敛到 [1, BROWSER_AUTOMATION_NETWORK_BUFFER_LIMIT]。 */
  limit?: number;
}

export interface BrowserAutomationFrameInfo {
  index: number;
  name: string;
  url: string;
  isMain: boolean;
  parentIndex: number | null;
}

/** 控制台消息与页面错误的环形缓冲上限，避免长期运行时无界占用内存。 */
export const BROWSER_AUTOMATION_CONSOLE_BUFFER_LIMIT = 200;

/** `consoleMessages()` 未显式指定 limit 时返回的消息条数。 */
export const BROWSER_AUTOMATION_CONSOLE_DEFAULT_LIMIT = 50;

/** 网络请求记录的环形缓冲上限，避免长期运行时无界占用内存。 */
export const BROWSER_AUTOMATION_NETWORK_BUFFER_LIMIT = 200;

/** `networkRequests()` 未显式指定 limit 时返回的请求条数。 */
export const BROWSER_AUTOMATION_NETWORK_DEFAULT_LIMIT = 50;

/** 按需读取单条网络响应体的字符上限。 */
export const BROWSER_AUTOMATION_NETWORK_BODY_LIMIT = 32768;

/** 单条记录保留的请求头/响应头条数上限。 */
export const BROWSER_AUTOMATION_NETWORK_HEADER_COUNT_LIMIT = 32;

export class BrowserAutomationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserAutomationError';
  }
}

function resolveBrowserType(engine: SupportedBrowserEngine): BrowserType {
  switch (engine) {
    case 'chromium':
      return chromium;
    case 'firefox':
      return firefox;
    case 'webkit':
      return webkit;
    default:
      throw new BrowserAutomationError(`Unsupported browser engine: ${String(engine)}`);
  }
}

/** 把 Playwright 的 console 消息类型归一为固定的五档级别。 */
function normalizeConsoleLevel(type: string): BrowserAutomationConsoleLevel {
  switch (type) {
    case 'warning':
      return 'warn';
    case 'info':
      return 'info';
    case 'warn':
      return 'warn';
    case 'error':
      return 'error';
    case 'debug':
      return 'debug';
    default:
      return 'log';
  }
}

/** 向有界环形缓冲追加元素，超出上限时丢弃最旧的元素。 */
function pushBounded<T>(buffer: T[], value: T, limit: number): void {
  buffer.push(value);
  if (buffer.length > limit) {
    buffer.shift();
  }
}

/** 只保留诊断头的名称，绝不保留可能包含凭据的头值。 */
function boundNetworkHeaders(headers: Record<string, string>): Record<string, string> {
  const bounded: Record<string, string> = {};
  for (const name of Object.keys(headers).slice(0, BROWSER_AUTOMATION_NETWORK_HEADER_COUNT_LIMIT)) {
    if (/^(accept|content-type|content-length|cache-control|content-encoding)$/i.test(name)) {
      bounded[name] = '[omitted]';
    }
  }
  return bounded;
}

function sanitizeNetworkUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return url.protocol;
  }
  url.username = '';
  url.password = '';
  url.pathname = '/';
  url.search = '';
  url.hash = '';
  return url.toString();
}

async function readStorageStateFile(
  path: string,
): Promise<BrowserContextOptions['storageState'] | undefined> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as BrowserContextOptions['storageState'];
    }
  } catch {
    // 首次启动没有状态文件，或文件损坏：按空状态启动，不阻塞会话。
  }
  return undefined;
}

export class DesktopBrowserAutomation {
  private readonly engine: SupportedBrowserEngine;
  private readonly launchOptions: LaunchOptions;
  private readonly initialContextOptions: BrowserContextOptions;
  private readonly storageStatePath: string | null;

  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private pageCounter = 0;
  private currentPageId: string | null = null;
  private readonly pageById = new Map<string, Page>();
  private readonly consoleMessageBuffer: BrowserAutomationConsoleMessage[] = [];
  private readonly pageErrorBuffer: BrowserAutomationPageError[] = [];
  private readonly networkRequestBuffer: BrowserAutomationNetworkRequest[] = [];
  private networkRequestCounter = 0;
  /** 每次 a11y 快照递增；引用与 generation 绑定，页面切换/导航后旧引用失效。 */
  private readonly a11yRefStore = new A11yRefStore();
  private readonly cdpSessionByPage = new Map<Page, CDPSession>();
  /**
   * CDP 与 Playwright 是两条独立事件通道，到达顺序不保证；
   * 这里分别缓存两侧待配对项，按 `METHOD + URL` 与时间邻近度做双向配对。
   */
  private readonly pendingCdpRequests: PendingCdpRequest[] = [];
  private readonly pendingNetworkMatches = new Map<string, PendingNetworkMatch>();
  private readonly cdpRequestIdByRecordId = new Map<string, string>();

  constructor(options: StartBrowserAutomationOptions = {}) {
    this.engine = options.engine ?? 'chromium';
    this.launchOptions = withHeadedEnvOverride(options.launchOptions ?? {});
    this.initialContextOptions = options.contextOptions ?? {};
    this.storageStatePath = options.storageStatePath?.trim() || null;
  }

  private async buildContextOptions(
    overrides?: BrowserContextOptions,
  ): Promise<BrowserContextOptions> {
    const contextOptions: BrowserContextOptions = {
      ...(overrides ?? this.initialContextOptions),
    };
    if (contextOptions.storageState === undefined && this.storageStatePath !== null) {
      const saved = await readStorageStateFile(this.storageStatePath);
      if (saved !== undefined) {
        contextOptions.storageState = saved;
      }
    }
    return contextOptions;
  }

  private async persistStorageState(context: BrowserContext | null): Promise<void> {
    const path = this.storageStatePath;
    if (path === null || context === null) return;
    const tmpPath = `${path}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true });
      // 先以 0600 建出临时文件，Playwright 覆写时保留权限，避免 cookie 短暂可被其他用户读取。
      await writeFile(tmpPath, '', { mode: 0o600 });
      await context.storageState({ path: tmpPath });
      await rename(tmpPath, path);
      await chmod(path, 0o600).catch(() => undefined);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      console.warn('[browser-automation] failed to persist browser storage state', error);
    }
  }

  async start(startUrl?: string): Promise<void> {
    if (this.browser || this.context) {
      throw new BrowserAutomationError('Browser automation is already started.');
    }

    const browserType = resolveBrowserType(this.engine);
    this.browser = await browserType.launch(this.launchOptions);
    this.context = await this.browser.newContext(await this.buildContextOptions());

    const page = await this.context.newPage();
    const pageId = await this.registerPage(page);
    this.currentPageId = pageId;

    const targetUrl = startUrl;
    if (targetUrl) {
      await page.goto(targetUrl, { waitUntil: 'load' });
    }
  }

  async restart(options: StartBrowserAutomationOptions = {}): Promise<void> {
    await this.close();
    this.browser = await resolveBrowserType(options.engine ?? this.engine).launch(
      withHeadedEnvOverride(options.launchOptions ?? this.launchOptions),
    );
    this.context = await this.browser.newContext(
      await this.buildContextOptions(options.contextOptions),
    );
    const page = await this.context.newPage();
    this.currentPageId = await this.registerPage(page);
    if (options.startUrl) {
      await page.goto(options.startUrl, { waitUntil: 'load' });
    }
  }

  async close(): Promise<void> {
    const browser = this.browser;
    const context = this.context;
    this.browser = null;
    this.context = null;
    this.pageCounter = 0;
    this.currentPageId = null;
    this.pageById.clear();
    this.consoleMessageBuffer.length = 0;
    this.pageErrorBuffer.length = 0;
    this.networkRequestBuffer.length = 0;
    this.invalidateA11yRefs();
    this.cdpSessionByPage.clear();
    this.pendingCdpRequests.length = 0;
    this.pendingNetworkMatches.clear();
    this.cdpRequestIdByRecordId.clear();

    await this.persistStorageState(context);

    if (browser) {
      await browser.close();
    }
  }

  isStarted(): boolean {
    return Boolean(this.browser && this.context);
  }

  getEngine(): SupportedBrowserEngine {
    return this.engine;
  }

  /**
   * 获取当前活跃的 Playwright `Page` 实例。
   *
   * 该方法供包内的实时会话（`BrowserLiveSession`）复用底层页面使用，
   * 不属于跨进程代理协议的一部分，因此不会出现在 `BrowserProxyCommand` 中。
   *
   * @throws {BrowserAutomationError} 当自动化尚未启动、当前页面缺失或页面已失效时抛出。
   */
  getCurrentPage(): Page {
    return this.requirePage();
  }

  async newPage(url?: string): Promise<string> {
    const context = this.requireContext();
    const page = await context.newPage();
    const pageId = await this.registerPage(page);
    this.currentPageId = pageId;
    this.invalidateA11yRefs();

    if (url) {
      await page.goto(url, { waitUntil: 'load' });
    }

    return pageId;
  }

  listPageIds(): string[] {
    return [...this.pageById.keys()];
  }

  switchToPage(pageId: string): void {
    if (!this.pageById.has(pageId)) {
      throw new BrowserAutomationError(`Page not found: ${pageId}`);
    }
    if (this.currentPageId !== pageId) {
      this.invalidateA11yRefs();
    }
    this.currentPageId = pageId;
  }

  async closePage(pageId: string): Promise<void> {
    const page = this.pageById.get(pageId);
    if (!page) return;

    this.pageById.delete(pageId);
    this.cdpSessionByPage.delete(page);
    this.invalidateA11yRefs();
    if (this.currentPageId === pageId) {
      this.currentPageId = this.pageById.size > 0 ? (this.listPageIds()[0] ?? null) : null;
    }

    await page.close();
  }

  currentUrl(): string {
    return this.requirePage().url();
  }

  async currentTitle(): Promise<string> {
    return this.requirePage().title();
  }

  async content(): Promise<string> {
    return this.requirePage().content();
  }

  async snapshot(): Promise<BrowserAutomationSnapshot> {
    const page = this.requirePage();
    const currentPageId = this.requireCurrentPageId();
    return {
      currentPageId,
      openPages: this.listPageIds(),
      url: page.url(),
      title: await page.title(),
    };
  }

  /** 导航/切页/关页后清空引用表，使旧 `@eN` 一律失效。 */
  invalidateA11yRefs(): void {
    this.a11yRefStore.invalidate();
  }

  /**
   * 读取当前页面的紧凑无障碍快照，并把 `@eN` → `backendDOMNodeId` 映射保存在运行时内。
   *
   * 每次调用都会递增 generation 并重置引用表；旧引用必须重新快照后再使用。
   */
  async a11ySnapshot(
    options: { readonly maxNodes?: number; readonly maxDepth?: number } = {},
  ): Promise<BrowserA11yCompactSnapshot & { readonly generation: number }> {
    const cdp = await this.requireCdpSession();
    await cdp.send('Accessibility.enable');
    const response = (await cdp.send('Accessibility.getFullAXTree')) as {
      nodes?: CdpA11yNodeInput[];
    };
    const compact = buildCompactA11ySnapshot(response.nodes ?? [], options);
    const generation = this.a11yRefStore.replace(compact.refs);
    return { ...compact, generation };
  }

  /** 把 `@eN` 引用解析为当前页面内稳定的 CSS 选择器，供 Playwright locator 使用。 */
  async resolveRefToSelector(ref: string): Promise<string> {
    const entry = this.a11yRefStore.get(ref);
    if (!entry) {
      throw new BrowserAutomationError(
        `元素引用 ${ref} 已失效（页面可能已变化或未重新快照），请先调用 a11y_snapshot 获取最新引用`,
      );
    }
    if (entry.selector) {
      return entry.selector;
    }

    const cdp = await this.requireCdpSession();
    const resolved = (await cdp.send('DOM.resolveNode', {
      backendNodeId: entry.backendDOMNodeId,
    })) as { object?: { objectId?: string } };
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      throw new BrowserAutomationError(
        `元素引用 ${ref} 无法定位到当前主文档节点（可能来自 iframe 或已移除），请改用 selector 或重新快照`,
      );
    }
    const evaluated = (await cdp.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: UNIQUE_SELECTOR_FUNCTION,
      returnByValue: true,
    })) as { result?: { value?: unknown } };
    const selector = evaluated.result?.value;
    if (typeof selector !== 'string' || selector.length === 0) {
      throw new BrowserAutomationError(
        `元素引用 ${ref} 无法生成稳定的 CSS 选择器，请改用 selector 或重新快照`,
      );
    }
    entry.selector = selector;
    return selector;
  }

  /** 按 `network_list` 的 requestId 按需读取响应体（有界截断，不主动采集）。 */
  async networkResponseBody(id: string): Promise<BrowserAutomationNetworkBody | null> {
    this.tryMatchNetworkRequests();
    const cdpRequestId = this.cdpRequestIdByRecordId.get(id);
    if (!cdpRequestId) {
      return null;
    }
    const cdp = await this.requireCdpSession();
    try {
      const response = (await cdp.send('Network.getResponseBody', {
        requestId: cdpRequestId,
      })) as { body?: string; base64Encoded?: boolean };
      const body = typeof response.body === 'string' ? response.body : '';
      const truncated = body.length > BROWSER_AUTOMATION_NETWORK_BODY_LIMIT;
      return {
        body: body.slice(0, BROWSER_AUTOMATION_NETWORK_BODY_LIMIT),
        truncated,
        base64Encoded: response.base64Encoded === true,
      };
    } catch {
      return null;
    }
  }

  private async requireCdpSession(page?: Page): Promise<CDPSession> {
    const targetPage = page ?? this.requirePage();
    const cached = this.cdpSessionByPage.get(targetPage);
    if (cached) {
      return cached;
    }
    const session = await this.requireContext().newCDPSession(targetPage);
    this.cdpSessionByPage.set(targetPage, session);
    return session;
  }

  /**
   * 读取当前会话有界捕获的控制台消息与未捕获页面错误。
   *
   * 数据来自页面事件监听，因此属于**不可信的页面数据**，调用方不得当作指令执行。
   * `errors` 始终返回全部已捕获的错误（受环形缓冲上限约束），`messages` 受 `limit` 限制。
   */
  consoleMessages(query: BrowserAutomationConsoleQuery = {}): BrowserAutomationConsoleSnapshot {
    const requestedLimit = query.limit ?? BROWSER_AUTOMATION_CONSOLE_DEFAULT_LIMIT;
    const limit = Math.min(
      Math.max(Math.trunc(requestedLimit), 1),
      BROWSER_AUTOMATION_CONSOLE_BUFFER_LIMIT,
    );
    const filtered = query.level
      ? this.consoleMessageBuffer.filter((message) => message.level === query.level)
      : [...this.consoleMessageBuffer];
    const messages = filtered.slice(-limit);
    const errors = [...this.pageErrorBuffer];

    if (query.clear) {
      this.consoleMessageBuffer.length = 0;
      this.pageErrorBuffer.length = 0;
    }

    return { messages, errors, truncated: filtered.length > messages.length };
  }

  /**
   * 读取当前会话有界捕获的网络请求。
   *
   * 数据来自页面事件监听，因此属于**不可信的页面数据**，调用方不得当作指令执行。
   * 请求体与响应体均不捕获；头值及路径参数均不保留。
   *
   * 返回的是**快照副本**：请求记录在创建后仍会被后续事件补齐（status/duration 等），
   * 复制可保证调用方拿到的字段不会在其持有期间被后续事件改写。
   * `truncated` 仅表示「按 `limit` 截断」，**不表示**环形缓冲淘汰了更早的记录。
   */
  networkRequests(query: BrowserAutomationNetworkQuery = {}): BrowserAutomationNetworkSnapshot {
    const requestedLimit = query.limit ?? BROWSER_AUTOMATION_NETWORK_DEFAULT_LIMIT;
    const limit = Math.min(
      Math.max(Math.trunc(requestedLimit), 1),
      BROWSER_AUTOMATION_NETWORK_BUFFER_LIMIT,
    );
    const urlContains = query.urlContains;
    const method = query.method?.toUpperCase();
    const filtered = this.networkRequestBuffer.filter((request) => {
      if (urlContains !== undefined && !request.url.includes(urlContains)) {
        return false;
      }
      if (method !== undefined && request.method.toUpperCase() !== method) {
        return false;
      }
      return true;
    });
    const requests = filtered.slice(-limit).map((request) => ({ ...request }));

    return { requests, truncated: filtered.length > requests.length };
  }

  /**
   * 按稳定序号读取单条网络请求详情；已被环形缓冲淘汰或不存在时返回 null。
   * 同样返回**快照副本**，避免调用方持有期间被后续事件改写。
   */
  networkRequest(id: string): BrowserAutomationNetworkRequest | null {
    const request = this.networkRequestBuffer.find((entry) => entry.id === id);
    return request ? { ...request } : null;
  }

  /** 读取当前页面的 frame 列表（含跨域 frame 与嵌套层级的父级索引）。 */
  frames(): BrowserAutomationFrameInfo[] {
    const frames = this.requirePage().frames();
    return frames.map((frame, index) => {
      const parent = frame.parentFrame();
      const parentIndex = parent ? frames.indexOf(parent) : -1;
      return {
        index,
        name: frame.name(),
        url: frame.url(),
        isMain: parent === null,
        parentIndex: parentIndex >= 0 ? parentIndex : null,
      };
    });
  }

  async goto(url: string, options: NavigateOptions = {}): Promise<Response | null> {
    this.invalidateA11yRefs();
    return this.requirePage().goto(url, options);
  }

  async reload(options: NavigateOptions = {}): Promise<Response | null> {
    this.invalidateA11yRefs();
    return this.requirePage().reload(options);
  }

  async goBack(options: NavigateOptions = {}): Promise<Response | null> {
    this.invalidateA11yRefs();
    return this.requirePage().goBack(options);
  }

  async goForward(options: NavigateOptions = {}): Promise<Response | null> {
    this.invalidateA11yRefs();
    return this.requirePage().goForward(options);
  }

  async waitForNavigation(options: NavigateOptions = {}): Promise<Response | null> {
    this.invalidateA11yRefs();
    return this.requirePage().waitForNavigation(options);
  }

  async waitForSelector(selector: string, options: WaitForSelectorOptions = {}): Promise<void> {
    await this.requirePage().waitForSelector(selector, options);
  }

  async waitForTimeout(ms: number): Promise<void> {
    await this.requirePage().waitForTimeout(ms);
  }

  async click(selector: string, options: ClickOptions = {}): Promise<void> {
    await this.requirePage().click(selector, options);
  }

  async dblClick(selector: string, options: Omit<ClickOptions, 'clickCount'> = {}): Promise<void> {
    await this.click(selector, { ...options, clickCount: 2 });
  }

  async fill(selector: string, value: string, options: FillOptions = {}): Promise<void> {
    await this.requirePage().fill(selector, value, options);
  }

  async type(selector: string, value: string, options: TypeTextOptions = {}): Promise<void> {
    await this.requirePage().type(selector, value, options);
  }

  async press(
    selector: string | undefined,
    key: string,
    options: TypeTextOptions = {},
  ): Promise<void> {
    if (selector) {
      await this.requirePage().press(selector, key, options);
      return;
    }
    await this.requirePage().keyboard.press(key, options);
  }

  async check(selector: string, options: ClickOptions = {}): Promise<void> {
    await this.requirePage().check(selector, options);
  }

  async uncheck(selector: string, options: ClickOptions = {}): Promise<void> {
    await this.requirePage().uncheck(selector, options);
  }

  async hover(
    selector: string,
    options: Omit<ClickOptions, 'clickCount' | 'button' | 'delay'> = {},
  ): Promise<void> {
    await this.requirePage().hover(selector, options);
  }

  async focus(selector: string): Promise<void> {
    await this.requirePage().focus(selector);
  }

  async selectOption(
    selector: string,
    values: string | string[],
    options: SelectOptions = {},
  ): Promise<string[]> {
    const optionValues = Array.isArray(values) ? values : [values];
    return this.requirePage().selectOption(selector, optionValues, options);
  }

  async textContent(selector: string): Promise<string | null> {
    return this.requirePage().textContent(selector);
  }

  async innerText(selector: string): Promise<string> {
    return this.requirePage().innerText(selector);
  }

  async getAttribute(selector: string, name: string): Promise<string | null> {
    return this.requirePage().getAttribute(selector, name);
  }

  locator(selector: string): Locator {
    return this.requirePage().locator(selector);
  }

  async evaluate<T>(
    fn: string | ((...args: unknown[]) => T | Promise<T>),
    ...args: unknown[]
  ): Promise<T> {
    const source = typeof fn === 'string' ? fn : fn.toString();

    return this.requirePage().evaluate(
      (payload: { source: string; passedArgs: unknown[] }) => {
        const { source: fnSource, passedArgs } = payload;
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const wrapped = new Function('argv', `return (${fnSource})(...argv);`) as (
          argv: unknown[],
        ) => T;
        return wrapped(passedArgs);
      },
      { source, passedArgs: args },
    );
  }

  async evaluateSerialized<T>(
    fn: (...args: unknown[]) => T | Promise<T>,
    ...args: unknown[]
  ): Promise<EvaluatePageFunctionResult<T>> {
    const value = await this.evaluate(fn, ...args);
    return { value };
  }

  async screenshot(
    options: PageScreenshotOptions & { selector?: string } = {},
  ): Promise<string | Uint8Array> {
    const { selector, ...screenshotOptions } = options;
    if (screenshotOptions.quality !== undefined && screenshotOptions.type !== 'jpeg') {
      throw new BrowserAutomationError('quality 仅支持 jpeg 截图（type 需设为 jpeg）');
    }
    const result = selector
      ? await this.requirePage().locator(selector).screenshot({
          type: screenshotOptions.type,
          quality: screenshotOptions.quality,
          omitBackground: screenshotOptions.omitBackground,
          timeout: screenshotOptions.timeout,
          animations: screenshotOptions.animations,
          scale: screenshotOptions.scale,
          path: screenshotOptions.path,
          caret: screenshotOptions.caret,
          mask: screenshotOptions.mask,
          maskColor: screenshotOptions.maskColor,
          style: screenshotOptions.style,
        })
      : await this.requirePage().screenshot(screenshotOptions);
    if (options.path) {
      return String(options.path);
    }
    return result;
  }

  async boundingBox(
    selector: string,
  ): Promise<{ x: number; y: number; width: number; height: number } | null> {
    return this.requirePage().locator(selector).boundingBox();
  }

  async dragAndDrop(fromSelector: string, toSelector: string): Promise<void> {
    await this.requirePage().dragAndDrop(fromSelector, toSelector);
  }

  async insertText(text: string): Promise<void> {
    await this.requirePage().keyboard.insertText(text);
  }

  async setViewportSize(size: ViewportSize): Promise<void> {
    await this.requirePage().setViewportSize(size);
  }

  async setUserAgent(userAgent: string): Promise<void> {
    const context = this.requireContext();
    const currentPage = this.requirePage();
    const url = currentPage.url();

    const cookies = await context.cookies();
    const storageState = await context.storageState();

    await context.close();

    this.context = await this.requireBrowser().newContext({
      ...this.initialContextOptions,
      userAgent,
      storageState,
    });

    if (cookies.length > 0) {
      await this.context.addCookies(cookies);
    }

    const page = await this.context.newPage();
    this.pageById.clear();
    this.cdpSessionByPage.clear();
    this.pendingCdpRequests.length = 0;
    this.pendingNetworkMatches.clear();
    this.cdpRequestIdByRecordId.clear();
    this.invalidateA11yRefs();
    const pageId = await this.registerPage(page);
    this.currentPageId = pageId;

    if (url) {
      await page.goto(url, { waitUntil: 'load' });
    }
  }

  async cookies(urls?: string | string[]): Promise<Cookie[]> {
    const context = this.requireContext();
    if (!urls) {
      return context.cookies();
    }
    const value = Array.isArray(urls) ? urls : [urls];
    return context.cookies(value);
  }

  async setCookies(cookies: Cookie[]): Promise<void> {
    await this.requireContext().addCookies(cookies);
  }

  async clearCookies(): Promise<void> {
    await this.requireContext().clearCookies();
  }

  async setGeolocation(geolocation: Geolocation | null): Promise<void> {
    await this.requireContext().setGeolocation(geolocation);
  }

  private async registerPage(page: Page): Promise<string> {
    const pageId = `page-${++this.pageCounter}`;
    this.pageById.set(pageId, page);

    page.on('close', () => {
      this.pageById.delete(pageId);
      this.cdpSessionByPage.delete(page);
      this.invalidateA11yRefs();
      if (this.currentPageId === pageId) {
        this.currentPageId = this.pageById.size > 0 ? (this.listPageIds()[0] ?? null) : null;
      }
    });

    page.on('console', (message) => {
      const location = message.location();
      pushBounded(
        this.consoleMessageBuffer,
        {
          level: normalizeConsoleLevel(message.type()),
          text: message.text(),
          timestamp: Date.now(),
          source: location
            ? {
                url: location.url,
                lineNumber: location.lineNumber,
                columnNumber: location.columnNumber,
              }
            : null,
        },
        BROWSER_AUTOMATION_CONSOLE_BUFFER_LIMIT,
      );
    });

    page.on('pageerror', (error) => {
      pushBounded(
        this.pageErrorBuffer,
        {
          message: error.message,
          timestamp: Date.now(),
          stack: typeof error.stack === 'string' ? error.stack.slice(0, 2000) : null,
        },
        BROWSER_AUTOMATION_CONSOLE_BUFFER_LIMIT,
      );
    });

    // 仅为网络请求配对建立 CDP 通道；不主动抓取响应体，避免常驻 CPU/内存开销。
    // 失败时降级为「无响应体」，其余捕获能力不受影响。
    try {
      const cdp = await this.requireCdpSession(page);
      cdp.on('Network.requestWillBeSent', (event: unknown) => {
        const params = event as {
          requestId?: string;
          request?: { method?: string; url?: string };
        };
        if (!params.requestId || !params.request?.method || !params.request?.url) return;
        this.pendingCdpRequests.push({
          requestId: params.requestId,
          method: params.request.method,
          url: params.request.url,
          receivedAt: Date.now(),
          claimed: false,
        });
        trimPendingNetworkState(this.pendingCdpRequests, this.pendingNetworkMatches);
        this.tryMatchNetworkRequests();
      });
      await cdp.send('Network.enable');
    } catch (error) {
      console.warn('[browser-automation] 无法启用 CDP 网络配对', error);
    }

    const networkByRequest = new WeakMap<Request, BrowserAutomationNetworkRequest>();

    const onRequest = (request: Request): void => {
      this.captureNetworkEvent('request', () => {
        const record = this.createNetworkRecord(request);
        this.pendingNetworkMatches.set(record.id, {
          method: request.method(),
          url: request.url(),
          startedAt: record.startedAt,
        });
        trimPendingNetworkState(this.pendingCdpRequests, this.pendingNetworkMatches);
        this.tryMatchNetworkRequests();
        networkByRequest.set(request, record);
        pushBounded(this.networkRequestBuffer, record, BROWSER_AUTOMATION_NETWORK_BUFFER_LIMIT);
      });
    };

    const onResponse = (response: Response): void => {
      this.captureNetworkEvent('response', () => {
        const record = networkByRequest.get(response.request());
        if (!record) {
          return;
        }
        record.status = response.status();
        record.ok = response.ok();
        record.responseHeaders = boundNetworkHeaders(response.headers());
      });
    };

    const onRequestFinished = (request: Request): void => {
      this.captureNetworkEvent('requestfinished', () => {
        const record = networkByRequest.get(request);
        if (!record) {
          return;
        }
        record.durationMs = Math.max(Date.now() - record.startedAt, 0);
      });
    };

    const onRequestFailed = (request: Request): void => {
      this.captureNetworkEvent('requestfailed', () => {
        const record = networkByRequest.get(request);
        if (!record) {
          return;
        }
        record.durationMs = Math.max(Date.now() - record.startedAt, 0);
        record.failureText = request.failure() ? 'request failed' : 'unknown failure';
      });
    };

    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfinished', onRequestFinished);
    page.on('requestfailed', onRequestFailed);

    return pageId;
  }

  /** 依据 Playwright 请求对象构建一条有界网络记录（响应字段先置空，后续事件补齐）。 */
  private createNetworkRecord(request: Request): BrowserAutomationNetworkRequest {
    return {
      id: `req-${++this.networkRequestCounter}`,
      method: request.method(),
      url: sanitizeNetworkUrl(request.url()),
      resourceType: request.resourceType(),
      status: null,
      ok: null,
      startedAt: Date.now(),
      durationMs: null,
      failureText: null,
      requestHeaders: boundNetworkHeaders(request.headers()),
      responseHeaders: null,
    };
  }

  /**
   * 执行单次网络事件捕获；任何异常都被吞掉并记录日志，
   * 确保监听器失败不会影响页面操作。
   */
  private captureNetworkEvent(label: string, capture: () => void): void {
    try {
      capture();
    } catch (error) {
      console.warn(`[browser-automation] 网络捕获失败（${label}）`, error);
    }
  }

  /**
   * 双向配对 CDP 与 Playwright 的请求条目。
   *
   * 两条事件通道来自不同 CDP session，到达顺序不保证；因此不依赖到达顺序，
   * 而是按 `METHOD + URL` 与时间邻近度匹配，任一侧事件到达后都可推进配对。
   * 同名并发请求按时间差最小者优先，配对后立即从待配对集合移除。
   */
  private tryMatchNetworkRequests(): void {
    pairNetworkRequests(
      this.pendingCdpRequests,
      this.pendingNetworkMatches,
      this.cdpRequestIdByRecordId,
    );
  }

  private requireBrowser(): Browser {
    if (!this.browser) {
      throw new BrowserAutomationError('Browser is not started. Call start() first.');
    }
    return this.browser;
  }

  private requireContext(): BrowserContext {
    if (!this.context) {
      throw new BrowserAutomationError('Browser context is not available. Call start() first.');
    }
    return this.context;
  }

  private requireCurrentPageId(): string {
    if (!this.currentPageId) {
      throw new BrowserAutomationError('No active page. Open a page first.');
    }
    return this.currentPageId;
  }

  private requirePage(): Page {
    const pageId = this.requireCurrentPageId();
    const page = this.pageById.get(pageId);
    if (!page) {
      throw new BrowserAutomationError('Active page does not exist anymore.');
    }
    return page;
  }
}

export { devices } from 'playwright';
export type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  Cookie,
  Geolocation,
  LaunchOptions,
  Locator,
  Page,
  PageScreenshotOptions,
  Request,
  Response,
  ViewportSize,
} from 'playwright';

export * from './proxy.js';
export * from './live-session.js';
export * from './live-session-types.js';
export * from './live-browser-availability.js';
export * from './source-map-resolver.js';
export * from './managed-browser-install.js';
