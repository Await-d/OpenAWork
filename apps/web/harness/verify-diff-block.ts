/**
 * 变更块 / 行内差异验收：确认展示层「重新表达」的结果，而不只是 diff 文本换皮。
 *
 * 覆盖四类曾经出过问题或容易回退的行为：
 * 1. 单行替换**不该**出现块头（求和阈值会在 1+1=2 处误判）；
 * 2. 单行 import 拆多行 → 块头 `−1 +4`，且逐行交替被消除（先全删再全增）；
 * 3. 未变化的 `import type …` 必须归为上下文（贪心配对会把它误报成删除）；
 * 4. 行内差异既不吞掉分号以外的语义，也不吞掉语法着色。
 *
 * 运行：
 *   NODE_PATH=packages/browser-automation/node_modules \
 *     bun apps/web/harness/verify-diff-block.ts
 */

// 显式标记为模块：harness 下多个 verify 脚本都是「无 import/export 的顶层 await 脚本」，
// 编辑器语言服务会把它们并进同一作用域而互相报 `Cannot redeclare`（实际不影响运行，
// 因为本目录不在任何 tsconfig 的 include 内）。
export {};

let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('无法解析 playwright —— 请在仓库根目录用以下命令运行：');
  console.error(
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-diff-block.ts',
  );
  process.exit(1);
}

const BASE = process.env.DIFF_BLOCK_BASE_URL ?? 'http://127.0.0.1:5174';
const OUT_DIR = 'apps/web/harness/diff-block-artifacts';

const browser = await chromium.launch();
const results: string[] = [];
let failures = 0;

for (const mode of ['dark', 'light'] as const) {
  for (const width of [375, 768, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));

    await page.goto(`${BASE}/harness/diff-block.html?mode=${mode}`, { waitUntil: 'load' });
    await page.waitForSelector('[data-case="multi"] [data-diff-view-mode]', {
      state: 'attached',
      timeout: 60000,
    });
    await page.waitForTimeout(400);

    const checks: string[] = [];
    const assert = (name: string, ok: boolean, detail = ''): void => {
      if (!ok) failures += 1;
      checks.push(`${ok ? '✓' : '✗'} ${name}${detail ? ` · ${detail}` : ''}`);
    };

    // ── 1. 单行替换不出块头 ────────────────────────────────────────────
    const singleHeads = await page.locator('[data-case="single"] [data-diff-block-header]').count();
    assert('单行替换不出现块头', singleHeads === 0, `${singleHeads} 处`);
    const singleChanges = await page
      .locator(
        '[data-case="single"] [data-diff-row="removed"], [data-case="single"] [data-diff-row="added"]',
      )
      .count();
    assert('单行替换本身仍渲染为变更行', singleChanges === 2, `${singleChanges} 行`);

    // ── 2. 单行 import 拆多行：块头与文案 ──────────────────────────────
    const multiHeads = page.locator('[data-case="multi"] [data-diff-block-header]');
    const multiHeadCount = await multiHeads.count();
    assert('多行改写出现块头', multiHeadCount === 1, `${multiHeadCount} 处`);
    if (multiHeadCount === 1) {
      const headText = (await multiHeads.first().textContent())?.replace(/\s+/gu, '') ?? '';
      assert('块头报出删除计数', headText.includes('−1'), headText);
      assert('块头报出新增计数', headText.includes('+4'), headText);
      assert('块头报出所在行区间', headText.includes('第2–5行'), headText);
    }

    // ── 3. 块内先全删、再全增（消除逐行交替） ──────────────────────────
    const blockKinds = await page
      .locator('[data-case="multi"] [data-diff-block]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-diff-row')));
    assert(
      '块内先列全部删除再列全部新增',
      JSON.stringify(blockKinds) ===
        JSON.stringify(['removed', 'added', 'added', 'added', 'added']),
      JSON.stringify(blockKinds),
    );

    // ── 4. 未变化的 import type 归为上下文 ─────────────────────────────
    const contextTexts = await page
      .locator('[data-case="multi"] [data-diff-row="context"]')
      .allTextContents();
    assert(
      '未变化的 import type 行归为上下文',
      contextTexts.some((text) => text.includes('import type { TroubleshootBundleInput')),
      `${contextTexts.length} 个上下文行`,
    );
    const removedTexts = await page
      .locator('[data-case="multi"] [data-diff-row="removed"]')
      .allTextContents();
    assert(
      '被删除的只有原来那一条 import',
      removedTexts.length === 1 && removedTexts[0]?.includes('buildTroubleshootBundleMarkdown'),
      `${removedTexts.length} 行`,
    );

    // ── 5. 整段重写：块头计数 ──────────────────────────────────────────
    const rewriteHead = page.locator('[data-case="rewrite"] [data-diff-block-header]');
    const rewriteHeadCount = await rewriteHead.count();
    assert('整段重写出现块头', rewriteHeadCount === 1, `${rewriteHeadCount} 处`);
    if (rewriteHeadCount === 1) {
      const headText = (await rewriteHead.first().textContent())?.replace(/\s+/gu, '') ?? '';
      assert('整段重写块头为 −3 +3', headText.includes('−3') && headText.includes('+3'), headText);
    }

    // ── 6. 行内差异：分号中性 + 语法着色保留 ───────────────────────────
    const addedChanged = page.locator(
      '[data-case="inline"] [data-diff-row="added"] span[style*="background"]',
    );
    const changedCount = await addedChanged.count();
    assert('新增行有行内改写片段', changedCount > 0, `${changedCount} 段`);
    if (changedCount > 0) {
      const joined = (await addedChanged.allTextContents()).join('');
      assert('改写片段包含真实改动内容', joined.includes('1 + rate'), `实际「${joined}」`);
      assert('改写片段不吞掉行尾分号', !joined.includes(';'), `实际「${joined}」`);
    }

    const removedChanged = await page
      .locator('[data-case="inline"] [data-diff-row="removed"] span[style*="background"]')
      .count();
    assert(
      '删除行没有虚构的改写片段（分号未被误标）',
      removedChanged === 0,
      `${removedChanged} 段`,
    );

    const addedHljs = await page
      .locator('[data-case="inline"] [data-diff-row="added"] span[class*="hljs-"]')
      .count();
    assert('被改的行仍保留语法着色', addedHljs > 0, `${addedHljs} 个 token`);

    // ── 7. 双栏布局同样有行内差异 ──────────────────────────────────────
    const splitChanged = await page
      .locator('[data-case="inline-split"] [data-diff-row="added"] span[style*="background"]')
      .count();
    assert('双栏布局也渲染行内差异', splitChanged > 0, `${splitChanged} 段`);

    // ── 8. 行号 gutter 分隔线（minimal 下确实生效） ────────────────────
    const gutterBorder = await page
      .locator('[data-case="multi"] [data-diff-row="context"]')
      .first()
      .evaluate((row) => {
        const cells = row.querySelectorAll(':scope > div');
        const style = getComputedStyle(cells[0] as Element);
        return { style: style.borderRightStyle, width: style.borderRightWidth };
      });
    assert(
      '旧行号右侧有分隔线',
      gutterBorder.style === 'solid' && gutterBorder.width === '1px',
      JSON.stringify(gutterBorder),
    );

    // ── 9. 无横向溢出 / 无页面异常 ─────────────────────────────────────
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert('无横向溢出', overflow <= 0, `${overflow}px`);
    assert('无页面异常', errors.length === 0, errors.join(' | '));

    await page.locator('body').screenshot({ path: `${OUT_DIR}/${mode}-${width}.png` });
    results.push(`### ${mode} / ${width}px\n${checks.join('\n')}`);
    await page.close();
  }
}

await browser.close();
console.log(results.join('\n\n'));
console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
