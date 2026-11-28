/**
 * `ToolSearchPreview` 三视口验收（真实 Chromium）。
 *
 * 为什么要真浏览器：本组件的关键视觉约束是「两行截断 + 不横向溢出」，
 * 依赖 `-webkit-line-clamp` 与 flex 换行在真实布局引擎里的结果 ——
 * jsdom 没有布局引擎（`scrollWidth / clientHeight` 恒为 0），断言会永远「通过」。
 *
 * 运行方式见同目录 `README.md`（需 dev server 已在 127.0.0.1:5173 运行）。
 *
 * ⚠️ playwright 用动态导入 + NODE_PATH 的原因见 `verify-chat-content-width.ts` 顶部注释。
 */
let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('无法解析 playwright —— 请在仓库根目录用以下命令运行:');
  console.error(
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-tool-search-preview.ts',
  );
  process.exit(1);
}

// 空导出让本文件成为模块：否则 tsc 会把所有 verify-*.ts 放进同一全局作用域，
// 报一串 `Cannot redeclare block-scoped variable 'chromium' / 'browser' / 'failures'`。
export {};

const URL = 'http://127.0.0.1:5173/harness/tool-search-preview.html';
const PAGE_VIEWPORT = { width: 1400, height: 2400 } as const;
const VIEWPORTS = [375, 768, 1280] as const;
/** 签名行高 10.5px × 1.5 ≈ 15.75px；三行 clamp 的容差上限（47.25 → 50）。 */
const MAX_SIGNATURE_HEIGHT_PX = 50;
/** 布局亚像素误差容忍（1px 内不算溢出）。 */
const OVERFLOW_TOLERANCE_PX = 1;

const failures: string[] = [];
const passes: string[] = [];

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passes.push(name);
    return;
  }
  failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { ...PAGE_VIEWPORT } });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-case="matches"] .tool-search', { timeout: 30_000 });

  for (const width of VIEWPORTS) {
    const scope = `[data-viewport="${width}"]`;

    // ── 1. 四个用例都渲染出来了（空态不能被吞成空白） ──
    check(
      `${width}px · 命中态渲染工具清单`,
      (await page.locator(`${scope} [data-case="matches"] [data-tool-search-hit]`).count()) === 3,
      `命中条目数 ${await page.locator(`${scope} [data-case="matches"] [data-tool-search-hit]`).count()}`,
    );
    check(
      `${width}px · 空态渲染中文结论`,
      (await page.locator(`${scope} [data-case="empty"] .tool-search-empty-title`).count()) === 1,
    );
    check(
      `${width}px · 空态渲染建议关键词 chip`,
      (await page.locator(`${scope} [data-case="empty"] .tool-search-chip`).count()) === 4,
      `chip 数 ${await page.locator(`${scope} [data-case="empty"] .tool-search-chip`).count()}`,
    );

    // ── 2. 视口容器不横向溢出（换行 / clamp 真的生效） ──
    const overflow = await page.locator(scope).evaluate((node, tolerance) => {
      const element = node as HTMLElement;
      return {
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        overflowed: element.scrollWidth - element.clientWidth > tolerance,
      };
    }, OVERFLOW_TOLERANCE_PX);
    check(
      `${width}px · 无横向溢出`,
      !overflow.overflowed,
      `scrollWidth ${overflow.scrollWidth} > clientWidth ${overflow.clientWidth}`,
    );

    // ── 3. 长签名被 clamp 到两行（而不是把卡片撑高） ──
    const signature = await page
      .locator(`${scope} [data-case="matches"] [data-tool-search-hit="0"] .tool-search-signature`)
      .evaluate((node) => {
        const element = node as HTMLElement;
        return {
          height: element.clientHeight,
          scrollHeight: element.scrollHeight,
          text: element.textContent ?? '',
        };
      });
    check(
      `${width}px · 长签名三行内截断`,
      signature.height <= MAX_SIGNATURE_HEIGHT_PX,
      `高度 ${signature.height}px`,
    );
    // 三行必须够放下真实长度的签名（`codegraph_node` 七参数）：不够说明 clamp 设小了，
    // 用户就看不到 `limit?: integer` 之后的参数——这正是本轮从两行提到三行的原因。
    check(
      `${width}px · 长签名完整可见（无垂直裁切）`,
      signature.scrollHeight - signature.height <= OVERFLOW_TOLERANCE_PX,
      `scrollHeight ${signature.scrollHeight} > clientHeight ${signature.height}`,
    );
    check(
      `${width}px · 签名内容完整（clamp 只裁视觉，不裁文本）`,
      signature.text.includes('workspaceRoot?: string') && signature.text.includes('symbolsOnly?'),
      signature.text.slice(0, 80),
    );

    // ── 4. 「必填其一」tag 与工具名同行且不越界 ──
    const alt = await page
      .locator(`${scope} [data-case="matches"] [data-tool-search-hit="0"] .tool-search-alt`)
      .evaluate((node, tolerance) => {
        const element = node as HTMLElement;
        const container = element.closest('.tool-search') as HTMLElement | null;
        const box = element.getBoundingClientRect();
        const parentBox = (container ?? element).getBoundingClientRect();
        return {
          text: element.textContent ?? '',
          right: box.right,
          parentRight: parentBox.right,
          fits: box.right - parentBox.right <= tolerance,
        };
      }, OVERFLOW_TOLERANCE_PX);
    check(`${width}px · 必填其一 tag 文案`, alt.text.includes('symbol | file'), alt.text);
    check(
      `${width}px · 必填其一 tag 不越界`,
      alt.fits,
      `right ${alt.right} vs 容器 ${alt.parentRight}`,
    );

    // ── 5. 达到 limit 时的截断提示（这是用户判断「还有没有更多」的唯一依据） ──
    const truncatedNote = await page
      .locator(`${scope} [data-case="matches-truncated"] .tool-search-note`)
      .textContent();
    check(
      `${width}px · 达到 limit 时提示可能被截断`,
      (truncatedNote ?? '').includes('已达上限 2'),
      truncatedNote ?? '',
    );

    // ── 6. 无建议关键词时不渲染「换个更宽泛的关键词试试」空壳 ──
    check(
      `${width}px · 无建议时不渲染提示行`,
      (await page.locator(`${scope} [data-case="empty-bare"] .tool-search-empty-hint`).count()) ===
        0,
    );

    // ── 7. 截图落盘（供人工复核观感） ──
    await page
      .locator(scope)
      .screenshot({ path: `apps/web/harness/tool-search-preview-artifacts/viewport-${width}.png` });
  }
} finally {
  await browser.close();
}

for (const line of passes) console.log(`  ✓ ${line}`);
for (const line of failures) console.error(`  ✗ ${line}`);
console.log(
  `\n${failures.length === 0 ? 'PASS' : 'FAIL'} — ${passes.length} 项通过 / ${failures.length} 项失败`,
);
process.exit(failures.length === 0 ? 0 : 1);
