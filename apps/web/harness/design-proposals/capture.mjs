/**
 * 设计方案的通用渲染验收：在真实 Chromium 里渲染、截图、并做结构断言。
 *
 * 用法：
 *   bun apps/web/harness/design-proposals/capture.mjs [html 文件名]
 *
 * 默认验 `dispatch-chat.html`；传 `dispatch-layouts.html` 可验面板版。
 * 变体从页面里 `[data-set-plan]` / `[data-set-variant]` 按钮自动读取，
 * 因此新增变体不需要改这个脚本。
 *
 * 断言：无横向溢出、切换后关键区域可见、无控制台报错。
 */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ?? 'dispatch-chat.html';
const pageUrl = `file://${join(here, file)}`;
const shots = join(here, 'shots', file.replace(/\.html$/, ''));

/** 每个 demo 的关键区域探针：切换后必须可见，否则说明样式没生效。 */
const probes = {
  'dispatch-chat.html': {
    attr: 'data-variant',
    marker: '[data-set-variant]',
    expect: {
      1: '.plan .step[data-state="done"] .step-result',
      2: '.activity .activity-item[data-state="run"]',
      3: '.subthread .subthread-body',
    },
    // 变体 2 的右栏在窄屏是**有意隐藏**的（375px 放不下），不该算失败。
    narrowHidden: ['2'],
  },
  'dispatch-layouts.html': {
    attr: 'data-plan',
    marker: '[data-set-plan]',
    expect: {
      a: '.workbench .rail-item[aria-current="true"]',
      b: '.draft-card .draft-item:nth-child(2)',
      c: '.board .column:nth-child(2) .kanban-card',
    },
  },
};

const config = probes[file];
if (!config) {
  console.error(`未知的 demo：${file}（可用：${Object.keys(probes).join(', ')}）`);
  process.exit(1);
}

const failures = [];
const assert = (ok, message) => {
  if (!ok) failures.push(message);
};

await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ headless: true });

try {
  const bootstrap = await browser.newPage();
  await bootstrap.goto(pageUrl, { waitUntil: 'load' });
  // 回调在页面上下文执行，Node 侧变量必须显式作为参数传入。
  const buttonAttr = config.attr === 'data-variant' ? 'variant' : 'plan';
  const variants = await bootstrap.$$eval(
    config.marker,
    (nodes, attr) => nodes.map((node) => node.getAttribute(`data-set-${attr}`)),
    buttonAttr,
  );
  await bootstrap.close();

  assert(variants.length > 0, `${file}: 没有找到变体按钮`);

  for (const mode of ['dark', 'light']) {
    for (const variant of variants) {
      for (const [width, tag] of [
        [1440, 'wide'],
        [375, 'narrow'],
      ]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        const errors = [];
        page.on('console', (message) => {
          if (message.type() === 'error') errors.push(message.text());
        });
        page.on('pageerror', (error) => errors.push(error.message));

        await page.goto(pageUrl, { waitUntil: 'load' });
        await page.evaluate(
          ({ attr, mode, variant }) => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.dataset[attr === 'data-variant' ? 'variant' : 'plan'] =
              variant;
          },
          { attr: config.attr, mode, variant },
        );
        if (file === 'dispatch-layouts.html' && variant === 'c') {
          await page.click('.column:nth-child(2) .kanban-card');
        }
        await page.waitForTimeout(180);

        const name = `${variant}-${mode}-${tag}`;
        await page.screenshot({ path: join(shots, `${name}.png`), fullPage: false });

        // 有些区域在窄屏是有意隐藏的，不该算失败。
        const hiddenByDesign = tag === 'narrow' && (config.narrowHidden ?? []).includes(variant);
        const visible = hiddenByDesign ? false : await page.isVisible(config.expect[variant]);
        const ok = hiddenByDesign || visible;
        assert(ok, `${name}: 关键区域不可见（${config.expect[variant]}）`);

        const overflow = await page.evaluate(() =>
          Math.max(
            document.documentElement.scrollWidth - document.documentElement.clientWidth,
            document.body.scrollWidth - document.body.clientWidth,
          ),
        );
        assert(overflow <= 0, `${name}: 横向溢出 ${overflow}px`);
        assert(errors.length === 0, `${name}: 控制台报错 ${errors.join(' | ')}`);

        await page.close();
        console.log(
          `${ok && overflow <= 0 ? 'PASS' : 'FAIL'} ${name}${hiddenByDesign ? '（窄屏隐藏，按设计）' : ''}`,
        );
      }
    }
  }
} finally {
  await browser.close();
}

if (failures.length > 0) {
  console.error('\n失败项：');
  for (const item of failures) console.error(`- ${item}`);
  process.exit(1);
}
console.log(`\n全部通过：${file}`);
