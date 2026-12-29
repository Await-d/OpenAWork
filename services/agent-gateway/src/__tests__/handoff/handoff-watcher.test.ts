/**
 * 260515-team-phase-b · T-04 / T-06 单元测试
 *
 * 覆盖 Watcher tickOnce / recoveryTick + heartbeat 联动。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as HandoffStoreModule from '../../handoff/store/handoff-store.js';
import type * as HeartbeatModule from '../../handoff/bus/heartbeat.js';
import type * as WatcherModule from '../../handoff/runner/watcher.js';
import type * as TeamEventsBusModule from '../../handoff/bus/team-events-bus.js';
import type * as TeamSessionCreateModule from '../../handoff/bus/team-session-create.js';
import {
  InProcessScheduler,
  __resetBackgroundTaskSchedulerForTesting,
} from '../../handoff/runner/scheduler.js';

vi.mock('../../provider/auxiliary-llm-config.js', () => ({
  resolveAuxiliaryLlmConfig: async () => null,
  resolveAuxiliaryLlmConfigCandidates: async () => [],
}));

// Per-record dispatch resilience: make createTeamSession throw for ONE
// poisoned parent session so we can prove tickOnce isolates the bad handoff
// and still dispatches the rest of the queue. Every other parent delegates to
// the real implementation.
const POISON_FROM_SESSION_ID = 's-watcher-poison-from';
vi.mock('../../handoff/bus/team-session-create.js', async (importOriginal) => {
  const actual = await importOriginal<typeof TeamSessionCreateModule>();
  return {
    ...actual,
    createTeamSession: vi.fn((input: { teamParentSessionId?: string }) => {
      if (input.teamParentSessionId === POISON_FROM_SESSION_ID) {
        throw new Error('simulated child-session creation failure');
      }
      return actual.createTeamSession(input as Parameters<typeof actual.createTeamSession>[0]);
    }),
    findOrCreateTeamRoleSession: vi.fn((input: { teamParentSessionId?: string }) => {
      if (input.teamParentSessionId === POISON_FROM_SESSION_ID) {
        throw new Error('simulated child-session creation failure');
      }
      return actual.findOrCreateTeamRoleSession(
        input as Parameters<typeof actual.findOrCreateTeamRoleSession>[0],
      );
    }),
  };
});

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let store: typeof HandoffStoreModule;
let heartbeat: typeof HeartbeatModule;
let watcherModule: typeof WatcherModule;
let teamEventsBus: typeof TeamEventsBusModule;

const USER_ID = 'u-watcher';
const FROM_SESSION_ID = 's-watcher-from';

function seedUser(id: string, email: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    email,
  ]);
}

function seedSession(sessionId: string, userId: string): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json)
     VALUES (?, ?, 'demo', '{}')`,
    [sessionId, userId],
  );
}

function buildValidSpec(title = '订单功能'): string {
  return `# 功能规格：${title}

## 用户场景与验收（必填）

### 用户故事 1 — 创建订单（优先级：P1）

用户可以提交订单。

**为什么是这个优先级**：核心主路径。

**独立可测**：调用接口并查看结果。

**验收场景**：

1. **给定** 已选择菜品，**当** 提交订单，**则** 返回订单详情

---

### 边界情况

- 当网络失败时展示错误
- 当参数缺失时拒绝提交

## 验收场景覆盖矩阵（必填）

| 用户故事 | 场景编号 | 场景摘要 | 对应需求 | 预期验证方式 | 预期证据 |
|----------|----------|----------|----------|--------------|----------|
| US1 | AC-1 | 提交订单成功 | FR-001 | API | 响应 |

## 需求（必填）

### 功能需求

- **FR-001**：系统必须创建订单

## 成功标准（必填）

- **SC-001**：用户可成功提交订单
`;
}

function buildValidPlan(extraLines = ''): string {
  return `# 实施计划：订单功能

## 任务概览

测试任务概览

## 现状分析

测试现状

## 方案设计

测试方案

## 技术上下文

TypeScript

## 宪法对齐检查

| 宪法条目 | 本计划是否符合 | 备注 |
|----------|---------------|------|
| 通过 repository/store 访问数据 | ✅ | 通过 OrderRepository 持久化数据 |

## 项目结构

\`\`\`text
services/agent-gateway/src/routes/orders.ts
services/agent-gateway/src/modules/order-store.ts
\`\`\`

## 复杂度评估

| 维度 | 评估 |
|------|------|
| 原子步骤数 (atomic_steps) | 2 |
| 并行流 (parallel_streams) | 0 |
| 需要持久化计划 (persistence_needed) | 否 |
| 需要独立运行时 (runtime_needed) | 否 |
| 执行器能力 (executor_capabilities) | 测试样本串行执行 |
| 路由结论 (chosen_mode) | Lightweight |
| 路由依据 (routing_rationale) | 测试样本 |

| 维度 | 评估 |
|------|------|
| 影响文件数 | 2 |

## 实施计划

测试实施计划

## 验证策略

测试验证策略

## 非目标

- 测试非目标

## 风险与缓解

| 风险 | 缓解措施 |
|------|----------|
| 网络失败 | 添加错误提示 |

## 验收场景实施映射（必填）

| 场景编号 | 实现模块/文件 | 分层路径 | 验证方式 | 交付证据 |
|----------|---------------|----------|----------|----------|
| AC-1 | services/agent-gateway/src/routes/orders.ts | Page -> web-client -> Route -> Service -> Repository/Store -> DB | API | 响应 |

## 架构守卫（必填）

- 数据访问只能通过 OrderRepository 层，禁止直接 SQL。
${extraLines}`;
}

function buildValidTasks(lines: string[]): string {
  const enrichTaskLine = (line: string): string[] => {
    if (!/^\s*-\s*\[[ x]\]\s*T\d+/i.test(line)) {
      return [line];
    }
    const pathMatches = Array.from(line.matchAll(/\[([^\]\n]+)\]/g))
      .map((entry) => (entry[1] ?? '').trim())
      .filter(
        (value) => value.includes('/') || value.includes('\\') || /\.[A-Za-z0-9_-]+$/.test(value),
      );
    const uniquePaths = Array.from(new Set(pathMatches));
    const checklistLines =
      uniquePaths.length > 0
        ? uniquePaths.map((path) =>
            /\.test\.[A-Za-z0-9_-]+$/i.test(path) ? `- Test: \`${path}\`` : `- Modify: \`${path}\``,
          )
        : ['- Modify: `src/index.ts`'];
    return [
      line,
      '**文件**：',
      ...checklistLines,
      '**验收**：fixture 可检查条件',
      '**依赖**：无',
      '**验证**：fixture 命令通过',
    ];
  };

  return [
    '# 任务清单：订单功能',
    '',
    '## Phase 1: 基础设施（阻塞性前置）',
    '',
    ...lines.flatMap((line) => enrichTaskLine(line)),
    '',
    '**检查点**：用户故事 1 独立可用。',
    '',
  ].join('\n');
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../handoff/store/handoff-store.js');
  heartbeat = await import('../../handoff/bus/heartbeat.js');
  watcherModule = await import('../../handoff/runner/watcher.js');
  teamEventsBus = await import('../../handoff/bus/team-events-bus.js');
});

beforeEach(() => {
  teamEventsBus.__clearTeamEventsBusForTesting();
  dbModule.sqliteRun('DELETE FROM user_settings', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(USER_ID, 'watcher@example.com');
  seedSession(FROM_SESSION_ID, USER_ID);
  seedSession(POISON_FROM_SESSION_ID, USER_ID);
  __resetBackgroundTaskSchedulerForTesting();
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('HandoffWatcher.tickOnce', () => {
  it('执行层默认最多领取十六项，满额不阻挡规划层，终态后可继续领取', async () => {
    const scheduler = new InProcessScheduler();
    scheduler.pauseAll();
    const watcher = new watcherModule.HandoffWatcher({ scheduler });
    const jobs = Array.from({ length: 17 }, (_, index) =>
      store.createHandoff({
        userId: USER_ID,
        fromSessionId: FROM_SESSION_ID,
        fromRoleLayer: 'pm2',
        toRoleLayer: index % 2 === 0 ? 'executor' : 'reviewer',
      }),
    );
    await watcher.tickOnce();
    const records = jobs.map((job) => store.getHandoffById(job.id));
    const active = records.filter((record) => record?.state === 'running');
    const pending = records.find((record) => record?.state === 'pending');
    expect(active).toHaveLength(16);
    expect(pending?.toSessionId).toBeNull();

    const planner = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    await watcher.tickOnce();
    expect(store.getHandoffById(planner.id)?.state).toBe('running');
    expect(store.getHandoffById(pending!.id)?.state).toBe('pending');

    const completed = active[0]!;
    expect(
      store.completeHandoff({ handoffId: completed.id, claimToken: completed.claimToken! }),
    ).toBe(true);
    await watcher.tickOnce();
    expect(store.getHandoffById(pending!.id)?.state).toBe('running');
  });

  it('claim pending → 创建子 session → start handoff → 排队 task', async () => {
    const scheduler = new InProcessScheduler();
    let runnerCalled = 0;
    const watcher = new watcherModule.HandoffWatcher({
      taskRunner: async () => {
        runnerCalled += 1;
      },
      scheduler,
    });

    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: '测试' },
    });

    const result = await watcher.tickOnce();
    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(0);

    const after = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(after?.state).toBe('running');
    expect(after?.toSessionId).not.toBeNull();

    // 等 scheduler 异步完成
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(runnerCalled).toBe(1);

    const final = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(final?.state).toBe('completed');
  });

  it('PM1 规划完成后向 reception 主会话写进度消息', async () => {
    const { listSessionMessagesV2 } = await import('../../message/message-v2-adapter.js');
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async () => {},
    });
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: {
        sourceIntent: '补齐 OPEN-02',
        rewrittenIntent: '接线 localStorage',
        teamWorkspaceId: 'team-ws-1',
      },
    });

    await watcher.tickOnce();
    await vi.waitFor(() => {
      expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('completed');
      const ack = listSessionMessagesV2({ sessionId: FROM_SESSION_ID, userId: USER_ID }).find(
        (message) => message.clientRequestId === `handoff:${created.id}:auto-chain-pm2-reception`,
      );
      expect(ack).toBeTruthy();
      const text = (ack?.content ?? [])
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n');
      expect(text).toContain('已转交 PM2');
    });

    const next = dbModule.sqliteGet<{ payload_json: string }>(
      `SELECT payload_json FROM handoff_records WHERE idempotency_key = ? LIMIT 1`,
      [`auto-chain:pm1-pm2:${created.id}`],
    );
    expect(
      (JSON.parse(next?.payload_json ?? '{}') as { teamWorkspaceId?: unknown }).teamWorkspaceId,
    ).toBe('team-ws-1');
  });

  it('多个 pending 同 tick 内全部处理', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
    });
    for (let i = 0; i < 3; i += 1) {
      store.createHandoff({
        userId: USER_ID,
        fromSessionId: FROM_SESSION_ID,
        fromRoleLayer: 'reception',
        toRoleLayer: 'pm1',
      });
    }
    const result = await watcher.tickOnce();
    expect(result.claimed).toBe(3);
  });

  it('同一会话内相同 personaKey 的并行 handoff 会隔离到不同角色 session', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      taskRunner: async () => {},
      scheduler: new InProcessScheduler(),
    });
    const payload = {
      goal: '实现前端交互',
      assignedMember: {
        id: 'executor-frontend',
        displayName: '前端开发者',
        personaKey: 'executor:frontend',
        specialty: 'frontend',
      },
    };
    const first = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload,
    });
    const second = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload,
    });

    const result = await watcher.tickOnce();
    expect(result.claimed).toBe(2);

    const afterFirst = store.getHandoff({ userId: USER_ID, handoffId: first.id });
    const afterSecond = store.getHandoff({ userId: USER_ID, handoffId: second.id });
    expect(afterFirst?.toSessionId).toBeTruthy();
    expect(afterSecond?.toSessionId).toBeTruthy();
    expect(afterSecond?.toSessionId).not.toBe(afterFirst?.toSessionId);

    const roleSessions = dbModule.sqliteAll<{ id: string; metadata_json: string; title: string }>(
      `SELECT id, metadata_json, title
         FROM sessions
        WHERE user_id = ?
          AND role_layer = 'executor'
          AND json_extract(
            CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
            '$.teamRoleInstance.personaKey'
          ) = 'executor:frontend'`,
      [USER_ID],
    );
    expect(roleSessions).toHaveLength(2);
    expect(roleSessions.map((session) => session.id).sort()).toEqual(
      [afterFirst?.toSessionId, afterSecond?.toSessionId].sort(),
    );
    for (const roleSession of roleSessions) {
      expect(roleSession.title).toBe('前端开发者');
      expect(JSON.parse(roleSession.metadata_json) as Record<string, unknown>).toMatchObject({
        teamRoleInstance: {
          rootSessionId: FROM_SESSION_ID,
          roleLayer: 'executor',
          personaKey: 'executor:frontend',
          displayName: '前端开发者',
        },
      });
    }
  });

  it('失败 handoff 重试后不复用已失败的角色 session（新建角色 session）', async () => {
    const payload = {
      goal: '修复前端缺陷',
      assignedMember: {
        id: 'executor-frontend',
        displayName: '前端开发者',
        personaKey: 'executor:frontend',
        specialty: 'frontend',
      },
    };
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload,
    });

    const failingWatcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async () => {
        throw new Error('runner-fail');
      },
    });
    await failingWatcher.tickOnce();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const failed = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(failed?.state).toBe('failed');
    expect(failed?.toSessionId).toBeTruthy();
    const firstSessionId = failed?.toSessionId;

    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    const retriedPending = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(retriedPending?.state).toBe('pending');
    expect(retriedPending?.toSessionId).toBeNull();

    const retryWatcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async () => {},
    });
    await retryWatcher.tickOnce();

    const retriedRunning = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(retriedRunning?.state).toBe('running');
    expect(retriedRunning?.toSessionId).toBeTruthy();
    expect(retriedRunning?.toSessionId).not.toBe(firstSessionId);
  });

  it('单条 handoff 派发抛错时不中断整轮扫描，其余照常 claim', async () => {
    // Regression (§0.94/§0.98 class, team dispatch loop): tickOnce iterates
    // pending handoffs and, after claiming each, runs child-session creation
    // which can throw. Without a per-record guard one poison handoff aborted
    // the whole sweep and starved the rest of the queue. Here the poisoned
    // record (its createTeamSession throws) must be skipped while the two
    // healthy handoffs still get claimed + dispatched.
    const watcher = new watcherModule.HandoffWatcher({
      taskRunner: async () => {},
      scheduler: new InProcessScheduler(),
    });

    const poison = store.createHandoff({
      userId: USER_ID,
      fromSessionId: POISON_FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    const okA = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    const okB = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });

    // Must not reject despite the poison record throwing mid-dispatch.
    const result = await watcher.tickOnce();

    // Two healthy handoffs dispatched, the poison one skipped — sweep survived.
    expect(result.claimed).toBe(2);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    expect(store.getHandoff({ userId: USER_ID, handoffId: okA.id })?.state).toBe('running');
    expect(store.getHandoff({ userId: USER_ID, handoffId: okB.id })?.state).toBe('running');
    // The poison record was claimed but never reached 'running' (its dispatch
    // threw); the recovery tick re-pends it later.
    expect(store.getHandoff({ userId: USER_ID, handoffId: poison.id })?.state).not.toBe('running');
  });

  it('已被别处 claim 的会跳过（skipped 计数）', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
    });
    const a = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    // 抢先 claim
    store.claimHandoff({ handoffId: a.id, claimToken: 'external' });

    const result = await watcher.tickOnce();
    // pending 列表查询时已经不包含 a（因为 state='claimed'），所以 claimed=0/skipped=0
    expect(result.claimed).toBe(0);
  });

  it('paused 的 pending handoff 不会被 watcher claim', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
    });
    const paused = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    expect(store.pauseHandoff({ userId: USER_ID, handoffId: paused.id })).toBe(true);

    const result = await watcher.tickOnce();
    expect(result.claimed).toBe(0);

    const after = store.getHandoff({ userId: USER_ID, handoffId: paused.id });
    expect(after?.state).toBe('pending');
    expect(after?.paused).toBe(true);
  });

  it('有 dependencyHandoffIds 的 pending handoff 在依赖完成前不会被启动', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async () => {},
    });

    const dependency = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: { goal: '先执行的任务' },
    });
    const dependent = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: {
        goal: '依赖后执行的任务',
        dependencyHandoffIds: [dependency.id],
      },
    });

    const firstTick = await watcher.tickOnce();
    expect(firstTick.claimed).toBe(1);
    expect(firstTick.skipped).toBe(1);
    expect(store.getHandoff({ userId: USER_ID, handoffId: dependency.id })?.state).toBe('running');
    expect(store.getHandoff({ userId: USER_ID, handoffId: dependent.id })?.state).toBe('pending');

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const secondTick = await watcher.tickOnce();
    expect(secondTick.claimed).toBe(1);
    expect(store.getHandoff({ userId: USER_ID, handoffId: dependent.id })?.state).toBe('running');
  });

  it('前50项被依赖阻塞时，队尾就绪任务不会被饿死', async () => {
    // T-21：固定扫描最早 50 项时，50 项依赖等待会把第 51 项就绪任务永久遮住。
    const scheduler = new InProcessScheduler();
    scheduler.pauseAll();
    const watcher = new watcherModule.HandoffWatcher({
      scheduler,
      taskRunner: async () => {},
    });

    // created_at 只有秒级精度，同秒记录按 id 排序会让「队尾」不确定；
    // 这里显式指定递增时间戳，让扫描顺序可复现。
    let seconds = 0;
    const stamp = (id: string): void => {
      seconds += 1;
      const created = `2026-01-01 00:00:${String(seconds).padStart(2, '0')}`;
      dbModule.sqliteRun(`UPDATE handoff_records SET created_at = ? WHERE id = ?`, [created, id]);
    };

    const dependency = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: { goal: '永不结束的依赖' },
    });
    stamp(dependency.id);
    for (let i = 0; i < 50; i += 1) {
      const blocked = store.createHandoff({
        userId: USER_ID,
        fromSessionId: FROM_SESSION_ID,
        fromRoleLayer: 'reception',
        toRoleLayer: 'pm1',
        payload: { goal: `被依赖阻塞-${i}`, dependencyHandoffIds: [dependency.id] },
      });
      stamp(blocked.id);
    }
    const ready = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { goal: '队尾就绪任务' },
    });
    stamp(ready.id);

    await watcher.tickOnce();
    expect(store.getHandoff({ userId: USER_ID, handoffId: ready.id })?.state).toBe('pending');

    // 第二轮必须继续向队尾推进，而不是永远重复扫描同一批被阻塞项。
    await watcher.tickOnce();
    expect(store.getHandoff({ userId: USER_ID, handoffId: ready.id })?.state).toBe('running');
  });

  it('依赖失败时，后继 pending handoff 会直接收敛为 failed', async () => {
    const scheduler = new InProcessScheduler();
    let runCount = 0;
    const watcher = new watcherModule.HandoffWatcher({
      scheduler,
      taskRunner: async ({ handoff }) => {
        runCount += 1;
        if (handoff.id === 'force-fail-me') {
          throw new Error('upstream-runner-fail');
        }
      },
    });

    const dependency = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: { goal: '先执行的任务' },
    });
    dbModule.sqliteRun(`UPDATE handoff_records SET id = 'force-fail-me' WHERE id = ?`, [
      dependency.id,
    ]);
    const failedDependencyId = 'force-fail-me';
    const dependent = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: {
        goal: '依赖后执行的任务',
        dependencyHandoffIds: [failedDependencyId],
      },
    });

    await watcher.tickOnce();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(runCount).toBe(1);
    expect(store.getHandoff({ userId: USER_ID, handoffId: failedDependencyId })?.state).toBe(
      'failed',
    );
    expect(store.getHandoff({ userId: USER_ID, handoffId: dependent.id })?.state).toBe('pending');

    const secondTick = await watcher.tickOnce();
    expect(secondTick.claimed).toBe(0);
    const after = store.getHandoff({ userId: USER_ID, handoffId: dependent.id });
    expect(after?.state).toBe('failed');
    expect(after?.failureReason).toContain('blocked-by-dependency');
  });

  it('runner 抛错时 handoff 进入 failed', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async () => {
        throw new Error('runner-fail');
      },
    });
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    await watcher.tickOnce();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const final = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('runner-fail');
  });

  it('规划失败即使已有历史产物也不降级派发，根会话退出等待', async () => {
    const { PlanningFailure } = await import('../../handoff/capability/planning-failure.js');
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async ({ toSessionId }) => {
        dbModule.sqliteRun(
          `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
           VALUES ('stale-spec', ?, ?, 'markdown', 'spec', '旧规划', 1, 'spec')`,
          [toSessionId, USER_ID],
        );
        throw new PlanningFailure('规划无进展');
      },
    });
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    await watcher.tickOnce();
    await vi.waitFor(() => {
      expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('failed');
      expect(
        dbModule.sqliteGet<{ substate: string }>('SELECT substate FROM sessions WHERE id = ?', [
          FROM_SESSION_ID,
        ])?.substate,
      ).toBe('idle');
    });
    expect(
      dbModule.sqliteGet<{ count: number }>(
        "SELECT COUNT(*) AS count FROM handoff_records WHERE to_role_layer = 'pm2'",
        [],
      )?.count,
    ).toBe(0);
  });

  it('可恢复的 PM1 规划失败在根会话提示一键重试，不宣称已停止自动重试', async () => {
    const { PlanningFailure } = await import('../../handoff/capability/planning-failure.js');
    const { listSessionMessagesV2 } = await import('../../message/message-v2-adapter.js');
    const retryableFromSessionId = 's-watcher-retryable-from';
    seedSession(retryableFromSessionId, USER_ID);
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async () => {
        throw new PlanningFailure('项目调查返回无效 JSON：(空响应)', 'recoverable');
      },
    });
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: retryableFromSessionId,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    await watcher.tickOnce();

    const readReceptionText = (): string =>
      listSessionMessagesV2({ sessionId: retryableFromSessionId, userId: USER_ID })
        .flatMap((message) => message.content)
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n');

    await vi.waitFor(() => {
      expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('failed');
      const text = readReceptionText();
      expect(text).toContain('一键重试');
      expect(text).not.toContain('已停止自动重试');
    });
  });

  it('pm2 handoff 在 dispatch 后保持 running，等待后续 review 收口', async () => {
    const { createPm2Runner } = await import('../../handoff/runner/pm2-runner.js');
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: createPm2Runner(),
    });

    seedSession('s-pm2-parent', USER_ID);
    dbModule.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
       VALUES ('spec-pm2-watcher', 's-pm2-parent', ?, 'markdown', 'spec', ?, 1, 'spec')`,
      [USER_ID, buildValidSpec('Watcher PM2 派发')],
    );
    dbModule.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
       VALUES ('plan-pm2-watcher', 's-pm2-parent', ?, 'markdown', 'plan', ?, 1, 'plan')`,
      [USER_ID, buildValidPlan()],
    );
    dbModule.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
       VALUES ('tasks-pm2-watcher', 's-pm2-parent', ?, 'markdown', 'tasks', ?, 1, 'tasks')`,
      [
        USER_ID,
        buildValidTasks([
          '- [ ] T001 [US1] [KIND:build] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 实现订单接口 - 返回订单详情',
          '- [ ] T002 [US1] [P] [KIND:review] [SURFACE:backend] [services/agent-gateway/src/__tests__/orders.test.ts] 评审订单接口 - 输出审查意见',
        ]),
      ],
    );
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-pm2-parent',
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        resultJson: {
          specArtifactId: 'spec-pm2-watcher',
          planArtifactId: 'plan-pm2-watcher',
          tasksArtifactId: 'tasks-pm2-watcher',
        },
      },
    });

    await watcher.tickOnce();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const after = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(after?.state).toBe('running');
    const downstream = dbModule.sqliteGet<{ c: number }>(
      `SELECT COUNT(*) AS c
         FROM handoff_records
        WHERE from_session_id = ? AND to_role_layer IN ('executor', 'reviewer')`,
      [after?.toSessionId],
    );
    expect((downstream?.c ?? 0) > 0).toBe(true);
  });

  it('running 的 pm2 在 qualityReviewPending 且子任务已完成时，可直接收口 review', async () => {
    const reconciler = await import('../../handoff/runner/pm2-quality-review-reconciler.js');
    seedSession('s-pm2-review-parent', USER_ID);
    seedSession('s-pm2-review', USER_ID);
    seedSession('s-child-review-1', USER_ID);
    seedSession('s-child-review-2', USER_ID);

    const pm2 = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-pm2-review-parent',
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    store.claimHandoff({ handoffId: pm2.id, claimToken: 'tok-pm2-review' });
    store.startHandoff({
      handoffId: pm2.id,
      claimToken: 'tok-pm2-review',
      toSessionId: 's-pm2-review',
    });

    const childA = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-pm2-review',
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: childA.id, claimToken: 'tok-child-a' });
    store.startHandoff({
      handoffId: childA.id,
      claimToken: 'tok-child-a',
      toSessionId: 's-child-review-1',
    });
    dbModule.sqliteRun('UPDATE handoff_records SET result_json = ? WHERE id = ?', [
      JSON.stringify({
        summary: '执行检查完成',
        checklist: [
          {
            id: 'check',
            status: 'pass',
            evidence: '执行检查',
            verificationRefs: [{ terminalId: 'watcher-check', command: 'bun test' }],
          },
        ],
      }),
      childA.id,
    ]);
    dbModule.sqliteRun(
      `INSERT INTO session_terminals (terminal_id, session_id, user_id, client_request_id, tool_name, kind, command, cwd, status, exit_code, started_at_ms, ended_at_ms, last_activity_ms) VALUES ('watcher-check', 's-child-review-1', ?, ?, 'bash', 'foreground', 'bun test', '/workspace', 'exited', 0, 1, 2, 2)`,
      [USER_ID, `handoff:${childA.id}`],
    );
    store.completeHandoff({ handoffId: childA.id, claimToken: 'tok-child-a' });

    const childB = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-pm2-review',
      fromRoleLayer: 'pm2',
      toRoleLayer: 'reviewer',
    });
    store.claimHandoff({ handoffId: childB.id, claimToken: 'tok-child-b' });
    store.startHandoff({
      handoffId: childB.id,
      claimToken: 'tok-child-b',
      toSessionId: 's-child-review-2',
    });
    store.completeHandoff({ handoffId: childB.id, claimToken: 'tok-child-b' });

    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET result_json = ?
        WHERE id = ?`,
      [
        JSON.stringify({
          dispatchedHandoffIds: [childA.id, childB.id],
          qualityReviewPending: true,
        }),
        pm2.id,
      ],
    );

    const result = await reconciler.reconcilePm2QualityReview({
      pm2HandoffId: pm2.id,
      userId: USER_ID,
    });
    expect(result.status).toBe('completed');

    const after = store.getHandoff({ userId: USER_ID, handoffId: pm2.id });
    expect(after?.state).toBe('completed');
  });

  it('running 的 pm2 在 qualityReviewPending 且子任务有失败时，会回到 reclaimed 并等待重试', async () => {
    const reconciler = await import('../../handoff/runner/pm2-quality-review-reconciler.js');
    seedSession('s-pm2-review-parent-2', USER_ID);
    seedSession('s-pm2-review-2', USER_ID);
    seedSession('s-child-review-fail', USER_ID);

    const pm2 = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-pm2-review-parent-2',
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    store.claimHandoff({ handoffId: pm2.id, claimToken: 'tok-pm2-review-2' });
    store.startHandoff({
      handoffId: pm2.id,
      claimToken: 'tok-pm2-review-2',
      toSessionId: 's-pm2-review-2',
    });

    const child = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-pm2-review-2',
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: child.id, claimToken: 'tok-child-fail' });
    store.startHandoff({
      handoffId: child.id,
      claimToken: 'tok-child-fail',
      toSessionId: 's-child-review-fail',
    });
    store.failHandoff({
      handoffId: child.id,
      claimToken: 'tok-child-fail',
      reason: 'runner-fail',
    });

    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET result_json = ?
        WHERE id = ?`,
      [
        JSON.stringify({
          dispatchedHandoffIds: [child.id],
          qualityReviewPending: true,
        }),
        pm2.id,
      ],
    );

    const result = await reconciler.reconcilePm2QualityReview({
      pm2HandoffId: pm2.id,
      userId: USER_ID,
    });
    expect(result.status).toBe('reclaimed');

    const after = store.getHandoff({ userId: USER_ID, handoffId: pm2.id });
    expect(after?.state).toBe('pending');
    expect(after?.failureReason).toBeNull();
    expect(after?.retryCount).toBe(1);
    expect(after?.toSessionId).toBeNull();
  });

  // 权限档位继承守卫：父会话未表达档位时不得凭空写入 permissionMode:'ask'
  // （否则 Object.keys(inherited).length > 0 恒为真，且违背 metadata 模块「不凭空写 ask」的约定）。
  it('子会话仅在父会话表达过档位时继承 permissionMode，并继承 PTC 关闭态', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      taskRunner: async () => {},
      scheduler: new InProcessScheduler(),
    });

    const seedParentWithMetadata = (sessionId: string, metadata: Record<string, unknown>): void => {
      dbModule.sqliteRun(
        `INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'demo', ?)`,
        [sessionId, USER_ID, JSON.stringify(metadata)],
      );
    };
    const readChildMetadata = (handoffId: string): Record<string, unknown> => {
      const handoff = store.getHandoff({ userId: USER_ID, handoffId });
      expect(handoff?.toSessionId).toBeTruthy();
      const row = dbModule.sqliteGet<{ metadata_json: string }>(
        'SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1',
        [handoff?.toSessionId],
      );
      return JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>;
    };

    // ① 父会话从未表达档位 → 子会话保持缺席
    seedParentWithMetadata('s-watcher-inherit-absent', {});
    const absent = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-watcher-inherit-absent',
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: '继承档位回归' },
    });
    await watcher.tickOnce();
    const absentMetadata = readChildMetadata(absent.id);
    expect('permissionMode' in absentMetadata).toBe(false);
    expect('yoloMode' in absentMetadata).toBe(false);

    // ② 父会话显式 auto-edit → 子会话继承规范键，且不被降级为 ask
    seedParentWithMetadata('s-watcher-inherit-auto-edit', {
      permissionMode: 'auto-edit',
    });
    const autoEdit = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-watcher-inherit-auto-edit',
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: '继承档位回归' },
    });
    await watcher.tickOnce();
    expect(readChildMetadata(autoEdit.id)['permissionMode']).toBe('auto-edit');

    // ③ 父会话只有历史布尔 yoloMode:true → 子会话补齐规范键与布尔投影
    seedParentWithMetadata('s-watcher-inherit-yolo', { yoloMode: true });
    const yolo = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-watcher-inherit-yolo',
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: '继承档位回归' },
    });
    await watcher.tickOnce();
    const yoloMetadata = readChildMetadata(yolo.id);
    expect(yoloMetadata['permissionMode']).toBe('yolo');
    expect(yoloMetadata['yoloMode']).toBe(true);

    // ④ 会话级 PTC 开关（`run_code` 工具面控制）同构：父会话关闭才继承「关闭」，
    //    父会话未表达时不写 `false` 脏键（该键存禁用、缺席 = 可用）。
    expect('runCodeDisabled' in absentMetadata).toBe(false);

    seedParentWithMetadata('s-watcher-inherit-ptc-off', { runCodeDisabled: true });
    const ptcOff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-watcher-inherit-ptc-off',
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: '继承 PTC 关闭态回归' },
    });
    await watcher.tickOnce();
    expect(readChildMetadata(ptcOff.id)['runCodeDisabled']).toBe(true);

    // ⑤ SSH 绑定随 workingDirectory 一起继承，避免子会话把远端路径误判成本机工作区
    seedParentWithMetadata('s-watcher-inherit-ssh', {
      workingDirectory: '/remote/app',
      sshConnectionId: 'ssh-conn-inherit',
    });
    const sshChild = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-watcher-inherit-ssh',
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: '继承 SSH 绑定回归' },
    });
    await watcher.tickOnce();
    const sshChildMetadata = readChildMetadata(sshChild.id);
    expect(sshChildMetadata['workingDirectory']).toBe('/remote/app');
    expect(sshChildMetadata['sshConnectionId']).toBe('ssh-conn-inherit');
  });
});

describe('HandoffWatcher.recoveryTick', () => {
  it('心跳超时的 running 退回 pending（retry+1）', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      // 用极短的 stale 阈值 + maxRetry 让测试可控
      heartbeatStaleAfterMs: 1,
      maxRetry: 5,
    });
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    // 手动创建 to session，模拟 watcher 之前的工作
    seedSession('to-session-recovery', USER_ID);
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: 'to-session-recovery',
    });
    // 不写 heartbeat → 视为超时

    // 等够 stale 阈值
    await new Promise((r) => setTimeout(r, 5));

    const result = await watcher.recoveryTick();
    expect(result.recovered).toBe(1);
    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('pending');
    expect(re?.retryCount).toBe(1);
  });

  it('回收后重新 claim 沿用上次已绑定的子会话，保留阶段产物', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      heartbeatStaleAfterMs: 1,
      maxRetry: 5,
      taskRunner: async () => {},
    });
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: { goal: '恢复后沿用会话' },
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok-keep-session' });
    seedSession('to-session-recovery-keep', USER_ID);
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok-keep-session',
      toSessionId: 'to-session-recovery-keep',
    });
    await new Promise((r) => setTimeout(r, 5));

    const recovered = await watcher.recoveryTick();
    expect(recovered.recovered).toBe(1);
    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('pending');
    expect(re?.toSessionId).toBe('to-session-recovery-keep');
    dbModule.sqliteRun('UPDATE handoff_records SET available_at_ms = NULL WHERE id = ?', [
      created.id,
    ]);

    await watcher.tickOnce();
    const restarted = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(restarted?.state).toBe('running');
    expect(restarted?.toSessionId).toBe('to-session-recovery-keep');
    // 等后台任务结算，避免残留事件泄漏到后续用例
    await new Promise((r) => setTimeout(r, 30));
  });

  it('中断达到重试上限时通知为失败而非完成', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      heartbeatStaleAfterMs: 1,
      // maxRetry=1：首次回收即判定中断不可恢复，走到「失败通知」分支
      maxRetry: 1,
    });
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    seedSession('to-session-interrupted', USER_ID);
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: 'to-session-interrupted',
    });
    // 子代理运行中被杀：心跳停止且已耗尽重试
    dbModule.sqliteRun('UPDATE handoff_records SET retry_count = 5 WHERE id = ?', [created.id]);

    const events: Array<{ type: string }> = [];
    const unsubscribe = teamEventsBus.subscribeToTeamEvents((event) => {
      events.push(event as { type: string });
    });
    try {
      await new Promise((r) => setTimeout(r, 5));
      const result = await watcher.recoveryTick();

      expect(result.failed).toBe(1);
      const record = store.getHandoff({ userId: USER_ID, handoffId: created.id });
      // 核心要求：中断绝不能被当成完成
      expect(record?.state).toBe('failed');
      expect(record?.failureReason ?? '').not.toBe('');
      // 用户可见通知：发失败事件，且不发完成事件
      const publishedTypes = events.map((event) => event.type);
      expect(publishedTypes).toContain('handoff.failed');
      expect(publishedTypes).not.toContain('handoff.completed');
      // 目标会话进度条也进入终态失败，用户能看到「中断」而不是「已完成」
      const target = dbModule.sqliteGet<{ substate: string | null }>(
        'SELECT substate FROM sessions WHERE id = ?',
        ['to-session-interrupted'],
      );
      expect(target?.substate).toBe('failed');
    } finally {
      unsubscribe();
    }
  });

  it('§0.148: tickOnce 派发的在途 handoff 心跳保持新鲜，recoveryTick 不误回收', async () => {
    // 注入一个阻塞的 taskRunner：模拟 pm1/pm2 这类非流式 runner——它们自己从不写
    // 心跳（只有流式 executor/reviewer 路径写）。修复前 watcher 也不补心跳，子
    // session 的 last_heartbeat 停留在 NULL，被 reclaim 查询当成「立即超时」。
    let releaseRunner: () => void = () => undefined;
    const runnerGate = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      heartbeatStaleAfterMs: 60_000,
      maxRetry: 5,
      taskRunner: async () => {
        await runnerGate; // 模拟仍在执行的长任务
      },
    });

    store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });

    const tick = await watcher.tickOnce();
    expect(tick.claimed).toBe(1);

    // 子 session 已创建；watcher 在 run wrapper 起始同步打了一次心跳。
    const running = store
      .listHandoffsBySession({ userId: USER_ID, sessionId: FROM_SESSION_ID })
      .find((h) => h.toRoleLayer === 'pm1' && h.state === 'running');
    if (!running || !running.toSessionId) {
      throw new Error('expected a running pm1 handoff with a child session');
    }
    const hbRow = dbModule.sqliteGet<{ last_heartbeat: string | null }>(
      `SELECT last_heartbeat FROM sessions WHERE id = ?`,
      [running.toSessionId],
    );
    expect(hbRow?.last_heartbeat).not.toBeNull();

    // 心跳新鲜 → 恢复 tick 不得回收这个健康的在途 handoff。
    const recovery = await watcher.recoveryTick();
    expect(recovery.recovered).toBe(0);
    expect(store.getHandoff({ userId: USER_ID, handoffId: running.id })?.state).toBe('running');

    // 收尾：释放 runner 并停 watcher（清理心跳泵）。
    releaseRunner();
    await watcher.stop();
  });
});

describe('heartbeat helpers', () => {
  it('touchSessionHeartbeat 写入 last_heartbeat', () => {
    seedSession('hb-session', USER_ID);
    heartbeat.touchSessionHeartbeat('hb-session');
    const row = dbModule.sqliteGet<{ last_heartbeat: string | null }>(
      `SELECT last_heartbeat FROM sessions WHERE id = ?`,
      ['hb-session'],
    );
    expect(row?.last_heartbeat).not.toBeNull();
  });

  it('clearSessionHeartbeat 清空', () => {
    seedSession('hb2', USER_ID);
    heartbeat.touchSessionHeartbeat('hb2');
    heartbeat.clearSessionHeartbeat('hb2');
    const row = dbModule.sqliteGet<{ last_heartbeat: string | null }>(
      `SELECT last_heartbeat FROM sessions WHERE id = ?`,
      ['hb2'],
    );
    expect(row?.last_heartbeat).toBeNull();
  });

  it('touchSessionHeartbeatIfStale 只在心跳陈旧时写入，不重复递增 sessions revision', () => {
    seedSession('hb-stale', USER_ID);
    dbModule.sqliteRun(`UPDATE sessions SET last_heartbeat = '2000-01-01 00:00:00' WHERE id = ?`, [
      'hb-stale',
    ]);
    const readRevision = () =>
      dbModule.sqliteGet<{ revision: number }>(
        `SELECT revision FROM gateway_revisions WHERE name = 'sessions'`,
      )?.revision ?? 0;
    const before = readRevision();

    expect(heartbeat.touchSessionHeartbeatIfStale('hb-stale')).toBe(true);
    const afterFirst = readRevision();
    expect(afterFirst).toBeGreaterThan(before);
    expect(
      dbModule.sqliteGet<{ last_heartbeat: string | null }>(
        `SELECT last_heartbeat FROM sessions WHERE id = ?`,
        ['hb-stale'],
      )?.last_heartbeat,
    ).not.toBeNull();

    // 紧接着的第二次调用（模拟 100ms tick 重复进入）不得再写库/递增 revision。
    expect(heartbeat.touchSessionHeartbeatIfStale('hb-stale')).toBe(false);
    expect(readRevision()).toBe(afterFirst);
  });

  it('touchSessionHeartbeatIfStale 对新鲜心跳保持无写入', () => {
    seedSession('hb-fresh', USER_ID);
    heartbeat.touchSessionHeartbeat('hb-fresh');
    const revisionBefore =
      dbModule.sqliteGet<{ revision: number }>(
        `SELECT revision FROM gateway_revisions WHERE name = 'sessions'`,
      )?.revision ?? 0;
    expect(heartbeat.touchSessionHeartbeatIfStale('hb-fresh')).toBe(false);
    const revisionAfter =
      dbModule.sqliteGet<{ revision: number }>(
        `SELECT revision FROM gateway_revisions WHERE name = 'sessions'`,
      )?.revision ?? 0;
    expect(revisionAfter).toBe(revisionBefore);
  });

  it('findStaleHeartbeatCutoffIso 返回 ISO-like 字符串', () => {
    const iso = heartbeat.findStaleHeartbeatCutoffIso(60_000);
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

describe('HandoffWatcher quality review sweep cadence', () => {
  it('tickOnce 高频重复调用不会每 100ms 跑一次 PM2 sweep / 递增 revision', async () => {
    seedSession('s-pm2-cadence-parent', USER_ID);
    seedSession('s-pm2-cadence-target', USER_ID);
    const pm2 = store.createHandoff({
      userId: USER_ID,
      fromSessionId: 's-pm2-cadence-parent',
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    store.claimHandoff({ handoffId: pm2.id, claimToken: 'tok-cadence' });
    store.startHandoff({
      handoffId: pm2.id,
      claimToken: 'tok-cadence',
      toSessionId: 's-pm2-cadence-target',
    });

    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      qualityReviewIntervalMs: 60_000,
    });

    // 首次 tick 执行一次 sweep：补写该 PM2 会话的 last_heartbeat（此前为 NULL）。
    await watcher.tickOnce();
    const readRevision = () =>
      dbModule.sqliteGet<{ revision: number }>(
        `SELECT revision FROM gateway_revisions WHERE name = 'sessions'`,
      )?.revision ?? 0;
    const afterFirst = readRevision();
    const heartbeatAfterFirst = dbModule.sqliteGet<{ last_heartbeat: string | null }>(
      `SELECT last_heartbeat FROM sessions WHERE id = ?`,
      ['s-pm2-cadence-target'],
    )?.last_heartbeat;
    expect(heartbeatAfterFirst).not.toBeNull();

    // 60s 窗口内的后续 tick 不再进入 sweep，因此 shouldAttempt 之类只读查询外不产生写入。
    await watcher.tickOnce();
    await watcher.tickOnce();
    expect(readRevision()).toBe(afterFirst);
    expect(
      dbModule.sqliteGet<{ last_heartbeat: string | null }>(
        `SELECT last_heartbeat FROM sessions WHERE id = ?`,
        ['s-pm2-cadence-target'],
      )?.last_heartbeat,
    ).toBe(heartbeatAfterFirst);
  });
});

describe('start/stop 生命周期', () => {
  it('start 后 stop 不挂起', async () => {
    vi.useFakeTimers();
    try {
      const watcher = new watcherModule.HandoffWatcher({
        scheduler: new InProcessScheduler(),
        watcherIntervalMs: 100,
        recoveryIntervalMs: 5_000,
      });
      watcher.start();
      await watcher.stop();
      // 没异常即通过
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('依赖取消与失败区分', () => {
  it('依赖被取消时，后继 pending handoff 收敛为 cancelled 而不是 failed', async () => {
    let runCount = 0;
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async () => {
        runCount += 1;
      },
    });
    const dependency = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: { goal: '上游任务' },
    });
    const dependent = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: { goal: '依赖上游的下游任务', dependencyHandoffIds: [dependency.id] },
    });
    expect(store.cancelHandoff({ userId: USER_ID, handoffId: dependency.id })).toBe(true);

    const tick = await watcher.tickOnce();
    expect(tick.claimed).toBe(0);
    expect(runCount).toBe(0);
    const after = store.getHandoff({ userId: USER_ID, handoffId: dependent.id });
    expect(after?.state).toBe('cancelled');
    expect(after?.failureReason).toContain('blocked-by-dependency:dependency-cancelled');
  });
});

describe('已处置失败的自动收敛', () => {
  it('PM1 部分失败降级转交 PM2 后，失败的 PM1 handoff 自动收敛为 cancelled', async () => {
    const watcher = new watcherModule.HandoffWatcher({
      scheduler: new InProcessScheduler(),
      taskRunner: async ({ handoff, toSessionId }) => {
        dbModule.sqliteRun(
          `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
           VALUES (?, ?, ?, 'markdown', 'spec', 'spec content', 1, 'spec')`,
          [`art-degraded-${handoff.id}`, toSessionId, USER_ID],
        );
        throw new Error('pm1 网络中断');
      },
    });
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { goal: '降级测试' },
    });

    await watcher.tickOnce();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const after = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(after?.state).toBe('cancelled');
    expect(after?.failureReason).toBe('pm1 网络中断');
    const degraded = dbModule.sqliteAll<{ id: string }>(
      `SELECT id FROM handoff_records WHERE from_session_id = ? AND to_role_layer = 'pm2'`,
      [after?.toSessionId],
    );
    expect(degraded).toHaveLength(1);
  });
});
