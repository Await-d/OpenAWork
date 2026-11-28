/**
 * `QuestionAnswerPreview` 三视口验收（真实 Chromium）。
 *
 * 为什么要真浏览器：卡片背景 / accent chip 的颜色、长题干与多选 chip 的换行、
 * 序号与题干基线对齐——全都由真实布局引擎决定。jsdom 里 `scrollWidth / clientWidth`
 * 恒为 0、`getComputedStyle` 不解析 `color-mix()`，断言会永远「通过」。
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
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-question-answer-preview.ts',
  );
  process.exit(1);
}

// 空导出让本文件成为模块：否则 tsc 会把所有 verify-*.ts 放进同一全局作用域。
export {};

const URL = 'http://127.0.0.1:5173/harness/question-answer-preview.html';
const PAGE_VIEWPORT = { width: 1400, height: 2400 } as const;
const VIEWPORTS = [375, 768, 1280] as const;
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
  await page.waitForSelector('[data-case="two-questions"] .question-answers', { timeout: 30_000 });

  for (const width of VIEWPORTS) {
    const scope = `[data-viewport="${width}"]`;

    // ── 1. 多题：两行、序号 1/2、每题一个 accent chip ──
    check(
      `${width}px · 多题渲染两条问答`,
      (await page.locator(`${scope} [data-case="two-questions"] .question-answer-item`).count()) ===
        2,
    );
    const indexes = await page
      .locator(`${scope} [data-case="two-questions"] .question-answer-index`)
      .allTextContents();
    check(`${width}px · 多题带序号 1/2`, indexes.join(',') === '1,2', indexes.join(','));
    check(
      `${width}px · 每题都有 ✓ 选中标记`,
      (await page
        .locator(`${scope} [data-case="two-questions"] .question-answer-check`)
        .count()) === 2,
    );

    // ── 2. 单题不渲染序号（一个「1」只是噪声） ──
    check(
      `${width}px · 单题无序号`,
      (await page.locator(`${scope} [data-case="multi-select"] .question-answer-index`).count()) ===
        0,
    );

    // ── 3. 多选三个 chip 都在，且都能落在卡片宽度内 ──
    const chips = page.locator(`${scope} [data-case="multi-select"] .question-answer-chip`);
    check(`${width}px · 多选渲染三个 chip`, (await chips.count()) === 3);
    const chipsFit = await page
      .locator(`${scope} [data-case="multi-select"] .question-answers`)
      .evaluate((node, tolerance) => {
        const card = node as HTMLElement;
        const cardBox = card.getBoundingClientRect();
        return [...card.querySelectorAll('.question-answer-chip')].every(
          (chip) => chip.getBoundingClientRect().right - cardBox.right <= tolerance,
        );
      }, OVERFLOW_TOLERANCE_PX);
    check(`${width}px · chip 不超出卡片`, chipsFit);

    // ── 4. 四个用例都不横向溢出（长题干 / 长答案的换行真的生效） ──
    for (const caseName of ['two-questions', 'multi-select', 'long-text', 'unanswered']) {
      const overflow = await page
        .locator(`${scope} [data-case="${caseName}"]`)
        .evaluate((node, tolerance) => {
          const element = node as HTMLElement;
          return {
            clientWidth: element.clientWidth,
            scrollWidth: element.scrollWidth,
            overflowed: element.scrollWidth - element.clientWidth > tolerance,
          };
        }, OVERFLOW_TOLERANCE_PX);
      check(
        `${width}px · ${caseName} 无横向溢出`,
        !overflow.overflowed,
        `scrollWidth ${overflow.scrollWidth} > clientWidth ${overflow.clientWidth}`,
      );
    }

    // ── 5. 答案必须与题干共用同一左列（有序号 / 无序号两种模式都要验） ──
    // 序号塞在题干的 flex 行里时，题干被右推 ~24px 而答案仍贴容器左边，
    // chip 比题干向左凸出整整一个序号宽，形成两条左对齐线。序号改为独立
    // grid 列后两者共用同一列——这条断言就是钉住这个结构，改回塞行内必红。
    for (const caseName of ['two-questions', 'long-text']) {
      const alignment = await page
        .locator(`${scope} [data-case="${caseName}"] .question-answer-item`)
        .first()
        .evaluate((node) => {
          const item = node as HTMLElement;
          const question = item.querySelector('.question-answer-q');
          const chip = item.querySelector('.question-answer-chip');
          if (!question || !chip) return null;
          return {
            chipLeft: chip.getBoundingClientRect().left,
            questionLeft: question.getBoundingClientRect().left,
          };
        });
      check(
        `${width}px · ${caseName} 答案与题干共用左列`,
        alignment !== null &&
          Math.abs(alignment.chipLeft - alignment.questionLeft) <= OVERFLOW_TOLERANCE_PX,
        alignment
          ? `chip 左 ${alignment.chipLeft} vs 题干左 ${alignment.questionLeft}`
          : '缺少题干或 chip',
      );
    }

    // ── 5a. 题间分隔线必须真的看得见 ──
    // `--border-subtle` 是 alpha 0.03，铺在 `--bg-overlay` 深底上等于不存在，
    // 用户只能靠序号自己数题。断 alpha ≥ 0.05 兜住这个「声明了但看不见」的坑。
    const divider = await page
      .locator(`${scope} [data-case="two-questions"] .question-answer-item`)
      .nth(1)
      .evaluate((node) => {
        const style = getComputedStyle(node as HTMLElement);
        return { color: style.borderTopColor, width: style.borderTopWidth };
      });
    const dividerParts =
      /^rgba?\(([^)]+)\)$/
        .exec(divider.color)?.[1]
        ?.split(',')
        .map((part) => part.trim()) ?? [];
    const dividerAlpha = dividerParts.length === 4 ? Number(dividerParts[3]) : 1;
    check(
      `${width}px · 题间分隔线可见`,
      divider.width === '1px' && dividerAlpha >= 0.05,
      `width ${divider.width} / color ${divider.color}`,
    );

    // ── 5b. 长答案 chip 必须真的有上下留白（1px 时多行文字会贴住描边） ──
    const chipPadding = await page
      .locator(`${scope} [data-case="long-text"] .question-answer-chip`)
      .first()
      .evaluate((node) => {
        const style = getComputedStyle(node as HTMLElement);
        return { bottom: parseFloat(style.paddingBottom), top: parseFloat(style.paddingTop) };
      });
    check(
      `${width}px · 长答案 chip 上下留白 ≥ 2px`,
      chipPadding.top >= 2 && chipPadding.bottom >= 2,
      `padding-top ${chipPadding.top} / padding-bottom ${chipPadding.bottom}`,
    );

    // ── 5c. 多行 chip 不得是全圆胶囊 ──
    // `border-radius: 999px` 会被浏览器封顶到高度的一半，两行的长答案因此变成
    // 39px 高的药丸：文字被圆角向内挤，每行右侧还空一大块。断「圆角 < 高度一半」
    // 可以同时兜住单行（近似胶囊）与多行（圆角矩形）。
    const chipShape = await page
      .locator(`${scope} [data-case="long-text"] .question-answer-chip`)
      .first()
      .evaluate((node) => {
        const element = node as HTMLElement;
        return {
          height: element.getBoundingClientRect().height,
          radius: parseFloat(getComputedStyle(element).borderTopLeftRadius),
        };
      });
    check(
      `${width}px · 多行 chip 不是全圆胶囊`,
      chipShape.radius < chipShape.height / 2 - 1,
      `radius ${chipShape.radius} vs 高度一半 ${chipShape.height / 2}`,
    );

    // ── 6. 卡片与 chip 的语义色真的解析出来（不是「变量未定义 → 透明」） ──
    const cardStyle = await page
      .locator(`${scope} [data-case="two-questions"] .question-answers`)
      .evaluate((node) => {
        const style = getComputedStyle(node as HTMLElement);
        return { background: style.backgroundColor, borderWidth: style.borderTopWidth };
      });
    check(
      `${width}px · 卡片有底色（非透明）`,
      cardStyle.background !== 'rgba(0, 0, 0, 0)' && cardStyle.background !== 'transparent',
      cardStyle.background,
    );
    check(`${width}px · 卡片有边框`, cardStyle.borderWidth === '1px', cardStyle.borderWidth);

    const chipStyle = await page
      .locator(`${scope} [data-case="two-questions"] .question-answer-chip`)
      .first()
      .evaluate((node) => {
        const style = getComputedStyle(node as HTMLElement);
        return { color: style.color, background: style.backgroundColor };
      });
    // accent = #8b9dff → rgb(139, 157, 255)。断颜色族而不是逐字比较，避免 token 微调即红。
    const accentRgb = /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/.exec(chipStyle.color);
    const isAccentish =
      accentRgb !== null &&
      Number(accentRgb[3]) > 200 &&
      Number(accentRgb[1]) > 100 &&
      Number(accentRgb[2]) > 120;
    check(`${width}px · chip 文字为 accent 系`, isAccentish, chipStyle.color);
    check(
      `${width}px · chip 有底色`,
      chipStyle.background !== 'rgba(0, 0, 0, 0)' && chipStyle.background !== 'transparent',
      chipStyle.background,
    );

    // ── 6. 未作答给「（未作答）」而不是留空 ──
    const unanswered = await page
      .locator(`${scope} [data-case="unanswered"] .question-answer-empty`)
      .textContent();
    check(
      `${width}px · 未作答提示可见`,
      (unanswered ?? '').includes('（未作答）'),
      unanswered ?? '',
    );

    // ── 7. 截图落盘（供人工复核观感） ──
    await page.locator(scope).screenshot({
      path: `apps/web/harness/question-answer-preview-artifacts/viewport-${width}.png`,
    });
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
