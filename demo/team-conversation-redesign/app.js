(() => {
  'use strict';

  const APP = document.getElementById('app');
  if (!APP) return;

  const initialParams = new URLSearchParams(window.location.search);
  const initialModeParam = initialParams.get('mode');
  if (initialParams.get('embed') === '1') document.documentElement.classList.add('is-embed');

  /* ── 图标 ─────────────────────────────────────────────────── */

  const BRAND_SVG = `<svg viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M14 2.5 23.5 8v12L14 25.5 4.5 20V8L14 2.5Z" stroke="currentColor" stroke-width="1.6"/><path d="M14 8.2 18.7 11v5.6L14 19.4l-4.7-2.8V11L14 8.2Z" fill="currentColor" fill-opacity=".2" stroke="currentColor" stroke-width="1.4"/><circle cx="14" cy="13.8" r="1.6" fill="currentColor"/></svg>`;

  const ICONS = {
    inbox: '<path d="M4 5.5h16v13H4z"/><path d="M4 13h4l1.5 2h5L16 13h4"/>',
    message: '<path d="M5 6.5h14v9H9l-4 3v-12Z"/>',
    users:
      '<path d="M16 19v-1.5a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4V19"/><circle cx="9.5" cy="7.5" r="3"/><path d="M17 11a3 3 0 0 0 0-6M21 19v-1.5a4 4 0 0 0-3-3.87"/>',
    zap: '<path d="M13 2 4.5 13H11l-1 9 9-12h-6.5L13 2Z"/>',
    folder: '<path d="M3.5 6.5h6l2 2h9v10h-17z"/>',
    settings:
      '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v2M12 19.5v2M21.5 12h-2M4.5 12h-2M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4M18.7 18.7l-1.4-1.4M6.7 6.7 5.3 5.3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    chevronRight: '<path d="m9 6 6 6-6 6"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    arrowUpRight: '<path d="M7 17 17 7M9 7h8v8"/>',
    send: '<path d="M21 3 10 14M21 3l-7 18-4-7-7-4 18-7Z"/>',
    paperclip:
      '<path d="m20 11-8.5 8.5a5 5 0 0 1-7-7L13 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L14 7"/>',
    at: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 5 2.2A9 9 0 1 0 17.5 20"/>',
    check: '<path d="m5 12 4.5 4.5L19 7"/>',
    circle: '<circle cx="12" cy="12" r="6"/>',
    dot: '<circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
    swap: '<path d="M7 7h11M14 3l4 4-4 4M17 17H6M10 21l-4-4 4-4"/>',
    file: '<path d="M6 3.5h8l4 4v13H6z"/><path d="M14 3.5v4h4"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/>',
    x: '<path d="m6 6 12 12M18 6 6 18"/>',
    columns: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M12 4v16"/>',
    target:
      '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/>',
    panelRight: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M15 4v16"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.5M4 12h.5M4 18h.5"/>',
    activity: '<path d="M3 12h4l2.5-7 5 14 2.5-7h4"/>',
    sparkles:
      '<path d="m12 3 1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3ZM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };

  function icon(name, className = '') {
    const body = ICONS[name] || '';
    const cls = className ? ` class="${className}"` : '';
    return `<svg${cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  /* ── 演示数据 ─────────────────────────────────────────────── */

  const MODE_META = {
    baseline: {
      index: '00',
      title: '现状对照 · 主对话 + 角色窗口墙',
      desc: '保留当前双栏形态：左侧主会话，右侧按角色展开小窗口。作为视觉层级与扫读效率的对照基线。',
      tags: ['55 / 45 双栏', '角色卡折叠 / 展开', '信息密度高'],
      focus: '观察：多角色并行时，视线如何在两栏间切换。',
    },
    focus: {
      index: 'A',
      title: '主线聚焦 · 主会话 + 团队动态',
      desc: '主会话保持最高对比度，右侧只保留团队动态、当前下一步与关键产出；角色细节通过抽屉按需打开。',
      tags: ['主会话优先', '下一步显性化', '专注模式'],
      focus: '观察：能否快速回答「谁在做什么、下一步是什么」。',
    },
    roles: {
      index: 'B',
      title: '角色工作台 · 角色导航 + 上下文',
      desc: '左侧角色导航直接切换上下文，中间只看当前角色相关对话，右侧常驻当前任务、清单与交接关系。',
      tags: ['角色切换', '上下文常驻', '定向发言'],
      focus: '观察：多角色并行时，切换与定位成本是否更低。',
    },
    flow: {
      index: 'C',
      title: '任务脉络 · 阶段轨道 + 交接记录',
      desc: '以阶段轨道组织协作，把消息、交接和产出放回任务阶段里；跨层排序只作展示，不当作真实因果。',
      tags: ['阶段轨道', '交接记录', '产出关联'],
      focus: '观察：能否一眼看出当前卡点与上下游关系。',
    },
  };

  const roles = [
    {
      id: 'lin',
      name: '林夏',
      title: '产品策略',
      tone: 'accent',
      initial: '林',
      status: 'online',
      statusLabel: '在线',
      presence: 'online',
      stateLabel: '主持人',
      task: '确认最终展示方向',
      focus: '确认最终展示方向',
      summary: '把团队共识收敛成可验收的视图方向。',
      latest: '先看三种展示效果，再决定主方案。',
      upstream: [],
      downstream: ['su', 'chen'],
      outputs: [{ name: '展示方案对比', meta: '待确认 · 3 个方向' }],
      checklist: [
        { text: '明确目标与范围', done: true },
        { text: '确认最终展示方向', active: true },
        { text: '进入实现与验收', done: false },
      ],
      handoffText: '确认方向后同步给苏澄与陈默',
    },
    {
      id: 'zhou',
      name: '周屿',
      title: '体验架构',
      tone: 'aux',
      initial: '周',
      status: 'done',
      statusLabel: '已完成',
      presence: 'done',
      stateLabel: '诊断完成',
      task: '梳理现有展示边界',
      focus: '归档诊断结论与对比口径',
      summary: '把现有实现的边界与问题分层记录，作为设计输入。',
      latest: '问题不在消息渲染能力，而在展示结构。',
      upstream: ['lin'],
      downstream: ['su'],
      outputs: [
        { name: '诊断结论.md', meta: '已更新 · 10:18' },
        { name: '方案对比口径', meta: '已更新 · 10:41' },
      ],
      checklist: [
        { text: '梳理三种展示形态', done: true },
        { text: '输出诊断与对比口径', done: true },
        { text: '交接给视觉设计', done: true },
      ],
      handoffText: '诊断结论已交接给苏澄',
    },
    {
      id: 'su',
      name: '苏澄',
      title: '视觉设计',
      tone: 'contrast',
      initial: '苏',
      status: 'working',
      statusLabel: '进行中',
      presence: 'working',
      stateLabel: '整理视觉规范',
      task: '整理三种视图的视觉层级',
      focus: '收敛三种视图的视觉层级',
      summary: '让主会话保持最高对比度，角色色只承担识别，状态使用语义色。',
      latest: '主会话保持最高对比度，角色色只做识别。',
      upstream: ['zhou'],
      downstream: ['chen'],
      outputs: [
        { name: '视觉规范.fig', meta: '编辑中 · 10:44' },
        { name: '方案草图', meta: '3 个方向 · 待确认' },
      ],
      checklist: [
        { text: '收敛 A / B / C 三种方向', done: true },
        { text: '整理视觉层级与状态规范', active: true },
        { text: '交接实现约束给陈默', done: false },
      ],
      handoffText: '视觉规范确认后交接给陈默',
    },
    {
      id: 'chen',
      name: '陈默',
      title: '前端工程',
      tone: 'complement',
      initial: '陈',
      status: 'waiting',
      statusLabel: '待开始',
      presence: 'waiting',
      stateLabel: '等待方案确认',
      task: '评估视图层渐进改造',
      focus: '评估视图层渐进改造',
      summary: '复用现有消息渲染、滚动与输入能力，视图层独立分流并可回滚。',
      latest: '先做组合层分流，消息渲染能力复用。',
      upstream: ['su'],
      downstream: [],
      outputs: [{ name: '实现切分说明', meta: '草稿 · 10:46' }],
      checklist: [
        { text: '确认复用边界与数据契约', done: true },
        { text: '等待主方案确认', active: true },
        { text: '实现与验收', done: false },
      ],
      handoffText: '等待苏澄确认视觉规范后开始',
    },
  ];

  const roleById = Object.fromEntries(roles.map((role) => [role.id, role]));

  const initialPhases = [
    {
      id: 'align',
      index: '01',
      name: '对齐目标',
      owner: 'lin',
      status: 'done',
      statusLabel: '已完成',
      time: '10:02',
      summary: '明确要解决的是信息层级与协作关系可读性，而非消息渲染内核。',
      checklist: [
        { text: '明确问题与目标', done: true },
        { text: '约定只改视图层', done: true },
        { text: '确认验收口径', done: true },
      ],
      outputs: [{ name: '目标与范围', meta: '已确认' }],
      handoff: '目标同步给全体成员',
    },
    {
      id: 'diagnose',
      index: '02',
      name: '诊断现状',
      owner: 'zhou',
      status: 'done',
      statusLabel: '已完成',
      time: '10:18',
      summary: '梳理现有主对话、合并流与角色墙的展示边界。',
      checklist: [
        { text: '梳理三种展示形态', done: true },
        { text: '识别语义与扫读风险', done: true },
        { text: '交接诊断结论给设计', done: true },
      ],
      outputs: [
        { name: '诊断结论.md', meta: '3 项发现' },
        { name: '方案对比口径', meta: '已归档' },
      ],
      handoff: '周屿将诊断结论交给苏澄',
    },
    {
      id: 'design',
      index: '03',
      name: '设计提案',
      owner: 'su',
      status: 'active',
      statusLabel: '进行中',
      time: '10:36',
      summary: '收敛三种展示方向，确定主线聚焦、角色工作台与任务脉络的取舍。',
      checklist: [
        { text: '收敛 A / B / C 三种方向', done: true },
        { text: '整理视觉层级与状态规范', active: true },
        { text: '评审确认主方案', done: false },
      ],
      outputs: [
        { name: '视觉规范.fig', meta: '编辑中' },
        { name: '方案草图', meta: '3 个方向' },
      ],
      handoff: '苏澄待确认后交接视觉规范给陈默',
    },
    {
      id: 'build',
      index: '04',
      name: '实现与验收',
      owner: 'chen',
      status: 'pending',
      statusLabel: '待开始',
      time: '待开始',
      summary: '复用现有消息渲染与数据契约，只调整视图层组合。',
      checklist: [
        { text: '确认复用边界与数据契约', done: true },
        { text: '实现视图层组合分流', done: false },
        { text: '灰度、回滚与验收', done: false },
      ],
      outputs: [{ name: '实现切分说明', meta: '草稿' }],
      handoff: '等待苏澄确认视觉规范后开始',
    },
  ];

  const initialMessages = [
    {
      id: 'm1',
      phaseId: 'align',
      roleId: 'lin',
      time: '10:02',
      text: '团队会话页现在信息太散：消息在动，但很难一眼看出**谁在推进、卡在哪里、下一步是什么**。这次先聚焦视图层，不改数据模型。',
      tags: ['目标', '范围：仅视图层'],
    },
    {
      id: 'm2',
      phaseId: 'align',
      roleId: 'lin',
      time: '10:03',
      text: '验收时重点看两件事：能否快速回答谁在做什么，以及下一步是什么。先看展示层方向，不急着定实现。',
      tags: ['验收口径'],
    },
    {
      id: 'm3',
      phaseId: 'diagnose',
      roleId: 'zhou',
      time: '10:18',
      text: '看了现有实现，问题不在消息渲染能力，而在展示结构：',
      attachment: {
        type: 'diagnosis',
        title: '现状诊断',
        meta: '3 项发现',
        items: [
          { text: '主对话已有虚拟滚动、流式尾部更新，性能底座可复用', warn: false },
          { text: '合并流按时间排列，但跨层消息不代表真实因果顺序', warn: true },
          { text: '角色卡同时承载身份、状态、消息与操作，扫读成本偏高', warn: true },
        ],
        note: '建议：<strong>先把协作关系与当前焦点显性化。</strong>',
      },
    },
    {
      id: 'm4',
      phaseId: 'diagnose',
      roleId: 'zhou',
      time: '10:19',
      text: '我补了一份对比口径：主线聚焦看阅读效率，角色工作台看多角色切换，任务脉络看阶段与交接关系。',
      tags: ['对比口径'],
    },
    {
      id: 'm5',
      phaseId: 'design',
      roleId: 'su',
      time: '10:31',
      text: '基于诊断，我把方案收敛成三个方向：三者共用消息渲染，只改变组织方式。',
      attachment: {
        type: 'directions',
        title: '三种展示方向',
        meta: '可切换预览',
        items: [
          { mode: 'focus', badge: 'A', name: '主线聚焦', desc: '主会话 + 动态侧栏' },
          { mode: 'roles', badge: 'B', name: '角色工作台', desc: '角色导航 + 上下文' },
          { mode: 'flow', badge: 'C', name: '任务脉络', desc: '阶段轨道 + 交接记录' },
        ],
      },
    },
    {
      id: 'm6',
      phaseId: 'design',
      roleId: 'chen',
      time: '10:36',
      text: '实现上建议保持渐进：每种视图只做**组合层分流**，消息渲染、滚动与输入复用现有能力，后续可按会话灰度开关。',
      tags: ['仅视图层', '可独立回滚'],
    },
    {
      id: 'm7',
      phaseId: 'design',
      roleId: 'su',
      time: '10:44',
      text: '我正在整理视觉规范：主会话保持最高对比度，角色色只做识别，状态用语义色；右侧信息降一级，不再和正文抢注意力。',
      tags: ['视觉规范', '进行中'],
    },
    {
      id: 'm8',
      phaseId: 'build',
      roleId: 'chen',
      time: '10:46',
      text: '工程侧先留好两个接口：角色切换只筛视图状态，阶段切换不触发重新拉取。这样三种方案可以独立演进。',
      tags: ['实现边界'],
    },
  ];

  const initialHandoffs = [
    {
      id: 'h1',
      after: 'm4',
      from: 'zhou',
      to: 'su',
      text: '将诊断结论与对比口径交给苏澄',
      status: 'done',
    },
    {
      id: 'h2',
      after: 'm7',
      from: 'su',
      to: 'chen',
      text: '视觉规范确认后交接给陈默',
      status: 'pending',
    },
  ];

  /* ── 状态 ─────────────────────────────────────────────────── */

  const state = {
    mode: MODE_META[initialModeParam] ? initialModeParam : 'focus',
    viewport: 'fill',
    focusZen: false,
    selectedRole: 'all',
    selectedPhase: 'design',
    expandedCards: new Set(['su']),
    drawer: null,
    draft: '',
    messages: initialMessages.map((message) => ({ ...message })),
    phases: initialPhases.map((phase) => ({
      ...phase,
      checklist: phase.checklist.map((item) => ({ ...item })),
      outputs: phase.outputs.map((item) => ({ ...item })),
    })),
    handoffs: initialHandoffs.map((handoff) => ({ ...handoff })),
    nextMessageId: initialMessages.length + 1,
  };

  /* ── 工具函数 ─────────────────────────────────────────────── */

  const esc = (value) =>
    String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');

  function formatText(text) {
    return esc(text)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`(.+?)`/g, '<code>$1</code>');
  }

  function toneClass(tone) {
    return `tone-${tone}`;
  }

  function presenceClass(status) {
    if (status === 'working') return 'presence--working';
    if (status === 'done') return 'presence--done';
    if (status === 'online') return 'presence--online';
    return 'presence--waiting';
  }

  function avatar(role, size = '', withPresence = true) {
    const sizeClass = size ? ` ${size}` : '';
    return `<span class="avatar ${toneClass(role.tone)}${sizeClass}" aria-hidden="true">${esc(role.initial)}${withPresence ? `<i class="presence ${presenceClass(role.status)}"></i>` : ''}</span>`;
  }

  function activePhase() {
    return state.phases.find((phase) => phase.status === 'active') || null;
  }

  function phaseById(id) {
    return state.phases.find((phase) => phase.id === id) || null;
  }

  function activeTyping() {
    const phase = activePhase();
    if (!phase) return '';
    if (phase.id === 'design') return renderTyping('苏澄正在整理视觉规范');
    if (phase.id === 'build') return renderTyping('陈默正在评估视图层改造');
    return '';
  }

  function focusNextInfo() {
    const phase = activePhase();
    if (!phase) {
      return {
        title: '归档本次协作',
        meta: '全部阶段已完成，可以进入验收归档',
        nextTitle: '本次协作已完成，所有阶段均已归档。',
        owner: roleById.lin,
      };
    }
    if (phase.id === 'build') {
      return {
        title: '进入视图层实现与验收',
        meta: '陈默正在评估视图层渐进改造',
        nextTitle: '陈默准备进入实现与验收，等待确认视觉规范。',
        owner: roleById.chen,
      };
    }
    return {
      title: '确认团队会话的展示方向',
      meta: '苏澄正在整理 3 个视觉方向',
      nextTitle: '苏澄正在收敛视觉方向，完成后进入方案确认。',
      owner: roleById.su,
    };
  }

  function phaseStatusClass(status) {
    if (status === 'done') return 'done';
    if (status === 'active') return 'working';
    return 'waiting';
  }

  function roleThreadMessages(roleId) {
    return state.messages.filter((message) => message.roleId === roleId || message.to === roleId);
  }

  function allCardsExpanded() {
    return roles.every((role) => state.expandedCards.has(role.id));
  }

  function handoffAfter(messageId) {
    return state.handoffs.find((handoff) => handoff.after === messageId) || null;
  }

  /* ── 共享片段 ─────────────────────────────────────────────── */

  function renderHandoff(handoff) {
    const from = roleById[handoff.from];
    const to = roleById[handoff.to];
    return `<div class="handoff ${handoff.status === 'pending' ? 'is-pending' : ''}">
      <span class="handoff-chip">${icon('swap')}<span><strong>${esc(from.name)} → ${esc(to.name)}</strong> · ${esc(handoff.text)}</span></span>
    </div>`;
  }

  function renderAttachment(message) {
    const attachment = message.attachment;
    if (!attachment) return '';
    if (attachment.type === 'diagnosis') {
      return `<div class="msg-card">
        <div class="msg-card-head">
          <span class="msg-card-title">${icon('activity')}${esc(attachment.title)}</span>
          <span class="msg-card-meta">${esc(attachment.meta)}</span>
        </div>
        <ol class="finding-list">
          ${attachment.items
            .map(
              (item, index) => `<li class="finding-item ${item.warn ? 'is-warn' : ''}">
                <span class="finding-index">${String(index + 1).padStart(2, '0')}</span>
                <span>${esc(item.text)}</span>
              </li>`,
            )
            .join('')}
        </ol>
        <div class="msg-card-note">${attachment.note}</div>
      </div>`;
    }
    if (attachment.type === 'directions') {
      return `<div class="msg-card">
        <div class="msg-card-head">
          <span class="msg-card-title">${icon('layers')}${esc(attachment.title)}</span>
          <span class="msg-card-meta">${esc(attachment.meta)}</span>
        </div>
        <div class="direction-list">
          ${attachment.items
            .map(
              (
                item,
              ) => `<button class="direction-row" type="button" data-jump-mode="${item.mode}" title="在原型中查看方案 ${esc(item.badge)}">
                <span class="direction-badge">${esc(item.badge)}</span>
                <span class="direction-name">${esc(item.name)}</span>
                <span class="direction-desc">${esc(item.desc)}</span>
                ${icon('arrowUpRight', 'direction-arrow')}
              </button>`,
            )
            .join('')}
        </div>
      </div>`;
    }
    return '';
  }

  function renderMessage(message) {
    const role = roleById[message.roleId];
    const isUser = message.roleId === 'lin';
    const route = message.to && roleById[message.to] ? ` → ${roleById[message.to].name}` : '';
    return `<article class="message ${isUser ? 'is-user' : ''}" data-message-id="${esc(message.id)}">
      ${avatar(role)}
      <div class="message-body">
        <div class="message-head">
          <span class="message-name">${esc(role.name)}</span>
          <span class="message-role">${esc(role.title)}${esc(route)}</span>
          <time class="message-time">${esc(message.time)}</time>
        </div>
        <p class="message-text">${formatText(message.text)}</p>
        ${message.tags && message.tags.length ? `<div class="message-tags">${message.tags.map((tag) => `<span class="message-tag">${esc(tag)}</span>`).join('')}</div>` : ''}
        ${renderAttachment(message)}
      </div>
    </article>`;
  }

  function renderMessageList(messages) {
    return messages
      .map((message) => {
        const handoff = handoffAfter(message.id);
        return `${renderMessage(message)}${handoff ? renderHandoff(handoff) : ''}`;
      })
      .join('');
  }

  function renderTyping(label) {
    return `<div class="typing-row" aria-live="polite">
      ${avatar(roleById.su, 'avatar--sm')}
      <span>${esc(label)}</span>
      <span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>
    </div>`;
  }

  function renderEmpty(text) {
    return `<div class="context-card"><p class="context-card-desc">${esc(text)}</p></div>`;
  }

  function renderComposer(placeholder, target = '') {
    return `<form class="composer" data-composer>
      <div class="composer-inner">
        <div class="composer-box">
          ${target ? `<div class="composer-target">${icon('target')}发送到 <strong>${esc(target)}</strong></div>` : ''}
          <textarea data-composer-input rows="1" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}">${esc(state.draft)}</textarea>
          <div class="composer-tools">
            <div class="composer-tool-group">
              <button class="icon-btn" type="button" data-action="composer-tool" data-tool="附件" aria-label="添加附件" title="添加附件">${icon('paperclip')}</button>
              <button class="icon-btn" type="button" data-action="composer-tool" data-tool="提及成员" aria-label="提及成员" title="提及成员">${icon('at')}</button>
              <span class="composer-hint">Enter 发送 · Shift + Enter 换行</span>
            </div>
            <button class="send-btn" type="submit">${icon('send')}发送</button>
          </div>
        </div>
      </div>
    </form>`;
  }

  function renderArtifact(item, iconName = 'file') {
    return `<div class="artifact-row">
      <span class="artifact-icon">${icon(iconName)}</span>
      <span><span>${esc(item.name)}</span><span class="artifact-meta">${esc(item.meta)}</span></span>
    </div>`;
  }

  /* ── 全局侧栏 / 顶栏 ──────────────────────────────────────── */

  function navItem(iconName, label, count = '', active = false) {
    return `<button class="nav-item ${active ? 'is-active' : ''}" type="button" title="${esc(label)}" aria-label="${esc(label)}" ${active ? 'aria-current="page"' : 'data-action="demo-nav"'}>
      ${icon(iconName)}
      <span class="nav-label">${esc(label)}</span>
      ${count ? `<span class="nav-count">${esc(count)}</span>` : ''}
    </button>`;
  }

  function taskItem(label, active = false) {
    return `<button class="sidebar-task ${active ? 'is-active' : ''}" type="button" data-action="demo-nav">
      <i class="sidebar-task-dot" aria-hidden="true"></i><span>${esc(label)}</span>
    </button>`;
  }

  function renderSidebar() {
    return `<aside class="sidebar" aria-label="工作区导航">
      <div class="sidebar-brand">
        <span class="sidebar-brand-mark">${BRAND_SVG}</span>
        <span class="sidebar-brand-name">OpenAWork</span>
      </div>
      <div class="workspace-switch">
        <span class="workspace-avatar">AC</span>
        <div class="workspace-meta"><strong>Acme Studio</strong><span>Team workspace</span></div>
      </div>
      <div>
        <p class="nav-section-label">工作区</p>
        <nav class="nav-list" aria-label="主导航">
          ${navItem('inbox', '收件箱', '3')}
          ${navItem('message', '团队会话', '', true)}
          ${navItem('zap', '自动化')}
          ${navItem('folder', '文件')}
        </nav>
      </div>
      <div class="sidebar-recent">
        <p class="nav-section-label">最近任务</p>
        ${taskItem('重构团队会话页', true)}
        ${taskItem('结算流程梳理')}
        ${taskItem('发布前检查')}
      </div>
      <div class="sidebar-spacer"></div>
      <div class="sidebar-user">
        ${avatar(roleById.lin, 'avatar--sm')}
        <div class="user-meta"><strong>林夏</strong><span>产品策略</span></div>
        <button class="user-more" type="button" aria-label="设置" title="设置" data-action="demo-nav">${icon('settings')}</button>
      </div>
    </aside>`;
  }

  function topbarActions() {
    if (state.mode === 'baseline') {
      return `<button class="topbar-btn narrow-only narrow-only--baseline" type="button" data-action="open-wall">${icon('columns')}<span>角色墙</span></button>`;
    }
    if (state.mode === 'focus') {
      return `<button class="topbar-btn focus-zen-btn" type="button" data-action="toggle-focus-side" aria-pressed="${state.focusZen}">${icon('target')}<span>${state.focusZen ? '显示动态' : '专注模式'}</span></button>
        <button class="topbar-btn narrow-only narrow-only--focus" type="button" data-action="open-team">${icon('users')}<span>团队动态</span></button>`;
    }
    if (state.mode === 'roles') {
      return `<button class="topbar-btn narrow-only narrow-only--roles" type="button" data-action="open-context">${icon('panelRight')}<span>角色上下文</span></button>`;
    }
    return `<button class="topbar-btn narrow-only narrow-only--flow" type="button" data-action="open-phase">${icon('layers')}<span>阶段详情</span></button>`;
  }

  function renderTopbar() {
    return `<header class="topbar">
      <div class="topbar-left">
        <span class="mobile-brand" aria-hidden="true">${BRAND_SVG}</span>
        <div class="topbar-title">
          <div class="topbar-breadcrumb">${icon('layers')}<span>团队会话</span>${icon('chevronRight')}<span>协作中</span></div>
          <div class="topbar-title-row">
            <h2>重构团队会话页</h2>
            <span class="status-pill"><i class="status-dot"></i>协作中</span>
          </div>
        </div>
      </div>
      <div class="topbar-right">
        <div class="avatar-stack" aria-label="4 位成员">${roles.map((role) => avatar(role, 'avatar--sm', false)).join('')}</div>
        ${topbarActions()}
      </div>
    </header>`;
  }

  /* ── 00 · 现状对照 ────────────────────────────────────────── */

  function renderRoleCard(role) {
    const expanded = state.expandedCards.has(role.id);
    const messages = state.messages.filter((message) => message.roleId === role.id).slice(-2);
    return `<article class="role-card ${expanded ? 'is-expanded' : ''}" data-card-role="${role.id}">
      <div class="role-card-head">
        ${avatar(role)}
        <div class="role-card-id">
          <div class="role-card-name-row"><span class="role-card-name">${esc(role.name)}</span><span class="role-card-role">${esc(role.title)}</span></div>
          <div class="role-card-meta"><span>${esc(role.stateLabel)}</span><span class="sep">·</span><span>${roleThreadMessages(role.id).length} 条</span></div>
        </div>
        <button class="role-card-toggle" type="button" data-action="toggle-card" data-role="${role.id}" aria-expanded="${expanded}" aria-label="${expanded ? '收起' : '展开'}${esc(role.name)}的窗口">${icon('chevronDown')}</button>
      </div>
      ${
        expanded
          ? `<div class="mini-thread">${messages
              .map(
                (message) =>
                  `<div class="mini-msg">${avatar(role, 'avatar--sm')}<div><div class="mini-msg-meta">${esc(role.name)} · ${esc(message.time)}</div><p class="mini-msg-text">${formatText(message.text)}</p></div></div>`,
              )
              .join('')}</div>
            <div class="role-card-footer"><span class="chip">最近 ${messages.length} 条</span><button class="link-btn" type="button" data-action="open-role" data-role="${role.id}">完整会话 ${icon('arrowUpRight')}</button></div>`
          : `<div class="role-card-preview"><strong>${esc(role.name)}：</strong>${esc(role.latest)}</div>`
      }
    </article>`;
  }

  function renderWallCards({ inDrawer = false } = {}) {
    return `<div class="wall-summary">
        <span><strong>${roles.length}</strong> 个角色 · <strong>${state.messages.length}</strong> 条消息</span>
        ${inDrawer ? `<button class="btn-soft" type="button" data-action="toggle-all-cards">${icon('columns')}${allCardsExpanded() ? '全部收起' : '全部展开'}</button>` : '<span>2 进行中</span>'}
      </div>
      ${roles
        .map(
          (role) => `<div class="lane-group ${toneClass(role.tone)}">
            <div class="lane-label">${esc(role.title)}</div>
            ${renderRoleCard(role)}
          </div>`,
        )
        .join('')}`;
  }

  function renderBaseline() {
    return `<div class="mode-baseline">
      <div class="baseline-grid">
        <section class="pane baseline-main" aria-label="主对话">
          <div class="pane-bar">
            <div class="pane-title"><span class="eyebrow">主对话</span><strong>重构团队会话页</strong></div>
            <span class="chip">${state.messages.length} 条消息</span>
          </div>
          <div class="feed-scroll" data-feed="baseline">
            <div class="feed-inner">${renderMessageList(state.messages)}${activeTyping()}</div>
          </div>
          ${renderComposer('继续推进团队会话…')}
        </section>
        <aside class="pane baseline-wall" aria-label="角色窗口墙">
          <div class="pane-bar">
            <div class="pane-title"><span class="eyebrow">角色窗口墙</span><strong>4 个角色实例</strong></div>
            <button class="btn-soft" type="button" data-action="toggle-all-cards">${icon('columns')}${allCardsExpanded() ? '全部收起' : '全部展开'}</button>
          </div>
          <div class="wall-scroll">${renderWallCards()}</div>
        </aside>
      </div>
    </div>`;
  }

  /* ── A · 主线聚焦 ─────────────────────────────────────────── */

  function renderFocusOverview() {
    const phase = activePhase();
    const info = focusNextInfo();
    const doneCount = state.phases.filter((item) => item.status === 'done').length;
    const stageNumber = phase ? doneCount + 1 : doneCount;
    return `<div class="focus-overview">
      <div class="focus-overview-main">
        <p class="eyebrow">当前焦点</p>
        <div class="focus-overview-title">${icon('target')}${esc(info.title)}</div>
        <div class="focus-overview-meta">${avatar(info.owner, 'avatar--sm')}<span>${esc(info.meta)}</span><span>·</span><span>${phase ? esc(phase.name) : '全部阶段完成'}</span></div>
      </div>
      <div class="focus-overview-progress">
        <span class="progress-label">阶段 ${stageNumber} / ${state.phases.length}</span>
        <div class="phase-mini" aria-hidden="true">${state.phases.map((item) => `<i class="${item.status === 'done' ? 'is-done' : item.status === 'active' ? 'is-active' : ''}"></i>`).join('')}</div>
      </div>
    </div>`;
  }

  function renderTeamRow(role) {
    return `<button class="team-row is-${role.status}" type="button" data-action="open-role" data-role="${role.id}" aria-label="查看${esc(role.name)}的角色详情">
      ${avatar(role)}
      <span class="team-row-main">
        <span class="team-row-name">${esc(role.name)} <span class="team-row-role">${esc(role.title)}</span></span>
        <span class="team-row-latest">${esc(role.latest)}</span>
      </span>
      <span class="team-row-state">${esc(role.stateLabel)}</span>
    </button>`;
  }

  function renderFocus() {
    const info = focusNextInfo();
    const phase = activePhase();
    const side = `<aside class="focus-side" aria-label="团队动态">
      <div class="focus-side-head">
        <h3 class="focus-side-title">${icon('activity')}团队动态</h3>
        <span class="live-count"><i class="live-dot"></i>3 活跃</span>
      </div>
      <div class="next-card">
        <span class="next-label">${icon('sparkles')}接下来</span>
        <p class="next-title">${esc(info.nextTitle)}</p>
        <div class="next-meta">${avatar(info.owner, 'avatar--sm')}<span>${esc(info.owner.name)} · ${esc(info.owner.title)}</span><span>·</span><span>${phase ? `阶段 ${esc(phase.index)}` : '已完成'}</span></div>
        <button class="btn-soft" type="button" data-action="open-role" data-role="${info.owner.id}">查看角色 ${icon('arrowUpRight')}</button>
      </div>
      <div class="team-list" aria-label="团队成员">${roles.map(renderTeamRow).join('')}</div>
      <div class="side-section">
        <div class="side-section-head"><span>关键产出</span><span>2</span></div>
        ${renderArtifact({ name: '诊断结论.md', meta: '周屿 · 已归档' }, 'file')}
        ${renderArtifact({ name: '视觉规范.fig', meta: '苏澄 · 编辑中' }, 'file')}
      </div>
    </aside>`;

    return `<div class="mode-focus ${state.focusZen ? 'is-zen' : ''}">
      <div class="focus-grid">
        <section class="pane focus-main" aria-label="主对话">
          <div class="feed-scroll" data-feed="focus">
            <div class="feed-inner">
              ${renderFocusOverview()}
              ${renderMessageList(state.messages)}
              ${activeTyping()}
            </div>
          </div>
          ${renderComposer('继续推进团队会话…')}
        </section>
        ${side}
      </div>
    </div>`;
  }

  /* ── B · 角色工作台 ───────────────────────────────────────── */

  function roleContextCards(role) {
    const upstream = role.upstream.map((id) => roleById[id]);
    const downstream = role.downstream.map((id) => roleById[id]);
    return `<div class="context-card is-current">
        <span class="context-kicker">当前任务</span>
        <p class="context-card-title">${esc(role.task)}</p>
        <p class="context-card-desc">${esc(role.summary)}</p>
      </div>
      <div class="context-card">
        <span class="context-kicker">任务清单</span>
        <ul class="task-checklist">
          ${role.checklist
            .map(
              (
                item,
              ) => `<li class="task-check ${item.done ? 'is-done' : item.active ? 'is-active' : ''}">
                <span class="task-check-icon">${item.done ? icon('check') : item.active ? icon('dot') : ''}</span>
                <span>${esc(item.text)}</span>
              </li>`,
            )
            .join('')}
        </ul>
      </div>
      <div class="context-card">
        <span class="context-kicker">关键产出</span>
        ${role.outputs.map((item) => renderArtifact(item)).join('')}
      </div>
      <div class="context-card">
        <span class="context-kicker">交接关系</span>
        <div class="handoff-mini">
          ${upstream
            .map(
              (person) =>
                `<div class="handoff-party">${avatar(person, 'avatar--sm')}<div><strong>${esc(person.name)}</strong> <span>${esc(person.title)} · 上游</span></div></div>`,
            )
            .join('')}
          <div class="handoff-link">${icon('swap')}<span>${esc(role.handoffText)}</span></div>
          ${downstream
            .map(
              (person) =>
                `<div class="handoff-party">${avatar(person, 'avatar--sm')}<div><strong>${esc(person.name)}</strong> <span>${esc(person.title)} · 下游</span></div></div>`,
            )
            .join('')}
        </div>
      </div>`;
  }

  function teamContextCards() {
    const phase = activePhase();
    return `<div class="context-card is-current">
        <span class="context-kicker">当前阶段</span>
        <p class="context-card-title">${phase ? esc(phase.name) : '全部阶段完成'}</p>
        <p class="context-card-desc">${phase ? esc(phase.summary) : '四个阶段均已完成，可以归档本次协作。'}</p>
      </div>
      <div class="context-card">
        <span class="context-kicker">阶段进度</span>
        <ul class="task-checklist">
          ${state.phases
            .map(
              (
                item,
              ) => `<li class="task-check ${item.status === 'done' ? 'is-done' : item.status === 'active' ? 'is-active' : ''}">
                <span class="task-check-icon">${item.status === 'done' ? icon('check') : item.status === 'active' ? icon('dot') : ''}</span>
                <span>${esc(item.index)} · ${esc(item.name)}</span>
              </li>`,
            )
            .join('')}
        </ul>
      </div>
      <div class="context-card">
        <span class="context-kicker">关键产出</span>
        ${renderArtifact({ name: '诊断结论.md', meta: '周屿 · 已归档' })}
        ${renderArtifact({ name: '视觉规范.fig', meta: '苏澄 · 编辑中' })}
      </div>`;
  }

  function renderRoleContext(role) {
    return `<div class="context-head">
        <h3 class="context-title">${icon('panelRight')}角色上下文</h3>
        <button class="link-btn" type="button" data-action="open-role" data-role="${role.id}">抽屉打开 ${icon('arrowUpRight')}</button>
      </div>
      ${roleContextCards(role)}
      <button class="btn-primary full-btn" type="button" data-action="${role.downstream.length ? 'handoff' : 'open-full-session'}" data-role="${role.id}">
        ${icon(role.downstream.length ? 'swap' : 'message')}${role.downstream.length ? `交接给 ${esc(roleById[role.downstream[0]].name)}` : '打开完整会话'}
      </button>`;
  }

  function renderTeamContext() {
    return `<div class="context-head">
        <h3 class="context-title">${icon('users')}团队上下文</h3>
        <button class="link-btn" type="button" data-action="open-context">抽屉打开 ${icon('arrowUpRight')}</button>
      </div>
      ${teamContextCards()}
      <button class="btn-primary full-btn" type="button" data-action="select-role" data-role="su">查看苏澄的工作台 ${icon('arrowRight')}</button>`;
  }

  function renderRoles() {
    const selected = state.selectedRole;
    const selectedRole = selected === 'all' ? null : roleById[selected];
    const messages =
      selected === 'all'
        ? state.messages
        : state.messages.filter(
            (message) => message.roleId === selected || message.to === selected,
          );

    const rail = `<aside class="role-rail" aria-label="角色导航">
      <button class="role-tab ${selected === 'all' ? 'is-active' : ''}" type="button" data-role-filter="all" aria-pressed="${selected === 'all'}" title="全部成员">
        <span class="role-tab-all-icon" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
        <span class="role-tab-name">全部</span>
        <span class="role-tab-count">${state.messages.length}</span>
      </button>
      ${roles
        .map(
          (
            role,
          ) => `<button class="role-tab ${selected === role.id ? 'is-active' : ''}" type="button" data-role-filter="${role.id}" aria-pressed="${selected === role.id}" title="${esc(role.name)} · ${esc(role.title)}">
            ${avatar(role)}
            <span class="role-tab-name">${esc(role.name)}</span>
            <span class="role-tab-count">${roleThreadMessages(role.id).length}</span>
          </button>`,
        )
        .join('')}
    </aside>`;

    const roleHead = selectedRole
      ? `<div class="role-head-id">
            ${avatar(selectedRole, 'avatar--lg')}
            <div>
              <h3 class="role-head-name">${esc(selectedRole.name)}</h3>
              <div class="role-head-sub"><span>${esc(selectedRole.title)}</span><span>·</span><span>${esc(selectedRole.stateLabel)}</span></div>
            </div>
          </div>
          <div class="role-head-chips">
            <span class="chip">${esc(selectedRole.focus)}</span>
            <span class="chip chip--status">${esc(selectedRole.statusLabel)}</span>
          </div>`
      : `<div class="role-head-id">
            <span class="role-tab-all-icon" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
            <div>
              <h3 class="role-head-name">全部成员</h3>
              <div class="role-head-sub"><span>4 位成员</span><span>·</span><span>${state.phases.filter((phase) => phase.status === 'done').length} 个阶段已完成</span></div>
            </div>
          </div>
          <div class="role-head-chips"><span class="chip chip--accent">${icon('message')} 全部对话</span></div>`;

    const banner = selectedRole
      ? `<div class="focus-overview">
          <div class="focus-overview-main">
            <p class="eyebrow">${esc(selectedRole.name)} · 当前上下文</p>
            <div class="focus-overview-title">${icon('target')}${esc(selectedRole.focus)}</div>
            <div class="focus-overview-meta">${avatar(selectedRole, 'avatar--sm')}<span>${esc(selectedRole.summary)}</span></div>
          </div>
        </div>`
      : '';

    const typing =
      selected === 'all'
        ? activeTyping()
        : selected === 'su' && activePhase()?.id === 'design'
          ? renderTyping('苏澄正在整理视觉规范')
          : '';
    const feedBody = `${banner}${messages.length ? renderMessageList(messages) : renderEmpty('当前角色还没有发言。发送一条消息开始协作。')}${typing}`;
    const composer = renderComposer(
      selected === 'all'
        ? '在团队会话中发言…'
        : selected === 'lin'
          ? '以林夏身份补充进展…'
          : `给 ${selectedRole.name} 发消息…`,
      selected === 'all' ? '' : selected === 'lin' ? '全体成员' : selectedRole.name,
    );

    return `<div class="mode-roles">
      <div class="roles-grid">
        ${rail}
        <section class="pane role-main" aria-label="角色对话">
          <div class="role-head">${roleHead}</div>
          <div class="feed-scroll" data-feed="roles"><div class="feed-inner">${feedBody}</div></div>
          ${composer}
        </section>
        <aside class="context-pane" aria-label="角色上下文">${selectedRole ? renderRoleContext(selectedRole) : renderTeamContext()}</aside>
      </div>
    </div>`;
  }

  /* ── C · 任务脉络 ─────────────────────────────────────────── */

  function renderPhaseBanner(phase) {
    const owner = roleById[phase.owner];
    return `<div class="phase-banner">
      <div class="phase-banner-index">${esc(phase.index)}</div>
      <div class="phase-banner-main">
        <div class="phase-banner-title-row">
          <h3 class="phase-banner-title">${esc(phase.name)}</h3>
          <span class="status-pill status-pill--${phaseStatusClass(phase.status)}"><i class="status-dot"></i>${esc(phase.statusLabel)}</span>
        </div>
        <p class="phase-banner-desc">${esc(phase.summary)}</p>
        <div class="phase-banner-owner">${avatar(owner, 'avatar--sm')}<span>${esc(owner.name)} · ${esc(owner.title)}</span><span>·</span><span>${esc(phase.time)}</span></div>
      </div>
    </div>`;
  }

  function renderPhaseOverviewRow(phase) {
    return `<button class="phase-overview-row is-${phase.status}" type="button" data-phase="${phase.id}" aria-pressed="${state.selectedPhase === phase.id}">
      <span class="phase-overview-index">${esc(phase.index)}</span>
      <span class="phase-overview-name">${esc(phase.name)}</span>
      <span class="phase-overview-status">${esc(phase.statusLabel)}</span>
    </button>`;
  }

  function phaseDetailCards(phase, isAll) {
    const current = activePhase();
    if (isAll || !phase) {
      return `<div class="context-card is-current">
          <span class="context-kicker">当前阶段</span>
          <p class="context-card-title">${current ? esc(current.name) : '全部阶段完成'}</p>
          <p class="context-card-desc">${current ? esc(current.summary) : '四个阶段均已完成，可以归档本次协作。'}</p>
        </div>
        <div class="context-card">
          <span class="context-kicker">全部阶段</span>
          <div class="phase-overview-list">${state.phases.map(renderPhaseOverviewRow).join('')}</div>
        </div>
        <div class="context-card">
          <span class="context-kicker">阶段产出</span>
          ${renderArtifact({ name: '诊断结论.md', meta: '周屿 · 已归档' })}
          ${renderArtifact({ name: '视觉规范.fig', meta: '苏澄 · 编辑中' })}
        </div>`;
    }
    const owner = roleById[phase.owner];
    const checklist = phase.checklist || [];
    const outputs = phase.outputs || [];
    return `<div class="context-card ${phase.status === 'active' ? 'is-current' : ''}">
        <span class="context-kicker">阶段 ${esc(phase.index)} · ${esc(phase.statusLabel)}</span>
        <p class="context-card-title">${esc(phase.name)}</p>
        <p class="context-card-desc">${esc(phase.summary)}</p>
        <div class="next-meta">${avatar(owner, 'avatar--sm')}<span>${esc(owner.name)} · ${esc(owner.title)}</span></div>
      </div>
      <div class="context-card">
        <span class="context-kicker">阶段清单</span>
        <ul class="task-checklist">
          ${checklist
            .map(
              (
                item,
              ) => `<li class="task-check ${item.done ? 'is-done' : item.active ? 'is-active' : ''}">
                <span class="task-check-icon">${item.done ? icon('check') : item.active ? icon('dot') : ''}</span>
                <span>${esc(item.text)}</span>
              </li>`,
            )
            .join('')}
        </ul>
      </div>
      <div class="context-card">
        <span class="context-kicker">阶段产出</span>
        ${outputs.map((item) => renderArtifact(item)).join('')}
      </div>
      <div class="context-card">
        <span class="context-kicker">交接记录</span>
        <div class="handoff-mini">
          <div class="handoff-party">${avatar(owner, 'avatar--sm')}<div><strong>${esc(owner.name)}</strong> <span>${esc(owner.title)} · 负责人</span></div></div>
          <div class="handoff-link">${icon('swap')}<span>${esc(phase.handoff)}</span></div>
        </div>
      </div>`;
  }

  function renderPhaseDetail(phase, isAll) {
    const current = activePhase();
    const primaryAction =
      isAll || !phase
        ? `<button class="btn-primary full-btn" type="button" data-action="select-phase" data-phase="${current ? current.id : 'all'}">${icon('arrowRight')}${current ? '查看当前阶段' : '查看全部阶段'}</button>`
        : phase.status === 'active'
          ? `<button class="btn-primary full-btn" type="button" data-action="advance-phase">${icon('check')}完成当前阶段</button>`
          : `<button class="btn-primary full-btn" type="button" data-action="select-phase" data-phase="${current ? current.id : 'all'}">${icon('arrowRight')}${current ? '查看当前阶段' : '查看全部阶段'}</button>`;
    return `<div class="phase-detail-head">
        <h3 class="phase-detail-title">${icon('layers')}阶段详情</h3>
        <button class="link-btn" type="button" data-action="open-phase">抽屉打开 ${icon('arrowUpRight')}</button>
      </div>
      ${phaseDetailCards(phase, isAll)}
      ${primaryAction}`;
  }

  function renderFlow() {
    const isAll = state.selectedPhase === 'all';
    const selected = isAll ? null : phaseById(state.selectedPhase) || activePhase();
    const phase = selected;

    let feedBody = '';
    if (isAll) {
      feedBody = state.phases
        .map((item) => {
          const messages = state.messages.filter((message) => message.phaseId === item.id);
          if (!messages.length) return '';
          return `<div class="phase-divider"><span><span class="phase-divider-index">${esc(item.index)}</span>${esc(item.name)}</span></div>${renderMessageList(messages)}`;
        })
        .join('');
    } else if (phase) {
      const messages = state.messages.filter((message) => message.phaseId === phase.id);
      const typing =
        phase.status === 'active' && phase.id === 'design'
          ? renderTyping('苏澄正在整理视觉规范')
          : phase.status === 'active' && phase.id === 'build'
            ? renderTyping('陈默正在评估视图层改造')
            : '';
      feedBody = `${renderPhaseBanner(phase)}${messages.length ? renderMessageList(messages) : renderEmpty('这个阶段还没有消息。')}${typing}`;
    }

    const strip = `<div class="flow-strip">
      <div class="flow-strip-head">
        <div class="flow-strip-title">${icon('layers')}任务脉络</div>
        <div class="flow-note">${icon('info')}跨层排序只作展示，不代表真实因果</div>
        <button class="flow-filter ${isAll ? 'is-active' : ''}" type="button" data-phase="all" aria-pressed="${isAll}">${icon('list')}全部阶段</button>
      </div>
      <div class="phase-track-wrap">
        <div class="phase-track">
          ${state.phases
            .map(
              (
                item,
                index,
              ) => `${index ? '<span class="phase-connector" aria-hidden="true"></span>' : ''}
                <button class="phase-node is-${item.status} ${state.selectedPhase === item.id ? 'is-selected' : ''}" type="button" data-phase="${item.id}" aria-pressed="${state.selectedPhase === item.id}" title="${esc(item.name)} · ${esc(item.statusLabel)}">
                  <span class="phase-index">${item.status === 'done' ? icon('check') : esc(item.index)}</span>
                  <span class="phase-text">
                    <span class="phase-name">${esc(item.name)}</span>
                    <span class="phase-owner">${esc(roleById[item.owner].name)} · ${esc(item.statusLabel)}</span>
                  </span>
                </button>`,
            )
            .join('')}
        </div>
      </div>
    </div>`;

    const composer = renderComposer(
      isAll ? '补充一条阶段消息…' : `在「${phase ? phase.name : '当前阶段'}」阶段发言…`,
      isAll ? '全部阶段' : phase ? `阶段 ${phase.index} · ${phase.name}` : '当前阶段',
    );

    return `<div class="mode-flow">
      ${strip}
      <div class="flow-grid">
        <section class="pane flow-main" aria-label="阶段对话">
          <div class="feed-scroll" data-feed="flow"><div class="feed-inner">${feedBody}</div></div>
          ${composer}
        </section>
        <aside class="flow-detail" aria-label="阶段详情">${renderPhaseDetail(phase, isAll)}</aside>
      </div>
    </div>`;
  }

  /* ── 抽屉 ─────────────────────────────────────────────────── */

  function drawerHeader(title, subtitle, iconName = '') {
    return `<header class="drawer-head">
      <div class="drawer-title-wrap">
        ${iconName ? `<span class="artifact-icon">${icon(iconName)}</span>` : ''}
        <div><h3>${esc(title)}</h3><p class="drawer-sub">${esc(subtitle)}</p></div>
      </div>
      <button class="icon-btn" type="button" data-action="close-drawer" data-autofocus aria-label="关闭抽屉" title="关闭">${icon('x')}</button>
    </header>`;
  }

  function renderDrawer() {
    const drawer = state.drawer;
    if (!drawer) return '';
    let title = '';
    let subtitle = '';
    let iconName = '';
    let body = '';
    let footer = '';

    if (drawer.type === 'role') {
      const role = roleById[drawer.id] || roleById.su;
      const messages = roleThreadMessages(role.id);
      title = role.name;
      subtitle = `${role.title} · ${role.statusLabel}`;
      body = `<section>
          <h4 class="drawer-section-title">当前任务</h4>
          <div class="context-card is-current">
            <span class="context-kicker">${esc(role.stateLabel)}</span>
            <p class="context-card-title">${esc(role.task)}</p>
            <p class="context-card-desc">${esc(role.summary)}</p>
          </div>
        </section>
        <section>
          <h4 class="drawer-section-title">最近发言</h4>
          <div class="drawer-card">
            ${messages
              .map((message) => {
                const author = roleById[message.roleId] || role;
                const route =
                  message.to && roleById[message.to] ? ` → ${roleById[message.to].name}` : '';
                return `<div class="drawer-msg">
                    ${avatar(author, 'avatar--sm')}
                    <div><div class="drawer-msg-meta"><strong>${esc(author.name)}${esc(route)}</strong><span>${esc(message.time)}</span></div><p class="drawer-msg-text">${formatText(message.text)}</p></div>
                  </div>`;
              })
              .join('')}
          </div>
        </section>
        <section>
          <h4 class="drawer-section-title">交接关系</h4>
          <div class="context-card">
            <div class="handoff-mini">
              ${role.upstream
                .map(
                  (id) =>
                    `<div class="handoff-party">${avatar(roleById[id], 'avatar--sm')}<div><strong>${esc(roleById[id].name)}</strong> <span>${esc(roleById[id].title)} · 上游</span></div></div>`,
                )
                .join('')}
              <div class="handoff-link">${icon('swap')}<span>${esc(role.handoffText)}</span></div>
              ${role.downstream
                .map(
                  (id) =>
                    `<div class="handoff-party">${avatar(roleById[id], 'avatar--sm')}<div><strong>${esc(roleById[id].name)}</strong> <span>${esc(roleById[id].title)} · 下游</span></div></div>`,
                )
                .join('')}
            </div>
          </div>
        </section>`;
      footer = `<button class="btn-primary full-btn" type="button" data-action="open-full-session" data-role="${role.id}">${icon('message')}打开完整会话</button>`;
    } else if (drawer.type === 'wall') {
      title = '角色窗口墙';
      subtitle = '4 个角色实例 · 点击卡片展开或收起';
      iconName = 'columns';
      body = `<div class="drawer-body drawer-body--flush"><div class="wall-scroll">${renderWallCards({ inDrawer: true })}</div></div>`;
      footer = '';
    } else if (drawer.type === 'team') {
      const info = focusNextInfo();
      title = '团队动态';
      subtitle = '4 位成员 · 3 活跃';
      iconName = 'users';
      body = `<div class="next-card">
          <span class="next-label">${icon('sparkles')}接下来</span>
          <p class="next-title">${esc(info.nextTitle)}</p>
          <div class="next-meta">${avatar(info.owner, 'avatar--sm')}<span>${esc(info.owner.name)} · ${esc(info.owner.title)}</span></div>
        </div>
        <div class="team-list" aria-label="团队成员">${roles.map(renderTeamRow).join('')}</div>
        <div class="side-section">
          <div class="side-section-head"><span>关键产出</span><span>2</span></div>
          ${renderArtifact({ name: '诊断结论.md', meta: '周屿 · 已归档' })}
          ${renderArtifact({ name: '视觉规范.fig', meta: '苏澄 · 编辑中' })}
        </div>`;
      footer = '';
    } else if (drawer.type === 'context') {
      const role = state.selectedRole === 'all' ? null : roleById[state.selectedRole];
      title = '角色上下文';
      subtitle = role ? `${role.name} · ${role.title}` : '全部成员 · 团队进度';
      iconName = 'panelRight';
      body = role ? roleContextCards(role) : teamContextCards();
      footer = role
        ? `<button class="btn-primary full-btn" type="button" data-action="${role.downstream.length ? 'handoff' : 'open-full-session'}" data-role="${role.id}">${icon(role.downstream.length ? 'swap' : 'message')}${role.downstream.length ? `交接给 ${esc(roleById[role.downstream[0]].name)}` : '打开完整会话'}</button>`
        : `<button class="btn-primary full-btn" type="button" data-action="select-role" data-role="su">查看苏澄的工作台 ${icon('arrowRight')}</button>`;
    } else if (drawer.type === 'phase') {
      const isAll = state.selectedPhase === 'all';
      const phase = isAll ? null : phaseById(state.selectedPhase) || activePhase();
      const current = activePhase();
      title = '阶段详情';
      subtitle = isAll || !phase ? '全部阶段 · 当前进度' : `${phase.index} · ${phase.name}`;
      iconName = 'layers';
      body = phaseDetailCards(phase, isAll);
      footer =
        isAll || !phase
          ? `<button class="btn-primary full-btn" type="button" data-action="select-phase" data-phase="${current ? current.id : 'all'}">${icon('arrowRight')}${current ? '查看当前阶段' : '查看全部阶段'}</button>`
          : phase.status === 'active'
            ? `<button class="btn-primary full-btn" type="button" data-action="advance-phase">${icon('check')}完成当前阶段</button>`
            : `<button class="btn-primary full-btn" type="button" data-action="select-phase" data-phase="${current ? current.id : 'all'}">${icon('arrowRight')}${current ? '查看当前阶段' : '查看全部阶段'}</button>`;
    }

    return `<div class="drawer-overlay" data-overlay="drawer">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        ${drawerHeader(title, subtitle, iconName)}
        ${drawer.type === 'wall' ? body : `<div class="drawer-body">${body}</div>`}
        ${footer ? `<footer class="drawer-footer">${footer}</footer>` : ''}
      </aside>
    </div>`;
  }

  /* ── 渲染入口 ─────────────────────────────────────────────── */

  function renderBrief() {
    const brief = document.getElementById('scheme-brief');
    if (!brief) return;
    const meta = MODE_META[state.mode];
    brief.innerHTML = `<div class="brief-main">
        <span class="brief-index">${esc(meta.index)}</span>
        <div>
          <p class="brief-title">${esc(meta.title)}</p>
          <p class="brief-desc">${esc(meta.desc)}</p>
        </div>
      </div>
      <div class="brief-side">
        ${meta.tags.map((tag) => `<span class="brief-tag">${esc(tag)}</span>`).join('')}
        <p class="brief-focus">${esc(meta.focus)}</p>
      </div>`;
  }

  function syncControls() {
    document.querySelectorAll('.mode-tab').forEach((tab) => {
      const active = tab.dataset.mode === state.mode;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    document.querySelectorAll('.viewport-btn').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.viewport === state.viewport));
    });
    const stage = document.getElementById('stage');
    if (stage) stage.dataset.viewport = state.viewport;
  }

  function renderApp({ scroll = true } = {}) {
    const content =
      state.mode === 'baseline'
        ? renderBaseline()
        : state.mode === 'roles'
          ? renderRoles()
          : state.mode === 'flow'
            ? renderFlow()
            : renderFocus();
    APP.dataset.mode = state.mode;
    APP.setAttribute('aria-labelledby', `tab-${state.mode}`);
    APP.innerHTML = `<div class="app-layout">${renderSidebar()}<div class="workspace" data-mode="${state.mode}">${renderTopbar()}${content}</div></div>${renderDrawer()}`;
    syncControls();
    renderBrief();
    restoreTextarea();
    if (scroll) scheduleScrollToBottom();
    if (state.drawer) {
      schedule(() => {
        const target = APP.querySelector('[data-autofocus]');
        if (target && typeof target.focus === 'function') target.focus();
      });
    }
  }

  function schedule(fn) {
    const raf =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : (callback) => setTimeout(callback, 0);
    raf(fn);
  }

  function scheduleScrollToBottom() {
    schedule(() => {
      APP.querySelectorAll('.feed-scroll').forEach((element) => {
        element.scrollTop = element.scrollHeight;
      });
    });
  }

  function restoreTextarea() {
    const input = APP.querySelector('[data-composer-input]');
    if (!input) return;
    input.style.height = 'auto';
    if (input.scrollHeight) input.style.height = `${Math.min(input.scrollHeight, 96)}px`;
  }

  /* ── 提示 / 交互 ──────────────────────────────────────────── */

  let toastTimer = null;

  function showToast(message) {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('is-visible'), 2400);
  }

  function setMode(mode) {
    if (!MODE_META[mode]) return;
    state.mode = mode;
    state.drawer = null;
    renderApp();
  }

  function setViewport(viewport) {
    if (!['fill', 'compact', 'mobile'].includes(viewport)) return;
    state.viewport = viewport;
    syncControls();
  }

  function openDrawer(type, id) {
    state.drawer = { type, id };
    renderApp({ scroll: false });
  }

  function closeDrawer() {
    if (!state.drawer) return;
    state.drawer = null;
    renderApp({ scroll: false });
  }

  function toggleCard(roleId) {
    if (!roleById[roleId]) return;
    if (state.expandedCards.has(roleId)) state.expandedCards.delete(roleId);
    else state.expandedCards.add(roleId);
    renderApp({ scroll: false });
  }

  function toggleAllCards() {
    if (allCardsExpanded()) {
      state.expandedCards.clear();
    } else {
      roles.forEach((role) => state.expandedCards.add(role.id));
    }
    renderApp({ scroll: false });
  }

  function selectRole(roleId) {
    if (roleId !== 'all' && !roleById[roleId]) return;
    state.selectedRole = roleId;
    state.drawer = null;
    renderApp();
  }

  function selectPhase(phaseId) {
    if (phaseId !== 'all' && !phaseById(phaseId)) return;
    state.selectedPhase = phaseId;
    state.drawer = null;
    renderApp();
  }

  function advancePhase() {
    const current = activePhase();
    if (!current) {
      showToast('所有阶段都已完成');
      return;
    }
    const index = state.phases.findIndex((phase) => phase.id === current.id);
    state.phases[index].status = 'done';
    state.phases[index].statusLabel = '已完成';
    const next = state.phases[index + 1];
    if (next) {
      next.status = 'active';
      next.statusLabel = '进行中';
      state.selectedPhase = next.id;
      showToast(`已推进到「${next.name}」（原型演示）`);
    } else {
      state.selectedPhase = current.id;
      showToast('已标记为完成，全部阶段结束（原型演示）');
    }
    state.drawer = null;
    renderApp();
  }

  function sendMessage() {
    const text = state.draft.trim();
    if (!text) {
      showToast('先输入一条消息');
      const input = APP.querySelector('[data-composer-input]');
      if (input && typeof input.focus === 'function') input.focus();
      return;
    }
    const current = activePhase();
    const phaseId =
      state.mode === 'flow' && state.selectedPhase !== 'all'
        ? state.selectedPhase
        : current
          ? current.id
          : state.phases[state.phases.length - 1].id;
    const targetRole =
      state.mode === 'roles' && state.selectedRole !== 'all' && state.selectedRole !== 'lin'
        ? roleById[state.selectedRole]
        : null;
    const message = {
      id: `m${state.nextMessageId++}`,
      phaseId,
      roleId: 'lin',
      to: targetRole ? targetRole.id : null,
      time: '刚刚',
      text,
      tags: targetRole ? [`发送给 ${targetRole.name}`] : ['刚刚'],
    };
    state.messages.push(message);
    state.draft = '';
    renderApp();
    showToast(targetRole ? `已发送给 ${targetRole.name}（原型演示）` : '消息已发送（原型演示）');
  }

  function handleHandoff(roleId) {
    const role = roleById[roleId];
    if (!role) return;
    if (role.downstream.length) {
      const target = roleById[role.downstream[0]];
      showToast(`已记录交接：${role.name} → ${target.name}（原型演示）`);
    } else {
      showToast(`${role.name} 暂无下游交接对象（原型演示）`);
    }
  }

  /* ── 事件绑定 ─────────────────────────────────────────────── */

  function bindEvents() {
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      const modeTab = target.closest('.mode-tab');
      if (modeTab) {
        setMode(modeTab.dataset.mode);
        return;
      }

      const viewportButton = target.closest('.viewport-btn');
      if (viewportButton) {
        setViewport(viewportButton.dataset.viewport);
        return;
      }

      if (target.dataset.overlay === 'drawer') {
        closeDrawer();
        return;
      }

      const jump = target.closest('[data-jump-mode]');
      if (jump) {
        setMode(jump.dataset.jumpMode);
        return;
      }

      const roleFilter = target.closest('[data-role-filter]');
      if (roleFilter) {
        selectRole(roleFilter.dataset.roleFilter);
        return;
      }

      const phaseButton = target.closest('[data-phase]');
      if (phaseButton) {
        selectPhase(phaseButton.dataset.phase);
        return;
      }

      const actionTarget = target.closest('[data-action]');
      if (!actionTarget) return;
      const action = actionTarget.dataset.action;

      if (action === 'close-drawer') {
        closeDrawer();
      } else if (action === 'open-role') {
        openDrawer('role', actionTarget.dataset.role);
      } else if (action === 'open-wall') {
        openDrawer('wall');
      } else if (action === 'open-team') {
        openDrawer('team');
      } else if (action === 'open-context') {
        openDrawer('context');
      } else if (action === 'open-phase') {
        openDrawer('phase');
      } else if (action === 'toggle-card') {
        toggleCard(actionTarget.dataset.role);
      } else if (action === 'toggle-all-cards') {
        toggleAllCards();
      } else if (action === 'toggle-focus-side') {
        state.focusZen = !state.focusZen;
        renderApp({ scroll: false });
      } else if (action === 'select-role') {
        selectRole(actionTarget.dataset.role);
      } else if (action === 'select-phase') {
        selectPhase(actionTarget.dataset.phase);
      } else if (action === 'advance-phase') {
        advancePhase();
      } else if (action === 'handoff') {
        handleHandoff(actionTarget.dataset.role);
      } else if (action === 'open-full-session') {
        const role = roleById[actionTarget.dataset.role];
        showToast(
          role ? `正在打开 ${role.name} 的完整会话（原型演示）` : '正在打开完整会话（原型演示）',
        );
      } else if (action === 'composer-tool') {
        showToast(`${actionTarget.dataset.tool || '工具'}入口仅作原型展示`);
      } else if (action === 'demo-nav') {
        showToast('当前原型聚焦团队会话视图，其余导航仅作语境展示');
      }
    });

    document.addEventListener('submit', (event) => {
      const form = event.target instanceof Element ? event.target.closest('[data-composer]') : null;
      if (!form) return;
      event.preventDefault();
      sendMessage();
    });

    document.addEventListener('input', (event) => {
      const target = event.target;
      if (target instanceof HTMLTextAreaElement && target.matches('[data-composer-input]')) {
        state.draft = target.value;
        target.style.height = 'auto';
        if (target.scrollHeight) target.style.height = `${Math.min(target.scrollHeight, 96)}px`;
      }
    });

    window.addEventListener('message', (event) => {
      const data = event.data;
      if (data && data.type === 'openawork-team-demo:set-mode' && MODE_META[data.mode]) {
        setMode(data.mode);
      }
    });

    document.addEventListener('keydown', (event) => {
      const target = event.target;
      if (event.key === 'Escape' && state.drawer) {
        closeDrawer();
        return;
      }
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        target instanceof HTMLTextAreaElement &&
        target.matches('[data-composer-input]')
      ) {
        event.preventDefault();
        state.draft = target.value;
        sendMessage();
        return;
      }
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        if (target instanceof Element && target.closest('.mode-tabs')) {
          event.preventDefault();
          const modes = ['baseline', 'focus', 'roles', 'flow'];
          const currentIndex = modes.indexOf(state.mode);
          const nextIndex =
            (currentIndex + (event.key === 'ArrowRight' ? 1 : modes.length - 1)) % modes.length;
          setMode(modes[nextIndex]);
          const nextTab = document.querySelector(`.mode-tab[data-mode="${modes[nextIndex]}"]`);
          if (nextTab) nextTab.focus();
        }
      }
    });
  }

  function init() {
    if (APP.dataset.initialized === 'true') return;
    APP.dataset.initialized = 'true';
    bindEvents();
    renderApp();
    window.__openAworkTeamDemo = {
      setMode,
      getMode: () => state.mode,
    };
  }

  if (document.readyState === 'loading' && !document.getElementById('app')) {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
