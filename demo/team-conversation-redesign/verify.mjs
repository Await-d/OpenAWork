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

const q = (root, selector) => root.querySelector(selector);
const qa = (root, selector) => [...root.querySelectorAll(selector)];
const click = (window, element) => {
  if (!element) throw new Error('click target is missing');
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
};
const key = (window, target, keyName, extra = {}) =>
  target.dispatchEvent(
    new window.KeyboardEvent('keydown', {
      key: keyName,
      bubbles: true,
      cancelable: true,
      ...extra,
    }),
  );

/* ── 结构 / 默认方案 ─────────────────────────────────────── */
console.log('\n[结构 · 默认主线聚焦]');
{
  const { window, document, dom } = boot();
  check('渲染 4 个方案 tab', qa(document, '.mode-tab').length === 4);
  check(
    '默认选中主线聚焦',
    q(document, '.mode-tab[aria-selected="true"]')?.dataset.mode === 'focus',
  );
  check(
    '应用壳层包含 app-layout 与侧栏',
    Boolean(q(document, '.app-layout .sidebar') && q(document, '.app-layout .workspace')),
  );
  check(
    '主线聚焦结构完整',
    Boolean(
      q(document, '.mode-focus .focus-grid') &&
      q(document, '.focus-side') &&
      q(document, '.focus-overview'),
    ),
  );
  check(
    '主线聚焦渲染 8 条消息',
    qa(document, '.mode-focus .message').length === 8,
    String(qa(document, '.mode-focus .message').length),
  );
  check('团队动态渲染 4 个角色行', qa(document, '.focus-side .team-row').length === 4);
  check('按钮均有 type 属性', qa(document, 'button:not([type])').length === 0);
  check(
    '文档内无重复 id',
    (() => {
      const ids = qa(document, '[id]').map((el) => el.id);
      return new Set(ids).size === ids.length;
    })(),
  );
  dom.window.close();
}

/* ── 主线聚焦交互 ────────────────────────────────────────── */
console.log('\n[主线聚焦 · 交互]');
{
  const { window, document, dom } = boot();
  click(window, q(document, '[data-action="toggle-focus-side"]'));
  check('专注模式切换为 is-zen', q(document, '.mode-focus').classList.contains('is-zen'));
  check(
    '按钮文案变为显示动态',
    q(document, '[data-action="toggle-focus-side"]').textContent.includes('显示动态'),
  );
  click(window, q(document, '[data-action="toggle-focus-side"]'));
  check('再次点击恢复团队动态', !q(document, '.mode-focus').classList.contains('is-zen'));

  click(window, q(document, '.team-row[data-role="su"]'));
  check('点击角色行打开抽屉', Boolean(q(document, '.drawer-overlay .drawer[role="dialog"]')));
  check('抽屉标题为苏澄', q(document, '.drawer-head h3')?.textContent === '苏澄');
  check(
    '抽屉展示当前任务与发言',
    Boolean(
      q(document, '.drawer .context-card.is-current') &&
      qa(document, '.drawer .drawer-msg').length >= 2,
    ),
  );
  key(window, document, 'Escape');
  check('Esc 关闭抽屉', !q(document, '.drawer-overlay'));

  click(window, q(document, '[data-action="open-team"]'));
  check('窄屏团队动态按钮打开团队抽屉', q(document, '.drawer-head h3')?.textContent === '团队动态');
  click(window, q(document, '.drawer [data-action="close-drawer"]'));
  check('关闭按钮收起抽屉', !q(document, '.drawer-overlay'));

  click(window, q(document, '.mode-focus [data-jump-mode="roles"]'));
  check('点击方向 A/B/C 可跳转到角色工作台', q(document, '#app').dataset.mode === 'roles');
  dom.window.close();
}

/* ── 角色工作台 ──────────────────────────────────────────── */
console.log('\n[角色工作台 · 角色切换与定向发言]');
{
  const { window, document, dom } = boot();
  click(window, q(document, '.mode-tab[data-mode="roles"]'));
  check(
    '切换到角色工作台',
    q(document, '#app').dataset.mode === 'roles' && Boolean(q(document, '.mode-roles')),
  );
  check('角色导航共 5 项（全部 + 4 角色）', qa(document, '.role-tab').length === 5);
  check('默认展示全部成员', q(document, '.role-head-name')?.textContent === '全部成员');

  click(window, q(document, '[data-role-filter="su"]'));
  check('选择苏澄后标题同步', q(document, '.role-head-name')?.textContent === '苏澄');
  check(
    '角色对话仅保留相关消息',
    qa(document, '.role-main .message').length === 2,
    String(qa(document, '.role-main .message').length),
  );
  check(
    '上下文显示当前任务与交接',
    q(document, '.context-pane')?.textContent.includes('整理三种视图的视觉层级') &&
      q(document, '.context-pane')?.textContent.includes('交接给 陈默'),
  );
  check(
    '输入框提示发送给苏澄',
    q(document, '.composer textarea')?.getAttribute('placeholder')?.includes('苏澄'),
  );

  const input = q(document, '.composer textarea');
  input.value = '请同步视觉规范';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  q(document, '[data-composer]').dispatchEvent(
    new window.Event('submit', { bubbles: true, cancelable: true }),
  );
  check(
    '定向发言追加到当前角色对话',
    qa(document, '.role-main .message').length === 3,
    String(qa(document, '.role-main .message').length),
  );
  check(
    '新消息标记发送对象',
    qa(document, '.role-main .message-role').some((el) => el.textContent.includes('苏澄')),
  );
  check('发送后 toast 提示', q(document, '#toast')?.textContent.includes('已发送给 苏澄'));
  check('发送后清空草稿', q(document, '.composer textarea')?.value === '');

  click(window, q(document, '.context-pane [data-action="handoff"]'));
  check('交接按钮给出原型反馈', q(document, '#toast')?.textContent.includes('已记录交接'));

  click(window, q(document, '.context-pane [data-action="open-role"]'));
  check('角色上下文可打开角色抽屉', Boolean(q(document, '.drawer-overlay')));
  check(
    '抽屉里定向消息保留真实作者',
    qa(document, '.drawer-msg-meta strong').some((el) => el.textContent.includes('林夏 → 苏澄')),
  );
  click(window, q(document, '.drawer [data-action="close-drawer"]'));

  click(window, q(document, '[data-role-filter="all"]'));
  check(
    '切回全部成员显示 9 条消息',
    qa(document, '.role-main .message').length === 9,
    String(qa(document, '.role-main .message').length),
  );
  dom.window.close();
}

/* ── 任务脉络 ────────────────────────────────────────────── */
console.log('\n[任务脉络 · 阶段切换与推进]');
{
  const { window, document, dom } = boot();
  click(window, q(document, '.mode-tab[data-mode="flow"]'));
  check('切换到任务脉络', Boolean(q(document, '.mode-flow')));
  check('阶段轨道渲染 4 个阶段', qa(document, '.phase-node').length === 4);
  check(
    '默认选中设计提案',
    q(document, '.phase-node.is-selected .phase-name')?.textContent === '设计提案',
  );
  check(
    '设计提案阶段显示 3 条消息',
    qa(document, '.flow-main .message').length === 3,
    String(qa(document, '.flow-main .message').length),
  );
  check(
    '设计提案显示待确认交接',
    q(document, '.flow-main .handoff.is-pending')?.textContent.includes('苏澄 → 陈默'),
  );

  click(window, q(document, '.phase-node[data-phase="diagnose"]'));
  check('切换诊断现状阶段', q(document, '.phase-banner-title')?.textContent === '诊断现状');
  check('诊断现状阶段显示 2 条消息', qa(document, '.flow-main .message').length === 2);
  check(
    '诊断阶段显示已完成交接',
    q(document, '.flow-main .handoff:not(.is-pending)')?.textContent.includes('周屿 → 苏澄'),
  );

  click(window, q(document, '.flow-filter[data-phase="all"]'));
  check('全部阶段显示 8 条消息', qa(document, '.flow-main .message').length === 8);
  check('全部阶段按阶段分组', qa(document, '.phase-divider').length === 4);
  check(
    '全部阶段提示跨层排序口径',
    q(document, '.flow-note')?.textContent.includes('不代表真实因果'),
  );

  click(window, q(document, '.phase-node[data-phase="design"]'));
  click(window, q(document, '.flow-detail [data-action="advance-phase"]'));
  check(
    '推进阶段后 active 切到实现与验收',
    q(document, '.phase-node.is-active .phase-name')?.textContent === '实现与验收',
  );
  check('推进后自动选中新阶段', q(document, '.phase-banner-title')?.textContent === '实现与验收');
  check('推进反馈 toast', q(document, '#toast')?.textContent.includes('已推进到「实现与验收」'));

  click(window, q(document, '[data-action="open-phase"]'));
  check('阶段详情抽屉打开', q(document, '.drawer-head h3')?.textContent === '阶段详情');

  click(window, q(document, '.mode-tab[data-mode="focus"]'));
  check(
    '推进阶段后主线聚焦同步当前焦点',
    q(document, '.focus-overview-title')?.textContent.includes('进入视图层实现与验收'),
  );
  check('推进阶段后进行中提示切换为陈默', q(document, '.typing-row')?.textContent.includes('陈默'));
  dom.window.close();
}

/* ── 现状对照 ────────────────────────────────────────────── */
console.log('\n[现状对照 · 角色窗口墙]');
{
  const { window, document, dom } = boot();
  click(window, q(document, '.mode-tab[data-mode="baseline"]'));
  check('切换到现状对照', Boolean(q(document, '.baseline-grid') && q(document, '.baseline-wall')));
  check('窗口墙渲染 4 张角色卡', qa(document, '.baseline-wall .role-card').length === 4);
  check(
    '默认展开苏澄卡片',
    qa(document, '.baseline-wall .role-card.is-expanded').length === 1 &&
      q(document, '.baseline-wall .role-card.is-expanded')?.dataset.cardRole === 'su',
  );

  click(window, q(document, '.baseline-wall [data-action="toggle-card"][data-role="su"]'));
  check('收起卡片后无展开态', qa(document, '.baseline-wall .role-card.is-expanded').length === 0);
  click(window, q(document, '.baseline-wall [data-action="toggle-all-cards"]'));
  check(
    '全部展开后 4 张卡片均展开',
    qa(document, '.baseline-wall .role-card.is-expanded').length === 4,
  );
  click(window, q(document, '.baseline-wall .role-card [data-action="open-role"]'));
  check('卡片完整会话入口打开角色抽屉', q(document, '.drawer-head h3')?.textContent === '林夏');
  click(window, q(document, '.drawer-overlay'));
  check('点击遮罩关闭抽屉', !q(document, '.drawer-overlay'));

  click(window, q(document, '[data-action="open-wall"]'));
  check(
    '窄屏角色墙按钮打开窗口墙抽屉',
    q(document, '.drawer-head h3')?.textContent === '角色窗口墙' &&
      qa(document, '.drawer .role-card').length === 4,
  );
  dom.window.close();
}

/* ── 预览宽度 / 键盘 / 安全 ───────────────────────────────── */
console.log('\n[通用交互 · 响应式预览与安全]');
{
  const { window, document, dom } = boot();
  click(window, q(document, '.viewport-btn[data-viewport="compact"]'));
  check(
    '切换紧凑预览',
    q(document, '#stage').dataset.viewport === 'compact' &&
      q(document, '.viewport-btn[data-viewport="compact"]').getAttribute('aria-pressed') === 'true',
  );
  click(window, q(document, '.viewport-btn[data-viewport="mobile"]'));
  check('切换手机预览', q(document, '#stage').dataset.viewport === 'mobile');
  click(window, q(document, '.viewport-btn[data-viewport="fill"]'));
  check('恢复自适应预览', q(document, '#stage').dataset.viewport === 'fill');

  const focusTab = q(document, '.mode-tab[data-mode="focus"]');
  focusTab.focus();
  key(window, focusTab, 'ArrowRight');
  check('方向键切换方案', q(document, '#app').dataset.mode === 'roles');

  click(window, q(document, '.mode-tab[data-mode="focus"]'));
  const emptyInput = q(document, '.composer textarea');
  emptyInput.value = '   ';
  emptyInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  q(document, '[data-composer]').dispatchEvent(
    new window.Event('submit', { bubbles: true, cancelable: true }),
  );
  check(
    '空消息不追加并提示',
    qa(document, '.mode-focus .message').length === 8 &&
      q(document, '#toast').textContent.includes('先输入一条消息'),
  );

  const input = q(document, '.composer textarea');
  input.value = '<img src=x onerror=alert(1)>';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  q(document, '[data-composer]').dispatchEvent(
    new window.Event('submit', { bubbles: true, cancelable: true }),
  );
  check(
    '用户输入按文本转义，不注入 HTML',
    !q(document, '.mode-focus .message img') &&
      qa(document, '.mode-focus .message-text').some((el) => el.textContent.includes('<img src=x')),
  );

  check(
    'CSS 使用 app-layout 承接壳层容器查询',
    css.includes('@container app') && css.includes('.app-layout {'),
  );
  check(
    'CSS 包含响应式断点与 reduced-motion',
    css.includes('@container workspace') && css.includes('prefers-reduced-motion'),
  );
  const openBraces = (css.match(/\{/g) || []).length;
  const closeBraces = (css.match(/\}/g) || []).length;
  check('CSS 花括号配对', openBraces === closeBraces, openBraces + ' / ' + closeBraces);
  dom.window.close();
}

console.log('\n[嵌入模式 · Showcase iframe]');
{
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/demo/team-conversation-redesign/index.html?embed=1&mode=roles',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  window.eval(appJs);
  check('嵌入模式添加 is-embed', document.documentElement.classList.contains('is-embed'));
  check('从 query 读取初始方案', q(document, '#app').dataset.mode === 'roles');
  window.dispatchEvent(
    new window.MessageEvent('message', {
      data: { type: 'openawork-team-demo:set-mode', mode: 'flow' },
    }),
  );
  check('postMessage 驱动方案切换', q(document, '#app').dataset.mode === 'flow');
  dom.window.close();
}

console.log('\n' + '─'.repeat(48));
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail > 0) process.exitCode = 1;
