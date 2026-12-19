import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const requireFromWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { JSDOM } = requireFromWeb('jsdom');

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, 'index.html'), 'utf8');
const appJs = readFileSync(join(here, 'app.js'), 'utf8');
const demoJs = readFileSync(join(here, '../team-conversation-redesign/app.js'), 'utf8');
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

function boot({ withScrollStub = false } = {}) {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/demo/team-conversation-showcase/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  let scrolled = false;
  if (withScrollStub) {
    window.Element.prototype.scrollIntoView = () => {
      scrolled = true;
    };
  }
  // 按 index.html 的实际 defer 顺序执行：原型脚本在前，展示页脚本在后。
  window.eval(demoJs);
  window.eval(appJs);
  return { dom, window, document: window.document, scrolled: () => scrolled };
}

const q = (root, selector) => root.querySelector(selector);
const qa = (root, selector) => [...root.querySelectorAll(selector)];
const click = (window, element) => {
  if (!element) throw new Error('click target is missing');
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
};
const key = (window, target, keyName) =>
  target.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true }),
  );

/* ── 结构 ────────────────────────────────────────────────── */
console.log('\n[Showcase · 结构]');
{
  const { document, dom } = boot();
  check('渲染 4 张方案卡', qa(document, '.direction-card').length === 4);
  check('渲染 4 个 Dock 按钮', qa(document, '.dock-btn').length === 4);
  check('渲染 4 个索引项', qa(document, '.board-item').length === 4);
  check(
    '实时预览为内联应用（非 iframe）',
    Boolean(q(document, '.browser-body > #app.app-shell')) && !q(document, 'iframe'),
  );
  check(
    '内联应用已完成渲染',
    Boolean(q(document, '#app .app-layout .sidebar') && q(document, '#app .workspace')),
  );
  check(
    '原型脚本与样式在展示页中可达',
    existsSync(join(here, '../team-conversation-redesign/app.js')) &&
      existsSync(join(here, '../team-conversation-redesign/styles.css')),
  );
  check(
    '样式加载顺序：原型 token 在前，展示页皮肤在后',
    html.indexOf('../team-conversation-redesign/styles.css') < html.indexOf('./styles.css'),
  );
  check(
    '脚本顺序：原型 app 在前，展示页 app 在后',
    html.indexOf('../team-conversation-redesign/app.js') < html.indexOf('./app.js'),
  );
  check('toast 容器存在', Boolean(q(document, '#toast.toast')));
  check('按钮均带 type 属性', qa(document, 'button:not([type])').length === 0);
  check(
    '文档内无重复 id',
    (() => {
      const ids = qa(document, '[id]').map((el) => el.id);
      return new Set(ids).size === ids.length;
    })(),
  );
  check(
    '外链带 target/rel 安全属性',
    qa(document, 'a[target="_blank"]').every((a) =>
      (a.getAttribute('rel') || '').includes('noopener'),
    ),
  );
  check('包含外部参考链接', qa(document, '.note-card a').length >= 4);
  dom.window.close();
}

/* ── 方案切换 / 内联应用联动 ─────────────────────────────── */
console.log('\n[Showcase · 方案切换]');
{
  const { window, document, dom, scrolled } = boot({ withScrollStub: true });
  check(
    '初始高亮主线聚焦',
    q(document, '.dock-btn[data-hero-mode="focus"]')?.classList.contains('is-active'),
  );
  check('内联应用初始为 focus', q(document, '#app')?.dataset.mode === 'focus');
  check('初始 caption 正确', q(document, '#current-scheme-name')?.textContent === 'A · 主线聚焦');

  click(window, q(document, '.dock-btn[data-hero-mode="roles"]'));
  check(
    '点击 Dock 切换角色工作台',
    q(document, '#current-scheme-name')?.textContent === 'B · 角色工作台',
  );
  check(
    '内联应用同步为 roles',
    q(document, '#app')?.dataset.mode === 'roles' && Boolean(q(document, '#app .mode-roles')),
  );
  check(
    'Dock aria-selected 同步',
    q(document, '.dock-btn[data-hero-mode="roles"]')?.getAttribute('aria-selected') === 'true' &&
      q(document, '.dock-btn[data-hero-mode="focus"]')?.getAttribute('aria-selected') === 'false',
  );
  check(
    '索引项与方案卡同步高亮',
    q(document, '.board-item[data-hero-mode="roles"]')?.classList.contains('is-active') &&
      q(document, '.direction-card[data-hero-mode="roles"]')?.classList.contains('is-active'),
  );

  click(window, q(document, '#app [data-role-filter="su"]'));
  check('内联应用角色切换保持可用', q(document, '#app .role-head-name')?.textContent === '苏澄');

  click(window, q(document, '.direction-card[data-hero-mode="flow"]'));
  check(
    '点击方案卡切换任务脉络',
    q(document, '#current-scheme-name')?.textContent === 'C · 任务脉络',
  );
  check('内联应用同步为 flow', q(document, '#app')?.dataset.mode === 'flow');
  check('点击方案卡触发滚动到实时预览', scrolled());

  click(window, q(document, '.board-item[data-hero-mode="baseline"]'));
  check(
    '点击索引项切换现状对照',
    q(document, '#current-scheme-name')?.textContent === '00 · 现状对照' &&
      q(document, '#app')?.dataset.mode === 'baseline',
  );

  const baselineDock = q(document, '.dock-btn[data-hero-mode="baseline"]');
  baselineDock.focus();
  key(window, baselineDock, 'ArrowRight');
  check('方向键切换相邻方案', q(document, '#current-scheme-name')?.textContent === 'A · 主线聚焦');
  check('方向键焦点跟随新按钮', document.activeElement?.dataset?.heroMode === 'focus');
  dom.window.close();
}

/* ── CSS / 响应式 / 可访问性 ─────────────────────────────── */
console.log('\n[Showcase · 样式与可访问性]');
{
  const openBraces = (css.match(/\{/g) || []).length;
  const closeBraces = (css.match(/\}/g) || []).length;
  check('CSS 花括号配对', openBraces === closeBraces, openBraces + ' / ' + closeBraces);
  check(
    '包含响应式断点',
    css.includes('@media (max-width: 960px)') && css.includes('@media (max-width: 760px)'),
  );
  check('包含 reduced-motion 降级', css.includes('prefers-reduced-motion: reduce'));
  check('包含内联应用尺寸覆盖', css.includes('.browser-body > .app-shell'));
  check(
    '入场可见性不依赖 JS（无 has-js 隐藏）',
    !css.includes('.has-js .reveal') && css.includes('@keyframes reveal-up'),
  );
  check('包含微缩 UI 样式', css.includes('.mini-app') && css.includes('.direction-card'));
  check(
    'tablist 中均声明 role=tab',
    qa(new JSDOM(html).window.document, '.dock-btn').every((b) => b.getAttribute('role') === 'tab'),
  );
}
console.log('\n' + '─'.repeat(48));
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail > 0) process.exitCode = 1;
