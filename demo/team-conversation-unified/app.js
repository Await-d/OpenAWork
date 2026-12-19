(() => {
  'use strict';

  const toast = document.getElementById('toast');
  const drawerLayer = document.getElementById('drawer-layer');
  const state = { target: 'team' };
  const people = {
    lin: {
      name: '林夏',
      role: '产品策略',
      state: '主持人 · 在线',
      work: '确认最终展示方向',
      upstream: '团队会话目标',
      next: '同步给团队',
    },
    zhou: {
      name: '周屿',
      role: '体验架构',
      state: '诊断完成 · 已交接',
      work: '归档诊断结论与对比口径',
      upstream: '任务目标与范围',
      next: '诊断结论已交给苏澄',
    },
    su: {
      name: '苏澄',
      role: '视觉设计',
      state: '进行中 · 收敛视觉层级',
      work: '收敛三种视图的视觉层级',
      upstream: '周屿的诊断结论.md',
      next: '确认规范后交接给陈默',
    },
    chen: {
      name: '陈默',
      role: '前端工程',
      state: '等待中 · 等视觉规范确认',
      work: '等待视觉规范后开始实现',
      upstream: '苏澄的视觉规范（待确认）',
      next: '收到规范后进入实现',
    },
  };

  function showToast(message) {
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('is-visible');
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove('is-visible'), 2200);
  }

  function openDrawer(type, id) {
    if (!drawerLayer) return;
    const person = people[id];
    drawerLayer.hidden = false;
    drawerLayer.innerHTML =
      type === 'evidence'
        ? `<div class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title"><div class="drawer-head"><div><span class="panel-kicker">协作依据</span><h3 id="drawer-title">诊断结论 · 为什么采用主会话</h3><p>周屿 · 已归档 10:18</p></div><button type="button" class="icon-button" data-action="close-drawer" aria-label="关闭">×</button></div><div class="drawer-body"><div class="details"><p>用户需要先理解“主线聚焦 / 角色工作台 / 任务脉络”的分类，才能找到当前卡点。日常协作不应该要求用户先做这个选择。</p><div class="drawer-row"><strong>结论</strong><span>角色与阶段应是上下文，不应是平行入口</span></div><div class="drawer-row"><strong>设计响应</strong><span>保留一条主会话，点击角色或阶段就地展开详情</span></div></div></div></div>`
        : `<div class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title"><div class="drawer-head"><div><span class="panel-kicker">角色上下文</span><h3 id="drawer-title">${person.name} · ${person.role}</h3><p>${person.state}</p></div><button type="button" class="icon-button" data-action="close-drawer" aria-label="关闭">×</button></div><div class="drawer-body"><div class="details"><div class="drawer-person"><span class="avatar avatar-${id}">${person.name.slice(0, 1)}</span><div><strong>当前工作</strong><small>${person.work}</small></div></div><div class="drawer-row"><strong>上游依据</strong><span>${person.upstream}</span></div><div class="drawer-row"><strong>下一步</strong><span>${person.next}</span></div><button type="button" class="primary-button" data-action="mention" data-person="${id}">在主会话中 @${person.name}</button></div></div></div>`;
    drawerLayer.querySelector('[data-action="close-drawer"]')?.focus();
  }

  function closeDrawer() {
    if (!drawerLayer) return;
    drawerLayer.hidden = true;
    drawerLayer.innerHTML = '';
  }

  function setTarget(target) {
    state.target = target;
    const label = document.querySelector('.composer-context strong');
    if (label) label.textContent = target === 'team' ? '团队会话' : people[target].name;
    showToast(target === 'team' ? '已切回团队会话' : `发送对象已设为${people[target].name}`);
  }

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'toggle-summary') {
      document.getElementById('summary-panel')?.classList.toggle('is-hidden');
    } else if (action === 'open-role') {
      openDrawer('role', target.dataset.role);
    } else if (action === 'open-evidence') {
      openDrawer('evidence');
    } else if (action === 'close-drawer') {
      closeDrawer();
    } else if (action === 'choose-target') {
      setTarget(state.target === 'team' ? 'su' : 'team');
    } else if (action === 'mention') {
      const person = people[target.dataset.person];
      setTarget(target.dataset.person === 'su' ? 'su' : 'team');
      closeDrawer();
      const input = document.querySelector('[data-input]');
      if (input) {
        input.value = `@${person.name} `;
        input.focus();
      }
      showToast('已在主会话中准备提及');
    }
  });

  document.addEventListener('click', (event) => {
    if (event.target === drawerLayer) closeDrawer();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && drawerLayer && !drawerLayer.hidden) closeDrawer();
    if (event.key === 'Enter' && !event.shiftKey && event.target instanceof HTMLTextAreaElement) {
      event.preventDefault();
      document.querySelector('[data-composer]')?.requestSubmit();
    }
  });

  document.addEventListener('submit', (event) => {
    const form = event.target instanceof Element ? event.target.closest('[data-composer]') : null;
    if (!form) return;
    event.preventDefault();
    const input = form.querySelector('[data-input]');
    const text = input.value.trim();
    if (!text) {
      showToast('先写下你要同步的内容');
      input.focus();
      return;
    }
    const context = state.target === 'team' ? '团队会话' : people[state.target].name;
    const node = document.createElement('article');
    node.className = 'message';
    node.innerHTML = `<span class="avatar avatar-lin">林</span><div><div class="message-meta"><strong>林夏</strong><span>产品策略 · ${context}</span><time>刚刚</time></div><p></p><div class="message-tags"><span>刚刚发送</span></div></div>`;
    node.querySelector('p').textContent = text;
    document.querySelector('.conversation-content').appendChild(node);
    input.value = '';
    setTarget('team');
    showToast('消息已发送到团队会话');
    const scroller = document.getElementById('conversation-scroll');
    scroller.scrollTop = scroller.scrollHeight;
  });
})();
