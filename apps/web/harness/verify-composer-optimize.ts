/**
 * `ChatComposerOptimize` 三视口验收。
 *
 * 面板夹在消息区与输入框之间，可用高度有限——三个候选各自的 `text` 是**完整提示词**
 * （候选 2/3 还是 LangGPT 结构），所以「撑爆可视区」「标题露裸 `##`」这类问题只有
 * 真实排版能测出来。
 *
 * 断言按**目标态**编写：改动前这些 `data-*` 钩子都不存在，会成批红；改完转绿。
 * 运行方式见同目录 `README.md`（需 dev server 已在 127.0.0.1:5173 运行）。
 */
let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('无法解析 playwright —— 请在仓库根目录用以下命令运行:');
  console.error(
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-composer-optimize.ts',
  );
  process.exit(1);
}

// 空导出让本文件成为模块（否则 tsc 把所有 verify-*.ts 放同一全局作用域）。
export {};

const URL = 'http://127.0.0.1:5173/harness/composer-optimize.html';
const PAGE_VIEWPORT = { width: 1400, height: 2600 } as const;
const VIEWPORTS = [375, 768, 1280] as const;
const OVERFLOW_TOLERANCE_PX = 1;
/** 面板自身上限（`min(62vh, 560px)` 的常量上限）。 */
const PANEL_MAX_HEIGHT = 560;
/** 正文滚动区的合理高度上限：再高就说明它没被 flex 压缩。 */
const BODY_MAX_HEIGHT = 420;
/**
 * 评估接管正文后，评估正文区至少要有这么多可视高度。
 *
 * 实测值 327（375px）/ 342（768px 及以上）。取 200 是「还能看清评分与建议」的下限：
 * 修复前这里被压到 **16px**（只剩一行）——那正是本组断言要防的回归。
 */
const MIN_EVAL_BODY_HEIGHT = 200;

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
  await page.waitForSelector('.composer-optimize-popover', { timeout: 30_000 });

  for (const width of VIEWPORTS) {
    const scope = `[data-viewport="${width}"]`;
    const host = page.locator(`${scope} [data-optimize-host="true"]`);

    // ── 1. 面板必须在宿主可视区内（不能把输入框挤出视野）─────────────────
    const geometry = await host.evaluate((node) => {
      const element = node as HTMLElement;
      const popover = element.querySelector<HTMLElement>('.composer-optimize-popover');
      if (!popover) return null;
      const hostBox = element.getBoundingClientRect();
      const popoverBox = popover.getBoundingClientRect();
      return {
        hostHeight: hostBox.height,
        popoverHeight: popoverBox.height,
        popoverTop: popoverBox.top,
        hostTop: hostBox.top,
      };
    });
    check(`${width}px · 面板存在`, geometry !== null);
    if (geometry) {
      check(
        `${width}px · 面板未被宿主上沿裁掉`,
        geometry.hostTop - geometry.popoverTop <= OVERFLOW_TOLERANCE_PX,
        `popoverTop=${geometry.popoverTop} hostTop=${geometry.hostTop}`,
      );
      check(
        `${width}px · 面板高度受控（≤ ${PANEL_MAX_HEIGHT}）`,
        geometry.popoverHeight <= PANEL_MAX_HEIGHT + OVERFLOW_TOLERANCE_PX,
        `popover=${geometry.popoverHeight}`,
      );
    }

    // ── 2. 原文对照必须存在（用户要能看出「改了什么」）────────────────────
    const originalCount = await page.locator(`${scope} [data-optimize-original="true"]`).count();
    check(`${width}px · 展示原始提示词作为对照`, originalCount === 1, `count=${originalCount}`);

    // ── 3. 正文区是可滚动区（高约束 + overflow auto）──────────────────────
    // 不断言「此刻必须有滚动条」：当前候选可能刚好装得下。要守的是**具备滚动能力**
    // 且高度被 flex 压缩住 —— 这两条同时成立，长候选进来才不会撑爆面板。
    const bodyLocator = page.locator(`${scope} [data-optimize-candidate-body="true"]`);
    const bodyCount = await bodyLocator.count();
    check(`${width}px · 候选正文容器存在`, bodyCount > 0, `count=${bodyCount}`);
    const bodyState = bodyCount
      ? await bodyLocator.first().evaluate((node) => {
          const element = node as HTMLElement;
          const style = getComputedStyle(element);
          return {
            clientHeight: element.clientHeight,
            overflowY: style.overflowY,
            scrollHeight: element.scrollHeight,
          };
        })
      : null;
    check(
      `${width}px · 正文区可滚动（overflow-y: auto）`,
      bodyState !== null && bodyState.overflowY === 'auto',
      bodyState === null ? '容器不存在' : `overflowY=${bodyState.overflowY}`,
    );
    check(
      `${width}px · 正文区高度受控（≤ ${BODY_MAX_HEIGHT}）`,
      bodyState !== null && bodyState.clientHeight <= BODY_MAX_HEIGHT,
      bodyState === null ? '容器不存在' : `clientHeight=${bodyState.clientHeight}`,
    );

    // ── 4. markdown 标题不得以裸 `##` 留在正文里 ───────────────────────────
    const contentLocator = page.locator(`${scope} [data-optimize-body-content="true"]`);
    const contentCount = await contentLocator.count();
    const rawHeadingCount = contentCount
      ? await contentLocator.first().evaluate((node) => {
          const text = (node as HTMLElement).textContent ?? '';
          return (text.match(/^##\s/gm) ?? []).length;
        })
      : -1;
    check(
      `${width}px · 结构化候选的标题已渲染（不露裸 ##）`,
      rawHeadingCount === 0,
      rawHeadingCount < 0 ? '内容容器不存在' : `发现 ${rawHeadingCount} 处裸 ##`,
    );
    const headingCount = await page
      .locator(`${scope} [data-optimize-section-heading="true"]`)
      .count();
    check(`${width}px · 小节标题按结构渲染`, headingCount > 0, `count=${headingCount}`);

    // ── 5. 评分可见（模型给了 score 就要展示）─────────────────────────────
    const scoreCount = await page.locator(`${scope} [data-optimize-score="true"]`).count();
    check(`${width}px · 候选评分可见`, scoreCount >= 1, `count=${scoreCount}`);

    // ── 6. 候选 tab 可切换（一次只渲染一个，面板高度与候选数解耦）─────────
    const tabs = page.locator(`${scope} [data-optimize-tab]`);
    const tabCount = await tabs.count();
    check(`${width}px · 三个候选各有 tab`, tabCount === 3, `count=${tabCount}`);
    const activeTab = page.locator(`${scope} [data-optimize-tab][data-active="true"]`);
    check(`${width}px · 只有一个激活 tab`, (await activeTab.count()) === 1);

    // ── 7. 三视口无横向溢出 ───────────────────────────────────────────────
    const overflow = await host.evaluate((node, tolerance) => {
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

    await page.locator(scope).screenshot({
      path: `apps/web/harness/composer-optimize-artifacts/viewport-${width}.png`,
    });
  }

  // ── 8. 评估结果场景：评估面板必须接管正文区，且「应用修复」可达 ─────────────
  // 另开一个 page：场景由查询串切换（`?scenario=evaluate`），与候选场景共用
  // 同一份组件与 CSS。不断言这组，就等于没守“点了评估之后能不能落地”。
  const evaluatePage = await browser.newPage({ viewport: { ...PAGE_VIEWPORT } });
  await evaluatePage.goto(`${URL}?scenario=evaluate`, { waitUntil: 'domcontentloaded' });
  await evaluatePage.waitForSelector('.composer-optimize-popover', { timeout: 30_000 });

  for (const width of VIEWPORTS) {
    const scope = `[data-viewport="${width}"]`;
    const prefix = `${width}px · 评估模式`;

    // 面板自身不得有「被 overflow:hidden 吞掉」的内容：
    // 面板是 `overflow: hidden` 的封顶容器，内容若超出又无处可滚，就是无声丢失。
    const panelState = await evaluatePage
      .locator(`${scope} .composer-optimize-popover`)
      .first()
      .evaluate((node) => {
        const element = node as HTMLElement;
        return { clientHeight: element.clientHeight, scrollHeight: element.scrollHeight };
      });
    check(
      `${prefix}：面板自身无隐藏溢出`,
      panelState.scrollHeight - panelState.clientHeight <= OVERFLOW_TOLERANCE_PX,
      `scroll=${panelState.scrollHeight} client=${panelState.clientHeight}`,
    );

    // 候选正文必须让位（两者并排时实测把正文压成 16px）
    check(
      `${prefix}：候选正文让位`,
      (await evaluatePage.locator(`${scope} [data-optimize-candidate-body="true"]`).count()) === 0,
    );

    const evalBody = evaluatePage.locator(`${scope} [data-optimize-evaluate-body="true"]`);
    const evalBodyState = (await evalBody.count())
      ? await evalBody.first().evaluate((node) => {
          const element = node as HTMLElement;
          return {
            clientHeight: element.clientHeight,
            overflowY: getComputedStyle(element).overflowY,
          };
        })
      : null;
    check(
      `${prefix}：评估正文可滚动`,
      evalBodyState !== null && evalBodyState.overflowY === 'auto',
      evalBodyState === null ? '容器不存在' : `overflowY=${evalBodyState.overflowY}`,
    );
    check(
      `${prefix}：评估正文有实际可视高度（≥ ${MIN_EVAL_BODY_HEIGHT}）`,
      evalBodyState !== null && evalBodyState.clientHeight >= MIN_EVAL_BODY_HEIGHT,
      evalBodyState === null ? '容器不存在' : `clientHeight=${evalBodyState.clientHeight}`,
    );

    // 「应用修复到输入框」是评估闭环唯一的落地动作：滚到底必须完整可见。
    // 不断言“不滚就可见”：容器内元素未滚到底时 rect 落在容器外是预期行为。
    if (evalBodyState !== null) {
      await evalBody.first().evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
    }
    const applyState = await evaluatePage.locator(scope).evaluate((section) => {
      const popover = section.querySelector<HTMLElement>('.composer-optimize-popover');
      const buttons = Array.from(section.querySelectorAll<HTMLElement>('button'));
      const applyButton = buttons.find((button) => (button.textContent ?? '').includes('应用修复'));
      if (!applyButton || !popover) return null;
      const buttonBox = applyButton.getBoundingClientRect();
      const popoverBox = popover.getBoundingClientRect();
      return {
        height: Math.round(buttonBox.height),
        clipped: Math.round(Math.max(0, buttonBox.bottom - popoverBox.bottom)),
      };
    });
    check(`${prefix}：「应用修复」按钮存在`, applyState !== null);
    check(
      `${prefix}：「应用修复」滚到底后完整可见`,
      applyState !== null && applyState.height > 0 && applyState.clipped <= OVERFLOW_TOLERANCE_PX,
      applyState === null
        ? '按钮不存在'
        : `clipped=${applyState.clipped} height=${applyState.height}`,
    );

    // 接管正文后必须留回去的路，否则用户只能关掉整个面板
    check(
      `${prefix}：提供返回候选入口`,
      (await evaluatePage.locator(`${scope} [data-optimize-exit-evaluate="true"]`).count()) === 1,
    );

    // 评估入口不能被“接管”顺手删掉：语义降级为重新评估
    const labels = await evaluatePage
      .locator(`${scope} .composer-optimize-popover button`)
      .allTextContents();
    check(
      `${prefix}：评估入口降级为「重新评估」而非消失`,
      labels.some((label) => label.includes('重新评估')),
      `labels=${JSON.stringify(labels)}`,
    );

    await evaluatePage.locator(scope).screenshot({
      path: `apps/web/harness/composer-optimize-artifacts/evaluate-${width}.png`,
    });
  }
  await evaluatePage.close();
} finally {
  await browser.close();
}

for (const line of passes) console.log(`  ✓ ${line}`);
for (const line of failures) console.error(`  ✗ ${line}`);
console.log(
  `\n${failures.length === 0 ? 'PASS' : 'FAIL'} — ${passes.length} 项通过 / ${failures.length} 项失败`,
);
process.exit(failures.length === 0 ? 0 : 1);
