/**
 * 验证权限弹窗方案 demo 在真实 Chromium 中的渲染。
 * 覆盖：三方案 × 复杂命令、简单命令对照、375px 窄屏、控制台报错、关键结构断言。
 */
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const fileUrl = 'file://' + path.resolve(here, 'permission-scope-demo.html');
const outDir = path.resolve(here);

const errors = [];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
});
page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));

await page.goto(fileUrl, { waitUntil: 'load' });

const clickScheme = async (scheme) => {
  await page.click(`#seg-scheme button[data-scheme="${scheme}"]`);
  await page.waitForTimeout(60);
};
const clickScene = async (scene) => {
  await page.click(`#seg-scene button[data-scene="${scene}"]`);
  await page.waitForTimeout(60);
};

const readLevels = async () =>
  page.$$eval('#levels .level', (nodes) =>
    nodes.map((n) => ({
      label: n.querySelector('.level-top')?.textContent?.trim() ?? '',
      disabled: n.hasAttribute('disabled'),
      selected: n.classList.contains('is-selected'),
      patternText: n.querySelector('.level-pattern, .pattern-list')?.textContent?.trim() ?? '',
      itemCount: n.querySelectorAll('.pattern-list code').length,
    })),
  );

// ── A · 复杂命令 ────────────────────────────────────────────────
await clickScheme('a');
await clickScene('complex');
const aComplex = await readLevels();
await page.screenshot({ path: path.join(outDir, '_verify-a-complex.png'), fullPage: true });

// ── B · 复杂命令 ────────────────────────────────────────────────
await clickScheme('b');
const bComplex = await readLevels();
await page.screenshot({ path: path.join(outDir, '_verify-b-complex.png'), fullPage: true });

// ── C · 复杂命令 ────────────────────────────────────────────────
await clickScheme('c');
const cComplex = await readLevels();
await page.screenshot({ path: path.join(outDir, '_verify-c-complex.png'), fullPage: true });

// ── 三方案 · 简单命令（应一致呈现三档可用）──────────────────────
await clickScene('simple');
const simpleByScheme = {};
for (const scheme of ['a', 'b', 'c']) {
  await clickScheme(scheme);
  simpleByScheme[scheme] = await readLevels();
}
await pointSimple();

async function pointSimple() {
  await clickScheme('b');
  await page.screenshot({ path: path.join(outDir, '_verify-b-simple.png'), fullPage: true });
}

// ── 375px 窄屏（无横向溢出）────────────────────────────────────
await clickScene('complex');
for (const scheme of ['a', 'b', 'c']) {
  await clickScheme(scheme);
  await page.setViewportSize({ width: 375, height: 900 });
  const overflow = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    inner: window.innerWidth,
  }));
  if (overflow.docScroll > overflow.inner + 1) {
    errors.push(`375px 横向溢出（方案 ${scheme}）：${overflow.docScroll} > ${overflow.inner}`);
  }
  if (scheme === 'b') {
    await page.screenshot({ path: path.join(outDir, '_verify-b-375.png'), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 1000 });
}

await browser.close();

// ── 断言 ──────────────────────────────────────────────────────
const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok, detail });

check(
  'A · 复杂命令：三档全在，后两档不可用',
  aComplex.length === 3 &&
    aComplex[0].disabled === false &&
    aComplex[1].disabled === true &&
    aComplex[2].disabled === true,
  JSON.stringify(aComplex.map((l) => ({ d: l.disabled }))),
);

check(
  'B · 复杂命令：三档全可用，且后两档是多段列表',
  bComplex.length === 3 &&
    bComplex.every((l) => !l.disabled) &&
    bComplex[1].itemCount >= 3 &&
    bComplex[2].itemCount >= 3,
  JSON.stringify(bComplex.map((l) => ({ d: l.disabled, items: l.itemCount }))),
);

check(
  'C · 复杂命令：只渲染 1 档，无灰格子',
  cComplex.length === 1 && cComplex[0].disabled === false,
  JSON.stringify(cComplex.map((l) => ({ d: l.disabled }))),
);

for (const scheme of ['a', 'b', 'c']) {
  const levels = simpleByScheme[scheme];
  check(
    `${scheme.toUpperCase()} · 简单命令：三档全可用`,
    levels.length === 3 && levels.every((l) => !l.disabled),
    JSON.stringify(levels.map((l) => ({ d: l.disabled }))),
  );
}

check('控制台无报错', errors.length === 0, errors.join(' | '));

const failed = checks.filter((c) => !c.ok);
for (const c of checks) {
  console.log(`${c.ok ? '✓' : '×'} ${c.name}${c.ok ? '' : `  → ${c.detail}`}`);
}
console.log(failed.length === 0 ? '\n全部通过' : `\n失败 ${failed.length} 项`);
process.exit(failed.length === 0 ? 0 : 1);
