import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserAutomationError, DesktopBrowserAutomation } from './index.js';
import { BrowserLiveSession, pushBoundedPendingEvent } from './live-session.js';
import type {
  BrowserLiveA11yNodeLike,
  BrowserLiveDomNodeLike,
  BrowserLiveEvent,
} from './live-session-types.js';

async function probeChromium(): Promise<boolean> {
  try {
    const browser = await chromium.launch({ headless: true, timeout: 30_000 });
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

const chromiumAvailable = await probeChromium();

describe('pushBoundedPendingEvent', () => {
  it('超过上限时丢弃最旧事件，保留最新', () => {
    const queue = [1, 2, 3];
    pushBoundedPendingEvent(queue, 4, 3);
    expect(queue).toEqual([2, 3, 4]);
    pushBoundedPendingEvent(queue, 5, 3);
    expect(queue).toEqual([3, 4, 5]);
  });
});

describe.skipIf(!chromiumAvailable)('DesktopBrowserAutomation restart 生命周期', () => {
  it('重启后原对象捕获新页面的控制台、异常及网络响应', async () => {
    const automation = new DesktopBrowserAutomation({ launchOptions: { headless: true } });
    try {
      await automation.start();
      await automation.restart();
      const page = automation.getCurrentPage();
      const error = page.waitForEvent('pageerror');
      await page.evaluate(() => {
        console.log('restart-check');
        setTimeout(() => {
          throw new Error('restart-error');
        }, 0);
      });
      await error;
      await withHtmlServer('restart-network', async (url) => {
        await page.goto(url);
      });
      expect(
        automation.consoleMessages().messages.some((entry) => entry.text === 'restart-check'),
      ).toBe(true);
      expect(
        automation
          .consoleMessages()
          .errors.some((entry) => entry.message.includes('restart-error')),
      ).toBe(true);
      expect(
        automation.networkRequests().requests.some((entry) => entry.status === 200 && entry.ok),
      ).toBe(true);
    } finally {
      await automation.close();
    }
  });
});

describe.skipIf(!chromiumAvailable)('DesktopBrowserAutomation 状态持久化', () => {
  it('关闭时写回 storageState，下一次启动恢复 cookie 与 localStorage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oaw-browser-state-'));
    const statePath = join(dir, 'state.json');
    const html = `<!doctype html><html><body><script>
      document.cookie = 'persisted=yes; path=/';
      localStorage.setItem('persisted-key', 'persisted-value');
    </script></body></html>`;
    try {
      await withHtmlServer(html, async (url) => {
        const first = new DesktopBrowserAutomation({
          launchOptions: { headless: true },
          storageStatePath: statePath,
        });
        try {
          await first.start(url);
          await first.getCurrentPage().waitForTimeout(100);
        } finally {
          await first.close();
        }

        const saved = JSON.parse(await readFile(statePath, 'utf8')) as {
          cookies: Array<{ name: string; value: string }>;
          origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
        };
        expect(
          saved.cookies.some((cookie) => cookie.name === 'persisted' && cookie.value === 'yes'),
        ).toBe(true);
        const origin = new URL(url).origin;
        expect(
          saved.origins.some(
            (entry) =>
              entry.origin === origin &&
              entry.localStorage.some(
                (item) => item.name === 'persisted-key' && item.value === 'persisted-value',
              ),
          ),
        ).toBe(true);

        const second = new DesktopBrowserAutomation({
          launchOptions: { headless: true },
          storageStatePath: statePath,
        });
        try {
          await second.start(url);
          const snapshot = await second.getCurrentPage().evaluate(() => ({
            cookie: document.cookie,
            stored: localStorage.getItem('persisted-key'),
          }));
          expect(snapshot.cookie).toContain('persisted=yes');
          expect(snapshot.stored).toBe('persisted-value');
        } finally {
          await second.close();
        }
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function waitForEvent(
  session: BrowserLiveSession,
  predicate: (event: BrowserLiveEvent) => boolean,
  timeoutMs = 15_000,
): Promise<BrowserLiveEvent> {
  return new Promise<BrowserLiveEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error('Timed out waiting for live event'));
    }, timeoutMs);
    const off = session.onEvent((event) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      off();
      resolve(event);
    });
  });
}

function dataUrl(html: string): string {
  return `data:text/html,${encodeURIComponent(html)}`;
}

function utf8DataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

async function withHtmlServer(html: string, run: (url: string) => Promise<void>): Promise<void> {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(html);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('html server did not expose a TCP port');
    }
    await run(`http://127.0.0.1:${address.port}/`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

function findDomNode(
  node: BrowserLiveDomNodeLike,
  predicate: (candidate: BrowserLiveDomNodeLike) => boolean,
): BrowserLiveDomNodeLike | null {
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const found = findDomNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function findA11yNode(
  node: BrowserLiveA11yNodeLike,
  predicate: (candidate: BrowserLiveA11yNodeLike) => boolean,
): BrowserLiveA11yNodeLike | null {
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const found = findA11yNode(child, predicate);
    if (found) return found;
  }
  return null;
}

describe.skipIf(!chromiumAvailable)('BrowserLiveSession chromium 集成测试', () => {
  it('start / close 具备幂等性', async () => {
    const session = new BrowserLiveSession({ engine: 'chromium' });
    expect(session.isStarted()).toBe(false);

    await session.start();
    expect(session.isStarted()).toBe(true);
    await expect(session.start()).rejects.toBeInstanceOf(BrowserAutomationError);

    await session.close();
    await session.close();
    expect(session.isStarted()).toBe(false);

    await session.start();
    expect(session.isStarted()).toBe(true);
    await session.close();
  }, 60_000);

  it('target=_blank 的新页面接回当前预览，弹窗不留在后台', async () => {
    const session = new BrowserLiveSession({ engine: 'chromium' });
    try {
      await session.start();
      await withHtmlServer(
        '<!doctype html><html><body><a id="blank" href="/next-a" target="_blank">new</a></body></html>',
        async (url) => {
          await session.goto(url);
          const page = session.getCurrentPage();
          await page.click('#blank');
          await page.waitForURL((target) => target.pathname === '/next-a', { timeout: 10_000 });

          await expect(session.currentUrl()).resolves.toBe(`${url}next-a`);
          // 弹窗必须被关掉：内置预览没有标签栏，留着只会变成不可见的内存占用。
          expect(page.context().pages()).toHaveLength(1);
        },
      );
    } finally {
      await session.close();
    }
  }, 60_000);

  it('window.open 打开的新页面同样接回当前预览', async () => {
    const session = new BrowserLiveSession({ engine: 'chromium' });
    try {
      await session.start();
      await withHtmlServer('<!doctype html><html><body>popup</body></html>', async (url) => {
        await session.goto(url);
        const page = session.getCurrentPage();
        await page.evaluate(() => {
          window.open('/next-b');
        });
        await page.waitForURL((target) => target.pathname === '/next-b', { timeout: 10_000 });

        await expect(session.currentUrl()).resolves.toBe(`${url}next-b`);
        expect(page.context().pages()).toHaveLength(1);
      });
    } finally {
      await session.close();
    }
  }, 60_000);

  describe('已启动会话', () => {
    let session: BrowserLiveSession;

    beforeAll(async () => {
      session = new BrowserLiveSession({ engine: 'chromium' });
      await session.start();
    }, 60_000);

    afterAll(async () => {
      await session.close();
    });

    it('supportsScreencast 在 chromium 上为 true', () => {
      expect(session.getEngine()).toBe('chromium');
      expect(session.supportsScreencast()).toBe(true);
    });

    it('goto / reload / currentUrl / currentTitle 可用', async () => {
      await session.goto(
        dataUrl('<html><head><title>live-title</title></head><body>ok</body></html>'),
      );
      expect(await session.currentTitle()).toBe('live-title');
      expect((await session.currentUrl()).startsWith('data:text/html')).toBe(true);
      await session.reload();
      expect(await session.currentTitle()).toBe('live-title');
    }, 30_000);

    it('scrollMetrics / scrollTo 读取并驱动主文档滚动', async () => {
      await session.goto(
        dataUrl('<html><body style="margin:0"><div style="height:3000px">tall</div></body></html>'),
      );

      const before = await session.scrollMetrics();
      expect(before.scrollY).toBe(0);
      expect(before.contentHeight).toBeGreaterThan(before.viewportHeight);
      expect(before.maxScrollY).toBeGreaterThan(0);

      await session.scrollTo(480);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const after = await session.scrollMetrics();
      expect(after.scrollY).toBe(480);
    }, 30_000);

    it('导航后发出携带标题的 nav 事件', async () => {
      const navPromise = waitForEvent(
        session,
        (event) => event.type === 'nav' && event.url.includes('live-nav-probe'),
      );
      await session.goto(
        dataUrl('<html><head><title>live-nav-probe</title></head><body>ok</body></html>'),
      );

      const event = await navPromise;
      expect(event.type).toBe('nav');
      if (event.type !== 'nav') throw new Error('unexpected event type');
      expect(event.title).toBe('live-nav-probe');
      expect(event.url.includes('live-nav-probe')).toBe(true);
      expect(typeof event.timestamp).toBe('number');
    }, 30_000);

    it('捕获 console 事件', async () => {
      const consolePromise = waitForEvent(
        session,
        (event) => event.type === 'console' && event.text.includes('live-console-probe'),
      );
      await session.goto(
        dataUrl("<html><body><script>console.warn('live-console-probe')</script></body></html>"),
      );

      const event = await consolePromise;
      expect(event.type).toBe('console');
      if (event.type !== 'console') throw new Error('unexpected event type');
      expect(event.level).toBe('warn');
      expect(typeof event.timestamp).toBe('number');
    }, 30_000);

    /**
     * 正文由本会话自己从 CDP `args` 序列化（`Runtime.consoleAPICalled` 单通道）。
     *
     * 这里钉住口径：多参数空格连接、字符串不加引号、`undefined` / `null` / `NaN`
     * 用字面量。改成 Playwright 的 `message.text()` 或换序列化策略都会让这条变红。
     */
    it('console 多参数按 DevTools 口径序列化', async () => {
      const consolePromise = waitForEvent(
        session,
        (event) => event.type === 'console' && event.text.includes('live-args-probe'),
      );
      await session.goto(
        dataUrl(
          "<html><body><script>console.log('live-args-probe', 42, true, null, undefined, NaN)</script></body></html>",
        ),
      );

      const event = await consolePromise;
      if (event.type !== 'console') throw new Error('unexpected event type');
      expect(event.level).toBe('log');
      expect(event.text).toBe('live-args-probe 42 true null undefined NaN');
    }, 30_000);

    /**
     * 对象参数只能靠 CDP 随事件送来的 `preview` / `description` 渲染，**不能** JSON 序列化：
     * 循环引用会直接抛错，而页面上随手打一个自引用对象是常见操作。
     *
     * 断言只要求「有内容且不崩」，不锁具体形状——preview 的字段取舍属于 CDP 契约，
     * 不该由本测试替它决定。
     */
    it('console 对象参数（含循环引用）退化为可读文本而不抛错', async () => {
      const consolePromise = waitForEvent(
        session,
        (event) => event.type === 'console' && event.text.includes('live-object-probe'),
      );
      await session.goto(
        dataUrl(
          "<html><body><script>const o = { a: 1 }; o.self = o; console.log('live-object-probe', o, [1, 2])</script></body></html>",
        ),
      );

      const event = await consolePromise;
      if (event.type !== 'console') throw new Error('unexpected event type');
      expect(event.text.startsWith('live-object-probe ')).toBe(true);
      expect(event.text.length).toBeGreaterThan('live-object-probe '.length);
      // 循环引用若被 JSON.stringify 处理会抛错并丢掉整条日志。
      expect(event.text.includes('live-object-probe')).toBe(true);
    }, 30_000);

    it('startScreencast 收到帧且 ackScreencastFrame 可解析', async () => {
      await session.goto(
        dataUrl('<html><body style="margin:0;background:#0af"><h1>screencast</h1></body></html>'),
      );
      const framePromise = waitForEvent(
        session,
        (event) => event.type === 'screencastFrame',
        20_000,
      );
      await session.startScreencast({
        quality: 60,
        maxWidth: 800,
        maxHeight: 600,
        everyNthFrame: 1,
      });
      await session.dispatchInput({ kind: 'mouse', type: 'mouseMoved', x: 40, y: 40 });

      const event = await framePromise;
      expect(event.type).toBe('screencastFrame');
      if (event.type !== 'screencastFrame') throw new Error('unexpected event type');
      expect(typeof event.data).toBe('string');
      expect(event.data.length).toBeGreaterThan(0);
      expect(typeof event.frameSessionId).toBe('number');
      expect(typeof event.deviceWidth).toBe('number');

      await expect(session.ackScreencastFrame(event.frameSessionId)).resolves.toBeUndefined();
      await session.stopScreencast();
      await expect(session.stopScreencast()).resolves.toBeUndefined();
    }, 45_000);

    it('nodeAtPoint 返回包含 data-testid 的节点信息', async () => {
      const html =
        '<html><body style="margin:0"><button data-testid="live-probe" style="position:absolute;left:20px;top:20px;width:200px;height:100px">点击我</button></body></html>';
      await session.goto(dataUrl(html));

      const node = await session.nodeAtPoint(60, 60);
      expect(node).not.toBeNull();
      expect(node?.attributes['data-testid']).toBe('live-probe');
      expect(node?.selectorHint).toContain('[data-testid="live-probe"]');
      expect(node?.nodeName.toLowerCase()).toBe('button');
      expect(Object.keys(node?.computedStyles ?? {}).length).toBeGreaterThan(0);
    }, 30_000);

    it('nodeAtPoint 对 data-testid 返回唯一选择器', async () => {
      const html =
        '<html><body style="margin:0"><button data-testid="live-unique-testid" style="position:absolute;left:20px;top:20px;width:200px;height:100px">点击我</button></body></html>';
      await session.goto(dataUrl(html));

      const node = await session.nodeAtPoint(60, 60);
      expect(node?.selectorStrategy).toBe('data-testid');
      expect(node?.selectorUnique).toBe(true);
      const page = session.getCurrentPage();
      expect(await page.locator(node?.selectorHint ?? '').count()).toBe(1);
    }, 30_000);

    it('nodeAtPoint 对仅含 id 的节点返回唯一 id 选择器', async () => {
      const html =
        '<html><body style="margin:0"><div id="live-unique-id" style="position:absolute;left:20px;top:20px;width:200px;height:100px;background:#123456"></div></body></html>';
      await session.goto(dataUrl(html));

      const node = await session.nodeAtPoint(60, 60);
      expect(node?.selectorStrategy).toBe('id');
      expect(node?.selectorUnique).toBe(true);
      const page = session.getCurrentPage();
      expect(await page.locator(node?.selectorHint ?? '').count()).toBe(1);
    }, 30_000);

    it('nodeAtPoint 在无 testid/id 时回退到唯一 css-path 且可重新解析到同一元素', async () => {
      const html =
        '<html><body style="margin:0"><div data-marker="live-css-marker" style="position:absolute;left:20px;top:20px;width:200px;height:100px;background:#abcdef"></div></body></html>';
      await session.goto(dataUrl(html));

      const node = await session.nodeAtPoint(60, 60);
      expect(node?.selectorStrategy).toBe('css-path');
      expect(node?.selectorUnique).toBe(true);

      const page = session.getCurrentPage();
      const selector = node?.selectorHint ?? '';
      expect(await page.locator(selector).count()).toBe(1);
      expect(await page.locator(selector).getAttribute('data-marker')).toBe('live-css-marker');
    }, 30_000);

    it('nodeAtPoint 在 data-testid 重复时回退到唯一选择器', async () => {
      const html =
        '<html><body style="margin:0">' +
        '<button data-testid="live-dup" style="position:absolute;left:20px;top:20px;width:200px;height:100px">甲</button>' +
        '<button data-testid="live-dup" style="position:absolute;left:300px;top:20px;width:200px;height:100px">乙</button>' +
        '</body></html>';
      await session.goto(dataUrl(html));

      const node = await session.nodeAtPoint(60, 60);
      expect(node).not.toBeNull();
      expect(node?.selectorUnique).toBe(true);
      expect(node?.selectorHint).not.toBe('[data-testid="live-dup"]');

      const page = session.getCurrentPage();
      expect(await page.locator(node?.selectorHint ?? '').count()).toBe(1);
    }, 30_000);

    /**
     * 视口刚覆写时，调用方给的坐标是按**旧画面**换算出来的，而服务端 DOM 已按新视口
     * 布局——两者不是同一个坐标系。此时必须拒绝，而不是返回偏移结果：等收敛完成也
     * 不会让旧坐标变正确，只会把错的结果推迟几百毫秒再给出。
     *
     * 用百分比居中的元素才能暴露差异：固定定位（`left: 20px`）在两种视口下坐标相同，
     * 拾取结果一样，测不出门禁。这里 1280×800 下元素中心是 (640, 400)，旧视口
     * （默认 1280×720 之外的窄视口）中心是 (187, 333)。
     */
    it('设备覆写收敛期间拒绝拾取，收敛后按新视口坐标正常命中', async () => {
      await session.goto(
        dataUrl(
          '<html><body style="margin:0">' +
            '<div data-testid="pick-gate-probe" style="position:absolute;left:50%;top:50%;' +
            'transform:translate(-50%,-50%);width:100px;height:100px;background:#123"></div>' +
            '</body></html>',
        ),
      );
      await session.startScreencast({ quality: 60 });

      try {
        await session.setDeviceMetricsOverride({
          width: 1280,
          height: 800,
          deviceScaleFactor: 1,
          mobile: false,
        });

        // 收敛必然尚未完成（要等异步收帧），此时旧坐标必须被拒绝。
        await expect(session.nodeAtPoint(187, 333)).rejects.toBeInstanceOf(BrowserAutomationError);

        // 收敛完成后，新视口下的元素中心应能正常命中——证明拒绝只是短暂的，不是永久失效。
        let settled = false;
        for (let attempt = 0; attempt < 40; attempt += 1) {
          try {
            const node = await session.nodeAtPoint(640, 400);
            if (node?.attributes['data-testid'] === 'pick-gate-probe') {
              settled = true;
              break;
            }
          } catch (error) {
            if (!(error instanceof BrowserAutomationError)) throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(settled).toBe(true);
      } finally {
        await session.stopScreencast();
        await session.clearDeviceMetricsOverride();
      }
    }, 60_000);

    it('domTree 返回根节点非空且属性已扁平化', async () => {
      await session.goto(
        utf8DataUrl(
          '<html lang="zh-CN"><head><title>dom-tree-probe</title></head><body><div id="probe-host"><button data-testid="dom-probe" aria-label="探测按钮">点我</button></div></body></html>',
        ),
      );

      const tree = await session.domTree();
      expect(tree.root.nodeName.length).toBeGreaterThan(0);

      const probe = findDomNode(
        tree.root,
        (node) => node.attributes['data-testid'] === 'dom-probe',
      );
      expect(probe).not.toBeNull();
      expect(probe?.nodeName.toLowerCase()).toBe('button');
      expect(probe?.attributes['aria-label']).toBe('探测按钮');
      expect(probe?.childCount).toBeGreaterThanOrEqual(1);
    }, 30_000);

    it('domTree 在深度不足时置 truncated，深层页面按足够深度完整返回', async () => {
      await session.goto(
        utf8DataUrl(
          '<html><body><div><section><button data-testid="deep-probe">deep</button></section></div></body></html>',
        ),
      );

      const shallow = await session.domTree({ depth: 1 });
      expect(shallow.truncated).toBe(true);

      const full = await session.domTree({ depth: 12 });
      expect(full.truncated).toBe(false);
      expect(
        findDomNode(full.root, (node) => node.attributes['data-testid'] === 'deep-probe'),
      ).not.toBeNull();
    }, 30_000);

    it('accessibilitySnapshot 返回含带名称按钮的无障碍树', async () => {
      await session.goto(
        utf8DataUrl(
          '<html><body><main><button data-testid="a11y-probe">确认提交</button></main></body></html>',
        ),
      );

      const snapshot = await session.accessibilitySnapshot();
      expect(snapshot.root).not.toBeNull();
      expect(snapshot.nodeCount).toBeGreaterThan(0);

      const root = snapshot.root;
      if (!root) throw new Error('expected an accessibility root');
      const button = findA11yNode(
        root,
        (node) => node.role === 'button' && node.name === '确认提交',
      );
      expect(button).not.toBeNull();
    }, 30_000);

    it('nodeAtPoint 在请求完整样式时携带 fullComputedStyles，缺省路径不带', async () => {
      await session.goto(
        utf8DataUrl(
          '<html><body style="margin:0"><div data-testid="styles-probe" style="position:absolute;left:20px;top:20px;width:100px;height:50px;color:rgb(1, 2, 3)"></div></body></html>',
        ),
      );

      const withStyles = await session.nodeAtPoint(40, 40, { fullComputedStyles: true });
      expect(withStyles?.fullComputedStyles).toBeDefined();
      expect(Object.keys(withStyles?.fullComputedStyles ?? {}).length).toBeGreaterThan(0);
      expect(withStyles?.fullComputedStyles?.['display']).toBeDefined();

      const plain = await session.nodeAtPoint(40, 40);
      expect(plain?.fullComputedStyles).toBeUndefined();
    }, 30_000);

    it('setDeviceMetricsOverride / clearDeviceMetricsOverride 可解析', async () => {
      await expect(
        session.setDeviceMetricsOverride({
          width: 375,
          height: 667,
          deviceScaleFactor: 2,
          mobile: true,
        }),
      ).resolves.toBeUndefined();
      await expect(session.clearDeviceMetricsOverride()).resolves.toBeUndefined();
    }, 20_000);

    it('setDeviceMetricsOverride 在 screencast 静默后仍强制产出同尺寸新帧', async () => {
      await session.goto(
        dataUrl('<html><body style="margin:0;background:#0af"><h1>device-rearm</h1></body></html>'),
      );

      const frames: Array<Extract<BrowserLiveEvent, { type: 'screencastFrame' }>> = [];
      const detach = session.onEvent((event) => {
        if (event.type !== 'screencastFrame') return;
        frames.push(event);
        void session.ackScreencastFrame(event.frameSessionId).catch(() => {
          console.debug('[browser-live-session.test] failed to ack probe frame');
        });
      });

      try {
        await session.startScreencast({ quality: 60 });
        const first = await waitForEvent(
          session,
          (event) => event.type === 'screencastFrame',
          20_000,
        );
        if (first.type !== 'screencastFrame') throw new Error('unexpected event type');

        // 静态页且上一帧已 ack 后 screencast 静默：同尺寸覆写无视觉变化，修复前不会再有新帧。
        await new Promise((resolve) => setTimeout(resolve, 800));
        const settledCount = frames.length;

        await session.setDeviceMetricsOverride({
          width: first.deviceWidth,
          height: first.deviceHeight,
          deviceScaleFactor: 1,
          mobile: false,
        });

        const refreshed = await waitForEvent(
          session,
          (event) =>
            event.type === 'screencastFrame' &&
            event.deviceWidth === first.deviceWidth &&
            event.deviceHeight === first.deviceHeight,
          8_000,
        );
        expect(refreshed.type).toBe('screencastFrame');
        expect(frames.length).toBeGreaterThan(settledCount);
      } finally {
        detach();
        await session.stopScreencast();
        await session.clearDeviceMetricsOverride();
      }
    }, 45_000);

    it('setUserAgentOverride 覆写后按新 UA 导航，清除后恢复默认', async () => {
      const page = session.getCurrentPage();
      const original = await page.evaluate(() => navigator.userAgent);

      await expect(session.setUserAgentOverride('OpenAWorkLiveProbe/1.0')).resolves.toBeUndefined();
      await session.goto(dataUrl('<html><body>ua-override</body></html>'));
      expect(await page.evaluate(() => navigator.userAgent)).toBe('OpenAWorkLiveProbe/1.0');

      await expect(session.setUserAgentOverride(null)).resolves.toBeUndefined();
      await session.goto(dataUrl('<html><body>ua-cleared</body></html>'));
      expect(await page.evaluate(() => navigator.userAgent)).toBe(original);
    }, 30_000);

    it('dispatchInput 支持鼠标、滚轮、触摸与键盘事件', async () => {
      await expect(
        session.dispatchInput({
          kind: 'mouse',
          type: 'mousePressed',
          x: 10,
          y: 10,
          button: 'left',
          clickCount: 1,
        }),
      ).resolves.toBeUndefined();
      await expect(
        session.dispatchInput({
          kind: 'mouse',
          type: 'mouseReleased',
          x: 10,
          y: 10,
          button: 'left',
          clickCount: 1,
        }),
      ).resolves.toBeUndefined();
      await expect(
        session.dispatchInput({ kind: 'wheel', x: 10, y: 10, deltaX: 0, deltaY: 120 }),
      ).resolves.toBeUndefined();
      await expect(
        session.dispatchInput({
          kind: 'touch',
          type: 'touchStart',
          points: [{ id: 1, x: 20, y: 20 }],
        }),
      ).resolves.toBeUndefined();
      await expect(
        session.dispatchInput({
          kind: 'touch',
          type: 'touchMove',
          points: [{ id: 1, x: 20, y: 60 }],
        }),
      ).resolves.toBeUndefined();
      await expect(
        session.dispatchInput({ kind: 'touch', type: 'touchEnd', points: [] }),
      ).resolves.toBeUndefined();
      // touchCancel 只能取消仍在进行的手势：CDP 在无活动触点时会报
      // 「Must send a TouchStart first to start a new touch」。
      await expect(
        session.dispatchInput({
          kind: 'touch',
          type: 'touchStart',
          points: [{ id: 2, x: 20, y: 20 }],
        }),
      ).resolves.toBeUndefined();
      await expect(
        session.dispatchInput({ kind: 'touch', type: 'touchCancel', points: [] }),
      ).resolves.toBeUndefined();
      await expect(
        session.dispatchInput({
          kind: 'key',
          type: 'keyDown',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
        }),
      ).resolves.toBeUndefined();
      await expect(
        session.dispatchInput({
          kind: 'key',
          type: 'keyUp',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
        }),
      ).resolves.toBeUndefined();
    }, 20_000);

    /**
     * 触摸滑动的端到端契约：touch 序列必须在远端页面真的变成滚动。
     *
     * 只断言 `dispatchInput` resolve 不够——CDP 接受 touch 事件不代表页面会滚。
     * 这里发一段从下往上的滑动手势，验证页面收到了 touch 事件且 `window.scrollY` 前进。
     */
    it('触摸滑动在远端页面触发 touch 事件并驱动主文档滚动', async () => {
      await session.goto(
        dataUrl(
          '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
            '<body style="margin:0"><div style="height:2400px;background:linear-gradient(#fff,#888)">tall</div>' +
            '<script>window.__touchEvents=[];' +
            "['touchstart','touchmove','touchend'].forEach((name) => {" +
            'document.addEventListener(name, () => window.__touchEvents.push(name));' +
            '});</script></body></html>',
        ),
      );
      const page = session.getCurrentPage();
      const before = await session.scrollMetrics();
      expect(before.maxScrollY).toBeGreaterThan(0);

      const startY = Math.min(before.viewportHeight - 40, 400);
      await session.dispatchInput({
        kind: 'touch',
        type: 'touchStart',
        points: [{ id: 1, x: 100, y: startY }],
      });
      for (let step = 1; step <= 6; step += 1) {
        await session.dispatchInput({
          kind: 'touch',
          type: 'touchMove',
          points: [{ id: 1, x: 100, y: startY - step * 40 }],
        });
      }
      await session.dispatchInput({ kind: 'touch', type: 'touchEnd', points: [] });

      await new Promise((resolve) => setTimeout(resolve, 500));
      const events = await page.evaluate(
        () => (window as unknown as { __touchEvents?: string[] }).__touchEvents ?? [],
      );
      expect(events).toContain('touchstart');
      expect(events).toContain('touchend');
      const after = await session.scrollMetrics();
      expect(after.scrollY).toBeGreaterThan(0);
    }, 20_000);

    /**
     * 多指手势的差集语义：`touchEnd` 只携带**剩余**触点时，Chromium 应当只抬起
     * 消失的那一指。若把「已抬起」的触点当成载荷，第二根手指会被一起结束，双指缩放
     * 直接断掉。
     */
    it('多指触摸按剩余触点差集逐指结束', async () => {
      await session.goto(
        dataUrl(
          '<html><body style="margin:0"><div style="height:2000px">tall</div>' +
            '<script>window.__touchLog=[];' +
            "['touchstart','touchmove','touchend'].forEach((name) => {" +
            'document.addEventListener(name, (event) => window.__touchLog.push({' +
            'name, touches: event.touches.length, changed: event.changedTouches.length }));' +
            '});</script></body></html>',
        ),
      );
      const page = session.getCurrentPage();

      await session.dispatchInput({
        kind: 'touch',
        type: 'touchStart',
        points: [{ id: 1, x: 100, y: 100 }],
      });
      await session.dispatchInput({
        kind: 'touch',
        type: 'touchStart',
        points: [
          { id: 1, x: 100, y: 100 },
          { id: 2, x: 200, y: 100 },
        ],
      });
      await session.dispatchInput({
        kind: 'touch',
        type: 'touchEnd',
        points: [{ id: 1, x: 100, y: 100 }],
      });
      await session.dispatchInput({ kind: 'touch', type: 'touchEnd', points: [] });

      const log = await page.evaluate(
        () =>
          (
            window as unknown as {
              __touchLog?: Array<{ name: string; touches: number; changed: number }>;
            }
          ).__touchLog ?? [],
      );
      expect(log).toEqual([
        { name: 'touchstart', touches: 1, changed: 1 },
        { name: 'touchstart', touches: 2, changed: 1 },
        { name: 'touchend', touches: 1, changed: 1 },
        { name: 'touchend', touches: 0, changed: 1 },
      ]);
    }, 20_000);

    /**
     * 拖动选择文本的关键契约：`mouseMoved` 必须带 `buttons`。
     *
     * 缺了它 Chromium 会把移动读成「无按键悬停」，按下时建立的选择锚点立刻作废——
     * 用户在实时画面里按住鼠标选文本只能选中起手那一点（「跟手一下就断」）。这里
     * 直接读页面收到的 `mousemove.buttons`，不依赖文本排版坐标。
     */
    it('拖动期间的 mouseMoved 携带 buttons，页面收到的是按下状态', async () => {
      await session.goto(
        dataUrl(
          '<html><body style="margin:0">' +
            '<div id="pad" style="width:400px;height:200px;background:#eee"></div>' +
            '<script>window.__moveButtons=[];' +
            "document.addEventListener('mousemove', (e) => window.__moveButtons.push(e.buttons));" +
            '</script></body></html>',
        ),
      );
      const page = session.getCurrentPage();

      await session.dispatchInput({
        kind: 'mouse',
        type: 'mousePressed',
        x: 20,
        y: 20,
        button: 'left',
        clickCount: 1,
        buttons: 1,
      });
      await session.dispatchInput({ kind: 'mouse', type: 'mouseMoved', x: 80, y: 40, buttons: 1 });
      await session.dispatchInput({ kind: 'mouse', type: 'mouseMoved', x: 140, y: 60, buttons: 1 });
      await session.dispatchInput({
        kind: 'mouse',
        type: 'mouseReleased',
        x: 140,
        y: 60,
        button: 'left',
        clickCount: 1,
        buttons: 0,
      });

      const recorded = await page.evaluate(
        () => (window as unknown as { __moveButtons?: number[] }).__moveButtons ?? [],
      );
      expect(recorded.length).toBeGreaterThan(0);
      // 每一条拖动移动都必须是「左键按下」；任何一条变成 0，拖选就在那一刻断掉。
      expect(recorded.every((value) => value === 1)).toBe(true);
    }, 20_000);

    it('screenshot 返回非空 Buffer', async () => {
      await session.goto(dataUrl('<html><body>screenshot</body></html>'));
      const result = await session.screenshot({ type: 'png' });
      expect(Buffer.isBuffer(result.buffer)).toBe(true);
      expect(result.buffer.length).toBeGreaterThan(0);
      expect(result.mimeType).toBe('image/png');
    }, 30_000);

    it('console 事件携带 CDP 原始栈，且按调用顺序关联到正确事件', async () => {
      const sourceLines = [
        '<!doctype html><html><body>',
        '<script>',
        "console.error('live-stack-alpha');",
        "console.error('live-stack-beta');",
        '</script>',
        '</body></html>',
      ];
      await withHtmlServer(sourceLines.join('\n'), async (url) => {
        const alphaPromise = waitForEvent(
          session,
          (event) => event.type === 'console' && event.text.includes('live-stack-alpha'),
        );
        const betaPromise = waitForEvent(
          session,
          (event) => event.type === 'console' && event.text.includes('live-stack-beta'),
        );

        await session.goto(url);

        const alpha = await alphaPromise;
        const beta = await betaPromise;
        if (alpha.type !== 'console' || beta.type !== 'console') {
          throw new Error('unexpected event type');
        }

        expect(alpha.stack?.length ?? 0).toBeGreaterThan(0);
        expect(beta.stack?.length ?? 0).toBeGreaterThan(0);
        // 两处 console.error 位于相邻源码行：栈顶帧行号必须各自对应，证明未错配。
        expect(alpha.stack?.[0]?.line).toBe(2);
        expect(beta.stack?.[0]?.line).toBe(3);
        expect(alpha.sourceMappedStack).toHaveLength(alpha.stack?.length ?? 0);
      });
    }, 30_000);

    it('未捕获异常经 pageerror 携带 CDP 原始栈', async () => {
      const sourceLines = [
        '<!doctype html><html><body>',
        '<script>',
        "setTimeout(() => { throw new Error('kaput'); }, 0);",
        '</script>',
        '</body></html>',
      ];
      await withHtmlServer(sourceLines.join('\n'), async (url) => {
        const errorPromise = waitForEvent(
          session,
          (event) => event.type === 'pageerror' && event.message.includes('kaput'),
        );

        await session.goto(url);

        const event = await errorPromise;
        if (event.type !== 'pageerror') throw new Error('unexpected event type');
        expect(event.stack?.length ?? 0).toBeGreaterThan(0);
        expect(event.stack?.[0]?.line).toBe(2);
        expect(event.sourceMappedStack).toHaveLength(event.stack?.length ?? 0);
      });
    }, 30_000);
  });
});
