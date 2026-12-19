(() => {
  'use strict';
  const $ = (selector, parent = document) => parent.querySelector(selector);
  const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
  const details = $('#details-panel');
  const sidebar = $('#task-sidebar');
  const backdrop = $('#drawer-backdrop');
  const drawerTitle = $('#drawer-title');
  const drawerKicker = $('#drawer-kicker');
  const drawerBody = $('#drawer-body');
  const input = $('[data-input]');
  const toast = $('#toast');
  const state = { view: 'activity', target: '当前任务', returnFocus: null, toastTimer: null };
  const people = {
    lin: ['林夏', '产品策略', '主持人，负责目标和优先级。'],
    zhou: ['周屿', '体验架构', '已完成现状诊断，并把结论交接给苏澄。'],
    su: ['苏澄', '视觉设计', '正在整理视觉层级与视觉规范，完成后交接给陈默。'],
    chen: ['陈默', '前端工程', '已完成复用边界评估，等待确认视觉规范后继续实现。'],
  };
  const tasks = {
    'team-view': [
      '重构团队会话页',
      '确认团队会话的展示方向',
      '进行中',
      '苏澄正在整理视觉层级，陈默等待交接。',
    ],
    'auth-race': [
      '修复登录竞态',
      '确认登录回调的处理方式',
      '需要你',
      '有 1 个权限请求等待处理，选择后即可让 Agent 继续。',
    ],
    'api-audit': [
      'API 权限审计',
      '审查 API 权限审计结果',
      '已完成',
      '审计结论已整理，当前没有待处理项。',
    ],
    'release-check': [
      '发布前检查',
      '查看发布前检查结果',
      '已完成',
      '发布检查已完成，可以回看归档产物。',
    ],
  };
  function notify(message) {
    toast.textContent = message;
    toast.classList.add('is-visible');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.classList.remove('is-visible'), 2200);
  }
  function openDrawer(title, kicker, html) {
    state.returnFocus = document.activeElement;
    drawerTitle.textContent = title;
    drawerKicker.textContent = kicker;
    drawerBody.innerHTML = html;
    backdrop.hidden = false;
    $('[data-action="close-drawer"]', backdrop).focus();
  }
  function closeDrawer() {
    backdrop.hidden = true;
    if (state.returnFocus && typeof state.returnFocus.focus === 'function')
      state.returnFocus.focus();
  }
  function showPerson(id) {
    const person = people[id] || people.su;
    const html = `<h3>${person[0]} · ${person[1]}</h3><p>${person[2]}</p><div class="drawer-callout"><strong>与当前任务的关联</strong><small>角色资料和执行上下文放在任务内部查看；查看信息不会更改消息发送对象。</small></div><div class="drawer-actions"><button type="button" data-action="set-target" data-target="${person[0]}">在此任务中提及 ${person[0]}</button><button type="button" class="secondary-action" data-action="open-agent" data-agent="${id}">查看 Agent 工作</button></div>`;
    openDrawer(person[0], person[1], html);
  }
  function showAgent(id) {
    const person = people[id] || people.chen;
    const waiting = id === 'chen';
    openDrawer(
      waiting ? '等待你的确认' : `${person[0]} · Agent session`,
      waiting ? '需要你' : '执行上下文',
      `<h3>${waiting ? '确认视觉规范后继续实现' : '视觉层级方案 · worktree/01'}</h3><p>${waiting ? '陈默已完成复用边界评估。当前不会自动向 Agent 投递任何内容。你可以在抽屉内选择给出确认，或继续查看上下文。' : '苏澄正在整理主会话、角色与阶段的层级关系，主会话优先，细节按需展开。'}</p><div class="drawer-callout"><strong>${waiting ? '请求上下文' : '最近运行状态'}</strong><small>${waiting ? '视图层改造 · worktree/02 · 1 个文件变化 · +6 −1' : '正在工作 · worktree/01 · 2 个文件变化 · +12 −4'}</small></div><h3>${waiting ? '你可以选择' : '最近输出'}</h3><ul><li>${waiting ? '确认主方案：任务工作区为主，主会话作为工作面。' : '左侧保留任务列表，当前任务中默认收起详情面板。'}</li><li>${waiting ? '或者先不回复，返回工作动态继续查看上下文。' : '比较多个执行结果时通过审查改动入口进入。'}</li></ul><div class="drawer-actions">${waiting ? '<button type="button" data-action="resolve-request">确认方案并继续</button><button type="button" class="secondary-action" data-action="defer-request">暂不处理</button>' : '<button type="button" data-action="review">打开审查改动</button><button type="button" class="secondary-action" data-action="set-target" data-target="苏澄">在任务中提及苏澄</button>'}</div>`,
    );
  }
  const views = {
    diff: [
      '代码改动',
      '<h3>待审查的改动</h3><p>3 个 Agent 变更集 · 按执行上下文归组。选择一组查看模拟 Diff，审查不会改变当前任务会话。</p><div class="drawer-callout"><strong>视觉层级方案 · 苏澄</strong><small>2 个文件 · +12 −4 · 正在工作</small></div><div class="drawer-callout"><strong>视图层改造 · 陈默</strong><small>1 个文件 · +6 −1 · 等待确认</small></div><div class="drawer-callout"><strong>现状诊断 · 周屿</strong><small>1 个归档文件 · +1 −0 · 已完成</small></div><div class="drawer-actions"><button type="button" data-action="review">对比执行结果</button></div>',
    ],
    files: [
      '任务文件',
      '<h3>任务产物与文件</h3><p>文件按任务归集；点开文件看来源和交接上下文。</p><div class="drawer-callout"><strong>▤　诊断结论.md</strong><small>周屿 · 已归档 · 今天 10:18</small></div><div class="drawer-callout"><strong>◇　视觉规范.fig</strong><small>苏澄 · 编辑中 · 今天 10:36</small></div><div class="drawer-callout"><strong>▤　复用边界.md</strong><small>陈默 · 等待确认 · 今天 10:44</small></div>',
    ],
    terminal: [
      '任务终端',
      '<h3>Agent 终端</h3><p>各 Agent 的终端属于各自执行上下文；先选择 Agent，再查看它自己的输出。</p><div class="drawer-callout"><strong>Claude Code · worktree/01</strong><small>苏澄 · 运行中 · 最近输出：正在整理视觉层级…</small></div><div class="drawer-callout"><strong>Codex · worktree/02</strong><small>陈默 · 等待输入 · 终端已暂停</small></div>',
    ],
    preview: [
      '任务预览',
      '<h3>当前预览</h3><p>预览跟随选中的 Agent 改动，不会覆盖当前任务的活动流。</p><div class="drawer-callout"><strong>尚无可用预览</strong><small>苏澄的视觉规范完成并产生界面改动后，可在这里打开预览。</small></div>',
    ],
  };
  function switchView(view) {
    if (view === 'activity') {
      state.view = view;
      $$('.work-tab').forEach((tab) =>
        tab.classList.toggle('is-active', tab.dataset.view === view),
      );
      closeDrawer();
      return;
    }
    if (!views[view]) return;
    state.view = view;
    $$('.work-tab').forEach((tab) => tab.classList.toggle('is-active', tab.dataset.view === view));
    openDrawer(views[view][0], '当前任务', views[view][1]);
  }
  function showTask(id) {
    const task = tasks[id];
    if (!task) return;
    $$('.task-row').forEach((row) => row.classList.toggle('is-selected', row.dataset.task === id));
    $('#activity-view h2').textContent = task[1];
    $('.work-title-line h1').textContent = task[0];
    $('.overview-main p').textContent = task[3];
    $('.workspace-status').lastChild.textContent = task[2];
    sidebar.classList.remove('is-mobile-open');
    if (id !== 'team-view')
      openDrawer(
        task[0],
        task[2],
        `<h3>${task[1]}</h3><p>${task[3]}</p><div class="drawer-callout"><strong>任务状态</strong><small>${task[2]} · 这是用于展示任务切换的模拟数据。</small></div><p>其他任务会保留在任务列表；返回主任务可继续浏览当前协作动态。</p>`,
      );
    else closeDrawer();
  }
  function sendMessage() {
    const text = input.value.trim();
    if (!text) {
      input.focus();
      notify('先写下要发送的内容');
      return;
    }
    const article = document.createElement('article');
    article.className = 'activity-item';
    const avatar = document.createElement('span');
    avatar.className = 'activity-avatar person-lin';
    avatar.textContent = '林';
    const body = document.createElement('div');
    body.className = 'activity-body';
    const meta = document.createElement('div');
    meta.className = 'activity-meta';
    meta.innerHTML = '<strong>林夏</strong><span>产品策略</span><time>刚刚</time>';
    const message = document.createElement('p');
    message.textContent = text;
    const target = document.createElement('div');
    target.className = 'activity-chips';
    target.textContent = `发送到：${state.target}`;
    body.append(meta, message, target);
    article.append(avatar, body);
    $('.timeline').append(article);
    input.value = '';
    input.style.height = '';
    $('.activity-view').scrollTop = $('.activity-view').scrollHeight;
    notify(`已添加到「${state.target}」的模拟动态`);
  }
  document.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.view) {
      switchView(button.dataset.view);
      return;
    }
    if (button.dataset.task) {
      showTask(button.dataset.task);
      return;
    }
    const action = button.dataset.action;
    if (!action) return;
    if (action === 'toggle-details') {
      const open = !details.classList.contains('is-open');
      details.classList.toggle('is-open', open);
      $('[data-action="toggle-details"].panel-toggle').setAttribute('aria-expanded', String(open));
      return;
    }
    if (action === 'close-drawer') {
      closeDrawer();
      return;
    }
    if (action === 'open-person') {
      showPerson(button.dataset.person);
      return;
    }
    if (action === 'open-agent') {
      showAgent(button.dataset.agent);
      return;
    }
    if (action === 'open-artifact') {
      openDrawer(
        '诊断结论.md',
        '任务产物 · 周屿 · 10:18',
        '<h3>诊断结论</h3><p>问题不是消息太少，而是角色、阶段和主线被拆成几个平行入口。</p><div class="drawer-callout"><strong>结论</strong><small>角色和阶段应该作为主线工作上下文，而不是成为平行一级入口。</small></div><p>该文件在原型中只展示摘要，不读取本地文件。</p>',
      );
      return;
    }
    if (action === 'review') {
      switchView('diff');
      return;
    }
    if (action === 'open-agents') {
      openDrawer(
        '执行中的 Agent',
        '当前任务',
        '<h3>2 个执行上下文</h3><p>状态区分：工作中、需要你、已完成。查看 Agent 不会改变发送对象。</p><div class="drawer-actions"><button type="button" data-action="open-agent" data-agent="su">查看苏澄的 Agent</button><button type="button" class="secondary-action" data-action="open-agent" data-agent="chen">处理陈默的请求</button></div>',
      );
      return;
    }
    if (action === 'open-files') {
      switchView('files');
      return;
    }
    if (action === 'create-task') {
      openDrawer(
        '创建任务',
        '项目 · Acme Studio',
        '<h3>新建任务</h3><p>任务用于组织讨论、Agent 执行、文件和审查。</p><label class="detail-label" for="new-task-title">任务名称</label><input id="new-task-title" placeholder="例如：整理登录流程" style="width:100%;padding:9px;border:1px solid #3a3b43;border-radius:6px;background:#121316;color:#eee"><div class="drawer-actions"><button type="button" data-action="create-task-confirm">创建演示任务</button></div>',
      );
      return;
    }
    if (action === 'create-task-confirm') {
      const title = $('#new-task-title').value.trim();
      if (!title) {
        $('#new-task-title').focus();
        notify('先填写任务名称');
        return;
      }
      closeDrawer();
      notify(`已创建「${title}」的原型入口（未持久化）`);
      return;
    }
    if (action === 'search') {
      openDrawer(
        '搜索工作区',
        '搜索任务与 Agent',
        '<h3>快速定位</h3><input id="workspace-search" placeholder="输入任务名或 Agent 名" style="width:100%;padding:9px;border:1px solid #3a3b43;border-radius:6px;background:#121316;color:#eee"><div id="search-results"><p>重构团队会话页 · 进行中</p><p>修复登录竞态 · 需要你</p><p>API 权限审计 · 已完成</p></div>',
      );
      $('#workspace-search').focus();
      $('#workspace-search').addEventListener('input', (e) => {
        const q = e.target.value.toLowerCase();
        $$('#search-results p').forEach((row) => {
          row.hidden = !row.textContent.toLowerCase().includes(q);
        });
      });
      return;
    }
    if (action === 'filter-needs') {
      openDrawer(
        '需要你处理',
        '待处理请求',
        '<h3>2 个待处理项</h3><p>等待输入表示 Agent 暂停并需要明确决策；与普通执行中状态区分显示。</p><div class="drawer-actions"><button type="button" data-action="open-agent" data-agent="chen">确认视觉方案</button><button type="button" class="secondary-action" data-action="defer-request">稍后处理</button></div><div class="drawer-callout"><strong>修复登录竞态</strong><small>登录回调权限请求 · 6 分钟前</small></div>',
      );
      return;
    }
    if (action === 'mobile-tasks') {
      sidebar.classList.toggle('is-mobile-open');
      return;
    }
    if (action === 'set-target') {
      state.target = button.dataset.target;
      $('.composer-target strong').textContent = state.target;
      closeDrawer();
      input.focus();
      notify(`发送对象已明确为「${state.target}」`);
      return;
    }
    if (action === 'change-target') {
      openDrawer(
        '选择发送对象',
        '发送对象',
        `<h3>明确选择消息去向</h3><p>查看角色或 Agent 不会自动改变发送对象。当前对象：${state.target}</p><div class="drawer-actions"><button type="button" data-action="set-target" data-target="当前任务">当前任务</button><button type="button" class="secondary-action" data-action="set-target" data-target="苏澄">苏澄</button><button type="button" class="secondary-action" data-action="set-target" data-target="陈默">陈默</button></div>`,
      );
      return;
    }
    if (action === 'resolve-request') {
      closeDrawer();
      notify('已记录确认（演示状态），陈默可以继续');
      $('.needs-run .run-state').textContent = '● 已确认 · 等待继续';
      $('.needs-run .run-open').textContent = '查看 session ↗';
      return;
    }
    if (action === 'defer-request') {
      closeDrawer();
      notify('请求仍在「需要你」中');
      return;
    }
    if (action === 'mention') {
      openDrawer(
        '提及成员',
        '当前任务',
        '<h3>选择要提及的成员</h3><p>选择后会明确设置发送对象；仅查看成员资料不会改变发送对象。</p><div class="drawer-actions"><button type="button" data-action="set-target" data-target="苏澄">@ 苏澄</button><button type="button" class="secondary-action" data-action="set-target" data-target="陈默">@ 陈默</button></div>',
      );
      return;
    }
    if (action === 'attachment') {
      notify('附件上传在此演示中不可用');
      return;
    }
    if (action === 'sort') {
      notify('任务列表按最近更新排序');
      return;
    }
    if (action === 'activity-filter') {
      openDrawer(
        '筛选任务动态',
        '任务动态',
        '<h3>显示哪些活动</h3><div class="drawer-actions"><button type="button" data-action="close-drawer">所有活动</button><button type="button" class="secondary-action" data-action="close-drawer">仅消息</button><button type="button" class="secondary-action" data-action="close-drawer">仅 Agent</button></div>',
      );
      return;
    }
    if (action === 'more-tools') {
      openDrawer(
        '更多任务工具',
        '当前任务',
        '<h3>任务内工具</h3><p>任务摘要、执行上下文和产物可按需打开，不挤占主会话。</p><div class="drawer-actions"><button type="button" data-action="open-files">文件</button><button type="button" class="secondary-action" data-action="toggle-details">任务详情</button></div>',
      );
      return;
    }
    if (action === 'task-menu') {
      openDrawer(
        '任务操作',
        '重构团队会话页',
        '<h3>任务操作</h3><div class="drawer-actions"><button type="button" data-action="toggle-details">查看任务详情</button><button type="button" class="secondary-action" data-action="sort">复制任务链接</button></div>',
      );
      return;
    }
    if (action === 'search' || action === 'review') return;
    if (action === 'defer-request') return;
    notify('这是可交互原型，未连接真实工作区数据');
  });
  $('[data-composer]').addEventListener('submit', (event) => {
    event.preventDefault();
    sendMessage();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 100)}px`;
  });
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) closeDrawer();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!backdrop.hidden) closeDrawer();
      else sidebar.classList.remove('is-mobile-open');
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      openDrawer(
        '搜索工作区',
        '搜索任务与 Agent',
        '<h3>快速定位</h3><input id="workspace-search" placeholder="输入任务名或 Agent 名" style="width:100%;padding:9px;border:1px solid #3a3b43;border-radius:6px;background:#121316;color:#eee"><div id="search-results"><p>重构团队会话页 · 进行中</p><p>修复登录竞态 · 需要你</p><p>API 权限审计 · 已完成</p></div>',
      );
      $('#workspace-search').focus();
    }
    if (!backdrop.hidden && event.key === 'Tab') {
      const focusable = $$('button:not([disabled]),input:not([disabled])', backdrop).filter(
        (el) => el.offsetParent !== null,
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });
})();
