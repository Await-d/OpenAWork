import assert from 'node:assert/strict';

/**
 * ⚠️ playwright 必须动态导入 + NODE_PATH（同目录其他脚本）：
 * `apps/web` 不直接依赖 playwright（浏览器内核依赖只应存在于 `packages/browser-automation`），
 * 而 bun 对 workspace 包内的文件做严格依赖解析，裸名静态导入会直接报
 * `Cannot find module 'playwright'`，并连锁让所有回调参数退化成 implicit any。
 * 因此运行命令需指向该 workspace 的 node_modules —— 见下方 catch 分支与 `harness/README.md`。
 */
let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('无法解析 playwright —— 请在仓库根目录用以下命令运行：');
  console.error(
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-chat-session-retention.ts',
  );
  process.exit(1);
}

const ORIGIN = process.env.CHAT_RETENTION_ORIGIN ?? 'http://127.0.0.1:43178';
const API_PREFIX = '/__chat_retention_api';
const SESSION_COUNT = 6;
const CYCLES = 8;
const TURNS = 10;
const TOOLS_PER_TURN = 8;
// 给跨渲染的临时保留和 Chromium 波动留余量；修复前每轮约增长 24 MiB。
const MAX_POST_WARMUP_GROWTH_MIB = 8;
const GROUP_SELECTOR = '[data-chat-group-root="true"]';
const SYNC_BAR_SELECTOR = '[data-testid="chat-snapshot-sync-bar"][data-visible="true"]';
const timestamp = new Date().toISOString();

const sessionId = (index: number) => `00000000-0000-4000-8000-00000000000${index + 1}`;
const recoveryPath = (index: number) => `${API_PREFIX}/sessions/${sessionId(index)}/recovery`;
const marker = (index: number, turn = TURNS - 1) => `CHATMEM_S${index + 1}_TURN_${turn + 1}`;
const sessions = Array.from({ length: SESSION_COUNT }, (_, index) => ({
  id: sessionId(index),
  title: `内存回归会话 ${index + 1}`,
  state_status: 'idle',
  metadata_json: '{}',
  created_at: timestamp,
  updated_at: timestamp,
}));

function logText(key: string, length: number): string {
  return Array.from({ length: Math.ceil(length / 64) }, (_, index) =>
    `${key} ${String(index).padStart(4, '0')} accepted fixture record 0123456789`.padEnd(63, ' '),
  )
    .join('\n')
    .concat('\n')
    .slice(0, length);
}

function buildRecovery(session: (typeof sessions)[number], sessionIndex: number): string {
  const messages = Array.from({ length: TURNS }, (_, turn) => {
    const stem = `${session.id}-${turn}`;
    const toolBlocks = Array.from({ length: TOOLS_PER_TURN }, (_, step) => {
      const key = `s${sessionIndex}t${turn}k${step}`;
      const tool = { toolCallId: key, toolName: 'bash', input: { command: `probe ${key}` } };
      // 字符串均低于网关截断上限，整份快照约 2 MiB。
      const output = {
        command: `probe ${key}`,
        exitCode: 0,
        stdout: logText(`${key}-stdout`, 7500),
        stderr: logText(`${key}-stderr`, 7500),
        diffs: Array.from({ length: 2 }, (_, diff) => ({
          path: `probe-${key}-${diff}.txt`,
          before: logText(`${key}d${diff}-before`, 2500),
          after: logText(`${key}d${diff}-after`, 2500),
        })),
      };
      return [
        { type: 'tool_call', ...tool },
        { type: 'tool_result', ...tool, isError: false, output },
      ];
    }).flat();
    const createdAtMs = 1_700_000_000_000 + turn * 2000;
    return [
      {
        id: `${stem}-user`,
        role: 'user',
        content: [{ type: 'text', text: `回归提问 ${turn + 1}` }],
        createdAtMs,
      },
      {
        id: `${stem}-assistant`,
        role: 'assistant',
        status: 'final',
        content: [...toolBlocks, { type: 'text', text: marker(sessionIndex, turn) }],
        createdAtMs: createdAtMs + 1000,
      },
    ];
  }).flat();
  return JSON.stringify({
    recovery: {
      session: { ...session, messages },
      activeStream: null,
      children: [],
      tasks: [],
      pendingPermissions: [],
      pendingQuestions: [],
      ratings: [],
      todoLanes: { main: [], temp: [] },
      totalTurnCount: TURNS,
    },
  });
}

const recoveries = new Map(
  sessions.map((session, index) => [recoveryPath(index), buildRecovery(session, index)]),
);
const emptyResponses = new Map<string, object>([
  ['/health', { status: 'ok' }],
  ['/settings/profile', { email: 'fixture@example.invalid', nickname: null }],
  [
    '/status',
    {
      status: {
        activeStream: null,
        children: [],
        tasks: [],
        pendingPermissions: [],
        pendingQuestions: [],
        todoLanes: { main: [], temp: [] },
        workflowRuntime: { mode: 'normal', evidence: { status: 'none', artifactRefs: [] } },
      },
    },
  ],
  ['/terminals', { terminals: [] }],
  ['/file-changes', { fileChanges: [], fileChangesByRequest: [] }],
  ['/composer-input-history', { entries: [] }],
  ['/composer-queue', { items: [] }],
  ['/artifacts', { artifacts: [] }],
  ['/commands', { commands: [] }],
  ['/turns', { turns: [], total: 0, more: false }],
  ['/notifications', { notifications: [], pendingActionableCount: 0 }],
]);

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  await context.addInitScript((apiPrefix) => {
    localStorage.setItem(
      'auth-store',
      JSON.stringify({
        state: {
          accessToken: 'synthetic-local-test-token',
          tokenExpiresAt: Date.now() + 3_600_000,
          gatewayUrl: location.origin + apiPrefix,
          email: 'fixture@example.invalid',
        },
        version: 0,
      }),
    );
    localStorage.setItem('onboarded', '1');
    localStorage.setItem('telemetry_consent_shown', '1');
  }, API_PREFIX);
  await context.routeWebSocket('**/*', (socket) => {
    if (new URL(socket.url()).pathname.endsWith('/notification-events')) {
      socket.send(JSON.stringify({ type: 'sync', notifications: [], pendingActionableCount: 0 }));
    }
  });
  let heldRecovery: { path: string; gate: Promise<void> } | undefined;
  await context.route('**/*', async (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== ORIGIN) return route.abort();
    if (!pathname.startsWith(`${API_PREFIX}/`)) return route.continue();
    const recovery = recoveries.get(pathname);
    if (recovery !== undefined) {
      if (heldRecovery?.path === pathname) await heldRecovery.gate;
      return route.fulfill({ contentType: 'application/json', body: recovery });
    }
    const path = pathname.slice(API_PREFIX.length);
    if (path === '/sessions') return route.fulfill({ json: { sessions } });
    const endpoint = path.slice(path.lastIndexOf('/'));
    return route.fulfill({ json: emptyResponses.get(path) ?? emptyResponses.get(endpoint) ?? {} });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const cdp = await context.newCDPSession(page);
  const syncBar = page.locator(SYNC_BAR_SELECTOR);
  const skeleton = page.getByTestId('chat-session-skeleton');
  const currentMessage = (index: number) =>
    page
      .locator(`${GROUP_SELECTOR}[data-role="assistant"]`)
      .getByText(marker(index), { exact: true })
      .first();
  const clickSession = (index: number) =>
    page
      .locator(`.base-session-row[data-session-id="${sessionId(index)}"]`)
      .first()
      .click();
  const visit = async (index: number) => {
    const response = page.waitForResponse(
      (res) => new URL(res.url()).pathname === recoveryPath(index),
    );
    await clickSession(index);
    await page.waitForURL(`${ORIGIN}/chat/${sessionId(index)}`);
    assert.equal(await (await response).finished(), null);
    await currentMessage(index).waitFor({ state: 'visible' });
    await syncBar.waitFor({ state: 'hidden' });
    await page.waitForFunction(
      ({ selector, prefix }) =>
        Array.from(document.querySelectorAll(selector)).every((row) =>
          Array.from((row.textContent ?? '').matchAll(/CHATMEM_S\d+_TURN_/g)).every(
            ([id]) => id === prefix,
          ),
        ),
      { selector: GROUP_SELECTOR, prefix: `CHATMEM_S${index + 1}_TURN_` },
    );
  };
  const measureHeap = async (phase: string): Promise<number> => {
    await page.waitForLoadState('networkidle');
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    const { usedSize } = await cdp.send('Runtime.getHeapUsage');
    const mib = usedSize / 1024 ** 2;
    console.log(`${phase}: ${mib.toFixed(2)} MiB（GC 后 JS 堆）`);
    return mib;
  };

  await page.goto(`${ORIGIN}/chat/${sessionId(0)}`);
  await currentMessage(0).waitFor({ state: 'visible' });
  for (let index = 1; index < SESSION_COUNT; index += 1) await visit(index);
  await measureHeap('首次遍历');

  let warmHeap = 0;
  let peakHeap = 0;
  for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
    for (let index = 0; index < SESSION_COUNT; index += 1) await visit(index);
    if (cycle === 1) warmHeap = await measureHeap('第 1 轮');
    if ([2, 4, CYCLES].includes(cycle)) {
      peakHeap = Math.max(peakHeap, await measureHeap(`第 ${cycle} 轮`));
    }
  }

  // 人为挂住 recovery，区分「确实从视图缓存显示」与「碰巧服务端返回很快」。
  for (const [index, cached] of [
    [4, true],
    [0, false],
  ] as const) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const path = recoveryPath(index);
    heldRecovery = { path, gate: promise };
    const request = page.waitForRequest((req) => new URL(req.url()).pathname === path);
    try {
      await clickSession(index);
      await request;
      await page.waitForURL(`${ORIGIN}/chat/${sessionId(index)}`);
      await (cached ? syncBar : skeleton).waitFor({ state: 'visible' });
      assert.equal(await currentMessage(index).isVisible(), cached);
      assert.equal(await syncBar.isVisible(), cached);
      assert.equal(await skeleton.isVisible(), !cached);
    } finally {
      heldRecovery = undefined;
      resolve();
    }
    await currentMessage(index).waitFor({ state: 'visible' });
    await syncBar.waitFor({ state: 'hidden' });
    await skeleton.waitFor({ state: 'hidden' });
    console.log(`会话 ${index + 1}：${cached ? '缓存先上屏，再同步' : '未命中，加载后显示'}`);
  }

  assert.deepEqual(pageErrors, []);
  const growth = peakHeap - warmHeap;
  assert(
    growth <= MAX_POST_WARMUP_GROWTH_MIB,
    `预热后 GC 堆增长 ${growth.toFixed(2)} MiB，超过 ${MAX_POST_WARMUP_GROWTH_MIB} MiB`,
  );
  console.log(`Chromium ${browser.version()}：预热后最大增长 ${growth.toFixed(2)} MiB，验收通过`);
} finally {
  await browser.close();
}
