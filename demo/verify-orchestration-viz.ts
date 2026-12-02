/**
 * 编排可视化三方案 demo 的验收脚本。
 *
 * 检查每个页面：无 JS 错误、关键结构渲染、无横向溢出、高度符合设计预期，
 * 并截图到 ./artifacts/。
 *
 * 运行：
 *   python3 -m http.server 8901 --bind 127.0.0.1   # 在 demo/orchestration-viz 下
 *   NODE_PATH=packages/browser-automation/node_modules bun demo/verify-orchestration-viz.ts
 */
let chromium: typeof import('playwright').chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error(
    '无法解析 playwright —— 用 NODE_PATH=packages/browser-automation/node_modules 运行',
  );
  process.exit(1);
}

export {};

import { ORCH_DATA } from './orchestration-viz/data.js';

/** 从 data 算出的权威数字：页面文案必须与它们一致。 */
const EXPECTED = {
  tasks: ORCH_DATA.summary.taskCount,
  tools: ORCH_DATA.summary.toolCount,
  subagents: ORCH_DATA.summary.subagentCount,
  nodes: ORCH_DATA.summary.nodeCount,
  blocked: ORCH_DATA.summary.blockedCount,
  failed: ORCH_DATA.summary.failedCount,
};
/** 现状 AgentDAGGraph 星形分层的画布高（页面三处文案都引用它）。 */
const CURRENT_DAG_HEIGHT = (() => {
  const flat = EXPECTED.tasks + EXPECTED.nodes;
  return 24 * 2 + flat * 52 + (flat - 1) * 24;
})();

const BASE = 'http://127.0.0.1:8901';
const ARTIFACTS = 'demo/orchestration-viz/artifacts';
const VIEWPORTS = [
  { width: 1280, height: 1400, label: '1280' },
  { width: 768, height: 1400, label: '768' },
  { width: 390, height: 1400, label: '390' },
] as const;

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
  // ── 1. 索引页 ─────────────────────────────────────────────────────────
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${BASE}/index.html`, { waitUntil: 'networkidle' });

    check('index · 无 JS 错误', errors.length === 0, errors.join('; '));
    check(
      'index · 三个方案卡片齐全',
      (await page.locator('.plan-card').count()) === 3,
      `count=${await page.locator('.plan-card').count()}`,
    );
    check(
      'index · 对比表有 6 行痛点',
      (await page.locator('.matrix tbody tr').count()) === 6,
      `count=${await page.locator('.matrix tbody tr').count()}`,
    );
    check(
      'index · 无横向溢出',
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    );
    await page.screenshot({ path: `${ARTIFACTS}/index.png`, fullPage: true });
    await page.close();
  }

  // ── 2. 方案 A：时间轴泳道 ─────────────────────────────────────────────
  for (const vp of VIEWPORTS) {
    const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${BASE}/a-timeline-swimlane.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.timeline-wrap', { timeout: 10_000 });

    const tag = `A/${vp.label}`;
    check(`${tag} · 无 JS 错误`, errors.length === 0, errors.join('; '));

    const stats = await page.evaluate(() => {
      const wrap = document.querySelector<HTMLElement>('.timeline-wrap');
      const inner = document.querySelector<HTMLElement>('#track-inner');
      const bars = document.querySelectorAll('.bar');
      const lanes = document.querySelectorAll('.lane-track');
      const bands = document.querySelectorAll('.task-band');
      const ticks = document.querySelectorAll('.axis-tick');
      return {
        wrapHeight: wrap ? Math.round(wrap.getBoundingClientRect().height) : null,
        innerHeight: inner ? Math.round(inner.getBoundingClientRect().height) : null,
        bars: bars.length,
        lanes: lanes.length,
        bands: bands.length,
        ticks: ticks.length,
        blockers: document.querySelectorAll('.bar[data-blocker="true"]').length,
      };
    });

    check(`${tag} · 19 个节点条全部渲染`, stats.bars === 19, `bars=${stats.bars}`);
    check(`${tag} · 2 条泳道`, stats.lanes === 2, `lanes=${stats.lanes}`);
    check(`${tag} · 6 个任务背景带`, stats.bands === 6, `bands=${stats.bands}`);
    check(`${tag} · 时间刻度存在`, stats.ticks >= 13, `ticks=${stats.ticks}`);
    check(`${tag} · 2 个卡点被标记`, stats.blockers === 2, `blockers=${stats.blockers}`);

    // 文案数字必须与 data 一致（上一轮曾写「19 次工具」而实际 18 个）
    const aSub = await page.locator('#stage-sub').innerText();
    check(
      `${tag} · 数据规模文案正确`,
      aSub.includes(`${EXPECTED.tools} 次工具调用`) &&
        aSub.includes(`${EXPECTED.subagents} 个子代理`),
      aSub,
    );
    const aStats = (await page.locator('#stat-row').innerText()).replace(/\s+/g, ' ');
    check(
      `${tag} · 汇总条数字正确`,
      aStats.includes(`工具 ${EXPECTED.tools}`) &&
        aStats.includes(`曾等待审批 ${EXPECTED.blocked}`) &&
        aStats.includes(`失败 ${EXPECTED.failed}`),
      aStats,
    );
    check(
      `${tag} · 卡点说明 = 历史卡点 2 处`,
      (await page.locator('#focus-text').innerText()).includes('历史卡点 2 处'),
      await page.locator('#focus-text').innerText(),
    );
    check(
      `${tag} · 现状高度文案 = ${CURRENT_DAG_HEIGHT}px`,
      (await page.locator('#current-height').innerText()).trim() === `${CURRENT_DAG_HEIGHT}px`,
      await page.locator('#current-height').innerText(),
    );
    // 会话已结束：不应残留「正在等待审批」的节点
    check(
      `${tag} · 无遗留 paused 节点`,
      (await page.locator('.bar[data-status="paused"]').count()) === 0,
    );

    // 任务背景带必须与泳道底色**可见地区分**：用 --bg-surface(#171d29) 铺在
    // --bg-overlay(#121721) 上时实测几乎看不出边界，等于没画。
    const bandContrast = await page.evaluate(() => {
      const band = document.querySelector<HTMLElement>('.task-band');
      const track = document.querySelector<HTMLElement>('.lane-track');
      if (!band || !track) return null;
      const bandBg = getComputedStyle(band).backgroundColor;
      const trackBg = getComputedStyle(track).backgroundColor;
      return {
        bandBg,
        trackBg,
        differs: bandBg !== trackBg,
        hasTopLine: getComputedStyle(band).boxShadow !== 'none',
      };
    });
    check(
      `${tag} · 任务背景带与泳道底色可区分`,
      bandContrast !== null && bandContrast.differs && bandContrast.hasTopLine,
      bandContrast === null ? '元素不存在' : JSON.stringify(bandContrast),
    );

    // 设计目标：泳道图总高 ≤ 200px（与节点数无关）
    check(
      `${tag} · 泳道图高度 ≤ 200px（与节点数解耦）`,
      stats.innerHeight !== null && stats.innerHeight <= 200,
      `innerHeight=${stats.innerHeight}`,
    );
    check(
      `${tag} · 无横向溢出`,
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      await page.evaluate(() => `${document.documentElement.scrollWidth} > ${window.innerWidth}`),
    );

    // 交互：聚焦卡点后非卡点变暗
    await page.click('#focus-btn');
    const dimmed = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('.bar:not([data-blocker="true"])');
      return bar ? Number(getComputedStyle(bar).opacity) : null;
    });
    check(`${tag} · 聚焦卡点后其余变暗`, dimmed !== null && dimmed < 0.4, `opacity=${dimmed}`);

    await page.screenshot({ path: `${ARTIFACTS}/a-timeline-${vp.label}.png`, fullPage: true });
    await page.close();
  }

  // ── 3. 方案 B：紧凑分层 DAG ───────────────────────────────────────────
  for (const vp of VIEWPORTS) {
    const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${BASE}/b-compact-dag.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.dag-canvas', { timeout: 10_000 });

    const tag = `B/${vp.label}`;
    check(`${tag} · 无 JS 错误`, errors.length === 0, errors.join('; '));

    const stats = await page.evaluate(() => {
      const canvas = document.querySelector<HTMLElement>('#canvas');
      const rect = canvas?.getBoundingClientRect();
      return {
        height: rect ? Math.round(rect.height) : null,
        width: rect ? Math.round(rect.width) : null,
        tasks: document.querySelectorAll('.dag-node[data-kind="task"]').length,
        tools: document.querySelectorAll('.dag-node[data-kind="tool"]').length,
        subagents: document.querySelectorAll('.dag-node[data-kind="subagent"]').length,
        edges: document.querySelectorAll('.dag-edges path').length,
        blockers: document.querySelectorAll('.dag-node[data-blocker="true"]').length,
      };
    });

    check(`${tag} · 6 个任务节点`, stats.tasks === 6, `tasks=${stats.tasks}`);
    check(`${tag} · 子代理节点存在`, stats.subagents === 1, `subagents=${stats.subagents}`);
    // 聚合生效：t1 的 3 个 read 合并 → 工具节点数应少于 17
    check(`${tag} · 连续同类工具已聚合`, stats.tools < 17, `tools=${stats.tools}（未聚合应为 17）`);
    // 边数 = 6 条「根 → 任务」+ 12 条「任务 → 工具组」（聚合后 19 个工具变成 12 组）
    check(`${tag} · 依赖边已绘制（6 + 12）`, stats.edges === 18, `edges=${stats.edges}`);
    check(`${tag} · 2 个卡点被标记`, stats.blockers === 2, `blockers=${stats.blockers}`);
    // 设计目标：高度 ≈ 418px，远小于现状 1848px
    check(
      `${tag} · 画布高度 ≤ 460px`,
      stats.height !== null && stats.height <= 460,
      `height=${stats.height}`,
    );

    // 高度对比条必须引用 data 算出的现状高度，不能写死数字
    const compareText = await page.locator('#compare').innerText();
    check(
      `${tag} · 高度对比含现状 ${CURRENT_DAG_HEIGHT}px`,
      compareText.includes(`${CURRENT_DAG_HEIGHT}px`),
      compareText.replace(/\s+/g, ' ').slice(0, 140),
    );
    const bSub = await page.locator('#stage-sub').innerText();
    check(`${tag} · 数据规模文案正确`, bSub.includes(`${EXPECTED.nodes} 节点`), bSub);
    check(
      `${tag} · 头部高度文案 = ${CURRENT_DAG_HEIGHT}px`,
      (await page.locator('#head-current-height').innerText()).trim() === `${CURRENT_DAG_HEIGHT}px`,
      await page.locator('#head-current-height').innerText(),
    );

    await page.screenshot({ path: `${ARTIFACTS}/b-compact-dag-${vp.label}.png`, fullPage: true });
    await page.close();
  }

  // ── 4. 方案 C：可折叠大纲 ─────────────────────────────────────────────
  for (const vp of VIEWPORTS) {
    const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${BASE}/c-outline-tree.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.outline-body .row', { timeout: 10_000 });

    const tag = `C/${vp.label}`;
    check(`${tag} · 无 JS 错误`, errors.length === 0, errors.join('; '));

    const collapsed = await page.evaluate(() => ({
      rows: document.querySelectorAll('.outline-body .row').length,
      tasks: document.querySelectorAll('.row[data-kind="task"]').length,
      sparks: document.querySelectorAll('.row .spark .fill').length,
      blockers: document.querySelectorAll('.row[data-blocker="true"]').length,
    }));
    check(`${tag} · 折叠态只有 6 个任务行`, collapsed.rows === 6, `rows=${collapsed.rows}`);
    check(
      `${tag} · 每个任务行都有迷你时间条`,
      collapsed.sparks === 6,
      `sparks=${collapsed.sparks}`,
    );
    check(`${tag} · 卡点任务被标出`, collapsed.blockers === 2, `blockers=${collapsed.blockers}`);
    check(
      `${tag} · 卡点说明 = 历史卡点 2 处`,
      (await page.locator('#focus-text').innerText()).includes('历史卡点 2 处'),
      await page.locator('#focus-text').innerText(),
    );

    // 展开全部 → 行数应增加
    await page.click('#expand-all');
    const expanded = await page.evaluate(() => ({
      rows: document.querySelectorAll('.outline-body .row').length,
      tools: document.querySelectorAll('.row[data-kind="tool"]').length,
      depth2: document.querySelectorAll('.row[data-depth="2"]').length,
    }));
    // 6 任务 + 19 工具 + 5 个子代理内部工具 = 30 行
    check(
      `${tag} · 展开后共 30 行（6 任务 + 19 工具 + 5 子代理内部）`,
      expanded.rows === 30,
      `rows=${expanded.rows}`,
    );
    check(
      `${tag} · 子代理内部工具缩进到第 2 层`,
      expanded.depth2 === 5,
      `depth2=${expanded.depth2}`,
    );

    // 只看卡点
    await page.click('#collapse-all');
    await page.click('#only-blockers');
    const onlyBlockers = await page.evaluate(() => ({
      rows: document.querySelectorAll('.outline-body .row').length,
      tasks: document.querySelectorAll('.row[data-kind="task"]').length,
    }));
    check(
      `${tag} · 只看卡点筛出 2 个任务 + 2 个卡点行`,
      onlyBlockers.rows === 4,
      `rows=${onlyBlockers.rows} tasks=${onlyBlockers.tasks}`,
    );

    check(
      `${tag} · 无横向溢出`,
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      await page.evaluate(() => `${document.documentElement.scrollWidth} > ${window.innerWidth}`),
    );

    await page.screenshot({ path: `${ARTIFACTS}/c-outline-${vp.label}.png`, fullPage: true });
    await page.close();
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
