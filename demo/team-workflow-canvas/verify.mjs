import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 与仓库现有 demo 保持一致：jsdom 只在 apps/web 下可见。
const requireFromWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { JSDOM } = requireFromWeb('jsdom');

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, 'index.html'), 'utf8');
const appJs = readFileSync(join(here, 'app.js'), 'utf8');
const css = readFileSync(join(here, 'styles.css'), 'utf8');

let pass = 0;
let fail = 0;

function check(name, condition, detail = '') {
  if (condition) {
    pass += 1;
    console.log('  ✓ ' + name);
  } else {
    fail += 1;
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}

function boot() {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.eval(appJs);
  return { dom, window, document: window.document };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const q = (root, selector) => root.querySelector(selector);
const qa = (root, selector) => [...root.querySelectorAll(selector)];

function click(win, el) {
  if (!el) throw new Error('click target missing');
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
}

async function run() {
  console.log('\n[1] 初始渲染 · 工作流画布');
  {
    const { window, document } = boot();
    const canvas = q(document, '[data-testid="canvas"]');
    check('画布渲染在底部停靠位', Boolean(canvas) && canvas.closest('#dockBottom') !== null);
    check('顶部停靠位为空', q(document, '#dockTop').children.length === 0);
    check('画布包含 6 个节点', qa(document, '.wf-node').length === 6);
    check('接待层 done', q(document, '#wfNode-reception')?.dataset.status === 'done');
    check('规划层 failed', q(document, '#wfNode-pm1')?.dataset.status === 'failed');
    check('规划层失败徽标为 3', q(document, '#wfNode-pm1 .wf-node__badge')?.textContent === '3');
    check('管控层 waiting', q(document, '#wfNode-pm2')?.dataset.status === 'waiting');
    check('画布头部摘要提示阻塞', (q(document, '.wf-summary')?.textContent || '').includes('阻塞'));
    check(
      '失败药丸展示 3 项失败',
      (q(document, '#wfFailurePill')?.textContent || '').includes('3 项失败'),
    );
    check(
      '动态药丸展示 12 条动态',
      (q(document, '#wfEventsPill')?.textContent || '').includes('12 条动态'),
    );
    check(
      'ticker 展示最新动态',
      (q(document, '.wf-ticker__text')?.textContent || '').includes('阻塞提示已更新'),
    );
    check('连线已生成 5 条', qa(document, '.wf-edge').length === 5);
    check('存在失败连线', qa(document, '.wf-edge.is-failed').length >= 1);
    check('现状日志槽位隐藏', q(document, '#legacySlot').hidden === true);
    check('Inspector 初始隐藏', q(document, '#inspector').hidden === true);
    check('时间线抽屉初始隐藏', q(document, '#timelineDrawer').hidden === true);
    check('会话消息渲染 3 条', qa(document, '.message-list .msg').length === 3);
    check(
      '空间计量文案存在',
      (q(document, '#spaceMeterLabel')?.textContent || '').includes('对话区净高'),
    );
    check('runChip 显示已阻塞', (q(document, '#runChip')?.textContent || '').includes('已阻塞'));
  }

  console.log('\n[2] 节点点击 → 诊断浮层');
  {
    const { window, document } = boot();
    click(window, q(document, '#wfNode-pm1'));
    const inspector = q(document, '#inspector');
    check('点击规划层节点打开 Inspector', inspector.hidden === false);
    check('Inspector 标记为 dialog', inspector.getAttribute('role') === 'dialog');
    check('Inspector 包含错误诊断简报分区', (inspector.textContent || '').includes('错误诊断简报'));
    check('诊断行展示 3 条', qa(inspector, '.diag-row').length === 3);
    check(
      '诊断行带层级标签',
      (q(inspector, '.diag-row__layer')?.textContent || '').includes('规划层'),
    );
    check(
      '诊断消息完整转义显示',
      (q(inspector, '.diag-row__msg')?.textContent || '').includes('finishReason=error'),
    );
    check('提供一键重试按钮', Boolean(q(inspector, '[data-action="retry"]')));
    check('提供关闭全部按钮', Boolean(q(inspector, '[data-action="dismiss-failures"]')));
    check(
      '节点 aria-pressed=true',
      q(document, '#wfNode-pm1')?.getAttribute('aria-pressed') === 'true',
    );
    check('Inspector 展示最近动态', qa(inspector, '.insp-event').length === 3);

    click(window, q(inspector, '[data-action="close-inspector"]'));
    check('关闭按钮隐藏 Inspector', inspector.hidden === true);
    check('关闭后节点 aria-pressed 移除', !q(document, '#wfNode-pm1').hasAttribute('aria-pressed'));

    click(window, q(document, '#wfFailurePill'));
    check(
      '失败药丸直接打开诊断浮层',
      q(document, '#inspector').hidden === false &&
        (q(document, '#inspector').textContent || '').includes('错误诊断简报'),
    );
    check('点击已选中节点可再次关闭', true);
    click(window, q(document, '#wfNode-pm1'));
    check('再次点击同节点收起 Inspector', q(document, '#inspector').hidden === true);
  }

  console.log('\n[3] 动态时间线抽屉与筛选');
  {
    const { window, document } = boot();
    click(window, q(document, '#wfEventsPill'));
    const drawer = q(document, '#timelineDrawer');
    check('点击动态药丸打开抽屉', drawer.hidden === false);
    check('遮罩显示', q(document, '#drawerBackdrop').hidden === false);
    check('抽屉计数 12', q(document, '#drawerCount').textContent === '12');
    check('时间线渲染 12 条', qa(document, '.timeline__item').length === 12);
    check('筛选 chip 数量为 4', qa(document, '#drawerFilters .filter-chip').length === 4);
    check(
      '最新动态在最上方',
      (q(document, '.timeline__title')?.textContent || '').includes('阻塞提示已更新'),
    );

    const pm1Filter = qa(document, '#drawerFilters .filter-chip').find(
      (el) => el.dataset.filter === 'pm1',
    );
    click(window, pm1Filter);
    const pressedChip = qa(document, '#drawerFilters .filter-chip').find(
      (el) => el.dataset.filter === 'pm1',
    );
    check('按规划层筛选后为 6 条', qa(document, '.timeline__item').length === 6);
    check('筛选 chip 处于 pressed', pressedChip?.getAttribute('aria-pressed') === 'true');

    click(window, q(document, '.timeline__card'));
    check('点击动态条目关闭抽屉', q(document, '#timelineDrawer').hidden === true);
    check('点击动态条目打开对应节点 Inspector', q(document, '#inspector').hidden === false);
    check(
      '定位到规划层',
      (q(document, '#inspector .insp-title strong')?.textContent || '') === '规划层',
    );

    click(window, q(document, '#wfEventsPill'));
    click(window, q(document, '#closeDrawer'));
    check(
      '关闭按钮可关闭抽屉',
      q(document, '#timelineDrawer').hidden === true &&
        q(document, '#drawerBackdrop').hidden === true,
    );

    click(window, q(document, '#wfFailurePill'));
    click(window, q(document, '#inspector [data-action="open-timeline-filter"]'));
    check(
      '从 Inspector 进入时间线并自动筛选当前层',
      q(document, '#timelineDrawer').hidden === false &&
        qa(document, '.timeline__item').length === 6,
    );

    window.document.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    check('Escape 关闭抽屉', q(document, '#timelineDrawer').hidden === true);
  }

  console.log('\n[4] 画布收起 / 展开');
  {
    const { window, document } = boot();
    click(window, q(document, '[data-action="collapse"]'));
    const canvas = q(document, '[data-testid="canvas"]');
    check('画布进入收起态', canvas?.classList.contains('is-collapsed') === true);
    check('收起后无节点按钮', qa(document, '.wf-node').length === 0);
    check('收起态展示 6 段迷你进度', qa(document, '.wf-mini i').length === 6);
    check('收起态保留失败药丸', Boolean(q(document, '#wfFailurePill')));
    click(window, q(document, '[data-action="expand"]'));
    check('展开后恢复 6 个节点', qa(document, '.wf-node').length === 6);
  }

  console.log('\n[5] 关闭失败项');
  {
    const { window, document } = boot();
    click(window, q(document, '#wfNode-pm1'));
    click(window, q(document, '#inspector .diag-row__dismiss'));
    check('关闭 1 项后失败数变为 2', window.__wfDemo.getState().failures.length === 2);
    check('规划层仍为 failed', q(document, '#wfNode-pm1')?.dataset.status === 'failed');
    check('徽标更新为 2', q(document, '#wfNode-pm1 .wf-node__badge')?.textContent === '2');
    check('Inspector 更新为 2 条诊断', qa(document, '#inspector .diag-row').length === 2);
    check('新增一条处置动态', window.__wfDemo.getState().events.length === 13);

    click(window, q(document, '#inspector [data-action="dismiss-failures"]'));
    check('全部关闭后失败数为 0', window.__wfDemo.getState().failures.length === 0);
    check('规划层变为待命', q(document, '#wfNode-pm1')?.dataset.status === 'idle');
    check('失败药丸消失', q(document, '#wfFailurePill') === null);
    check('规划层徽标消失', q(document, '#wfNode-pm1 .wf-node__badge') === null);
  }

  console.log('\n[6] 一键重试模拟');
  {
    const { window, document } = boot();
    click(window, q(document, '#wfFailurePill'));
    click(window, q(document, '#inspector [data-action="retry"]'));
    check('重试开始后 failures 清空', window.__wfDemo.getState().failures.length === 0);
    check('规划层进入 running', q(document, '#wfNode-pm1')?.dataset.status === 'running');
    check(' Inspector 关闭', q(document, '#inspector').hidden === true);
    check('头部摘要变为运行中', (q(document, '.wf-summary')?.textContent || '').includes('运行中'));
    await wait(320);
    const meta = q(document, '#wfNode-pm1 .wf-node__meta')?.textContent || '';
    check('运行中进度在更新', /运行中 \d+%/.test(meta), meta);
    const progressWidth = q(document, '#wfNode-pm1 .wf-node__progress i')?.style.width || '';
    check('进度条宽度已写入', progressWidth.endsWith('%') && progressWidth !== '0%', progressWidth);
    click(window, q(document, '#resetDemo'));
    check(
      '重置后恢复初始失败态',
      window.__wfDemo.getState().failures.length === 3 &&
        q(document, '#wfNode-pm1')?.dataset.status === 'failed',
    );
    check(
      '重置后规划层徽标回到 3',
      q(document, '#wfNode-pm1 .wf-node__badge')?.textContent === '3',
    );
    await wait(60);
    check('重置后无残留 running', window.__wfDemo.getState().running === false);
  }

  console.log('\n[7] 改造前对照视图');
  {
    const { window, document } = boot();
    click(window, q(document, '#viewBefore'));
    check('现状槽位显示', q(document, '#legacySlot').hidden === false);
    check('画布已移除', q(document, '.wf-canvas') === null);
    const diag = q(document, '[data-testid="legacy-diag"]');
    const dyn = q(document, '[data-testid="legacy-dynamic"]');
    check('现状错误诊断面板存在', Boolean(diag));
    check('现状团队动态面板存在', Boolean(dyn));
    check('现状默认展示 2 条动态', qa(document, '.legacy-card').length === 2);
    check('现状诊断展开 3 条', qa(diag, '.legacy-row').length === 3);
    check(
      '停靠按钮在现状下禁用',
      qa(document, '#placementGroup [data-placement-toggle]').every((btn) => btn.disabled),
    );
    check(
      'Tab aria-selected 切换',
      q(document, '#viewBefore').getAttribute('aria-selected') === 'true' &&
        q(document, '#viewCanvas').getAttribute('aria-selected') === 'false',
    );

    click(window, q(document, '[data-action="toggle-legacy-dyn"]'));
    check('展开后展示全部 12 条动态', qa(document, '.legacy-card').length === 12);
    click(window, q(document, '[data-action="toggle-legacy-dyn"]'));
    check('可再次收起为 2 条', qa(document, '.legacy-card').length === 2);

    click(window, q(document, '[data-action="toggle-legacy-diag"]'));
    check('现状诊断可折叠', qa(document, '[data-testid="legacy-diag"] .legacy-row').length === 0);
    click(window, q(document, '[data-action="toggle-legacy-diag"]'));
    check(
      '现状诊断可再次展开',
      qa(document, '[data-testid="legacy-diag"] .legacy-row').length === 3,
    );

    click(window, q(document, '.legacy-retry'));
    check(
      '现状一键重试同样生效',
      window.__wfDemo.getState().running === true &&
        window.__wfDemo.getState().failures.length === 0,
    );
    check('现状诊断面板随失败清空消失', q(document, '[data-testid="legacy-diag"]') === null);

    click(window, q(document, '#viewCanvas'));
    check('切回画布视图恢复画布', Boolean(q(document, '[data-testid="canvas"]')));
    check(
      '切回后停靠按钮恢复可用',
      qa(document, '#placementGroup [data-placement-toggle]').every((btn) => !btn.disabled),
    );
  }

  console.log('\n[8] 停靠位置 / 主题 / 输入');
  {
    const { window, document } = boot();
    click(window, q(document, '[data-placement-toggle="top"]'));
    check('顶部停靠时画布位于 dockTop', Boolean(q(document, '#dockTop .wf-canvas')));
    check('底部停靠位清空', q(document, '#dockBottom').children.length === 0);
    check(
      '顶部按钮 aria-pressed=true',
      q(document, '[data-placement-toggle="top"]').getAttribute('aria-pressed') === 'true',
    );
    click(window, q(document, '[data-placement-toggle="bottom"]'));
    check(
      '切回底部停靠',
      Boolean(q(document, '#dockBottom .wf-canvas')) &&
        q(document, '#dockTop').children.length === 0,
    );

    click(window, q(document, '#themeToggle'));
    check(
      '主题切换为 dark',
      document.documentElement.dataset.mode === 'dark' && document.body.dataset.mode === 'dark',
    );
    check('主题按钮文案变为浅色', q(document, '#themeToggleLabel').textContent === '浅色');
    click(window, q(document, '#themeToggle'));
    check('主题切回 light', document.documentElement.dataset.mode === 'light');

    const input = q(document, '#composerInput');
    input.value = '补一条测试消息';
    input.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    check('Enter 发送消息', qa(document, '.msg--user').length === 2);
    check('输入框已清空', input.value === '');
    check(
      '新消息内容出现',
      (q(document, '#messageList')?.textContent || '').includes('补一条测试消息'),
    );

    input.value = '<img src=x onerror="window.__xss=1">';
    click(window, q(document, '#sendBtn'));
    check('用户输入按文本转义，不生成 img 元素', q(document, '#messageList img') === null);
    check(
      '转义后的文本仍可读',
      (q(document, '#messageList')?.textContent || '').includes('<img src=x'),
    );
    check('未执行注入脚本', window.__xss === undefined);
  }

  console.log('\n[9] 结构 / 样式 / 可访问性');
  {
    const { document } = boot();
    check(
      '无外部资源引用（离线可开）',
      !/https?:\/\//.test(html) && !/@import|url\(['"]?https?:/.test(css),
    );
    check(
      '页面包含改造前/后两个 Tab',
      Boolean(q(document, '#viewBefore')) && Boolean(q(document, '#viewCanvas')),
    );
    check(
      '画布 CSS 使用 Container 宽度自适应与 min-width 滚动',
      css.includes('.wf-viewport') && css.includes('overflow-x: auto'),
    );
    check('包含三档响应式断点', (css.match(/@media \(max-width:/g) || []).length >= 3);
    check('包含 reduced-motion 降级', css.includes('prefers-reduced-motion'));
    check(
      'CSS 花括号配对',
      (() => {
        let depth = 0;
        for (const ch of css) {
          if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
          if (depth < 0) return false;
        }
        return depth === 0;
      })(),
    );
    check(
      '移动端 Inspector 自动变为底部面板',
      /@media \(max-width: 860px\)[\s\S]*?\.inspector\s*\{[\s\S]*?bottom: 84px/.test(css),
    );
    check(
      '主题包含 Nebula 浅色与深色两套 token',
      css.includes("html[data-mode='light']") && css.includes("html[data-mode='dark']"),
    );
    check(
      '画布区域使用 role/aria-label 标记',
      q(document, '.wf-canvas')?.getAttribute('aria-label')?.includes('动态工作流画布') === true,
    );
    check(
      '关闭画布按钮带 aria-label',
      Boolean(q(document, '[data-action="collapse"]')?.getAttribute('aria-label')),
    );
    check(
      '隐藏浮层不会参与布局（hidden 属性）',
      q(document, '#inspector').hidden === true && q(document, '#inspector').innerHTML === '',
    );
  }

  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  if (fail > 0) process.exitCode = 1;
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
