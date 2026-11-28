/**
 * `ChatPinnedQuestionBar` 真实浏览器验收（文本居中 + 长摘要省略）。
 *
 * 运行方式见同目录 `README.md`：
 *   NODE_PATH=packages/browser-automation/node_modules \
 *     bun apps/web/harness/verify-pinned-question.ts
 *
 * 守卫目标（jsdom 全测不到 —— 它不做布局）：
 *   - 摘要文字在条内**水平居中**：左右 auto margin 相等
 *   - 长摘要**不被居中方案搞坏**：仍然撑满可用宽度、行尾省略（不两头裁）
 *   - 条高仍是 34px（居中不能改掉 `--chat-pinned-question-height` 的几何）
 */
let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('无法解析 playwright —— 请在仓库根目录用以下命令运行：');
  console.error(
    '  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/verify-pinned-question.ts',
  );
  process.exit(1);
}

const URL = 'http://127.0.0.1:5173/harness/pinned-question.html';
/** 与 `pinned-question-bar.css` 的 `--chat-pinned-question-height` 同源。 */
const BAR_HEIGHT = 34;
/** auto margin 均分的容差：允许 1px 以内的亚像素取整。 */
const CENTER_TOLERANCE = 1.5;

const failures: string[] = [];
const passes: string[] = [];

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passes.push(name);
    return;
  }
  failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

interface BarGeometry {
  barHeight: number;
  /** 文本元素实际占宽（auto margin 之外的盒子宽度）。 */
  textWidth: number;
  /** 两个邻居之间真正能分给文本的宽度（已扣掉两侧 gap），用于判「是否撑满」。 */
  availableWidth: number;
  /** 文本左侧到「前一个兄弟（轮次徽章 / 内容左边界）」的距离，已扣掉 flex gap。 */
  leftGap: number;
  /** 文本右侧到「后一个兄弟（导航 / 内容右边界）」的距离，已扣掉 flex gap。 */
  rightGap: number;
  textOverflow: string;
  scrollWidth: number;
  clientWidth: number;
  label: string;
}

async function readBarGeometry(page: import('playwright').Page): Promise<BarGeometry | null> {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('.chat-pinned-question');
    const text = document.querySelector<HTMLElement>('.chat-pinned-question__text');
    if (!bar || !text) return null;

    const barRect = bar.getBoundingClientRect();
    const textRect = text.getBoundingClientRect();
    const barStyle = getComputedStyle(bar);
    const gap = Number.parseFloat(barStyle.columnGap || '0') || 0;
    const paddingLeft = Number.parseFloat(barStyle.paddingLeft || '0') || 0;
    const paddingRight = Number.parseFloat(barStyle.paddingRight || '0') || 0;

    const turn = bar.querySelector<HTMLElement>('.chat-pinned-question__turn');
    const nav = bar.querySelector<HTMLElement>('.chat-pinned-question__nav');
    const turnRect = turn?.getBoundingClientRect() ?? null;
    const navRect = nav?.getBoundingClientRect() ?? null;

    // 左 / 右邻居的边界：没有徽章 / 导航时退到内容盒边界（此时不存在 gap）。
    const leftBoundary = turnRect ? turnRect.right : barRect.left + paddingLeft;
    const rightBoundary = navRect ? navRect.left : barRect.right - paddingRight;
    const leftGapSize = turnRect ? gap : 0;
    const rightGapSize = navRect ? gap : 0;

    return {
      barHeight: barRect.height,
      textWidth: textRect.width,
      availableWidth: rightBoundary - leftBoundary - leftGapSize - rightGapSize,
      leftGap: textRect.left - leftBoundary - leftGapSize,
      rightGap: rightBoundary - textRect.right - rightGapSize,
      textOverflow: getComputedStyle(text).textOverflow,
      scrollWidth: text.scrollWidth,
      clientWidth: text.clientWidth,
      label: text.textContent ?? '',
    };
  });
}

/** 把第 `turnId` 轮的提问整条顶出容器顶部（判据要求 `bottom < scrollTop`）。 */
async function scrollPastTurn(page: import('playwright').Page, turnId: string): Promise<void> {
  await page.evaluate((id) => {
    const region = document.querySelector<HTMLElement>('[data-testid="scroll-region"]');
    const anchor = document.querySelector<HTMLElement>(
      `[data-role="user"][data-message-id="${id}"]`,
    );
    if (!region || !anchor) throw new Error(`缺少锚点 ${id}`);
    const anchorRect = anchor.getBoundingClientRect();
    const contentTop = anchorRect.top - region.getBoundingClientRect().top + region.scrollTop;
    // +8 越过 4px 的判定阈值，避免刚好卡在边界上
    region.scrollTop = contentTop + anchorRect.height + 8;
  }, turnId);
  await page.waitForTimeout(320);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  // 真实收集控制台错误：不要去读某个自己臆造的全局变量（那会永远为空 → 假断言）。
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(msg.text());
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="scroll-region"]').waitFor({ timeout: 30_000 });

  // 1) 短摘要（q1，39 字）：条按内容收窄 + 居中，不撑满
  await scrollPastTurn(page, 'q1');
  const shortGeo = await readBarGeometry(page);
  check(
    'q1 条已激活',
    (await page.getAttribute('.chat-pinned-question', 'data-active')) === 'true',
  );
  if (shortGeo === null) {
    check('q1 读到条几何', false, 'null');
  } else {
    check(
      `q1 条高 ${BAR_HEIGHT}px 不变`,
      Math.abs(shortGeo.barHeight - BAR_HEIGHT) <= 0.5,
      String(shortGeo.barHeight),
    );
    check(
      'q1 短摘要不撑满可用宽度（确实是按内容收窄再居中）',
      shortGeo.availableWidth - shortGeo.textWidth > 40,
      `width=${shortGeo.textWidth} available=${shortGeo.availableWidth}`,
    );
    check(
      'q1 摘要水平居中（左右 auto margin 相等）',
      Math.abs(shortGeo.leftGap - shortGeo.rightGap) <= CENTER_TOLERANCE,
      `left=${shortGeo.leftGap.toFixed(2)} right=${shortGeo.rightGap.toFixed(2)}`,
    );
  }

  // 2) 超长 + Markdown（q3）：撑满可用宽度（左右 margin 归零），行尾省略仍在
  await scrollPastTurn(page, 'q3');
  const longGeo = await readBarGeometry(page);
  check(
    'q3 条已激活',
    (await page.getAttribute('.chat-pinned-question', 'data-active')) === 'true',
  );
  if (longGeo === null) {
    check('q3 读到条几何', false, 'null');
  } else {
    check(
      'q3 摘要也被居中（140 字上限下 1280 宽仍放得下，不溢出）',
      Math.abs(longGeo.leftGap - longGeo.rightGap) <= CENTER_TOLERANCE,
      `left=${longGeo.leftGap.toFixed(2)} right=${longGeo.rightGap.toFixed(2)}`,
    );
    check('q3 摘要非空且带省略号', longGeo.label.endsWith('…'), longGeo.label.slice(-6));
  }

  // 3) 窄视口：长摘要真正溢出时，居中必须让位给「撑满 + 行尾省略」
  await page.setViewportSize({ width: 375, height: 780 });
  await page.waitForTimeout(320);
  const narrowGeo = await readBarGeometry(page);
  if (narrowGeo === null) {
    check('375 读到条几何', false, 'null');
  } else {
    check(
      '375 下条高不变',
      Math.abs(narrowGeo.barHeight - BAR_HEIGHT) <= 0.5,
      String(narrowGeo.barHeight),
    );
    check(
      '375 下长摘要确实溢出（这是行尾省略的前提）',
      narrowGeo.scrollWidth > narrowGeo.clientWidth + 1,
      `scroll=${narrowGeo.scrollWidth} client=${narrowGeo.clientWidth}`,
    );
    check(
      '375 下溢出时 auto margin 归零（居中让位给撑满）',
      Math.abs(narrowGeo.leftGap) <= CENTER_TOLERANCE &&
        Math.abs(narrowGeo.rightGap) <= CENTER_TOLERANCE,
      `left=${narrowGeo.leftGap.toFixed(2)} right=${narrowGeo.rightGap.toFixed(2)}`,
    );
    check(
      '375 下仍是行尾省略（居中没有改成两头裁）',
      narrowGeo.textOverflow === 'ellipsis',
      narrowGeo.textOverflow,
    );
    check('375 下摘要不撑破条', narrowGeo.clientWidth <= 375, String(narrowGeo.clientWidth));
  }
  const overflowX = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  );
  check('375 下页面不横向溢出', !overflowX);

  check('运行期无 console error', pageErrors.length === 0, JSON.stringify(pageErrors));
} finally {
  await browser.close();
}

console.log(`\n固定提问条（居中）验收：${passes.length} 通过 / ${failures.length} 失败`);
if (failures.length > 0) {
  console.log('失败项：');
  for (const failure of failures) {
    console.log(`  ✗ ${failure}`);
  }
  process.exitCode = 1;
} else {
  console.log('全部通过 ✅');
}
