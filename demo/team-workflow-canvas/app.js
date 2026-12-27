/**
 * OpenAWork · 动态工作流画布原型脚本
 *
 * 纯静态演示（无构建、无外部依赖）。核心思路：
 *   - 把「团队动态」与「错误诊断简报」从对话流尾部的堆叠卡片，聚合为一条
 *     可折叠的工作流画布（节点状态 + 动态边 + 事件 ticker）。
 *   - 详情改为浮层（节点/诊断 inspector、动态时间线抽屉），不参与布局流，
 *     因此不再挤压对话区高度。
 *   - 保留「改造前」对照视图，实时展示两种方案下对话区净高与组件占位。
 *
 * 所有数据均为前端模拟，不代表后端契约。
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

  // ─── 数据模型 ──────────────────────────────────────────────────────
  const LAYERS = [
    {
      id: 'reception',
      label: '接待层',
      code: 'RE',
      role: '需求接待',
      desc: '承接用户输入，整理上下文并把需求派发给规划层。',
    },
    {
      id: 'pm1',
      label: '规划层',
      code: 'PM1',
      role: '任务规划',
      desc: '把需求拆解为可执行的任务清单，并生成交接单。',
    },
    {
      id: 'pm2',
      label: '管控层',
      code: 'PM2',
      role: '质量管控',
      desc: '审核规划产出与执行结果，控制重试、暂停与回退。',
    },
    {
      id: 'executor',
      label: '执行层',
      code: 'EX',
      role: '执行落地',
      desc: '按任务清单并行执行，产出代码、样式与文档。',
    },
    {
      id: 'tester',
      label: '测试层',
      code: 'QA',
      role: '验证测试',
      desc: '运行测试与回归检查，汇总通过率与阻塞问题。',
    },
    {
      id: 'reviewer',
      label: '评审层',
      code: 'RV',
      role: '交付评审',
      desc: '复核交付质量并生成评审结论与产出清单。',
    },
  ];
  const LAYER_MAP = Object.fromEntries(LAYERS.map((layer) => [layer.id, layer]));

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
      text: '收到，我先梳理一下这次需求的范围。\n\n当前进度：任务总数 0，已完成 0，完成率 0%。还有可执行任务被阻塞：有 3 个活动交待在等待结果。\n\n阻塞点在规划环节——规划输出连续为空，不是需求本身的问题。下一步会重试规划生成；如果仍然失败，可以在工作流画布里查看诊断并一键重试。',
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

  function createInitialState() {
    return {
      view: 'canvas',
      placement: 'bottom',
      mode: 'light',
      collapsed: false,
      selectedNodeId: null,
      inspectorOpen: false,
      drawerOpen: false,
      layerFilter: 'all',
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
      legacyDiagCollapsed: false,
      legacyDynExpanded: false,
      running: false,
      timers: [],
      toastTimer: null,
    };
  }

  let state = createInitialState();
  let layoutRaf = 0;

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
    if (state.running || LAYERS.some((layer) => state.nodes[layer.id].status === 'running')) {
      return 'running';
    }
    if (LAYERS.every((layer) => state.nodes[layer.id].status === 'done')) return 'done';
    return 'idle';
  }

  function summaryText() {
    const failedNode = LAYERS.find((layer) => state.nodes[layer.id].status === 'failed');
    if (state.failures.length > 0) {
      return `${failedNode ? failedNode.label : '节点'}阻塞 · ${state.failures.length} 项失败`;
    }
    const running = LAYERS.filter((layer) => state.nodes[layer.id].status === 'running');
    if (running.length > 0) {
      return `运行中 · ${running.map((layer) => layer.label).join('、')}`;
    }
    const doneCount = LAYERS.filter((layer) => state.nodes[layer.id].status === 'done').length;
    if (doneCount === LAYERS.length) {
      return `全部完成 · ${doneCount} / ${LAYERS.length} 节点`;
    }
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
        return '<span class="wf-spinner" aria-hidden="true"></span>';
      case 'waiting':
        return '◌';
      default:
        return '·';
    }
  }

  // ─── 消息流 ────────────────────────────────────────────────────────
  function renderMessages() {
    const list = $('#messageList');
    if (!list) return;
    list.innerHTML = state.messages
      .map((message) => {
        if (message.role === 'user') {
          return `<div class="msg msg--user">
            <div class="msg__bubble">${escapeHtml(message.text).replace(/\n/g, '<br />')}</div>
            <span class="msg__time">${escapeHtml(message.time)}</span>
          </div>`;
        }
        const layer = LAYER_MAP[message.layerId] || { role: '', label: message.author };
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

  function sendMessage() {
    const input = $('#composerInput');
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    state.messages.push({
      id: `m-${Date.now()}`,
      role: 'user',
      time: currentTimeLabel(),
      text,
    });
    input.value = '';
    renderMessages();
    const scroll = $('#conversationScroll');
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }

  // ─── 工作流画布 ────────────────────────────────────────────────────
  function nodeHtml(layer) {
    const node = state.nodes[layer.id];
    const failCount = state.failures.filter((item) => item.nodeId === layer.id).length;
    const selected = state.selectedNodeId === layer.id && state.inspectorOpen;
    const progress = node.status === 'running' ? node.progress : node.status === 'done' ? 100 : 0;
    const badge =
      failCount > 0
        ? `<span class="wf-node__badge" aria-label="${failCount} 项失败">${failCount}</span>`
        : '';
    return `<button type="button" class="wf-node" id="wfNode-${layer.id}" data-node-id="${layer.id}" data-status="${node.status}"${selected ? ' aria-pressed="true"' : ''} aria-label="${escapeHtml(layer.label)}，${escapeHtml(nodeStatusText(layer.id))}，点击查看详情">
      <span class="wf-node__top">
        <span class="wf-node__icon" aria-hidden="true">${nodeIcon(node.status)}</span>
        <span class="wf-node__name">${escapeHtml(layer.label)}</span>
        ${badge}
      </span>
      <span class="wf-node__code">${escapeHtml(layer.code)} · ${escapeHtml(layer.role)}</span>
      <span class="wf-node__meta">${escapeHtml(nodeStatusText(layer.id))}</span>
      <span class="wf-node__progress" aria-hidden="true"><i style="width:${progress}%"></i></span>
    </button>`;
  }

  function miniBarsHtml() {
    return LAYERS.map((layer) => `<i data-status="${state.nodes[layer.id].status}"></i>`).join('');
  }

  function pickFailureNodeId() {
    return (
      LAYERS.find((layer) => state.nodes[layer.id].status === 'failed')?.id ||
      state.failures[0]?.nodeId ||
      'pm1'
    );
  }

  function canvasHtml() {
    const failCount = state.failures.length;
    const eventsCount = state.events.length;
    const live = liveState();
    const summary = summaryText();
    const failPill =
      failCount > 0
        ? `<button type="button" class="wf-pill wf-pill--danger" id="wfFailurePill" data-action="open-failures" title="查看诊断并重试">✕ ${failCount} 项失败<span class="wf-pill__sub">· 规划层</span></button>`
        : '';
    const eventsPill = `<button type="button" class="wf-pill wf-pill--ghost" id="wfEventsPill" data-action="open-timeline" title="打开团队动态时间线">◷ ${eventsCount} 条动态</button>`;

    if (state.collapsed) {
      return `<section class="wf-canvas is-collapsed" data-testid="canvas" aria-label="动态工作流画布（已收起）">
        <div class="wf-collapsed">
          <button type="button" class="wf-collapsed__main" data-action="expand" aria-expanded="false" aria-label="展开工作流画布">
            <span class="wf-live-dot" data-state="${live}" aria-hidden="true"></span>
            <span class="wf-title">工作流</span>
            <span class="wf-mini" aria-hidden="true">${miniBarsHtml()}</span>
            <span class="wf-collapsed__text">${escapeHtml(summary)}</span>
          </button>
          ${failPill}
          ${eventsPill}
          <button type="button" class="wf-icon-btn" data-action="expand" aria-label="展开工作流画布" title="展开画布">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true"><path d="m6 15 6-6 6 6" stroke-linecap="round" stroke-linejoin="round" /></svg>
          </button>
        </div>
      </section>`;
    }

    const latest = state.events[state.events.length - 1];
    const latestLayer = latest ? LAYER_MAP[latest.nodeId] : null;
    const ticker = latest
      ? `<footer class="wf-ticker">
          <span class="wf-ticker__dot" data-tone="${escapeHtml(latest.tone)}" aria-hidden="true"></span>
          <time>${escapeHtml(latest.time)}</time>
          <span class="wf-layer-chip" data-node="${escapeHtml(latest.nodeId)}">${escapeHtml(latestLayer?.label || latest.nodeId)}</span>
          <span class="wf-ticker__text">${escapeHtml(latest.title)} · ${escapeHtml(latest.summary)}</span>
          <button type="button" class="wf-ticker__more" data-action="open-timeline">全部动态 →</button>
        </footer>`
      : '';

    return `<section class="wf-canvas" data-testid="canvas" aria-label="动态工作流画布">
      <header class="wf-head">
        <div class="wf-head__title">
          <span class="wf-live-dot" data-state="${live}" aria-hidden="true"></span>
          <strong>工作流画布</strong>
          <span class="wf-summary">${escapeHtml(summary)}</span>
        </div>
        <div class="wf-head__actions">
          ${failPill}
          ${eventsPill}
          <button type="button" class="wf-icon-btn" data-action="collapse" aria-expanded="true" aria-label="收起工作流画布" title="收起画布">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true"><path d="m6 9 6 6 6-6" stroke-linecap="round" stroke-linejoin="round" /></svg>
          </button>
        </div>
      </header>
      <div class="wf-viewport">
        <div class="wf-graph" id="wfGraph">
          <svg class="wf-edges" id="wfEdges" aria-hidden="true"></svg>
          ${LAYERS.map((layer) => nodeHtml(layer)).join('')}
        </div>
      </div>
      ${ticker}
    </section>`;
  }

  function renderDock() {
    const top = $('#dockTop');
    const bottom = $('#dockBottom');
    if (!top || !bottom) return;
    if (state.view !== 'canvas') {
      top.innerHTML = '';
      bottom.innerHTML = '';
      return;
    }
    const target = state.placement === 'top' ? top : bottom;
    const other = state.placement === 'top' ? bottom : top;
    other.innerHTML = '';
    target.innerHTML = canvasHtml();
    // 同步先画一版（jsdom / 首帧占位），下一帧再按真实布局校正。
    layoutCanvasEdges();
  }

  /**
   * 依据节点实际位置重绘节点间连线，兼容任意宽度与横向滚动。
   * jsdom / 未布局环境下退化为等分列坐标。
   */
  function layoutCanvasEdges() {
    const graph = $('#wfGraph');
    const svg = $('#wfEdges');
    if (!graph || !svg) return;
    const nodes = $$('.wf-node', graph);
    if (nodes.length < 2) return;

    const graphRect = graph.getBoundingClientRect();
    const width = graph.scrollWidth || graphRect.width || 720;
    const height = graph.clientHeight || graphRect.height || 84;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));

    let markup = '';
    for (let index = 0; index < nodes.length - 1; index += 1) {
      const current = nodes[index];
      const next = nodes[index + 1];
      const currentRect = current.getBoundingClientRect();
      const nextRect = next.getBoundingClientRect();
      let x1;
      let y1;
      let x2;
      let y2;
      if (!currentRect.width || !nextRect.width || !graphRect.width) {
        const col = width / nodes.length;
        x1 = col * (index + 1) - 14;
        x2 = col * (index + 1) + 14;
        y1 = height / 2;
        y2 = height / 2;
      } else {
        x1 = currentRect.right - graphRect.left;
        y1 = currentRect.top - graphRect.top + currentRect.height / 2;
        x2 = nextRect.left - graphRect.left;
        y2 = nextRect.top - graphRect.top + nextRect.height / 2;
      }
      const control = Math.max(10, (x2 - x1) * 0.55);
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + control).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - control).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;

      const sourceStatus = state.nodes[LAYERS[index].id]?.status || 'idle';
      const targetStatus = state.nodes[LAYERS[index + 1].id]?.status || 'idle';
      let edgeClass = 'wf-edge is-idle';
      if (targetStatus === 'failed' || sourceStatus === 'failed') edgeClass = 'wf-edge is-failed';
      else if (targetStatus === 'running') edgeClass = 'wf-edge is-running';
      else if (targetStatus === 'done') edgeClass = 'wf-edge is-done';
      else if (targetStatus === 'waiting') edgeClass = 'wf-edge is-waiting';

      markup += `<path id="wfEdge-${index}" class="${edgeClass}" d="${d}" />`;
      if (targetStatus === 'running') {
        markup += `<circle class="wf-particle" r="2.8" aria-hidden="true"><animateMotion dur="1.5s" repeatCount="indefinite" rotate="auto"><mpath href="#wfEdge-${index}" /></animateMotion></circle>`;
      }
    }
    svg.innerHTML = markup;
  }

  function updateNodeProgressInPlace(nodeId) {
    const node = state.nodes[nodeId];
    const el = document.getElementById(`wfNode-${nodeId}`);
    if (!el) return;
    const meta = $('.wf-node__meta', el);
    const fill = $('.wf-node__progress i', el);
    if (meta) meta.textContent = `运行中 ${node.progress}%`;
    if (fill) fill.style.width = `${node.progress}%`;
  }

  // ─── 错误诊断 / 节点 Inspector ────────────────────────────────────
  function inspectorHtml(layer) {
    const node = state.nodes[layer.id];
    const failures = state.failures.filter((item) => item.nodeId === layer.id);
    const allLayerEvents = state.events.filter((event) => event.nodeId === layer.id);
    const recentEvents = allLayerEvents.slice(-3).reverse();
    const statusText = nodeStatusText(layer.id);

    const failureSection = failures.length
      ? `<section class="insp-section">
          <div class="insp-section__title"><span>错误诊断简报</span><span class="pill-count">${failures.length} 项</span></div>
          <div class="diag-group">
            <div class="diag-group__head">
              <span class="diag-group__icon" aria-hidden="true">⚠</span>
              <strong>${escapeHtml(failures[0].category)}</strong>
              <span class="diag-group__count">${failures.length} 项</span>
            </div>
            ${failures
              .map(
                (failure) => `<div class="diag-row">
                  <span class="diag-row__layer">[${escapeHtml(failure.layerLabel)}]</span>
                  <span class="diag-row__msg" title="${escapeHtml(failure.message)}">${escapeHtml(failure.message)}</span>
                  <button type="button" class="diag-row__dismiss" data-action="dismiss-failure" data-failure-id="${escapeHtml(failure.id)}" aria-label="关闭该失败项">关闭</button>
                </div>`,
              )
              .join('')}
          </div>
          <div class="insp-actions">
            <button type="button" class="btn-primary" data-action="retry">↻ 一键重试失败任务</button>
            <button type="button" class="btn-ghost" data-action="dismiss-failures" data-node-id="${layer.id}">关闭全部</button>
          </div>
        </section>`
      : '';

    const eventsSection = recentEvents.length
      ? `<section class="insp-section">
          <div class="insp-section__title"><span>最近动态</span><span class="insp-section__hint">${recentEvents.length} / ${allLayerEvents.length}</span></div>
          <ul class="insp-events">
            ${recentEvents
              .map(
                (event) => `<li class="insp-event" data-tone="${escapeHtml(event.tone)}">
                  <span class="insp-event__dot" aria-hidden="true"></span>
                  <div class="insp-event__body">
                    <div class="insp-event__top"><strong>${escapeHtml(event.title)}</strong><time>${escapeHtml(event.time)}</time></div>
                    <p>${escapeHtml(event.summary)}</p>
                  </div>
                </li>`,
              )
              .join('')}
          </ul>
        </section>`
      : `<section class="insp-section"><div class="insp-empty">该节点暂无动态记录，等待上游交接后自动更新。</div></section>`;

    return `<div class="insp-head">
        <span class="insp-icon" data-status="${node.status}" data-node="${layer.id}" aria-hidden="true">${nodeIcon(node.status)}</span>
        <div class="insp-title">
          <strong>${escapeHtml(layer.label)}</strong>
          <span>${escapeHtml(layer.code)} · ${escapeHtml(layer.role)}</span>
        </div>
        <span class="insp-state" data-status="${node.status}">${escapeHtml(statusText)}</span>
        <button type="button" class="icon-btn icon-btn--sm" data-action="close-inspector" aria-label="关闭节点详情">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" stroke-linecap="round" /></svg>
        </button>
      </div>
      <p class="insp-desc">${escapeHtml(layer.desc)}</p>
      ${failureSection}
      ${eventsSection}
      <footer class="insp-foot">
        <button type="button" class="link-btn" data-action="open-timeline-filter" data-node-id="${layer.id}">在时间线中查看该层全部动态 →</button>
      </footer>`;
  }

  function positionInspector() {
    const el = $('#inspector');
    const pane = $('#conversationPane');
    if (!el || !pane || el.hidden || !state.selectedNodeId) return;
    const node = document.getElementById(`wfNode-${state.selectedNodeId}`);
    const paneRect = pane.getBoundingClientRect();
    if (!node || !paneRect.width) {
      el.style.left = '12px';
      el.style.top = '46px';
      el.style.bottom = 'auto';
      return;
    }
    const nodeRect = node.getBoundingClientRect();
    const width = Math.min(360, Math.max(260, paneRect.width - 24));
    el.style.width = `${width}px`;
    const height = el.offsetHeight || 320;
    let left = nodeRect.left - paneRect.left + nodeRect.width / 2 - width / 2;
    left = Math.max(12, Math.min(paneRect.width - width - 12, left));
    let top;
    const nodeTopInPane = nodeRect.top - paneRect.top;
    if (nodeTopInPane < paneRect.height / 2) {
      top = nodeRect.bottom - paneRect.top + 8;
    } else {
      top = nodeTopInPane - height - 8;
    }
    top = Math.max(40, Math.min(Math.max(40, paneRect.height - height - 12), top));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.bottom = 'auto';
  }

  function renderInspector() {
    const el = $('#inspector');
    if (!el) return;
    const layer = state.selectedNodeId ? LAYER_MAP[state.selectedNodeId] : null;
    if (!state.inspectorOpen || !layer) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    el.innerHTML = inspectorHtml(layer);
    el.setAttribute('aria-label', `${layer.label}节点详情`);
  }

  function toggleNodeInspector(nodeId) {
    if (!LAYER_MAP[nodeId]) return;
    if (state.selectedNodeId === nodeId && state.inspectorOpen) {
      closeInspector();
      return;
    }
    state.selectedNodeId = nodeId;
    state.inspectorOpen = true;
    refresh();
  }

  function closeInspector() {
    if (!state.inspectorOpen) return;
    state.inspectorOpen = false;
    const el = $('#inspector');
    if (el) {
      el.hidden = true;
      el.innerHTML = '';
    }
    $$('.wf-node[aria-pressed="true"]').forEach((node) => node.removeAttribute('aria-pressed'));
  }

  // ─── 动态时间线抽屉 ────────────────────────────────────────────────
  function renderDrawer() {
    const drawer = $('#timelineDrawer');
    const backdrop = $('#drawerBackdrop');
    if (!drawer || !backdrop) return;
    drawer.hidden = !state.drawerOpen;
    backdrop.hidden = !state.drawerOpen;
    if (!state.drawerOpen) return;

    const total = state.events.length;
    const countEl = $('#drawerCount');
    if (countEl) countEl.textContent = String(total);

    const presentLayers = LAYERS.filter((layer) =>
      state.events.some((event) => event.nodeId === layer.id),
    );
    if (
      state.layerFilter !== 'all' &&
      !presentLayers.some((layer) => layer.id === state.layerFilter)
    ) {
      state.layerFilter = 'all';
    }
    const filters = $('#drawerFilters');
    if (filters) {
      const chips = [
        `<button type="button" class="filter-chip" data-filter="all" aria-pressed="${state.layerFilter === 'all'}">全部 ${total}</button>`,
        ...presentLayers.map((layer) => {
          const count = state.events.filter((event) => event.nodeId === layer.id).length;
          return `<button type="button" class="filter-chip" data-filter="${layer.id}" aria-pressed="${state.layerFilter === layer.id}">${escapeHtml(layer.label)} ${count}</button>`;
        }),
      ];
      filters.innerHTML = chips.join('');
    }

    const filtered = state.events
      .filter((event) => state.layerFilter === 'all' || event.nodeId === state.layerFilter)
      .slice()
      .reverse();
    const body = $('#drawerBody');
    if (body) {
      body.innerHTML = `<ol class="timeline" aria-label="团队动态列表">
        ${filtered
          .map((event) => {
            const layer = LAYER_MAP[event.nodeId];
            const actionChips = (event.actions || [])
              .map((action) => `<span class="mini-chip">${escapeHtml(action)}</span>`)
              .join('');
            return `<li class="timeline__item" data-tone="${escapeHtml(event.tone)}">
              <span class="timeline__rail" aria-hidden="true"><i></i></span>
              <button type="button" class="timeline__card" data-action="locate-node" data-node-id="${escapeHtml(event.nodeId)}">
                <span class="timeline__meta">
                  <time>${escapeHtml(event.time)}</time>
                  <span class="wf-layer-chip" data-node="${escapeHtml(event.nodeId)}">${escapeHtml(layer?.label || event.nodeId)}</span>
                  <span class="timeline__type">${escapeHtml(event.eventLabel)}</span>
                </span>
                <strong class="timeline__title">${escapeHtml(event.title)}${event.count > 1 ? ` <span class="timeline__x">×${event.count}</span>` : ''}</strong>
                <span class="timeline__summary">${escapeHtml(event.summary)}</span>
                ${actionChips ? `<span class="timeline__chips">${actionChips}</span>` : ''}
              </button>
            </li>`;
          })
          .join('')}
      </ol>`;
    }
  }

  function openDrawer(layerFilter) {
    if (layerFilter) state.layerFilter = layerFilter;
    state.drawerOpen = true;
    renderDrawer();
  }

  function closeDrawer() {
    if (!state.drawerOpen) return;
    state.drawerOpen = false;
    renderDrawer();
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
    if (!pane || !scroll) return;
    const paneHeight = pane.clientHeight;
    const scrollHeight = scroll.clientHeight;
    const hasLayout = paneHeight > 0 && scrollHeight > 0;
    const fallbackRatio = state.view === 'before' ? 24 : 68;
    const ratio = hasLayout ? Math.round((scrollHeight / paneHeight) * 100) : fallbackRatio;

    let occupied = 0;
    if (state.view === 'before') {
      const legacy = $('#legacySlot');
      occupied = legacy && !legacy.hidden ? legacy.offsetHeight : 0;
    } else {
      const canvas = $('.wf-canvas');
      occupied = canvas ? canvas.offsetHeight : 0;
    }

    const label = $('#spaceMeterLabel');
    const bar = $('#spaceMeterBar');
    if (label) {
      label.textContent = `对话区净高 ${ratio}%${occupied > 0 ? ` · 占位 ${occupied}px` : ''}`;
    }
    if (bar) bar.style.width = `${Math.max(4, Math.min(100, ratio))}%`;
    pane.dataset.space = ratio < 40 ? 'low' : 'ok';
  }

  function scheduleLayout() {
    const run = () => {
      layoutCanvasEdges();
      updateSpaceMeter();
      positionInspector();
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
    const isCanvas = state.view === 'canvas';
    document.documentElement.dataset.mode = state.mode;
    document.body.dataset.mode = state.mode;
    document.body.dataset.view = state.view;

    const beforeBtn = $('#viewBefore');
    const canvasBtn = $('#viewCanvas');
    if (beforeBtn) {
      beforeBtn.setAttribute('aria-selected', String(!isCanvas));
      beforeBtn.tabIndex = isCanvas ? -1 : 0;
    }
    if (canvasBtn) {
      canvasBtn.setAttribute('aria-selected', String(isCanvas));
      canvasBtn.tabIndex = isCanvas ? 0 : -1;
    }
    const placementGroup = $('#placementGroup');
    if (placementGroup) {
      placementGroup.classList.toggle('is-disabled', !isCanvas);
      placementGroup.setAttribute('aria-disabled', String(!isCanvas));
    }
    $$('#placementGroup [data-placement-toggle]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.placementToggle === state.placement));
      btn.disabled = !isCanvas;
    });
    const themeLabel = $('#themeToggleLabel');
    if (themeLabel) themeLabel.textContent = state.mode === 'light' ? '深色' : '浅色';

    const pane = $('#conversationPane');
    if (pane) {
      pane.dataset.view = state.view;
      pane.dataset.placement = state.placement;
    }
    const legacySlot = $('#legacySlot');
    if (legacySlot) legacySlot.hidden = state.view !== 'before';
  }

  function refresh() {
    syncControls();
    renderDock();
    if (state.view === 'before') {
      renderLegacy();
    } else {
      const legacySlot = $('#legacySlot');
      if (legacySlot) legacySlot.innerHTML = '';
    }
    renderInspector();
    renderDrawer();
    updateRunChip();
    scheduleLayout();
  }

  // ─── 事件 / 模拟推进 ─────────────────────────────────────────────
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
      updateNodeProgressInPlace(nodeId);
      if (progress >= 100) {
        clearInterval(id);
        state.timers = state.timers.filter((timerId) => timerId !== id);
        done();
      }
    }, duration / steps);
    state.timers.push(id);
    return id;
  }

  function runNode(nodeId, duration, completionEvent, next) {
    setNode(nodeId, 'running', 0);
    refresh();
    animateProgress(nodeId, duration, () => {
      setNode(nodeId, 'done', 100);
      addEvent({ nodeId, ...completionEvent });
      refresh();
      if (next) schedule(next, 240);
    });
  }

  function finishWorkflow() {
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
            summary: '首页组件、样式重构、数据接入全部落地',
            actions: ['首页组件', '样式重构', '数据接入'],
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
                );
              },
            );
          },
        );
      },
    );
  }

  function startRetry() {
    if (state.running) return;
    const failedCount = state.failures.length;
    if (failedCount === 0 && liveState() === 'done') return;

    state.running = true;
    state.failures = [];
    state.selectedNodeId = 'pm1';
    state.inspectorOpen = false;
    state.collapsed = false;

    addEvent({
      nodeId: 'pm1',
      tone: 'info',
      title: '收到重试指令',
      summary: `重新生成任务拆分（第 ${failedCount || 1} 次尝试）`,
      actions: ['reply_direct'],
    });
    setNode('pm1', 'running', 0);
    refresh();
    showToast(failedCount > 0 ? `已开始重试 ${failedCount} 项失败任务` : '已重新开始规划');

    animateProgress('pm1', 1000, () => {
      setNode('pm1', 'done', 100);
      addEvent({
        nodeId: 'pm1',
        tone: 'success',
        title: '规划完成',
        summary: '任务已拆分为 3 条子任务：首页改版 / 样式走查 / 数据核对',
        actions: ['首页改版', '样式走查', '数据核对'],
        count: 3,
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
  function setView(view) {
    if (view !== 'before' && view !== 'canvas') return;
    if (state.view === view) return;
    state.view = view;
    state.inspectorOpen = false;
    state.drawerOpen = false;
    refresh();
    scheduleLayout();
  }

  function setPlacement(placement) {
    if (placement !== 'top' && placement !== 'bottom') return;
    if (state.view !== 'canvas' || state.placement === placement) return;
    state.placement = placement;
    state.inspectorOpen = false;
    refresh();
    scheduleLayout();
  }

  function toggleTheme() {
    state.mode = state.mode === 'light' ? 'dark' : 'light';
    if (state.inspectorOpen) positionInspector();
    scheduleLayout();
    syncThemeOnly();
    showToast(state.mode === 'dark' ? '已切换到深色主题' : '已切换到浅色主题');
  }

  function syncThemeOnly() {
    document.documentElement.dataset.mode = state.mode;
    document.body.dataset.mode = state.mode;
    const themeLabel = $('#themeToggleLabel');
    if (themeLabel) themeLabel.textContent = state.mode === 'light' ? '深色' : '浅色';
  }

  function resetDemo() {
    clearTimers();
    if (state.toastTimer) clearTimeout(state.toastTimer);
    const previous = { view: state.view, placement: state.placement, mode: state.mode };
    state = createInitialState();
    state.view = previous.view;
    state.placement = previous.placement;
    state.mode = previous.mode;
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
      case 'collapse':
        state.collapsed = true;
        state.inspectorOpen = false;
        refresh();
        break;
      case 'expand':
        state.collapsed = false;
        refresh();
        break;
      case 'open-failures': {
        state.collapsed = false;
        state.selectedNodeId = pickFailureNodeId();
        state.inspectorOpen = true;
        refresh();
        break;
      }
      case 'open-timeline':
        openDrawer(state.layerFilter);
        break;
      case 'open-timeline-filter':
        closeInspector();
        openDrawer(actionEl.dataset.nodeId || 'all');
        break;
      case 'close-inspector':
        closeInspector();
        break;
      case 'close-drawer':
        closeDrawer();
        break;
      case 'retry':
        startRetry();
        break;
      case 'dismiss-failure':
        dismissFailure(actionEl.dataset.failureId);
        break;
      case 'dismiss-failures':
        dismissFailuresFor(actionEl.dataset.nodeId || findNodeIdFromInspector());
        break;
      case 'locate-node': {
        const nodeId = actionEl.dataset.nodeId;
        closeDrawer();
        if (nodeId) {
          state.selectedNodeId = nodeId;
          state.inspectorOpen = true;
          refresh();
        }
        break;
      }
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

  function findNodeIdFromInspector() {
    return state.selectedNodeId || 'pm1';
  }

  // ─── 事件绑定 ────────────────────────────────────────────────────
  function bindEvents() {
    // 顶部控制
    $('#viewBefore')?.addEventListener('click', () => setView('before'));
    $('#viewCanvas')?.addEventListener('click', () => setView('canvas'));
    $$('#placementGroup [data-placement-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => setPlacement(btn.dataset.placementToggle));
    });
    $('#themeToggle')?.addEventListener('click', toggleTheme);
    $('#resetDemo')?.addEventListener('click', resetDemo);

    // 视图切换 Tab 键盘左右
    const tabList = $('.demo-controls [role="tablist"]');
    tabList?.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const nextView = state.view === 'canvas' ? 'before' : 'canvas';
      setView(nextView);
      $(nextView === 'canvas' ? '#viewCanvas' : '#viewBefore')?.focus();
    });

    // 全局动作委托（按钮、基线面板、ticker、抽屉卡片等）
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      const actionEl = target.closest('[data-action]');
      if (actionEl) {
        if (actionEl.tagName === 'DIV' && actionEl.getAttribute('role') === 'button') {
          // 让 role=button 的头部只在点击非内部按钮时触发折叠
          if (target.closest('button') && target.closest('button') !== actionEl) return;
        }
        event.stopPropagation();
        handleAction(actionEl);
        return;
      }

      const nodeEl = target.closest('.wf-node');
      if (nodeEl) {
        toggleNodeInspector(nodeEl.dataset.nodeId);
        return;
      }

      // 抽屉筛选
      const filterEl = target.closest('[data-filter]');
      if (filterEl) {
        state.layerFilter = filterEl.dataset.filter;
        renderDrawer();
        return;
      }

      // 点击抽屉遮罩关闭
      if (target.id === 'drawerBackdrop') closeDrawer();
    });

    // 点击 Inspector / 节点以外区域关闭浮层
    document.addEventListener('pointerdown', (event) => {
      if (!state.inspectorOpen) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (
        target.closest('#inspector') ||
        target.closest('.wf-node') ||
        target.closest('#wfFailurePill')
      )
        return;
      closeInspector();
    });

    // 键盘
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (state.inspectorOpen) {
          closeInspector();
        } else if (state.drawerOpen) {
          closeDrawer();
        }
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const actionEl = target.closest('[data-action]');
      if (actionEl && actionEl.tagName !== 'BUTTON') {
        event.preventDefault();
        handleAction(actionEl);
      }
    });

    // 输入框
    const input = $('#composerInput');
    input?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendMessage();
      }
    });
    $('#sendBtn')?.addEventListener('click', sendMessage);

    // 尺寸变化时重绘连线与空间计量
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => scheduleLayout());
      const pane = $('#conversationPane');
      if (pane) observer.observe(pane);
      const dockTop = $('#dockTop');
      const dockBottom = $('#dockBottom');
      const legacySlot = $('#legacySlot');
      if (dockTop) observer.observe(dockTop);
      if (dockBottom) observer.observe(dockBottom);
      if (legacySlot) observer.observe(legacySlot);
    }
    window.addEventListener('resize', scheduleLayout);
  }

  // ─── 启动 ────────────────────────────────────────────────────────
  function init() {
    document.documentElement.dataset.mode = state.mode;
    document.body.dataset.mode = state.mode;
    bindEvents();
    renderMessages();
    refresh();
    scheduleLayout();
  }

  // 调试 / 验证接口
  window.__wfDemo = {
    getState: () => state,
    setView,
    setPlacement,
    toggleTheme,
    startRetry,
    resetDemo,
    openNode: (nodeId) => {
      state.selectedNodeId = nodeId;
      state.inspectorOpen = true;
      refresh();
    },
    openDrawer,
    closeDrawer,
  };

  // 脚本位于 </body> 之前：若原型 DOM 已就绪则立即初始化（同时兼容 jsdom 的
  // readyState='loading' 阶段），否则等待 DOMContentLoaded。
  if ($('#messageList')) {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  }
})();
