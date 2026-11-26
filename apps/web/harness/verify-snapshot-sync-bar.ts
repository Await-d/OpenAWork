/**
 * 「缓存已上屏 · 最新快照未到」同步提示的真实浏览器验收。
 *
 * 覆盖 jsdom 无法判定的四件事：
 * 1. 布局：提示条是 composer 上方状态栈里的文档流块（不是浮层），375 视口下不溢出，
 *    且稳定落在「消息区」与「composer」之间；
 * 2. 高度过渡：展开压缩消息区约条高、收起后消息区复原（两个方向都要验证，只测一侧会
 *    漏掉「收起没还回去」这类缺陷），且 composer 位置全程不变（贴底）；
 * 3. 样式：`color-mix(in oklch, …)` 背景 / 边框在真实引擎里解析为具体色值（非透明）；
 * 4. 文案：`nowrap` + 省略号兜底在窄视口下不横向撑破；
 * 5. 形态：卡片与同栈邻居（运行状态条）的左右边界 / 宽度 / 圆角一致——提示条不得退回
 *    「满宽贴边条」，否则宽屏下与邻居两套形态并列。
 *
 * 运行方式见同目录 `README.md`（需要 Vite dev server；playwright 经 NODE_PATH 解析）。
 */
let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('无法解析 playwright —— 请在仓库根目录用以下命令运行：');
  console.error(
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-snapshot-sync-bar.ts',
  );
  process.exit(1);
}
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BASE_URL = process.env.SNAPSHOT_SYNC_BASE_URL ?? 'http://127.0.0.1:5173';
const URL = `${BASE_URL}/harness/snapshot-sync-bar.html`;
const ARTIFACT_DIR = join(import.meta.dir, 'snapshot-sync-artifacts');
const VIEWPORTS = [375, 768, 1280] as const;

/** composer 位移与条高的容差（亚像素取整 + 过渡收尾）。 */
const OFFSET_TOLERANCE_PX = 1.5;

/** 浏览器对 `color-mix()` 的计算结果可能是 rgb / oklab / color(srgb …)，这里做形状判定。 */
function isOpaqueColor(value: string): boolean {
  if (value.length === 0) return false;
  if (value === 'transparent' || value === 'rgba(0, 0, 0, 0)') return false;
  return /rgba?\(|okl|color\(/i.test(value);
}

const failures: string[] = [];
const passes: string[] = [];

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passes.push(name);
    return;
  }
  failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

mkdirSync(ARTIFACT_DIR, { recursive: true });

const browser = await chromium.launch();
try {
  for (const width of VIEWPORTS) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(URL, { waitUntil: 'domcontentloaded' });

    const bar = page.locator('[data-testid="chat-snapshot-sync-bar"]');

    // 提示条带 200ms 延迟 + 160ms 高度过渡：等到「展开且高度连续两次相同」再测量，
    // 否则量到过渡中间态（高度还在长，相邻层矩形对不上）。
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="chat-snapshot-sync-bar"]');
        if (!(el instanceof HTMLElement)) return false;
        if (el.dataset['visible'] !== 'true') return false;
        const height = el.getBoundingClientRect().height;
        if (height <= 0) return false;
        const previous = Number(el.dataset['probeHeight'] ?? 'NaN');
        el.dataset['probeHeight'] = String(height);
        return Number.isFinite(previous) && Math.abs(previous - height) < 0.01;
      },
      undefined,
      { timeout: 10_000, polling: 100 },
    );
    check(`[${width}] 延迟后能显形并占高`, true);

    const columnBox = await page.locator('[data-testid="conversation-column"]').boundingBox();
    const messageBox = await page.locator('[data-testid="message-region"]').boundingBox();
    const barBox = await bar.boundingBox();
    const expandedComposerBox = await page.locator('[data-testid="composer"]').boundingBox();

    if (!columnBox || !messageBox || !barBox || !expandedComposerBox) {
      check(`[${width}] 各层均有布局盒`, false, 'boundingBox 为空');
    } else {
      check(
        `[${width}] 提示条横向不溢出容器`,
        barBox.x >= columnBox.x - 0.5 &&
          barBox.x + barBox.width <= columnBox.x + columnBox.width + 0.5,
        `bar=${JSON.stringify(barBox)} column=${JSON.stringify(columnBox)}`,
      );
      check(
        `[${width}] 提示条在视口内`,
        barBox.x >= 0 && barBox.x + barBox.width <= width,
        `bar.x=${barBox.x} right=${barBox.x + barBox.width} width=${width}`,
      );
      check(
        `[${width}] 提示条落在消息区与 composer 之间`,
        barBox.y >= messageBox.y + messageBox.height - 0.5 &&
          barBox.y + barBox.height <= expandedComposerBox.y + 0.5,
        `bar=${barBox.y}..${barBox.y + barBox.height} messageBottom=${
          messageBox.y + messageBox.height
        } composerTop=${expandedComposerBox.y}`,
      );
      check(
        `[${width}] 条高为一行高度量级`,
        barBox.height > 0 && barBox.height <= 40,
        `height=${barBox.height}`,
      );
    }

    const barStyle = await bar.evaluate((el: Element) => {
      const style = getComputedStyle(el);
      return {
        position: style.position,
      };
    });
    check(
      `[${width}] 提示条为文档流块（不再是覆盖层）`,
      barStyle.position === 'static' || barStyle.position === 'relative',
      barStyle.position,
    );

    // 真实色值 / 不换行都看卡片层（外层只负责高度过渡，中间层只负责留白）。
    const card = page.locator('[data-testid="chat-snapshot-sync-bar"] [data-part="card"]');
    const label = page.locator('[data-testid="chat-snapshot-sync-bar"] [data-part="label"]');
    const cardStyle = await card.evaluate((el: Element) => {
      const style = getComputedStyle(el);
      return {
        backgroundColor: style.backgroundColor,
        borderTopColor: style.borderTopColor,
        borderTopWidth: style.borderTopWidth,
        borderRadius: style.borderRadius,
      };
    });
    const labelStyle = await label.evaluate((el: Element) => {
      const style = getComputedStyle(el);
      return {
        horizontalOverflow: el.scrollWidth - el.clientWidth,
        whiteSpace: style.whiteSpace,
      };
    });
    check(
      `[${width}] 文案不横向撑破（nowrap + 省略号兜底）`,
      labelStyle.whiteSpace === 'nowrap' && labelStyle.horizontalOverflow <= 1,
      `nowrap=${labelStyle.whiteSpace} overflow=${labelStyle.horizontalOverflow}`,
    );
    check(
      `[${width}] 背景 color-mix 解析为具体色值`,
      isOpaqueColor(cardStyle.backgroundColor),
      cardStyle.backgroundColor,
    );
    check(
      `[${width}] 边框 color-mix 解析为具体色值`,
      isOpaqueColor(cardStyle.borderTopColor) && cardStyle.borderTopWidth !== '0px',
      `${cardStyle.borderTopColor} / ${cardStyle.borderTopWidth}`,
    );

    // 形态必须与同栈邻居一致：卡片宽度跟正文（≤ 860），而不是拉成横贯整列的色带。
    const runtimeCard = page.locator('[data-testid="chat-session-runtime-status"] > div');
    const cardBox = await card.boundingBox();
    const runtimeCardBox = await runtimeCard.boundingBox();
    const runtimeCardRadius = await runtimeCard.evaluate(
      (el: Element) => getComputedStyle(el).borderRadius,
    );
    if (!cardBox || !runtimeCardBox) {
      check(`[${width}] 卡片与邻居均有布局盒`, false, 'boundingBox 为空');
    } else {
      check(
        `[${width}] 卡片宽度不超过正文上限（不再满宽贴边）`,
        cardBox.width <= 860 + OFFSET_TOLERANCE_PX,
        `width=${cardBox.width}`,
      );
      check(
        `[${width}] 卡片与邻居左右边界对齐`,
        Math.abs(cardBox.x - runtimeCardBox.x) <= OFFSET_TOLERANCE_PX &&
          Math.abs(cardBox.width - runtimeCardBox.width) <= OFFSET_TOLERANCE_PX,
        `card=${cardBox.x}/${cardBox.width} runtime=${runtimeCardBox.x}/${runtimeCardBox.width}`,
      );
      check(
        `[${width}] 卡片圆角与邻居一致`,
        cardStyle.borderRadius === runtimeCardRadius,
        `card=${cardStyle.borderRadius} runtime=${runtimeCardRadius}`,
      );
    }

    // 收起方向：占位的高度必须还给**消息区**（滚动区是 `flex: 1`，composer 贴底不动），
    // 且条本身不再占高。
    await page.locator('[data-testid="toggle-pending"]').click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="chat-snapshot-sync-bar"]');
        if (!(el instanceof HTMLElement)) return false;
        return el.dataset['visible'] === 'false' && el.getBoundingClientRect().height === 0;
      },
      undefined,
      { timeout: 10_000 },
    );

    const collapsedComposerBox = await page.locator('[data-testid="composer"]').boundingBox();
    const collapsedMessageBox = await page.locator('[data-testid="message-region"]').boundingBox();
    if (
      barBox &&
      messageBox &&
      expandedComposerBox &&
      collapsedComposerBox &&
      collapsedMessageBox
    ) {
      const reclaimed = collapsedMessageBox.height - messageBox.height;
      check(
        `[${width}] 收起后消息区回收条高（滚动视口复原）`,
        Math.abs(reclaimed - barBox.height) <= OFFSET_TOLERANCE_PX,
        `reclaimed=${reclaimed} barHeight=${barBox.height}`,
      );
      check(
        `[${width}] composer 位置不受提示条影响（贴底不动）`,
        Math.abs(collapsedComposerBox.y - expandedComposerBox.y) <= OFFSET_TOLERANCE_PX,
        `expanded=${expandedComposerBox.y} collapsed=${collapsedComposerBox.y}`,
      );
    }
    check(
      `[${width}] 收起后不占高度`,
      await bar.evaluate((el: Element) => el.getBoundingClientRect().height === 0),
    );

    await page.screenshot({
      fullPage: true,
      path: join(ARTIFACT_DIR, `viewport-${width}.png`),
    });
    await page.close();
  }
} finally {
  await browser.close();
}

console.log(`${passes.length} 通过 / ${failures.length} 失败`);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`  ✗ ${failure}`);
  }
  process.exit(1);
}
