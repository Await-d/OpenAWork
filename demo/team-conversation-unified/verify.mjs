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
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}`);
  }
}
function boot() {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/demo/team-conversation-unified/',
    pretendToBeVisual: true,
  });
  dom.window.eval(js);
  return { dom, window: dom.window, document: dom.window.document };
}
function click(window, element) {
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}
const q = (document, selector) => document.querySelector(selector);

console.log('\n[统一主会话 · 默认状态]');
{
  const { dom, document } = boot();
  check(
    '默认只有一条主会话',
    Boolean(q(document, '.conversation-column')) && !q(document, '.mode-tabs'),
  );
  check(
    '首屏说明当前焦点',
    q(document, '.current-state-card h3')?.textContent.includes('展示方向'),
  );
  check(
    '下一步明确负责人',
    q(document, '.summary-next .next-person strong')?.textContent === '苏澄',
  );
  check('当前卡点明确', q(document, '.blocker strong')?.textContent.includes('视觉规范'));
  check(
    '交接条件在会话中可见',
    q(document, '.handoff-event.is-pending')?.textContent.includes('交接条件'),
  );
  check(
    '发送对象默认是团队会话',
    q(document, '.composer-context strong')?.textContent === '团队会话',
  );
  dom.window.close();
}

console.log('\n[统一主会话 · 查看上下文]');
{
  const { dom, window, document } = boot();
  click(window, q(document, '[data-action="open-role"][data-role="su"]'));
  check('点击苏澄入口打开上下文抽屉', Boolean(q(document, '.drawer')));
  check('抽屉保留当前工作', q(document, '.drawer')?.textContent.includes('收敛三种视图'));
  check('抽屉显示上游依据', q(document, '.drawer')?.textContent.includes('周屿的诊断结论'));
  click(window, q(document, '[data-action="close-drawer"]'));
  check('关闭抽屉回到主会话', !q(document, '.drawer'));
  dom.window.close();
}

console.log('\n[统一主会话 · 定向发言]');
{
  const { dom, window, document } = boot();
  click(window, q(document, '[data-action="choose-target"]'));
  check('定向对象变化有明确反馈', q(document, '.composer-context strong')?.textContent === '苏澄');
  const input = q(document, '[data-input]');
  input.value = '确认视觉规范后通知我';
  q(document, '[data-composer]').dispatchEvent(
    new window.SubmitEvent('submit', { bubbles: true, cancelable: true }),
  );
  check(
    '发送后消息仍留在主会话',
    q(document, '.conversation-content')?.textContent.includes('确认视觉规范后通知我'),
  );
  check(
    '发送后恢复团队会话对象',
    q(document, '.composer-context strong')?.textContent === '团队会话',
  );
  dom.window.close();
}

console.log('\n[统一主会话 · 结构]');
{
  const { dom, document } = boot();
  const ids = [...document.querySelectorAll('[id]')].map((element) => element.id);
  check('无重复 id', ids.length === new Set(ids).size);
  check('所有按钮有 type', document.querySelectorAll('button:not([type])').length === 0);
  check('有移动端断点', css.includes('@media(max-width:760px)'));
  check('CSS 花括号配对', (css.match(/\{/g) || []).length === (css.match(/\}/g) || []).length);
  dom.window.close();
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
if (fail) process.exitCode = 1;
