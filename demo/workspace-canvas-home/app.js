(() => {
  'use strict';

  const $ = (selector, parent = document) => parent.querySelector(selector);
  const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (character) => {
      const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
      return map[character];
    });

  const PROJECTS = [
    { id: 'acme', name: 'Acme Studio', tone: 'sky', icon: 'A' },
    { id: 'weekly', name: '周报与运营统计', tone: 'lilac', icon: '周' },
    { id: 'deploy', name: '杭州上线部署', tone: 'amber', icon: '杭' },
    { id: 'design', name: '设计系统', tone: 'mint', icon: '设' },
  ];

  const PROJECT_BY_ID = new Map(PROJECTS.map((project) => [project.id, project]));

  const PEOPLE = {
    lin: {
      id: 'lin',
      name: '林夏',
      role: '产品策略',
      initial: '林',
      note: '主持人，负责目标和优先级。',
    },
    zhou: {
      id: 'zhou',
      name: '周屿',
      role: '体验架构',
      initial: '周',
      note: '负责现状诊断、体验架构与信息层级。',
    },
    su: {
      id: 'su',
      name: '苏澄',
      role: '视觉设计',
      initial: '苏',
      note: '负责视觉规范、主题 token 与界面细节。',
    },
    chen: {
      id: 'chen',
      name: '陈默',
      role: '前端工程',
      initial: '陈',
      note: '负责视图层实现、回归与发布检查。',
    },
  };

  const PERSON_BY_NAME = new Map(Object.values(PEOPLE).map((person) => [person.name, person]));

  const GROUP_COLUMNS = {
    left: ['pinned', 'acme'],
    center: ['pending', 'design'],
    right: ['weekly', 'deploy'],
  };

  const GROUP_DEFS = {
    pinned: {
      id: 'pinned',
      title: '常驻',
      tone: 'slate',
      hint: '置顶任务',
      match: (task) => task.pinned && !task.needs,
    },
    pending: {
      id: 'pending',
      title: '待处理',
      tone: 'coral',
      hint: '仅需你操作',
      match: (task) => Boolean(task.needs),
    },
    acme: {
      id: 'acme',
      title: 'Acme Studio',
      tone: 'sky',
      hint: '',
      match: (task) => task.projectId === 'acme' && !task.pinned && !task.needs,
    },
    weekly: {
      id: 'weekly',
      title: '周报与运营统计',
      tone: 'lilac',
      hint: '',
      match: (task) => task.projectId === 'weekly' && !task.pinned && !task.needs,
    },
    deploy: {
      id: 'deploy',
      title: '杭州上线部署',
      tone: 'amber',
      hint: '',
      match: (task) => task.projectId === 'deploy' && !task.pinned && !task.needs,
    },
    design: {
      id: 'design',
      title: '设计系统',
      tone: 'mint',
      hint: '',
      match: (task) => task.projectId === 'design' && !task.pinned && !task.needs,
    },
  };

  const TASK_TABS = [
    ['activity', '工作动态'],
    ['diff', '代码改动'],
    ['files', '文件'],
    ['terminal', '终端'],
    ['preview', '预览'],
  ];

  const tasks = [
    {
      id: 'team-review',
      projectId: 'acme',
      title: '确认团队工作区视觉规范',
      owner: '苏澄',
      agent: 'Claude Code',
      status: 'needs',
      snippet: '视觉层级、卡片密度和对比度检查已完成，确认后进入实现。',
      updated: '1 分钟前',
      pinned: false,
      branch: 'design/visual-system',
      participants: ['lin', 'su', 'chen'],
      needs: {
        type: 'acceptance',
        label: '等你验收',
        heading: '视觉规范已准备好，等你验收',
        detail: '苏澄已整理好暖色画布与任务工作区两套视觉规范，确认后即可交给陈默开始实现。',
        actionLabel: '确认验收',
        short: '陈默等待视觉规范确认',
      },
      workspace: {
        overview: '确认团队工作区视觉规范',
        summary: '苏澄完成了暖色画布的视觉规范，等待你确认后交给陈默实现。',
        stage: { label: '等待验收', current: 2, total: 4 },
        next: {
          personId: 'su',
          name: '苏澄',
          task: '等待视觉规范确认',
          text: '确认后交给陈默开始实现。',
          status: '等待验收',
        },
        timeline: [
          {
            personId: 'lin',
            role: '产品策略',
            time: '10:02',
            text: '视觉规范需要同时回答两个问题：画布首页如何分组，以及任务工作区如何按需展开详情。',
            chips: ['目标已确认'],
          },
          {
            personId: 'su',
            role: '视觉设计',
            time: '10:36',
            text: '暖色画布与任务工作区两套视觉规范已经整理好，对比度和间距都检查过了。',
            agent: {
              id: 'su-agent',
              name: 'Claude Code',
              detail: '视觉规范',
              state: '等待验收',
              waiting: true,
              branch: 'worktree/01',
              output: '视觉层级、卡片密度与对比度检查已完成，等待你确认。',
              diff: { files: 3, add: 42, del: 11 },
            },
          },
        ],
        agents: [
          {
            id: 'su-agent',
            name: 'Claude Code',
            detail: '视觉规范',
            state: '等待验收',
            waiting: true,
            branch: 'worktree/01',
            output: '视觉层级、卡片密度与对比度检查已完成，等待你确认。',
            diff: { files: 3, add: 42, del: 11 },
          },
        ],
        artifacts: [
          { name: '视觉规范.fig', owner: '苏澄', meta: '待确认' },
          { name: '对比度检查.md', owner: '苏澄', meta: '已归档' },
        ],
      },
    },
    {
      id: 'login-permission',
      projectId: 'acme',
      title: '允许写入权限策略测试文件？',
      owner: '陈默',
      agent: 'Codex',
      status: 'needs',
      snippet: 'Agent 想修改 tests/permissions.test.ts 并重新运行权限回归。',
      updated: '6 分钟前',
      pinned: false,
      branch: 'fix/login-race',
      participants: ['lin', 'chen'],
      needs: {
        type: 'approval',
        label: '等你审批',
        heading: 'Agent 请求修改权限测试文件',
        detail: '陈默请求修改 tests/permissions.test.ts 并重新运行回归，需要你批准这次写入。',
        actionLabel: '允许修改',
        short: '陈默请求写入权限测试文件',
      },
      workspace: {
        overview: '处理权限策略测试文件的写入请求',
        summary: '陈默正在修复登录竞态，需要你批准一次测试文件写入才能继续回归。',
        stage: { label: '等待审批', current: 2, total: 4 },
        next: {
          personId: 'chen',
          name: '陈默',
          task: '等待写入权限',
          text: '批准后会修改 tests/permissions.test.ts 并重新运行权限回归。',
          status: '等待审批',
        },
        timeline: [
          {
            personId: 'lin',
            role: '产品策略',
            time: '10:02',
            text: '修复登录竞态时，把权限策略的回归测试一起补齐，避免旧入口回归。',
            chips: ['Acme Studio'],
          },
          {
            personId: 'chen',
            role: '前端工程',
            time: '6 分钟前',
            text: '登录竞态已经定位到回调时序。接下来需要写入 tests/permissions.test.ts 并重新跑回归。',
            agent: {
              id: 'chen-agent',
              name: 'Codex',
              detail: '权限回归修复',
              state: '等待审批',
              waiting: true,
              branch: 'worktree/02',
              output: '请求写入 tests/permissions.test.ts。',
              diff: { files: 1, add: 8, del: 2 },
            },
          },
        ],
        agents: [
          {
            id: 'chen-agent',
            name: 'Codex',
            detail: '权限回归修复',
            state: '等待审批',
            waiting: true,
            branch: 'worktree/02',
            output: '请求写入 tests/permissions.test.ts。',
            diff: { files: 1, add: 8, del: 2 },
          },
        ],
        artifacts: [{ name: '回归清单.md', owner: '陈默', meta: '待更新' }],
      },
    },
    {
      id: 'weekly-question',
      projectId: 'weekly',
      title: '是否保留旧的周报入口？',
      owner: '周屿',
      agent: 'Claude Code',
      status: 'needs',
      snippet: '新旧入口并行会让导航重复，需要你确认保留策略。',
      updated: '12 分钟前',
      pinned: false,
      branch: 'weekly/nav-cleanup',
      participants: ['lin', 'zhou'],
      needs: {
        type: 'question',
        label: '等你回答',
        heading: '新旧周报入口需要定一个策略',
        detail: '并行保留两个入口会让侧栏重复。你希望只保留新入口，还是让旧入口继续可用？',
        actionLabel: '采用新入口',
        short: '周屿在等你确认入口策略',
      },
      workspace: {
        overview: '确认周报入口的保留策略',
        summary: '周屿正在清理周报导航，需要你决定是否保留旧入口。',
        stage: { label: '等待回答', current: 2, total: 4 },
        next: {
          personId: 'zhou',
          name: '周屿',
          task: '等待入口策略',
          text: '确认后继续清理侧栏入口与历史跳转。',
          status: '等待回答',
        },
        timeline: [
          {
            personId: 'zhou',
            role: '体验架构',
            time: '12 分钟前',
            text: '新旧入口并行会让侧栏重复，也会让历史链接的落点不清晰。需要你确认保留策略。',
            chips: ['周报与运营统计'],
          },
        ],
        agents: [
          {
            id: 'zhou-agent',
            name: 'Claude Code',
            detail: '周报导航清理',
            state: '等待回答',
            waiting: true,
            branch: 'worktree/01',
            output: '等待入口策略确认后继续修改导航。',
            diff: { files: 2, add: 12, del: 9 },
          },
        ],
        artifacts: [{ name: '入口对比.md', owner: '周屿', meta: '待确认' }],
      },
    },
    {
      id: 'release-accept',
      projectId: 'deploy',
      title: '验收发布前回归结果',
      owner: '苏澄',
      agent: 'Claude Code',
      status: 'needs',
      snippet: '回归用例全部通过，确认后进入发布公告与上线步骤。',
      updated: '20 分钟前',
      pinned: false,
      branch: 'release/hangzhou',
      participants: ['lin', 'su', 'chen'],
      needs: {
        type: 'acceptance',
        label: '等你验收',
        heading: '发布前回归已通过，等你验收',
        detail: '杭州上线部署的回归结果已经整理好，确认后即可进入发布公告阶段。',
        actionLabel: '确认验收',
        short: '发布前回归等待验收',
      },
      workspace: {
        overview: '验收杭州上线部署的回归结果',
        summary: '回归用例全部通过，等待你确认后进入发布公告与上线步骤。',
        stage: { label: '等待验收', current: 3, total: 5 },
        next: {
          personId: 'su',
          name: '苏澄',
          task: '整理回归结果',
          text: '确认后交给陈默准备发布公告。',
          status: '等待验收',
        },
        timeline: [
          {
            personId: 'chen',
            role: '前端工程',
            time: '18 分钟前',
            text: '核心链路与权限回归都已通过，剩余两个边缘用例也刚刚跑完。',
            chips: ['回归通过'],
          },
          {
            personId: 'su',
            role: '视觉设计',
            time: '20 分钟前',
            text: '我把回归结果和上线检查项整理在一起了，等你验收后进入发布公告。',
            agent: {
              id: 'su-agent',
              name: 'Claude Code',
              detail: '回归结果整理',
              state: '等待验收',
              waiting: true,
              branch: 'worktree/01',
              output: '回归结果与上线检查项已整理完毕。',
              diff: { files: 2, add: 16, del: 3 },
            },
          },
        ],
        agents: [
          {
            id: 'su-agent',
            name: 'Claude Code',
            detail: '回归结果整理',
            state: '等待验收',
            waiting: true,
            branch: 'worktree/01',
            output: '回归结果与上线检查项已整理完毕。',
            diff: { files: 2, add: 16, del: 3 },
          },
        ],
        artifacts: [{ name: '回归报告.md', owner: '苏澄', meta: '待验收' }],
      },
    },
    {
      id: 'team-view',
      projectId: 'acme',
      title: '重构团队会话页',
      owner: '苏澄',
      agent: 'Claude Code',
      status: 'running',
      snippet: '正在整理视觉层级：左侧找任务，中间推进工作，详情按需展开。',
      updated: '刚刚',
      pinned: true,
      branch: 'feat/team-view',
      participants: ['lin', 'zhou', 'su', 'chen'],
      workspace: {
        overview: '确认团队会话的展示方向',
        summary: '苏澄正在整理视觉层级，完成后交给陈默开始实现。',
        stage: { label: '设计提案', current: 2, total: 4 },
        next: {
          personId: 'su',
          name: '苏澄',
          task: '收敛视觉层级',
          text: '确认视觉规范后，交接给陈默开始实现。',
          status: '工作中',
        },
        timeline: [
          {
            personId: 'lin',
            role: '产品策略',
            time: '10:02',
            text: '这次只解决一个问题：加入任务后，能直接看出谁在推进、卡在哪里、下一步交给谁。',
            chips: ['目标已确认'],
          },
          {
            personId: 'zhou',
            role: '体验架构',
            time: '10:18',
            text: '我梳理了现状。问题不是消息太少，而是角色、阶段和主线被拆成了几个平行入口。',
            chips: ['诊断结论.md'],
          },
          {
            personId: 'su',
            role: '视觉设计',
            time: '10:36',
            text: '我在收敛视觉层级：主会话保持最高对比度，角色和阶段只在需要时展开。',
            agent: {
              id: 'su-agent',
              name: 'Claude Code',
              detail: '视觉层级方案',
              state: '正在工作',
              waiting: false,
              branch: 'worktree/01',
              output: '正在整理主会话、任务详情与上下文抽屉的层级关系…',
              diff: { files: 2, add: 12, del: 4 },
            },
          },
          {
            personId: 'chen',
            role: '前端工程',
            time: '10:46',
            text: '复用边界已经评估完。等视觉规范确认后，我就开始实现。',
            agent: {
              id: 'chen-agent',
              name: 'Codex',
              detail: '视图层改造',
              state: '等待输入',
              waiting: true,
              branch: 'worktree/02',
              output: '请确认视觉规范，再继续写代码。',
              diff: { files: 1, add: 6, del: 1 },
            },
          },
        ],
        agents: [
          {
            id: 'su-agent',
            name: 'Claude Code',
            detail: '视觉层级方案',
            state: '正在工作',
            waiting: false,
            branch: 'worktree/01',
            output: '正在整理主会话、任务详情与上下文抽屉的层级关系…',
            diff: { files: 2, add: 12, del: 4 },
          },
          {
            id: 'chen-agent',
            name: 'Codex',
            detail: '视图层改造',
            state: '等待输入',
            waiting: true,
            branch: 'worktree/02',
            output: '请确认视觉规范，再继续写代码。',
            diff: { files: 1, add: 6, del: 1 },
          },
        ],
        artifacts: [
          { name: '诊断结论.md', owner: '周屿', meta: '已归档' },
          { name: '视觉规范.fig', owner: '苏澄', meta: '编辑中' },
          { name: '复用边界.md', owner: '陈默', meta: '等待确认' },
        ],
        files: [
          {
            path: 'apps/web/src/pages/team/views/TeamPageMiddleArea.tsx',
            add: 18,
            del: 6,
            lines: [
              { type: 'context', text: ' export function TeamPageMiddleArea({ ... }) {' },
              {
                type: 'del',
                text: '-  const workbenchSidePanel = middleArea.showWorkbenchSidePanel ? (',
              },
              {
                type: 'add',
                text: '+  const [workbenchOpen, setWorkbenchOpen] = useState(false);',
              },
              {
                type: 'add',
                text: '+  const workbenchSidePanel = middleArea.showWorkbenchSidePanel && workbenchOpen ? (',
              },
              { type: 'context', text: '     <ClassicTeamLayerTodoSidePanel ... />' },
              { type: 'context', text: '   ) : undefined;' },
            ],
          },
          {
            path: 'apps/web/src/pages/team/workspace-canvas.css',
            add: 24,
            del: 5,
            lines: [
              { type: 'context', text: ' .canvas-columns {' },
              { type: 'del', text: '-  grid-template-columns: repeat(3, minmax(0, 1fr));' },
              {
                type: 'add',
                text: '+  grid-template-columns: minmax(236px, .9fr) minmax(330px, 1.24fr) minmax(236px, .94fr);',
              },
              { type: 'add', text: '+  align-items: start;' },
              { type: 'context', text: ' }' },
            ],
          },
        ],
      },
    },
    {
      id: 'design-tokens',
      projectId: 'design',
      title: '整理暖色主题 token',
      owner: '苏澄',
      agent: 'Claude Code',
      status: 'running',
      snippet: '已产出 4 组表面层级与对比度检查，正在补齐语义状态色。',
      updated: '3 分钟前',
      pinned: true,
      branch: 'design/warm-tokens',
      participants: ['lin', 'su'],
    },
    {
      id: 'auth-race',
      projectId: 'acme',
      title: '修复登录竞态',
      owner: '陈默',
      agent: 'Codex',
      status: 'running',
      snippet: '正在收敛回调时序，补充并发登录的回归用例。',
      updated: '8 分钟前',
      pinned: false,
      branch: 'fix/login-race',
      participants: ['lin', 'chen'],
    },
    {
      id: 'weekly-digest',
      projectId: 'weekly',
      title: '生成 12 月运营周报',
      owner: '周屿',
      agent: 'Claude Code',
      status: 'running',
      snippet: '正在汇总各项目进展，已对齐指标口径与周报模板。',
      updated: '14 分钟前',
      pinned: false,
      branch: 'weekly/december',
      participants: ['lin', 'zhou'],
    },
    {
      id: 'deploy-check',
      projectId: 'deploy',
      title: '跑杭州上线回归',
      owner: '陈默',
      agent: 'Codex',
      status: 'running',
      snippet: '正在执行发布前检查，核心链路已通过，剩余 2 个用例。',
      updated: '18 分钟前',
      pinned: false,
      branch: 'release/hangzhou',
      participants: ['lin', 'chen'],
    },
    {
      id: 'release-notes',
      projectId: 'deploy',
      title: '准备发布公告',
      owner: '林夏',
      agent: 'Claude Code',
      status: 'waiting',
      snippet: '等待回归结果通过后生成公告草稿；普通依赖等待，不需要你操作。',
      updated: '25 分钟前',
      pinned: false,
      branch: 'release/hangzhou',
      participants: ['lin'],
    },
    {
      id: 'token-audit',
      projectId: 'design',
      title: '审查主题对比度',
      owner: '苏澄',
      agent: 'Claude Code',
      status: 'done',
      snippet: '正文与表面层级对比度均达到目标，结论已归档。',
      updated: '1 小时前',
      pinned: false,
      branch: 'design/warm-tokens',
      participants: ['lin', 'su'],
    },
    {
      id: 'release-check',
      projectId: 'acme',
      title: '发布前检查',
      owner: '陈默',
      agent: 'Codex',
      status: 'done',
      snippet: '检查完成，没有阻塞项，记录已归档到任务产物。',
      updated: '2 小时前',
      pinned: false,
      branch: 'release/acme',
      participants: ['lin', 'chen'],
    },
  ];

  const state = {
    view: 'canvas',
    selectedTaskId: 'team-view',
    lastTaskId: 'team-view',
    filter: 'all',
    projectFilter: 'all',
    search: '',
    workspaceTab: 'activity',
    detailsOpen: false,
    target: '当前任务',
    workspaceDraft: '',
    sidebarOpen: false,
    homeScrollY: 0,
    drawerReturnFocus: null,
    toastTimer: null,
    nextId: 1,
  };

  const searchInput = $('#global-search');
  const projectFilter = $('#project-filter');
  const canvasInput = $('#canvas-input');
  const composerProject = $('#composer-project');
  const canvasEmpty = $('#canvas-empty');
  const canvasColumns = $('#canvas-columns');
  const minimap = $('#minimap');
  const workspaceView = $('#workspace-view');
  const drawerBackdrop = $('#drawer-backdrop');
  const drawerTitle = $('#drawer-title');
  const drawerKicker = $('#drawer-kicker');
  const drawerBody = $('#drawer-body');
  const toast = $('#toast');

  function getProject(projectId) {
    return PROJECT_BY_ID.get(projectId) || PROJECTS[0];
  }

  function getTask(taskId) {
    return tasks.find((task) => task.id === taskId) || null;
  }

  function getPersonByName(name) {
    return PERSON_BY_NAME.get(name) || PEOPLE.lin;
  }

  function getTaskState(task) {
    if (task.needs) {
      return { label: task.needs.label, cls: 'needs' };
    }
    switch (task.status) {
      case 'running':
        return { label: '在跑', cls: 'running' };
      case 'done':
        return { label: '已完成', cls: 'done' };
      case 'waiting':
        return { label: '等待依赖', cls: 'waiting' };
      case 'draft':
        return { label: '草稿', cls: 'draft' };
      default:
        return { label: '待命', cls: 'waiting' };
    }
  }

  function buildDefaultTimeline(task, stateInfo) {
    const owner = getPersonByName(task.owner);
    const project = getProject(task.projectId);
    const timeline = [
      {
        personId: 'lin',
        role: '产品策略',
        time: '10:02',
        text: `把「${task.title}」放进工作区，目标和上下文已同步。`,
        chips: [project.name],
      },
    ];
    if (task.needs) {
      timeline.push({
        personId: owner.id,
        role: owner.role,
        time: '刚刚',
        text: '我这边已经准备好，等你处理后会继续。',
        agent: {
          id: 'primary',
          name: task.agent || '自动选择',
          detail: task.title,
          state: task.needs.label,
          waiting: true,
          branch: task.branch || 'worktree/01',
          output: task.snippet,
          diff: { files: 2, add: 12, del: 4 },
        },
      });
    } else if (task.status === 'done') {
      timeline.push({
        personId: owner.id,
        role: owner.role,
        time: '1 小时前',
        text: '已完成，结果和产物都整理好了。',
        chips: ['已完成'],
      });
    } else if (task.status === 'waiting') {
      timeline.push({
        personId: owner.id,
        role: owner.role,
        time: '25 分钟前',
        text: `正在等待依赖完成：${task.snippet}`,
        chips: ['等待依赖，不需要你操作'],
      });
    } else if (task.status === 'draft') {
      timeline.push({
        personId: 'lin',
        role: '产品策略',
        time: '刚刚',
        text: '先记下草稿，还没有开始执行。',
        chips: ['草稿'],
      });
    } else {
      timeline.push({
        personId: owner.id,
        role: owner.role,
        time: '刚刚',
        text: `正在推进：${task.snippet}`,
        agent: {
          id: 'primary',
          name: task.agent || '自动选择',
          detail: task.title,
          state: '正在工作',
          waiting: false,
          branch: task.branch || 'worktree/01',
          output: task.snippet,
          diff: { files: 2, add: 14, del: 5 },
        },
      });
    }
    return timeline;
  }

  function buildDefaultArtifacts(task) {
    return [
      {
        name: '任务说明.md',
        owner: task.owner,
        meta: task.status === 'done' ? '已归档' : '更新于刚刚',
      },
      { name: '执行记录.json', owner: task.agent || '自动选择', meta: '本地模拟' },
    ];
  }

  function buildDefaultFiles(task) {
    return [
      {
        path: `src/features/${task.id}/task-runner.ts`,
        add: 18,
        del: 5,
        lines: [
          { type: 'context', text: ' export async function run() {' },
          { type: 'del', text: '-  return startTask(task);' },
          { type: 'add', text: '+  return startTask({ ...task, context: workspaceContext });' },
          { type: 'context', text: ' }' },
        ],
      },
      {
        path: `src/features/${task.id}/task-runner.test.ts`,
        add: 12,
        del: 2,
        lines: [
          { type: 'context', text: ' it("keeps task context", async () => {' },
          { type: 'del', text: '-  expect(run()).resolves.toBe(true);' },
          { type: 'add', text: '+  await expect(run()).resolves.toMatchObject({ ok: true });' },
          { type: 'context', text: ' });' },
        ],
      },
    ];
  }

  function getWorkspace(task) {
    const base = task.workspace || {};
    const person = getPersonByName(task.owner);
    const stateInfo = getTaskState(task);
    const branch = task.branch || 'feat/new-task';
    const agents = base.agents || [
      {
        id: 'primary',
        name: task.agent || '自动选择',
        detail: task.title,
        state: stateInfo.label,
        waiting: Boolean(task.needs),
        branch,
        output: task.snippet,
        diff: { files: 1, add: 6, del: 2 },
      },
    ];
    const timeline = base.timeline || buildDefaultTimeline(task, stateInfo);
    const artifacts = base.artifacts || buildDefaultArtifacts(task);
    const files = base.files || buildDefaultFiles(task);
    const next = base.next || {
      personId: person.id,
      name: person.name,
      task: stateInfo.label,
      text: task.snippet,
      status: stateInfo.label,
    };
    return {
      overview: base.overview || task.title,
      summary: base.summary || task.snippet,
      stage: base.stage || {
        label: stateInfo.label,
        current: task.status === 'done' ? 4 : 2,
        total: 4,
      },
      next,
      timeline,
      agents,
      artifacts,
      files,
      branch,
    };
  }

  function getBaseTasks() {
    const query = state.search.trim().toLowerCase();
    return tasks.filter((task) => {
      if (state.projectFilter !== 'all' && task.projectId !== state.projectFilter) {
        return false;
      }
      if (!query) return true;
      const project = getProject(task.projectId);
      const haystack = [
        task.title,
        task.snippet,
        task.owner,
        task.agent,
        project.name,
        task.branch || '',
        task.needs ? `${task.needs.label} ${task.needs.heading}` : '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }

  function matchesFilter(task, filter) {
    if (filter === 'needs') return Boolean(task.needs);
    if (filter === 'running') return !task.needs && task.status === 'running';
    if (filter === 'done') return !task.needs && task.status === 'done';
    return true;
  }

  function countByFilter(list) {
    return {
      all: list.length,
      needs: list.filter((task) => Boolean(task.needs)).length,
      running: list.filter((task) => !task.needs && task.status === 'running').length,
      done: list.filter((task) => !task.needs && task.status === 'done').length,
    };
  }

  function renderTaskCard(task) {
    const project = getProject(task.projectId);
    const stateInfo = getTaskState(task);
    const initial = String(task.agent || 'A')
      .trim()
      .slice(0, 1)
      .toUpperCase();
    return `
      <button
        type="button"
        class="task-card ${task.needs ? 'is-needs' : ''} ${task.isNew ? 'is-new' : ''}"
        data-task="${esc(task.id)}"
        aria-label="打开任务：${esc(task.title)}"
      >
        <span class="card-top">
          <span class="project-tag tone-${project.tone}">${esc(project.name)}</span>
          <span class="task-state state-${stateInfo.cls}">${esc(stateInfo.label)}</span>
        </span>
        <strong class="card-title">${esc(task.title)}</strong>
        <span class="card-snippet">${esc(task.snippet)}</span>
        <span class="card-foot">
          <span class="card-agent"><span class="agent-mark" aria-hidden="true">${esc(initial)}</span>${esc(task.agent)}</span>
          <span class="card-time">${esc(task.owner)} · ${esc(task.updated)}</span>
        </span>
      </button>
    `;
  }

  function renderGroup(group) {
    return `
      <section
        class="project-group tone-${group.tone} ${group.id === 'pending' ? 'is-pending' : ''}"
        data-group="${esc(group.id)}"
        aria-labelledby="group-title-${esc(group.id)}"
      >
        <header class="group-header">
          <span class="group-dot" aria-hidden="true"></span>
          <h2 class="group-title" id="group-title-${esc(group.id)}">${esc(group.title)}</h2>
          <span class="group-count">${group.items.length}</span>
          ${group.hint ? `<span class="group-hint">${esc(group.hint)}</span>` : ''}
        </header>
        <div class="group-body">
          ${group.items.map(renderTaskCard).join('')}
        </div>
      </section>
    `;
  }

  function renderCanvas() {
    const baseTasks = getBaseTasks();
    const counts = countByFilter(baseTasks);
    $$('[data-count]').forEach((node) => {
      const key = node.getAttribute('data-count');
      node.textContent = String(counts[key] ?? 0);
    });
    $$('[data-filter]').forEach((button) => {
      const active = button.getAttribute('data-filter') === state.filter;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    if (projectFilter && projectFilter.value !== state.projectFilter) {
      projectFilter.value = state.projectFilter;
    }

    const visibleTasks = baseTasks.filter((task) => matchesFilter(task, state.filter));
    const visibleColumns = [];
    for (const column of ['left', 'center', 'right']) {
      const groups = GROUP_COLUMNS[column]
        .map((groupId) => {
          const def = GROUP_DEFS[groupId];
          const items = visibleTasks.filter((task) => def.match(task));
          return items.length ? { ...def, items } : null;
        })
        .filter(Boolean);
      if (groups.length) {
        visibleColumns.push({ column, groups });
      }
    }

    if (visibleColumns.length === 0) {
      canvasColumns.innerHTML = '';
      canvasColumns.className = 'canvas-columns';
      canvasEmpty.hidden = false;
      minimap.innerHTML = '';
      minimap.hidden = true;
      return;
    }

    canvasEmpty.hidden = true;
    minimap.hidden = false;
    const columnCount = visibleColumns.length;
    canvasColumns.className =
      `canvas-columns ${columnCount === 1 ? 'columns-single' : columnCount === 2 ? 'columns-double' : ''}`.trim();
    canvasColumns.innerHTML = visibleColumns
      .map(
        ({ column, groups }) => `
          <div class="canvas-column canvas-column--${column}" data-column="${column}">
            ${groups.map(renderGroup).join('')}
          </div>
        `,
      )
      .join('');

    minimap.innerHTML = `
      <div class="minimap-head"><span>画布地图</span><span>点击定位</span></div>
      <div class="minimap-grid">
        ${visibleColumns
          .map(
            ({ groups }) => `
              <div class="minimap-col">
                ${groups
                  .map(
                    (group) => `
                      <button
                        type="button"
                        class="minimap-block tone-${group.tone}"
                        data-action="scroll-group"
                        data-group="${esc(group.id)}"
                        style="height: ${group.id === 'pending' ? 32 : 18}px"
                        aria-label="定位到${esc(group.title)}"
                        title="${esc(group.title)}"
                      ></button>
                    `,
                  )
                  .join('')}
              </div>
            `,
          )
          .join('')}
      </div>
      <p class="minimap-note">色块对应画布分组，点击即可滚动到该区域。</p>
    `;
  }

  function renderAgentRun(agent) {
    return `
      <div class="agent-run">
        <div class="agent-run-head">
          <span class="run-icon" aria-hidden="true">${esc(String(agent.name || 'A').slice(0, 1))}</span>
          <div>
            <strong>${esc(agent.name)}<small> · ${esc(agent.detail)}</small></strong>
            <span class="run-state ${agent.waiting ? 'is-waiting' : ''}">${esc(agent.state)} · ${esc(agent.branch)}</span>
          </div>
          <button type="button" class="run-open" data-action="open-agent" data-agent="${esc(agent.id)}">打开 session ↗</button>
        </div>
        <div class="run-output">
          <span>最近输出</span>
          <p>${esc(agent.output)}</p>
        </div>
        ${
          agent.diff
            ? `<div class="run-diff"><span>⧉ ${agent.diff.files} 个文件改动</span><strong><b>+${agent.diff.add}</b> <em>−${agent.diff.del}</em></strong></div>`
            : ''
        }
      </div>
    `;
  }

  function renderTimelineItem(entry) {
    const person = entry.personId
      ? PEOPLE[entry.personId] || PEOPLE.lin
      : getPersonByName(entry.name);
    const chips =
      entry.chips && entry.chips.length
        ? `<div class="activity-chips">${entry.chips.map((chip) => `<span class="activity-chip">${esc(chip)}</span>`).join('')}</div>`
        : '';
    return `
      <article class="activity-item">
        <span class="activity-avatar person-${person.id}" aria-hidden="true">${esc(person.initial)}</span>
        <div class="activity-body">
          <div class="activity-meta">
            <strong>${esc(person.name)}</strong>
            <span>${esc(entry.role || person.role)}</span>
            ${entry.time ? `<time>${esc(entry.time)}</time>` : ''}
          </div>
          <p>${esc(entry.text)}</p>
          ${chips}
          ${entry.agent ? renderAgentRun(entry.agent) : ''}
        </div>
      </article>
    `;
  }

  function renderAttentionCard(task) {
    const needs = task.needs;
    if (!needs) return '';
    return `
      <section class="attention-card" aria-label="需要你处理">
        <span class="attention-mark" aria-hidden="true">?</span>
        <div class="attention-copy">
          <strong>${esc(needs.heading)}</strong>
          <small>${esc(needs.detail)}</small>
        </div>
        <div class="attention-actions">
          <button type="button" class="btn-primary" data-action="resolve-needs">${esc(needs.actionLabel)}</button>
          <button type="button" class="btn-secondary" data-action="defer-needs">稍后处理</button>
        </div>
      </section>
    `;
  }

  function renderDiffView(task, workspace) {
    const files = workspace.files;
    const cards = files
      .map(
        (file) => `
          <div class="diff-card">
            <div class="diff-file-head">
              <span>${esc(file.path)}</span>
              <span><b>+${file.add}</b> <em>−${file.del}</em></span>
            </div>
            <pre class="diff-code"><code>${file.lines
              .map((line) => `<span class="diff-line is-${line.type}">${esc(line.text)}</span>`)
              .join('')}</code></pre>
          </div>
        `,
      )
      .join('');
    return `
      <div class="view-heading">
        <h2>代码改动</h2>
        <p>${esc(workspace.branch)} · ${files.length} 个文件改动。审查不会改变当前任务的发送对象。</p>
      </div>
      ${cards}
    `;
  }

  function renderFilesView(workspace) {
    return `
      <div class="view-heading">
        <h2>任务文件</h2>
        <p>文件按任务归集，点开可以查看来源与交接上下文。</p>
      </div>
      <div class="artifact-grid">
        ${workspace.artifacts
          .map(
            (artifact) => `
              <button type="button" class="artifact-card" data-action="open-artifact" data-artifact="${esc(artifact.name)}">
                <span class="artifact-glyph" aria-hidden="true">▤</span>
                <span>
                  <strong>${esc(artifact.name)}</strong>
                  <small>${esc(artifact.owner)} · ${esc(artifact.meta)}</small>
                </span>
                <span class="artifact-arrow" aria-hidden="true">↗</span>
              </button>
            `,
          )
          .join('')}
      </div>
    `;
  }

  function renderTerminalView(task, workspace) {
    return `
      <div class="view-heading">
        <h2>任务终端</h2>
        <p>每个 Agent 的终端属于各自的执行上下文；这里展示当前任务的模拟输出。</p>
      </div>
      <div class="terminal-card" role="log" aria-label="模拟终端输出">
        <div class="terminal-top"><span></span><span></span><span></span><em>${esc(workspace.branch)}</em></div>
        <pre><span class="term-muted">$</span> bun run verify --task ${esc(task.id)}
<span class="term-muted">› 加载任务上下文…</span>
<span class="term-ok">✓ 工作区文件索引已就绪</span>
<span class="term-ok">✓ ${esc(task.title)} · 回归检查通过</span>
<span class="term-muted">› 任务状态：${esc(getTaskState(task).label)}</span>
<span class="term-warn">提示：本地 Demo 仅展示模拟输出，不执行真实命令。</span></pre>
      </div>
    `;
  }

  function renderPreviewView(task) {
    return `
      <div class="view-heading">
        <h2>任务预览</h2>
        <p>预览跟随当前任务的改动；本地 Demo 使用占位界面展示布局关系。</p>
      </div>
      <div class="preview-card">
        <div class="preview-mock" aria-hidden="true">
          <div class="preview-side"><i></i><i></i><i></i><i></i><i></i></div>
          <div class="preview-main"><i class="mock-title"></i><span class="mock-bubble"></span><span class="mock-bubble is-accent"></span><span class="mock-bubble"></span></div>
          <div class="preview-detail"><i></i><i></i><i></i><i></i><i></i><i></i></div>
        </div>
        <div class="preview-caption">
          <strong>${esc(task.title)} · 界面预览</strong>
          <small>模拟占位，不代表真实产物</small>
        </div>
      </div>
    `;
  }

  function renderWorkspaceContent(task, workspace) {
    if (state.workspaceTab === 'diff') return renderDiffView(task, workspace);
    if (state.workspaceTab === 'files') return renderFilesView(workspace);
    if (state.workspaceTab === 'terminal') return renderTerminalView(task, workspace);
    if (state.workspaceTab === 'preview') return renderPreviewView(task);

    const messageEntries = (task.messages || []).map((message) => ({
      personId: 'lin',
      role: message.role || '产品策略',
      time: message.time || '刚刚',
      text: message.text,
      chips: [`发送到：${message.target || '当前任务'}`],
    }));
    const timeline = [...workspace.timeline, ...messageEntries];
    const progress = Array.from({ length: workspace.stage.total }, (_, index) => {
      const value = index + 1;
      const cls =
        value < workspace.stage.current
          ? 'is-done'
          : value === workspace.stage.current
            ? 'is-active'
            : '';
      return `<i class="${cls}"></i>`;
    }).join('');

    return `
      <section class="overview-strip">
        <div class="overview-main">
          <span class="overview-icon" aria-hidden="true">◎</span>
          <div>
            <span class="overline">当前任务</span>
            <h2>${esc(workspace.overview)}</h2>
            <p>${esc(workspace.summary)}</p>
          </div>
        </div>
        <div class="overview-stage">
          <div><span>阶段</span><strong>${esc(workspace.stage.label)} <small>${workspace.stage.current} / ${workspace.stage.total}</small></strong></div>
          <div class="progress-track">${progress}</div>
        </div>
      </section>
      ${renderAttentionCard(task)}
      <div class="section-heading">
        <h3>任务动态</h3>
        <span>${timeline.length} 条更新</span>
      </div>
      <div class="timeline">
        <div class="timeline-time">今天 · 10:00 — 现在</div>
        ${timeline.map(renderTimelineItem).join('')}
      </div>
    `;
  }

  function renderSidebarTask(task) {
    const project = getProject(task.projectId);
    const stateInfo = getTaskState(task);
    const active = task.id === state.selectedTaskId;
    return `
      <button
        type="button"
        class="ws-side-task ${active ? 'is-active' : ''}"
        data-workspace-task="${esc(task.id)}"
        aria-current="${active ? 'true' : 'false'}"
      >
        <span class="ws-side-dot state-bg-${stateInfo.cls}" aria-hidden="true"></span>
        <span class="ws-side-copy">
          <strong>${esc(task.title)}</strong>
          <small>${esc(project.name)} · ${esc(stateInfo.label)}</small>
        </span>
        ${task.needs ? '<span class="ws-side-badge" aria-hidden="true">!</span>' : ''}
      </button>
    `;
  }

  function renderSidebar() {
    const pending = tasks.filter((task) => Boolean(task.needs));
    const active = tasks.filter(
      (task) => !task.needs && (task.status === 'running' || task.status === 'waiting'),
    );
    const finished = tasks.filter(
      (task) => !task.needs && (task.status === 'done' || task.status === 'draft'),
    );
    const group = (label, items) =>
      items.length
        ? `<div class="ws-side-group"><div class="ws-side-label"><span>${esc(label)}</span><span>${items.length}</span></div>${items
            .map(renderSidebarTask)
            .join('')}</div>`
        : '';
    return `${group('待处理', pending)}${group('进行中', active)}${group('已完成与其他', finished)}`;
  }

  function renderDetails(task, workspace) {
    const nextPerson = PEOPLE[workspace.next.personId] || getPersonByName(workspace.next.name);
    const agents = workspace.agents
      .map(
        (agent) => `
          <button type="button" class="agent-list-row" data-action="open-agent" data-agent="${esc(agent.id)}">
            <span class="agent-row-dot ${agent.waiting ? 'is-waiting' : ''}" aria-hidden="true"></span>
            <span>
              <strong>${esc(agent.name)}</strong>
              <small>${esc(agent.detail)} · ${esc(agent.state)}</small>
            </span>
            <span class="detail-status">${agent.waiting ? '等待中' : '运行中'}</span>
          </button>
        `,
      )
      .join('');
    const artifacts = workspace.artifacts
      .map(
        (artifact) => `
          <button type="button" class="artifact-row" data-action="open-artifact" data-artifact="${esc(artifact.name)}">
            <span class="artifact-glyph" aria-hidden="true">▤</span>
            <span>
              <strong>${esc(artifact.name)}</strong>
              <small>${esc(artifact.owner)} · ${esc(artifact.meta)}</small>
            </span>
            <span aria-hidden="true">↗</span>
          </button>
        `,
      )
      .join('');
    return `
      <aside class="workspace-details" id="workspace-details" aria-label="任务详情">
        <header class="details-head">
          <span>任务详情</span>
          <button type="button" class="details-close" data-action="toggle-details" aria-label="关闭任务详情">×</button>
        </header>
        <div class="details-scroll">
          <section class="detail-section">
            <span class="detail-label">当前下一步</span>
            <button type="button" class="detail-owner" data-action="open-person" data-person="${esc(nextPerson.id)}">
              <span class="person-avatar person-${nextPerson.id}" aria-hidden="true">${esc(nextPerson.initial)}</span>
              <span>
                <strong>${esc(workspace.next.name)}</strong>
                <small>${esc(workspace.next.task)}</small>
              </span>
              <span class="detail-status">${esc(workspace.next.status)}</span>
            </button>
            <p>${esc(workspace.next.text)}</p>
          </section>
          ${
            task.needs
              ? `<section class="detail-section">
                  <span class="detail-label">需要你处理</span>
                  <button type="button" class="needs-card" data-action="resolve-needs">
                    <span class="needs-symbol" aria-hidden="true">?</span>
                    <span>
                      <strong>${esc(task.needs.short)}</strong>
                      <small>${esc(task.needs.label)} · 点击处理</small>
                    </span>
                    <span aria-hidden="true">↗</span>
                  </button>
                </section>`
              : ''
          }
          <section class="detail-section">
            <div class="section-title"><span class="detail-label">执行中的 Agent</span><span class="tiny-note">${workspace.agents.length}</span></div>
            ${agents}
          </section>
          <section class="detail-section">
            <div class="section-title"><span class="detail-label">最近产物</span></div>
            ${artifacts}
          </section>
        </div>
      </aside>
    `;
  }

  function renderWorkspace(options = {}) {
    const task = getTask(state.selectedTaskId);
    if (!task) return;
    const workspace = getWorkspace(task);
    const project = getProject(task.projectId);
    const stateInfo = getTaskState(task);
    const previousContent = $('#workspace-content');
    const previousScroll = previousContent && !options.resetScroll ? previousContent.scrollTop : 0;
    const participants = (task.participants || [getPersonByName(task.owner).id])
      .map((personId) => {
        const person = PEOPLE[personId] || PEOPLE.lin;
        return `<button type="button" class="participant person-${person.id}" data-action="open-person" data-person="${person.id}" aria-label="${esc(person.name)}，${esc(person.role)}">${esc(person.initial)}</button>`;
      })
      .join('');
    const tabs = TASK_TABS.map(
      ([key, label]) =>
        `<button type="button" class="ws-tab ${state.workspaceTab === key ? 'is-active' : ''}" data-workspace-tab="${key}" aria-pressed="${state.workspaceTab === key}">${label}</button>`,
    ).join('');
    const content = renderWorkspaceContent(task, workspace);
    const details = state.detailsOpen ? renderDetails(task, workspace) : '';
    const targetReset =
      state.target !== '当前任务'
        ? '<button type="button" class="target-reset" data-action="reset-target">改回当前任务</button>'
        : '';

    workspaceView.innerHTML = `
      <div class="workspace-shell ${state.sidebarOpen ? 'sidebar-open' : ''}">
        <button type="button" class="sidebar-scrim" data-action="close-workspace-sidebar" aria-label="关闭任务列表"></button>
        <aside class="workspace-sidebar" id="workspace-sidebar" aria-label="任务列表">
          <header class="ws-sidebar-head">
            <button type="button" class="back-home" data-nav="canvas">← 工作台</button>
            <span class="ws-sidebar-count">${tasks.length} 个任务</span>
          </header>
          <div class="ws-sidebar-scroll">
            ${renderSidebar()}
          </div>
        </aside>
        <section class="workspace-main" aria-label="当前任务">
          <header class="workspace-head">
            <div class="workspace-title-wrap">
              <div class="workspace-crumbs">
                <button type="button" class="ws-menu-btn" data-action="toggle-workspace-sidebar" aria-label="打开任务列表">☰</button>
                <button type="button" class="crumb-link" data-nav="canvas">工作台</button>
                <span aria-hidden="true">›</span>
                <span>${esc(project.name)}</span>
              </div>
              <div class="workspace-title-line">
                <h1>${esc(task.title)}</h1>
                <span class="branch-chip">⌁ ${esc(workspace.branch)}</span>
              </div>
              <div class="workspace-meta">
                <span class="task-state state-${stateInfo.cls}">${esc(stateInfo.label)}</span>
                <span class="meta-sep" aria-hidden="true">·</span>
                <span>${esc(task.owner)}</span>
                <span class="participant-stack" aria-label="参与者">${participants}</span>
              </div>
            </div>
            <div class="workspace-head-actions">
              <button type="button" class="btn-secondary" data-nav="canvas">返回画布</button>
              <button type="button" class="btn-primary-soft" data-action="toggle-details" aria-expanded="${state.detailsOpen}" aria-controls="workspace-details">${state.detailsOpen ? '收起详情' : '任务详情'}</button>
            </div>
          </header>
          <nav class="workspace-tabs" aria-label="任务视图">
            ${tabs}
            <span class="ws-tabs-spacer"></span>
            <button type="button" class="ws-review-btn" data-workspace-tab="diff">审查改动 <span>${workspace.files.length}</span></button>
          </nav>
          <div class="workspace-body">
            <div class="workspace-content" id="workspace-content" tabindex="0">
              ${content}
            </div>
            ${details}
          </div>
          <div class="workspace-composer" aria-label="发送任务消息">
            <div class="ws-composer-target">
              <span>发送到：<strong>${esc(state.target)}</strong></span>
              ${targetReset}
              <span class="ws-composer-hint">查看角色或 Agent 不会改变发送对象</span>
            </div>
            <div class="ws-composer-row">
              <textarea class="ws-composer-input" data-workspace-input rows="1" placeholder="补充上下文，或告诉当前任务下一步…" aria-label="发送任务消息">${esc(state.workspaceDraft)}</textarea>
              <button type="button" class="composer-send" data-action="workspace-send" aria-label="发送消息" title="发送消息（Enter）">↑</button>
            </div>
          </div>
        </section>
      </div>
    `;

    const nextContent = $('#workspace-content');
    if (nextContent) {
      if (options.scrollToBottom) {
        nextContent.scrollTop = nextContent.scrollHeight;
      } else if (previousScroll) {
        nextContent.scrollTop = previousScroll;
      }
    }
    const workspaceInput = $('[data-workspace-input]');
    if (workspaceInput && workspaceInput.value) autoResize(workspaceInput);
  }

  function updateChrome() {
    const pendingCount = tasks.filter((task) => Boolean(task.needs)).length;
    const runningCount = tasks.filter((task) => !task.needs && task.status === 'running').length;
    const doneCount = tasks.filter((task) => !task.needs && task.status === 'done').length;
    const pendingCountNode = $('#pending-count');
    const railNeedsCount = $('#rail-needs-count');
    const statusNeeds = $('#status-needs');
    const statusRunning = $('#status-running');
    const statusDone = $('#status-done');
    if (pendingCountNode) pendingCountNode.textContent = String(pendingCount);
    if (railNeedsCount) {
      railNeedsCount.textContent = String(pendingCount);
      railNeedsCount.hidden = pendingCount === 0;
    }
    if (statusNeeds) statusNeeds.textContent = String(pendingCount);
    if (statusRunning) statusRunning.textContent = String(runningCount);
    if (statusDone) statusDone.textContent = String(doneCount);

    const isCanvas = state.view === 'canvas';
    const canvasView = $('#canvas-view');
    const canvasComposer = $('#canvas-composer');
    const searchWrap = $('#app-search-wrap');
    const breadcrumb = $('#app-breadcrumb');
    const breadcrumbTitle = $('#app-breadcrumb-title');
    if (canvasView) canvasView.hidden = !isCanvas;
    if (workspaceView) workspaceView.hidden = isCanvas;
    if (canvasComposer) canvasComposer.hidden = !isCanvas;
    if (searchWrap) searchWrap.hidden = !isCanvas;
    if (breadcrumb) breadcrumb.hidden = isCanvas;
    if (breadcrumbTitle) {
      const task = getTask(state.selectedTaskId);
      breadcrumbTitle.textContent = task ? task.title : '任务工作区';
    }
    $$('[data-nav-tab]').forEach((tab) => {
      const active = tab.getAttribute('data-nav-tab') === state.view;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-pressed', String(active));
    });
    $$('.rail-btn[data-nav="canvas"]').forEach((button) =>
      button.classList.toggle('is-active', isCanvas),
    );
    const currentTask = getTask(state.selectedTaskId);
    document.title =
      state.view === 'workspace' && currentTask
        ? `${currentTask.title} · OpenAWork`
        : 'OpenAWork · 画布工作台';
    document.body.dataset.view = state.view;
  }

  function renderAll() {
    updateChrome();
    if (state.view === 'canvas') {
      renderCanvas();
    } else {
      renderWorkspace();
    }
  }

  function readLocation() {
    const raw = window.location.hash || '';
    const match = raw.match(/^#\/task\/(.+)$/);
    if (match) {
      let id = match[1];
      try {
        id = decodeURIComponent(id);
      } catch {
        // Keep the raw hash segment when it is not valid percent-encoding.
      }
      if (getTask(id)) return { view: 'workspace', id };
    }
    return { view: 'canvas' };
  }

  function setHash(hash) {
    if (window.location.hash === hash) return;
    try {
      window.history.pushState(null, '', hash);
    } catch {
      window.location.hash = hash;
    }
  }

  function afterPaint(callback) {
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(callback);
    } else {
      callback();
    }
  }

  function scrollWindowTo(top) {
    if (typeof window.scrollTo !== 'function') return;
    try {
      window.scrollTo(0, top);
    } catch {
      // Some headless test environments do not implement scrolling.
    }
  }

  function syncFromLocation() {
    const location = readLocation();
    if (location.view === 'workspace') {
      if (state.view === 'canvas') state.homeScrollY = window.scrollY || 0;
      state.view = 'workspace';
      state.selectedTaskId = location.id;
      state.lastTaskId = location.id;
      state.workspaceTab = 'activity';
      state.detailsOpen = false;
      state.target = '当前任务';
      state.workspaceDraft = '';
      state.sidebarOpen = false;
      renderAll();
      const content = $('#workspace-content');
      if (content) content.scrollTop = 0;
      scrollWindowTo(0);
      return;
    }
    state.view = 'canvas';
    state.sidebarOpen = false;
    renderAll();
    afterPaint(() => scrollWindowTo(state.homeScrollY || 0));
  }

  function navigate(view, taskId) {
    if (view === 'workspace') {
      const id = taskId && getTask(taskId) ? taskId : state.lastTaskId;
      if (!getTask(id)) return;
      if (state.view === 'canvas') state.homeScrollY = window.scrollY || 0;
      state.view = 'workspace';
      state.selectedTaskId = id;
      state.lastTaskId = id;
      state.workspaceTab = 'activity';
      state.detailsOpen = false;
      state.target = '当前任务';
      state.workspaceDraft = '';
      state.sidebarOpen = false;
      setHash(`#/task/${encodeURIComponent(id)}`);
      renderAll();
      const content = $('#workspace-content');
      if (content) content.scrollTop = 0;
      scrollWindowTo(0);
      return;
    }
    state.view = 'canvas';
    state.sidebarOpen = false;
    setHash('#/');
    renderAll();
    afterPaint(() => scrollWindowTo(state.homeScrollY || 0));
  }

  function currentTask() {
    return getTask(state.selectedTaskId);
  }

  function openTask(taskId) {
    if (!getTask(taskId)) return;
    navigate('workspace', taskId);
  }

  function openNeeds() {
    state.filter = 'needs';
    state.projectFilter = 'all';
    state.search = '';
    if (searchInput) searchInput.value = '';
    if (projectFilter) projectFilter.value = 'all';
    if (state.view !== 'canvas') {
      navigate('canvas');
    } else {
      renderCanvas();
    }
  }

  function focusSearch() {
    if (state.view !== 'canvas') navigate('canvas');
    if (searchInput) {
      searchInput.focus();
      searchInput.select();
    }
  }

  function clearFilters() {
    state.filter = 'all';
    state.projectFilter = 'all';
    state.search = '';
    if (searchInput) searchInput.value = '';
    if (projectFilter) projectFilter.value = 'all';
    renderCanvas();
  }

  function scrollToGroup(groupId) {
    const group = $(`[data-group="${groupId}"]`);
    if (!group) return;
    if (typeof group.scrollIntoView === 'function') {
      group.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    group.classList.add('is-target');
    setTimeout(() => group.classList.remove('is-target'), 900);
  }

  function selectWorkspaceTask(taskId) {
    if (!getTask(taskId)) return;
    state.selectedTaskId = taskId;
    state.lastTaskId = taskId;
    state.workspaceTab = 'activity';
    state.detailsOpen = false;
    state.target = '当前任务';
    state.workspaceDraft = '';
    state.sidebarOpen = false;
    setHash(`#/task/${encodeURIComponent(taskId)}`);
    renderAll();
    const content = $('#workspace-content');
    if (content) content.scrollTop = 0;
  }

  function setWorkspaceTab(tab) {
    if (!TASK_TABS.some(([key]) => key === tab)) return;
    state.workspaceTab = tab;
    renderWorkspace({ resetScroll: true });
  }

  function toggleDetails() {
    state.detailsOpen = !state.detailsOpen;
    renderWorkspace();
  }

  function toggleWorkspaceSidebar() {
    state.sidebarOpen = !state.sidebarOpen;
    renderWorkspace();
  }

  function closeWorkspaceSidebar() {
    if (!state.sidebarOpen) return;
    state.sidebarOpen = false;
    renderWorkspace();
  }

  function resolveNeeds() {
    const task = currentTask();
    if (!task || !task.needs) return;
    const actionLabel = task.needs.actionLabel;
    task.needs = null;
    task.status = 'running';
    task.snippet = '已确认，Agent 继续推进中。';
    task.updated = '刚刚';
    if (task.workspace) {
      task.workspace.summary = '已确认，Agent 继续推进中。';
      task.workspace.stage = {
        ...task.workspace.stage,
        label: '推进中',
        current: Math.min(
          (task.workspace.stage?.current || 1) + 1,
          task.workspace.stage?.total || 4,
        ),
      };
      if (task.workspace.next) {
        task.workspace.next = {
          ...task.workspace.next,
          task: '继续推进实现',
          text: '已确认，Agent 继续推进中。',
          status: '工作中',
        };
      }
      if (Array.isArray(task.workspace.agents)) {
        task.workspace.agents = task.workspace.agents.map((agent) => ({
          ...agent,
          waiting: false,
          state: '正在工作',
          output: '已收到确认，继续推进任务。',
        }));
      }
      if (Array.isArray(task.workspace.timeline)) {
        task.workspace.timeline = task.workspace.timeline.map((entry) =>
          entry.agent
            ? {
                ...entry,
                agent: {
                  ...entry.agent,
                  waiting: false,
                  state: '正在工作',
                  output: '已收到确认，继续推进任务。',
                },
              }
            : entry,
        );
      }
    }
    task.messages = task.messages || [];
    task.messages.push({
      author: '林夏',
      role: '产品策略',
      time: '刚刚',
      text: `你已选择「${actionLabel}」，任务继续执行。`,
      target: '当前任务',
    });
    renderAll();
    showToast(`已处理「${task.title}」，任务回到进行中`);
  }

  function deferNeeds() {
    showToast('已保留在待处理，稍后可以回来处理');
  }

  function resetTarget() {
    state.target = '当前任务';
    renderWorkspace();
    showToast('发送对象已改回当前任务');
  }

  function mention(name) {
    state.target = name;
    closeDrawer();
    renderWorkspace();
    showToast(`后续消息将发送给 ${name}`);
  }

  function sendWorkspaceMessage() {
    const task = currentTask();
    if (!task) return;
    const input = $('[data-workspace-input]');
    const text = String((input && input.value) || state.workspaceDraft || '').trim();
    if (!text) {
      showToast('先写下要发送的内容');
      if (input) input.focus();
      return;
    }
    const target = state.target;
    task.messages = task.messages || [];
    task.messages.push({
      author: '林夏',
      role: '产品策略',
      time: '刚刚',
      text,
      target,
    });
    state.workspaceDraft = '';
    state.target = '当前任务';
    renderWorkspace({ scrollToBottom: true });
    const nextInput = $('[data-workspace-input]');
    if (nextInput) nextInput.focus();
    showToast(`已添加到「${task.title}」任务动态 · 发送给 ${target}`);
  }

  function autoResize(element) {
    if (!element || !element.style) return;
    element.style.height = 'auto';
    const maxHeight = element.classList.contains('ws-composer-input') ? 90 : 130;
    const nextHeight = Math.min(element.scrollHeight || 0, maxHeight);
    if (nextHeight > 0) element.style.height = `${nextHeight}px`;
  }

  function createFromComposer(mode) {
    if (!canvasInput) return;
    const text = canvasInput.value.trim();
    if (!text) {
      showToast('先写下要开始的任务');
      canvasInput.focus();
      return;
    }
    const project = getProject(composerProject ? composerProject.value : 'acme');
    const id = `task-${state.nextId}`;
    state.nextId += 1;
    const draft = mode === 'draft';
    const title = text.length > 32 ? `${text.slice(0, 32)}…` : text;
    const task = {
      id,
      projectId: project.id,
      title,
      owner: '林夏',
      agent: draft ? '草稿' : '自动选择',
      status: draft ? 'draft' : 'running',
      snippet: text,
      updated: '刚刚',
      pinned: false,
      branch: draft ? 'draft/new-task' : 'scratch/new-task',
      participants: ['lin'],
      messages: [],
      isNew: true,
      artifacts: [{ name: '任务说明.md', owner: '林夏', meta: draft ? '草稿' : '刚刚创建' }],
    };
    tasks.unshift(task);
    state.lastTaskId = id;
    state.filter = 'all';
    state.projectFilter = 'all';
    state.search = '';
    if (searchInput) searchInput.value = '';
    if (projectFilter) projectFilter.value = 'all';
    canvasInput.value = '';
    autoResize(canvasInput);
    renderAll();
    showToast(draft ? `已记下草稿「${title}」` : `已在「${project.name}」创建任务`);
    const card = $(`[data-task="${id}"]`);
    if (card) {
      if (typeof card.scrollIntoView === 'function') {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      card.focus({ preventScroll: true });
    }
  }

  function openDrawer(title, kicker, html) {
    state.drawerReturnFocus = document.activeElement;
    drawerTitle.textContent = title;
    drawerKicker.textContent = kicker;
    drawerBody.innerHTML = html;
    drawerBackdrop.hidden = false;
    const closeButton = $('.drawer-close', drawerBackdrop);
    if (closeButton) closeButton.focus();
  }

  function closeDrawer() {
    if (drawerBackdrop.hidden) return;
    drawerBackdrop.hidden = true;
    const returnFocus = state.drawerReturnFocus;
    state.drawerReturnFocus = null;
    if (returnFocus && typeof returnFocus.focus === 'function' && document.contains(returnFocus)) {
      returnFocus.focus();
    }
  }

  function openPersonDrawer(personId) {
    const person = PEOPLE[personId] || PEOPLE.lin;
    const task = currentTask();
    openDrawer(
      person.name,
      person.role,
      `
        <h3>${esc(person.name)} · ${esc(person.role)}</h3>
        <p>${esc(person.note)}</p>
        <div class="drawer-callout">
          <strong>与当前任务的关联</strong>
          <small>${task ? `当前任务「${esc(task.title)}」` : '任务工作区'} · 角色资料和执行上下文放在任务内部查看。</small>
        </div>
        <div class="drawer-callout">
          <strong>发送对象不会自动改变</strong>
          <small>查看资料只是上下文导航。只有点击下方按钮，才会把后续消息发给 ${esc(person.name)}。</small>
        </div>
        <div class="drawer-actions">
          <button type="button" data-action="mention" data-target="${esc(person.name)}">在任务中提及 ${esc(person.name)}</button>
          <button type="button" class="secondary-action" data-action="close-drawer">先看看</button>
        </div>
      `,
    );
  }

  function openAgentDrawer(agentId) {
    const task = currentTask();
    if (!task) return;
    const workspace = getWorkspace(task);
    const agent = workspace.agents.find((item) => item.id === agentId) || workspace.agents[0];
    if (!agent) return;
    const owner = getPersonByName(task.owner);
    const diffText = agent.diff
      ? `${agent.diff.files} 个文件变化 · +${agent.diff.add} −${agent.diff.del}`
      : '暂无改动';
    openDrawer(
      agent.name,
      '执行上下文',
      `
        <h3>${esc(agent.detail)} · ${esc(agent.branch)}</h3>
        <p>${esc(agent.output)}</p>
        <div class="drawer-callout">
          <strong>当前状态</strong>
          <small>${esc(agent.state)} · ${agent.waiting ? '等待输入' : '正在工作'} · ${esc(diffText)}</small>
        </div>
        <h3>你可以选择</h3>
        <ul>
          <li>打开审查改动，对比这个 Agent 的执行结果。</li>
          <li>或者只查看上下文，不改变当前任务的发送对象。</li>
        </ul>
        <div class="drawer-actions">
          <button type="button" data-action="go-diff">打开审查改动</button>
          <button type="button" class="secondary-action" data-action="mention" data-target="${esc(owner.name)}">在任务中提及 ${esc(owner.name)}</button>
        </div>
      `,
    );
  }

  function openArtifactDrawer(name) {
    const task = currentTask();
    if (!task) return;
    const workspace = getWorkspace(task);
    const artifact = workspace.artifacts.find((item) => item.name === name) || {
      name,
      owner: task.owner,
      meta: '本地模拟',
    };
    openDrawer(
      artifact.name,
      '任务产物',
      `
        <h3>${esc(artifact.name)}</h3>
        <p>这是任务「${esc(task.title)}」的模拟产物，来源为 ${esc(artifact.owner)}。</p>
        <div class="drawer-callout">
          <strong>状态</strong>
          <small>${esc(artifact.meta)} · 本地 Demo 不读取真实文件。</small>
        </div>
        <div class="drawer-actions">
          <button type="button" class="secondary-action" data-action="close-drawer">关闭</button>
        </div>
      `,
    );
  }

  function showToast(message) {
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('is-visible');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.classList.remove('is-visible'), 2300);
  }

  function trapFocus(event) {
    const focusable = $$(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      drawerBackdrop,
    ).filter((element) => !element.disabled);
    if (focusable.length === 0) return;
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

  function onClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const nav = target.closest('[data-nav]');
    if (nav) {
      event.preventDefault();
      const view = nav.getAttribute('data-nav');
      if (view === 'workspace') {
        navigate('workspace', state.lastTaskId);
      } else {
        navigate('canvas');
      }
      return;
    }

    const actionElement = target.closest('[data-action]');
    if (actionElement) {
      const action = actionElement.getAttribute('data-action');
      switch (action) {
        case 'open-needs':
          openNeeds();
          return;
        case 'focus-search':
          focusSearch();
          return;
        case 'clear-filters':
          clearFilters();
          return;
        case 'scroll-group':
          scrollToGroup(actionElement.getAttribute('data-group') || '');
          return;
        case 'toggle-details':
          toggleDetails();
          return;
        case 'close-drawer':
          closeDrawer();
          return;
        case 'open-person':
          openPersonDrawer(actionElement.getAttribute('data-person') || 'lin');
          return;
        case 'open-agent':
          openAgentDrawer(actionElement.getAttribute('data-agent') || 'primary');
          return;
        case 'open-artifact':
          openArtifactDrawer(actionElement.getAttribute('data-artifact') || '');
          return;
        case 'mention':
          mention(actionElement.getAttribute('data-target') || '当前任务');
          return;
        case 'go-diff':
          closeDrawer();
          setWorkspaceTab('diff');
          return;
        case 'resolve-needs':
          resolveNeeds();
          return;
        case 'defer-needs':
          deferNeeds();
          return;
        case 'reset-target':
          resetTarget();
          return;
        case 'workspace-send':
          sendWorkspaceMessage();
          return;
        case 'toggle-workspace-sidebar':
          toggleWorkspaceSidebar();
          return;
        case 'close-workspace-sidebar':
          closeWorkspaceSidebar();
          return;
        default:
          return;
      }
    }

    const filterButton = target.closest('[data-filter]');
    if (filterButton) {
      state.filter = filterButton.getAttribute('data-filter') || 'all';
      renderCanvas();
      return;
    }

    const card = target.closest('[data-task]');
    if (card) {
      openTask(card.getAttribute('data-task') || '');
      return;
    }

    const sidebarTask = target.closest('[data-workspace-task]');
    if (sidebarTask) {
      selectWorkspaceTask(sidebarTask.getAttribute('data-workspace-task') || '');
      return;
    }

    const workspaceTab = target.closest('[data-workspace-tab]');
    if (workspaceTab) {
      setWorkspaceTab(workspaceTab.getAttribute('data-workspace-tab') || 'activity');
      return;
    }

    if (target === drawerBackdrop) {
      closeDrawer();
    }
  }

  function onChange(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.matches('[data-project-filter]')) {
      state.projectFilter = target.value || 'all';
      renderCanvas();
    }
  }

  function onInput(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.id === 'global-search') {
      state.search = target.value || '';
      renderCanvas();
      return;
    }
    if (target.id === 'canvas-input') {
      autoResize(target);
      return;
    }
    if (target.matches('[data-workspace-input]')) {
      state.workspaceDraft = target.value || '';
      autoResize(target);
    }
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      if (!drawerBackdrop.hidden) {
        closeDrawer();
        return;
      }
      if (state.sidebarOpen) {
        closeWorkspaceSidebar();
        return;
      }
      if (event.target === searchInput && state.search) {
        state.search = '';
        if (searchInput) searchInput.value = '';
        renderCanvas();
      }
      return;
    }

    if (!drawerBackdrop.hidden && event.key === 'Tab') {
      trapFocus(event);
      return;
    }

    const modifier = event.metaKey || event.ctrlKey;
    if (modifier && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      focusSearch();
      return;
    }

    const target = event.target;
    if (!(target instanceof Element)) return;
    if (
      target.id === 'canvas-input' &&
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.isComposing
    ) {
      event.preventDefault();
      createFromComposer(event.altKey ? 'draft' : 'run');
      return;
    }
    if (
      target.matches('[data-workspace-input]') &&
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.isComposing
    ) {
      event.preventDefault();
      sendWorkspaceMessage();
    }
  }

  function fillProjectSelects() {
    if (projectFilter) {
      for (const project of PROJECTS) {
        const option = document.createElement('option');
        option.value = project.id;
        option.textContent = project.name;
        projectFilter.append(option);
      }
      projectFilter.value = 'all';
    }
    if (composerProject) {
      for (const project of PROJECTS) {
        const option = document.createElement('option');
        option.value = project.id;
        option.textContent = project.name;
        composerProject.append(option);
      }
      composerProject.value = 'acme';
    }
  }

  function init() {
    if (window.__openAworkCanvasDemo) return;
    fillProjectSelects();
    const form = $('#canvas-composer-form');
    if (form) {
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        createFromComposer('run');
      });
    }
    document.addEventListener('click', onClick);
    document.addEventListener('change', onChange);
    document.addEventListener('input', onInput);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('popstate', syncFromLocation);
    window.addEventListener('hashchange', syncFromLocation);
    if (window.location.hash) {
      syncFromLocation();
    } else {
      renderAll();
    }
    window.__openAworkCanvasDemo = {
      openTask,
      navigate,
      getState: () => ({ ...state }),
      getTasks: () =>
        tasks.map((task) => ({
          id: task.id,
          title: task.title,
          status: task.status,
          needs: Boolean(task.needs),
          projectId: task.projectId,
        })),
    };
  }

  init();
})();
