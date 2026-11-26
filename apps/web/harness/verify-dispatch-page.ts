/**
 * 派工总览页视觉验收：用**真实组件**在真实 Chromium 里渲染，不依赖登录与网关。
 *
 * 与 `design-proposals/dispatch-overview-v2.html` 的分工：
 *   - 那个原型验证「结构方向」（手写 HTML + 手抄色值）；
 *   - 这个验收验证「落地后的真东西」——真实组件树 + 真实 token + 真实布局引擎。
 * 只有后者能说明产品里最终长什么样。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

const ROOT = '/home/await/project/OpenAWork/apps/web';
const OUT = join(ROOT, 'harness/shots/dispatch-page');
const DEV = 'http://127.0.0.1:5173';

mkdirSync(OUT, { recursive: true });

/**
 * 入口必须是**带 `<script type="module">` 的 HTML**。
 *
 * 直接把 `page.goto` 指向 `.tsx` 时，浏览器按纯文本渲染源码（Vite 的响应是编译后的
 * JS，但没有 `Content-Type: text/html` 的文档壳），截出来是一屏源码而不是页面。
 */
const ENTRY_HTML = join(ROOT, 'harness/dispatch-page-harness.html');
const ENTRY_TSX = join(ROOT, 'harness/dispatch-page-harness.tsx');

writeFileSync(
  ENTRY_HTML,
  `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8" /><title>dispatch-page harness</title></head>
  <body><div id="root"></div><script type="module" src="/harness/dispatch-page-harness.tsx"></script></body>
</html>
`,
);

writeFileSync(
  ENTRY_TSX,
  `import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { DispatchEntry } from '/src/pages/dispatches/dispatch-entry.tsx';
import '/src/pages/dispatches/dispatches-page.css';
import '/src/index.css';

type Attempt = Record<string, unknown>;
const attempt = (o: Attempt = {}): Attempt => ({
  id: 'a1', number: 1, threadId: 't', kind: 'initial', status: 'succeeded',
  question: null,
  result: '三次会议围绕发布节奏达成一致：先灰度 10%，观察 48 小时无异常再全量。',
  error: null, stopRequested: false, createdAt: 0, finishedAt: 1, ...o,
});
const item = (o: Record<string, unknown> = {}) => ({
  id: 'i1', title: '概括三次会议的核心结论', objective: '概括内容', acceptance: '给出三点',
  role: 'summarize', hasEarlierAttempts: false, attempts: [attempt()], ...o,
});
const detail = (o: Record<string, unknown> = {}) => ({
  id: 'd1', title: '本周会议纪要整理', status: 'running', revision: 1,
  request: '整理本周三次会议', excerpt: '', total: 3, succeeded: 1, updatedAt: Date.now(),
  selection: { providerId: 'p', modelId: 'mimo-v2' }, originSessionId: 'sess-1',
  draftItems: [],
  items: [
    item(),
    item({ id: 'i2', title: '提取所有行动项与负责人', role: 'extract',
      attempts: [attempt({ id: 'b1', status: 'running', result: null })] }),
    item({ id: 'i3', title: '检查结论与原始记录是否一致', role: 'review', attempts: [] }),
  ],
  ...o,
});

const cases: Array<[string, Record<string, unknown>]> = [
  ['running', detail()],
  ['partial', detail({ status: 'partial', title: '上线检查清单核对', succeeded: 2, items: [
    item(),
    item({ id: 'i2', title: '整理灰度名单', role: 'extract',
      attempts: [attempt({ id: 'c1', status: 'failed', result: null, error: 'model-unavailable' })] }),
    item({ id: 'i3', title: '确认回滚脚本可执行', role: 'review', attempts: [] }),
  ] })],
  ['done', detail({ status: 'succeeded', succeeded: 3,
    items: [item(), item({ id: 'i2' }), item({ id: 'i3' })] })],
];

const index = Number(new URLSearchParams(location.search).get('case') ?? '0');
const [, data] = cases[index] ?? cases[0]!;

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <div className="dispatch-page">
      <div className="dispatch-shell">
        <header className="dispatch-hero">
          <h1>派工</h1>
          <span className="dispatch-hero__count">6 次</span>
          <span className="dispatch-hero__spacer" />
          <a className="dispatch-hero__start" href="#发起">在对话里发起 →</a>
        </header>
        <p className="dispatch-hero__lede">
          每次派工都在原会话里留有卡片。这里是全部历史，点开看细节。
        </p>
        <DispatchEntry detail={data as never} expanded onToggle={() => undefined} />
      </div>
    </div>
  </MemoryRouter>,
);
`,
);

const browser = await chromium.launch();
const failures: string[] = [];

for (const theme of ['light', 'dark'] as const) {
  for (const width of [1280, 420] as const) {
    for (const [caseIndex, caseName] of [
      [0, 'running'],
      [1, 'partial'],
      [2, 'done'],
    ] as const) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text());
      });

      await page.goto(`${DEV}/harness/dispatch-page-harness.html?case=${caseIndex}`, {
        waitUntil: 'networkidle',
      });
      // 主题类挂在 <html> 上，默认深色；light 由 index.html 或应用加上。
      await page.evaluate((mode) => {
        document.documentElement.classList.toggle('light', mode === 'light');
      }, theme);
      await page.waitForTimeout(250);

      if (errors.length > 0) {
        failures.push(`${theme}-${width}-${caseName}: 控制台报错 ${errors.join(' | ')}`);
      }

      // 必须真的渲染出卡片，而不是白屏或源码文本。
      const rendered = await page.locator('.dispatch-entry').count();
      if (rendered === 0) {
        failures.push(`${theme}-${width}-${caseName}: 未渲染出 .dispatch-entry`);
      }

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      if (overflow > 0) {
        failures.push(`${theme}-${width}-${caseName}: 横向溢出 ${overflow}px`);
      }

      await page.screenshot({
        path: join(OUT, `${theme}-${width}-${caseName}.png`),
        fullPage: true,
      });
      console.log(`✓ ${theme}-${width}-${caseName}（条目 ${rendered}，溢出 ${overflow}px）`);
      await page.close();
    }
  }
}

await browser.close();

if (failures.length > 0) {
  console.error('\n失败项：');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('\n全部通过：2 主题 × 2 宽度 × 3 状态 = 12 张截图');
