/**
 * 3D 团队办公场景性能回归脚本（真实 Chromium）。
 *
 * 验证流式/轮询高频更新与面板交互下主线程不被长任务阻塞、帧率保持可用：
 *   1. 连续更新层级节点（模拟主对话流式 / 轮询上报）；
 *   2. 切换选中成员（挂载 / 卸载成员对话面板）；
 *   3. 开合名册 / 显示设置 / 主对话面板；
 * 同时用 PerformanceObserver(longtask) 与 rAF 间隔统计长任务和最大帧间隔。
 *
 * 用法：
 *   cd apps/web && bunx vite --host 127.0.0.1 --port 5199 --strictPort   # 另开终端
 *   NODE_PATH=packages/browser-automation/node_modules \
 *     bun harness/team-studio-perf-verify.mjs
 *
 * 可用环境变量：
 *   TEAM_STUDIO_PERF_URL  默认 http://127.0.0.1:5199/harness/team-studio.html?panels=hidden
 *   PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH  可选：指定本机 Chromium / Chrome 可执行文件
 */

import { chromium } from 'playwright';

const URL =
  process.env.TEAM_STUDIO_PERF_URL ??
  'http://127.0.0.1:5199/harness/team-studio.html?panels=hidden';

const THRESHOLDS = {
  minAvgFps: 45,
  maxFrameGapMs: 150,
  maxSingleLongTaskMs: 160,
  maxLongTaskCount: 3,
  maxClickHandlerMs: 80,
};

const failures = [];
const passes = [];

function check(name, passed, detail = '') {
  if (passed) {
    passes.push(name);
    return;
  }
  failures.push(detail ? `${name} — ${detail}` : name);
  console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
}

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(URL, { waitUntil: 'load', timeout: 120_000 });
  await page.waitForFunction(() => Boolean(window.__teamHarness), undefined, { timeout: 120_000 });
  await page.waitForTimeout(800);

  const result = await page.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // 无 GPU 的 headless / CI 环境会走 SwiftShader 软件渲染，帧耗时由软件光栅化主导，
    // 不能代表真实主线程性能；检测到软件渲染器时只校验点击响应与面板挂载。
    let rendererName = '';
    try {
      const probe = document.createElement('canvas');
      const gl = probe.getContext('webgl');
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        rendererName = String(
          ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        );
      }
    } catch {
      rendererName = '';
    }
    const softwareRenderer = /swiftshader|llvmpipe|software/i.test(rendererName);

    const longTasks = [];
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longTasks.push(Math.round(entry.duration));
    });
    observer.observe({ entryTypes: ['longtask'] });

    let frames = 0;
    let maxGap = 0;
    let last = performance.now();
    let running = true;
    const tick = (time) => {
      if (!running) return;
      frames += 1;
      maxGap = Math.max(maxGap, time - last);
      last = time;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    await wait(500);

    const clickTimes = [];
    const click = (element) => {
      if (!element) return;
      const started = performance.now();
      element.click();
      clickTimes.push(Number((performance.now() - started).toFixed(1)));
    };
    const rosterBtn = document.querySelector('button[title="显示 / 隐藏团队名册"]');
    const labBtn = document.querySelector('button[title="显示 / 隐藏显示设置"]');
    const chatBtn = document.querySelector('button[title="显示 / 隐藏对话"]');

    const startedAt = performance.now();
    const startFrames = frames;

    for (let round = 0; round < 6; round += 1) {
      click(rosterBtn);
      await wait(40);
      click(labBtn);
      await wait(40);
      click(chatBtn);
      await wait(40);
      // 切换选中成员：挂载 / 卸载成员对话面板。
      const targetId = round % 2 === 0 ? 'executor:frontend' : 'pm1:product-planning';
      window.__teamHarness.setSelected(targetId);
      await wait(60);
    }
    click(rosterBtn);
    click(labBtn);

    // 模拟流式 / 轮询上报：连续刷新层级节点标题与子状态。
    const baseNodes = [
      {
        sessionId: 'sess-pm1-1',
        roleLayer: 'pm1',
        parentSessionId: 'reception-1',
        state: 'running',
        personaKey: 'pm1:product-planning',
        displayName: '产品规划师',
        title: '拆解迭代目标与验收标准',
        substate: 'drafting_plan',
      },
      {
        sessionId: 'sess-exec-1',
        roleLayer: 'executor',
        parentSessionId: 'reception-1',
        state: 'running',
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
        title: '实现 3D 部门圆桌视图',
        substate: 'implementing',
      },
    ];
    for (let index = 0; index < 40; index += 1) {
      window.__teamHarness.setLayerNodes(
        baseNodes.map((node) => ({
          ...node,
          title: `${node.title} #${index}`,
          substate: index % 2 === 0 ? 'testing' : 'implementing',
        })),
      );
      await wait(40);
    }
    await wait(400);
    running = false;
    observer.disconnect();

    const elapsed = (performance.now() - startedAt) / 1000;
    return {
      elapsed: Number(elapsed.toFixed(2)),
      avgFps: Number(((frames - startFrames) / elapsed).toFixed(1)),
      maxFrameGapMs: Number(maxGap.toFixed(1)),
      longTasks,
      clickTimes,
      memberPanelMounted: Boolean(document.querySelector('.ts-member-panel')),
      rendererName,
      softwareRenderer,
    };
  });

  check('页面无未捕获异常', pageErrors.length === 0, pageErrors.join(' | '));
  if (result.softwareRenderer) {
    console.log(
      `[team-studio perf] 检测到软件渲染器（${result.rendererName || 'unknown'}），` +
        '跳过帧率 / 长任务阈值断言（请在有 GPU 的浏览器环境运行完整性能门禁）。',
    );
  } else {
    check(
      `平均帧率 ≥ ${THRESHOLDS.minAvgFps} FPS`,
      result.avgFps >= THRESHOLDS.minAvgFps,
      `实测 ${result.avgFps} FPS（${result.elapsed}s，${result.rendererName}）`,
    );
    check(
      `最大帧间隔 ≤ ${THRESHOLDS.maxFrameGapMs}ms`,
      result.maxFrameGapMs <= THRESHOLDS.maxFrameGapMs,
      `实测 ${result.maxFrameGapMs}ms`,
    );
    const worstLongTask = result.longTasks.length > 0 ? Math.max(...result.longTasks) : 0;
    check(
      `最长长任务 ≤ ${THRESHOLDS.maxSingleLongTaskMs}ms`,
      worstLongTask <= THRESHOLDS.maxSingleLongTaskMs,
      `实测 ${worstLongTask}ms（${result.longTasks.length} 个长任务：${result.longTasks.join(',')}）`,
    );
    check(
      `长任务数量 ≤ ${THRESHOLDS.maxLongTaskCount}`,
      result.longTasks.length <= THRESHOLDS.maxLongTaskCount,
      `实测 ${result.longTasks.length} 个`,
    );
  }
  const worstClick = result.clickTimes.length > 0 ? Math.max(...result.clickTimes) : 0;
  check(
    `面板 / 成员切换点击处理 ≤ ${THRESHOLDS.maxClickHandlerMs}ms`,
    worstClick <= THRESHOLDS.maxClickHandlerMs,
    `实测 ${worstClick}ms`,
  );
  check('成员对话面板可正常挂载', result.memberPanelMounted);

  console.log(
    `[team-studio perf] renderer="${result.rendererName}" avgFps=${result.avgFps} ` +
      `maxFrameGap=${result.maxFrameGapMs}ms longTasks=[${result.longTasks.join(',')}] ` +
      `worstClick=${worstClick}ms passes=${passes.length} failures=${failures.length}`,
  );
} finally {
  await browser.close();
}

process.exitCode = failures.length === 0 ? 0 : 1;
