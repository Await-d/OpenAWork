/**
 * 浏览器实时预览（P3-core）的会话管理器。
 *
 * 与 `tools/desktop-automation.ts` 同构：工厂 + 模块级单例，浏览器包**永远**在异步
 * 方法里动态 import —— Playwright 只允许在桌面 sidecar runtime 里加载，绝不能在
 * 模块顶层引入（否则普通网关进程也会拖起 Playwright）。
 *
 * 一个用户最多一条 live session；`acquire` / `release` 用引用计数表达「当前有多少
 * 个 WS 订阅者」；计数归零后先保温 `BROWSER_LIVE_IDLE_TTL_MS`，期间再次 acquire 会
 * 取消回收定时器，超时才真正 `close()`。
 */

import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { resolveGatewayDataDir } from '../infra/storage-paths.js';

const DEFAULT_BROWSER_LIVE_IDLE_TTL_MS = 120_000;

/**
 * 状态接口等待可用性探测的墙钟上限（毫秒）。
 *
 * 探针内部已有单候选 / 整体超时；这里再兜一层，保证任何注入探针或动态 import 卡住
 * 时 `/browser-live/status` 与 `/desktop-automation/status` 仍能及时返回（前端请求
 * 20s 超时会把它折叠成「网络异常」）。
 */
const DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS = 3_000;

class AvailabilityProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`browser availability probe timed out after ${timeoutMs}ms`);
    this.name = 'AvailabilityProbeTimeoutError';
  }
}

async function withAvailabilityTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AvailabilityProbeTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** 与路由层错误分类器共享的契约字符串（disabled runtime）。 */
export const BROWSER_LIVE_DISABLED_MESSAGE = 'browser live view is disabled in this runtime';

/**
 * 与路由层错误分类器共享的契约前缀（runtime 已启用但探测不到浏览器）。
 * 完整消息形如 `browser live view is unavailable in this runtime: browser-missing`。
 */
export const BROWSER_LIVE_UNAVAILABLE_MESSAGE = 'browser live view is unavailable in this runtime';

/** `acquire()` 在探测失败时抛出的错误消息：带机器可读的 reason，便于路由层分类。 */
export function buildBrowserLiveUnavailableMessage(reason: string | undefined): string {
  return `${BROWSER_LIVE_UNAVAILABLE_MESSAGE}: ${reason ?? 'browser-missing'}`;
}

export type BrowserLiveConsoleLevelLike = 'log' | 'info' | 'warn' | 'error' | 'debug';

/** 生成后脚本栈帧的结构镜像（CDP 约定，0-based，避免顶层依赖 Playwright 类型）。 */
export interface BrowserLiveStackFrameLike {
  url: string;
  line: number;
  column: number;
  functionName?: string;
}

/** 套用 source map 后栈帧的结构镜像（不含源码全文，理由见 `BrowserLiveResolvedStackFrame`）。 */
export interface BrowserLiveResolvedStackFrameLike {
  url: string;
  line: number;
  column: number;
  functionName?: string;
  sourceLine: number | null;
  sourceColumn: number | null;
  sourceName: string | null;
  mapped: boolean;
}

/** `@openAwork/browser-automation` 的事件联合的结构镜像（避免顶层依赖 Playwright 类型）。 */
export type BrowserLiveEventLike =
  | {
      type: 'console';
      level: BrowserLiveConsoleLevelLike;
      text: string;
      timestamp: number;
      stack?: BrowserLiveStackFrameLike[];
      sourceMappedStack?: BrowserLiveResolvedStackFrameLike[];
      /** 产出该日志时的页面代次（主文档导航自增）。 */
      generation?: number;
    }
  | {
      type: 'pageerror';
      message: string;
      timestamp: number;
      stack?: BrowserLiveStackFrameLike[];
      sourceMappedStack?: BrowserLiveResolvedStackFrameLike[];
      /** 产出该异常时的页面代次。 */
      generation?: number;
    }
  | {
      type: 'network';
      phase: 'request' | 'response' | 'failed';
      requestId: string;
      method: string;
      url: string;
      resourceType?: string;
      status?: number;
      statusText?: string;
      durationMs?: number;
      errorText?: string;
      requestHeadersSanitized?: Record<string, string>;
      responseHeadersSanitized?: Record<string, string>;
      /** 该请求所属的页面代次。 */
      generation?: number;
    }
  | { type: 'nav'; url: string; title: string; timestamp: number; generation?: number }
  | {
      type: 'screencastFrame';
      data: string;
      deviceWidth: number;
      deviceHeight: number;
      offsetTop: number;
      pageScaleFactor: number;
      scrollOffsetX: number;
      scrollOffsetY: number;
      frameSessionId: number;
      timestamp: number;
      /** 该帧所属页面代次（主文档导航时自增），供客户端丢弃过期页面的帧。 */
      generation?: number;
    }
  | { type: 'screencastEnd' };

export type BrowserLiveInputEventLike =
  | {
      kind: 'mouse';
      type: 'mouseMoved' | 'mousePressed' | 'mouseReleased';
      x: number;
      y: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      /**
       * 当前按下的键位掩码（左=1 / 右=2 / 中=4）。
       *
       * 拖动期间（`mouseMoved`）必须持续携带：CDP 靠它区分「拖拽」与「悬停移动」，
       * 缺省时远端页面的文本选择 / 拖拽会在第一次移动后中断。
       */
      buttons?: number;
    }
  | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  | {
      kind: 'touch';
      type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel';
      /** 当前仍按下的全部触点（touchEnd 为剩余触点，touchCancel 为空数组）。 */
      points: Array<{
        id?: number;
        x: number;
        y: number;
        radiusX?: number;
        radiusY?: number;
        force?: number;
      }>;
    }
  | {
      kind: 'key';
      type: 'keyDown' | 'keyUp' | 'char';
      key?: string;
      text?: string;
      code?: string;
      windowsVirtualKeyCode?: number;
      /** CDP 修饰键位掩码：Alt=1、Ctrl=2、Meta=4、Shift=8。 */
      modifiers?: number;
      /** Blink 级编辑命令（`selectAll` / `undo` / `redo` / `cut` …）。 */
      commands?: string[];
    }
  | { kind: 'text'; text: string };

export interface BrowserLiveDeviceMetricsLike {
  width: number;
  height: number;
  deviceScaleFactor?: number;
  mobile?: boolean;
}

export interface BrowserLiveNodeInfoLike {
  selectorHint: string;
  nodeName: string;
  attributes: Record<string, string>;
  text: string;
  computedStyles: Record<string, string>;
  fullComputedStyles?: Record<string, string>;
  selectorStrategy?: string;
  selectorUnique?: boolean;
}

export interface BrowserLiveDomNodeLike {
  nodeId: number;
  backendNodeId: number;
  nodeName: string;
  attributes: Record<string, string>;
  childCount: number;
  children?: BrowserLiveDomNodeLike[];
}

export interface BrowserLiveDomTreeResultLike {
  root: BrowserLiveDomNodeLike;
  truncated: boolean;
}

export interface BrowserLiveA11yNodeLike {
  role: string;
  name: string;
  value?: string;
  description?: string;
  ignored: boolean;
  focused?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  checked?: boolean | 'mixed';
  level?: number;
  children?: BrowserLiveA11yNodeLike[];
}

export interface BrowserLiveA11ySnapshotResultLike {
  root: BrowserLiveA11yNodeLike | null;
  nodeCount: number;
}

export interface BrowserLiveNodeAtPointOptionsLike {
  fullComputedStyles?: boolean;
}

export interface BrowserLiveScreencastOptionsLike {
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  format?: 'jpeg' | 'png';
  everyNthFrame?: number;
}

export interface BrowserLiveScreenshotOptionsLike {
  fullPage?: boolean;
  type?: 'png' | 'jpeg';
  quality?: number;
}

/** 主文档滚动几何（`control.scroll.metrics` 的回包）。 */
export interface BrowserLiveScrollMetricsLike {
  scrollY: number;
  maxScrollY: number;
  viewportHeight: number;
  contentHeight: number;
}

/** `BrowserLiveSession` 的结构镜像，供测试注入 fake，无需加载 Playwright。 */
export interface BrowserLiveSessionLike {
  start(): Promise<void>;
  isStarted(): boolean;
  getEngine(): 'chromium' | 'firefox' | 'webkit';
  supportsScreencast(): boolean;
  onEvent(handler: (event: BrowserLiveEventLike) => void): () => void;
  goto(url: string): Promise<void>;
  reload(): Promise<void>;
  goBack(): Promise<void>;
  goForward(): Promise<void>;
  currentUrl(): Promise<string>;
  currentTitle(): Promise<string>;
  startScreencast(options?: BrowserLiveScreencastOptionsLike): Promise<void>;
  ackScreencastFrame(frameSessionId: number): Promise<void>;
  stopScreencast(): Promise<void>;
  setDeviceMetricsOverride(metrics: BrowserLiveDeviceMetricsLike): Promise<void>;
  clearDeviceMetricsOverride(): Promise<void>;
  setUserAgentOverride(userAgent: string | null): Promise<void>;
  dispatchInput(event: BrowserLiveInputEventLike): Promise<void>;
  /**
   * 读取主文档滚动几何（`scroll.metrics` / `scrollTo` 的回包）。
   *
   * 实时画面不渲染浏览器滚动条，客户端靠它画出按比例、可拖动的滚动条。缺省实现
   * （老会话 / 测试替身）不下发指标，前端自动隐藏滚动条。
   */
  scrollMetrics?(): Promise<BrowserLiveScrollMetricsLike>;
  /** 把主文档滚到指定位置；缺省实现视为不支持拖动滚动。 */
  scrollTo?(y: number): Promise<void>;
  /** 读取页面当前选中文本（`copySelection` / `page.extract` 用）；缺省实现返回空串。 */
  selectedText?(): Promise<string>;
  /** 读取主文档可见正文（`page.extract` 用）；缺省实现返回空串。 */
  pageText?(): Promise<string>;
  nodeAtPoint(
    x: number,
    y: number,
    options?: BrowserLiveNodeAtPointOptionsLike,
  ): Promise<BrowserLiveNodeInfoLike | null>;
  domTree(options?: { depth?: number }): Promise<BrowserLiveDomTreeResultLike>;
  accessibilitySnapshot(): Promise<BrowserLiveA11ySnapshotResultLike>;
  screenshot(
    options?: BrowserLiveScreenshotOptionsLike,
  ): Promise<{ buffer: Buffer; mimeType: string }>;
  close(): Promise<void>;
}

export interface BrowserLiveAvailability {
  available: boolean;
  engine: string | null;
  screencast: boolean;
  reason?: string;
  /** 当前原因是否可以通过安装浏览器解决（disabled runtime 时不携带该字段）。 */
  installable?: boolean;
  /** 可用浏览器的来源：`managed` | `override` | `system-*`（探针契约的结构镜像）。 */
  source?: BrowserLiveProbeSourceLike | null;
  /** managed 安装的 Playwright 修订号；系统浏览器与 override 为 null。 */
  expectedRevision?: string | null;
  /** 探测解析到的可执行文件路径（不可用时可能指向缺失的 managed 安装）。 */
  executablePath?: string | null;
}

/** 可用浏览器来源（`@openAwork/browser-automation` 探针契约的结构镜像）。 */
export type BrowserLiveProbeSourceLike =
  | 'managed'
  | 'override'
  | 'system-chrome'
  | 'system-chromium'
  | 'system-edge'
  | 'system-brave'
  | 'system-vivaldi'
  | 'system-opera';

/** 探测结论 token。 */
export type BrowserLiveProbeReasonLike =
  'ready' | 'browser-missing' | 'browser-outdated' | 'probe-failed';

/** `@openAwork/browser-automation` 探针结果的结构镜像（避免顶层依赖 Playwright 类型）。 */
export interface BrowserLiveProbeResultLike {
  available: boolean;
  engine: string;
  source: BrowserLiveProbeSourceLike | null;
  executablePath: string | null;
  expectedRevision: string | null;
  reason: BrowserLiveProbeReasonLike;
  installable: boolean;
  /** `probe-failed` 时的原始错误消息（只写日志，不下发前端）。 */
  detail?: string;
}

/** 只声明网关会主动注入的启动项（`LaunchOptions` 的子集）。 */
export interface BrowserLiveLaunchOptionsLike {
  executablePath?: string;
}

/** `BrowserLiveSessionOptions` 的结构镜像。 */
export interface BrowserLiveSessionOptionsLike {
  launchOptions?: BrowserLiveLaunchOptionsLike;
  /** 浏览器状态（cookies / localStorage）持久化文件路径。 */
  storageStatePath?: string;
}

export type BrowserLiveProbeLike = () => Promise<BrowserLiveProbeResultLike>;

export interface BrowserLiveHandle {
  readonly id: string;
  readonly userId: string;
  /**
   * 浏览器作用域（前端 `resolveBrowserPreviewScopeKey` 的 `__session__:<id>`）。
   * 缺省 = 用户级 live session（REST / 老客户端）。
   */
  readonly scope?: string;
  readonly session: BrowserLiveSessionLike;
}

/**
 * live session 的隔离键：`userId` + 浏览器作用域。
 *
 * 一个用户可以有多个会话，每个会话的预览应该是**各自**的一页浏览器。早先只按
 * userId 建一份，于是 A 会话的导航会把 B 会话的画面顶掉（`nav` 事件还会写进 B 的
 * 标签），现场就是「视图被别的会话操作掉 / 标签乱套」。带上 scope 后每个会话一份
 * 独立 live session；scope 缺省（REST / 老客户端）时退化为 userId，行为不变。
 */
export function browserLiveScopeKey(userId: string, scope?: string | null): string {
  const normalized = typeof scope === 'string' ? scope.trim() : '';
  return normalized.length > 0 ? `${userId}::${normalized}` : userId;
}

export interface BrowserLiveManager {
  availability(): Promise<BrowserLiveAvailability>;
  acquire(userId: string, scope?: string): Promise<BrowserLiveHandle>;
  release(handle: BrowserLiveHandle): void;
  handleFor(userId: string, scope?: string): BrowserLiveHandle | null;
  close(): Promise<void>;
}

type BrowserLiveSessionFactory = (
  options: BrowserLiveSessionOptionsLike,
) => BrowserLiveSessionLike | Promise<BrowserLiveSessionLike>;

export interface BrowserLiveManagerOptions {
  enabled: boolean;
  idleTtlMs?: number;
  /** 测试注入用；缺省为 `<gateway data dir>/browser-live/profiles`。 */
  profileDir?: string;
  /** 测试注入用；缺省时惰性 import 真实的 `BrowserLiveSession`。 */
  createSession?: BrowserLiveSessionFactory;
  /** 测试注入用；缺省时惰性 import 真实的 Playwright 可用性探针。 */
  probeBrowserAvailability?: BrowserLiveProbeLike;
  /** 可用性探测墙钟上限（毫秒）；`<= 0` 关闭超时。 */
  availabilityTimeoutMs?: number;
}

interface BrowserLiveModule {
  BrowserLiveSession: new (options?: BrowserLiveSessionOptionsLike) => BrowserLiveSessionLike;
  probeLiveBrowserAvailability: BrowserLiveProbeLike;
}

interface LiveSessionEntry {
  handle: BrowserLiveHandle;
  refCount: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

/**
 * 来源不对称（有意为之）：
 * - `override` 与所有 `system-*`：显式传 `executablePath`。Playwright 会直接启动该
 *   二进制并跳过修订号校验——override 是用户显式指定，系统浏览器本就是稳定版而不是
 *   Playwright 匹配的修订版，这是唯一的回退路径。
 * - `managed`：省略 `executablePath`，让 Playwright 自己解析并校验 `chromium-<revision>`，
 *   保留它内建的修订号/完整性检查。
 */
function buildSessionOptions(
  probe: BrowserLiveProbeResultLike,
  storageStatePath: string,
): BrowserLiveSessionOptionsLike {
  const options: BrowserLiveSessionOptionsLike = { storageStatePath };
  if (probe.source !== null && probe.source !== 'managed' && probe.executablePath) {
    options.launchOptions = { executablePath: probe.executablePath };
  }
  return options;
}

class BrowserLiveManagerImpl implements BrowserLiveManager {
  private readonly enabled: boolean;
  private readonly idleTtlMs: number;
  private readonly profileDir: string | null;
  private readonly createSession: BrowserLiveSessionFactory | null;
  private readonly probeBrowserAvailability: BrowserLiveProbeLike | null;
  private readonly availabilityTimeoutMs: number;
  private readonly entries = new Map<string, LiveSessionEntry>();
  private readonly creating = new Map<string, Promise<LiveSessionEntry>>();

  constructor(options: BrowserLiveManagerOptions) {
    this.enabled = options.enabled;
    this.idleTtlMs =
      options.idleTtlMs ??
      readPositiveIntEnv('BROWSER_LIVE_IDLE_TTL_MS', DEFAULT_BROWSER_LIVE_IDLE_TTL_MS);
    this.profileDir = options.profileDir?.trim() || null;
    this.createSession = options.createSession ?? null;
    this.probeBrowserAvailability = options.probeBrowserAvailability ?? null;
    this.availabilityTimeoutMs =
      options.availabilityTimeoutMs ?? DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS;
  }

  async availability(): Promise<BrowserLiveAvailability> {
    if (!this.enabled) {
      return {
        available: false,
        engine: null,
        screencast: false,
        reason: BROWSER_LIVE_DISABLED_MESSAGE,
      };
    }

    let probe: BrowserLiveProbeResultLike;
    try {
      probe = await withAvailabilityTimeout(this.probeBrowser(), this.availabilityTimeoutMs);
    } catch (error) {
      // 探测失败（动态 import 失败 / 注入探针抛错 / 墙钟超时）不能把状态接口拖成 500
      // 或无限挂起；返回结构化 probe-failed，前端按既有 reason 提示处理。
      logGatewayWarn('[browser-live] availability probe failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        available: false,
        engine: null,
        screencast: false,
        reason: 'probe-failed',
        installable: false,
        source: null,
        expectedRevision: null,
        executablePath: null,
      };
    }

    if (!probe.available) {
      if (probe.reason === 'probe-failed') {
        logGatewayWarn('[browser-live] browser availability probe failed', {
          reason: probe.reason,
          source: probe.source,
          executablePath: probe.executablePath,
          detail: probe.detail ?? null,
        });
      }
      return {
        available: false,
        engine: probe.executablePath ? 'chromium' : null,
        screencast: false,
        reason: probe.reason,
        installable: probe.installable,
        source: probe.source,
        expectedRevision: probe.expectedRevision,
        executablePath: probe.executablePath,
      };
    }

    for (const entry of this.entries.values()) {
      if (entry.handle.session.isStarted()) {
        const engine = entry.handle.session.getEngine();
        return {
          available: true,
          engine,
          screencast: engine === 'chromium',
        };
      }
    }

    // 无活跃会话时也必须从探测结果推导能力：探测已经解析到可执行文件，说明
    // chromium 立即可用；否则冷启动的 UI 会误判「没有 live/ screencast 引擎」。
    return {
      available: true,
      engine: probe.engine,
      screencast: probe.engine === 'chromium',
    };
  }

  async acquire(userId: string, scope?: string): Promise<BrowserLiveHandle> {
    this.assertEnabled();

    const key = browserLiveScopeKey(userId, scope);
    const existing = this.entries.get(key);
    if (existing) {
      existing.refCount += 1;
      this.cancelIdleTimer(existing);
      return existing.handle;
    }

    const probe = await this.requireAvailableBrowser();

    let pending = this.creating.get(key);
    if (!pending) {
      pending = this.createEntry(key, userId, scope, probe);
      this.creating.set(key, pending);
      // 无论成功失败都清理 creating 表；这里单独挂 handler，避免 .finally 产生的
      // 派生 promise 在失败时变成 unhandled rejection。
      void pending.then(
        () => {
          this.creating.delete(key);
        },
        () => {
          this.creating.delete(key);
        },
      );
    }

    const entry = await pending;
    entry.refCount += 1;
    this.cancelIdleTimer(entry);
    return entry.handle;
  }

  release(handle: BrowserLiveHandle): void {
    const entry = this.entries.get(browserLiveScopeKey(handle.userId, handle.scope));
    if (!entry || entry.handle.id !== handle.id) {
      return;
    }
    if (entry.refCount > 0) {
      entry.refCount -= 1;
    }
    if (entry.refCount > 0) {
      return;
    }
    this.scheduleIdleClose(entry);
  }

  handleFor(userId: string, scope?: string): BrowserLiveHandle | null {
    return this.entries.get(browserLiveScopeKey(userId, scope))?.handle ?? null;
  }

  async close(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    this.creating.clear();

    for (const entry of entries) {
      this.cancelIdleTimer(entry);
      await this.closeSession(entry.handle.session);
    }
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new Error(BROWSER_LIVE_DISABLED_MESSAGE);
    }
  }

  private async requireAvailableBrowser(): Promise<BrowserLiveProbeResultLike> {
    const probe = await this.probeBrowser();
    if (!probe.available) {
      throw new Error(buildBrowserLiveUnavailableMessage(probe.reason));
    }
    return probe;
  }

  private async probeBrowser(): Promise<BrowserLiveProbeResultLike> {
    if (this.probeBrowserAvailability) {
      return await this.probeBrowserAvailability();
    }

    const browserAutomation = (await import('@openAwork/browser-automation')) as BrowserLiveModule;
    return await browserAutomation.probeLiveBrowserAvailability();
  }

  private storageStatePathFor(key: string): string {
    const dir = this.profileDir ?? join(resolveGatewayDataDir(), 'browser-live', 'profiles');
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
    return join(dir, `${digest}.json`);
  }

  private async createEntry(
    key: string,
    userId: string,
    scope: string | undefined,
    probe: BrowserLiveProbeResultLike,
  ): Promise<LiveSessionEntry> {
    const session = await this.resolveSession(
      buildSessionOptions(probe, this.storageStatePathFor(key)),
    );
    await session.start();
    const handle: BrowserLiveHandle = {
      id: randomUUID(),
      userId,
      ...(scope !== undefined ? { scope } : {}),
      session,
    };
    const entry: LiveSessionEntry = { handle, refCount: 0, idleTimer: null };
    this.entries.set(key, entry);
    return entry;
  }

  private async resolveSession(
    options: BrowserLiveSessionOptionsLike,
  ): Promise<BrowserLiveSessionLike> {
    if (this.createSession) {
      return await this.createSession(options);
    }

    const browserAutomation = (await import('@openAwork/browser-automation')) as BrowserLiveModule;
    return new browserAutomation.BrowserLiveSession(options);
  }

  private scheduleIdleClose(entry: LiveSessionEntry): void {
    if (entry.idleTimer) {
      return;
    }

    const timer = setTimeout(() => {
      entry.idleTimer = null;
      void this.disposeEntry(
        browserLiveScopeKey(entry.handle.userId, entry.handle.scope),
        entry.handle.id,
      );
    }, this.idleTtlMs);
    const unrefable = timer as ReturnType<typeof setTimeout> & { unref?: () => void };
    unrefable.unref?.();
    entry.idleTimer = timer;
  }

  private cancelIdleTimer(entry: LiveSessionEntry): void {
    if (!entry.idleTimer) {
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  private async disposeEntry(key: string, handleId: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry || entry.handle.id !== handleId) {
      return;
    }
    if (entry.refCount > 0) {
      return;
    }

    this.cancelIdleTimer(entry);
    this.entries.delete(key);
    await this.closeSession(entry.handle.session);
  }

  private async closeSession(session: BrowserLiveSessionLike): Promise<void> {
    try {
      await session.close();
    } catch (error) {
      logGatewayWarn('[browser-live-manager] failed to close live session', error);
    }
  }
}

export function createBrowserLiveManager(options: BrowserLiveManagerOptions): BrowserLiveManager {
  return new BrowserLiveManagerImpl(options);
}

/**
 * 实时预览是否启用。
 *
 * `DESKTOP_AUTOMATION` 默认开启（显式设置为 `0` 或非 `1` 值可关闭），并作为兼容别名
 * 连带启用实时预览；`OPENAWORK_BROWSER_LIVE=1` 是专用开关，可在 `DESKTOP_AUTOMATION=0`
 * 时只开启实时预览而不暴露 `desktop_automation` 工具。
 */
export function isBrowserLiveEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  if (env['OPENAWORK_BROWSER_LIVE'] === '1') {
    return true;
  }
  const desktopAutomation = env['DESKTOP_AUTOMATION'];
  return (
    desktopAutomation === undefined || desktopAutomation.trim() === '' || desktopAutomation === '1'
  );
}

/** 当前进程是否启用了实时预览运行环境（单例 `browserLiveManager` 的 gate 入口）。 */
export function isBrowserLiveRuntimeEnabled(): boolean {
  return isBrowserLiveEnabled(process.env);
}

export const browserLiveManager = createBrowserLiveManager({
  enabled: isBrowserLiveEnabled(process.env),
});
