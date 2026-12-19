import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const requireFromWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { JSDOM } = requireFromWeb('jsdom');
const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, 'index.html'), 'utf8');
const js = readFileSync(join(here, 'app.js'), 'utf8');
const css = readFileSync(join(here, 'styles.css'), 'utf8');
let pass = 0;
let fail = 0;
function check(name, ok) {
  if (ok) {
    pass += 1;
    console.log('  ✓ ' + name);
  } else {
    fail += 1;
    console.log('  ✗ ' + name);
  }
}
function boot() {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/demo/workspace-layout-compare/',
    pretendToBeVisual: true,
  });
  dom.window.eval(js);
  return { dom, window: dom.window, document: dom.window.document };
}
function click(window, element) {
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}
const q = (document, selector) => document.querySelector(selector);
console.log('\n[布局比较 · 默认]');
{
  const { dom, document } = boot();
  check('默认指挥台', q(document, '.workspace')?.dataset.layout === 'command');
  check('默认展示任务摘要', Boolean(q(document, '.mock-right')));
  check('三个布局选项', document.querySelectorAll('.layout-tab').length === 3);
  dom.window.close();
}
console.log('\n[布局比较 · 切换]');
{
  const { dom, window, document } = boot();
  click(window, q(document, '[data-layout="focus"]'));
  check('切换到沉浸工作区', q(document, '.workspace')?.dataset.layout === 'focus');
  check('沉浸工作区隐藏右侧摘要', !q(document, '.mock-right'));
  click(window, q(document, '[data-layout="split"]'));
  check('切换到并行控制台', q(document, '.workspace')?.dataset.layout === 'split');
  check(
    '并行控制台展示三个 Agent 卡片',
    q(document, '.agent-grid')?.querySelectorAll('.agent-card').length === 3,
  );
  click(window, q(document, '[data-layout="command"]'));
  check('切回指挥台', q(document, '.workspace')?.dataset.layout === 'command');
  dom.window.close();
}
console.log('\n[布局比较 · 结构]');
{
  const { dom, document } = boot();
  const ids = [...document.querySelectorAll('[id]')].map((element) => element.id);
  check('无重复 id', ids.length === new Set(ids).size);
  check('所有按钮有 type', document.querySelectorAll('button:not([type])').length === 0);
  check('CSS 花括号配对', (css.match(/\{/g) || []).length === (css.match(/\}/g) || []).length);
  check('包含响应式断点', css.includes('@media(max-width:680px)'));
  dom.window.close();
}
console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail) process.exitCode = 1;
