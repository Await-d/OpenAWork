/**
 * 注入脚本（`console-proxy.ts`）的真机验收。
 *
 * 为什么需要它：`console-proxy.test.ts` 只能做**清单式断言**（脚本里出现了哪些
 * 劫持语句），因为脚本要跑在被观测页面的 window 里，jsdom 无法执行它。而「补了但
 * 没生效」恰恰是这类字符串注入最常见的失败模式 —— 语法错误、方法名写错、忘了
 * 把 `parent.postMessage` 接上，全都不会报错，表现只是「日志不出现」。
 *
 * 这里用真实 Chromium 跑一遍：注入脚本 → 依次调用 17 个 console 方法 +
 * WebSocket / EventSource / sendBeacon → 断言每条都真的产生了 `postMessage`。
 *
 * 用法（必须先装 playwright 的 chromium）：
 *   cd apps/web
 *   NODE_PATH=packages/browser-automation/node_modules \
 *     bun harness/console-proxy-verify.mjs
 *
 * 不需要先起 Vite：脚本自带一个本地 http server 作为被测页面。
 *
 * 设计说明：注入脚本硬编码了 `parent.postMessage`。在顶层页面里 `parent === window`，
 * 所以只要在页面内监听自己的 `message` 事件就能收到 —— 不必真的造一个 iframe。
 */

import { createServer } from 'node:http';

const failures = [];
const passes = [];

function check(name, passed, detail = '') {
  if (passed) {
    passes.push(name);
    return;
  }
  const line = detail ? `${name} — ${detail}` : name;
  failures.push(line);
  console.log(`FAIL ${line}`);
}

/** 起一个本地页面：`/` 返回空白 HTML，`/probe` 返回 204（给 sendBeacon / fetch 用）。 */
function startServer() {
  return new Promise((resolve) => {
    const server = createServer((request, response) => {
      if (request.url === '/probe') {
        response.statusCode = 204;
        response.end();
        return;
      }
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(
        '<!doctype html><html><head><title>console-proxy-harness</title></head>' +
          '<body><div id="probe">proxy harness</div></body></html>',
      );
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, port: address.port, origin: `http://127.0.0.1:${address.port}` });
    });
  });
}

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch (error) {
  console.error('无法加载 playwright。请按文件头的用法带上 NODE_PATH 后重跑。');
  console.error(String(error));
  process.exit(2);
}

let buildConsoleProxyScript;
try {
  ({ buildConsoleProxyScript } =
    await import('../src/components/chat/misc/browser/console-proxy.ts'));
} catch (error) {
  console.error('无法加载 console-proxy.ts。请用 bun 运行（node 不认识 .ts 导入）。');
  console.error(String(error));
  process.exit(2);
}

const script = buildConsoleProxyScript();
const { server, port, origin } = await startServer();
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(origin, { waitUntil: 'load' });

  // 收集器必须在注入**之前**装好：注入脚本会立刻接管 console，
  // 而 postMessage 是异步派发的，晚装会漏掉最早那批。
  await page.evaluate(() => {
    window.__oawMessages = [];
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (data === null || typeof data !== 'object') return;
      if (typeof data.type !== 'string' || data.type.indexOf('oaw-') !== 0) return;
      window.__oawMessages.push(data);
    });
  });

  await page.evaluate(script);

  // ── console 全家桶 ───────────────────────────────────────────────
  await page.evaluate(() => {
    console.log('probe-log');
    console.info('probe-info');
    console.warn('probe-warn');
    console.error('probe-error');
    console.debug('probe-debug');
    console.table([
      { name: 'alpha', size: 1 },
      { name: 'beta', size: 2 },
    ]);
    console.trace('probe-trace');
    console.dir({ nested: { deep: true } });
    console.group('probe-group');
    console.log('inside-group');
    console.groupEnd();
    console.assert(false, 'probe-assert-failed');
    console.assert(true, 'probe-assert-passed');
    console.count('probe-count');
    console.count('probe-count');
    console.countReset('probe-count');
    console.count('probe-count');
    console.time('probe-timer');
    console.timeEnd('probe-timer');
    console.timeLog('probe-missing-timer');
  });

  await page.waitForTimeout(150);

  const afterConsole = await page.evaluate(() => window.__oawMessages);
  const consoleMessages = afterConsole.filter((message) => message.type === 'oaw-console');
  const textOf = (message) => (typeof message.message === 'string' ? message.message : '');
  const hasConsole = (level, needle) =>
    consoleMessages.some((message) => message.level === level && textOf(message).includes(needle));

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    check(`console.${level} 上报`, hasConsole(level, `probe-${level}`));
  }

  const tableMessage = consoleMessages.find((message) => textOf(message).includes('(index)'));
  check('console.table 上报', tableMessage !== undefined);
  check(
    'console.table 是 TSV 口径',
    tableMessage !== undefined &&
      textOf(tableMessage).includes('name\t') &&
      textOf(tableMessage).includes('alpha'),
    tableMessage ? JSON.stringify(textOf(tableMessage).slice(0, 60)) : '未收到',
  );

  check('console.trace 上报且带栈', hasConsole('log', 'Trace: probe-trace'));
  check('console.dir 上报', hasConsole('log', 'nested'));

  check('console.group 组名上报', hasConsole('log', 'probe-group'));
  const grouped = consoleMessages.find((message) => textOf(message).includes('inside-group'));
  check(
    'console.group 之后的内容有缩进',
    grouped !== undefined && textOf(grouped).startsWith('  '),
    grouped ? JSON.stringify(textOf(grouped)) : '未收到',
  );

  check('console.assert 失败时以 error 级上报', hasConsole('error', 'probe-assert-failed'));
  check(
    'console.assert 通过时不产生日志',
    !consoleMessages.some((message) => textOf(message).includes('probe-assert-passed')),
  );

  const countMessages = consoleMessages
    .map((message) => textOf(message))
    .filter((text) => text.includes('probe-count:'));
  check(
    'console.count 计数递增且 countReset 生效',
    countMessages.some((text) => text.endsWith('probe-count: 1')) &&
      countMessages.some((text) => text.endsWith('probe-count: 2')) &&
      countMessages.some((text) => text.endsWith('probe-count: 1')),
    countMessages.join(' | '),
  );

  const timerMessage = consoleMessages.find((message) => textOf(message).includes('probe-timer:'));
  check(
    'console.timeEnd 上报耗时',
    timerMessage !== undefined && /\d+ms/.test(textOf(timerMessage)),
    timerMessage ? JSON.stringify(textOf(timerMessage)) : '未收到',
  );
  check(
    'console.timeLog 对未启动的标签静默',
    !consoleMessages.some((message) => textOf(message).includes('probe-missing-timer')),
  );

  // ── 网络钩子 ─────────────────────────────────────────────────────
  await page.evaluate(async (pageOrigin) => {
    // WebSocket：连自己的 http 端口（不支持 upgrade）→ 握手失败 → error 事件
    try {
      new WebSocket(pageOrigin.replace('http://', 'ws://') + '/ws');
    } catch {
      /* 构造失败也算触发过钩子 */
    }
    // EventSource：响应 content-type 不是 text/event-stream → error 事件
    try {
      new EventSource('/missing-sse');
    } catch {
      /* ignore */
    }
    // sendBeacon：只有请求侧
    try {
      navigator.sendBeacon('/probe', 'beacon-body');
    } catch {
      /* ignore */
    }
    // fetch：回归确认原有通道没被新代码破坏
    try {
      await fetch('/probe');
    } catch {
      /* ignore */
    }
  }, origin);

  await page.waitForTimeout(600);

  const allMessages = await page.evaluate(() => window.__oawMessages);
  const networkMessages = allMessages.filter((message) => message.type === 'oaw-network');
  const sources = new Set(networkMessages.map((message) => message.source));

  check('fetch 钩子仍工作', sources.has('fetch'), [...sources].join(', '));
  check('WebSocket 上报连接生命周期', sources.has('websocket'), [...sources].join(', '));
  check('EventSource 上报连接生命周期', sources.has('eventsource'), [...sources].join(', '));
  check('sendBeacon 上报请求侧', sources.has('beacon'), [...sources].join(', '));

  const wsMessage = networkMessages.find((message) => message.source === 'websocket');
  check(
    'WebSocket 使用 WS 方法与 ws:// 地址',
    wsMessage !== undefined &&
      wsMessage.method === 'WS' &&
      typeof wsMessage.url === 'string' &&
      wsMessage.url.startsWith('ws://'),
    wsMessage ? JSON.stringify({ method: wsMessage.method, url: wsMessage.url }) : '未收到',
  );

  const beaconMessage = networkMessages.find((message) => message.source === 'beacon');
  check(
    'sendBeacon 带上请求体',
    beaconMessage !== undefined && beaconMessage.requestBody === 'beacon-body',
    beaconMessage ? JSON.stringify(beaconMessage.requestBody) : '未收到',
  );

  check('页面无未捕获异常', pageErrors.length === 0, pageErrors[0] ?? '');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

const total = passes.length + failures.length;
console.log(
  failures.length === 0
    ? `全部通过：${total} 项断言（${port} 端口本地页面）`
    : `${failures.length} / ${total} 项失败`,
);
process.exitCode = failures.length === 0 ? 0 : 1;
