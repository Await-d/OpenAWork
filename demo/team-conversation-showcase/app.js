(() => {
  'use strict';

  const MODES = {
    baseline: { name: '00 · 现状对照', tag: '55 / 45 双栏 · 角色窗口墙' },
    focus: { name: 'A · 主线聚焦', tag: '主会话优先 · 下一步显性化' },
    roles: { name: 'B · 角色工作台', tag: '角色导航 · 上下文常驻' },
    flow: { name: 'C · 任务脉络', tag: '阶段轨道 · 交接记录' },
  };

  const ORDER = ['baseline', 'focus', 'roles', 'flow'];
  const initialMode = new URLSearchParams(window.location.search).get('mode');
  const state = { mode: MODES[initialMode] ? initialMode : 'focus' };

  function prefersReducedMotion() {
    return (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function syncUI() {
    const meta = MODES[state.mode];
    document.querySelectorAll('[data-hero-mode]').forEach((element) => {
      const active = element.dataset.heroMode === state.mode;
      element.classList.toggle('is-active', active);
      if (element.getAttribute('role') === 'tab') {
        element.setAttribute('aria-selected', String(active));
        element.tabIndex = active ? 0 : -1;
      } else {
        element.setAttribute('aria-pressed', String(active));
      }
    });
    const name = document.getElementById('current-scheme-name');
    const tag = document.getElementById('current-scheme-tag');
    if (name) name.textContent = meta.name;
    if (tag) tag.textContent = meta.tag;
  }

  function applyMode(mode) {
    const api = window.__openAworkTeamDemo;
    if (api && typeof api.setMode === 'function') {
      api.setMode(mode);
      return;
    }
    // 兜底：如果原型脚本尚未挂载 API，沿用同窗口 message 协议。
    try {
      window.postMessage({ type: 'openawork-team-demo:set-mode', mode }, '*');
    } catch {
      // 忽略：仅影响演示联动
    }
  }

  function setMode(mode) {
    if (!MODES[mode]) return;
    state.mode = mode;
    syncUI();
    applyMode(mode);
  }

  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest('[data-hero-mode]');
    if (!target) return;
    const mode = target.dataset.heroMode;
    if (!MODES[mode]) return;
    setMode(mode);
    if (target.classList.contains('direction-card')) {
      const live = document.getElementById('live');
      if (live && typeof live.scrollIntoView === 'function') {
        live.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'start',
        });
      }
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (!(event.target instanceof Element)) return;
    const group = event.target.closest('.stage-dock, .board-list');
    if (!group) return;
    const currentIndex = ORDER.indexOf(state.mode);
    const delta = event.key === 'ArrowRight' ? 1 : ORDER.length - 1;
    const nextMode = ORDER[(currentIndex + delta) % ORDER.length];
    event.preventDefault();
    setMode(nextMode);
    const nextButton = group.querySelector('[data-hero-mode="' + nextMode + '"]');
    if (nextButton && typeof nextButton.focus === 'function') nextButton.focus();
  });

  syncUI();
  const api = window.__openAworkTeamDemo;
  if (!api || typeof api.getMode !== 'function' || api.getMode() !== state.mode) {
    applyMode(state.mode);
  }
})();
