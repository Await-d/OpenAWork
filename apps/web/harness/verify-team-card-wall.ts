/**
 * team 角色窗口墙验收（真实 Chromium）。
 *
 * 运行（仓库根目录，需 Vite dev server 已在 127.0.0.1:5173 运行）：
 *   NODE_PATH=packages/browser-automation/node_modules \
 *     bun apps/web/harness/verify-team-card-wall.ts
 *
 * 断言口径见 `team-card-wall-entry.tsx` 顶部注释。
 */
let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('无法解析 playwright —— 请在仓库根目录用以下命令运行：');
  console.error(
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-team-card-wall.ts',
  );
  process.exit(1);
}

const URL = 'http://127.0.0.1:5173/harness/team-card-wall.html';
const PANEL_CASES = [480, 760, 1030];
const SHOT_DIR = '/tmp/opencode';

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
  const page = await browser.newPage({ viewport: { width: 1920, height: 4000 } });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[aria-label="团队角色窗口墙"]', { timeout: 30_000 });

  for (const width of PANEL_CASES) {
    const panel = page.locator(`[data-panel-width="${String(width)}"]`);

    // 1) 头部标题必须完整可见（不得被右侧提示挤掉 / 裁字）。
    const titleBox = await panel
      .locator('span', { hasText: '角色窗口墙' })
      .first()
      .evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          width: rect.width,
          height: rect.height,
          scrollWidth: el.scrollWidth,
          scrollHeight: el.scrollHeight,
          fontSize: Number.parseFloat(style.fontSize),
          whiteSpace: style.whiteSpace,
          text: el.textContent ?? '',
        };
      });
    check(
      `[${String(width)}] 标题完整不裁切`,
      titleBox.text === '角色窗口墙' &&
        titleBox.scrollWidth <= Math.ceil(titleBox.width) + 1 &&
        titleBox.height <= titleBox.fontSize * 2,
      `text=${titleBox.text} w=${String(titleBox.width)} scrollW=${String(titleBox.scrollWidth)} h=${String(titleBox.height)}`,
    );

    // 2) 面板自身不得有横向溢出。
    const panelOverflow = await panel
      .locator('[aria-label="团队角色窗口墙"]')
      .evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    check(
      `[${String(width)}] 面板无横向溢出`,
      panelOverflow.scrollWidth <= panelOverflow.clientWidth + 1,
      `scrollW=${String(panelOverflow.scrollWidth)} clientW=${String(panelOverflow.clientWidth)}`,
    );

    // 3) 每张卡片：折叠态高度一致（同排对齐），且卡内不横向溢出。
    const cardMetrics = await panel
      .locator('section[aria-label$="的对话窗口"]')
      .evaluateAll((els) =>
        els.map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            label: el.getAttribute('aria-label') ?? '',
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          };
        }),
      );
    for (const card of cardMetrics) {
      check(
        `[${String(width)}] ${card.label} 无横向溢出`,
        card.scrollWidth <= card.clientWidth + 1,
        `scrollW=${String(card.scrollWidth)} clientW=${String(card.clientWidth)}`,
      );
    }
    const heights = cardMetrics.map((card) => card.height);
    // 同排卡片不得因正文长短而参差。底栏（「完整会话」）与终态条各会多加一行，
    // 那是既有的卡片形态差异，因此只要求差值不超过一条底栏的高度（32px）。
    const spread = Math.max(...heights) - Math.min(...heights);
    check(
      `[${String(width)}] 折叠态卡片高度不参差（差值 ≤ 32px）`,
      spread <= 32,
      `heights=${heights.join(',')} spread=${String(spread)}`,
    );

    await page.screenshot({
      path: `${SHOT_DIR}/team-card-wall-panel-${String(width)}.png`,
      clip: await panel.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }),
    });
  }

  // 展开态：卡片墙的主要阅读态。检查卡片不横向溢出，且消息区已贴底。
  const expandedPanel = page.locator('[data-panel-width="1030"]');
  await expandedPanel.getByRole('button', { name: '全部展开' }).click();
  await page.waitForTimeout(400);

  const expandedMetrics = await expandedPanel
    .locator('section[aria-label$="的对话窗口"]')
    .evaluateAll((els) =>
      els.map((el) => {
        const rect = el.getBoundingClientRect();
        const body = el.querySelector<HTMLElement>('[data-testid="team-card-message-body"]');
        return {
          label: el.getAttribute('aria-label') ?? '',
          height: Math.round(rect.height),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          bodyExpanded: body?.getAttribute('data-expanded') ?? '',
          bodyAtBottom: body ? body.scrollHeight - body.scrollTop - body.clientHeight <= 2 : false,
          bodyScrollTop: body?.scrollTop ?? -1,
          bodyScrollHeight: body?.scrollHeight ?? -1,
          bodyClientHeight: body?.clientHeight ?? -1,
        };
      }),
    );
  for (const card of expandedMetrics) {
    check(
      `[展开] ${card.label} 无横向溢出`,
      card.scrollWidth <= card.clientWidth + 1,
      `scrollW=${String(card.scrollWidth)} clientW=${String(card.clientWidth)}`,
    );
    check(
      `[展开] ${card.label} 消息区贴底`,
      card.bodyExpanded === 'true' && card.bodyAtBottom,
      `expanded=${card.bodyExpanded} top=${String(card.bodyScrollTop)} scrollH=${String(
        card.bodyScrollHeight,
      )} clientH=${String(card.bodyClientHeight)}`,
    );
  }
  const expandedHeights = expandedMetrics.map((card) => card.height);
  const expandedSpread = Math.max(...expandedHeights) - Math.min(...expandedHeights);
  check(
    '[展开] 展开卡高度不参差（差值 ≤ 32px）',
    expandedSpread <= 32,
    `heights=${expandedHeights.join(',')} spread=${String(expandedSpread)}`,
  );

  await page.screenshot({
    path: `${SHOT_DIR}/team-card-wall-panel-1030-expanded.png`,
    clip: await expandedPanel.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }),
  });

  // 4) 双栏宽度分配：主对话区在 1920 视口下应分到「多数」宽度。
  const dual = page.locator('[data-dual-width="1670"]');
  const mainBox = await dual.locator('[data-main-panel]').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { width: Math.round(rect.width) };
  });
  const sideBox = await dual.locator('[aria-label="团队层级消息汇总"]').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { width: Math.round(rect.width) };
  });
  const dualTotal = mainBox.width + sideBox.width;
  const mainRatio = mainBox.width / dualTotal;
  check(
    '[dual] 主对话区占多数宽度（≥ 50%）',
    mainRatio >= 0.5,
    `main=${String(mainBox.width)} side=${String(sideBox.width)} ratio=${mainRatio.toFixed(3)}`,
  );

  await page.screenshot({
    path: `${SHOT_DIR}/team-card-wall-dual.png`,
    clip: await dual.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }),
  });
} finally {
  await browser.close();
}

console.log(
  `\n通过 ${String(passes.length)} / 共 ${String(passes.length + failures.length)} 条断言`,
);
for (const line of passes) console.log(`  ✓ ${line}`);
if (failures.length > 0) {
  console.log('\n失败：');
  for (const line of failures) console.log(`  ✗ ${line}`);
  process.exit(1);
}
