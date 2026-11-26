import { chromium } from 'playwright';

const FILE =
  'file:///home/await/project/OpenAWork/apps/web/harness/design-proposals/dispatch-overview-v2.html';
const OUT =
  '/home/await/project/OpenAWork/apps/web/harness/design-proposals/shots/dispatch-overview-v2';

const browser = await chromium.launch();

for (const theme of ['light', 'dark']) {
  for (const width of [1280, 420]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(FILE);
    if (theme === 'dark') {
      await page.evaluate(() => document.documentElement.classList.remove('light'));
    }
    await page.waitForTimeout(120);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    await page.screenshot({ path: `${OUT}/${theme}-${width}.png`, fullPage: width === 1280 });
    console.log(`${theme}-${width}: 横向溢出 ${overflow}px`);
    await page.close();
  }
}

await browser.close();
