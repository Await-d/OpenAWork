/**
 * 「加载更多」按钮真实浏览器验收（`LoadMoreButton`）。
 *
 * 为什么必须用真实 Chromium：本次改动的核心是**布局**（单行不折、贴左不拉伸、极端窄
 * 宽度下省略号生效），这三件事 jsdom 一条都测不出来（没有布局引擎，`clientHeight` /
 * `scrollWidth` / `getClientRects()` 恒为 0）。
 *
 * 覆盖：
 *   ① 五档宿主宽度（230 / 320 / 860 / 140 / 110）× 两套主题（Aurora dark / light）
 *      —— 按钮始终**单行**（`getClientRects().length === 1` 且不产生纵向溢出）
 *   ② 未被 flex 宿主拉伸：常规宽度下按钮宽度明显小于宿主可用宽度
 *   ③ 极端 140 / 110：文案放不下时省略发生在动作名上（`scrollWidth > clientWidth`），
 *      剩余量胶囊保持完整、按钮不溢出宿主
 *   ④ 主题链：描边 / 文字 / hover 底色与页面 token 探针**同源相等**（不写死 hex）
 *   ⑤ 点击回传
 *
 * 运行方式见同目录 `README.md`。
 */
import { mkdirSync } from 'node:fs';

let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('无法解析 playwright —— 请在仓库根目录用以下命令运行：');
  console.error(
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-load-more-button.ts',
  );
  process.exit(1);
}

const PAGE_URL = 'http://127.0.0.1:5173/harness/load-more-button.html';
const THEMES = ['dark', 'light'] as const;
/** 右栏面板 / 窄面板 / 对话内容列 / 极端（140 与 110 都放不下完整文案）。 */
const HOST_WIDTHS = [230, 320, 860, 140, 110] as const;
const SCREENSHOT_DIR = '/tmp/opencode';

const passes: string[] = [];
const failures: string[] = [];

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passes.push(name);
    return;
  }
  failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

interface ButtonMetrics {
  hostWidth: number;
  hostContentWidth: number;
  buttonWidth: number;
  buttonHeight: number;
  lineBoxes: number;
  contentOverflowsVertically: boolean;
  buttonOverflowsHost: boolean;
  labelTruncated: boolean;
  countTruncated: boolean;
  labelScrollWidth: number;
  labelClientWidth: number;
  countScrollWidth: number;
  countClientWidth: number;
  borderColor: string;
  textColor: string;
  backgroundColor: string;
  probeBorderStrong: string;
  probeFgMuted: string;
  probeBgHover: string;
}

async function readMetrics(
  page: import('playwright').Page,
  theme: string,
  width: number,
): Promise<ButtonMetrics | null> {
  return page.evaluate(
    ({ theme: themeName, width: hostWidth }) => {
      const host = document.querySelector<HTMLElement>(
        `[data-theme="${themeName}"] [data-case="${hostWidth}"]`,
      );
      const button = host?.querySelector<HTMLElement>('.load-more-button');
      const label = button?.querySelector<HTMLElement>('.load-more-button__label');
      const count = button?.querySelector<HTMLElement>('.load-more-button__count');
      if (!host || !button || !label || !count) return null;
      const scope = host.closest<HTMLElement>('[data-theme]') ?? host;
      const probe = (name: string): string => {
        const element = scope.querySelector<HTMLElement>(`[data-probe="${name}"]`);
        if (!element) return '';
        const style = getComputedStyle(element);
        return name.startsWith('border') ? style.borderTopColor : style.color;
      };
      const buttonStyle = getComputedStyle(button);
      const hostRect = host.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      const paddingLeft = Number.parseFloat(hostStyleNumber(host, 'paddingLeft'));
      const paddingRight = Number.parseFloat(hostStyleNumber(host, 'paddingRight'));
      return {
        hostWidth: hostRect.width,
        hostContentWidth: hostRect.width - paddingLeft - paddingRight,
        buttonWidth: buttonRect.width,
        buttonHeight: buttonRect.height,
        lineBoxes: button.getClientRects().length,
        contentOverflowsVertically: button.scrollHeight > button.clientHeight + 1,
        buttonOverflowsHost: buttonRect.right > hostRect.right + 0.5,
        labelTruncated: label.scrollWidth > label.clientWidth + 1,
        countTruncated: count.scrollWidth > count.clientWidth + 1,
        labelScrollWidth: label.scrollWidth,
        labelClientWidth: label.clientWidth,
        countScrollWidth: count.scrollWidth,
        countClientWidth: count.clientWidth,
        borderColor: buttonStyle.borderTopColor,
        textColor: buttonStyle.color,
        backgroundColor: buttonStyle.backgroundColor,
        probeBorderStrong: probe('border-strong'),
        probeFgMuted: probe('fg-muted'),
        probeBgHover: probe('bg-hover'),
      };

      function hostStyleNumber(element: HTMLElement, property: string): string {
        return getComputedStyle(element).getPropertyValue(
          property.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`),
        );
      }
    },
    { theme, width },
  );
}

mkdirSync(SCREENSHOT_DIR, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const pageErrors: string[] = [];
page.on('pageerror', (error) => pageErrors.push(error.message));

await page.goto(PAGE_URL, { waitUntil: 'networkidle' });
await page.locator('.load-more-button').first().waitFor({ state: 'visible' });

check('页面无运行时错误', pageErrors.length === 0, pageErrors.join(' | '));

/** ① + ② + ④：逐主题 × 逐宽度。 */
for (const theme of THEMES) {
  for (const width of HOST_WIDTHS) {
    const metrics = await readMetrics(page, theme, width);
    const tag = `[${theme}/${width}]`;
    if (!metrics) {
      check(`${tag} 渲染出按钮`, false, '未找到 .load-more-button');
      continue;
    }
    check(`${tag} 按钮单行（单个行盒）`, metrics.lineBoxes === 1, `lines=${metrics.lineBoxes}`);
    check(
      `${tag} 内容不纵向溢出（未折行）`,
      !metrics.contentOverflowsVertically,
      `h=${metrics.buttonHeight}`,
    );
    // 单行按钮高度 = 4px + 4px padding + 16px 行高 + 2px 描边 ≈ 26px；两行会 > 34px。
    check(`${tag} 高度符合单行紧凑按钮`, metrics.buttonHeight <= 32, `h=${metrics.buttonHeight}`);
    check(
      `${tag} 按钮不横向溢出宿主`,
      !metrics.buttonOverflowsHost,
      `button=${metrics.buttonWidth} host=${metrics.hostWidth}`,
    );
    if (width >= 230) {
      check(
        `${tag} 动作名未被截断`,
        !metrics.labelTruncated,
        `label scroll=${metrics.labelScrollWidth} client=${metrics.labelClientWidth}`,
      );
      check(
        `${tag} 剩余量完整`,
        !metrics.countTruncated,
        `count scroll=${metrics.countScrollWidth} client=${metrics.countClientWidth}`,
      );
      // 内容宽度约 173px（图标 12 + 动作名 77 + 剩余量胶囊 54 + gap/间距 8 + padding 16 + 描边 2）；
      // 被 flex 拉伸时会等于宿主内容宽。
      check(
        `${tag} 未被 flex 宿主拉伸`,
        metrics.buttonWidth < metrics.hostContentWidth - 20,
        `button=${metrics.buttonWidth} hostContent=${metrics.hostContentWidth}`,
      );
    } else {
      // 140 / 110 都放不下完整文案：只要求「省略发生在动作名上、剩余量不被切」。
      check(
        `${tag} 极端宽度下动作名走省略号`,
        metrics.labelTruncated,
        `label scroll=${metrics.labelScrollWidth} client=${metrics.labelClientWidth} button=${metrics.buttonWidth}`,
      );
      check(
        `${tag} 极端宽度下剩余量完整`,
        !metrics.countTruncated,
        `count scroll=${metrics.countScrollWidth} client=${metrics.countClientWidth}`,
      );
    }
    check(
      `${tag} 描边色跟随 --border-strong`,
      metrics.borderColor === metrics.probeBorderStrong,
      `${metrics.borderColor} vs ${metrics.probeBorderStrong}`,
    );
    check(
      `${tag} 文字色跟随 --fg-muted`,
      metrics.textColor === metrics.probeFgMuted,
      `${metrics.textColor} vs ${metrics.probeFgMuted}`,
    );
    // 静止态不能是 hover 那个满强度底色（否则又退回「实心卡片/输入框」）。
    check(
      `${tag} 静止态底色比 hover 更轻`,
      metrics.backgroundColor !== metrics.probeBgHover,
      `${metrics.backgroundColor} vs ${metrics.probeBgHover}`,
    );
  }
}

/** ④ 反向验证：两套主题必须给出不同取值（否则「跟随变量」无从证明）。 */
const dark230 = await readMetrics(page, 'dark', 230);
const light230 = await readMetrics(page, 'light', 230);
check(
  '两套主题的描边 / 文字色确实不同（证明跟随变量而非写死）',
  Boolean(
    dark230 &&
    light230 &&
    dark230.borderColor !== light230.borderColor &&
    dark230.textColor !== light230.textColor,
  ),
  `dark=${dark230?.borderColor}/${dark230?.textColor} light=${light230?.borderColor}/${light230?.textColor}`,
);

/** hover：底色换成 --bg-hover、描边换成 --border-strong、文字换成 --fg-default。 */
{
  const button = page.locator('[data-theme="dark"] [data-case="230"] .load-more-button');
  await button.hover();
  // 120ms 过渡：立刻读会停在过渡起点，读到的是静止态。
  await page.waitForTimeout(250);
  const hovered = await button.evaluate((element) => {
    const style = getComputedStyle(element);
    // 探针挂在主题块上（不挂在 `.host` 里），必须从主题块找。
    const scope = element.closest('[data-theme]');
    const probe = (name: string): HTMLElement | null =>
      scope?.querySelector<HTMLElement>(`[data-probe="${name}"]`) ?? null;
    const probeBorder = probe('border-strong');
    const probeBg = probe('bg-hover');
    const probeFg = probe('fg-default');
    return {
      backgroundColor: style.backgroundColor,
      borderColor: style.borderTopColor,
      textColor: style.color,
      probeBorder: probeBorder ? getComputedStyle(probeBorder).borderTopColor : '',
      probeBg: probeBg ? getComputedStyle(probeBg).backgroundColor : '',
      probeFg: probeFg ? getComputedStyle(probeFg).color : '',
      themed: Boolean(scope),
    };
  });
  check(
    'hover 底色为 --bg-hover',
    hovered.backgroundColor === hovered.probeBg,
    `${hovered.backgroundColor} vs ${hovered.probeBg}`,
  );
  check(
    'hover 描边为 --border-strong',
    hovered.borderColor === hovered.probeBorder,
    `${hovered.borderColor} vs ${hovered.probeBorder}`,
  );
  check(
    'hover 文字为 --fg-default',
    hovered.textColor === hovered.probeFg,
    `${hovered.textColor} vs ${hovered.probeFg}`,
  );
  check('hover 探针位于主题块内', hovered.themed);
}

/** ⑤ 点击回传。 */
{
  const before = await page.evaluate(() => window.__loadMoreButtonHarness?.clicks ?? 0);
  await page.locator('[data-theme="dark"] [data-case="230"] .load-more-button').click();
  const after = await page.evaluate(() => window.__loadMoreButtonHarness?.clicks ?? 0);
  check('点击回传加载动作', after === before + 1, `${before} → ${after}`);
}

/** 截图留档（便于人工复核观感）。 */
for (const theme of THEMES) {
  await page
    .locator(`[data-theme="${theme}"]`)
    .screenshot({ path: `${SCREENSHOT_DIR}/load-more-button-${theme}.png` });
}

await browser.close();

console.log(`\n${passes.length} 通过 / ${failures.length} 失败`);
if (failures.length > 0) {
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
for (const pass of passes) console.log(`  ✓ ${pass}`);
