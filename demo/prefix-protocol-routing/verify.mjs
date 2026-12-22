/**
 * 验证「模型前缀 → 上游协议」交互 Demo 的结构、规则解析与交互。
 * 运行：node demo/prefix-protocol-routing/verify.mjs
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 与仓库现有 demo 保持一致：jsdom 只在 apps/web 下可见。
const requireFromWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { JSDOM, VirtualConsole } = requireFromWeb('jsdom');

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, 'index.html'), 'utf8');
const appJs = readFileSync(join(here, 'app.js'), 'utf8');
const css = readFileSync(join(here, 'styles.css'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    pass += 1;
    console.log('  ✓ ' + name);
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}

function boot() {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push('jsdomError: ' + error.message));
  virtualConsole.on('error', (...args) => errors.push('console.error: ' + args.join(' ')));

  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    pretendToBeVisual: true,
    virtualConsole,
  });
  const { window } = dom;
  window.addEventListener('error', (event) => {
    const error = event.error;
    errors.push('pageerror: ' + (error && error.message ? error.message : String(event.message)));
  });

  window.eval(appJs);
  if (!window.__prefixRoutingDemo) {
    window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  }
  return { dom, window, document: window.document, errors };
}

const q = (root, selector) => root.querySelector(selector);
const qa = (root, selector) => [...root.querySelectorAll(selector)];

const click = (window, element) => {
  if (!element) throw new Error('click target is missing');
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
};

const input = (window, element, value) => {
  if (!element) throw new Error('input target is missing');
  element.value = value;
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
};

const change = (window, element, value) => {
  if (!element) throw new Error('change target is missing');
  element.value = value;
  element.dispatchEvent(new window.Event('change', { bubbles: true }));
};

const toggle = (window, element) => {
  if (!element) throw new Error('toggle target is missing');
  element.checked = !element.checked;
  element.dispatchEvent(new window.Event('change', { bubbles: true }));
};

const resultProto = (document) => q(document, '#result-card').dataset.proto;
const resultText = (document) =>
  (q(document, '#result-card').textContent || '').replace(/\s+/g, ' ').trim();

const setModel = (window, document, value) => {
  input(window, q(document, '#model-input'), value);
};

const ruleRow = (document, listSelector, prefix) =>
  qa(document, listSelector + ' .rule-row').find(
    (row) => row.querySelector('.prefix-input').value === prefix,
  );

/* ── 结构 / 默认状态 ─────────────────────────────────────────── */
console.log('\n[结构 · 默认状态]');
{
  const { window, document, errors } = boot();
  check('渲染 3 个方案卡片', qa(document, '.scheme-card').length === 3);
  check(
    '默认选中 hybrid 方案',
    q(document, '.scheme-card[data-scheme="hybrid"]').classList.contains('is-active'),
  );
  check('优先级链包含 5 个层级', qa(document, '#priority-chain [data-layer]').length === 5);
  check('全局规则默认 11 条', qa(document, '#global-rule-list .rule-row').length === 11);
  check(
    'Provider 规则默认 5 条（openai）',
    qa(document, '#provider-rule-list .rule-row').length === 5,
  );
  check(
    '默认模型 claude-opus-4-0 命中 Anthropic Messages',
    resultProto(document) === 'anthropic_messages',
  );
  check('结果卡显示命中全局规则', resultText(document).includes('命中全局规则'));
  check('结果卡显示端点 /v1/messages', resultText(document).includes('/v1/messages'));
  check('默认无控制台错误', errors.length === 0, errors.join(' | '));
  window.close();
}

/* ── 默认规则匹配：最长前缀 / 大小写 / 默认回退 ─────────────── */
console.log('\n[匹配 · 最长前缀与默认回退]');
{
  const { window, document } = boot();
  setModel(window, document, 'gpt-5.4');
  check('gpt-5.4 → Responses', resultProto(document) === 'responses');

  setModel(window, document, 'gpt-5.6-luna');
  check('gpt-5.6-luna → Responses', resultProto(document) === 'responses');
  check(
    'hybrid 下 Provider 覆盖规则整层优先（命中 gpt-）',
    resultText(document).includes('命中 Provider 覆盖规则') &&
      resultText(document).includes('gpt-'),
  );

  setModel(window, document, 'minimax-m3');
  check('minimax-m3 → Anthropic Messages', resultProto(document) === 'anthropic_messages');

  setModel(window, document, 'qwen3.8-max');
  check('qwen3.8-max → Anthropic Messages', resultProto(document) === 'anthropic_messages');

  setModel(window, document, 'deepseek-chat');
  check('deepseek-chat → 默认 Chat Completions', resultProto(document) === 'chat_completions');
  check('未命中提示默认协议', resultText(document).includes('未命中前缀规则'));

  setModel(window, document, 'CLAUDE-OPUS');
  check('大小写不敏感', resultProto(document) === 'anthropic_messages');

  click(window, q(document, '.scheme-card[data-scheme="global"]'));
  setModel(window, document, 'gpt-5.6-luna');
  check(
    'global 方案下 gpt-5.6-luna 命中更长前缀规则',
    resultText(document).includes('命中全局规则') && resultText(document).includes('gpt-5.6-luna'),
  );
  window.close();
}

/* ── 编辑 / 禁用规则 ─────────────────────────────────────────── */
console.log('\n[交互 · 编辑与禁用规则]');
{
  const { window, document } = boot();
  const claudeRow = ruleRow(document, '#global-rule-list', 'claude');
  check('找到 claude 全局规则', Boolean(claudeRow));

  change(window, claudeRow.querySelector('.protocol-select'), 'chat_completions');
  setModel(window, document, 'claude-opus-4-0');
  check('修改规则协议后实时生效', resultProto(document) === 'chat_completions');
  check('修改后 preset 变为自定义', q(document, '#preset-select').value === 'custom');
  check(
    '规则行 data-proto 同步更新',
    ruleRow(document, '#global-rule-list', 'claude').dataset.proto === 'chat_completions',
  );

  const claudeRow2 = ruleRow(document, '#global-rule-list', 'claude');
  toggle(window, claudeRow2.querySelector('.enabled-toggle'));
  setModel(window, document, 'claude-opus-4-0');
  check('禁用规则后回退默认协议', resultProto(document) === 'chat_completions');
  check(
    '禁用行带 is-disabled 类',
    ruleRow(document, '#global-rule-list', 'claude').classList.contains('is-disabled'),
  );
  window.close();
}

/* ── 添加 / 删除 / 排序 ─────────────────────────────────────── */
console.log('\n[交互 · 添加 / 删除 / 排序]');
{
  const { window, document } = boot();

  click(window, q(document, '#global-rules-panel [data-action="add-rule"]'));
  check('添加全局规则后 12 条', qa(document, '#global-rule-list .rule-row').length === 12);

  const lastRow = qa(document, '#global-rule-list .rule-row').at(-1);
  input(window, lastRow.querySelector('.prefix-input'), 'my-model');
  change(window, lastRow.querySelector('.protocol-select'), 'responses');
  setModel(window, document, 'my-model-1');
  check('新增前缀规则命中 Responses', resultProto(document) === 'responses');

  // 同长度前缀按列表顺序：先添加 same→responses，再添加 same→chat。
  click(window, q(document, '#global-rules-panel [data-action="add-rule"]'));
  const rowA = qa(document, '#global-rule-list .rule-row').at(-1);
  input(window, rowA.querySelector('.prefix-input'), 'same');
  change(window, rowA.querySelector('.protocol-select'), 'responses');

  click(window, q(document, '#global-rules-panel [data-action="add-rule"]'));
  const rowB = qa(document, '#global-rule-list .rule-row').at(-1);
  input(window, rowB.querySelector('.prefix-input'), 'same');
  change(window, rowB.querySelector('.protocol-select'), 'chat_completions');

  setModel(window, document, 'same-model');
  check('同长度前缀先出现者优先（Responses）', resultProto(document) === 'responses');

  const rowB2 = qa(document, '#global-rule-list .rule-row').at(-1);
  click(window, rowB2.querySelector('[data-action="move-up"]'));
  setModel(window, document, 'same-model');
  check('上移后同长度前缀顺序反转（Chat）', resultProto(document) === 'chat_completions');

  const myRow = ruleRow(document, '#global-rule-list', 'my-model');
  click(window, myRow.querySelector('[data-action="delete"]'));
  check('删除规则后恢复 13 条', qa(document, '#global-rule-list .rule-row').length === 13);
  setModel(window, document, 'my-model-1');
  check('删除后回退默认协议', resultProto(document) === 'chat_completions');
  window.close();
}

/* ── 方案切换 ────────────────────────────────────────────────── */
console.log('\n[方案 · 作用域切换]');
{
  const { window, document } = boot();

  click(window, q(document, '.scheme-card[data-scheme="global"]'));
  check('global 方案隐藏 Provider 面板', q(document, '#provider-rules-panel').hidden === true);
  check('global 方案显示全局面板', q(document, '#global-rules-panel').hidden === false);
  check(
    'global 方案优先级条置灰 Provider 层',
    q(document, '#priority-chain [data-layer="provider"]').classList.contains('is-inactive'),
  );

  click(window, q(document, '.scheme-card[data-scheme="provider"]'));
  check('provider 方案隐藏全局面板', q(document, '#global-rules-panel').hidden === true);
  check('provider 方案显示 Provider 面板', q(document, '#provider-rules-panel').hidden === false);
  check(
    'provider 方案优先级条置灰全局层',
    q(document, '#priority-chain [data-layer="global"]').classList.contains('is-inactive'),
  );

  setModel(window, document, 'gpt-5.4');
  check('provider 方案 openai gpt-5.4 → Responses', resultProto(document) === 'responses');
  check('结果注明命中 Provider 覆盖规则', resultText(document).includes('命中 Provider 覆盖规则'));

  change(window, q(document, '#provider-select'), 'anthropic');
  setModel(window, document, 'gpt-5.4');
  check(
    'provider 方案切换 anthropic 后 gpt-5.4 回退默认',
    resultProto(document) === 'chat_completions',
  );

  change(window, q(document, '#provider-select'), 'opencode-go');
  check(
    'opencode-go Provider 规则 5 条',
    qa(document, '#provider-rule-list .rule-row').length === 5,
  );
  setModel(window, document, 'grok-4.6');
  check('opencode-go grok-4.6 → Responses', resultProto(document) === 'responses');
  setModel(window, document, 'qwen3.8-max');
  check('opencode-go qwen3.8-max → Messages', resultProto(document) === 'anthropic_messages');

  click(window, q(document, '.scheme-card[data-scheme="hybrid"]'));
  check(
    'hybrid 方案两个面板均可见',
    q(document, '#global-rules-panel').hidden === false &&
      q(document, '#provider-rules-panel').hidden === false,
  );
  window.close();
}

/* ── 显式协议覆盖 ────────────────────────────────────────────── */
console.log('\n[优先级 · 显式协议覆盖]');
{
  const { window, document } = boot();
  change(window, q(document, '#explicit-protocol'), 'responses');
  setModel(window, document, 'deepseek-chat');
  check('显式协议覆盖前缀规则', resultProto(document) === 'responses');
  check('显式覆盖有提示', resultText(document).includes('显式协议覆盖'));

  change(window, q(document, '#explicit-protocol'), 'auto');
  setModel(window, document, 'deepseek-chat');
  check('切回自动后回退默认 Chat', resultProto(document) === 'chat_completions');
  window.close();
}

/* ── 预设切换 ────────────────────────────────────────────────── */
console.log('\n[预设 · 默认规则集]');
{
  const { window, document } = boot();
  // 切到全局方案，避免 openai 的 Provider 覆盖规则（gpt- → Responses）干扰预设验证。
  click(window, q(document, '.scheme-card[data-scheme="global"]'));

  change(window, q(document, '#preset-select'), 'empty');
  check('empty 预设清空全局规则', qa(document, '#global-rule-list .rule-row').length === 0);
  check('empty 预设显示空状态', Boolean(q(document, '#global-rule-list .rule-empty')));
  setModel(window, document, 'gpt-5.4');
  check('empty 预设下 gpt-5.4 → Chat', resultProto(document) === 'chat_completions');

  change(window, q(document, '#preset-select'), 'current');
  check('current 预设载入 6 条规则', qa(document, '#global-rule-list .rule-row').length === 6);
  setModel(window, document, 'gpt-5.4');
  check('current 预设下 gpt-5.4 走默认 Chat', resultProto(document) === 'chat_completions');
  setModel(window, document, 'minimax-m3');
  check('current 预设下 minimax-m3 → Messages', resultProto(document) === 'anthropic_messages');

  change(window, q(document, '#preset-select'), 'recommended');
  check(
    'recommended 预设载入 11 条规则',
    qa(document, '#global-rule-list .rule-row').length === 11,
  );
  setModel(window, document, 'gpt-5.4');
  check('recommended 预设下 gpt-5.4 → Responses', resultProto(document) === 'responses');
  window.close();
}

/* ── 示例模型 / JSON / localStorage / 主题 / 重置 ─────────────── */
console.log('\n[交互 · 示例 / 配置 / 主题]');
{
  const { window, document } = boot();

  const sample = q(document, '.sample-row[data-model="qwen3.8-max"]');
  check('示例模型列表存在 qwen3.8-max', Boolean(sample));
  click(window, sample);
  check('点击示例模型填入输入框', q(document, '#model-input').value === 'qwen3.8-max');
  check('点击示例模型更新结果', resultProto(document) === 'anthropic_messages');

  const config = JSON.parse(q(document, '#config-json').textContent);
  check('JSON 配置包含 scheme', config.scheme === 'hybrid');
  check(
    'JSON 配置包含全局 claude 规则',
    config.globalRules.some(
      (rule) => rule.prefix === 'claude' && rule.protocol === 'anthropic_messages',
    ),
  );
  check(
    'JSON 配置包含 providerRules',
    Boolean(config.providerRules && config.providerRules.openai),
  );

  const stored = JSON.parse(
    window.localStorage.getItem('openawork:prefix-routing-demo:v1') || 'null',
  );
  check('localStorage 已保存状态', Boolean(stored && Array.isArray(stored.globalRules)));

  click(window, q(document, '#theme-toggle'));
  check('主题切换为亮色', document.documentElement.getAttribute('data-theme') === 'light');

  click(window, q(document, '#reset-demo'));
  check('重置后主题恢复暗色', document.documentElement.getAttribute('data-theme') === 'dark');
  check('重置后规则恢复 11 条', qa(document, '#global-rule-list .rule-row').length === 11);
  check('重置后输入框恢复默认模型', q(document, '#model-input').value === 'claude-opus-4-0');
  window.close();
}

/* ── localStorage 恢复 ───────────────────────────────────────── */
console.log('\n[持久化 · 恢复保存的状态]');
{
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    pretendToBeVisual: true,
    virtualConsole,
  });
  const { window } = dom;
  window.localStorage.setItem(
    'openawork:prefix-routing-demo:v1',
    JSON.stringify({
      version: 1,
      scheme: 'global',
      theme: 'light',
      activeProvider: 'anthropic',
      explicitProtocol: 'auto',
      testModel: 'custom-model',
      globalRules: [{ prefix: 'custom-', protocol: 'responses', enabled: true, origin: 'custom' }],
      providerRules: {},
    }),
  );
  window.eval(appJs);
  if (!window.__prefixRoutingDemo) {
    window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  }
  const document = window.document;
  check(
    '恢复 scheme=global',
    q(document, '.scheme-card[data-scheme="global"]').classList.contains('is-active'),
  );
  check('恢复 theme=light', document.documentElement.getAttribute('data-theme') === 'light');
  check('恢复全局规则 1 条', qa(document, '#global-rule-list .rule-row').length === 1);
  check('恢复测试模型 custom-model', q(document, '#model-input').value === 'custom-model');
  check('恢复后按保存规则解析', resultProto(document) === 'responses');
  window.close();
}

/* ── CSS 结构 ────────────────────────────────────────────────── */
console.log('\n[CSS · 结构与可访问性]');
check(
  'CSS 定义暗色与亮色主题',
  css.includes("[data-theme='dark']") && css.includes("[data-theme='light']"),
);
check(
  'CSS 包含响应式断点',
  css.includes('@media (max-width: 1100px)') && css.includes('@media (max-width: 720px)'),
);
check('CSS 包含 focus-visible 焦点样式', css.includes(':focus-visible'));
check('CSS 包含 reduced-motion 降级', css.includes('prefers-reduced-motion'));
check(
  'CSS 使用协议色映射',
  css.includes("[data-proto='responses']") && css.includes("[data-proto='anthropic_messages']"),
);

console.log('\n' + (fail === 0 ? `全部通过（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`));
if (fail > 0) {
  for (const failure of failures) console.log('  - ' + failure);
  process.exit(1);
}
