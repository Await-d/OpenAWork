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

const dom = new JSDOM(html, {
  runScripts: 'outside-only',
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
const { window } = dom;
window.scrollTo = () => {};
window.eval(app);
const document = window.document;
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const click = (selector) => {
  const element = $(selector);
  assert.ok(element, `missing ${selector}`);
  element.click();
};
const setValue = (selector, value) => {
  const element = $(selector);
  assert.ok(element, `missing ${selector}`);
  element.value = value;
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
};
const pressKey = (target, init) => {
  target.dispatchEvent(
    new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
  );
};
let passed = 0;
function check(name, condition) {
  assert.ok(condition, name);
  passed += 1;
}

// ── canvas home ──
check(
  'starts on the project canvas with the workspace hidden',
  !$('#canvas-view').hidden && $('#workspace-view').hidden,
);
check(
  'renders three columns and six groups by default',
  $$('.canvas-column').length === 3 && $$('.project-group').length === 6,
);
check('renders all twelve demo tasks', $$('[data-task]').length === 12);
check(
  'keeps pending work in its own highlighted group',
  $('[data-group="pending"]')?.classList.contains('is-pending') === true,
);
check(
  'pending group contains exactly the four user-action tasks',
  JSON.stringify($$('[data-group="pending"] [data-task]').map((node) => node.dataset.task)) ===
    JSON.stringify(['team-review', 'login-permission', 'weekly-question', 'release-accept']),
);
check(
  'dependency wait stays out of pending',
  $('[data-group="deploy"] [data-task="release-notes"]') !== null,
);
check(
  'pending count is consistent across chrome',
  $('#pending-count').textContent === '4' &&
    $('#status-needs').textContent === '4' &&
    $('#rail-needs-count').textContent === '4',
);
check(
  'filter counts match the demo data',
  $('[data-count="all"]').textContent === '12' &&
    $('[data-count="running"]').textContent === '5' &&
    $('[data-count="done"]').textContent === '2',
);

// ── filters and search ──
click('[data-filter="needs"]');
check(
  'needs filter shows only the pending group in a single centered column',
  $$('.project-group').length === 1 &&
    $('[data-group="pending"]') !== null &&
    $('#canvas-columns').classList.contains('columns-single'),
);
click('[data-filter="running"]');
check(
  'running filter excludes pending and waiting tasks',
  $$('.project-group').length === 4 &&
    $$('[data-task]').length === 5 &&
    !$('[data-group="pending"]') &&
    !$('[data-task="release-notes"]'),
);
click('[data-filter="done"]');
check(
  'done filter shows completed tasks only',
  $$('[data-task]').length === 2 &&
    $('[data-task="token-audit"]') !== null &&
    $('[data-task="release-check"]') !== null,
);
click('[data-filter="all"]');
check('all filter restores the full canvas', $$('[data-task]').length === 12);

setValue('#global-search', '周报');
check(
  'search narrows cards and pending count together',
  $$('[data-task]').length === 2 &&
    $('[data-group="pending"] [data-task="weekly-question"]') !== null &&
    $('[data-count="needs"]').textContent === '1',
);
setValue('#global-search', '');
check('clearing search restores all cards', $$('[data-task]').length === 12);

const projectSelect = $('#project-filter');
projectSelect.value = 'design';
projectSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
check(
  'project filter keeps pinned and project work',
  $$('[data-task]').length === 2 &&
    $('[data-task="design-tokens"]') !== null &&
    $('[data-task="token-audit"]') !== null &&
    $('#canvas-columns').classList.contains('columns-double'),
);
projectSelect.value = 'all';
projectSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
check('resetting project filter restores the canvas', $$('[data-task]').length === 12);

setValue('#global-search', '不存在的关键词');
check(
  'empty search shows a clear-filters state',
  $('#canvas-empty').hidden === false && $$('.project-group').length === 0,
);
click('[data-action="clear-filters"]');
check(
  'clear-filters returns to the full canvas',
  $('#canvas-empty').hidden === true && $$('[data-task]').length === 12,
);

// ── open task workspace ──
click('[data-task="team-view"]');
check(
  'clicking a card opens the selected task workspace',
  $('#canvas-view').hidden &&
    !$('#workspace-view').hidden &&
    $('#workspace-view h1').textContent === '重构团队会话页',
);
check(
  'workspace updates the hash for deep links and browser history',
  window.location.hash === '#/task/team-view',
);
check(
  'workspace starts with details collapsed',
  $('#workspace-details') === null &&
    $('.workspace-head-actions [data-action="toggle-details"]').getAttribute('aria-expanded') ===
      'false',
);
check(
  'workspace activity and composer are present',
  $$('#workspace-view .activity-item').length >= 4 && $('[data-workspace-input]') !== null,
);
check(
  'workspace send target defaults to the current task',
  $('.ws-composer-target strong').textContent === '当前任务',
);

click('.workspace-head-actions [data-action="toggle-details"]');
check(
  'details open on demand',
  $('#workspace-details') !== null &&
    $('.workspace-head-actions [data-action="toggle-details"]').getAttribute('aria-expanded') ===
      'true',
);
click('#workspace-details [data-action="open-person"][data-person="su"]');
check(
  'viewing a person opens a context drawer without changing the send target',
  !$('#drawer-backdrop').hidden &&
    $('#drawer-title').textContent === '苏澄' &&
    $('.ws-composer-target strong').textContent === '当前任务',
);
pressKey(document, { key: 'Escape' });
check('Escape closes the context drawer', $('#drawer-backdrop').hidden === true);

click('[data-action="open-person"][data-person="su"]');
click('#drawer-body [data-action="mention"]');
check(
  'explicit mention changes the send target',
  $('#drawer-backdrop').hidden && $('.ws-composer-target strong').textContent === '苏澄',
);
const payload = '<img src=x onerror=alert(1)> 请确认视觉规范';
setValue('[data-workspace-input]', payload);
click('[data-action="workspace-send"]');
check(
  'workspace message renders as text and keeps its chosen destination',
  $('#workspace-content').textContent.includes(payload) &&
    $('#workspace-content').textContent.includes('发送到：苏澄'),
);
check('user message is not interpreted as HTML', $('#workspace-content img') === null);
check(
  'sending clears the composer and resets the target',
  $('[data-workspace-input]').value === '' &&
    $('.ws-composer-target strong').textContent === '当前任务',
);

click('.ws-tab[data-workspace-tab="diff"]');
check(
  'review tab shows task-scoped diffs',
  $$('.diff-card').length >= 1 &&
    $('#workspace-content').textContent.includes('TeamPageMiddleArea.tsx'),
);
click('.ws-tab[data-workspace-tab="files"]');
check('files tab lists task artifacts', $$('.artifact-card').length >= 2);
click('.artifact-card');
check(
  'artifact opens in the context drawer',
  !$('#drawer-backdrop').hidden && $('#drawer-kicker').textContent === '任务产物',
);
click('[data-action="close-drawer"]');
check('drawer close button dismisses the drawer', $('#drawer-backdrop').hidden === true);
click('.ws-tab[data-workspace-tab="activity"]');
check('activity tab restores the task feed', $$('#workspace-content .activity-item').length >= 4);

// ── task switching and resolving a pending item ──
click('[data-workspace-task="team-review"]');
check(
  'sidebar switches the active task',
  $('#workspace-view h1').textContent === '确认团队工作区视觉规范' &&
    window.location.hash === '#/task/team-review',
);
check(
  'pending task shows an explicit action card',
  $('.attention-card') !== null && $('.attention-card [data-action="resolve-needs"]') !== null,
);
click('.attention-card [data-action="resolve-needs"]');
check(
  'resolving a pending item updates counts and task status',
  $('#pending-count').textContent === '3' &&
    $('.attention-card') === null &&
    $('.workspace-meta .task-state').textContent === '在跑',
);
click('.workspace-head-actions [data-nav="canvas"]');
check(
  'returning to the canvas keeps the updated task in its project group',
  !$('#canvas-view').hidden &&
    $('#workspace-view').hidden &&
    $('[data-group="acme"] [data-task="team-review"]') !== null &&
    $('[data-group="pending"] [data-task="team-review"]') === null,
);
check(
  'returning to the canvas reflects the reduced pending count',
  $$('[data-group="pending"] [data-task]').length === 3 && $('#pending-count').textContent === '3',
);

// ── create tasks from the canvas composer ──
const composerProject = $('#composer-project');
composerProject.value = 'deploy';
composerProject.dispatchEvent(new window.Event('change', { bubbles: true }));
setValue('#canvas-input', '补一条上线公告');
pressKey($('#canvas-input'), { key: 'Enter' });
check(
  'Enter creates a running task in the chosen project group',
  $$('[data-task]').length === 13 &&
    $('[data-group="deploy"] [data-task="task-1"]') !== null &&
    $('[data-group="deploy"] [data-task="task-1"]').textContent.includes('补一条上线公告'),
);
check(
  'new task starts in the running state and clears the input',
  $('[data-task="task-1"] .task-state').textContent === '在跑' && $('#canvas-input').value === '',
);
setValue('#canvas-input', '记下发布复盘草稿');
pressKey($('#canvas-input'), { key: 'Enter', altKey: true });
check(
  'Alt+Enter creates a draft task',
  $$('[data-task]').length === 14 && $('[data-task="task-2"] .task-state').textContent === '草稿',
);

// ── deep link ──
const deepDom = new JSDOM(html, {
  runScripts: 'outside-only',
  url: 'http://localhost/#/task/login-permission',
  pretendToBeVisual: true,
});
deepDom.window.scrollTo = () => {};
deepDom.window.eval(app);
check(
  'deep link opens the task workspace directly',
  deepDom.window.document.querySelector('#workspace-view').hidden === false &&
    deepDom.window.document.querySelector('#workspace-view h1').textContent ===
      '允许写入权限策略测试文件？',
);
deepDom.window.close();

// ── structural guards ──
const ids = $$('[id]').map((node) => node.id);
check('contains no duplicate HTML IDs', new Set(ids).size === ids.length);
check(
  'all buttons declare a type',
  $$('button').every((button) => button.getAttribute('type') !== null),
);
check(
  'has responsive and reduced-motion CSS',
  css.includes('@media (max-width: 820px)') &&
    css.includes('@media (max-width: 560px)') &&
    css.includes('prefers-reduced-motion: reduce'),
);
check(
  'has no external network dependencies',
  !/https?:\/\//.test(html) && !/https?:\/\//.test(app),
);

window.close();
console.log(`画布工作台原型：${passed} 项验证通过`);
