/**
 * 「思考过程」折叠行（`HiddenReasoningNotice`）单行形态验收（真实 Chromium）。
 *
 * 为什么要真浏览器：预览必须**只占一行**且被省略号收尾，这依赖于
 * `min-width: 0` + `text-overflow: ellipsis` 在真实 flex 链里的布局结果 ——
 * jsdom 没有布局引擎，`scrollWidth / clientWidth` 恒为 0，断言会永远「通过」。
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
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-reasoning-notice-one-line.ts',
  );
  process.exit(1);
}

const URL = 'http://127.0.0.1:5173/harness/reasoning-notice-one-line.html';
const PAGE_VIEWPORT = { width: 900, height: 800 } as const;
/** 单行高度上限：2px 上下内距 + 12px × 1.5 行高 = 22px，留 4px 余量。 */
const MAX_ROW_HEIGHT_PX = 26;
/** 展开态正文高度上限（`REASONING_EXPANDED_MAX_HEIGHT` 的 px 分支）。 */
const MAX_EXPANDED_BODY_HEIGHT_PX = 480;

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
  await page.waitForSelector('[data-case="long"] .assistant-reasoning-notice', {
    timeout: 30_000,
  });

  const noticeCount = await page.locator('.assistant-reasoning-notice').count();
  check('三个用例各渲染一行「思考过程」折叠行', noticeCount === 3, `实际 ${noticeCount}`);

  const columnRect = await page.locator('[data-testid="column"]').boundingBox();
  check('内容列已渲染且有宽度', columnRect !== null && columnRect.width > 0);

  // ── 用例 1：超长一句必须收成一行 ──────────────────────────────
  const longMeasured = await page.locator('[data-case="long"]').evaluate((scope) => {
    const notice = scope.querySelector<HTMLElement>('.assistant-reasoning-notice');
    const label = scope.querySelector<HTMLElement>('.assistant-reasoning-notice-label');
    const preview = scope.querySelector<HTMLElement>('.assistant-reasoning-notice-preview');
    if (!notice || !label || !preview) return null;
    const noticeStyle = getComputedStyle(notice);
    const previewStyle = getComputedStyle(preview);
    const noticeRect = notice.getBoundingClientRect();
    const labelRect = label.getBoundingClientRect();
    return {
      noticeHeight: noticeRect.height,
      noticeRight: noticeRect.right,
      labelLeft: labelRect.left,
      noticeColor: noticeStyle.color,
      whiteSpace: previewStyle.whiteSpace,
      textOverflow: previewStyle.textOverflow,
      overflow: previewStyle.overflow,
      previewClientWidth: preview.clientWidth,
      previewScrollWidth: preview.scrollWidth,
      previewText: preview.textContent ?? '',
    };
  });

  if (!longMeasured) {
    check('超长用例的折叠行已渲染', false);
  } else {
    check(
      `超长一句整行高度 = 一行（≤ ${MAX_ROW_HEIGHT_PX}px）`,
      longMeasured.noticeHeight <= MAX_ROW_HEIGHT_PX,
      `实际 ${longMeasured.noticeHeight}px`,
    );
    check(
      '预览被真实截断（scrollWidth > clientWidth）',
      longMeasured.previewScrollWidth > longMeasured.previewClientWidth + 2,
      `scroll=${longMeasured.previewScrollWidth} client=${longMeasured.previewClientWidth}`,
    );
    check(
      '预览的截断声明为单行省略号',
      longMeasured.whiteSpace === 'nowrap' &&
        longMeasured.textOverflow === 'ellipsis' &&
        longMeasured.overflow === 'hidden',
      `whiteSpace=${longMeasured.whiteSpace} textOverflow=${longMeasured.textOverflow} overflow=${longMeasured.overflow}`,
    );
    check(
      '预览文本未被 JS 裁剪（title 悬停可看全文）',
      longMeasured.previewText.length > 80,
      `实际 ${longMeasured.previewText.length} 字符`,
    );
    if (columnRect) {
      check(
        '折叠行右侧未溢出内容列',
        longMeasured.noticeRight <= columnRect.x + columnRect.width + 1,
        `right=${longMeasured.noticeRight} columnRight=${columnRect.x + columnRect.width}`,
      );
      check(
        '标题左缘与内容列对齐（负边距抵消自身 padding）',
        Math.abs(longMeasured.labelLeft - columnRect.x) <= 1,
        `labelLeft=${longMeasured.labelLeft} columnLeft=${columnRect.x}`,
      );
    }
    // 主题链：token 未定义会落到透明/继承色，内联断言发现不了。
    check(
      '折叠行颜色由主题 token 解析（非透明）',
      longMeasured.noticeColor !== 'rgba(0, 0, 0, 0)' && longMeasured.noticeColor !== '',
      longMeasured.noticeColor,
    );
  }

  // ── 用例 2：多行取「最新一句」 ────────────────────────────────
  const multiPreview = await page
    .locator('[data-case="multi"] .assistant-reasoning-notice-preview')
    .textContent();
  check(
    '多行思考的预览取最后一个非空行',
    multiPreview === '最后一句：把预览换成最新一句话。',
    `实际 ${JSON.stringify(multiPreview)}`,
  );

  // ── 用例 3：点击展开 / 收起 ──────────────────────────────────
  const expandable = page.locator('[data-case="expandable"]');
  const bodyBefore = await expandable.locator('.assistant-reasoning-body').count();
  check('折叠态没有正文容器', bodyBefore === 0, `实际 ${bodyBefore}`);

  await expandable.locator('.assistant-reasoning-notice').click();
  await expandable.locator('.assistant-reasoning-body').waitFor({ timeout: 10_000 });

  const expanded = await expandable.evaluate((scope) => {
    const notice = scope.querySelector<HTMLElement>('.assistant-reasoning-notice');
    const body = scope.querySelector<HTMLElement>('.assistant-reasoning-body');
    if (!notice || !body) return null;
    const bodyStyle = getComputedStyle(body);
    return {
      ariaExpanded: notice.getAttribute('aria-expanded'),
      hasPreview: scope.querySelector('.assistant-reasoning-notice-preview') !== null,
      bodyHeight: body.clientHeight,
      bodyOverflow: bodyStyle.overflow,
      bodyText: body.textContent ?? '',
    };
  });

  if (!expanded) {
    check('展开后正文容器已渲染', false);
  } else {
    check(
      '展开后 aria-expanded = true',
      expanded.ariaExpanded === 'true',
      expanded.ariaExpanded ?? '',
    );
    check('展开后标题行不再重复预览', expanded.hasPreview === false);
    check(
      '展开正文含完整思考内容',
      expanded.bodyText.includes('第二段思考'),
      expanded.bodyText.slice(0, 60),
    );
    check(
      `展开正文高度不超过 ${MAX_EXPANDED_BODY_HEIGHT_PX}px（块内滚动）`,
      expanded.bodyHeight <= MAX_EXPANDED_BODY_HEIGHT_PX + 1,
      `实际 ${expanded.bodyHeight}px`,
    );
    check('展开正文可块内滚动', expanded.bodyOverflow === 'auto', expanded.bodyOverflow);
  }

  await expandable.locator('.assistant-reasoning-notice').click();
  const bodyAfterCollapse = await expandable.locator('.assistant-reasoning-body').count();
  check('再次点击收起，正文容器移除', bodyAfterCollapse === 0, `实际 ${bodyAfterCollapse}`);

  const docScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  check(
    `页面不出现横向溢出（文档宽 ≤ ${PAGE_VIEWPORT.width}）`,
    docScrollWidth <= PAGE_VIEWPORT.width + 1,
    `scrollWidth=${docScrollWidth}`,
  );

  await page.screenshot({ path: '/tmp/reasoning-notice-one-line-dark.png', fullPage: true });
} finally {
  await browser.close();
}

console.log(`\n思考过程折叠行单行验收：${passes.length} 通过 / ${failures.length} 失败`);
if (failures.length > 0) {
  console.log('失败项：');
  for (const failure of failures) {
    console.log(`  ✗ ${failure}`);
  }
  process.exitCode = 1;
} else {
  console.log('全部通过 ✅');
}
