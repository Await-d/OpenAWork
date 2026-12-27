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

function boot(innerWidth = 1400) {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
  window.eval(appJs);
  return { dom, window, document: window.document };
}

/** jsdom 没有真实布局：给画布舞台注入固定几何尺寸，便于验证缩放/适应逻辑。 */
function mockStageGeometry(window, document) {
  const stage = document.querySelector('#cvStage');
  Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1062 });
  Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 673 });
  stage.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    right: 1062,
    bottom: 673,
    width: 1062,
    height: 673,
    x: 0,
    y: 0,
    toJSON() {
      return this;
    },
  });
  return stage;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const q = (root, selector) => root.querySelector(selector);
const qa = (root, selector) => [...root.querySelectorAll(selector)];

function click(win, el) {
  if (!el) throw new Error('click target missing');
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
}

async function run() {
  console.log('\n[1] 初始对话视图 · 仅保留 40px 画布入口条');
  {
    const { window, document } = boot();
    const entry = q(document, '.cv-entry');
    check('对话视图渲染画布入口条', Boolean(entry) && entry.closest('#entrySlot') !== null);
    check(
      '入口条标题为工作流画布',
      (q(document, '.cv-entry__title')?.textContent || '') === '工作流画布',
    );
    check(
      '入口条摘要显示阻塞',
      (q(document, '.cv-entry__summary')?.textContent || '').includes('规划层阻塞 · 3 项失败'),
    );
    check('入口条包含 6 段迷你进度', qa(document, '.cv-entry__mini i').length === 6);
    check('入口条带重试按钮', Boolean(q(document, '.cv-entry__retry')));
    check(
      '入口条带打开画布按钮',
      (q(document, '.cv-entry__open')?.textContent || '').includes('打开画布'),
    );
    check(
      '入口条展示最新动态 ticker',
      (q(document, '.cv-entry__latest')?.textContent || '').includes('阻塞提示已更新'),
    );
    check(
      '对话内不再堆叠现状面板',
      q(document, '[data-testid="legacy-diag"]') === null &&
        q(document, '[data-testid="legacy-dynamic"]') === null,
    );
    check(
      '现状槽位隐藏且为空',
      q(document, '#legacySlot').hidden === true && q(document, '#legacySlot').innerHTML === '',
    );
    check('画布面板初始隐藏', q(document, '#canvasPane').hidden === true);
    check('对话面板可见', q(document, '#conversationPane').hidden === false);
    check(
      '空间计量显示对话区净高',
      (q(document, '#spaceMeterLabel')?.textContent || '').includes('对话区净高'),
    );
    check('空间状态为 ok', q(document, '#conversationPane').dataset.space === 'ok');
    check('会话消息渲染 3 条', qa(document, '#messageList .msg').length === 3);
    check('画布内对话面板初始隐藏', q(document, '#cvChat').hidden === true);
    check('画布内对话列表已同步 3 条消息', qa(document, '#cvChatMessageList .msg').length === 3);
    check(
      '顶部画布标签带阻塞徽标 3',
      q(document, '#canvasTabBadge').textContent === '3' &&
        q(document, '#canvasTabBadge').hidden === false,
    );
    check('runChip 显示已阻塞', (q(document, '#runChip')?.textContent || '').includes('已阻塞'));
    check(
      '方案 2 对话视图按钮处于 pressed',
      q(document, '#appViewChat').getAttribute('aria-pressed') === 'true',
    );
  }

  console.log('\n[2] 打开画布工作台');
  {
    const { window, document } = boot();
    click(window, q(document, '.cv-entry__open'));
    check('画布面板显示', q(document, '#canvasPane').hidden === false);
    check('对话面板隐藏', q(document, '#conversationPane').hidden === true);
    check('body 标记 appView=canvas', document.body.dataset.appView === 'canvas');
    check('画布渲染 6 个阶段节点', qa(document, '.cv-node').length === 6);
    check('接待层为 done', q(document, '[data-card-id="reception"]')?.dataset.status === 'done');
    check('规划层为 failed', q(document, '[data-card-id="pm1"]')?.dataset.status === 'failed');
    check(
      '规划层徽标为 3',
      q(document, '[data-card-id="pm1"] .cv-node__badge')?.textContent === '3',
    );
    check('管控层为 waiting', q(document, '[data-card-id="pm2"]')?.dataset.status === 'waiting');
    check('每个层级卡片都带诊断区', qa(document, '.cv-node__diag').length === 6);
    check(
      '规划层卡片展示 3 项失败诊断与操作',
      (q(document, '[data-card-id="pm1"] .cv-node__diag')?.textContent || '').includes(
        '诊断 · 3 项失败',
      ) &&
        Boolean(q(document, '[data-card-id="pm1"] [data-action="retry"]')) &&
        Boolean(q(document, '[data-card-id="pm1"] [data-action="dismiss-failures"]')),
    );
    check(
      '其余层级卡片显示诊断无阻塞',
      ['reception', 'pm2', 'executor', 'tester', 'reviewer'].every((id) =>
        (q(document, `[data-card-id="${id}"] .cv-node__diag`)?.textContent || '').includes(
          '无阻塞',
        ),
      ),
    );
    check('每个层级卡片都带执行明细区', qa(document, '.cv-node__details').length === 6);
    check(
      '接待/规划/管控层展示各自执行明细',
      qa(document, '[data-card-id="reception"] .cv-detail-row').length === 2 &&
        qa(document, '[data-card-id="pm1"] .cv-detail-row').length === 2 &&
        qa(document, '[data-card-id="pm2"] .cv-detail-row').length === 2 &&
        (
          q(document, '[data-card-id="pm1"] .cv-detail-row[data-status="failed"]')?.textContent ||
          ''
        ).includes('阻塞'),
    );
    check(
      '执行层明细等待分派时显示空态',
      qa(document, '[data-card-id="executor"] .cv-detail-row').length === 0 &&
        (q(document, '[data-card-id="executor"] .cv-node__details')?.textContent || '').includes(
          '等待规划产出 · 待分派',
        ),
    );
    check(
      '测试层/评审层展示待命明细',
      qa(document, '[data-card-id="tester"] .cv-detail-row').length === 2 &&
        qa(document, '[data-card-id="reviewer"] .cv-detail-row').length === 2,
    );
    check(
      '全局只保留一个团队动态面板',
      qa(document, '.cv-panel').length === 1 &&
        Boolean(q(document, '[data-card-id="feed"]')) &&
        qa(document, '.cv-feed__list--global .cv-feed__item').length === 12,
    );
    check('团队动态面板展示全部 12 条', qa(document, '.cv-feed__item').length === 12);
    check('动态筛选 chip 为 4 个', qa(document, '.cv-filter').length === 4);
    check('各阶段节点卡片均带层级消息区', qa(document, '.cv-node__messages').length === 6);
    check(
      '接待层节点展示 2 条消息预览',
      qa(document, '[data-card-id="reception"] .cv-msg').length === 2 &&
        (q(document, '[data-card-id="reception"] .cv-node__messages')?.textContent || '').includes(
          '阻塞点在规划环节',
        ),
    );
    check(
      '规划层节点展示 2 条消息预览',
      qa(document, '[data-card-id="pm1"] .cv-msg').length === 2 &&
        (q(document, '[data-card-id="pm1"] .cv-node__messages')?.textContent || '').includes(
          '失败',
        ),
    );
    check('管控层节点展示 1 条消息预览', qa(document, '[data-card-id="pm2"] .cv-msg').length === 1);
    check(
      '执行层/测试层/评审层无消息时展示空态',
      qa(document, '[data-card-id="executor"] .cv-msg').length === 0 &&
        (q(document, '[data-card-id="executor"] .cv-node__messages')?.textContent || '').includes(
          '暂无消息',
        ) &&
        (q(document, '[data-card-id="tester"] .cv-node__messages')?.textContent || '').includes(
          '暂无消息',
        ) &&
        (q(document, '[data-card-id="reviewer"] .cv-node__messages')?.textContent || '').includes(
          '暂无消息',
        ),
    );
    check(
      '节点底部展示消息与动态计数',
      (q(document, '[data-card-id="reception"] .cv-node__foot')?.textContent || '').includes(
        '2 消息 · 5 动态',
      ) &&
        (q(document, '[data-card-id="executor"] .cv-node__foot')?.textContent || '').includes(
          '0 消息 · 0 动态',
        ),
    );
    check('画布连线 5 条（阶段链路）', qa(document, '.cv-edge').length === 5);
    check('连线端点圆点 5 个', qa(document, '.cv-edge-dot').length === 5);
    check('存在失败连线', qa(document, '.cv-edge.is-failed').length >= 2);
    check(
      '画布地图渲染 7 个块（6 节点 + 全局动态）',
      qa(document, '.cv-minimap__block').length === 7,
    );
    check('画布地图包含视口框', Boolean(q(document, '#cvMinimapViewport')));
    check(
      '画布头部副标题已同步',
      (q(document, '#cvSub')?.textContent || '').includes('规划层阻塞') &&
        (q(document, '#cvSub')?.textContent || '').includes('12 条团队动态'),
    );
    check('HUD 状态标记 blocked', q(document, '#cvHudStatus')?.dataset.state === 'blocked');
    check('Inspector 初始隐藏', q(document, '#cvInspector').hidden === true);
    check('画布视图显示对话面板', q(document, '#cvChat').hidden === false);
    check('画布内对话面板包含 3 条消息', qa(document, '#cvChatMessageList .msg').length === 3);
    check(
      '画布内对话面板带输入框',
      Boolean(q(document, '#cvChatInput')) && Boolean(q(document, '#cvChatSend')),
    );
    check(
      '顶部画布标签处于 active',
      q(document, '#canvasTab').classList.contains('is-active') &&
        q(document, '#chatTab').classList.contains('is-active') === false,
    );
  }

  console.log('\n[3] 节点点击 → 节点详情浮层');
  {
    const { window, document } = boot();
    click(window, q(document, '.cv-entry__open'));
    click(window, q(document, '[data-card-id="pm1"]'));
    const inspector = q(document, '#cvInspector');
    check('点击规划层节点打开 Inspector', inspector.hidden === false);
    check('Inspector 标记 dialog', inspector.getAttribute('role') === 'dialog');
    check('Inspector 包含错误诊断简报', (inspector.textContent || '').includes('错误诊断简报'));
    check('Inspector 诊断行 3 条', qa(inspector, '.cv-diag__row').length === 3);
    check('Inspector 提供重试按钮', Boolean(q(inspector, '[data-action="retry"]')));
    check('Inspector 展示 3 条最近动态', qa(inspector, '.cv-insp__event').length === 3);
    check(
      'Inspector 包含层级消息分区',
      (inspector.textContent || '').includes('层级消息') &&
        qa(inspector, '.cv-insp__msg').length === 2 &&
        (q(inspector, '.cv-insp__thread')?.textContent || '').includes('连续 3 次规划失败'),
    );
    check(
      '规划层节点选中态',
      q(document, '[data-card-id="pm1"]').classList.contains('is-selected'),
    );
    click(window, q(document, '[data-card-id="pm1"]'));
    check('再次点击同节点关闭 Inspector', inspector.hidden === true);
    check(
      '关闭后移除选中态',
      q(document, '[data-card-id="pm1"]').classList.contains('is-selected') === false,
    );
    click(window, q(document, '[data-card-id="reception"]'));
    check(
      '点击接待层节点打开详情',
      (q(inspector, '.cv-insp__title strong')?.textContent || '') === '接待层',
    );
    click(window, q(inspector, '[data-action="close-inspector"]'));
    check('关闭按钮可隐藏 Inspector', inspector.hidden === true);
    click(window, q(document, '[data-card-id="executor"]'));
    check(
      '无消息层级在详情中展示空态',
      (q(inspector, '.cv-insp__section')?.textContent || '').includes('该层级暂无消息'),
    );
    click(window, q(inspector, '[data-action="close-inspector"]'));
    window.document.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    check('无选中节点时 Escape 不报错', inspector.hidden === true);
  }

  console.log('\n[4] 团队动态面板筛选与定位');
  {
    const { window, document } = boot();
    click(window, q(document, '.cv-entry__open'));
    const pm1Filter = qa(document, '.cv-filter').find((el) => el.dataset.filter === 'pm1');
    click(window, pm1Filter);
    const refreshed = qa(document, '.cv-filter').find((el) => el.dataset.filter === 'pm1');
    check('按规划层筛选后为 6 条', qa(document, '.cv-feed__item').length === 6);
    check('筛选 chip 处于 pressed', refreshed.getAttribute('aria-pressed') === 'true');
    click(window, q(document, '.cv-feed__item'));
    check(
      '点击动态定位到对应节点',
      q(document, '#cvInspector').hidden === false &&
        (q(document, '#cvInspector .cv-insp__title strong')?.textContent || '') === '规划层',
    );
    check(
      '定位后节点带选中态',
      q(document, '[data-card-id="pm1"]').classList.contains('is-selected'),
    );
    click(window, q(document, '#cvInspector [data-action="close-inspector"]'));
    const allFilter = qa(document, '.cv-filter').find((el) => el.dataset.filter === 'all');
    click(window, allFilter);
    check('切回全部后恢复 12 条', qa(document, '.cv-feed__item').length === 12);
  }

  console.log('\n[5] 关闭失败项与一键重试');
  {
    const { window, document } = boot();
    click(window, q(document, '.cv-entry__open'));
    window.__cvDemo.openNode('pm1');
    click(window, q(document, '#cvInspector .cv-mini-btn'));
    check('关闭 1 项后失败数 2', window.__cvDemo.getState().failures.length === 2);
    check(
      '节点徽标更新为 2',
      q(document, '[data-card-id="pm1"] .cv-node__badge')?.textContent === '2',
    );
    check(
      '规划层卡片诊断更新为 2 项失败',
      (q(document, '[data-card-id="pm1"] .cv-node__diag')?.textContent || '').includes(
        '诊断 · 2 项失败',
      ),
    );
    check('动态数增长为 13', qa(document, '.cv-feed__item').length === 13);
    click(window, q(document, '#cvInspector [data-action="dismiss-failures"]'));
    check('全部关闭后失败数为 0', window.__cvDemo.getState().failures.length === 0);
    check('规划层节点变为 idle', q(document, '[data-card-id="pm1"]')?.dataset.status === 'idle');
    check(
      '规划层卡片诊断切为无阻塞',
      (q(document, '[data-card-id="pm1"] .cv-node__diag')?.textContent || '').includes('无阻塞'),
    );
    check(
      '规划层执行明细同步转为待命',
      qa(document, '[data-card-id="pm1"] .cv-detail-row[data-status="idle"]').length === 2,
    );
    check('顶部阻塞徽标隐藏', q(document, '#canvasTabBadge').hidden === true);

    click(window, q(document, '#resetDemo'));
    click(window, q(document, '.cv-entry__open'));
    click(window, q(document, '[data-card-id="pm1"] [data-action="retry"]'));
    check('重试开始后失败数清空', window.__cvDemo.getState().failures.length === 0);
    check('规划层进入 running', q(document, '[data-card-id="pm1"]')?.dataset.status === 'running');
    check('Inspector 已关闭', q(document, '#cvInspector').hidden === true);
    check(
      '规划层卡片诊断清空且执行明细进入运行中',
      (q(document, '[data-card-id="pm1"] .cv-node__diag')?.textContent || '').includes('无阻塞') &&
        qa(document, '[data-card-id="pm1"] .cv-detail-row[data-status="running"]').length === 2,
    );
    check('头部摘要变为运行中', (q(document, '#cvSub')?.textContent || '').includes('运行中'));
    await wait(330);
    const meta = q(document, '[data-card-id="pm1"] .cv-node__status')?.textContent || '';
    check('运行中进度在原位更新', /运行中 \d+%/.test(meta), meta);
    const fill = q(document, '[data-card-id="pm1"] .cv-node__bar i')?.style.width || '';
    check('节点进度条宽度已写入', fill.endsWith('%') && fill !== '0%', fill);
    check(
      '重试开始后规划层消息卡片即时更新',
      window.__cvDemo.getState().layerMessages.pm1.length === 4 &&
        qa(document, '[data-card-id="pm1"] .cv-msg').length === 2 &&
        (q(document, '[data-card-id="pm1"] .cv-node__messages')?.textContent || '').includes(
          '收到重试指令',
        ),
    );
    check(
      '运行中层级出现实时流式消息',
      qa(document, '[data-card-id="pm1"] .cv-msg[data-live="true"]').length === 1 &&
        (q(document, '[data-card-id="pm1"] .cv-msg[data-live="true"]')?.textContent || '').includes(
          '…',
        ) &&
        window.__cvDemo.getState().layerMessages.pm1.some((m) => m.live && m.tag === '实时'),
    );
    check(
      'HUD 实时显示当前层级与百分比',
      /运行中 · 规划层 \d+%/.test(q(document, '#cvHudStatus')?.textContent || ''),
      q(document, '#cvHudStatus')?.textContent || '',
    );
    check(
      '全局团队动态出现实时条并同步进度',
      q(document, '#cvFeedLive').hidden === false &&
        (q(document, '#cvFeedLiveText')?.textContent || '').includes('实时 · 规划层') &&
        parseFloat(q(document, '#cvFeedLiveBar')?.style.width || '0') > 0,
    );
    const runningDetails = qa(document, '[data-card-id="pm1"] .cv-detail-row');
    check(
      '运行中层级明细原位刷新进度与进度条',
      runningDetails.length === 2 &&
        runningDetails.every(
          (row) =>
            row.dataset.status === 'running' &&
            /进行中 \d+%/.test(q(row, '.cv-detail-row__state')?.textContent || '') &&
            parseFloat(q(row, '.cv-detail-row__bar i')?.style.width || '0') > 0,
        ),
    );
    await wait(1150);
    check(
      '规划完成产出写入层级消息',
      window.__cvDemo.getState().layerMessages.pm1.length === 4 &&
        (q(document, '[data-card-id="pm1"] .cv-node__messages')?.textContent || '').includes(
          '规划完成',
        ) &&
        window.__cvDemo.getState().layerMessages.pm1.every((m) => !m.live),
    );
    await wait(420);
    check(
      '实时流式消息随阶段切换到下一层级',
      qa(document, '[data-card-id="pm2"] .cv-msg[data-live="true"]').length === 1 &&
        /运行中 · 管控层 \d+%/.test(q(document, '#cvHudStatus')?.textContent || ''),
      q(document, '#cvHudStatus')?.textContent || '',
    );
    check(
      '规划完成后执行层卡片展开 3 条并行明细',
      qa(document, '[data-card-id="executor"] .cv-detail-row').length === 3 &&
        (q(document, '[data-card-id="executor"] .cv-node__details')?.textContent || '').includes(
          '3 路并行',
        ) &&
        qa(document, '[data-card-id="pm1"] .cv-detail-row[data-status="done"]').length === 2,
    );
    await wait(6800);
    check(
      '全流程结束后各层级消息落位',
      window.__cvDemo.getState().layerMessages.pm2.length === 2 &&
        window.__cvDemo.getState().layerMessages.executor.length === 1 &&
        window.__cvDemo.getState().layerMessages.tester.length === 1 &&
        window.__cvDemo.getState().layerMessages.reviewer.length === 1,
    );
    check(
      '执行层卡片展示产出消息',
      qa(document, '[data-card-id="executor"] .cv-msg').length === 1 &&
        (q(document, '[data-card-id="executor"] .cv-node__messages')?.textContent || '').includes(
          '执行完成',
        ),
    );
    check(
      '接待层收到最终完成消息',
      window.__cvDemo.getState().layerMessages.reception.some((m) => m.tag === '完成'),
    );
    check(
      '全流程结束后 running=false 且节点全部完成',
      window.__cvDemo.getState().running === false &&
        Object.values(window.__cvDemo.getState().nodes).every((n) => n.status === 'done'),
    );
    check('全流程结束后所有层级诊断无阻塞', qa(document, '.cv-node__diag--clear').length === 6);
    check(
      '全流程结束后无残留实时消息与实时条',
      Object.values(window.__cvDemo.getState().layerMessages).every((list) =>
        list.every((m) => !m.live),
      ) && q(document, '#cvFeedLive').hidden === true,
    );
    check(
      '全流程结束后各层级执行明细完成',
      ['reception', 'pm1', 'pm2', 'executor', 'tester', 'reviewer'].every((id) => {
        const rows = qa(document, `[data-card-id="${id}"] .cv-detail-row`);
        return (
          rows.length >= 2 &&
          qa(document, `[data-card-id="${id}"] .cv-detail-row[data-status="done"]`).length ===
            rows.length
        );
      }) &&
        qa(document, '[data-card-id="reception"] .cv-detail-row').length === 3 &&
        qa(document, '[data-card-id="executor"] .cv-detail-row').length === 3,
    );
    click(window, q(document, '#resetDemo'));
    check(
      '重置后恢复初始失败态',
      window.__cvDemo.getState().failures.length === 3 &&
        q(document, '[data-card-id="pm1"]')?.dataset.status === 'failed',
    );
    check('重置后 lanes 清空', window.__cvDemo.getState().lanes.length === 0);
    check('重置后保留画布视图', q(document, '#canvasPane').hidden === false);
  }

  console.log('\n[6] 画布拖拽 / 缩放 / 适应画布 / 画布地图');
  {
    const { window, document } = boot();
    mockStageGeometry(window, document);
    click(window, q(document, '.cv-entry__open'));
    const demo = window.__cvDemo;

    const edgesBefore = q(document, '#cvEdges').innerHTML;
    const pm1BlockBefore =
      q(document, '.cv-minimap__block[data-minimap-id="pm1"]')?.style.left || '';
    demo.moveCard('pm1', 300, 150);
    check(
      'moveCard 更新 layout',
      demo.getState().layout.pm1.x === 300 && demo.getState().layout.pm1.y === 150,
    );
    check(
      '节点卡片 left/top 已更新',
      q(document, '[data-card-id="pm1"]').style.left === '300px' &&
        q(document, '[data-card-id="pm1"]').style.top === '150px',
    );
    check(
      '连线路径随拖拽重绘',
      q(document, '#cvEdges').innerHTML !== edgesBefore && qa(document, '.cv-edge').length === 5,
    );
    check(
      '画布地图方块同步位置',
      (q(document, '.cv-minimap__block[data-minimap-id="pm1"]')?.style.left || '') !==
        pm1BlockBefore,
    );

    demo.fitCanvas();
    const fitScale = demo.getState().canvasView.scale;
    check('fitCanvas 适配世界尺寸到舞台', fitScale > 0.8 && fitScale < 0.95, String(fitScale));
    check(
      '缩放标签同步为百分比',
      q(document, '#cvZoomValue').textContent === `${Math.round(fitScale * 100)}%`,
    );
    check('画布应用 transform', (q(document, '#cvWorld').style.transform || '').includes('scale('));
    check(
      '小地图视口框写入尺寸',
      (q(document, '#cvMinimapViewport').style.width || '').includes('%'),
    );
    demo.zoomBy(1.15);
    check('zoomBy 放大缩放值', demo.getState().canvasView.scale > fitScale);
    check('手动缩放后退出 fitMode', demo.getState().canvasView.fitMode === false);
    click(window, q(document, '[data-action="fit-canvas"]'));
    check(
      '点击适应画布恢复 fitMode',
      demo.getState().canvasView.fitMode === true &&
        Math.abs(demo.getState().canvasView.scale - fitScale) < 0.001,
    );

    click(window, q(document, '.cv-minimap__block[data-minimap-id="pm1"]'));
    check(
      '点击地图节点块打开节点详情',
      q(document, '#cvInspector').hidden === false &&
        (q(document, '#cvInspector .cv-insp__title strong')?.textContent || '') === '规划层',
    );
    click(window, q(document, '[data-action="close-inspector"]'));
    click(window, q(document, '.cv-minimap__block[data-minimap-id="feed"]'));
    check('点击地图面板块不报错', q(document, '#cvInspector').hidden === true);

    click(window, q(document, '[data-action="reset-layout"]'));
    check(
      '重置布局恢复默认坐标',
      demo.getState().layout.pm1.x === 232 && demo.getState().layout.pm1.y === 104,
    );
    check('重置布局后节点回到原位', q(document, '[data-card-id="pm1"]').style.left === '232px');
    check('重置布局后重新适配', demo.getState().canvasView.fitMode === true);
  }

  console.log('\n[7] 改造前对照视图');
  {
    const { window, document } = boot();
    click(window, q(document, '#modeBefore'));
    check('现状槽位显示', q(document, '#legacySlot').hidden === false);
    check('画布入口条清空', q(document, '#entrySlot').innerHTML === '');
    check('画布面板隐藏', q(document, '#canvasPane').hidden === true);
    check('现状诊断面板存在', Boolean(q(document, '[data-testid="legacy-diag"]')));
    check('现状动态面板存在', Boolean(q(document, '[data-testid="legacy-dynamic"]')));
    const diag = q(document, '[data-testid="legacy-diag"]');
    check('现状诊断展开 3 条', qa(diag, '.legacy-row').length === 3);
    check('现状默认展示 2 条动态', qa(document, '.legacy-card').length === 2);
    check(
      '视图切换按钮在现状下禁用',
      q(document, '#appViewChat').disabled === true &&
        q(document, '#appViewCanvas').disabled === true,
    );
    check(
      '模式 Tab aria-selected 正确',
      q(document, '#modeBefore').getAttribute('aria-selected') === 'true' &&
        q(document, '#modeBoard').getAttribute('aria-selected') === 'false',
    );
    check(
      '现状下空间状态为 low（jsdom 回退值）',
      q(document, '#conversationPane').dataset.space === 'low',
    );

    click(window, q(document, '[data-action="toggle-legacy-dyn"]'));
    check('展开后展示全部 12 条动态', qa(document, '.legacy-card').length === 12);
    click(window, q(document, '[data-action="toggle-legacy-dyn"]'));
    check('可收起回 2 条', qa(document, '.legacy-card').length === 2);
    click(window, q(document, '[data-action="toggle-legacy-diag"]'));
    check('现状诊断可折叠', qa(document, '[data-testid="legacy-diag"] .legacy-row').length === 0);
    click(window, q(document, '.legacy-retry'));
    check(
      '现状一键重试同样生效',
      window.__cvDemo.getState().running === true &&
        window.__cvDemo.getState().failures.length === 0,
    );
    check('现状诊断面板随失败清空消失', q(document, '[data-testid="legacy-diag"]') === null);

    click(window, q(document, '#modeBoard'));
    check('切回方案 2 后入口条恢复', Boolean(q(document, '.cv-entry')));
    check('切回方案 2 后视图按钮恢复可用', q(document, '#appViewCanvas').disabled === false);
  }

  console.log('\n[8] 画布交互细节');
  {
    const { window, document } = boot();
    const stage = mockStageGeometry(window, document);
    const map = q(document, '#cvMinimapMap');
    map.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 152,
      bottom: 88,
      width: 152,
      height: 88,
      x: 0,
      y: 0,
      toJSON() {
        return this;
      },
    });
    click(window, q(document, '.cv-entry__open'));
    const demo = window.__cvDemo;
    const st = () => demo.getState();

    check(
      '舞台可聚焦并带快捷键说明',
      stage.getAttribute('tabindex') === '0' &&
        (stage.getAttribute('aria-label') || '').includes('方向键'),
    );
    check(
      '缩放控件带快捷键 title',
      html.includes('title="适应画布（0）"') && html.includes('title="放大（+）"'),
    );

    demo.fitCanvas();
    const fitScale = st().canvasView.scale;
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: '+', bubbles: true }));
    check('快捷键 + 放大画布', st().canvasView.scale > fitScale);
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: '0', bubbles: true }));
    check(
      '快捷键 0 适应画布',
      st().canvasView.fitMode === true && Math.abs(st().canvasView.scale - fitScale) < 0.001,
    );
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: '-', bubbles: true }));
    check('快捷键 - 缩小画布', st().canvasView.scale < fitScale);
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: '0', bubbles: true }));

    stage.focus();
    const panXBefore = st().canvasView.panX;
    stage.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    check(
      '舞台方向键平移画布',
      st().canvasView.panX < panXBefore && st().canvasView.fitMode === false,
    );
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: '0', bubbles: true }));

    const pm1 = q(document, '[data-card-id="pm1"]');
    pm1.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    check(
      '悬停节点高亮关联连线',
      q(document, '#cvEdges').classList.contains('has-hover') &&
        qa(document, '.cv-edge.is-hot').length === 2,
    );
    check('悬停时其余连线被弱化', qa(document, '.cv-edge.is-dim').length === 3);
    pm1.dispatchEvent(
      new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
    );
    check(
      '移出节点恢复全部连线',
      q(document, '#cvEdges').classList.contains('has-hover') === false &&
        qa(document, '.cv-edge.is-hot').length === 0,
    );

    pm1.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    check(
      '双击节点聚焦并打开详情',
      st().canvasView.scale >= 0.98 &&
        q(document, '#cvInspector').hidden === false &&
        (q(document, '#cvInspector .cv-insp__title strong')?.textContent || '') === '规划层',
    );
    check(
      '双击后节点选中并同步 aria-pressed',
      pm1.classList.contains('is-selected') && pm1.getAttribute('aria-pressed') === 'true',
    );
    check(
      '小地图对应块同步选中',
      q(document, '.cv-minimap__block[data-minimap-id="pm1"]')?.classList.contains(
        'is-selected',
      ) === true,
    );
    check('定位节点触发 ping 反馈', pm1.classList.contains('is-ping'));
    click(window, q(document, '#cvInspector [data-action="close-inspector"]'));
    check(
      '关闭详情后移除地图选中',
      q(document, '.cv-minimap__block[data-minimap-id="pm1"]')?.classList.contains(
        'is-selected',
      ) === false,
    );

    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: '0', bubbles: true }));
    const viewBefore = { ...st().canvasView };
    pm1.getBoundingClientRect = () => ({
      left: 200,
      top: 300,
      right: 320,
      bottom: 410,
      width: 120,
      height: 110,
      x: 200,
      y: 300,
      toJSON() {
        return this;
      },
    });
    const feedItem = qa(document, '.cv-feed__item').find((el) => el.dataset.nodeId === 'pm1');
    click(window, feedItem);
    check(
      '动态条目定位：节点可见时不改变缩放/位置',
      st().canvasView.scale === viewBefore.scale &&
        st().canvasView.panX === viewBefore.panX &&
        st().canvasView.panY === viewBefore.panY,
    );
    check(
      '动态条目定位仍打开详情并 ping',
      q(document, '#cvInspector').hidden === false && pm1.classList.contains('is-ping'),
    );
    click(window, q(document, '#cvInspector [data-action="close-inspector"]'));

    click(window, q(document, '#resetDemo'));
    demo.fitCanvas();
    const pm1El = q(document, '[data-card-id="pm1"]');
    const scale = st().canvasView.scale;
    const startClientX = 500;
    const startClientY = 400;
    pm1El.dispatchEvent(
      new window.MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: startClientX,
        clientY: startClientY,
      }),
    );
    const moveX = startClientX + 180 * scale;
    window.dispatchEvent(
      new window.MouseEvent('pointermove', {
        bubbles: true,
        clientX: moveX,
        clientY: startClientY,
      }),
    );
    check(
      '拖拽节点触发吸附对齐',
      st().layout.pm1.x === 416 && st().dragGuides?.x != null,
      JSON.stringify({ layout: st().layout.pm1, guides: st().dragGuides }),
    );
    check('拖拽中显示对齐参考线', qa(document, '.cv-guide').length >= 1);
    check('拖拽中卡片进入 is-dragging', pm1El.classList.contains('is-dragging'));
    window.dispatchEvent(
      new window.MouseEvent('pointerup', { bubbles: true, clientX: moveX, clientY: startClientY }),
    );
    check(
      '松手后清除参考线并保留吸附位置',
      st().dragGuides === null &&
        qa(document, '.cv-guide').length === 0 &&
        st().layout.pm1.x === 416,
    );
    check('拖拽后不误开详情浮层', q(document, '#cvInspector').hidden === true);

    const beforePan = { ...st().canvasView };
    map.dispatchEvent(
      new window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 140, clientY: 80 }),
    );
    check(
      '小地图 pointerdown 平移视口',
      st().canvasView.fitMode === false &&
        (st().canvasView.panX !== beforePan.panX || st().canvasView.panY !== beforePan.panY),
    );
    const midPan = { ...st().canvasView };
    window.dispatchEvent(
      new window.MouseEvent('pointermove', { bubbles: true, clientX: 40, clientY: 20 }),
    );
    check(
      '拖动小地图持续平移视口',
      st().canvasView.panX !== midPan.panX || st().canvasView.panY !== midPan.panY,
    );
    window.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }));
    check('松开小地图结束拖动', map.classList.contains('is-panning') === false);

    document.body.dispatchEvent(
      new window.KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }),
    );
    check('按住空格进入平移准备态', stage.classList.contains('is-space-pan'));
    document.body.dispatchEvent(
      new window.KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }),
    );
    check('松开空格退出平移准备态', stage.classList.contains('is-space-pan') === false);

    demo.openNode('pm1');
    check('空白拖拽前浮层已打开', q(document, '#cvInspector').hidden === false);
    const panBeforeBg = { ...st().canvasView };
    stage.dispatchEvent(
      new window.MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 100,
        clientY: 100,
      }),
    );
    window.dispatchEvent(
      new window.MouseEvent('pointermove', { bubbles: true, clientX: 160, clientY: 130 }),
    );
    window.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }));
    check(
      '拖动空白平移画布并关闭浮层',
      q(document, '#cvInspector').hidden === true && st().canvasView.panX !== panBeforeBg.panX,
    );
  }

  console.log('\n[9] 画布内对话面板');
  {
    const { window, document } = boot();
    click(window, q(document, '.cv-entry__open'));
    const dock = q(document, '#cvChat');
    check(
      '画布视图默认显示对话面板',
      dock.hidden === false && dock.closest('#canvasPane') !== null,
    );
    check(
      '对话面板标题为对话',
      (q(dock, '.cv-chat__title h3')?.textContent || '').includes('对话'),
    );
    check(
      '对话面板带 eyebrow 与层级说明',
      Boolean(q(dock, '.cv-chat__eyebrow')) &&
        (q(dock, '.cv-chat__sub')?.textContent || '').includes('接待层'),
    );
    check('对话面板初始复用 3 条消息', qa(document, '#cvChatMessageList .msg').length === 3);
    check('面板展开时 HUD「显示对话」按钮隐藏', q(document, '#cvChatToggle').hidden === true);

    const input = q(document, '#cvChatInput');
    input.value = '在画布里补一句：优先首页首屏';
    input.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    check('画布内 Enter 发送消息', window.__cvDemo.getState().messages.length === 4);
    check('画布内消息列表更新为 4 条', qa(document, '#cvChatMessageList .msg').length === 4);
    check('对话视图消息列表同步为 4 条', qa(document, '#messageList .msg').length === 4);
    check('画布内输入框已清空', input.value === '');
    check(
      '新消息内容在画布内可见',
      (q(document, '#cvChatMessageList')?.textContent || '').includes('优先首页首屏'),
    );
    check(
      '画布内发送的消息同步到接待层节点卡片',
      qa(document, '[data-card-id="reception"] .cv-msg[data-role="user"]').length === 1 &&
        (q(document, '[data-card-id="reception"] .cv-node__messages')?.textContent || '').includes(
          '优先首页首屏',
        ),
    );

    input.value = '<img src=x onerror="window.__xss2=1">';
    click(window, q(document, '#cvChatSend'));
    check(
      '画布内输入按纯文本转义',
      q(document, '#cvChatMessageList img') === null && q(document, '#messageList img') === null,
    );
    check(
      '转义后的画布内文本仍可读',
      (q(document, '#cvChatMessageList')?.textContent || '').includes('<img src=x'),
    );
    check('未执行画布内注入脚本', window.__xss2 === undefined);
    check(
      '层级消息同样按纯文本转义',
      q(document, '#cvCardsHost img') === null &&
        (q(document, '[data-card-id="reception"] .cv-node__messages')?.textContent || '').includes(
          '<img src=x',
        ),
    );
    check(
      '接待层消息计数随发送更新',
      (q(document, '[data-card-id="reception"] .cv-node__foot')?.textContent || '').includes(
        '4 消息',
      ),
    );

    click(window, q(dock, '[data-action="close-chat-dock"]'));
    check('点击收起按钮隐藏对话面板', dock.hidden === true);
    check('收起后 HUD 显示「显示对话」按钮', q(document, '#cvChatToggle').hidden === false);
    click(window, q(document, '#cvChatToggle'));
    check(
      '点击「显示对话」重新打开面板',
      dock.hidden === false && q(document, '#cvChatToggle').hidden === true,
    );

    window.__cvDemo.setChatDock(false);
    check(
      'API 收起对话面板同步状态',
      window.__cvDemo.getState().chatDockOpen === false && dock.hidden === true,
    );
    window.__cvDemo.setChatDock(true);
    check(
      'API 展开对话面板同步状态',
      dock.hidden === false && q(document, '#cvChatToggle').hidden === true,
    );

    click(window, q(document, '#chatTab'));
    check('切回对话视图时画布内对话面板随画布隐藏', dock.hidden === true);
    click(window, q(document, '#canvasTab'));
    check('再次进入画布时保留对话面板展开状态', dock.hidden === false);
    check(
      '画布内消息与对话视图保持同步',
      qa(document, '#cvChatMessageList .msg').length === qa(document, '#messageList .msg').length,
    );

    click(window, q(dock, '[data-action="close-chat-dock"]'));
    click(window, q(document, '#resetDemo'));
    check(
      '重置演示后对话面板恢复默认展开',
      dock.hidden === false && window.__cvDemo.getState().chatDockOpen === true,
    );
  }

  {
    const { window, document } = boot(1100);
    click(window, q(document, '.cv-entry__open'));
    check(
      '窄屏进入画布默认收起对话面板，避免挤压画布',
      window.__cvDemo.getState().chatDockOpen === false &&
        q(document, '#cvChat').hidden === true &&
        q(document, '#cvChatToggle').hidden === false,
    );
    click(window, q(document, '#cvChatToggle'));
    check(
      '窄屏可通过 HUD「显示对话」以浮层方式打开对话',
      q(document, '#cvChat').hidden === false && q(document, '#cvChatToggle').hidden === true,
    );
  }

  console.log('\n[10] 顶栏标签 / 主题 / 输入');
  {
    const { window, document } = boot();
    click(window, q(document, '#canvasTab'));
    check('顶栏画布标签打开画布', q(document, '#canvasPane').hidden === false);
    click(window, q(document, '#chatTab'));
    check(
      '顶栏会话标签回到对话',
      q(document, '#conversationPane').hidden === false &&
        q(document, '#canvasPane').hidden === true,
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
    check('Enter 发送消息', qa(document, '#messageList .msg--user').length === 2);
    check(
      '对话视图发送的消息同步到画布内对话列表',
      qa(document, '#cvChatMessageList .msg--user').length === 2,
    );
    check('输入框已清空', input.value === '');
    input.value = '<img src=x onerror="window.__xss=1">';
    click(window, q(document, '#sendBtn'));
    check(
      '用户输入按纯文本转义',
      q(document, '#messageList img') === null && q(document, '#cvChatMessageList img') === null,
    );
    check(
      '转义后的文本仍可读',
      (q(document, '#messageList')?.textContent || '').includes('<img src=x'),
    );
    check('未执行注入脚本', window.__xss === undefined);
  }

  console.log('\n[11] 结构 / 样式 / 可访问性');
  {
    const { window, document } = boot();
    click(window, q(document, '.cv-entry__open'));
    check(
      '无外部资源引用（离线可开）',
      !/https?:\/\//.test(html) && !/@import|url\(['"]?https?:/.test(css),
    );
    check(
      '包含 Home 风格点阵画布',
      css.includes('.cv-dots') && css.includes('radial-gradient') && css.includes('--cv-pan-x'),
    );
    check(
      '包含 Home 风格彩色 tone 体系',
      css.includes('.cv-tone-coral') && css.includes('.cv-tone-lilac') && css.includes('--tone-bg'),
    );
    check(
      '包含可拖拽节点样式',
      css.includes('.cv-node.is-dragging') && css.includes('cursor: grab'),
    );
    check(
      '包含画布地图与视口框样式',
      css.includes('.cv-minimap__map') && css.includes('.cv-minimap__viewport'),
    );
    check('包含缩放控件与节点浮层样式', css.includes('.cv-zoom') && css.includes('.cv-inspector'));
    check(
      '包含画布内对话面板样式',
      css.includes('.cv-chat') && css.includes('.cv-chat__composer') && css.includes('.cv-hud-btn'),
    );
    check(
      '窄屏下画布内对话面板浮层化',
      /@media \(max-width: 1280px\)[\s\S]*?\.cv-chat\s*\{[\s\S]*?position: absolute[\s\S]*?top: 0/.test(
        css,
      ),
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
      '主题包含 Nebula 浅色与深色两套 token',
      css.includes("html[data-mode='light']") && css.includes("html[data-mode='dark']"),
    );
    check(
      '移动端 Inspector 变为底部面板',
      /@media \(max-width: 860px\)[\s\S]*?\.cv-inspector\s*\{[\s\S]*?bottom: 64px/.test(css),
    );
    check(
      '移动端隐藏画布地图避免遮挡',
      /@media \(max-width: 640px\)[\s\S]*?\.cv-minimap\s*\{[\s\S]*?display: none/.test(css),
    );
    check(
      '隐藏视图使用 hidden 属性',
      html.includes('id="canvasPane" hidden') && q(document, '#cvInspector').hidden === true,
    );
    check(
      '画布舞台带无障碍标签',
      (q(document, '#cvStage')?.getAttribute('aria-label') || '').includes('工作流画布'),
    );
    check(
      '小地图带无障碍标签',
      q(document, '#cvMinimap')?.getAttribute('aria-label') === '画布地图',
    );
    check(
      '入口条使用 section + aria-label',
      q(document, '.cv-entry')?.getAttribute('aria-label') === '工作流画布入口',
    );
    check(
      '节点卡片使用 role=button 与可读 aria-label',
      q(document, '[data-card-id="pm1"]')?.getAttribute('role') === 'button' &&
        (q(document, '[data-card-id="pm1"]')?.getAttribute('aria-label') || '').includes('规划层'),
    );
    check(
      '包含悬停连线高亮与对齐参考线样式',
      css.includes('.cv-edges.has-hover') &&
        css.includes('.cv-edge.is-hot') &&
        css.includes('.cv-guide'),
    );
    check(
      '包含拖拽吸附、ping 与空格平移样式',
      css.includes('.cv-node.is-ping') &&
        css.includes('.cv-stage.is-space-pan') &&
        css.includes('.cv-minimap__map.is-panning'),
    );
    check(
      '包含节点拖拽手柄与地图选中态样式',
      css.includes('.cv-node__grip') && css.includes('.cv-minimap__block.is-selected'),
    );
    check(
      '包含层级消息预览与空态样式',
      css.includes('.cv-node__messages') &&
        css.includes('.cv-node__empty-msg') &&
        css.includes('.cv-msg__tag'),
    );
    check(
      '包含节点详情层级消息线程样式',
      css.includes('.cv-insp__thread') && css.includes('.cv-insp__msg'),
    );
    check(
      '包含每层诊断区与执行明细区样式',
      css.includes('.cv-node__diag') &&
        css.includes('.cv-node__details') &&
        css.includes('.cv-detail-row'),
    );
    check(
      '全局团队动态面板为两列网格布局',
      css.includes('.cv-feed__list--global') && css.includes('grid-template-columns'),
    );
  }

  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  if (fail > 0) process.exitCode = 1;
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
