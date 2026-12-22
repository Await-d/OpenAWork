/* OpenAWork · 模型前缀路由协议 Demo
 * 纯静态交互原型：不依赖构建步骤，不修改生产代码。
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'openawork:prefix-routing-demo:v1';

  const PROTOCOLS = [
    {
      value: 'chat_completions',
      label: 'Chat Completions',
      short: 'Chat',
      endpoint: '/v1/chat/completions',
    },
    { value: 'responses', label: 'Responses', short: 'Responses', endpoint: '/v1/responses' },
    {
      value: 'anthropic_messages',
      label: 'Anthropic Messages',
      short: 'Messages',
      endpoint: '/v1/messages',
    },
  ];
  const PROTOCOL_MAP = Object.fromEntries(PROTOCOLS.map((item) => [item.value, item]));

  const PROVIDERS = [
    { id: 'openai', label: 'OpenAI' },
    { id: 'anthropic', label: 'Anthropic' },
    { id: 'custom-relay', label: '自定义中转（custom）' },
    { id: 'opencode-go', label: 'OpenCode Go' },
  ];
  const PROVIDER_MAP = Object.fromEntries(PROVIDERS.map((item) => [item.id, item]));

  const SCHEMES = ['global', 'provider', 'hybrid'];

  /**
   * 默认规则集（仅用于演示）。
   * - recommended：厂商前缀直觉映射，含 OpenAI 前缀 → Responses
   * - current：尽量贴近当前代码里已有的前缀逻辑（OpenAI 平台插件默认 Chat Completions）
   * - empty：空白规则，全部走默认 Chat Completions
   */
  const PRESET_DEFS = {
    recommended: {
      rules: [
        ['claude', 'anthropic_messages'],
        ['gpt-', 'responses'],
        ['o1', 'responses'],
        ['o3', 'responses'],
        ['o4', 'responses'],
        ['codex', 'responses'],
        ['gpt-5.6-luna', 'responses'],
        ['muse-spark-', 'responses'],
        ['grok-', 'responses'],
        ['minimax-', 'anthropic_messages'],
        ['qwen3.', 'anthropic_messages'],
      ],
    },
    current: {
      rules: [
        ['claude', 'anthropic_messages'],
        ['gpt-5.6-luna', 'responses'],
        ['muse-spark-', 'responses'],
        ['grok-', 'responses'],
        ['minimax-', 'anthropic_messages'],
        ['qwen3.', 'anthropic_messages'],
      ],
    },
    empty: { rules: [] },
  };

  /** Provider 覆盖规则的演示初始值（仅方案 B / C 使用）。 */
  const DEFAULT_PROVIDER_RULES = {
    openai: [
      ['gpt-', 'responses'],
      ['o1', 'responses'],
      ['o3', 'responses'],
      ['o4', 'responses'],
      ['codex', 'responses'],
    ],
    anthropic: [['claude', 'anthropic_messages']],
    'custom-relay': [
      ['claude', 'anthropic_messages'],
      ['gpt-', 'responses'],
      ['minimax-', 'anthropic_messages'],
    ],
    'opencode-go': [
      ['muse-spark-', 'responses'],
      ['grok-', 'responses'],
      ['gpt-5.6-luna', 'responses'],
      ['minimax-', 'anthropic_messages'],
      ['qwen3.', 'anthropic_messages'],
    ],
  };

  const SAMPLE_MODELS = [
    'gpt-5.4',
    'gpt-5.6-luna',
    'o3-mini',
    'codex-mini',
    'claude-opus-4-0',
    'minimax-m3',
    'qwen3.8-max',
    'grok-4.6',
    'muse-spark-1.3-contributor',
    'deepseek-chat',
    'glm-4.6',
    'kimi-k2.5',
    'gemini-2.5-pro',
  ];

  let seq = 0;
  let state = null;
  let els = null;
  let initialized = false;

  // ─── 工具函数 ──────────────────────────────────────────────

  function nextRuleId() {
    seq += 1;
    return 'rule-' + seq;
  }

  function normalizePrefix(value) {
    return String(value == null ? '' : value)
      .trim()
      .toLowerCase();
  }

  function normalizeModelId(value) {
    return String(value == null ? '' : value)
      .trim()
      .toLowerCase();
  }

  function makeRule(prefix, protocol, origin) {
    return {
      id: nextRuleId(),
      prefix: String(prefix == null ? '' : prefix),
      protocol: PROTOCOL_MAP[protocol] ? protocol : 'chat_completions',
      enabled: true,
      origin: origin === 'preset' ? 'preset' : 'custom',
    };
  }

  function rulesFromPreset(key) {
    const def = PRESET_DEFS[key];
    if (!def) return [];
    return def.rules.map(([prefix, protocol]) => makeRule(prefix, protocol, 'preset'));
  }

  function defaultProviderRules() {
    const result = {};
    for (const provider of PROVIDERS) {
      const rows = DEFAULT_PROVIDER_RULES[provider.id] || [];
      result[provider.id] = rows.map(([prefix, protocol]) => makeRule(prefix, protocol, 'preset'));
    }
    return result;
  }

  function cloneRuleForStorage(rule) {
    return {
      prefix: rule.prefix,
      protocol: rule.protocol,
      enabled: rule.enabled,
      origin: rule.origin,
    };
  }

  function sanitizeRules(value) {
    if (!Array.isArray(value)) return [];
    const rules = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const protocol = PROTOCOL_MAP[item.protocol] ? item.protocol : 'chat_completions';
      rules.push({
        id: nextRuleId(),
        prefix: typeof item.prefix === 'string' ? item.prefix : '',
        protocol,
        enabled: item.enabled !== false,
        origin: item.origin === 'preset' ? 'preset' : 'custom',
      });
    }
    return rules;
  }

  function createDefaultState() {
    return {
      scheme: 'hybrid',
      theme: 'dark',
      activeProvider: 'openai',
      explicitProtocol: 'auto',
      testModel: 'claude-opus-4-0',
      globalRules: rulesFromPreset('recommended'),
      providerRules: defaultProviderRules(),
    };
  }

  function loadState() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;

      const scheme = SCHEMES.indexOf(parsed.scheme) >= 0 ? parsed.scheme : 'hybrid';
      const activeProvider = PROVIDER_MAP[parsed.activeProvider] ? parsed.activeProvider : 'openai';
      const explicitProtocol =
        parsed.explicitProtocol === 'auto' || PROTOCOL_MAP[parsed.explicitProtocol]
          ? parsed.explicitProtocol
          : 'auto';
      const theme = parsed.theme === 'light' ? 'light' : 'dark';
      const testModel =
        typeof parsed.testModel === 'string' && parsed.testModel.trim()
          ? parsed.testModel
          : 'claude-opus-4-0';

      const globalRules = Array.isArray(parsed.globalRules)
        ? sanitizeRules(parsed.globalRules)
        : rulesFromPreset('recommended');

      const providerRules = {};
      for (const provider of PROVIDERS) {
        const stored =
          parsed.providerRules && typeof parsed.providerRules === 'object'
            ? parsed.providerRules[provider.id]
            : undefined;
        providerRules[provider.id] = Array.isArray(stored)
          ? sanitizeRules(stored)
          : (DEFAULT_PROVIDER_RULES[provider.id] || []).map(([prefix, protocol]) =>
              makeRule(prefix, protocol, 'preset'),
            );
      }

      return {
        scheme,
        theme,
        activeProvider,
        explicitProtocol,
        testModel,
        globalRules,
        providerRules,
      };
    } catch (error) {
      return null;
    }
  }

  function saveState() {
    if (!state) return;
    try {
      const payload = {
        version: 1,
        scheme: state.scheme,
        theme: state.theme,
        activeProvider: state.activeProvider,
        explicitProtocol: state.explicitProtocol,
        testModel: state.testModel,
        globalRules: state.globalRules.map(cloneRuleForStorage),
        providerRules: Object.fromEntries(
          PROVIDERS.map((provider) => [
            provider.id,
            (state.providerRules[provider.id] || []).map(cloneRuleForStorage),
          ]),
        ),
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (error) {
      // 隐私模式或 localStorage 不可用时忽略：demo 仍可在内存中工作。
    }
  }

  function clearElement(element) {
    while (element.firstChild) {
      element.removeChild(element.firstChild);
    }
  }

  function getRules(scope) {
    if (scope === 'global') return state.globalRules;
    if (!state.providerRules[state.activeProvider]) {
      state.providerRules[state.activeProvider] = [];
    }
    return state.providerRules[state.activeProvider];
  }

  function presetSignature(key) {
    const def = PRESET_DEFS[key];
    if (!def) return '';
    return def.rules
      .map(([prefix, protocol]) => normalizePrefix(prefix) + '|' + protocol + '|1')
      .join(';');
  }

  function ruleSignature(rules) {
    return rules
      .map(
        (rule) =>
          normalizePrefix(rule.prefix) + '|' + rule.protocol + '|' + (rule.enabled ? '1' : '0'),
      )
      .join(';');
  }

  function detectPreset(rules) {
    const signature = ruleSignature(rules);
    for (const key of ['recommended', 'current', 'empty']) {
      if (signature === presetSignature(key)) return key;
    }
    return 'custom';
  }

  // ─── 协议解析（与 demo 规则同口径）──────────────────────────

  function findBestRule(modelId, rules) {
    const normalized = normalizeModelId(modelId);
    if (!normalized) return null;
    let best = null;
    for (const rule of rules) {
      if (!rule || !rule.enabled) continue;
      const prefix = normalizePrefix(rule.prefix);
      if (!prefix) continue;
      if (!normalized.startsWith(prefix)) continue;
      if (!best || prefix.length > best.normalizedPrefix.length) {
        best = { rule, normalizedPrefix: prefix };
      }
    }
    return best;
  }

  function resolveProtocol(inputState, modelId) {
    if (inputState.explicitProtocol !== 'auto') {
      return {
        protocol: inputState.explicitProtocol,
        via: 'explicit',
        rule: null,
        prefix: null,
      };
    }

    const normalized = normalizeModelId(modelId);
    if (!normalized) {
      return { protocol: 'chat_completions', via: 'default', rule: null, prefix: null };
    }

    if (inputState.scheme === 'hybrid' || inputState.scheme === 'provider') {
      const providerRules = inputState.providerRules[inputState.activeProvider] || [];
      const match = findBestRule(normalized, providerRules);
      if (match) {
        return {
          protocol: match.rule.protocol,
          via: 'provider',
          rule: match.rule,
          prefix: match.rule.prefix,
        };
      }
    }

    if (inputState.scheme === 'hybrid' || inputState.scheme === 'global') {
      const match = findBestRule(normalized, inputState.globalRules);
      if (match) {
        return {
          protocol: match.rule.protocol,
          via: 'global',
          rule: match.rule,
          prefix: match.rule.prefix,
        };
      }
    }

    return { protocol: 'chat_completions', via: 'default', rule: null, prefix: null };
  }

  // ─── 渲染：方案 / 面板 ──────────────────────────────────────

  function renderSchemeState() {
    const cards = document.querySelectorAll('.scheme-card');
    for (const card of cards) {
      const active = card.dataset.scheme === state.scheme;
      card.classList.toggle('is-active', active);
      card.setAttribute('aria-checked', active ? 'true' : 'false');
    }

    if (els.globalPanel) {
      els.globalPanel.hidden = state.scheme === 'provider';
    }
    if (els.providerPanel) {
      els.providerPanel.hidden = state.scheme === 'global';
    }

    const nodes = document.querySelectorAll('#priority-chain [data-layer]');
    for (const node of nodes) {
      const layer = node.dataset.layer;
      if (layer === 'provider') {
        node.classList.toggle('is-inactive', state.scheme === 'global');
      }
      if (layer === 'global') {
        node.classList.toggle('is-inactive', state.scheme === 'provider');
      }
    }
  }

  function renderProviderSelect() {
    if (!els.providerSelect) return;
    els.providerSelect.value = state.activeProvider;
  }

  function syncPresetSelect() {
    if (!els.presetSelect) return;
    els.presetSelect.value = detectPreset(state.globalRules);
  }

  // ─── 渲染：规则列表 ─────────────────────────────────────────

  function createIconButton(text, label, action, disabled, extraClass) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'icon-btn' + (extraClass ? ' ' + extraClass : '');
    button.textContent = text;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.dataset.action = action;
    button.disabled = Boolean(disabled);
    return button;
  }

  function createRuleRow(scope, rule, index, total) {
    const row = document.createElement('div');
    row.className = 'rule-row';
    row.dataset.ruleId = rule.id;
    row.dataset.proto = rule.protocol;
    row.dataset.enabled = rule.enabled ? 'true' : 'false';
    if (!rule.enabled) row.classList.add('is-disabled');
    if (normalizePrefix(rule.prefix).length === 0) row.classList.add('is-empty');

    const order = document.createElement('div');
    order.className = 'rule-order';
    order.appendChild(createIconButton('↑', '上移规则', 'move-up', index === 0));
    order.appendChild(createIconButton('↓', '下移规则', 'move-down', index === total - 1));

    const prefixInput = document.createElement('input');
    prefixInput.type = 'text';
    prefixInput.className = 'prefix-input';
    prefixInput.value = rule.prefix;
    prefixInput.placeholder = '模型前缀，如 claude / qwen3.';
    prefixInput.setAttribute('aria-label', '模型前缀');
    prefixInput.spellcheck = false;
    prefixInput.autocomplete = 'off';

    const select = document.createElement('select');
    select.className = 'protocol-select';
    select.setAttribute('aria-label', '上游协议');
    for (const protocol of PROTOCOLS) {
      const option = document.createElement('option');
      option.value = protocol.value;
      option.textContent = protocol.label;
      select.appendChild(option);
    }
    select.value = rule.protocol;

    const switchLabel = document.createElement('label');
    switchLabel.className = 'switch';
    switchLabel.title = rule.enabled ? '已启用，点击禁用' : '已禁用，点击启用';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'enabled-toggle';
    toggle.checked = rule.enabled;
    toggle.setAttribute('aria-label', '启用规则');
    const track = document.createElement('span');
    track.className = 'switch-track';
    switchLabel.appendChild(toggle);
    switchLabel.appendChild(track);

    const deleteButton = createIconButton('×', '删除规则', 'delete', false, 'danger');

    row.appendChild(order);
    row.appendChild(prefixInput);
    row.appendChild(select);
    row.appendChild(switchLabel);
    row.appendChild(deleteButton);

    return row;
  }

  function renderRuleList(scope) {
    const listEl = scope === 'global' ? els.globalRuleList : els.providerRuleList;
    if (!listEl) return;
    const rules = getRules(scope);
    clearElement(listEl);

    if (rules.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'rule-empty';
      empty.textContent =
        scope === 'global'
          ? '暂无全局规则。点击下方「添加全局规则」，或从上方默认规则集载入。'
          : '当前 Provider 暂无覆盖规则。点击下方「添加 Provider 规则」创建。';
      listEl.appendChild(empty);
      return;
    }

    rules.forEach((rule, index) => {
      listEl.appendChild(createRuleRow(scope, rule, index, rules.length));
    });
  }

  // ─── 渲染：实时测试 / 示例 / JSON ───────────────────────────

  function renderResult() {
    if (!els.resultCard) return;
    const card = els.resultCard;
    clearElement(card);

    const model = String(state.testModel || '').trim();
    if (!model) {
      delete card.dataset.proto;
      const empty = document.createElement('p');
      empty.className = 'result-empty';
      empty.textContent = '输入模型 ID，查看命中的前缀规则与最终协议。';
      card.appendChild(empty);
      return;
    }

    const result = resolveProtocol(state, model);
    const protocol = PROTOCOL_MAP[result.protocol] || PROTOCOL_MAP.chat_completions;
    card.dataset.proto = result.protocol;

    const head = document.createElement('div');
    head.className = 'result-head';

    const modelCode = document.createElement('code');
    modelCode.className = 'result-model';
    modelCode.textContent = model;

    const arrow = document.createElement('span');
    arrow.className = 'result-arrow';
    arrow.textContent = '→';

    const badge = document.createElement('span');
    badge.className = 'proto-badge';
    badge.dataset.proto = result.protocol;
    badge.textContent = protocol.label;

    head.appendChild(modelCode);
    head.appendChild(arrow);
    head.appendChild(badge);
    card.appendChild(head);

    const meta = document.createElement('div');
    meta.className = 'result-meta';

    const reason = document.createElement('span');
    reason.className = 'result-reason';

    if (result.via === 'explicit') {
      reason.textContent = 'Provider 显式协议覆盖，前缀规则不生效';
    } else if (result.via === 'provider') {
      reason.appendChild(document.createTextNode('命中 Provider 覆盖规则 '));
      const code = document.createElement('code');
      code.textContent = result.prefix || '';
      reason.appendChild(code);
      const providerLabel =
        PROVIDER_MAP[state.activeProvider] && PROVIDER_MAP[state.activeProvider].label
          ? PROVIDER_MAP[state.activeProvider].label
          : state.activeProvider;
      reason.appendChild(document.createTextNode('（' + providerLabel + '）'));
    } else if (result.via === 'global') {
      reason.appendChild(document.createTextNode('命中全局规则 '));
      const code = document.createElement('code');
      code.textContent = result.prefix || '';
      reason.appendChild(code);
    } else {
      reason.textContent = '未命中前缀规则，使用默认协议';
    }

    const endpoint = document.createElement('span');
    endpoint.className = 'result-endpoint';
    endpoint.textContent = protocol.endpoint;

    meta.appendChild(reason);
    meta.appendChild(endpoint);
    card.appendChild(meta);
  }

  function renderSamples() {
    if (!els.sampleList) return;
    clearElement(els.sampleList);

    for (const model of SAMPLE_MODELS) {
      const result = resolveProtocol(state, model);
      const protocol = PROTOCOL_MAP[result.protocol] || PROTOCOL_MAP.chat_completions;

      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'sample-row';
      row.dataset.model = model;

      const modelCode = document.createElement('code');
      modelCode.className = 'sample-model';
      modelCode.textContent = model;

      const match = document.createElement('span');
      match.className = 'sample-match';
      match.textContent = result.prefix ? result.prefix : '默认';

      const badge = document.createElement('span');
      badge.className = 'proto-badge';
      badge.dataset.proto = result.protocol;
      badge.textContent = protocol.short;
      badge.title = protocol.label;

      row.appendChild(modelCode);
      row.appendChild(match);
      row.appendChild(badge);
      els.sampleList.appendChild(row);
    }
  }

  function serializeRules(rules) {
    return rules.map((rule) => ({
      prefix: rule.prefix,
      protocol: rule.protocol,
      enabled: rule.enabled,
    }));
  }

  function renderConfigJson() {
    if (!els.configJson) return;
    const config = {
      version: 1,
      scheme: state.scheme,
      explicitProtocol: state.explicitProtocol,
      globalRules: serializeRules(state.globalRules),
      providerRules: Object.fromEntries(
        PROVIDERS.map((provider) => [
          provider.id,
          serializeRules(state.providerRules[provider.id] || []),
        ]),
      ),
    };
    els.configJson.textContent = JSON.stringify(config, null, 2);
  }

  function renderPreviewAll() {
    renderResult();
    renderSamples();
    renderConfigJson();
    syncPresetSelect();
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme === 'light' ? 'light' : 'dark');
    if (els.themeLabel) {
      els.themeLabel.textContent = state.theme === 'light' ? '亮色' : '暗色';
    }
    if (els.themeToggle) {
      els.themeToggle.setAttribute('aria-pressed', state.theme === 'light' ? 'true' : 'false');
    }
  }

  function renderAll() {
    applyTheme();
    renderSchemeState();
    renderProviderSelect();
    renderRuleList('global');
    renderRuleList('provider');
    renderPreviewAll();
  }

  // ─── 事件处理 ──────────────────────────────────────────────

  function setScheme(scheme) {
    if (SCHEMES.indexOf(scheme) < 0) return;
    state.scheme = scheme;
    renderSchemeState();
    renderPreviewAll();
    saveState();
  }

  function findRuleFromTarget(target) {
    if (!target || typeof target.closest !== 'function') return null;
    const row = target.closest('.rule-row');
    const listEl = target.closest('.rule-list');
    if (!row || !listEl) return null;
    const scope = listEl.dataset.scope === 'provider' ? 'provider' : 'global';
    const rules = getRules(scope);
    const rule = rules.find((item) => item.id === row.dataset.ruleId);
    if (!rule) return null;
    return { row, listEl, scope, rule };
  }

  function handleRuleInput(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const inputEl = target.closest('.prefix-input');
    if (!inputEl) return;
    const context = findRuleFromTarget(inputEl);
    if (!context) return;
    context.rule.prefix = inputEl.value;
    context.rule.origin = 'custom';
    context.row.classList.toggle('is-empty', normalizePrefix(context.rule.prefix).length === 0);
    renderPreviewAll();
    saveState();
  }

  function handleRuleChange(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const context = findRuleFromTarget(target);
    if (!context) return;

    const selectEl = target.closest('.protocol-select');
    const toggleEl = target.closest('.enabled-toggle');
    if (selectEl) {
      context.rule.protocol = PROTOCOL_MAP[selectEl.value] ? selectEl.value : 'chat_completions';
      context.rule.origin = 'custom';
      context.row.dataset.proto = context.rule.protocol;
    } else if (toggleEl) {
      context.rule.enabled = toggleEl.checked;
      context.rule.origin = 'custom';
      context.row.dataset.enabled = context.rule.enabled ? 'true' : 'false';
      context.row.classList.toggle('is-disabled', !context.rule.enabled);
    } else {
      return;
    }

    renderPreviewAll();
    saveState();
  }

  function handleDocumentClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;

    const schemeCard = target.closest('.scheme-card');
    if (schemeCard) {
      setScheme(schemeCard.dataset.scheme);
      return;
    }

    const sampleRow = target.closest('.sample-row');
    if (sampleRow) {
      const model = sampleRow.dataset.model || '';
      state.testModel = model;
      if (els.modelInput) els.modelInput.value = model;
      renderResult();
      saveState();
      return;
    }

    const actionEl = target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;

    if (action === 'add-rule') {
      const scope = actionEl.dataset.scope === 'provider' ? 'provider' : 'global';
      const rules = getRules(scope);
      const rule = makeRule('', 'chat_completions', 'custom');
      rules.push(rule);
      renderRuleList(scope);
      renderPreviewAll();
      saveState();

      const listEl = scope === 'global' ? els.globalRuleList : els.providerRuleList;
      if (listEl) {
        const rows = listEl.querySelectorAll('.rule-row');
        const lastRow = rows[rows.length - 1];
        const input = lastRow ? lastRow.querySelector('.prefix-input') : null;
        if (input && typeof input.focus === 'function') input.focus();
      }
      return;
    }

    const row = actionEl.closest('.rule-row');
    const listEl = actionEl.closest('.rule-list');
    if (!row || !listEl) return;
    const scope = listEl.dataset.scope === 'provider' ? 'provider' : 'global';
    const rules = getRules(scope);
    const index = rules.findIndex((item) => item.id === row.dataset.ruleId);
    if (index < 0) return;

    if (action === 'delete') {
      rules.splice(index, 1);
    } else if (action === 'move-up' && index > 0) {
      const previous = rules[index - 1];
      rules[index - 1] = rules[index];
      rules[index] = previous;
    } else if (action === 'move-down' && index < rules.length - 1) {
      const next = rules[index + 1];
      rules[index + 1] = rules[index];
      rules[index] = next;
    } else {
      return;
    }

    renderRuleList(scope);
    renderPreviewAll();
    saveState();
  }

  function handleProviderChange() {
    const value = els.providerSelect.value;
    state.activeProvider = PROVIDER_MAP[value] ? value : 'openai';
    renderRuleList('provider');
    renderPreviewAll();
    saveState();
  }

  function handlePresetChange() {
    const value = els.presetSelect.value;
    if (value === 'custom') return;
    if (!PRESET_DEFS[value]) return;
    state.globalRules = rulesFromPreset(value);
    renderRuleList('global');
    renderPreviewAll();
    saveState();
  }

  function handleModelInput() {
    state.testModel = els.modelInput.value;
    renderResult();
    saveState();
  }

  function handleExplicitChange() {
    const value = els.explicitProtocol.value;
    state.explicitProtocol = value === 'auto' || PROTOCOL_MAP[value] ? value : 'auto';
    renderPreviewAll();
    saveState();
  }

  function handleThemeClick() {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    applyTheme();
    saveState();
  }

  function copyJson() {
    const text = els.configJson ? els.configJson.textContent || '' : '';
    const button = els.copyJsonButton;
    const restore = (label) => {
      if (!button) return;
      button.textContent = label;
      window.setTimeout(() => {
        if (button) button.textContent = '复制 JSON';
      }, 1600);
    };

    const fallback = () => {
      try {
        const range = document.createRange();
        range.selectNodeContents(els.configJson);
        const selection = window.getSelection();
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
        restore('已选中文本，按 Ctrl+C 复制');
      } catch (error) {
        restore('请手动复制');
      }
    };

    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      navigator.clipboard.writeText(text).then(
        () => restore('已复制'),
        () => fallback(),
      );
    } else {
      fallback();
    }
  }

  function resetDemo() {
    state = createDefaultState();
    saveState();
    if (els.modelInput) els.modelInput.value = state.testModel;
    if (els.explicitProtocol) els.explicitProtocol.value = state.explicitProtocol;
    if (els.providerSelect) els.providerSelect.value = state.activeProvider;
    renderAll();
  }

  // ─── 初始化 ────────────────────────────────────────────────

  function bindEvents() {
    document.addEventListener('click', handleDocumentClick);

    if (els.globalRuleList) {
      els.globalRuleList.addEventListener('input', handleRuleInput);
      els.globalRuleList.addEventListener('change', handleRuleChange);
    }
    if (els.providerRuleList) {
      els.providerRuleList.addEventListener('input', handleRuleInput);
      els.providerRuleList.addEventListener('change', handleRuleChange);
    }

    if (els.providerSelect) els.providerSelect.addEventListener('change', handleProviderChange);
    if (els.presetSelect) els.presetSelect.addEventListener('change', handlePresetChange);
    if (els.modelInput) els.modelInput.addEventListener('input', handleModelInput);
    if (els.explicitProtocol) els.explicitProtocol.addEventListener('change', handleExplicitChange);
    if (els.themeToggle) els.themeToggle.addEventListener('click', handleThemeClick);
    if (els.copyJsonButton) els.copyJsonButton.addEventListener('click', copyJson);
    if (els.resetButton) els.resetButton.addEventListener('click', resetDemo);
  }

  function init() {
    if (initialized) return;
    initialized = true;
    els = {
      globalPanel: document.getElementById('global-rules-panel'),
      providerPanel: document.getElementById('provider-rules-panel'),
      globalRuleList: document.getElementById('global-rule-list'),
      providerRuleList: document.getElementById('provider-rule-list'),
      providerSelect: document.getElementById('provider-select'),
      presetSelect: document.getElementById('preset-select'),
      modelInput: document.getElementById('model-input'),
      explicitProtocol: document.getElementById('explicit-protocol'),
      resultCard: document.getElementById('result-card'),
      sampleList: document.getElementById('sample-list'),
      configJson: document.getElementById('config-json'),
      copyJsonButton: document.getElementById('copy-json'),
      resetButton: document.getElementById('reset-demo'),
      themeToggle: document.getElementById('theme-toggle'),
      themeLabel: document.getElementById('theme-label'),
    };

    state = loadState() || createDefaultState();

    if (els.modelInput) els.modelInput.value = state.testModel;
    if (els.explicitProtocol) els.explicitProtocol.value = state.explicitProtocol;
    if (els.providerSelect) els.providerSelect.value = state.activeProvider;

    bindEvents();
    renderAll();

    // 供验证脚本 / 调试查看内部状态；不影响界面。
    window.__prefixRoutingDemo = {
      getState: function () {
        return state;
      },
      resolve: function (modelId) {
        return resolveProtocol(state, modelId);
      },
      PRESET_DEFS: PRESET_DEFS,
      PROTOCOLS: PROTOCOLS,
      PROVIDERS: PROVIDERS,
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
