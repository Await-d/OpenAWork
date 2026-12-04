/**
 * 四方案 demo 的结构 + 交互验证。
 *
 * 为什么需要它：demo 里的交互（sheet 开合、工作区钻取、折叠、会话选中）
 * 全部由 app.js 现场生成 DOM，静态看 HTML 什么也看不出来。没有浏览器
 * 可用时（CI / 纯终端），jsdom 是唯一能证明「点得动」的手段。
 *
 * 运行：node demo/mobile-session-switcher/verify.mjs
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// bun 的隔离安装不往根 node_modules 建顶层链接，jsdom 只在 apps/web 下可见。
// 用 createRequire 从那个 workspace 解析，脚本因此不依赖运行目录。
const requireFromWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { JSDOM } = requireFromWeb('jsdom');

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, 'index.html'), 'utf8');
const appJs = readFileSync(join(here, 'app.js'), 'utf8');

const dom = new JSDOM(html, { runScripts: 'dangerously' });
const { window } = dom;
const { document } = window;

window.eval(appJs);

let pass = 0;
let fail = 0;

function check(name, condition, detail) {
  if (condition) {
    pass += 1;
    console.log('  \u2713 ' + name);
  } else {
    fail += 1;
    console.log('  \u2717 ' + name + (detail ? ' \u2014 ' + detail : ''));
  }
}

function click(element) {
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
}

function phone(plan) {
  return document.querySelector('.phone[data-plan="' + plan + '"]');
}

function layerOpen(plan) {
  return phone(plan).querySelector('.layer').dataset.open === 'true';
}

function panel(plan) {
  return phone(plan).querySelector('.layer__panel');
}

function navLabels(plan) {
  return [...phone(plan).querySelectorAll('.bottomnav .navitem')].map((item) =>
    item.textContent.trim(),
  );
}

/* ── 结构 ─────────────────────────────────────────────────── */
console.log('\n[结构]');
for (const plan of ['a', 'b', 'c', 'd']) {
  const root = phone(plan);
  check(
    '方案 ' + plan + ' 渲染出手机外壳',
    Boolean(root && root.querySelector('.screen') && root.querySelector('.titlebar')),
  );
  check('方案 ' + plan + ' 弹层默认关闭', layerOpen(plan) === false);
}

check(
  'A 底部有 5 个 tab 且首项是「会话」',
  navLabels('a').length === 5 && navLabels('a')[0] === '会话',
  navLabels('a').join(' / '),
);
for (const plan of ['b', 'c', 'd']) {
  check(
    plan + ' 底部保持 4 个 tab（无「会话」）',
    navLabels(plan).length === 4 && !navLabels(plan).includes('会话'),
    navLabels(plan).join(' / '),
  );
}

check(
  'B 的项目名是可点按钮',
  Boolean(phone('b').querySelector('.tb-project--interactive[data-act="open"]')),
);
check('C 标题栏有 ☰ 入口', Boolean(phone('c').querySelector('.tb-btn[data-act="open"]')));
check('D 有常驻工作区胶囊条', phone('d').querySelectorAll('.wsbar .wschip').length === 4);
check(
  'D 的胶囊条不在其他方案出现',
  ['a', 'b', 'c'].every((plan) => !phone(plan).querySelector('.wsbar')),
);

/* ── 方案 A ───────────────────────────────────────────────── */
console.log('\n[方案 A · 底部「会话」tab]');
const navSessions = phone('a').querySelector('.navitem[data-nav="sessions"]');
click(navSessions);
check('点「会话」打开 sheet', layerOpen('a'));
check('sheet 按工作区分组（4 组）', panel('a').querySelectorAll('.group-label').length === 4);
check('sheet 列出全部 10 条会话', panel('a').querySelectorAll('.sess').length === 10);
check('「会话」tab 进入高亮态', navSessions.classList.contains('is-active'));

const chipW2 = panel('a').querySelector('.wschip[data-chip="w2"]');
click(chipW2);
check('点工作区 chip 后只剩该组 3 条', panel('a').querySelectorAll('.sess').length === 3);
// paint() 会重建 panel 内部，点击后必须重新查询节点，不能复用 chipW2。
check(
  'chip 高亮切到 gateway-api',
  panel('a').querySelector('.wschip[data-chip="w2"]').classList.contains('is-active'),
);

const target = panel('a').querySelector('.sess[data-session="s5"]');
click(target);
check('点会话后 sheet 关闭', layerOpen('a') === false);
check(
  '标题栏激活标签跟着切换',
  phone('a').querySelector('.tab.is-active em').textContent === 'SSE 回退重试预算',
  phone('a').querySelector('.tab.is-active em').textContent,
);
check('「会话」tab 取消高亮', !navSessions.classList.contains('is-active'));

/* ── 方案 B ───────────────────────────────────────────────── */
console.log('\n[方案 B · 标题栏钻取]');
click(phone('b').querySelector('.tb-project--interactive'));
check('点项目名打开面板', layerOpen('b'));
check('一级页是 4 个工作区', panel('b').querySelectorAll('.ws-row').length === 4);
check('一级页标题是「工作区」', panel('b').querySelector('h3').textContent === '工作区');

click(panel('b').querySelector('.ws-row[data-ws="w3"]'));
check('点工作区进入二级页', panel('b').querySelector('.drill__back') !== null);
check('二级页标题是该工作区名', panel('b').querySelector('h3').textContent === 'design-system');
check('二级页只列该工作区 2 条', panel('b').querySelectorAll('.sess').length === 2);

click(panel('b').querySelector('.drill__back'));
check('返回回到工作区列表', panel('b').querySelectorAll('.ws-row').length === 4);

click(panel('b').querySelector('[data-act="all-sessions"]'));
check('「全部会话」进入 10 条列表', panel('b').querySelectorAll('.sess').length === 10);

/* ── 方案 C ───────────────────────────────────────────────── */
console.log('\n[方案 C · 全屏抽屉]');
click(phone('c').querySelector('.tb-btn[data-act="open"]'));
check('点 ☰ 打开抽屉', layerOpen('c'));
check('抽屉是 drawer 形态', phone('c').querySelector('.layer--drawer') !== null);
check('抽屉列出 10 条会话', panel('c').querySelectorAll('.sess').length === 10);
check('顶部让出刘海安全区', panel('c').querySelector('.panel-safe') !== null);

click(panel('c').querySelector('.group-label[data-group="w1"]'));
check(
  '折叠工作区分组后少 4 条',
  panel('c').querySelectorAll('.sess').length === 6,
  String(panel('c').querySelectorAll('.sess').length),
);
click(panel('c').querySelector('.group-label[data-group="w1"]'));
check('再点展开恢复 10 条', panel('c').querySelectorAll('.sess').length === 10);

click(panel('c').querySelector('.sess[data-session="s8"]'));
check('选会话后抽屉关闭', layerOpen('c') === false);
check(
  'C 的标题栏同步',
  phone('c').querySelector('.tab.is-active em').textContent === '断点常量收敛',
);

/* ── 方案 D ───────────────────────────────────────────────── */
console.log('\n[方案 D · 工作区胶囊条]');
const chipW4 = phone('d').querySelector('.wsbar .wschip[data-chip="w4"]');
click(chipW4);
check('点胶囊打开 sheet', layerOpen('d'));
check('sheet 标题是未绑定工作区', panel('d').querySelector('h3').textContent === '未绑定工作区');
check('sheet 只有该工作区 1 条', panel('d').querySelectorAll('.sess').length === 1);
check('被点的胶囊高亮', chipW4.classList.contains('is-active'));

click(panel('d').querySelector('[data-act="close"]'));
check('关闭按钮收起 sheet', layerOpen('d') === false);

/* ── 汇总 ─────────────────────────────────────────────────── */
console.log('\n' + '\u2500'.repeat(46));
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail > 0) {
  process.exitCode = 1;
}
