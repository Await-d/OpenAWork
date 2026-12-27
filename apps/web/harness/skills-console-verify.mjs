/**
 * `/skills` 三栏布局的真机验收（真实 Chromium，7 个宽度 × 明暗两套）。
 *
 * 为什么需要它：这一页的缺陷全部是「固定列宽 + 内容宽度」相互作用的结果，jsdom 没有
 * 布局引擎，单测只能测结构（见 `src/components/skills/skills-catalog-list.test.tsx`）；
 * 折行 / 溢出 / 滚动框这类问题必须在真浏览器里量。
 *
 * 用法：
 *   cd apps/web && bunx vite --port 5199 --strictPort     # 另开一个终端
 *   NODE_PATH=packages/browser-automation/node_modules \
 *     bun apps/web/harness/skills-console-verify.mjs
 *
 * 截图写到 `temp/skills-console-<width>-<mode>.png`（`temp/` 已 gitignore）。
 *
 * 每条断言都对应一个真实出现过、且极易复发的缺陷：
 *   1. 搜索行必须是一行——`.skills-search` 同时挂了 `.console-search`，后者只声明了
 *      「作为 flex 项」的规则、没有 `display: flex`，于是输入框（`width: 100%`）独占
 *      一行、「搜索」按钮掉到第二行，整条 63px；
 *   2. 列表行高必须一致——单行省略规则曾写成 `.skills-row__name > span:first-child`，
 *      带 ✓ 徽章时命中徽章，长名字折两行（70px vs 52px）；
 *   3. 分页条：内容不得溢出自身盒子、页码行居中、总高 ≤ 68——单行塞下「区间 + 5 个
 *      页码 + 上下页」时折成 3 行 70px，`console-spacer` 只剩 9px；
 *   4. 中列正文词行 ≤ 800px——1920 视口下简介段落曾铺到 1170px（一行 190+ 字符）；
 *   5. 右列元信息取值 ≤ 2 行——264px 下「82px 标签 + 值」两列会把
 *      `claude-marketplace.anthropic-official` 折成 3 行；
 *   6. 任何宽度都不得横向溢出；
 *   7. ≤1360 时详情列不得再套一层 480px 内滚动框（页面滚动里再套一个滚动容器）。
 */

import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const BASE_URL = process.env.SKILLS_HARNESS_URL ?? 'http://127.0.0.1:5199';
const WIDTHS = [375, 768, 1024, 1360, 1600, 1920, 2560];
const MODES = ['dark', 'light'];
const ARTIFACT_DIR = resolve('temp');

async function measure(page) {
  return page.evaluate(() => {
    const box = (element) => element.getBoundingClientRect();
    const search = document.querySelector('.skills-search');
    const input = search?.querySelector('.console-field');
    const searchButton = search?.querySelector('.console-btn');
    const rows = [...document.querySelectorAll('.skills-row')];
    const pager = document.querySelector('.skills-pager');
    const pages = document.querySelector('.skills-pager__pages');
    const prose = [...document.querySelectorAll('.skills-doc p, .skills-doc ul')];
    const metaValues = [...document.querySelectorAll('.skills-meta .console-meta__row dd')];
    const detailScroll = document.querySelector('.skills-col--detail .console-col__scroll');

    const centered = (() => {
      const children = pages ? [...pages.children] : [];
      if (!pages || children.length === 0) return true;
      const first = box(children[0]);
      const last = box(children[children.length - 1]);
      const row = box(pages);
      return Math.abs((first.left + last.right) / 2 - (row.left + row.width / 2)) <= 2;
    })();

    return {
      searchHeight: search ? box(search).height : 0,
      // 生产构建里共享 `console-surfaces.css` 晚于页面 CSS 加载；若页面只用单类名，
      // `.console-search` 的 `flex: 1 1 220px` 会把搜索区拉高、列表只剩几行。
      searchFlexGrow: search ? getComputedStyle(search).flexGrow : '0',
      searchSameRow:
        input && searchButton
          ? Math.abs(
              box(input).top +
                box(input).height / 2 -
                (box(searchButton).top + box(searchButton).height / 2),
            ) <= 2
          : true,
      rowHeights: rows.map((row) => Math.round(box(row).height)),
      rowNameWrapped: rows.some((row) => {
        const label = row.querySelector('.skills-row__label');
        return label ? box(label).height > 20 : false;
      }),
      pagerOverflow: pager ? pager.scrollHeight - pager.clientHeight : 0,
      pagerHeight: pager ? box(pager).height : 0,
      pagesCentered: centered,
      widestProse: prose.reduce((max, element) => Math.max(max, box(element).width), 0),
      tallestMetaValue: metaValues.reduce((max, element) => Math.max(max, box(element).height), 0),
      detailInnerScroll: detailScroll ? detailScroll.scrollHeight - detailScroll.clientHeight : 0,
      pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
      localOverflows: [
        ...document.querySelectorAll('.skills-console, .skills-workbench, .console-col'),
      ]
        .filter((element) => element.scrollWidth - element.clientWidth > 1)
        .map((element) => `${element.className}: +${element.scrollWidth - element.clientWidth}px`),
    };
  });
}

const failures = [];
const browser = await chromium.launch({ headless: true });

try {
  await mkdir(ARTIFACT_DIR, { recursive: true });

  for (const mode of MODES) {
    for (const width of WIDTHS) {
      const page = await browser.newPage({ viewport: { width, height: 960 } });
      const consoleErrors = [];
      page.on('pageerror', (error) => consoleErrors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });

      await page.goto(`${BASE_URL}/harness/skills-console.html?mode=${mode}`, {
        waitUntil: 'networkidle',
      });
      await page.waitForSelector('.skills-row');

      const result = await measure(page);
      const prefix = `${mode}/${width}`;
      const check = (name, passed, detail = '') => {
        if (passed) return;
        const line = `${prefix} ${name}${detail ? `: ${detail}` : ''}`;
        failures.push(line);
        console.log(`FAIL ${line}`);
      };

      check('搜索行一行', result.searchHeight <= 44, `${result.searchHeight.toFixed(0)}px`);
      check(
        '搜索区不参与拉伸',
        result.searchFlexGrow === '0',
        `flex-grow=${result.searchFlexGrow}`,
      );
      check('搜索框与按钮同一行', result.searchSameRow);
      const minRow = Math.min(...result.rowHeights);
      const maxRow = Math.max(...result.rowHeights);
      check('列表行高一致', maxRow - minRow <= 1, `${minRow}~${maxRow}px`);
      check('行名不折行', !result.rowNameWrapped);
      check('分页条不溢出', result.pagerOverflow <= 0, `${result.pagerOverflow}px`);
      check('分页条高度', result.pagerHeight <= 68, `${result.pagerHeight.toFixed(0)}px`);
      check('页码行居中', result.pagesCentered);
      check('正文词行', result.widestProse <= 800, `${result.widestProse.toFixed(0)}px`);
      check(
        '元信息取值不折 3 行',
        result.tallestMetaValue <= 36,
        `${result.tallestMetaValue.toFixed(0)}px`,
      );
      check('页面无横向溢出', result.pageOverflowX <= 0, `${result.pageOverflowX}px`);
      check('列内无横向溢出', result.localOverflows.length === 0, result.localOverflows.join(', '));
      if (width <= 1360) {
        check('详情列无内滚动', result.detailInnerScroll <= 1, `${result.detailInnerScroll}px`);
      }
      check('无控制台错误', consoleErrors.length === 0, consoleErrors[0] ?? '');

      await page.screenshot({
        path: resolve(ARTIFACT_DIR, `skills-console-${width}-${mode}.png`),
      });
      await page.close();
    }
  }
} finally {
  await browser.close();
}

console.log(
  failures.length === 0
    ? `全部通过：${MODES.length} 主题 × ${WIDTHS.length} 宽度`
    : `${failures.length} 项失败`,
);
process.exitCode = failures.length === 0 ? 0 : 1;
