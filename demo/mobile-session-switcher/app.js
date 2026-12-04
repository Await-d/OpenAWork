/**
 * 移动端「工作区会话切换」四方案 demo 的交互层。
 *
 * 结构约定：HTML 里只有四个空的 <div class="phone" data-plan="a|b|c|d">，
 * 手机外壳 / 标题栏 / 对话 / 底部 tab / 弹层全部由 mountPhone() 生成。
 *
 * 为什么不重渲染整个 shell：`layer` 的滑入依赖 `data-open` 的状态跃迁，
 * 每次点击都重建 DOM 会让 transition 从初始值直接跳到终值，动画消失。
 * 因此外壳只生成一次，点击后仅重绘 `layer__panel` 内部。
 *
 * 数据是硬编码的假数据，但分组语义与真机一致：
 *   WORKSPACES[i].sessions 就是 `groupSessionsByWorkspace` 的输出形状。
 */

const ACTIVE_SESSION_ID = 's1';

const WORKSPACES = [
  {
    id: 'w1',
    name: 'OpenAWork',
    initial: 'OA',
    tone: 'var(--accent)',
    sessions: [
      { id: 's1', title: '工具使用设计现状确认', time: '刚刚', state: 'running', pinned: true },
      { id: 's2', title: '移动端工作区会话切换', time: '2 分钟前', state: 'idle' },
      { id: 's3', title: '遥测功能实质作用确认', time: '18 分钟前', state: 'idle' },
      { id: 's4', title: 'session attach 重试策略', time: '昨天', state: 'idle' },
    ],
  },
  {
    id: 'w2',
    name: 'gateway-api',
    initial: 'GA',
    tone: 'var(--aux)',
    sessions: [
      { id: 's5', title: 'SSE 回退重试预算', time: '6 分钟前', state: 'paused' },
      { id: 's6', title: 'composer 队列阻塞通知', time: '1 小时前', state: 'idle' },
      { id: 's7', title: '会话列表游标分页', time: '昨天', state: 'idle' },
    ],
  },
  {
    id: 'w3',
    name: 'design-system',
    initial: 'DS',
    tone: 'var(--contrast)',
    sessions: [
      { id: 's8', title: '断点常量收敛', time: '昨天', state: 'idle' },
      { id: 's9', title: '工具卡折叠四档', time: '周一', state: 'idle' },
    ],
  },
  {
    id: 'w4',
    name: '未绑定工作区',
    initial: '·',
    tone: 'var(--complement)',
    sessions: [{ id: 's10', title: '临时排查：token 估算', time: '周一', state: 'idle' }],
  },
];

const TOTAL_SESSIONS = WORKSPACES.reduce((sum, ws) => sum + ws.sessions.length, 0);

const ICON = {
  home: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.6 12 3l9 7.6"/><path d="M5.5 9.6V21h13V9.6"/></svg>',
  menu: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/></svg>',
  more: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>',
  chevronDown:
    '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  chevronRight:
    '<svg class="chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
  search:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/></svg>',
  close:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  plus: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.4 9.4 0 0 1-3.3-.6L3 21l1.8-5.1A8.3 8.3 0 0 1 4 11.5a8.4 8.4 0 0 1 9-8.4 8.4 8.4 0 0 1 8 8.4Z"/></svg>',
  folder:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  globe:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18Z"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4.5M12 8h.01"/></svg>',
};

const NAV = [
  { id: 'sessions', label: '会话', icon: ICON.chat },
  { id: 'files', label: '文件', icon: ICON.folder },
  { id: 'browser', label: '浏览器', icon: ICON.globe },
  { id: 'review', label: '审查', icon: ICON.file },
  { id: 'context', label: '概览', icon: ICON.info },
];

/* ── 静态片段 ───────────────────────────────────────────────── */

function statusbarHtml() {
  return (
    '<div class="statusbar"><span>9:41</span>' +
    '<span class="statusbar__right">' +
    '<span class="bars"><i></i><i></i><i></i><i></i></span>' +
    '<span class="battery"><span></span></span>' +
    '</span></div>'
  );
}

function titlebarHtml(plan) {
  const menuBtn =
    plan === 'c'
      ? '<button type="button" class="tb-btn" data-act="open" aria-label="展开会话侧栏" title="展开会话侧栏">' +
        ICON.menu +
        '</button>'
      : '';

  const project =
    plan === 'b'
      ? '<button type="button" class="tb-project tb-project--interactive" data-act="open" aria-label="切换工作区">' +
        '<span>OpenAWork</span>' +
        ICON.chevronDown +
        '</button>'
      : '<span class="tb-project"><span>OpenAWork</span></span>';

  return (
    '<div class="titlebar">' +
    '<button type="button" class="tb-btn" aria-label="首页">' +
    ICON.home +
    '</button>' +
    menuBtn +
    project +
    '<div class="tabstrip">' +
    '<span class="tab is-active"><em>工具使用设计现状确认</em><span class="tab__x">×</span></span>' +
    '<span class="tab"><em>遥测功能实质作用确认</em></span>' +
    '</div>' +
    '<button type="button" class="tb-btn" aria-label="更多">' +
    ICON.more +
    '</button>' +
    '</div>'
  );
}

function wsbarHtml() {
  const chips = WORKSPACES.map(
    (ws) =>
      '<button type="button" class="wschip" data-act="open" data-chip="' +
      ws.id +
      '"><span class="wschip__dot" style="color:' +
      ws.tone +
      '"></span>' +
      ws.name +
      '</button>',
  ).join('');

  return '<div class="wsbar">' + chips + '</div>';
}

function chatHtml() {
  return (
    '<div class="chat">' +
    '<div class="msg msg--user"><div class="bubble">手机上看不到工作区，只能切顶部的标签。给我几个方案</div></div>' +
    '<div class="msg">' +
    '<div class="ai-head"><span class="ai-dot"></span>hephaestus</div>' +
    '<p>现状是：≤640px 时侧栏 Rail 不渲染，会话列表只剩标题栏那个 ☰。四个方向——</p>' +
    '<div class="toolcard"><span class="toolcard__dot"></span>已运行了 <b>2 次</b> 命令 · 查看 4 个文件</div>' +
    '<p><strong>A</strong> 底部 tab · <strong>B</strong> 标题栏钻取 · <strong>C</strong> 全屏抽屉 · <strong>D</strong> 工作区胶囊。点开手机框试试。<span class="caret"></span></p>' +
    '</div>' +
    '</div>'
  );
}

function composerHtml() {
  return (
    '<div class="composer"><div class="composer__box">' +
    '<div class="composer__placeholder">发送消息…</div>' +
    '<div class="composer__row">' +
    '<span class="chip-mini">每次询问 ⌄</span>' +
    '<span class="chip-mini">hephaestus</span>' +
    '<span class="composer__send">发送 ↑</span>' +
    '</div></div></div>'
  );
}

function bottomnavHtml(plan) {
  const items =
    plan === 'a'
      ? NAV
      : NAV.filter((item) => item.id !== 'sessions').map((item) =>
          item.id === 'context' ? { ...item, label: '会话概览' } : item,
        );

  return (
    '<div class="bottomnav">' +
    items
      .map((item) => {
        const opens = plan === 'a' && item.id === 'sessions';
        return (
          '<button type="button" class="navitem" data-nav="' +
          item.id +
          '"' +
          (opens ? ' data-act="open"' : '') +
          '>' +
          item.icon +
          '<span>' +
          item.label +
          '</span></button>'
        );
      })
      .join('') +
    '</div>'
  );
}

function shellHtml(plan) {
  return (
    '<div class="screen">' +
    '<div class="notch"></div>' +
    statusbarHtml() +
    titlebarHtml(plan) +
    (plan === 'd' ? wsbarHtml() : '') +
    chatHtml() +
    composerHtml() +
    bottomnavHtml(plan) +
    '<div class="layer' +
    (plan === 'c' ? ' layer--drawer' : '') +
    '" data-open="false">' +
    '<div class="layer__backdrop" data-act="close"></div>' +
    '<div class="layer__panel"></div>' +
    '</div>' +
    '</div>'
  );
}

/* ── 单个手机的挂载 ─────────────────────────────────────────── */

function mountPhone(root) {
  const plan = root.dataset.plan;

  const state = {
    chip: plan === 'd' ? 'w1' : 'all',
    level: 'workspaces',
    drill: 'w1',
    collapsed: new Set(),
    activeSessionId: ACTIVE_SESSION_ID,
  };

  root.innerHTML = shellHtml(plan);

  const layer = root.querySelector('.layer');
  const panel = root.querySelector('.layer__panel');
  const tabLabel = root.querySelector('.tab.is-active em');

  function findSession(id) {
    for (const ws of WORKSPACES) {
      const session = ws.sessions.find((item) => item.id === id);
      if (session) return { ws, session };
    }
    return null;
  }

  function activeTitle() {
    const hit = findSession(state.activeSessionId);
    return hit ? hit.session.title : '会话';
  }

  function sessRow(ws, session, showWorkspace) {
    const active = session.id === state.activeSessionId;
    return (
      '<button type="button" class="sess' +
      (active ? ' is-active' : '') +
      '" data-session="' +
      session.id +
      '">' +
      '<span class="sess__dot" data-state="' +
      session.state +
      '"></span>' +
      '<span class="sess__main">' +
      '<span class="sess__title">' +
      session.title +
      '</span>' +
      (showWorkspace ? '<span class="sess__ws">' + ws.name + '</span>' : '') +
      '</span>' +
      (session.pinned ? '<span class="sess__pin">★</span>' : '') +
      '<span class="sess__time">' +
      session.time +
      '</span>' +
      '</button>'
    );
  }

  function chipsHtml() {
    const items = [
      '<button type="button" class="wschip' +
        (state.chip === 'all' ? ' is-active' : '') +
        '" data-chip="all">全部 <span class="wschip__count">' +
        TOTAL_SESSIONS +
        '</span></button>',
    ];

    for (const ws of WORKSPACES) {
      items.push(
        '<button type="button" class="wschip' +
          (state.chip === ws.id ? ' is-active' : '') +
          '" data-chip="' +
          ws.id +
          '"><span class="wschip__dot" style="color:' +
          ws.tone +
          '"></span>' +
          ws.name +
          ' <span class="wschip__count">' +
          ws.sessions.length +
          '</span></button>',
      );
    }

    return items.join('');
  }

  function groupedList() {
    if (state.chip !== 'all') {
      const ws = WORKSPACES.find((item) => item.id === state.chip);
      if (!ws) return '';
      return (
        '<div class="group-label"><span class="wschip__dot" style="color:' +
        ws.tone +
        '"></span>' +
        ws.name +
        ' <span class="group-label__count">' +
        ws.sessions.length +
        '</span></div>' +
        ws.sessions.map((session) => sessRow(ws, session, false)).join('')
      );
    }

    return WORKSPACES.map(
      (ws) =>
        '<div class="group-label"><span class="wschip__dot" style="color:' +
        ws.tone +
        '"></span>' +
        ws.name +
        ' <span class="group-label__count">' +
        ws.sessions.length +
        '</span></div>' +
        ws.sessions.map((session) => sessRow(ws, session, false)).join(''),
    ).join('');
  }

  /* A · 底部「会话」tab → 全屏 sheet（工作区 chips 筛选） */
  function panelA() {
    return (
      '<div class="grip"></div>' +
      '<div class="panel-head"><h3>会话</h3>' +
      '<span class="panel-head__sub">' +
      TOTAL_SESSIONS +
      ' 个 · ' +
      WORKSPACES.length +
      ' 个工作区</span>' +
      '<button type="button" class="panel-head__btn" data-act="close">' +
      ICON.close +
      '</button></div>' +
      '<div class="searchrow"><div class="searchbox">' +
      ICON.search +
      '<span>搜索会话或工作区</span></div></div>' +
      '<div class="wschips">' +
      chipsHtml() +
      '</div>' +
      '<div class="list">' +
      groupedList() +
      '</div>' +
      '<div class="list-foot"><button type="button" class="btn-primary" data-act="close">' +
      ICON.plus +
      '新建会话</button></div>'
    );
  }

  /* B · 标题栏项目名 → 工作区（一级）→ 会话（二级） */
  function panelB() {
    if (state.level === 'workspaces') {
      const rows = WORKSPACES.map((ws) => {
        const latest = ws.sessions[0];
        return (
          '<button type="button" class="ws-row" data-ws="' +
          ws.id +
          '">' +
          '<span class="ws-row__avatar" style="color:' +
          ws.tone +
          '">' +
          ws.initial +
          '</span>' +
          '<span class="ws-row__main">' +
          '<span class="ws-row__name">' +
          ws.name +
          '</span>' +
          '<span class="ws-row__sub">' +
          (latest ? latest.title : '暂无会话') +
          '</span></span>' +
          '<span class="ws-row__count">' +
          ws.sessions.length +
          '</span>' +
          ICON.chevronRight +
          '</button>'
        );
      }).join('');

      return (
        '<div class="grip"></div>' +
        '<div class="panel-head"><h3>工作区</h3>' +
        '<span class="panel-head__sub">' +
        WORKSPACES.length +
        ' 个 · ' +
        TOTAL_SESSIONS +
        ' 个会话</span>' +
        '<button type="button" class="panel-head__btn" data-act="close">' +
        ICON.close +
        '</button></div>' +
        '<div class="list" style="padding-top:6px">' +
        '<div class="group-label">按最近活跃</div>' +
        rows +
        '</div>' +
        '<div class="list-foot">' +
        '<button type="button" class="btn-ghost" data-act="all-sessions">全部会话</button>' +
        '<button type="button" class="btn-primary" data-act="close">' +
        ICON.plus +
        '新建会话</button>' +
        '</div>'
      );
    }

    const ws = WORKSPACES.find((item) => item.id === state.drill);
    const sessions = state.drill === 'all' ? WORKSPACES : ws ? [ws] : [];
    const title = state.drill === 'all' ? '全部会话' : ws ? ws.name : '会话';

    const list =
      state.drill === 'all'
        ? groupedList()
        : sessions[0]
          ? sessions[0].sessions.map((s) => sessRow(sessions[0], s, false)).join('')
          : '';

    return (
      '<div class="grip"></div>' +
      '<div class="panel-head">' +
      '<button type="button" class="drill__back" data-act="back">‹ 工作区</button>' +
      '<h3 style="margin-left:-2px">' +
      title +
      '</h3>' +
      '<button type="button" class="panel-head__btn" data-act="close">' +
      ICON.close +
      '</button></div>' +
      '<div class="list">' +
      list +
      '</div>' +
      '<div class="list-foot"><button type="button" class="btn-primary" data-act="close">' +
      ICON.plus +
      '新建会话</button></div>'
    );
  }

  /* C · 全屏抽屉：搜索常驻 + 工作区折叠分组 */
  function panelC() {
    const groups = WORKSPACES.map((ws) => {
      const collapsed = state.collapsed.has(ws.id);
      const head =
        '<button type="button" class="group-label" data-act="collapse" data-group="' +
        ws.id +
        '" style="width:100%;border:none;background:transparent;cursor:pointer;font-family:inherit">' +
        '<span style="display:inline-block;width:8px;color:var(--fg-subtle)">' +
        (collapsed ? '›' : '⌄') +
        '</span>' +
        '<span class="wschip__dot" style="color:' +
        ws.tone +
        '"></span>' +
        ws.name +
        ' <span class="group-label__count">' +
        ws.sessions.length +
        '</span></button>';

      return head + (collapsed ? '' : ws.sessions.map((s) => sessRow(ws, s, false)).join(''));
    }).join('');

    return (
      '<div class="panel-safe"></div>' +
      '<div class="panel-head"><h3>会话</h3>' +
      '<span class="panel-head__sub">' +
      TOTAL_SESSIONS +
      ' 个</span>' +
      '<button type="button" class="panel-head__btn" data-act="close">' +
      ICON.close +
      '</button></div>' +
      '<div class="searchrow"><div class="searchbox">' +
      ICON.search +
      '<span>搜索会话或工作区</span></div></div>' +
      '<div class="list">' +
      groups +
      '</div>' +
      '<div class="list-foot"><button type="button" class="btn-primary" data-act="close">' +
      ICON.plus +
      '新建会话</button></div>'
    );
  }

  /* D · 常驻胶囊条 → 该工作区的 sheet */
  function panelD() {
    const ws = WORKSPACES.find((item) => item.id === state.chip) || WORKSPACES[0];
    return (
      '<div class="grip"></div>' +
      '<div class="panel-head"><h3>' +
      ws.name +
      '</h3>' +
      '<span class="panel-head__sub">' +
      ws.sessions.length +
      ' 个会话</span>' +
      '<button type="button" class="panel-head__btn" data-act="close">' +
      ICON.close +
      '</button></div>' +
      '<div class="list">' +
      ws.sessions.map((session) => sessRow(ws, session, false)).join('') +
      '</div>' +
      '<div class="list-foot"><button type="button" class="btn-primary" data-act="close">' +
      ICON.plus +
      '新建会话</button></div>'
    );
  }

  function panelHtml() {
    if (plan === 'a') return panelA();
    if (plan === 'b') return panelB();
    if (plan === 'c') return panelC();
    return panelD();
  }

  function paint() {
    panel.innerHTML = panelHtml();
    tabLabel.textContent = activeTitle();
    if (plan === 'd') {
      for (const chip of root.querySelectorAll('.wsbar .wschip')) {
        chip.classList.toggle('is-active', chip.dataset.chip === state.chip);
      }
    }
  }

  function setNavActive(active) {
    const navItem = root.querySelector('.navitem[data-nav="sessions"]');
    if (navItem) navItem.classList.toggle('is-active', active);
  }

  function openLayer() {
    layer.dataset.open = 'true';
    if (plan === 'a') setNavActive(true);
  }

  function closeLayer() {
    layer.dataset.open = 'false';
    if (plan === 'a') setNavActive(false);
  }

  function selectSession(id) {
    if (!findSession(id)) return;
    state.activeSessionId = id;
    paint();
    closeLayer();
  }

  root.addEventListener('click', (event) => {
    const target = event.target.closest('[data-act], [data-chip], [data-session], [data-ws]');
    if (!target || !root.contains(target)) return;

    const act = target.dataset.act;

    if (act === 'open') {
      if (target.dataset.chip) state.chip = target.dataset.chip;
      paint();
      openLayer();
      return;
    }

    if (act === 'close') {
      closeLayer();
      return;
    }

    if (act === 'back') {
      state.level = 'workspaces';
      paint();
      return;
    }

    if (act === 'all-sessions') {
      state.drill = 'all';
      state.level = 'sessions';
      paint();
      return;
    }

    if (act === 'collapse') {
      const key = target.dataset.group;
      if (state.collapsed.has(key)) state.collapsed.delete(key);
      else state.collapsed.add(key);
      paint();
      return;
    }

    if (target.dataset.chip) {
      state.chip = target.dataset.chip;
      paint();
      return;
    }

    if (target.dataset.session) {
      selectSession(target.dataset.session);
      return;
    }

    if (target.dataset.ws) {
      state.drill = target.dataset.ws;
      state.level = 'sessions';
      paint();
    }
  });

  paint();
}

for (const phone of document.querySelectorAll('.phone[data-plan]')) {
  mountPhone(phone);
}
