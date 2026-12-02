/**
 * 编排可视化 demo — 三个方案共用的同一份数据。
 *
 * 数据按**真实会话规模**构造（不是 3 个节点的玩具图）：
 *   - 6 个计划任务（对应 chat-stream-state 的 `task_update` → planTasks）
 *   - 19 个工具调用 / 子代理（对应 `tool_call` / `tool_result` / subagent 派发）
 *   - 2 组并行（t1 的 3 个 read、子代理内的 grep+read）
 *   - 1 个曾等待审批（paused）、1 个失败（failed）
 *
 * ## 与现状的两处关键差异（这正是要讨论的点）
 *
 * 1. **父子关系是真实的**：现状 `chat-stream-state.ts` 把所有工具都接成
 *    `ORCHESTRATOR_ID -> toolCallId`（星形），丢掉了「这个工具属于哪个计划任务」。
 *    这里按 task → tool 建边，所以方案 B 的 DAG 才有意义。
 * 2. **工具带耗时与产出摘要**：现状 `DAGNodeInfo` 只有 `{id, label, type, status}`，
 *    没有 start/end/detail/result —— 节点信息太少是用户点出的痛点之一。
 *
 * 时间单位统一为**秒**（渲染时再换算），`t=0` 是用户发出请求的时刻。
 */

/** 计划任务（背景带）。`agent` 标明由谁执行。 */
const TASKS = [
  { id: 't1', label: '读取现有实现', status: 'completed', start: 2.0, end: 8.6, agent: 'orch' },
  {
    id: 't2',
    label: '改造 auth store',
    status: 'completed',
    start: 8.8,
    end: 15.8,
    agent: 'orch',
    // 会话已结束：任务是「已完成」，只是过程里等过审批。
    // 不要把「曾阻塞」写成「仍在等待」——那是两种不同的状态（见 n6）。
    note: '中途等待审批 2.3s',
  },
  { id: 't3', label: '改造登录页', status: 'completed', start: 15.9, end: 19.0, agent: 'orch' },
  {
    id: 't4',
    label: '跑测试验证',
    status: 'failed',
    start: 19.1,
    end: 42.4,
    agent: 'orch',
    note: '首轮失败，派子代理定位',
  },
  { id: 't5', label: '修复回归', status: 'completed', start: 42.5, end: 48.2, agent: 'orch' },
  { id: 't6', label: '写变更说明', status: 'completed', start: 48.3, end: 55.2, agent: 'orch' },
];

/**
 * 执行主体（泳道）。工具归属到**发起它的执行者**。
 * `row` 是泳道内的子行 —— 同一时刻并行时上下错开，避免条叠条。
 */
const LANES = [
  { id: 'orch', label: '当前对话', kind: 'orchestrator', sub: 'orchestrator · 1 轮' },
  { id: 'sub1', label: '子代理 · 依赖审计', kind: 'subagent', sub: 'subagent · 由 t4 派发' },
];

/** 工具 / 子代理节点。`taskId` 指向所属计划任务。 */
const NODES = [
  // ── t1 读取现有实现（3 个 read 并行 + 1 个 grep）────────────────────
  {
    id: 'n1',
    seq: 1,
    taskId: 't1',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'read',
    label: 'auth.ts',
    detail: 'apps/web/src/stores/auth.ts',
    result: '214 行 · 导出 useAuthStore',
    status: 'completed',
    start: 2.2,
    end: 3.6,
  },
  {
    id: 'n2',
    seq: 2,
    taskId: 't1',
    lane: 'orch',
    row: 1,
    kind: 'tool',
    tool: 'read',
    label: 'LoginPage.tsx',
    detail: 'apps/web/src/pages/LoginPage.tsx',
    result: '96 行 · 表单 + 提交逻辑',
    status: 'completed',
    start: 2.3,
    end: 4.0,
  },
  {
    id: 'n3',
    seq: 3,
    taskId: 't1',
    lane: 'orch',
    row: 2,
    kind: 'tool',
    tool: 'read',
    label: 'auth-store.ts',
    detail: 'apps/web/src/stores/auth-store.ts',
    result: '88 行 · 持久化配置',
    status: 'completed',
    start: 2.4,
    end: 3.2,
  },
  {
    id: 'n4',
    seq: 4,
    taskId: 't1',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'grep',
    label: 'useAuthStore',
    detail: 'grep "useAuthStore" --include=*.tsx',
    result: '17 处引用 · 8 个文件',
    status: 'completed',
    start: 4.4,
    end: 8.2,
  },

  // ── t2 改造 auth store（含 1 次等待审批）───────────────────────────
  {
    id: 'n5',
    seq: 5,
    taskId: 't2',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'edit',
    label: 'auth.ts',
    detail: 'hash-edit · 3 处替换',
    result: '已替换 3 处 · 新增 12 行',
    status: 'completed',
    start: 9.0,
    end: 10.4,
  },
  {
    id: 'n6',
    seq: 6,
    taskId: 't2',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'write',
    label: 'auth-store.ts',
    detail: 'write · 新建持久化层',
    result: '已获批准并写入 64 行',
    // 状态必须是 completed：这段会话已经跑完，`end=13s < 总时长 60s`。
    // 写成 paused 会出现「已结束却仍在等待审批」的语义矛盾；
    // 「曾阻塞」由 blockedSec 单独表达，不靠 status。
    status: 'completed',
    blockedSec: 2.3,
    start: 10.7,
    end: 13.0,
    note: '曾等待审批 2.3s',
  },
  {
    id: 'n7',
    seq: 7,
    taskId: 't2',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'edit',
    label: 'auth.ts（续）',
    detail: 'hash-edit · 批准后继续',
    result: '已替换 2 处',
    status: 'completed',
    start: 13.2,
    end: 15.6,
  },

  // ── t3 改造登录页 ──────────────────────────────────────────────────
  {
    id: 'n8',
    seq: 8,
    taskId: 't3',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'edit',
    label: 'LoginPage.tsx',
    detail: 'hash-edit · 接入新 store',
    result: '已替换 4 处',
    status: 'completed',
    start: 16.0,
    end: 18.8,
  },

  // ── t4 跑测试验证（首轮失败 → 派子代理）───────────────────────────
  {
    id: 'n9',
    seq: 9,
    taskId: 't4',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'bash',
    label: 'bun test auth',
    detail: 'bun test --filter auth',
    result: '3 passed · 2 failed（循环依赖）',
    status: 'failed',
    start: 19.3,
    end: 26.4,
  },
  {
    id: 'n10',
    seq: 10,
    taskId: 't4',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'read',
    label: 'test-output.log',
    detail: '读失败堆栈',
    result: '定位到 Circular dependency',
    status: 'completed',
    start: 26.7,
    end: 27.5,
  },
  {
    id: 'n11',
    seq: 11,
    taskId: 't4',
    lane: 'orch',
    row: 0,
    kind: 'subagent',
    tool: 'subagent',
    label: '依赖审计',
    detail: 'subagent · 排查循环依赖来源',
    result: '5 次工具调用 · 找到 2 处环',
    status: 'completed',
    start: 27.8,
    end: 42.0,
  },

  // ── 子代理内部（泳道 sub1，grep + read 并行）───────────────────────
  {
    id: 's1',
    seq: 12,
    taskId: 't4',
    lane: 'sub1',
    row: 0,
    kind: 'tool',
    tool: 'grep',
    label: 'useAuth 引用',
    detail: 'grep "useAuth" --include=*.ts',
    result: '9 处 · 3 个文件',
    status: 'completed',
    start: 28.2,
    end: 31.0,
  },
  {
    id: 's2',
    seq: 13,
    taskId: 't4',
    lane: 'sub1',
    row: 1,
    kind: 'tool',
    tool: 'read',
    label: 'useAuth.ts',
    detail: 'apps/web/src/hooks/useAuth.ts',
    result: '62 行 · 引用 auth-store',
    status: 'completed',
    start: 28.3,
    end: 30.5,
  },
  {
    id: 's3',
    seq: 14,
    taskId: 't4',
    lane: 'sub1',
    row: 0,
    kind: 'tool',
    tool: 'grep',
    label: 'AuthProvider',
    detail: 'grep "AuthProvider"',
    result: '4 处 · 2 个文件',
    status: 'completed',
    start: 31.5,
    end: 34.2,
  },
  {
    id: 's4',
    seq: 15,
    taskId: 't4',
    lane: 'sub1',
    row: 0,
    kind: 'tool',
    tool: 'read',
    label: 'AuthProvider.tsx',
    detail: 'apps/web/src/providers/AuthProvider.tsx',
    result: '48 行 · 反向引用 auth.ts',
    status: 'completed',
    start: 34.5,
    end: 36.8,
  },
  {
    id: 's5',
    seq: 16,
    taskId: 't4',
    lane: 'sub1',
    row: 0,
    kind: 'tool',
    tool: 'bash',
    label: 'rg --count',
    detail: '统计环上文件数',
    result: '确认 2 处循环依赖',
    status: 'completed',
    start: 37.0,
    end: 41.2,
  },

  // ── t5 修复回归 ────────────────────────────────────────────────────
  {
    id: 'n12',
    seq: 17,
    taskId: 't5',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'edit',
    label: 'useAuth.ts',
    detail: 'hash-edit · 改为按需导入',
    result: '已替换 2 处 · 断开环',
    status: 'completed',
    start: 42.6,
    end: 45.0,
  },
  {
    id: 'n13',
    seq: 18,
    taskId: 't5',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'bash',
    label: 'bun test auth',
    detail: 'bun test --filter auth',
    result: '5 passed · 0 failed',
    status: 'completed',
    start: 45.3,
    end: 47.9,
  },

  // ── t6 写变更说明 ──────────────────────────────────────────────────
  {
    id: 'n14',
    seq: 19,
    taskId: 't6',
    lane: 'orch',
    row: 0,
    kind: 'tool',
    tool: 'write',
    label: 'auth-refactor.md',
    detail: 'docs/auth-refactor.md',
    result: '已写入 42 行',
    status: 'completed',
    start: 48.5,
    end: 54.2,
  },
];

/** 依赖边（真实父子关系：orchestrator → task → tool）。 */
const EDGES = [
  ...TASKS.map((t) => ({ source: 'orch', target: t.id, label: '计划' })),
  ...NODES.filter((n) => n.lane === 'orch').map((n) => ({
    source: n.taskId,
    target: n.id,
    label: '调用',
  })),
  { source: 'n11', target: 's1', label: '派发' },
  { source: 'n11', target: 's2', label: '派发' },
  { source: 'n11', target: 's3', label: '派发' },
  { source: 'n11', target: 's4', label: '派发' },
  { source: 'n11', target: 's5', label: '派发' },
];

export const ORCH_DATA = {
  sessionTitle: '重构登录模块',
  /** 会话总时长（秒）。 */
  duration: 60,
  tasks: TASKS,
  lanes: LANES,
  nodes: NODES,
  edges: EDGES,
  /**
   * 历史阻塞点：会话已结束，但这两处曾经需要人工介入或出错。
   * 不表示「此刻仍在等待」——那由节点的 `status` 表达。
   */
  blockers: ['n6', 'n9'],
  summary: {
    taskCount: TASKS.length,
    /** 18 个 tool 节点（n11 是 subagent，不算工具）。 */
    toolCount: NODES.filter((n) => n.kind === 'tool').length,
    subagentCount: NODES.filter((n) => n.kind === 'subagent').length,
    nodeCount: NODES.length,
    failedCount: NODES.filter((n) => n.status === 'failed').length,
    /** 曾等待审批的节点数（靠 `blockedSec` 判定，不看 status）。 */
    blockedCount: NODES.filter((n) => typeof n.blockedSec === 'number').length,
    /**
     * 并行组数（人工标注，用于文案）。
     * 刻意**不提供**「并行节省 X 秒」这类指标：节点耗时不包含模型思考间隙
     * （去重后节点总计 49.4s，而会话总长 60s），任何「串行 − 实际」的写法
     * 都算不准，写出来只会是编的。
     */
    parallelGroups: 2,
  },
};

/* ── 渲染辅助（三个方案共用，避免各写一份口径）─────────────────────── */

export const STATUS_META = {
  completed: { label: '完成', color: 'var(--success)', tone: 'success' },
  running: { label: '执行中', color: 'var(--accent)', tone: 'accent' },
  paused: { label: '等待审批', color: 'var(--warning)', tone: 'warning' },
  failed: { label: '失败', color: 'var(--danger)', tone: 'danger' },
  pending: { label: '未开始', color: 'var(--fg-subtle)', tone: 'muted' },
  skipped: { label: '已跳过', color: 'var(--fg-subtle)', tone: 'muted' },
};
export const TOOL_META = {
  read: { icon: '◧', tone: 'accent' },
  grep: { icon: '⌕', tone: 'aux' },
  glob: { icon: '⌗', tone: 'aux' },
  edit: { icon: '✎', tone: 'contrast' },
  write: { icon: '＋', tone: 'contrast' },
  bash: { icon: '▸', tone: 'success' },
  subagent: { icon: '❖', tone: 'aux' },
};

/** 秒 → 可读耗时。 */
export function formatDur(seconds) {
  if (seconds < 1) return `${Math.round(seconds * 1000)}ms`;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m${Math.round(seconds % 60)}s`;
}

export function formatClock(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
