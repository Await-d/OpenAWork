/**
 * OpenAWork · 方案 2 画布工作台原型脚本
 *
 * 纯静态演示（无构建、无外部依赖）：
 *   - 对话视图：只保留一条 40px 的「工作流画布」入口条 + 一键重试，其余空间全部还给对话。
 *   - 画布视图：Home 风格的真画布 —— 点阵纸面、可拖拽阶段节点卡片、
 *     彩色分组面板（阻塞与诊断 / 执行明细 / 团队动态）、SVG 动态连线、
 *     缩放平移、画布地图（小地图 + 视口框）与节点详情浮层。
 *
 * 所有数据与重试流程均为前端模拟，不代表后端契约。
 */
(() => {
  'use strict';

  // ─── 工具 ──────────────────────────────────────────────────────────
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => {
      switch (char) {
        case '&':
          return '&amp;';
        case '<':
          return '&lt;';
        case '>':
          return '&gt;';
        case '"':
          return '&quot;';
        default:
          return '&#39;';
      }
    });
  }

  function paragraphs(text) {
    return String(text ?? '')
      .split(/\n{2,}/)
      .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br />')}</p>`)
      .join('');
  }

  function currentTimeLabel() {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function prefersReducedMotion() {
    return (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  // ─── 数据模型 ──────────────────────────────────────────────────────
  const WORLD_W = 1180;
  const WORLD_H = 680;

  const LAYERS = [
    {
      id: 'reception',
      label: '接待层',
      code: 'RE',
      role: '需求接待',
      tone: 'sky',
      desc: '承接用户输入，整理上下文并把需求派发给规划层。',
    },
    {
      id: 'pm1',
      label: '规划层',
      code: 'PM1',
      role: '任务规划',
      tone: 'lilac',
      desc: '把需求拆解为可执行的任务清单，并生成交接单。',
    },
    {
      id: 'pm2',
      label: '管控层',
      code: 'PM2',
      role: '质量管控',
      tone: 'amber',
      desc: '审核规划产出与执行结果，控制重试、暂停与回退。',
    },
    {
      id: 'executor',
      label: '执行层',
      code: 'EX',
      role: '执行落地',
      tone: 'mint',
      desc: '按任务清单并行执行，产出代码、样式与文档。',
    },
    {
      id: 'tester',
      label: '测试层',
      code: 'QA',
      role: '验证测试',
      tone: 'sky',
      desc: '运行测试与回归检查，汇总通过率与阻塞问题。',
    },
    {
      id: 'reviewer',
      label: '评审层',
      code: 'RV',
      role: '交付评审',
      tone: 'slate',
      desc: '复核交付质量并生成评审结论与产出清单。',
    },
  ];
  const LAYER_MAP = Object.fromEntries(LAYERS.map((layer) => [layer.id, layer]));

  const GRIP_SVG =
    '<svg viewBox="0 0 10 12" fill="currentColor" aria-hidden="true"><circle cx="2.5" cy="2" r="1.1"/><circle cx="7.5" cy="2" r="1.1"/><circle cx="2.5" cy="6" r="1.1"/><circle cx="7.5" cy="6" r="1.1"/><circle cx="2.5" cy="10" r="1.1"/><circle cx="7.5" cy="10" r="1.1"/></svg>';

  const LIVE_SCRIPTS = {
    reception: ['正在汇总交付摘要'],
    pm1: ['正在读取接待摘要', '正在生成任务拆分', '正在校验子任务字段', '正在生成交接单'],
    pm2: ['正在审核规划产出', '正在校验约束与依赖', '正在准备分派执行层'],
    executor: ['正在并行执行 3 项子任务', '正在合并执行结果'],
    tester: ['正在运行回归用例', '正在复检阻塞项'],
    reviewer: ['正在复核交付物', '正在生成评审结论'],
  };

  function livePhrase(nodeId, progress) {
    const script = LIVE_SCRIPTS[nodeId] || ['正在处理'];
    const index = Math.min(script.length - 1, Math.floor((progress / 100) * script.length));
    return `${script[index]}…`;
  }

  const NODE_W = 164;
  const NODE_H = 352;
  const FEED_W = 1084;

  const DEFAULT_LAYOUT = {
    reception: { x: 48, y: 104 },
    pm1: { x: 232, y: 104 },
    pm2: { x: 416, y: 104 },
    executor: { x: 600, y: 104 },
    tester: { x: 784, y: 104 },
    reviewer: { x: 968, y: 104 },
    feed: { x: 48, y: 472 },
  };

  const CARD_FALLBACK = {
    reception: { w: NODE_W, h: NODE_H },
    pm1: { w: NODE_W, h: NODE_H },
    pm2: { w: NODE_W, h: NODE_H },
    executor: { w: NODE_W, h: NODE_H },
    tester: { w: NODE_W, h: NODE_H },
    reviewer: { w: NODE_W, h: NODE_H },
    feed: { w: FEED_W, h: 180 },
  };

  const INITIAL_EVENTS = [
    {
      id: 'ev-1',
      time: '14:40',
      nodeId: 'reception',
      tone: 'info',
      title: '会话已创建',
      summary: 'Team b log · 主会话「首页改版方案」已建立',
      eventLabel: 'session.created',
      actions: [],
    },
    {
      id: 'ev-2',
      time: '14:40',
      nodeId: 'reception',
      tone: 'info',
      title: '已执行 reply_direct',
      summary: '解析需求并生成 3 条规划提示',
      eventLabel: '会话更新',
      actions: ['reply_direct'],
    },
    {
      id: 'ev-3',
      time: '14:40',
      nodeId: 'reception',
      tone: 'info',
      title: '会话状态已更新',
      summary: '接待摘要已写入对话流，移交规划层',
      eventLabel: '会话更新',
      actions: [],
    },
    {
      id: 'ev-4',
      time: '14:41',
      nodeId: 'pm1',
      tone: 'info',
      title: '已执行 reply_direct',
      summary: '尝试生成任务拆分（第 1 次）',
      eventLabel: '会话更新',
      actions: ['reply_direct'],
    },
    {
      id: 'ev-5',
      time: '14:41',
      nodeId: 'pm1',
      tone: 'danger',
      title: '规划生成失败',
      summary: 'workflow_empty-output：finishReason=error（第 1 次）',
      eventLabel: 'handoff.failed',
      actions: ['可重试'],
    },
    {
      id: 'ev-6',
      time: '14:41',
      nodeId: 'pm1',
      tone: 'danger',
      title: '规划生成失败',
      summary: 'workflow_empty-output：finishReason=error（第 2 次）',
      eventLabel: 'handoff.failed',
      actions: ['可重试'],
    },
    {
      id: 'ev-7',
      time: '14:42',
      nodeId: 'pm1',
      tone: 'danger',
      title: '规划生成失败',
      summary: 'workflow_empty-output：finishReason=error（第 3 次）',
      eventLabel: 'handoff.failed',
      actions: ['可重试'],
    },
    {
      id: 'ev-8',
      time: '14:42',
      nodeId: 'pm1',
      tone: 'warning',
      title: '错误已归并',
      summary: '3 条失败归入「工作流输出为空」分组，等待处置',
      eventLabel: '诊断摘要',
      actions: [],
    },
    {
      id: 'ev-9',
      time: '14:42',
      nodeId: 'pm2',
      tone: 'warning',
      title: '等待规划输入',
      summary: '上游规划层未产出可执行任务，管控暂未启动',
      eventLabel: '状态同步',
      actions: [],
    },
    {
      id: 'ev-10',
      time: '14:42',
      nodeId: 'reception',
      tone: 'info',
      title: '已同步会话进展',
      summary: '任务总数 0 · 完成率 0% · 3 个活动交待在等待结果',
      eventLabel: '会话更新',
      actions: [],
    },
    {
      id: 'ev-11',
      time: '14:42',
      nodeId: 'pm1',
      tone: 'info',
      title: '已执行 reply_direct',
      summary: '第 2 次重试仍失败，等待人工处置',
      eventLabel: '会话更新',
      actions: ['reply_direct'],
    },
    {
      id: 'ev-12',
      time: '14:42',
      nodeId: 'reception',
      tone: 'danger',
      title: '阻塞提示已更新',
      summary: '阻塞点位于规划环节，不是需求本身的问题',
      eventLabel: '状态同步',
      actions: [],
    },
  ];

  const INITIAL_FAILURES = [
    {
      id: 'fail-1',
      nodeId: 'pm1',
      layerLabel: '规划层',
      attempt: 1,
      category: '工作流输出为空',
      message: 'planning-generation-failed workflow_empty-output finishReason=error',
    },
    {
      id: 'fail-2',
      nodeId: 'pm1',
      layerLabel: '规划层',
      attempt: 2,
      category: '工作流输出为空',
      message: 'planning-generation-failed workflow_empty-output finishReason=error',
    },
    {
      id: 'fail-3',
      nodeId: 'pm1',
      layerLabel: '规划层',
      attempt: 3,
      category: '工作流输出为空',
      message: 'planning-generation-failed workflow_empty-output finishReason=error',
    },
  ];

  const INITIAL_MESSAGES = [
    {
      id: 'm-1',
      role: 'user',
      time: '14:40',
      text: '帮我把「b log」的首页改版先出一版方案，顺便核对一下现有任务流。',
    },
    {
      id: 'm-2',
      role: 'agent',
      layerId: 'reception',
      author: '接待层',
      time: '14:40',
      text: '收到，我先梳理一下这次需求的范围。\n\n当前进度：任务总数 0，已完成 0，完成率 0%。还有可执行任务被阻塞：有 3 个活动交待在等待结果。\n\n阻塞点在规划环节——规划输出连续为空，不是需求本身的问题。下一步会重试规划生成；如果仍然失败，可以在工作流画布中查看诊断并一键重试。',
    },
    {
      id: 'm-3',
      role: 'agent',
      layerId: 'pm1',
      author: '规划层',
      time: '14:42',
      text: '任务拆分暂未产出：workflow_empty-output（finishReason=error）。已归并 3 条失败记录，等待重试或人工处置。',
    },
  ];

  function cloneLayout() {
    return Object.fromEntries(
      Object.entries(DEFAULT_LAYOUT).map(([key, value]) => [key, { ...value }]),
    );
  }

  function createInitialLayerMessages() {
    return {
      reception: [
        {
          id: 'lm-r1',
          time: '14:40',
          author: '接待层',
          tag: '进度',
          text: '收到，先梳理需求范围：任务总数 0，完成率 0%，3 个活动交待在等待结果。',
        },
        {
          id: 'lm-r2',
          time: '14:40',
          author: '接待层',
          tag: '阻塞',
          text: '阻塞点在规划环节——规划输出连续为空，不是需求本身的问题。',
        },
      ],
      pm1: [
        {
          id: 'lm-p1',
          time: '14:41',
          author: '规划层',
          tag: '失败',
          text: '第 1 次生成任务拆分：workflow_empty-output（finishReason=error）。',
        },
        {
          id: 'lm-p2',
          time: '14:42',
          author: '规划层',
          tag: '阻塞',
          text: '连续 3 次规划失败，已归并失败记录，等待重试或人工处置。',
        },
      ],
      pm2: [
        {
          id: 'lm-m1',
          time: '14:42',
          author: '管控层',
          tag: '阻塞',
          text: '上游规划层未产出可执行任务，管控暂未启动。',
        },
      ],
      executor: [],
      tester: [],
      reviewer: [],
    };
  }

  function createInitialLayerDetails() {
    return {
      reception: [
        { id: 'd-r1', label: '会话摘要', status: 'done' },
        { id: 'd-r2', label: '路由派发 → 规划层', status: 'done' },
      ],
      pm1: [
        { id: 'd-p1', label: '任务拆分（3 条）', status: 'failed' },
        { id: 'd-p2', label: '生成交接单', status: 'waiting' },
      ],
      pm2: [
        { id: 'd-m1', label: '审核规划产出', status: 'waiting' },
        { id: 'd-m2', label: '分派执行层', status: 'waiting' },
      ],
      tester: [
        { id: 'd-q1', label: '回归用例 12 / 12', status: 'idle' },
        { id: 'd-q2', label: '阻塞复检', status: 'idle' },
      ],
      reviewer: [
        { id: 'd-v1', label: '评审交付物', status: 'idle' },
        { id: 'd-v2', label: '产出清单（3 个文件）', status: 'idle' },
      ],
    };
  }

  function createInitialState() {
    return {
      view: 'board', // 'before' | 'board'
      appView: 'chat', // 'chat' | 'canvas'
      chatDockOpen: typeof window === 'undefined' ? true : window.innerWidth > 1280,
      mode: 'light',
      selectedNodeId: null,
      inspectorOpen: false,
      feedFilter: 'all',
      hoverNodeId: null,
      dragGuides: null,
      draggingCardId: null,
      canvasView: { panX: 0, panY: 0, scale: 1, fitMode: true },
      layout: cloneLayout(),
      nodes: {
        reception: { status: 'done', progress: 100 },
        pm1: { status: 'failed', progress: 0 },
        pm2: { status: 'waiting', progress: 0 },
        executor: { status: 'waiting', progress: 0 },
        tester: { status: 'idle', progress: 0 },
        reviewer: { status: 'idle', progress: 0 },
      },
      failures: INITIAL_FAILURES.map((item) => ({ ...item })),
      events: INITIAL_EVENTS.map((item) => ({ ...item, actions: [...item.actions] })),
      messages: INITIAL_MESSAGES.map((item) => ({ ...item })),
      layerMessages: createInitialLayerMessages(),
      layerDetails: createInitialLayerDetails(),
      lanes: [],
      legacyDiagCollapsed: false,
      legacyDynExpanded: false,
      running: false,
      timers: [],
      toastTimer: null,
    };
  }

  let state = createInitialState();
  let layoutRaf = 0;
  let suppressClickUntil = 0;
  let spacePan = false;
  let viewAnimTimer = 0;

  // ─── 定时器与派生态 ────────────────────────────────────────────────
  function clearTimers() {
    for (const id of state.timers) {
      clearTimeout(id);
      clearInterval(id);
    }
    state.timers = [];
  }

  function schedule(fn, ms) {
    const id = setTimeout(() => {
      state.timers = state.timers.filter((timerId) => timerId !== id);
      fn();
    }, ms);
    state.timers.push(id);
    return id;
  }

  function liveState() {
    if (state.failures.length > 0) return 'blocked';
    if (state.running || LAYERS.some((layer) => state.nodes[layer.id].status === 'running'))
      return 'running';
    if (LAYERS.every((layer) => state.nodes[layer.id].status === 'done')) return 'done';
    return 'idle';
  }

  function summaryText() {
    const failedNode = LAYERS.find((layer) => state.nodes[layer.id].status === 'failed');
    if (state.failures.length > 0) {
      return `${failedNode ? failedNode.label : '节点'}阻塞 · ${state.failures.length} 项失败`;
    }
    const running = LAYERS.filter((layer) => state.nodes[layer.id].status === 'running');
    if (running.length > 0) return `运行中 · ${running.map((layer) => layer.label).join('、')}`;
    const doneCount = LAYERS.filter((layer) => state.nodes[layer.id].status === 'done').length;
    if (doneCount === LAYERS.length) return `全部完成 · ${doneCount} / ${LAYERS.length} 节点`;
    return `进行中 · ${doneCount} / ${LAYERS.length} 节点`;
  }

  function nodeStatusText(nodeId) {
    const node = state.nodes[nodeId];
    const failCount = state.failures.filter((item) => item.nodeId === nodeId).length;
    switch (node.status) {
      case 'done':
        return '已完成';
      case 'failed':
        return failCount > 0 ? `阻塞 · ${failCount} 项失败` : '失败';
      case 'running':
        return `运行中 ${node.progress}%`;
      case 'waiting':
        return '等待上游';
      default:
        return '待命';
    }
  }

  function nodeIcon(status) {
    switch (status) {
      case 'done':
        return '✓';
      case 'failed':
        return '!';
      case 'running':
        return '<span class="cv-spinner" aria-hidden="true"></span>';
      case 'waiting':
        return '◌';
      default:
        return '·';
    }
  }

  function laneStatusText(lane) {
    if (lane.status === 'done') return '已完成';
    if (lane.status === 'running') return `执行中 ${lane.progress}%`;
    return '等待执行';
  }

  // ─── 消息流（对话视图与画布内对话面板共用同一份消息） ──────────
  function messagesHtml() {
    return state.messages
      .map((message) => {
        if (message.role === 'user') {
          return `<div class="msg msg--user">
            <div class="msg__bubble">${escapeHtml(message.text).replace(/\n/g, '<br />')}</div>
            <span class="msg__time">${escapeHtml(message.time)}</span>
          </div>`;
        }
        const layer = LAYER_MAP[message.layerId] || { role: '' };
        return `<div class="msg msg--agent" data-layer="${escapeHtml(message.layerId || '')}">
          <span class="msg__avatar" aria-hidden="true">${escapeHtml(String(message.author || 'AI').slice(0, 1))}</span>
          <div class="msg__body">
            <div class="msg__meta">
              <strong>${escapeHtml(message.author)}</strong>
              ${layer.role ? `<span class="msg__role">${escapeHtml(layer.role)}</span>` : ''}
              <time>${escapeHtml(message.time)}</time>
            </div>
            <div class="msg__content">${paragraphs(message.text)}</div>
          </div>
        </div>`;
      })
      .join('');
  }

  function renderMessages() {
    const markup = messagesHtml();
    for (const selector of ['#messageList', '#cvChatMessageList']) {
      const list = $(selector);
      if (list) list.innerHTML = markup;
    }
  }

  function scrollMessagesToBottom() {
    for (const selector of ['#conversationScroll', '#cvChatScroll']) {
      const scroll = $(selector);
      if (scroll) scroll.scrollTop = scroll.scrollHeight;
    }
  }

  function sendMessage(sourceSelector = '#composerInput') {
    const input = $(sourceSelector);
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    const time = currentTimeLabel();
    state.messages.push({ id: `m-${Date.now()}`, role: 'user', time, text });
    state.layerMessages.reception.push({
      id: `lm-u-${Date.now()}`,
      time,
      author: '你',
      role: 'user',
      tag: '提问',
      text,
    });
    for (const selector of ['#composerInput', '#cvChatInput']) {
      const field = $(selector);
      if (field) field.value = '';
    }
    renderMessages();
    scrollMessagesToBottom();
    if (state.view === 'board' && state.appView === 'canvas') renderCanvas();
  }

  // ─── 对话区画布入口条 ─────────────────────────────────────────────
  function miniBarsHtml() {
    return LAYERS.map((layer) => `<i data-status="${state.nodes[layer.id].status}"></i>`).join('');
  }

  function renderEntry() {
    const host = $('#entrySlot');
    if (!host) return;
    if (state.view !== 'board') {
      host.innerHTML = '';
      return;
    }
    const live = liveState();
    const latest = state.events[state.events.length - 1];
    const latestLayer = latest ? LAYER_MAP[latest.nodeId] : null;
    const ticker = latest
      ? `<span class="cv-entry__ticker">
          <time>${escapeHtml(latest.time)}</time>
          <span class="cv-chip" data-node="${escapeHtml(latest.nodeId)}">${escapeHtml(latestLayer?.label || latest.nodeId)}</span>
          <span class="cv-entry__latest">${escapeHtml(latest.title)}</span>
        </span>`
      : '<span class="cv-entry__ticker"></span>';

    host.innerHTML = `<section class="cv-entry" aria-label="工作流画布入口">
      <button type="button" class="cv-entry__main" data-action="open-canvas" aria-label="打开工作流画布">
        <span class="cv-live-dot" data-state="${live}" aria-hidden="true"></span>
        <span class="cv-entry__title">工作流画布</span>
        <span class="cv-entry__mini" aria-hidden="true">${miniBarsHtml()}</span>
        <span class="cv-entry__summary">${escapeHtml(summaryText())}</span>
      </button>
      ${ticker}
      ${
        state.failures.length > 0
          ? `<button type="button" class="cv-entry__retry" data-action="retry">↻ 重试</button>`
          : ''
      }
      <button type="button" class="cv-entry__open" data-action="open-canvas">打开画布 →</button>
    </section>`;
  }

  // ─── 画布：卡片渲染 ───────────────────────────────────────────────
  function cardStyle(id, width) {
    const pos = state.layout[id] || { x: 0, y: 0 };
    const widthRule = width ? `width:${width}px;` : '';
    return `left:${pos.x}px;top:${pos.y}px;${widthRule}`;
  }

  function nodeCardHtml(layer) {
    const node = state.nodes[layer.id];
    const layerEvents = state.events.filter((event) => event.nodeId === layer.id);
    const latestEvent = layerEvents[layerEvents.length - 1];
    const messages = state.layerMessages[layer.id] || [];
    const recentMessages = messages.slice(-2);
    const failCount = state.failures.filter((item) => item.nodeId === layer.id).length;
    const selected = state.selectedNodeId === layer.id && state.inspectorOpen;
    const progress =
      node.status === 'done'
        ? 100
        : node.status === 'failed'
          ? 100
          : node.status === 'running'
            ? node.progress
            : 0;
    const badge =
      failCount > 0
        ? `<span class="cv-node__badge" aria-label="${failCount} 项失败">${failCount}</span>`
        : '';
    const statusText = nodeStatusText(layer.id);
    const latestTime = messages[messages.length - 1]?.time || latestEvent?.time || '—';
    const messagesHtml = recentMessages.length
      ? `<div class="cv-node__messages" aria-label="${escapeHtml(layer.label)}消息">
          ${recentMessages
            .map(
              (
                message,
              ) => `<div class="cv-msg${message.live ? ' cv-msg--live' : ''}" data-role="${escapeHtml(message.role || 'agent')}"${message.live ? ' data-live="true"' : ''}>
                <div class="cv-msg__meta">
                  <time>${escapeHtml(message.time)}</time>
                  ${
                    message.role === 'user'
                      ? '<span class="cv-msg__who">你</span>'
                      : message.tag
                        ? `<span class="cv-msg__tag" data-tag="${escapeHtml(message.tag)}">${escapeHtml(message.tag)}</span>`
                        : ''
                  }
                </div>
                <p class="cv-msg__text">${escapeHtml(message.text)}</p>
              </div>`,
            )
            .join('')}
          ${
            messages.length > recentMessages.length
              ? `<span class="cv-node__more">还有 ${messages.length - recentMessages.length} 条消息 · 点击查看</span>`
              : ''
          }
        </div>`
      : `<div class="cv-node__messages cv-node__messages--empty" aria-label="${escapeHtml(layer.label)}消息">
          <div class="cv-node__empty-msg"><strong>暂无消息</strong><span>等待上游交接后展示</span></div>
        </div>`;

    return `<article class="cv-card cv-node cv-tone-${layer.tone}${selected ? ' is-selected' : ''}" data-card-id="${layer.id}" data-node-id="${layer.id}" data-status="${node.status}" style="${cardStyle(layer.id, NODE_W)};height:${NODE_H}px" tabindex="0" role="button" aria-pressed="${selected}" aria-label="${escapeHtml(layer.label)}，${escapeHtml(statusText)}，${messages.length} 条消息，点击查看详情，可拖动">
      <div class="cv-node__top">
        <span class="cv-node__mark" aria-hidden="true">${nodeIcon(node.status)}</span>
        <span class="cv-node__name">${escapeHtml(layer.label)}</span>
        ${badge}
      </div>
      <div class="cv-node__sub">
        <span class="cv-node__code">${escapeHtml(layer.code)}</span>
        <span class="cv-node__role">${escapeHtml(layer.role)}</span>
      </div>
      <div class="cv-node__status" data-status="${node.status}">${escapeHtml(statusText)}</div>
      ${messagesHtml}
      ${nodeDiagHtml(layer.id)}
      ${nodeDetailsHtml(layer.id)}
      <div class="cv-node__foot">
        <span>${messages.length} 消息 · ${layerEvents.length} 动态</span>
        <span class="cv-node__foot-right">
          <time>${escapeHtml(latestTime)}</time>
          <span class="cv-node__grip" aria-hidden="true">${GRIP_SVG}</span>
        </span>
      </div>
      <span class="cv-node__bar" aria-hidden="true"><i style="width:${progress}%"></i></span>
    </article>`;
  }

  function detailStateText(status, progress) {
    if (status === 'done') return '完成';
    if (status === 'failed') return '阻塞';
    if (status === 'running') return `进行中 ${progress}%`;
    if (status === 'waiting') return '等待';
    return '待命';
  }

  function detailRowHtml(row, options = {}) {
    const status = row.status || 'idle';
    const progress = typeof row.progress === 'number' ? row.progress : status === 'done' ? 100 : 0;
    const idAttr = options.detailId ? ` data-detail-id="${escapeHtml(options.detailId)}"` : '';
    const mark =
      status === 'done'
        ? '✓'
        : status === 'failed'
          ? '!'
          : status === 'running'
            ? '<span class="cv-spinner" aria-hidden="true"></span>'
            : '·';
    return `<div class="cv-detail-row"${idAttr} data-status="${status}">
      <span class="cv-detail-row__mark" aria-hidden="true">${mark}</span>
      <div class="cv-detail-row__body">
        <div class="cv-detail-row__top">
          <span class="cv-detail-row__label">${escapeHtml(row.label || row.name || '')}</span>
          <span class="cv-detail-row__state">${escapeHtml(detailStateText(status, progress))}</span>
        </div>
        <span class="cv-detail-row__bar" aria-hidden="true"><i style="width:${progress}%"></i></span>
      </div>
    </div>`;
  }

  function nodeDiagHtml(layerId) {
    const failures = state.failures.filter((item) => item.nodeId === layerId);
    if (failures.length === 0) {
      return `<div class="cv-node__diag cv-node__diag--clear" aria-label="诊断 · 无阻塞"><span aria-hidden="true">✓</span><span>诊断 · 无阻塞</span></div>`;
    }
    const first = failures[0];
    return `<div class="cv-node__diag" role="group" aria-label="${escapeHtml(LAYER_MAP[layerId]?.label || layerId)} 错误诊断">
      <div class="cv-node__diag-head">
        <span class="cv-node__diag-icon" aria-hidden="true">⚠</span>
        <strong>诊断 · ${failures.length} 项失败</strong>
      </div>
      <p class="cv-node__diag-msg" title="${escapeHtml(first.message)}">${escapeHtml(first.category)}：${escapeHtml(first.message)}</p>
      <div class="cv-node__diag-actions">
        <button type="button" class="cv-btn cv-btn--primary cv-btn--xs" data-action="retry">↻ 重试</button>
        <button type="button" class="cv-btn cv-btn--xs" data-action="dismiss-failures" data-node-id="${escapeHtml(layerId)}">关闭全部</button>
      </div>
    </div>`;
  }

  function nodeDetailsHtml(layerId) {
    if (layerId === 'executor') {
      if (state.lanes.length === 0) {
        return `<div class="cv-node__details">
          <div class="cv-details__label">执行明细</div>
          <div class="cv-details__empty">等待规划产出 · 待分派</div>
        </div>`;
      }
      return `<div class="cv-node__details">
        <div class="cv-details__label">执行明细 · ${state.lanes.length} 路并行</div>
        <div class="cv-details__rows">
          ${state.lanes
            .map((lane) =>
              detailRowHtml(
                { label: lane.name, status: lane.status, progress: lane.progress },
                { showBar: true, detailId: lane.id },
              ),
            )
            .join('')}
        </div>
      </div>`;
    }
    const rows = state.layerDetails[layerId] || [];
    return `<div class="cv-node__details">
      <div class="cv-details__label">执行明细</div>
      ${
        rows.length > 0
          ? `<div class="cv-details__rows">${rows.map((row) => detailRowHtml(row)).join('')}</div>`
          : `<div class="cv-details__empty">暂无执行明细</div>`
      }
    </div>`;
  }

  function feedEvents() {
    const present = LAYERS.filter((layer) =>
      state.events.some((event) => event.nodeId === layer.id),
    );
    if (state.feedFilter !== 'all' && !present.some((layer) => layer.id === state.feedFilter)) {
      state.feedFilter = 'all';
    }
    const filtered = state.events
      .filter((event) => state.feedFilter === 'all' || event.nodeId === state.feedFilter)
      .slice()
      .reverse();
    return { present, filtered };
  }

  function feedPanelHtml() {
    const { present, filtered } = feedEvents();
    const filters = [
      `<button type="button" class="cv-filter" data-action="feed-filter" data-filter="all" aria-pressed="${state.feedFilter === 'all'}" aria-label="全部动态，共 ${state.events.length} 条">全部</button>`,
      ...present.map((layer) => {
        const count = state.events.filter((event) => event.nodeId === layer.id).length;
        return `<button type="button" class="cv-filter" data-action="feed-filter" data-filter="${layer.id}" aria-pressed="${state.feedFilter === layer.id}" aria-label="${escapeHtml(layer.label)}，${count} 条动态">${escapeHtml(layer.label)}</button>`;
      }),
    ].join('');

    const liveLayer = LAYERS.find((layer) => state.nodes[layer.id].status === 'running');
    const liveProgress = liveLayer ? state.nodes[liveLayer.id].progress : 0;
    const liveText = liveLayer
      ? `实时 · ${liveLayer.label}：${livePhrase(liveLayer.id, liveProgress)} ${liveProgress}%`
      : '';

    const items = filtered
      .map((event) => {
        const layer = LAYER_MAP[event.nodeId];
        return `<button type="button" class="cv-feed__item" data-tone="${escapeHtml(event.tone)}" data-action="locate-node" data-node-id="${escapeHtml(event.nodeId)}">
          <span class="cv-feed__dot" aria-hidden="true"></span>
          <span class="cv-feed__body">
            <span class="cv-feed__meta">
              <time>${escapeHtml(event.time)}</time>
              <span class="cv-chip" data-node="${escapeHtml(event.nodeId)}">${escapeHtml(layer?.label || event.nodeId)}</span>
              <span class="cv-feed__type">${escapeHtml(event.eventLabel)}</span>
            </span>
            <strong class="cv-feed__title">${escapeHtml(event.title)}${event.count > 1 ? ` ×${event.count}` : ''}</strong>
            <span class="cv-feed__summary">${escapeHtml(event.summary)}</span>
          </span>
        </button>`;
      })
      .join('');

    return `<article class="cv-card cv-panel cv-tone-lilac cv-feed-global" data-card-id="feed" data-kind="panel" style="${cardStyle('feed', FEED_W)}">
      <header class="cv-panel__head" data-drag-handle>
        <span class="cv-panel__dot" aria-hidden="true"></span>
        <h3 class="cv-panel__title">团队动态</h3>
        <span class="cv-panel__count">${state.events.length}</span>
        <span class="cv-panel__hint">全局事件流 · 最新在前 · 点击动态定位层级</span>
        <span class="cv-panel__grip" aria-hidden="true">${GRIP_SVG}</span>
      </header>
      <div class="cv-feed__filters" role="group" aria-label="按层级筛选动态">${filters}</div>
      <div class="cv-feed__live" id="cvFeedLive"${liveLayer ? '' : ' hidden'}>
        <span class="cv-feed__live-dot" aria-hidden="true"></span>
        <span class="cv-feed__live-text" id="cvFeedLiveText">${escapeHtml(liveText)}</span>
        <span class="cv-feed__live-bar" aria-hidden="true"><i id="cvFeedLiveBar" style="width:${liveProgress}%"></i></span>
      </div>
      <div class="cv-feed__list cv-feed__list--global" id="cvFeedList" aria-label="团队动态列表">${items}</div>
    </article>`;
  }

  function canvasCardsHtml() {
    return [...LAYERS.map(nodeCardHtml), feedPanelHtml()].join('');
  }

  function renderCanvas() {
    if (state.view !== 'board' || state.appView !== 'canvas') return;
    const host = $('#cvCardsHost');
    if (!host) return;
    host.innerHTML = canvasCardsHtml();
    const feedList = $('#cvFeedList');
    if (feedList) feedList.scrollTop = 0;
    updateCanvasHud();
    drawCanvasEdges();
    renderMinimap();
    renderInspector();
  }

  // ─── 画布：几何、连线、小地图 ─────────────────────────────────────
  function getCardRect(id) {
    const el = $('#cvCardsHost [data-card-id="' + id + '"]');
    const pos = state.layout[id] || { x: 0, y: 0 };
    const fallback = CARD_FALLBACK[id] || { w: NODE_W, h: NODE_H };
    const w = el && el.offsetWidth ? el.offsetWidth : fallback.w;
    const h = el && el.offsetHeight ? el.offsetHeight : fallback.h;
    return {
      x: pos.x,
      y: pos.y,
      w,
      h,
      cx: pos.x + w / 2,
      cy: pos.y + h / 2,
      right: pos.x + w,
      bottom: pos.y + h,
    };
  }

  function drawCanvasEdges() {
    const svg = $('#cvEdges');
    if (!svg) return;
    svg.setAttribute('viewBox', `0 0 ${WORLD_W} ${WORLD_H}`);
    const hoverId = state.draggingCardId ? null : state.hoverNodeId;
    svg.classList.toggle('has-hover', Boolean(hoverId));
    let markup = '';

    const appendEdge = (from, to, edgeClass, id, hot) => {
      const dx = Math.max(18, Math.abs(to.x - from.x) * 0.5);
      const d = `M ${from.x} ${from.y} C ${from.x + dx} ${from.y}, ${to.x - dx} ${to.y}, ${to.x} ${to.y}`;
      const hotClass = hoverId ? (hot ? ' is-hot' : ' is-dim') : '';
      markup += `<path id="${id}" class="cv-edge ${edgeClass}${hotClass}" d="${d}" />`;
      markup += `<circle class="cv-edge-dot ${edgeClass}${hotClass}" cx="${to.x}" cy="${to.y}" r="2.6" />`;
      if (edgeClass === 'is-running') {
        markup += `<circle class="cv-particle" r="3" aria-hidden="true"><animateMotion dur="1.3s" repeatCount="indefinite"><mpath href="#${id}" /></animateMotion></circle>`;
      }
    };

    for (let index = 0; index < LAYERS.length - 1; index += 1) {
      const source = getCardRect(LAYERS[index].id);
      const target = getCardRect(LAYERS[index + 1].id);
      const sourceStatus = state.nodes[LAYERS[index].id].status;
      const targetStatus = state.nodes[LAYERS[index + 1].id].status;
      let edgeClass = 'is-muted';
      if (targetStatus === 'failed' || sourceStatus === 'failed') edgeClass = 'is-failed';
      else if (targetStatus === 'running') edgeClass = 'is-running';
      else if (targetStatus === 'done') edgeClass = 'is-done';
      const hot = hoverId === LAYERS[index].id || hoverId === LAYERS[index + 1].id;
      appendEdge(
        { x: source.right, y: source.cy },
        { x: target.x, y: target.cy },
        edgeClass,
        `cvEdge-${index}`,
        hot,
      );
    }

    if (state.dragGuides) {
      const guides = state.dragGuides;
      if (guides.x != null) {
        markup += `<line class="cv-guide" x1="${guides.x}" y1="0" x2="${guides.x}" y2="${WORLD_H}" />`;
      }
      if (guides.y != null) {
        markup += `<line class="cv-guide" x1="0" y1="${guides.y}" x2="${WORLD_W}" y2="${guides.y}" />`;
      }
    }

    svg.innerHTML = markup;
  }

  function cardStatusForMinimap(id) {
    if (state.nodes[id]) return state.nodes[id].status;
    return 'idle';
  }

  function renderMinimap() {
    const blocks = $('#cvMinimapBlocks');
    if (!blocks) return;
    const meta = $('#cvMinimapMeta');
    if (meta) meta.textContent = `${LAYERS.length} 节点 · ${state.events.length} 动态`;
    const ids = [...LAYERS.map((layer) => layer.id), 'feed'];
    blocks.innerHTML = ids
      .map((id) => {
        const rect = getCardRect(id);
        const isPanel = !state.nodes[id];
        const label = state.nodes[id] ? LAYER_MAP[id].label : '团队动态';
        const left = (rect.x / WORLD_W) * 100;
        const top = (rect.y / WORLD_H) * 100;
        const width = Math.max(2, (rect.w / WORLD_W) * 100);
        const height = Math.max(2, (rect.h / WORLD_H) * 100);
        const selected = state.inspectorOpen && state.selectedNodeId === id;
        return `<button type="button" class="cv-minimap__block${selected ? ' is-selected' : ''}" data-minimap-id="${id}" data-kind="${isPanel ? 'panel' : 'node'}" data-status="${cardStatusForMinimap(id)}" style="left:${left.toFixed(2)}%;top:${top.toFixed(2)}%;width:${width.toFixed(2)}%;height:${height.toFixed(2)}%" aria-label="定位到${escapeHtml(label)}" title="${escapeHtml(label)}"></button>`;
      })
      .join('');
    updateMinimapViewport();
  }

  function updateMinimapViewport() {
    const stage = $('#cvStage');
    const viewport = $('#cvMinimapViewport');
    if (!stage || !viewport) return;
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh) return;
    const { panX, panY, scale } = state.canvasView;
    const left = Math.max(0, -panX / scale);
    const top = Math.max(0, -panY / scale);
    const right = Math.min(WORLD_W, (sw - panX) / scale);
    const bottom = Math.min(WORLD_H, (sh - panY) / scale);
    if (right <= left || bottom <= top) {
      viewport.style.display = 'none';
      return;
    }
    viewport.style.display = 'block';
    viewport.style.left = `${(left / WORLD_W) * 100}%`;
    viewport.style.top = `${(top / WORLD_H) * 100}%`;
    viewport.style.width = `${((right - left) / WORLD_W) * 100}%`;
    viewport.style.height = `${((bottom - top) / WORLD_H) * 100}%`;
  }

  // ─── 画布：视图变换（平移 / 缩放 / 适应） ─────────────────────────
  function updateZoomLabel() {
    const label = $('#cvZoomValue');
    if (label) label.textContent = `${Math.round(state.canvasView.scale * 100)}%`;
  }

  function clampView() {
    const stage = $('#cvStage');
    if (!stage) return;
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh) return;
    const view = state.canvasView;
    const worldW = WORLD_W * view.scale;
    const worldH = WORLD_H * view.scale;
    const margin = 140;
    view.panX = clamp(view.panX, margin - worldW, sw - margin);
    view.panY = clamp(view.panY, margin - worldH, sh - margin);
  }

  function applyViewTransform() {
    const stage = $('#cvStage');
    const world = $('#cvWorld');
    if (!stage || !world) return;
    const { panX, panY, scale } = state.canvasView;
    world.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
    stage.style.setProperty('--cv-pan-x', `${panX}px`);
    stage.style.setProperty('--cv-pan-y', `${panY}px`);
    stage.style.setProperty('--cv-scale', String(scale));
    updateZoomLabel();
    updateMinimapViewport();
  }

  function animateViewChange(fn) {
    const world = $('#cvWorld');
    if (!world || prefersReducedMotion()) {
      fn();
      return;
    }
    world.classList.add('is-animating');
    fn();
    clearTimeout(viewAnimTimer);
    viewAnimTimer = setTimeout(() => world.classList.remove('is-animating'), 340);
  }

  function fitCanvas(options = {}) {
    const stage = $('#cvStage');
    if (!stage) return;
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh) return;
    const pad = { top: 54, right: 16, bottom: 30, left: 16 };
    const availW = Math.max(100, sw - pad.left - pad.right);
    const availH = Math.max(100, sh - pad.top - pad.bottom);
    const scale = clamp(Math.min(availW / WORLD_W, availH / WORLD_H), 0.3, 1.05);
    const apply = () => {
      const view = state.canvasView;
      view.scale = scale;
      view.panX = pad.left + (availW - WORLD_W * scale) / 2;
      view.panY = pad.top + (availH - WORLD_H * scale) / 2;
      view.fitMode = true;
      applyViewTransform();
    };
    if (options.animate) animateViewChange(apply);
    else apply();
  }

  function zoomAt(clientX, clientY, factor) {
    const stage = $('#cvStage');
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const view = state.canvasView;
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    const nextScale = clamp(view.scale * factor, 0.3, 1.6);
    if (nextScale === view.scale) return;
    const ratio = nextScale / view.scale;
    view.panX = mx - (mx - view.panX) * ratio;
    view.panY = my - (my - view.panY) * ratio;
    view.scale = nextScale;
    view.fitMode = false;
    clampView();
    applyViewTransform();
  }

  function zoomBy(factor, options = {}) {
    const stage = $('#cvStage');
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const run = () =>
      zoomAt(rect.left + stage.clientWidth / 2, rect.top + stage.clientHeight / 2, factor);
    if (options.animate === false) run();
    else animateViewChange(run);
  }

  function panByKey(key, step) {
    const view = state.canvasView;
    if (key === 'ArrowLeft') view.panX += step;
    else if (key === 'ArrowRight') view.panX -= step;
    else if (key === 'ArrowUp') view.panY += step;
    else if (key === 'ArrowDown') view.panY -= step;
    else return;
    view.fitMode = false;
    clampView();
    animateViewChange(() => applyViewTransform());
  }

  function focusCard(id) {
    const stage = $('#cvStage');
    if (!stage || !stage.clientWidth) return;
    const rect = getCardRect(id);
    const view = state.canvasView;
    view.scale = clamp(Math.max(view.scale, 0.98), 0.3, 1.6);
    view.fitMode = false;
    view.panX = stage.clientWidth / 2 - (rect.x + rect.w / 2) * view.scale;
    view.panY = stage.clientHeight / 2 - (rect.y + rect.h / 2) * view.scale;
    clampView();
    animateViewChange(() => applyViewTransform());
  }

  function resetCanvasLayout() {
    state.layout = cloneLayout();
    state.dragGuides = null;
    state.draggingCardId = null;
    if (state.view === 'board' && state.appView === 'canvas') renderCanvas();
    state.canvasView.fitMode = true;
    fitCanvas({ animate: true });
    showToast('画布布局已重置');
  }

  // ─── 画布：进度原位更新 ───────────────────────────────────────────
  function updateNodeProgressInPlace(nodeId) {
    const el = $(`#cvCardsHost [data-card-id="${nodeId}"]`);
    if (!el) return;
    const node = state.nodes[nodeId];
    const status = $('.cv-node__status', el);
    if (status) status.textContent = nodeStatusText(nodeId);
    const fill = $('.cv-node__bar i', el);
    if (fill) fill.style.width = `${node.progress}%`;
  }

  function updateLanesProgressInPlace() {
    for (const lane of state.lanes) {
      const row = $(`#cvCardsHost [data-detail-id="${lane.id}"]`);
      if (!row) continue;
      row.dataset.status = lane.status;
      const stateEl = $('.cv-detail-row__state', row);
      if (stateEl) stateEl.textContent = detailStateText(lane.status, lane.progress);
      const fill = $('.cv-detail-row__bar i', row);
      if (fill) fill.style.width = `${lane.progress}%`;
    }
  }

  function updateLayerDetailsProgressInPlace(nodeId, progress) {
    const rows = $$(`#cvCardsHost [data-card-id="${nodeId}"] .cv-detail-row`);
    if (rows.length === 0) return;
    rows.forEach((row, index) => {
      const factor = rows.length > 1 ? 1 - (index / (rows.length - 1)) * 0.12 : 1;
      const rowProgress = Math.min(100, Math.round(progress * factor));
      row.dataset.status = 'running';
      const stateEl = $('.cv-detail-row__state', row);
      if (stateEl) stateEl.textContent = `进行中 ${rowProgress}%`;
      const fill = $('.cv-detail-row__bar i', row);
      if (fill) fill.style.width = `${rowProgress}%`;
    });
  }

  function updateLiveIndicators(nodeId, progress) {
    const list = state.layerMessages[nodeId];
    const live = list ? list.find((message) => message.live) : null;
    if (live) {
      const cardText = $(
        `#cvCardsHost [data-card-id="${nodeId}"] .cv-msg[data-live="true"] .cv-msg__text`,
      );
      if (cardText) cardText.textContent = live.text;
      const inspText = $('#cvInspector .cv-insp__msg[data-live="true"] p');
      if (inspText) inspText.textContent = live.text;
    }
    const layer = LAYER_MAP[nodeId];
    const feedLive = $('#cvFeedLive');
    if (feedLive) feedLive.hidden = false;
    const feedText = $('#cvFeedLiveText');
    if (feedText) {
      feedText.textContent = `实时 · ${layer?.label || ''}：${livePhrase(nodeId, progress)} ${progress}%`;
    }
    const feedBar = $('#cvFeedLiveBar');
    if (feedBar) feedBar.style.width = `${progress}%`;
    const pill = $('#cvHudStatus');
    if (pill && state.running) {
      pill.dataset.state = 'running';
      pill.innerHTML = `<i aria-hidden="true"></i><span>运行中 · ${escapeHtml(layer?.label || '')} ${progress}%</span>`;
    }
  }

  function updateProgressVisual(nodeId, progress) {
    updateNodeProgressInPlace(nodeId);
    updateLiveMessage(nodeId, progress);
    updateLiveIndicators(nodeId, progress);
    if (nodeId === 'executor' && state.lanes.length > 0) {
      state.lanes.forEach((lane, index) => {
        const factor = index === 0 ? 0.92 : index === 1 ? 1 : 0.96;
        lane.progress = Math.min(96, Math.round(progress * factor));
        if (lane.status === 'waiting') lane.status = 'running';
      });
      updateLanesProgressInPlace();
    } else {
      updateLayerDetailsProgressInPlace(nodeId, progress);
    }
  }

  // ─── 画布：HUD / 节点详情浮层 ─────────────────────────────────────
  function updateCanvasHud() {
    const live = liveState();
    const pill = $('#cvHudStatus');
    if (pill) {
      pill.dataset.state = live;
      pill.innerHTML = `<i aria-hidden="true"></i><span>${escapeHtml(summaryText())}</span>`;
    }
    const sub = $('#cvSub');
    if (sub) {
      sub.textContent = `${summaryText()} · ${state.events.length} 条团队动态 · ${LAYERS.length} 个阶段节点`;
    }
  }

  function inspectorHtml(layer) {
    const node = state.nodes[layer.id];
    const failures = state.failures.filter((item) => item.nodeId === layer.id);
    const allEvents = state.events.filter((event) => event.nodeId === layer.id);
    const recent = allEvents.slice(-3).reverse();
    const statusText = nodeStatusText(layer.id);
    const layerMessages = state.layerMessages[layer.id] || [];

    const messagesSection = layerMessages.length
      ? `<section class="cv-insp__section">
          <div class="cv-insp__section-title"><span>层级消息</span><span class="cv-insp__section-hint">${layerMessages.length} 条</span></div>
          <div class="cv-insp__thread" aria-label="${escapeHtml(layer.label)}消息记录">
            ${layerMessages
              .map(
                (
                  message,
                ) => `<div class="cv-insp__msg${message.live ? ' cv-insp__msg--live' : ''}" data-role="${escapeHtml(message.role || 'agent')}"${message.live ? ' data-live="true"' : ''}>
                  <div class="cv-insp__msg-meta">
                    <span>${escapeHtml(message.role === 'user' ? '你' : message.author || layer.label)}</span>
                    ${message.tag ? `<span class="cv-msg__tag" data-tag="${escapeHtml(message.tag)}">${escapeHtml(message.tag)}</span>` : ''}
                    <time>${escapeHtml(message.time)}</time>
                  </div>
                  <p>${escapeHtml(message.text)}</p>
                </div>`,
              )
              .join('')}
          </div>
        </section>`
      : `<section class="cv-insp__section">
          <div class="cv-insp__section-title"><span>层级消息</span><span class="cv-insp__section-hint">0 条</span></div>
          <div class="cv-insp__empty">该层级暂无消息，等待上游交接后会自动出现在画布上。</div>
        </section>`;

    const failureSection = failures.length
      ? `<section class="cv-insp__section">
          <div class="cv-insp__section-title"><span>错误诊断简报</span><span class="cv-insp__section-hint">${failures.length} 项</span></div>
          <div class="cv-diag">
            <div class="cv-diag__group">
              <div class="cv-diag__group-head">
                <span class="cv-diag__icon" aria-hidden="true">⚠</span>
                <strong>${escapeHtml(failures[0].category)}</strong>
                <span class="cv-diag__num">${failures.length} 项</span>
              </div>
              ${failures
                .map(
                  (failure) => `<div class="cv-diag__row">
                    <span class="cv-diag__layer">[${escapeHtml(failure.layerLabel)}]</span>
                    <span class="cv-diag__msg" title="${escapeHtml(failure.message)}">${escapeHtml(failure.message)}</span>
                    <button type="button" class="cv-mini-btn" data-action="dismiss-failure" data-failure-id="${escapeHtml(failure.id)}" aria-label="关闭该失败项">关闭</button>
                  </div>`,
                )
                .join('')}
            </div>
            <div class="cv-panel__actions">
              <button type="button" class="cv-btn cv-btn--primary" data-action="retry">↻ 一键重试失败任务</button>
              <button type="button" class="cv-btn" data-action="dismiss-failures" data-node-id="${layer.id}">关闭全部</button>
            </div>
          </div>
        </section>`
      : '';

    const eventsSection = recent.length
      ? `<section class="cv-insp__section">
          <div class="cv-insp__section-title"><span>最近动态</span><span class="cv-insp__section-hint">${recent.length} / ${allEvents.length}</span></div>
          <ul class="cv-insp__events">
            ${recent
              .map(
                (event) => `<li class="cv-insp__event" data-tone="${escapeHtml(event.tone)}">
                  <span class="cv-insp__event-dot" aria-hidden="true"></span>
                  <div class="cv-insp__event-body">
                    <div class="cv-insp__event-top"><strong>${escapeHtml(event.title)}</strong><time>${escapeHtml(event.time)}</time></div>
                    <p>${escapeHtml(event.summary)}</p>
                  </div>
                </li>`,
              )
              .join('')}
          </ul>
        </section>`
      : `<section class="cv-insp__section"><div class="cv-insp__empty">该节点暂无动态记录，等待上游交接后自动更新。</div></section>`;

    return `<div class="cv-insp__head">
        <span class="cv-insp__icon" data-status="${node.status}" aria-hidden="true">${nodeIcon(node.status)}</span>
        <div class="cv-insp__title">
          <strong>${escapeHtml(layer.label)}</strong>
          <span>${escapeHtml(layer.code)} · ${escapeHtml(layer.role)}</span>
        </div>
        <span class="cv-insp__state" data-status="${node.status}">${escapeHtml(statusText)}</span>
        <button type="button" class="icon-btn icon-btn--sm" data-action="close-inspector" aria-label="关闭节点详情">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" stroke-linecap="round" /></svg>
        </button>
      </div>
      <p class="cv-insp__desc">${escapeHtml(layer.desc)}</p>
      ${messagesSection}
      ${failureSection}
      ${eventsSection}
      <footer class="cv-insp__foot"><span>拖动卡片可重排画布</span><span>${escapeHtml(layer.code)}</span></footer>`;
  }

  function renderInspector() {
    const el = $('#cvInspector');
    if (!el) return;
    const layer = state.selectedNodeId ? LAYER_MAP[state.selectedNodeId] : null;
    if (!state.inspectorOpen || !layer) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    el.className = `cv-inspector cv-tone-${layer.tone}`;
    el.innerHTML = inspectorHtml(layer);
    el.setAttribute('aria-label', `${layer.label}节点详情`);
  }

  function applySelectionClasses() {
    $$('#cvCardsHost .cv-node').forEach((node) => {
      const selected = state.inspectorOpen && node.dataset.nodeId === state.selectedNodeId;
      node.classList.toggle('is-selected', selected);
      node.setAttribute('aria-pressed', String(selected));
    });
    $$('.cv-minimap__block').forEach((block) => {
      block.classList.toggle(
        'is-selected',
        state.inspectorOpen && block.dataset.minimapId === state.selectedNodeId,
      );
    });
  }

  function isCardVisibleInStage(cardId) {
    const stage = $('#cvStage');
    const card = $(`#cvCardsHost [data-card-id="${cardId}"]`);
    if (!stage || !card || !stage.clientWidth || !stage.clientHeight) return false;
    const stageRect = stage.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    if (!stageRect.width || !cardRect.width) return false;
    return (
      cardRect.left >= stageRect.left + 8 &&
      cardRect.right <= stageRect.right - 8 &&
      cardRect.top >= stageRect.top + 46 &&
      cardRect.bottom <= stageRect.bottom - 8
    );
  }

  function pingCard(cardId) {
    const el = $(`#cvCardsHost [data-card-id="${cardId}"]`);
    if (!el) return;
    el.classList.remove('is-ping');
    void el.offsetWidth;
    el.classList.add('is-ping');
    setTimeout(() => el.classList.remove('is-ping'), 950);
  }

  function setHoverNode(nodeId) {
    if (state.hoverNodeId === nodeId) return;
    state.hoverNodeId = nodeId;
    if (!state.draggingCardId && state.view === 'board' && state.appView === 'canvas') {
      drawCanvasEdges();
    }
  }

  function computeDragSnap(cardId, rect) {
    const threshold = clamp(7 / (state.canvasView.scale || 1), 4, 12);
    let bestX = null;
    let bestY = null;
    for (const id of Object.keys(state.layout)) {
      if (id === cardId) continue;
      const other = getCardRect(id);
      const xAnchors = [rect.x, rect.x + rect.w / 2, rect.x + rect.w];
      const yAnchors = [rect.y, rect.y + rect.h / 2, rect.y + rect.h];
      for (const anchor of xAnchors) {
        for (const target of [other.x, other.cx, other.right]) {
          const delta = target - anchor;
          if (Math.abs(delta) > threshold) continue;
          if (!bestX || Math.abs(delta) < Math.abs(bestX.delta)) bestX = { delta, guide: target };
        }
      }
      for (const anchor of yAnchors) {
        for (const target of [other.y, other.cy, other.bottom]) {
          const delta = target - anchor;
          if (Math.abs(delta) > threshold) continue;
          if (!bestY || Math.abs(delta) < Math.abs(bestY.delta)) bestY = { delta, guide: target };
        }
      }
    }
    return {
      dx: bestX ? bestX.delta : 0,
      dy: bestY ? bestY.delta : 0,
      guideX: bestX ? bestX.guide : null,
      guideY: bestY ? bestY.guide : null,
    };
  }

  function selectNode(nodeId, options = {}) {
    if (!LAYER_MAP[nodeId]) return;
    state.selectedNodeId = nodeId;
    state.inspectorOpen = true;
    applySelectionClasses();
    renderInspector();
    if (options.focus === 'smart') {
      if (!isCardVisibleInStage(nodeId)) focusCard(nodeId);
    } else if (options.focus) {
      focusCard(nodeId);
    }
    if (options.ping) pingCard(nodeId);
  }

  function closeInspector() {
    if (!state.inspectorOpen) return;
    state.inspectorOpen = false;
    applySelectionClasses();
    renderInspector();
  }

  function handleNodeCardActivate(nodeId) {
    if (!LAYER_MAP[nodeId]) return;
    if (state.selectedNodeId === nodeId && state.inspectorOpen) {
      closeInspector();
      return;
    }
    selectNode(nodeId);
  }

  // ─── 现状（堆叠卡片）对照视图 ────────────────────────────────────
  const TONE_ICON = { danger: '!', warning: '•', success: '✓', info: 'i' };

  function legacyCardHtml(event) {
    const layer = LAYER_MAP[event.nodeId];
    const visibleActions = (event.actions || []).slice(0, 2);
    const hiddenCount = Math.max(0, (event.actions || []).length - visibleActions.length);
    return `<article class="legacy-card">
      <span class="legacy-card__icon" data-tone="${escapeHtml(event.tone)}" aria-hidden="true">${TONE_ICON[event.tone] || 'i'}</span>
      <div class="legacy-card__body">
        <div class="legacy-card__row">
          <strong class="legacy-card__title">${escapeHtml(event.title)}</strong>
          <time class="legacy-card__time">${escapeHtml(event.time)}</time>
        </div>
        <div class="legacy-card__summary">${escapeHtml(event.summary)}</div>
        <div class="legacy-card__chips">
          <span class="legacy-chip legacy-chip--layer" data-node="${escapeHtml(event.nodeId)}">${escapeHtml(layer?.label || event.nodeId)}</span>
          <span class="legacy-chip">${escapeHtml(event.eventLabel)}</span>
          ${visibleActions.map((action) => `<span class="legacy-chip">${escapeHtml(action)}</span>`).join('')}
          ${hiddenCount > 0 ? `<span class="legacy-chip">+${hiddenCount}</span>` : ''}
        </div>
      </div>
    </article>`;
  }

  function renderLegacy() {
    const slot = $('#legacySlot');
    if (!slot) return;
    const failures = state.failures;
    const events = state.events.slice().reverse();
    const collapsed = state.legacyDiagCollapsed;
    const diagHtml = failures.length
      ? `<section class="legacy-panel legacy-diag" data-testid="legacy-diag" aria-label="错误诊断简报（现状）">
          <div class="legacy-diag__head" role="button" tabindex="0" data-action="toggle-legacy-diag" aria-expanded="${!collapsed}">
            <span class="legacy-diag__icon" aria-hidden="true">!</span>
            <span class="legacy-diag__title">错误诊断简报</span>
            <span class="legacy-diag__count">${failures.length}</span>
            <button type="button" class="legacy-retry" data-action="retry">${state.running ? '重试中…' : '↻ 一键重试'}</button>
            <span class="legacy-caret" aria-hidden="true" style="transform: rotate(${collapsed ? 0 : 180}deg)">▾</span>
          </div>
          ${
            collapsed
              ? ''
              : `<div class="legacy-diag__body">
                  <div class="legacy-group">
                    <div class="legacy-group__head">
                      <span aria-hidden="true">⚠</span>
                      <strong>${escapeHtml(failures[0].category)}</strong>
                      <span class="legacy-group__count">${failures.length} 项</span>
                    </div>
                    ${failures
                      .map(
                        (failure) => `<div class="legacy-row">
                          <span class="legacy-row__layer">[${escapeHtml(failure.layerLabel)}]</span>
                          <span class="legacy-row__msg" title="${escapeHtml(failure.message)}">${escapeHtml(failure.message)}</span>
                          <button type="button" class="legacy-dismiss" data-action="dismiss-failure" data-failure-id="${escapeHtml(failure.id)}">关闭</button>
                        </div>`,
                      )
                      .join('')}
                  </div>
                </div>`
          }
        </section>`
      : '';

    const visibleEvents = state.legacyDynExpanded ? events : events.slice(0, 2);
    const dynHtml = `<section class="legacy-panel legacy-dyn" data-testid="legacy-dynamic" aria-label="团队动态（现状）">
        <div class="legacy-dyn__head">
          <span class="legacy-dyn__dot" aria-hidden="true"></span>
          <span class="legacy-dyn__title">团队动态</span>
          <span class="legacy-dyn__count">${events.length}</span>
        </div>
        <div class="legacy-dyn__list">${visibleEvents.map(legacyCardHtml).join('')}</div>
        ${
          events.length > 2
            ? `<div class="legacy-dyn__foot"><button type="button" class="legacy-toggle" data-action="toggle-legacy-dyn">${state.legacyDynExpanded ? '收起动态' : `展开其余 ${events.length - 2} 条`}</button></div>`
            : ''
        }
      </section>`;

    slot.innerHTML = `${diagHtml}${dynHtml}`;
  }

  // ─── 顶部运行状态 / 空间计量 ──────────────────────────────────────
  function updateRunChip() {
    const chip = $('#runChip');
    if (!chip) return;
    const live = liveState();
    const label =
      live === 'blocked'
        ? '已阻塞'
        : live === 'running'
          ? '运行中'
          : live === 'done'
            ? '已完成'
            : '待命中';
    chip.dataset.state = live;
    chip.innerHTML = `<i aria-hidden="true"></i>${label}`;

    const paneSubstate = $('#paneSubstate');
    if (paneSubstate) {
      if (live === 'blocked') paneSubstate.textContent = '等待人工处置';
      else if (live === 'running') paneSubstate.textContent = '工作流运行中';
      else if (live === 'done') paneSubstate.textContent = '全部阶段已完成';
      else paneSubstate.textContent = '等待上游输出';
    }
  }

  function updateSpaceMeter() {
    const pane = $('#conversationPane');
    const scroll = $('#conversationScroll');
    if (!pane || !scroll || pane.hidden) return;
    const paneHeight = pane.clientHeight;
    const scrollHeight = scroll.clientHeight;
    const hasLayout = paneHeight > 0 && scrollHeight > 0;
    const fallbackRatio = state.view === 'before' ? 27 : 72;
    const ratio = hasLayout ? Math.round((scrollHeight / paneHeight) * 100) : fallbackRatio;

    let occupied = 0;
    if (state.view === 'before') {
      const legacy = $('#legacySlot');
      occupied = legacy && !legacy.hidden ? legacy.offsetHeight : 0;
    } else {
      const entry = $('.cv-entry');
      occupied = entry ? entry.offsetHeight : 0;
    }

    const label = $('#spaceMeterLabel');
    if (label) {
      label.textContent = `对话区净高 ${ratio}%${occupied > 0 ? ` · 占位 ${occupied}px` : ''}`;
    }
    const bar = $('#spaceMeterBar');
    if (bar) bar.style.width = `${Math.max(4, Math.min(100, ratio))}%`;
    pane.dataset.space = ratio < 40 ? 'low' : 'ok';
  }

  function scheduleLayout() {
    const run = () => {
      if (state.view === 'board' && state.appView === 'canvas') {
        const stage = $('#cvStage');
        if (stage && stage.clientWidth > 0) {
          if (state.canvasView.fitMode) {
            fitCanvas();
          } else {
            clampView();
            applyViewTransform();
          }
          drawCanvasEdges();
          renderMinimap();
        }
      } else {
        updateSpaceMeter();
      }
    };
    if (typeof requestAnimationFrame !== 'function') {
      run();
      return;
    }
    if (layoutRaf) cancelAnimationFrame(layoutRaf);
    layoutRaf = requestAnimationFrame(() => {
      layoutRaf = 0;
      run();
    });
  }

  // ─── 控件同步与总渲染 ────────────────────────────────────────────
  function syncControls() {
    const before = state.view === 'before';
    const canvasOpen = !before && state.appView === 'canvas';

    document.documentElement.dataset.mode = state.mode;
    document.body.dataset.mode = state.mode;
    document.body.dataset.demoView = state.view;
    document.body.dataset.appView = state.appView;

    const modeBefore = $('#modeBefore');
    const modeBoard = $('#modeBoard');
    if (modeBefore) {
      modeBefore.setAttribute('aria-selected', String(before));
      modeBefore.tabIndex = before ? 0 : -1;
    }
    if (modeBoard) {
      modeBoard.setAttribute('aria-selected', String(!before));
      modeBoard.tabIndex = before ? -1 : 0;
    }

    const viewGroup = $('#appViewGroup');
    if (viewGroup) {
      viewGroup.classList.toggle('is-disabled', before);
      viewGroup.setAttribute('aria-disabled', String(before));
    }
    $$('#appViewGroup [data-app-view-toggle]').forEach((btn) => {
      btn.setAttribute(
        'aria-pressed',
        String(!before && btn.dataset.appViewToggle === state.appView),
      );
      btn.disabled = before;
    });

    const conversationPane = $('#conversationPane');
    const canvasPane = $('#canvasPane');
    if (conversationPane) conversationPane.hidden = canvasOpen;
    if (canvasPane) canvasPane.hidden = !canvasOpen;
    const legacySlot = $('#legacySlot');
    if (legacySlot) legacySlot.hidden = !before;

    const chatDock = $('#cvChat');
    if (chatDock) chatDock.hidden = !(canvasOpen && state.chatDockOpen);
    const chatToggle = $('#cvChatToggle');
    if (chatToggle) chatToggle.hidden = !(canvasOpen && !state.chatDockOpen);

    const chatTab = $('#chatTab');
    const canvasTab = $('#canvasTab');
    if (chatTab) {
      chatTab.classList.toggle('is-active', !canvasOpen);
      if (!canvasOpen) chatTab.setAttribute('aria-current', 'page');
      else chatTab.removeAttribute('aria-current');
    }
    if (canvasTab) {
      canvasTab.classList.toggle('is-active', canvasOpen);
      if (canvasOpen) canvasTab.setAttribute('aria-current', 'page');
      else canvasTab.removeAttribute('aria-current');
    }
    const badge = $('#canvasTabBadge');
    if (badge) {
      badge.textContent = String(state.failures.length);
      badge.hidden = state.failures.length === 0;
    }

    const themeLabel = $('#themeToggleLabel');
    if (themeLabel) themeLabel.textContent = state.mode === 'light' ? '深色' : '浅色';
  }

  function refresh() {
    syncControls();
    updateRunChip();
    if (state.view === 'before') {
      const entry = $('#entrySlot');
      if (entry) entry.innerHTML = '';
      renderLegacy();
    } else {
      const legacySlot = $('#legacySlot');
      if (legacySlot) legacySlot.innerHTML = '';
      renderEntry();
      if (state.appView === 'canvas') renderCanvas();
    }
    if (!(state.view === 'board' && state.appView === 'canvas')) updateSpaceMeter();
    scheduleLayout();
  }

  // 画布内对话面板显隐（供外部/验证使用）
  function setChatDockOpen(open) {
    const next = Boolean(open);
    if (state.chatDockOpen === next) return;
    state.chatDockOpen = next;
    refresh();
    scheduleLayout();
  }

  // ─── 事件 / 模拟推进 ─────────────────────────────────────────────
  function addLayerMessage(nodeId, partial) {
    const list = state.layerMessages[nodeId];
    if (!list) return;
    const layer = LAYER_MAP[nodeId];
    list.push({
      id: `lm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: currentTimeLabel(),
      author: layer?.label || nodeId,
      role: 'agent',
      tag: partial.tag || '消息',
      text: partial.text,
    });
  }

  function startLiveMessage(nodeId) {
    const list = state.layerMessages[nodeId];
    if (!list) return;
    const next = list.filter((message) => !message.live);
    next.push({
      id: `live-${nodeId}`,
      live: true,
      time: currentTimeLabel(),
      author: LAYER_MAP[nodeId]?.label || nodeId,
      role: 'agent',
      tag: '实时',
      text: livePhrase(nodeId, 0),
    });
    state.layerMessages[nodeId] = next;
  }

  function updateLiveMessage(nodeId, progress) {
    const list = state.layerMessages[nodeId];
    if (!list) return;
    const live = list.find((message) => message.live);
    if (live) live.text = livePhrase(nodeId, progress);
  }

  function finishLiveMessage(nodeId) {
    const list = state.layerMessages[nodeId];
    if (!list) return;
    state.layerMessages[nodeId] = list.filter((message) => !message.live);
  }

  function setLayerDetailsStatus(layerId, status) {
    const rows = state.layerDetails[layerId];
    if (!rows) return;
    for (const row of rows) row.status = status;
  }

  function addEvent(partial) {
    const event = {
      id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: currentTimeLabel(),
      nodeId: partial.nodeId,
      tone: partial.tone || 'info',
      title: partial.title,
      summary: partial.summary,
      eventLabel: partial.eventLabel || '会话更新',
      actions: partial.actions || [],
      count: partial.count || 1,
    };
    state.events.push(event);
    return event;
  }

  function setNode(nodeId, status, progress) {
    if (!state.nodes[nodeId]) return;
    state.nodes[nodeId].status = status;
    if (typeof progress === 'number') state.nodes[nodeId].progress = progress;
  }

  function animateProgress(nodeId, duration, done) {
    const steps = Math.max(4, Math.round(duration / 80));
    let current = 0;
    const id = setInterval(() => {
      if (state.nodes[nodeId]?.status !== 'running') {
        clearInterval(id);
        state.timers = state.timers.filter((timerId) => timerId !== id);
        return;
      }
      current += 1;
      const progress = Math.min(100, Math.round((current / steps) * 100));
      state.nodes[nodeId].progress = progress;
      updateProgressVisual(nodeId, progress);
      if (progress >= 100) {
        clearInterval(id);
        state.timers = state.timers.filter((timerId) => timerId !== id);
        done();
      }
    }, duration / steps);
    state.timers.push(id);
    return id;
  }

  function runNode(nodeId, duration, completionEvent, next, options = {}) {
    setNode(nodeId, 'running', 0);
    if (options.onStart) options.onStart();
    startLiveMessage(nodeId);
    refresh();
    animateProgress(nodeId, duration, () => {
      setNode(nodeId, 'done', 100);
      finishLiveMessage(nodeId);
      if (options.onComplete) options.onComplete();
      if (options.message) addLayerMessage(nodeId, options.message);
      addEvent({ nodeId, ...completionEvent });
      refresh();
      if (next) schedule(next, 240);
    });
  }

  function finishWorkflow() {
    for (const layer of LAYERS) finishLiveMessage(layer.id);
    addLayerMessage('reception', {
      tag: '完成',
      text: '任务已全部完成，交付摘要已同步到主会话，可在画布或对话中查看。',
    });
    const receptionDetails = state.layerDetails.reception || [];
    if (!receptionDetails.some((row) => row.id === 'd-r3')) {
      receptionDetails.push({ id: 'd-r3', label: '交付摘要同步', status: 'done' });
    }
    state.running = false;
    refresh();
    showToast('工作流演示完成：全部节点已完成');
  }

  function continueWorkflow() {
    runNode(
      'pm2',
      800,
      { tone: 'success', title: '管控审核通过', summary: '规划产出符合约束，分派至执行层并行执行' },
      () => {
        runNode(
          'executor',
          1200,
          {
            tone: 'success',
            title: '执行层完成 3 项任务',
            summary: '首页改版、样式走查、数据接入全部落地',
            actions: ['首页改版', '样式走查', '数据接入'],
            count: 3,
          },
          () => {
            runNode(
              'tester',
              900,
              {
                tone: 'success',
                title: '测试通过 12 / 12',
                summary: '回归用例全部通过，无阻塞问题',
                actions: ['12 / 12'],
              },
              () => {
                runNode(
                  'reviewer',
                  900,
                  {
                    tone: 'success',
                    title: '评审通过',
                    summary: '产出 3 个文件，可进入验收',
                    actions: ['3 个文件'],
                  },
                  finishWorkflow,
                  {
                    message: { tag: '产出', text: '评审通过：产出 3 个文件，可进入验收。' },
                    onStart: () => setLayerDetailsStatus('reviewer', 'running'),
                    onComplete: () => setLayerDetailsStatus('reviewer', 'done'),
                  },
                );
              },
              {
                message: { tag: '产出', text: '测试通过 12 / 12，回归用例全部通过，无阻塞问题。' },
                onStart: () => setLayerDetailsStatus('tester', 'running'),
                onComplete: () => setLayerDetailsStatus('tester', 'done'),
              },
            );
          },
          {
            message: {
              tag: '产出',
              text: '执行完成：3 项子任务全部落地（首页改版 / 样式走查 / 数据接入）。',
            },
            onStart: () => {
              state.lanes.forEach((lane) => {
                lane.status = 'running';
                lane.progress = 0;
              });
            },
            onComplete: () => {
              state.lanes.forEach((lane) => {
                lane.status = 'done';
                lane.progress = 100;
              });
            },
          },
        );
      },
      {
        message: { tag: '审核', text: '审核通过：规划产出符合约束，已分派执行层并行执行。' },
        onStart: () => setLayerDetailsStatus('pm2', 'running'),
        onComplete: () => setLayerDetailsStatus('pm2', 'done'),
      },
    );
  }

  function startRetry() {
    if (state.running) return;
    const failedCount = state.failures.length;
    if (failedCount === 0 && liveState() === 'done') return;

    state.running = true;
    state.failures = [];
    state.lanes = [];
    state.selectedNodeId = 'pm1';
    state.inspectorOpen = false;

    addEvent({
      nodeId: 'pm1',
      tone: 'info',
      title: '收到重试指令',
      summary: `重新生成任务拆分（第 ${failedCount || 1} 次尝试）`,
      actions: ['reply_direct'],
    });
    addLayerMessage('pm1', {
      tag: '进度',
      text: `收到重试指令，重新生成任务拆分（第 ${failedCount || 1} 次尝试）。`,
    });
    setLayerDetailsStatus('pm1', 'running');
    startLiveMessage('pm1');
    setNode('pm1', 'running', 0);
    refresh();
    showToast(failedCount > 0 ? `已开始重试 ${failedCount} 项失败任务` : '已重新开始规划');

    animateProgress('pm1', 1000, () => {
      setNode('pm1', 'done', 100);
      finishLiveMessage('pm1');
      setLayerDetailsStatus('pm1', 'done');
      state.lanes = [
        {
          id: 'lane-home',
          name: '首页改版',
          detail: '导航与首屏组件',
          status: 'waiting',
          progress: 0,
        },
        {
          id: 'lane-style',
          name: '样式走查',
          detail: '配色与间距规范',
          status: 'waiting',
          progress: 0,
        },
        {
          id: 'lane-data',
          name: '数据接入',
          detail: '接口与状态字段',
          status: 'waiting',
          progress: 0,
        },
      ];
      addEvent({
        nodeId: 'pm1',
        tone: 'success',
        title: '规划完成',
        summary: '任务已拆分为 3 条子任务：首页改版 / 样式走查 / 数据核对',
        actions: ['首页改版', '样式走查', '数据核对'],
        count: 3,
      });
      addLayerMessage('pm1', {
        tag: '产出',
        text: '规划完成：拆分为 3 条子任务——首页改版 / 样式走查 / 数据核对。',
      });
      refresh();
      schedule(continueWorkflow, 260);
    });
  }

  function dismissFailure(id) {
    const target = state.failures.find((failure) => failure.id === id);
    if (!target) return;
    state.failures = state.failures.filter((failure) => failure.id !== id);
    addEvent({
      nodeId: target.nodeId,
      tone: 'info',
      title: '失败项已关闭',
      summary: `已关闭 1 条「${target.category}」失败记录`,
      eventLabel: '诊断处置',
    });
    if (
      !state.failures.some((failure) => failure.nodeId === target.nodeId) &&
      state.nodes[target.nodeId].status === 'failed'
    ) {
      state.nodes[target.nodeId].status = 'idle';
      setLayerDetailsStatus(target.nodeId, 'idle');
    }
    refresh();
    showToast('已关闭 1 项失败记录');
  }

  function dismissFailuresFor(nodeId) {
    const targets = state.failures.filter((failure) => failure.nodeId === nodeId);
    if (targets.length === 0) return;
    state.failures = state.failures.filter((failure) => failure.nodeId !== nodeId);
    addEvent({
      nodeId,
      tone: 'info',
      title: '失败项已批量关闭',
      summary: `已关闭 ${targets.length} 条「${targets[0].category}」失败记录`,
      eventLabel: '诊断处置',
    });
    if (state.nodes[nodeId]?.status === 'failed') state.nodes[nodeId].status = 'idle';
    setLayerDetailsStatus(nodeId, 'idle');
    addLayerMessage(nodeId, { tag: '处置', text: `已人工关闭 ${targets.length} 项失败记录。` });
    refresh();
    showToast(`已关闭 ${targets.length} 项失败记录`);
  }

  function showToast(text) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = text;
    el.classList.add('is-show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.remove('is-show');
    }, 2400);
  }

  // ─── 视图 / 主题 / 重置 ──────────────────────────────────────────
  function setDemoView(view) {
    if (view !== 'before' && view !== 'board') return;
    if (state.view === view) return;
    state.view = view;
    state.inspectorOpen = false;
    if (view === 'before') {
      state.appView = 'chat';
    } else {
      state.canvasView.fitMode = true;
    }
    refresh();
  }

  function setAppView(appView) {
    if (appView !== 'chat' && appView !== 'canvas') return;
    if (appView === 'canvas' && state.view === 'before') return;
    if (state.appView === appView) return;
    state.appView = appView;
    if (appView === 'canvas') {
      state.canvasView.fitMode = true;
    } else {
      state.inspectorOpen = false;
      state.hoverNodeId = null;
      state.dragGuides = null;
      state.draggingCardId = null;
    }
    refresh();
  }

  function toggleTheme() {
    state.mode = state.mode === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.mode = state.mode;
    document.body.dataset.mode = state.mode;
    const themeLabel = $('#themeToggleLabel');
    if (themeLabel) themeLabel.textContent = state.mode === 'light' ? '深色' : '浅色';
    showToast(state.mode === 'dark' ? '已切换到深色主题' : '已切换到浅色主题');
  }

  function resetDemo() {
    clearTimers();
    if (state.toastTimer) clearTimeout(state.toastTimer);
    spacePan = false;
    $('#cvStage')?.classList.remove('is-space-pan');
    const previous = { view: state.view, appView: state.appView, mode: state.mode };
    state = createInitialState();
    state.view = previous.view;
    state.mode = previous.mode;
    state.appView = previous.view === 'board' ? previous.appView : 'chat';
    renderMessages();
    refresh();
    scheduleLayout();
    showToast('已重置演示数据');
  }

  // ─── 动作分发 ────────────────────────────────────────────────────
  function handleAction(actionEl) {
    const action = actionEl.dataset.action;
    if (!action) return;
    switch (action) {
      case 'open-canvas':
        setAppView('canvas');
        break;
      case 'back-to-chat':
        setAppView('chat');
        break;
      case 'open-chat-dock':
        if (state.view === 'board' && state.appView === 'canvas' && !state.chatDockOpen) {
          state.chatDockOpen = true;
          refresh();
          scheduleLayout();
        }
        break;
      case 'close-chat-dock':
        if (state.chatDockOpen) {
          state.chatDockOpen = false;
          refresh();
          scheduleLayout();
          showToast('对话已收起 · 点击左上角「显示对话」可重新打开');
        }
        break;
      case 'zoom-in':
        zoomBy(1.15);
        break;
      case 'zoom-out':
        zoomBy(1 / 1.15);
        break;
      case 'fit-canvas':
        fitCanvas({ animate: true });
        break;
      case 'reset-layout':
        resetCanvasLayout();
        break;
      case 'retry':
        startRetry();
        break;
      case 'dismiss-failure':
        dismissFailure(actionEl.dataset.failureId);
        break;
      case 'dismiss-failures':
        dismissFailuresFor(actionEl.dataset.nodeId || state.selectedNodeId || 'pm1');
        break;
      case 'locate-node': {
        const nodeId = actionEl.dataset.nodeId;
        if (nodeId) selectNode(nodeId, { focus: 'smart', ping: true });
        break;
      }
      case 'feed-filter':
        state.feedFilter = actionEl.dataset.filter || 'all';
        if (state.view === 'board' && state.appView === 'canvas') renderCanvas();
        break;
      case 'close-inspector':
        closeInspector();
        break;
      case 'toggle-legacy-diag':
        state.legacyDiagCollapsed = !state.legacyDiagCollapsed;
        renderLegacy();
        scheduleLayout();
        break;
      case 'toggle-legacy-dyn':
        state.legacyDynExpanded = !state.legacyDynExpanded;
        renderLegacy();
        scheduleLayout();
        break;
      default:
        break;
    }
  }

  // ─── 画布指针交互：拖拽 / 平移 / 滚轮缩放 ─────────────────────────
  function bindCanvasInteractions() {
    const stage = $('#cvStage');
    const host = $('#cvCardsHost');
    if (!stage || !host) return;

    stage.addEventListener(
      'wheel',
      (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target && target.closest('.cv-feed__list, .cv-inspector')) return;
        event.preventDefault();
        zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * 0.0012));
      },
      { passive: false },
    );

    // 空白区域拖动 / 空格+拖动 / 中键拖动 = 平移画布
    stage.addEventListener('pointerdown', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const middlePan = event.button === 1;
      const spaceDrag = spacePan && event.button === 0;
      if (!middlePan && !spaceDrag && event.button !== 0) return;
      if (
        target.closest(
          '.cv-overlay, .cv-hud, .cv-zoom, .cv-minimap, .cv-inspector, button, a, input, textarea, select',
        )
      ) {
        return;
      }
      if (!middlePan && !spaceDrag && target.closest('.cv-card')) return;
      event.preventDefault();
      stage.focus({ preventScroll: true });
      closeInspector();
      const view = state.canvasView;
      const startX = event.clientX;
      const startY = event.clientY;
      const origin = { panX: view.panX, panY: view.panY };
      let moved = false;
      const onMove = (moveEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < 3) return;
        moved = true;
        stage.classList.add('is-panning');
        view.panX = origin.panX + dx;
        view.panY = origin.panY + dy;
        view.fitMode = false;
        clampView();
        applyViewTransform();
      };
      const onUp = () => {
        stage.classList.remove('is-panning');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    // 小地图：点击/拖动空白区域直接平移视口（节点块仍走点击定位）
    const minimapMap = $('#cvMinimapMap');
    if (minimapMap) {
      const worldPointFromEvent = (event) => {
        const rect = minimapMap.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        return {
          x: ((event.clientX - rect.left) / rect.width) * WORLD_W,
          y: ((event.clientY - rect.top) / rect.height) * WORLD_H,
        };
      };
      const centerWorld = (worldX, worldY) => {
        const view = state.canvasView;
        if (!stage.clientWidth || !stage.clientHeight) return;
        view.panX = stage.clientWidth / 2 - worldX * view.scale;
        view.panY = stage.clientHeight / 2 - worldY * view.scale;
        view.fitMode = false;
        clampView();
        applyViewTransform();
      };
      minimapMap.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target && target.closest('[data-minimap-id]')) return;
        event.preventDefault();
        event.stopPropagation();
        const point = worldPointFromEvent(event);
        if (!point) return;
        minimapMap.classList.add('is-panning');
        centerWorld(point.x, point.y);
        const onMove = (moveEvent) => {
          const next = worldPointFromEvent(moveEvent);
          if (next) centerWorld(next.x, next.y);
        };
        const onUp = () => {
          minimapMap.classList.remove('is-panning');
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
    }

    // 卡片拖动 = 重排画布（吸附 + 对齐参考线）；节点卡片原地点击 = 打开详情
    host.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || spacePan) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest('button, a, input, textarea, select')) return;
      const card = target.closest('[data-card-id]');
      if (!card) return;
      const cardId = card.dataset.cardId;
      const isNode = card.classList.contains('cv-node');
      if (!isNode && !target.closest('[data-drag-handle]')) return;
      if (!state.layout[cardId]) return;

      event.preventDefault();
      const view = state.canvasView;
      const startX = event.clientX;
      const startY = event.clientY;
      const origin = { x: state.layout[cardId].x, y: state.layout[cardId].y };
      const size = getCardRect(cardId);
      let moved = false;

      const onMove = (moveEvent) => {
        const dx = (moveEvent.clientX - startX) / view.scale;
        const dy = (moveEvent.clientY - startY) / view.scale;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        if (!moved) {
          moved = true;
          state.draggingCardId = cardId;
          card.classList.add('is-dragging');
          setHoverNode(null);
        }
        const proposedX = origin.x + dx;
        const proposedY = origin.y + dy;
        const snap = computeDragSnap(cardId, { x: proposedX, y: proposedY, w: size.w, h: size.h });
        const nextX = Math.round(clamp(proposedX + snap.dx, -80, WORLD_W - 60));
        const nextY = Math.round(clamp(proposedY + snap.dy, -40, WORLD_H - 60));
        state.dragGuides = { x: snap.guideX, y: snap.guideY };
        state.layout[cardId].x = nextX;
        state.layout[cardId].y = nextY;
        card.style.left = `${nextX}px`;
        card.style.top = `${nextY}px`;
        drawCanvasEdges();
        renderMinimap();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        card.classList.remove('is-dragging');
        state.draggingCardId = null;
        if (moved) {
          state.dragGuides = null;
          drawCanvasEdges();
          renderMinimap();
          suppressClickUntil = Date.now() + 250;
          return;
        }
        if (isNode) {
          suppressClickUntil = Date.now() + 250;
          handleNodeCardActivate(card.dataset.nodeId || cardId);
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    // 悬停节点：高亮关联连线，弱化其余连线
    host.addEventListener('mouseover', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const card = target.closest('.cv-node');
      if (!card) return;
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (related && card.contains(related)) return;
      setHoverNode(card.dataset.nodeId || card.dataset.cardId);
    });
    host.addEventListener('mouseout', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const card = target.closest('.cv-node');
      if (!card) return;
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (related && card.contains(related)) return;
      setHoverNode(null);
    });

    // 双击节点：聚焦居中并打开详情
    host.addEventListener('dblclick', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest('button, a, input, textarea, select')) return;
      const card = target.closest('.cv-node');
      if (!card) return;
      event.preventDefault();
      selectNode(card.dataset.nodeId || card.dataset.cardId, { focus: true, ping: true });
    });

    // 键盘激活节点
    host.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const card = target.closest('.cv-node');
      if (!card) return;
      event.preventDefault();
      handleNodeCardActivate(card.dataset.nodeId || card.dataset.cardId);
    });

    // 画布键盘快捷键：+ / - 缩放、0 适应画布、空格+拖动平移、方向键平移
    const isEditableTarget = (target) =>
      target instanceof Element &&
      Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));

    window.addEventListener('keydown', (event) => {
      if (state.view !== 'board' || state.appView !== 'canvas') return;
      const target = event.target instanceof Element ? event.target : null;
      if (isEditableTarget(target)) return;
      if (event.code === 'Space' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (target && target.closest('button, .cv-node, .cv-minimap__block, [role="button"]'))
          return;
        if (!spacePan) {
          spacePan = true;
          stage.classList.add('is-space-pan');
        }
        event.preventDefault();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomBy(1.15);
        return;
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        zoomBy(1 / 1.15);
        return;
      }
      if (event.key === '0') {
        event.preventDefault();
        fitCanvas({ animate: true });
        return;
      }
      if (
        target &&
        target.closest('#cvStage') &&
        (event.key === 'ArrowLeft' ||
          event.key === 'ArrowRight' ||
          event.key === 'ArrowUp' ||
          event.key === 'ArrowDown')
      ) {
        event.preventDefault();
        panByKey(event.key, event.shiftKey ? 180 : 60);
      }
    });
    window.addEventListener('keyup', (event) => {
      if (event.code === 'Space' && spacePan) {
        spacePan = false;
        stage.classList.remove('is-space-pan');
      }
    });
    window.addEventListener('blur', () => {
      if (spacePan) {
        spacePan = false;
        stage.classList.remove('is-space-pan');
      }
    });
  }

  // ─── 事件绑定 ────────────────────────────────────────────────────
  function bindEvents() {
    $$('[data-demo-view-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => setDemoView(btn.dataset.demoViewToggle));
    });
    $$('[data-app-view-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => setAppView(btn.dataset.appViewToggle));
    });

    const tabList = $('.demo-controls [role="tablist"]');
    tabList?.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const nextView = state.view === 'board' ? 'before' : 'board';
      setDemoView(nextView);
      $(nextView === 'board' ? '#modeBoard' : '#modeBefore')?.focus();
    });

    $('#chatTab')?.addEventListener('click', () => {
      if (state.view === 'before') return;
      setAppView('chat');
    });
    $('#canvasTab')?.addEventListener('click', () => {
      if (state.view === 'before') setDemoView('board');
      setAppView('canvas');
    });

    $('#themeToggle')?.addEventListener('click', toggleTheme);
    $('#resetDemo')?.addEventListener('click', resetDemo);

    // 全局动作委托
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      const actionEl = target.closest('[data-action]');
      if (actionEl) {
        event.stopPropagation();
        handleAction(actionEl);
        return;
      }

      const minimapBlock = target.closest('[data-minimap-id]');
      if (minimapBlock) {
        const id = minimapBlock.dataset.minimapId;
        if (state.nodes[id]) selectNode(id, { focus: true, ping: true });
        else focusCard(id);
        return;
      }

      const nodeCard = target.closest('.cv-node');
      if (nodeCard) {
        if (Date.now() > suppressClickUntil) {
          handleNodeCardActivate(nodeCard.dataset.nodeId || nodeCard.dataset.cardId);
        }
      }
    });

    // 画布内对话面板（滚轮滚动消息时不触发画布缩放）
    const chatDock = $('#cvChat');
    if (chatDock) {
      chatDock.addEventListener('pointerdown', (event) => {
        event.stopPropagation();
      });
      chatDock.addEventListener(
        'wheel',
        (event) => {
          event.stopPropagation();
          event.stopImmediatePropagation();
        },
        { passive: true, capture: true },
      );
    }

    // 键盘
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (state.inspectorOpen) closeInspector();
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest('.cv-node')) return; // 交给节点自身的 keydown
      const actionEl = target.closest('[data-action]');
      if (actionEl && actionEl.tagName !== 'BUTTON') {
        event.preventDefault();
        handleAction(actionEl);
      }
    });

    // 输入框（对话视图 + 画布内对话面板共用同一份消息流）
    const input = $('#composerInput');
    input?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendMessage('#composerInput');
      }
    });
    $('#sendBtn')?.addEventListener('click', () => sendMessage('#composerInput'));
    const chatInput = $('#cvChatInput');
    chatInput?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendMessage('#cvChatInput');
      }
    });
    $('#cvChatSend')?.addEventListener('click', () => sendMessage('#cvChatInput'));

    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => scheduleLayout());
      for (const selector of [
        '#conversationPane',
        '#entrySlot',
        '#legacySlot',
        '#cvStage',
        '#cvChat',
      ]) {
        const el = $(selector);
        if (el) observer.observe(el);
      }
    }
    window.addEventListener('resize', scheduleLayout);
  }

  // ─── 启动 ────────────────────────────────────────────────────────
  function init() {
    document.documentElement.dataset.mode = state.mode;
    document.body.dataset.mode = state.mode;
    bindEvents();
    bindCanvasInteractions();
    renderMessages();
    refresh();
    scheduleLayout();
  }

  // 调试 / 验证接口
  window.__cvDemo = {
    getState: () => state,
    setDemoView,
    setAppView,
    openNode: (nodeId) => selectNode(nodeId),
    closeInspector,
    setChatDock: setChatDockOpen,
    startRetry,
    resetDemo,
    fitCanvas,
    zoomBy,
    focusCard,
    resetLayout: resetCanvasLayout,
    moveCard: (id, x, y) => {
      if (!state.layout[id]) return;
      state.layout[id] = { x, y };
      const el = $(`#cvCardsHost [data-card-id="${id}"]`);
      if (el) {
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
      }
      drawCanvasEdges();
      renderMinimap();
    },
  };

  // 脚本位于 </body> 之前：若原型 DOM 已就绪则立即初始化（同时兼容 jsdom 的
  // readyState='loading' 阶段），否则等待 DOMContentLoaded。
  if ($('#messageList')) {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  }
})();
