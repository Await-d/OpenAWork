(() => {
  'use strict';
  const workspace = document.getElementById('workspace');
  const tabs = [...document.querySelectorAll('.layout-tab')];
  const layouts = {
    command: {
      index: '01',
      title: '指挥台',
      desc: '左侧选任务，中间看进展，右侧只放当前需要判断的上下文。',
      fit: '适合：任务较多、需要快速判断哪里要处理',
    },
    focus: {
      index: '02',
      title: '沉浸工作区',
      desc: '隐藏大部分导航，把横向空间还给一个任务的主会话、执行进展和输入。',
      fit: '适合：长时间盯一个任务、持续和 Agent 协作',
    },
    split: {
      index: '03',
      title: '并行控制台',
      desc: '把多个 Agent 结果同时摆在桌面上，方便比较状态、摘要和 Diff 入口。',
      fit: '适合：同一问题并行跑多个 Agent、挑选结果',
    },
  };
  const avatars =
    '<div class="avatar-stack"><span class="avatar a-lin">林</span><span class="avatar a-zhou">周</span><span class="avatar a-su">苏</span><span class="avatar a-chen">陈</span></div>';
  function sidebar() {
    return '<aside class="mock-sidebar"><div class="mock-brand">O</div><strong class="mock-sidebar-title">Acme Studio</strong><small class="mock-sidebar-sub">团队工作区</small><span class="mock-section-label">当前任务</span><div class="mock-task is-active"><span>重构团队会话页</span><em>●</em></div><div class="mock-task"><span>修复登录竞态</span><em>?</em></div><div class="mock-task"><span>API 审计</span><em>✓</em></div><div class="mock-spacer"></div><div class="mock-user"><span class="avatar a-lin">林</span><div><strong>林夏</strong><small>产品策略</small></div></div></aside>';
  }
  function feed() {
    return '<div class="mock-feed"><div class="mock-state"><small>你刚加入这场协作</small><strong>现在需要确认展示方向</strong><p>苏澄正在整理视觉层级，完成后交给陈默进入实现。</p></div><div class="mock-message"><span class="avatar a-lin">林</span><div><strong>林夏</strong><time>10:02</time><p>让任何人加入后，第一眼知道谁在推进、卡在哪里、下一步交给谁。</p></div></div><div class="mock-message"><span class="avatar a-zhou">周</span><div><strong>周屿</strong><time>10:18</time><p>问题不是消息太少，而是角色、阶段和主线被拆成平行入口。</p><div class="mock-card"><strong>诊断结论.md</strong><p>角色与阶段应该是上下文，不应成为平行入口。</p></div></div></div><div class="mock-message"><span class="avatar a-su">苏</span><div><strong>苏澄</strong><time>10:36</time><p>正在收敛三种视图的视觉层级。下一步确认规范后交给陈默。</p></div></div></div>';
  }
  function summary() {
    return '<aside class="mock-right"><h3>现在需要知道的</h3><div class="mock-right-card"><span class="mock-kicker">下一步</span><strong>苏澄 · 收敛视觉层级</strong><p>视觉规范确认后交接给陈默开始实现。</p><button type="button" class="mock-button is-primary">查看当前工作</button></div><div class="mock-right-card"><span class="mock-kicker">当前卡点</span><strong>视觉规范还未确认</strong><p>陈默正在等待苏澄的交接。</p></div><div class="mock-right-card"><span class="mock-kicker">Agent 状态</span><p>苏澄 <span class="mock-status">● 进行中</span><br>陈默 <span class="mock-status">? 等待中</span></p></div></aside>';
  }
  function agentCards() {
    return '<div class="agent-grid"><article class="agent-card"><div class="agent-card-head"><span class="avatar a-su">苏</span><div><strong>Claude Code</strong><small>视觉层级方案 · worktree/01</small></div><span class="agent-state">● 工作中</span></div><div class="agent-preview"><span class="mock-kicker">当前输出</span><strong>正在整理视觉规范</strong><p>主会话保持最高对比度；角色色只承担识别。</p></div><div class="agent-diff"><b>+12</b> <b>-4</b> · 2 个文件变化</div><div class="agent-card-foot"><span>10:44 更新</span><strong>打开工作区 ↗</strong></div></article><article class="agent-card is-needs"><div class="agent-card-head"><span class="avatar a-chen">陈</span><div><strong>Codex</strong><small>视图层改造 · worktree/02</small></div><span class="agent-state needs">? 需要你</span></div><div class="agent-preview"><span class="mock-kicker">等待原因</span><strong>等待视觉规范确认</strong><p>已完成复用边界评估，需要确认主方案后继续。</p></div><div class="agent-diff"><b>+6</b> <b>-1</b> · 1 个文件变化</div><div class="agent-card-foot"><span>10:46 更新</span><strong>处理请求 ↗</strong></div></article><article class="agent-card"><div class="agent-card-head"><span class="avatar a-zhou">周</span><div><strong>Claude Code</strong><small>现状诊断 · worktree/03</small></div><span class="agent-state">✓ 已完成</span></div><div class="agent-preview"><span class="mock-kicker">最终输出</span><strong>诊断结论.md</strong><p>发现主线、角色和阶段被拆成平行入口。</p></div><div class="agent-diff"><b>+1</b> <b>-0</b> · 已归档</div><div class="agent-card-foot"><span>10:20 完成</span><strong>查看 Diff ↗</strong></div></article></div>';
  }
  function shell(content, right = '') {
    return (
      sidebar() +
      '<div class="mock-main"><header class="mock-top"><div><p>工作区 / 重构团队会话页</p><h3>重构团队会话页 <span class="mock-status">● 进行中</span></h3></div><div class="mock-actions">' +
      avatars +
      '<button type="button" class="mock-button">Diff</button></div></header>' +
      content +
      '<div class="mock-compose"><div class="mock-input">告诉当前任务下一步… <b>发送 ↗</b></div></div></div>' +
      right
    );
  }
  function render(layout) {
    const info = layouts[layout];
    workspace.dataset.layout = layout;
    workspace.className = 'workspace ' + layout + '-layout';
    workspace.innerHTML =
      layout === 'split'
        ? sidebar() + '<div class="agent-grid-wrap">' + agentCards() + '</div>'
        : shell(feed(), layout === 'command' ? summary() : '');
    document.getElementById('stage-index').textContent = info.index;
    document.getElementById('stage-title').textContent = info.title;
    document.getElementById('stage-desc').textContent = info.desc;
    document.getElementById('stage-fit').textContent = info.fit;
    tabs.forEach((tab) => {
      const active = tab.dataset.layout === layout;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
  }
  tabs.forEach((tab) => tab.addEventListener('click', () => render(tab.dataset.layout)));
  document.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    if (!(event.target instanceof Element) || !event.target.closest('.layout-tabs')) return;
    const current = tabs.findIndex((tab) => tab.classList.contains('is-active'));
    const next =
      (current + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? tabs.length - 1 : 1)) %
      tabs.length;
    event.preventDefault();
    render(tabs[next].dataset.layout);
    tabs[next].focus();
  });
  render('command');
})();
