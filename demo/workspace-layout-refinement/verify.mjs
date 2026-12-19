import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '../../apps/web/package.json'));
const { JSDOM } = require('jsdom');
const html = readFileSync(resolve(here, 'index.html'), 'utf8');
const app = readFileSync(resolve(here, 'app.js'), 'utf8');
const css = readFileSync(resolve(here, 'styles.css'), 'utf8');
const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/' });
const { window } = dom;
window.eval(app);
const $ = (selector) => window.document.querySelector(selector);
const click = (selector) => {
  const element = $(selector);
  assert.ok(element, `missing ${selector}`);
  element.click();
};
let passed = 0;
function check(name, condition) {
  assert.ok(condition, name);
  passed += 1;
}

check('renders a project sidebar and task work surface', $('.task-sidebar') && $('.work-area'));
check(
  'starts in the activity view with details collapsed',
  $('.work-tab.is-active').dataset.view === 'activity' &&
    !$('.details-panel').classList.contains('is-open'),
);
check(
  'shows the needs-you signal without opening a parallel primary page',
  $('.needs-you').textContent.includes('需要你') &&
    $('.attention-banner').textContent.includes('等待'),
);
check(
  'keeps the task activity and composer visible by default',
  $('.timeline .activity-item') && $('[data-input]'),
);

click('[data-action="toggle-details"]');
check(
  'opens the on-demand details panel',
  $('.details-panel').classList.contains('is-open') &&
    $('[data-action="toggle-details"].panel-toggle').getAttribute('aria-expanded') === 'true',
);
click('[data-action="toggle-details"]');
check(
  'closes the details panel without losing activity',
  !$('.details-panel').classList.contains('is-open') && $('.timeline .activity-item'),
);

click('[data-action="open-person"][data-person="su"]');
check(
  'opens a contextual person drawer',
  !$('#drawer-backdrop').hidden && $('#drawer-title').textContent === '苏澄',
);
check(
  'viewing a person does not silently change the send target',
  $('.composer-target strong').textContent === '当前任务',
);
window.document.dispatchEvent(
  new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
);
check('Escape closes the context drawer', $('#drawer-backdrop').hidden);

click('[data-view="diff"]');
check(
  'opens code review in task context',
  $('#drawer-title').textContent === '代码改动' && $('.work-tab.is-active').dataset.view === 'diff',
);
click('[data-view="activity"]');
check(
  'returns to activity from code review',
  $('#drawer-backdrop').hidden && $('.work-tab.is-active').dataset.view === 'activity',
);

click('[data-action="change-target"]');
click('#drawer-body [data-action="set-target"][data-target="苏澄"]');
check(
  'send target changes only after an explicit choice',
  $('.composer-target strong').textContent === '苏澄',
);
$('[data-input]').value = '<script>not markup</script> hello';
click('.send-button');
check(
  'adds a message using text content and preserves its chosen destination',
  $('.timeline').textContent.includes('<script>not markup</script> hello') &&
    $('.timeline').textContent.includes('发送到：苏澄'),
);
check('clears the composer after the simulated send', $('[data-input]').value === '');

click('[data-action="open-agent"][data-agent="chen"]');
check(
  'opens the blocked agent request with an explicit decision',
  $('#drawer-title').textContent === '等待你的确认' &&
    $('#drawer-body').textContent.includes('确认方案并继续'),
);
click('#drawer-body [data-action="resolve-request"]');
check(
  'records the simulated resolution and updates the visible agent state',
  $('.needs-run .run-state').textContent.includes('已确认'),
);

click('[data-task="auth-race"]');
check(
  'task switching updates the title and opens its contextual summary',
  $('.work-title-line h1').textContent === '修复登录竞态' &&
    $('#drawer-title').textContent === '修复登录竞态',
);
click('[data-task="team-view"]');
check(
  'returns to the main task activity',
  $('.work-title-line h1').textContent === '重构团队会话页' && $('#drawer-backdrop').hidden,
);

click('[data-action="mobile-tasks"]');
check(
  'mobile task navigation has an explicit open control',
  $('.task-sidebar').classList.contains('is-mobile-open'),
);
window.document.dispatchEvent(
  new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
);
check(
  'Escape dismisses the mobile task navigation',
  !$('.task-sidebar').classList.contains('is-mobile-open'),
);

const ids = [...window.document.querySelectorAll('[id]')].map((node) => node.id);
check('contains no duplicate HTML IDs', new Set(ids).size === ids.length);
check(
  'includes narrow and reduced-motion layouts',
  css.includes('@media(max-width:520px)') && css.includes('prefers-reduced-motion:reduce'),
);
check('contains no external-network dependencies', !/https?:\/\//.test(html));
console.log(`工作区组合版原型：${passed} 项验证通过`);
