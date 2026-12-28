import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as HandoffStoreModule from '../../handoff/store/handoff-store.js';
import type * as Pm2RunnerModule from '../../handoff/runner/pm2-runner.js';
import type * as WorkflowLlmModule from '../../routes/workflow-llm.js';

const mocks = vi.hoisted(() => ({
  requestPrompts: [] as string[],
  requestWorkflowLlmCompletion: vi.fn(async (input: { prompt: string }) => {
    mocks.requestPrompts.push(input.prompt);
    return 'PASS';
  }),
  resolveAuxiliaryLlmConfig: vi.fn(),
}));

vi.mock('../../provider/auxiliary-llm-config.js', () => ({
  resolveAuxiliaryLlmConfig: mocks.resolveAuxiliaryLlmConfig,
}));

vi.mock('../../routes/workflow-llm.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkflowLlmModule>();
  return {
    ...actual,
    requestWorkflowLlmCompletion: mocks.requestWorkflowLlmCompletion,
  };
});

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let store: typeof HandoffStoreModule;
let pm2RunnerModule: typeof Pm2RunnerModule;

const USER_ID = 'u-pm2-runner';
const RECEPTION_SESSION_ID = 's-reception-runner';
const PM1_SESSION_ID = 's-pm1-runner';
const PM2_SESSION_ID = 's-pm2-runner';
const TEAM_WORKSPACE_ID = 'tw-pm2-runner';

function seedUser(id: string, email: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    email,
  ]);
}

function seedSession(sessionId: string, userId: string, roleLayer = 'pm2'): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'demo', '{}', ?)`,
    [sessionId, userId, roleLayer],
  );
}

function seedReceptionToPm1Handoff(sourceIntent = '实现订单能力'): void {
  const receptionToPm1 = store.createHandoff({
    userId: USER_ID,
    fromSessionId: RECEPTION_SESSION_ID,
    fromRoleLayer: 'reception',
    toRoleLayer: 'pm1',
    payload: {
      sourceIntent,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
    },
  });
  store.claimHandoff({ handoffId: receptionToPm1.id, claimToken: 'tok-reception-to-pm1' });
  store.startHandoff({
    handoffId: receptionToPm1.id,
    claimToken: 'tok-reception-to-pm1',
    toSessionId: PM1_SESSION_ID,
  });
  store.completeHandoff({ handoffId: receptionToPm1.id, claimToken: 'tok-reception-to-pm1' });
}

function seedArtifact(input: {
  artifactId: string;
  sessionId: string;
  userId: string;
  title: string;
  content: string;
  phase: string;
}): void {
  dbModule.sqliteRun(
    `INSERT INTO artifacts (
       id, session_id, user_id, type, title, content, version, phase
     ) VALUES (?, ?, ?, 'markdown', ?, ?, 1, ?)`,
    [input.artifactId, input.sessionId, input.userId, input.title, input.content, input.phase],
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

function buildValidPlan(extraLines = '', implementationNotes = ''): string {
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

${implementationNotes}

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
  pm2RunnerModule = await import('../../handoff/runner/pm2-runner.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(USER_ID, 'pm2@example.com');
  seedSession(RECEPTION_SESSION_ID, USER_ID, 'reception');
  seedSession(PM1_SESSION_ID, USER_ID, 'pm1');
  seedSession(PM2_SESSION_ID, USER_ID, 'pm2');
  mocks.resolveAuxiliaryLlmConfig.mockReset();
  mocks.requestWorkflowLlmCompletion.mockReset();
  mocks.requestWorkflowLlmCompletion.mockImplementation(async (input: { prompt: string }) => {
    mocks.requestPrompts.push(input.prompt);
    return 'PASS';
  });
  mocks.requestPrompts.length = 0;
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('createPm2Runner', () => {
  it('同文件任务经串行依赖安全派发，不再退回合并而丢失需求', async () => {
    const ids = {
      specArtifactId: 'spec-shared',
      planArtifactId: 'plan-shared',
      tasksArtifactId: 'tasks-shared',
    };
    for (const [phase, content] of [
      ['spec', buildValidSpec()],
      ['plan', buildValidPlan()],
      [
        'tasks',
        buildValidTasks([
          '- [ ] T001 [P] [KIND:build] [SURFACE:backend] [src/orders.ts] 新增订单校验 - 拒绝无效订单',
          '- [ ] T002 [P] [KIND:build] [SURFACE:backend] [src/orders.ts] 新增错误展示 - 展示失败原因',
        ]),
      ],
    ]) {
      seedArtifact({
        artifactId: `${phase}-shared`,
        sessionId: PM1_SESSION_ID,
        userId: USER_ID,
        title: phase!,
        content: content!,
        phase: phase!,
      });
    }
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM1_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: { resultJson: ids },
    });
    await pm2RunnerModule.createPm2Runner()({
      handoff,
      toSessionId: PM2_SESSION_ID,
      signal: new AbortController().signal,
    });
    const children = store.listHandoffsBySession({ sessionId: PM2_SESSION_ID, userId: USER_ID });
    const executors = children.filter((child) => child.toRoleLayer === 'executor');
    expect(executors).toHaveLength(2);
    const first = executors.find(
      (child) =>
        (child.payload as { taskMarkers?: { taskId?: string } })?.taskMarkers?.taskId === 'T001',
    );
    const second = executors.find(
      (child) =>
        (child.payload as { taskMarkers?: { taskId?: string } })?.taskMarkers?.taskId === 'T002',
    );
    expect(second?.payload).toMatchObject({
      dependencyHandoffIds: [first?.id],
      ownedPaths: ['src/orders.ts'],
    });
    expect(children.filter((child) => child.toRoleLayer === 'pm1')).toEqual([]);
  });

  it('自动重派（部分失败）时复用已完成子任务 handoff，只为失败/未完成任务新建', async () => {
    for (const [phase, content] of [
      ['spec', buildValidSpec()],
      ['plan', buildValidPlan()],
      [
        'tasks',
        buildValidTasks([
          '- [ ] T001 [KIND:build] [SURFACE:backend] [src/orders.ts] 新增订单校验 - 拒绝无效订单',
          '- [ ] T002 [KIND:build] [SURFACE:backend] [src/orders.ts] 新增错误展示 - 展示失败原因',
        ]),
      ],
    ]) {
      seedArtifact({
        artifactId: `resume-${phase}`,
        sessionId: PM1_SESSION_ID,
        userId: USER_ID,
        title: phase!,
        content: content!,
        phase: phase!,
      });
    }

    // 上一轮 T001 已完成；T002 因中断/失败仍需重派。
    const oldCompleted = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM2_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: {
        goal: '[src/orders.ts] 新增订单校验 - 拒绝无效订单',
        taskMarkers: { taskId: 'T001', parallel: false, priority: 'medium' },
      },
    });
    dbModule.sqliteRun(
      "UPDATE handoff_records SET state = 'completed', result_json = '{}' WHERE id = ?",
      [oldCompleted.id],
    );
    const oldFailed = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM2_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: {
        goal: '[src/orders.ts] 新增错误展示 - 展示失败原因',
        taskMarkers: { taskId: 'T002', parallel: false, priority: 'medium' },
      },
    });
    dbModule.sqliteRun("UPDATE handoff_records SET state = 'failed' WHERE id = ?", [oldFailed.id]);

    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM1_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        resultJson: {
          specArtifactId: 'resume-spec',
          planArtifactId: 'resume-plan',
          tasksArtifactId: 'resume-tasks',
        },
      },
    });
    // 模拟上一轮 dispatch 记录（重派时 result_json 会保留上一轮 dispatchedHandoffIds）。
    dbModule.sqliteRun('UPDATE handoff_records SET result_json = ? WHERE id = ?', [
      JSON.stringify({ dispatchedHandoffIds: [oldCompleted.id, oldFailed.id] }),
      handoff.id,
    ]);

    await pm2RunnerModule.createPm2Runner()({
      handoff,
      toSessionId: PM2_SESSION_ID,
      signal: new AbortController().signal,
    });

    const children = store
      .listHandoffsBySession({ sessionId: PM2_SESSION_ID, userId: USER_ID })
      .filter((child) => child.fromSessionId === PM2_SESSION_ID);
    const t001Children = children.filter(
      (child) =>
        (child.payload as { taskMarkers?: { taskId?: string } })?.taskMarkers?.taskId === 'T001',
    );
    expect(t001Children.map((child) => child.id)).toEqual([oldCompleted.id]);
    const t002Children = children.filter(
      (child) =>
        (child.payload as { taskMarkers?: { taskId?: string } })?.taskMarkers?.taskId === 'T002',
    );
    const newT002 = t002Children.find((child) => child.id !== oldFailed.id);
    expect(newT002).toBeTruthy();
    expect(newT002?.payload).toMatchObject({ dependencyHandoffIds: [oldCompleted.id] });
    const reviewChild = children.find(
      (child) =>
        (child.payload as { taskMarkers?: { taskId?: string } })?.taskMarkers?.taskId ===
        'T-REVIEW',
    );
    expect(reviewChild).toBeTruthy();
    expect(reviewChild?.toRoleLayer).toBe('reviewer');
    expect(reviewChild?.payload).toMatchObject({
      role: 'reviewer',
      dependencyHandoffIds: [oldCompleted.id, newT002!.id],
    });
    const resultJson = store.getHandoffById(handoff.id)?.resultJson as {
      dispatchedHandoffIds?: string[];
    };
    expect(resultJson.dispatchedHandoffIds).toEqual([
      oldCompleted.id,
      newT002!.id,
      reviewChild!.id,
    ]);
  });

  it('语义评审失败重派（上一轮全部 completed）时忽略复用与勾选，重新派发全部任务', async () => {
    for (const [phase, content] of [
      ['spec', buildValidSpec()],
      ['plan', buildValidPlan()],
      [
        'tasks',
        buildValidTasks([
          '- [x] T001 [KIND:build] [SURFACE:backend] [src/orders.ts] 新增订单校验 - 拒绝无效订单',
        ]),
      ],
    ]) {
      seedArtifact({
        artifactId: `quality-${phase}`,
        sessionId: PM1_SESSION_ID,
        userId: USER_ID,
        title: phase!,
        content: content!,
        phase: phase!,
      });
    }
    const oldCompleted = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM2_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: {
        goal: '[src/orders.ts] 新增订单校验 - 拒绝无效订单',
        taskMarkers: { taskId: 'T001', parallel: false, priority: 'medium' },
      },
    });
    dbModule.sqliteRun(
      "UPDATE handoff_records SET state = 'completed', result_json = '{}' WHERE id = ?",
      [oldCompleted.id],
    );
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM1_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        redispatchScope: 'quality',
        resultJson: {
          specArtifactId: 'quality-spec',
          planArtifactId: 'quality-plan',
          tasksArtifactId: 'quality-tasks',
        },
      },
    });
    dbModule.sqliteRun('UPDATE handoff_records SET result_json = ? WHERE id = ?', [
      JSON.stringify({ dispatchedHandoffIds: [oldCompleted.id] }),
      handoff.id,
    ]);

    await pm2RunnerModule.createPm2Runner()({
      handoff,
      toSessionId: PM2_SESSION_ID,
      signal: new AbortController().signal,
    });

    const resultJson = store.getHandoffById(handoff.id)?.resultJson as {
      dispatchedHandoffIds?: string[];
    };
    // 质量重派：执行任务全部重做，并重新派发一个独立评审（不复用旧评审）。
    expect(resultJson.dispatchedHandoffIds).toHaveLength(2);
    expect(resultJson.dispatchedHandoffIds?.[0]).not.toBe(oldCompleted.id);
    const children = store
      .listHandoffsBySession({ sessionId: PM2_SESSION_ID, userId: USER_ID })
      .filter((child) => child.fromSessionId === PM2_SESSION_ID);
    const reviewChild = children.find(
      (child) =>
        (child.payload as { taskMarkers?: { taskId?: string } })?.taskMarkers?.taskId ===
        'T-REVIEW',
    );
    expect(reviewChild?.toRoleLayer).toBe('reviewer');
    expect(resultJson.dispatchedHandoffIds?.[1]).toBe(reviewChild?.id);
  });

  it('自动同步工作区 tasks.md 的真实路径与完成勾选，跳过 [x] 任务只派发未完成项', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'pm2-workspace-sync-'));
    try {
      mkdirSync(join(workspaceRoot, '.agentdocs'), { recursive: true });
      const workspaceSpec = buildValidSpec();
      const workspacePlan = buildValidPlan();
      const workspaceTasks = buildValidTasks([
        '- [x] T001 [KIND:build] [SURFACE:backend] [crates/blog-server/src/db/post_repo.rs] 新增订单校验 - 拒绝无效订单',
        '- [ ] T002 [KIND:build] [SURFACE:backend] [DEPS:T001] [crates/blog-server/src/db/post_repo.rs] 新增错误展示 - 展示失败原因',
      ]);
      writeFileSync(join(workspaceRoot, '.agentdocs', 'spec.md'), workspaceSpec);
      writeFileSync(join(workspaceRoot, '.agentdocs', 'plan.md'), workspacePlan);
      writeFileSync(join(workspaceRoot, '.agentdocs', 'tasks.md'), workspaceTasks);
      dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
        JSON.stringify({ workingDirectory: workspaceRoot }),
        PM2_SESSION_ID,
      ]);

      // DB artifact 是旧的 TypeScript 路径旧版本。
      for (const [phase, content] of [
        ['spec', buildValidSpec()],
        ['plan', buildValidPlan()],
        [
          'tasks',
          buildValidTasks([
            '- [ ] T001 [KIND:build] [SURFACE:backend] [services/agent-gateway/src/old.ts] 旧路径任务 - 无法执行',
            '- [ ] T002 [KIND:build] [SURFACE:backend] [services/agent-gateway/src/old2.ts] 旧路径任务2 - 无法执行',
          ]),
        ],
      ]) {
        seedArtifact({
          artifactId: `ws-sync-${phase}`,
          sessionId: PM1_SESSION_ID,
          userId: USER_ID,
          title: phase!,
          content: content!,
          phase: phase!,
        });
      }
      const handoff = store.createHandoff({
        userId: USER_ID,
        fromSessionId: PM1_SESSION_ID,
        fromRoleLayer: 'pm1',
        toRoleLayer: 'pm2',
        payload: {
          resultJson: {
            specArtifactId: 'ws-sync-spec',
            planArtifactId: 'ws-sync-plan',
            tasksArtifactId: 'ws-sync-tasks',
          },
        },
      });

      await pm2RunnerModule.createPm2Runner()({
        handoff,
        toSessionId: PM2_SESSION_ID,
        signal: new AbortController().signal,
      });

      const updatedTasks = dbModule.sqliteGet<{ content: string }>(
        `SELECT content FROM artifacts WHERE id = 'ws-sync-tasks'`,
      );
      expect(updatedTasks?.content).toContain('crates/blog-server/src/db/post_repo.rs');
      const children = store
        .listHandoffsBySession({ sessionId: PM2_SESSION_ID, userId: USER_ID })
        .filter((child) => child.fromSessionId === PM2_SESSION_ID);
      expect(children).toHaveLength(2);
      const t002 = children.find(
        (child) =>
          (child.payload as { taskMarkers?: { taskId?: string } })?.taskMarkers?.taskId === 'T002',
      );
      expect(t002?.payload).toMatchObject({
        taskMarkers: { taskId: 'T002' },
        ownedPaths: ['crates/blog-server/src/db/post_repo.rs'],
      });
      const reviewChild = children.find(
        (child) =>
          (child.payload as { taskMarkers?: { taskId?: string } })?.taskMarkers?.taskId ===
          'T-REVIEW',
      );
      expect(reviewChild?.toRoleLayer).toBe('reviewer');
      expect(reviewChild?.payload).toMatchObject({
        role: 'reviewer',
        taskMarkers: { taskId: 'T-REVIEW' },
        dependencyHandoffIds: [t002!.id],
      });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it.each([['3', 4]])(
    '显式配置 OPENAWORK_TEAM_MAX_DISPATCH_PACKAGES=%s 时，计划 %i 项超过上限会明确失败而不启动部分任务',
    async (cap, count) => {
      vi.stubEnv('OPENAWORK_TEAM_MAX_DISPATCH_PACKAGES', cap);
      try {
        for (const [phase, content] of [
          ['spec', buildValidSpec()],
          [
            'plan',
            buildValidPlan().replace(
              '| 并行流 (parallel_streams) | 0 |',
              `| 并行流 (parallel_streams) | ${count} |`,
            ),
          ],
          [
            'tasks',
            buildValidTasks(
              Array.from(
                { length: count },
                (_, index) =>
                  `- [ ] T${String(index + 1).padStart(3, '0')} [P] [KIND:build] [SURFACE:backend] [src/item-${index}.ts] 新增能力 - 可独立运行`,
              ),
            ),
          ],
        ]) {
          seedArtifact({
            artifactId: `${phase}-capped`,
            sessionId: PM1_SESSION_ID,
            userId: USER_ID,
            title: phase!,
            content: content!,
            phase: phase!,
          });
        }
        const handoff = store.createHandoff({
          userId: USER_ID,
          fromSessionId: PM1_SESSION_ID,
          fromRoleLayer: 'pm1',
          toRoleLayer: 'pm2',
          payload: {
            resultJson: {
              specArtifactId: 'spec-capped',
              planArtifactId: 'plan-capped',
              tasksArtifactId: 'tasks-capped',
            },
          },
        });
        await expect(
          pm2RunnerModule.createPm2Runner()({
            handoff,
            toSessionId: PM2_SESSION_ID,
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow('派发上限');
        expect(
          store
            .listHandoffsBySession({ sessionId: PM2_SESSION_ID, userId: USER_ID })
            .filter((child) => child.fromSessionId === PM2_SESSION_ID),
        ).toEqual([]);
        expect(store.getHandoffById(handoff.id)?.resultJson).toMatchObject({
          parsedTaskCount: count,
          packageCount: 0,
          qualityReviewPending: false,
        });
        const result = store.getHandoffById(handoff.id)?.resultJson as {
          undispatched?: unknown[];
          cap?: number;
          parsedCount?: number;
          dispatchedCount?: number;
          truncated?: number;
        };
        expect(result.undispatched).toHaveLength(count);
        // T-18：被截断的清单与上限必须能对照，而不是只知道「失败了」。
        expect(result.cap).toBe(Number(cap));
        expect(result.parsedCount).toBe(count);
        expect(result.dispatchedCount).toBe(0);
        expect(result.truncated).toBe(count);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('相同规划拒绝跨新 handoff 递增并触发无进展上限', async () => {
    seedReceptionToPm1Handoff('实现订单');
    for (const phase of ['spec', 'plan', 'tasks']) {
      seedArtifact({
        artifactId: `invalid-${phase}`,
        sessionId: PM1_SESSION_ID,
        userId: USER_ID,
        title: phase,
        content: '# 不合格规划',
        phase,
      });
    }
    const runner = pm2RunnerModule.createPm2Runner();
    let round = 0;
    for (let index = 0; index < 2; index += 1) {
      const handoff = store.createHandoff({
        userId: USER_ID,
        fromSessionId: PM1_SESSION_ID,
        fromRoleLayer: 'pm1',
        toRoleLayer: 'pm2',
        payload: {
          globalEscalationRound: round,
          resultJson: {
            specArtifactId: 'invalid-spec',
            planArtifactId: 'invalid-plan',
            tasksArtifactId: 'invalid-tasks',
          },
        },
      });
      await runner({ handoff, toSessionId: PM2_SESSION_ID, signal: new AbortController().signal });
      const row = dbModule.sqliteGet<{ id: string; payload_json: string }>(
        "SELECT id, payload_json FROM handoff_records WHERE json_extract(payload_json, '$.previousPm2HandoffId') = ?",
        [handoff.id],
      );
      expect(row).toBeTruthy();
      const payload = JSON.parse(row!.payload_json) as {
        escalationRound: number;
        planningFingerprint: string;
      };
      round = payload.escalationRound;
      expect(payload.planningFingerprint).toHaveLength(64);
      expect(round).toBe(index === 0 ? 1 : 3);
      dbModule.sqliteRun(
        "UPDATE handoff_records SET to_session_id = ?, created_at = datetime('now', '+1 second') WHERE id = ?",
        [PM1_SESSION_ID, row!.id],
      );
    }
  });
  it('constitution check 辅助 LLM prompt 注入 PM2 可读工作区知识', async () => {
    dbModule.sqliteRun(
      `INSERT INTO team_workspaces (
         id, user_id, name, constitution_md, constitution_version
       ) VALUES (?, ?, 'PM2 Runner 工作区', '# 宪法\n- 必须保留工作区知识。', 1)`,
      [TEAM_WORKSPACE_ID, USER_ID],
    );
    dbModule.sqliteRun(
      `INSERT INTO memories (
         id, user_id, type, key, value, source, confidence, priority,
         workspace_root, team_workspace_id, role_layers_json, enabled, created_at, updated_at
       ) VALUES (
         'm-pm2-runner', ?, 'project_context', 'knowledge:pm2-runner',
         'PM2 宪法检查辅助模型必须使用的工作区知识。', 'manual', 1, 90,
         NULL, ?, '["pm2"]', 1, datetime('now'), datetime('now')
       )`,
      [USER_ID, TEAM_WORKSPACE_ID],
    );
    seedArtifact({
      artifactId: 'spec-constitution',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'spec',
      content: buildValidSpec(),
      phase: 'spec',
    });
    seedArtifact({
      artifactId: 'plan-constitution',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'plan',
      content: buildValidPlan(),
      phase: 'plan',
    });
    seedArtifact({
      artifactId: 'tasks-constitution',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'tasks',
      content: buildValidTasks([
        '- [ ] T001 [US1] [KIND:build] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 实现订单接口 - 返回订单详情',
      ]),
      phase: 'tasks',
    });
    mocks.resolveAuxiliaryLlmConfig.mockResolvedValue({
      apiBaseUrl: 'https://llm.example.test/v1',
      apiKey: 'sk-test',
      model: 'model-test',
      providerType: 'openai',
    });

    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM1_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        resultJson: {
          specArtifactId: 'spec-constitution',
          planArtifactId: 'plan-constitution',
          tasksArtifactId: 'tasks-constitution',
        },
        teamWorkspaceId: TEAM_WORKSPACE_ID,
      },
    });

    const runner = pm2RunnerModule.createPm2Runner();
    await runner({
      handoff,
      toSessionId: PM2_SESSION_ID,
      signal: new AbortController().signal,
    });

    const prompt = mocks.requestPrompts[0] ?? '';
    expect(prompt).toContain('workspace-knowledge:pm2');
    expect(prompt).toContain('PM2 宪法检查辅助模型必须使用的工作区知识。');
  });

  it('architecture review 不把技术对比表/禁止性说明误判为直接 SQL 违规', async () => {
    seedReceptionToPm1Handoff('实现方案对比');
    seedArtifact({
      artifactId: 'spec-sql-comparison',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'spec',
      content: buildValidSpec('方案对比'),
      phase: 'spec',
    });
    seedArtifact({
      artifactId: 'plan-sql-comparison',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'plan',
      content: buildValidPlan(
        '',
        [
          '## 技术选型对比',
          '',
          '| 方案 | 理由 | 风险 |',
          '|------|------|------|',
          '| ORM vs 直接 SQL | sqlx 编译期校验 SQL | 需手写 SQL |',
          '',
          '- 禁止在 Handler、模板或服务中直接写 SQL。',
        ].join('\n'),
      ),
      phase: 'plan',
    });
    seedArtifact({
      artifactId: 'tasks-sql-comparison',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'tasks',
      content: buildValidTasks([
        '- [ ] T001 [US1] [KIND:build] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 实现订单接口 - 返回订单详情',
      ]),
      phase: 'tasks',
    });

    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM1_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        resultJson: {
          specArtifactId: 'spec-sql-comparison',
          planArtifactId: 'plan-sql-comparison',
          tasksArtifactId: 'tasks-sql-comparison',
        },
      },
    });

    const runner = pm2RunnerModule.createPm2Runner();
    await runner({
      handoff,
      toSessionId: PM2_SESSION_ID,
      signal: new AbortController().signal,
    });

    const resultRow = dbModule.sqliteGet<{ result_json: string | null }>(
      `SELECT result_json FROM handoff_records WHERE id = ?`,
      [handoff.id],
    );
    const resultJson = JSON.parse(resultRow?.result_json ?? '{}') as Record<string, unknown>;
    const review = resultJson['architectureReview'] as Record<string, unknown>;
    expect(review['passed']).toBe(true);
    expect(review['blockingCount']).toBe(0);
    const downstreamCount = dbModule.sqliteGet<{ c: number }>(
      `SELECT COUNT(*) AS c
         FROM handoff_records
        WHERE from_session_id = ? AND to_role_layer IN ('executor', 'reviewer')`,
      [PM2_SESSION_ID],
    );
    expect((downstreamCount?.c ?? 0) > 0).toBe(true);
  });

  it('architecture review 遇到阻断问题时写入 review artifact 并阻止派发', async () => {
    seedReceptionToPm1Handoff('实现阻断案例');
    seedArtifact({
      artifactId: 'spec-blocking',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'spec',
      content: buildValidSpec('阻断案例'),
      phase: 'spec',
    });
    seedArtifact({
      artifactId: 'plan-blocking',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'plan',
      content: buildValidPlan('', '- 直接 SQL 修改用户表\n- 绕过网关直接访问内部服务'),
      phase: 'plan',
    });
    seedArtifact({
      artifactId: 'tasks-blocking',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'tasks',
      content: buildValidTasks([
        '- [ ] T001 [US1] [KIND:build] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 实现订单接口 - 返回订单详情',
      ]),
      phase: 'tasks',
    });

    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM1_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        resultJson: {
          specArtifactId: 'spec-blocking',
          planArtifactId: 'plan-blocking',
          tasksArtifactId: 'tasks-blocking',
        },
      },
    });

    const runner = pm2RunnerModule.createPm2Runner();
    await expect(
      runner({
        handoff,
        toSessionId: PM2_SESSION_ID,
        signal: new AbortController().signal,
      }),
    ).resolves.toBeUndefined();

    const resultRow = dbModule.sqliteGet<{ result_json: string | null }>(
      `SELECT result_json FROM handoff_records WHERE id = ?`,
      [handoff.id],
    );
    const resultJson = JSON.parse(resultRow?.result_json ?? '{}') as Record<string, unknown>;
    const review = resultJson['architectureReview'] as Record<string, unknown>;
    expect(review['passed']).toBe(false);
    expect(review['blockingCount']).toBeGreaterThan(0);
    expect(typeof resultJson['architectureReviewArtifactId']).toBe('string');
    expect(resultJson['qualityReviewPending']).toBe(false);

    const architectureReviewArtifactId = resultJson['architectureReviewArtifactId'];
    expect(typeof architectureReviewArtifactId).toBe('string');
    const reviewArtifact = dbModule.sqliteGet<{ title: string; content: string; phase: string }>(
      `SELECT title, content, phase FROM artifacts WHERE id = ?`,
      [architectureReviewArtifactId as string],
    );
    expect(reviewArtifact).toMatchObject({
      title: 'Architecture Review',
      phase: 'review_report',
    });
    expect(reviewArtifact?.content).toContain('阻断问题数');
    expect(reviewArtifact?.content).toContain('直接 SQL');

    const downstreamCount = dbModule.sqliteGet<{ c: number }>(
      `SELECT COUNT(*) AS c
         FROM handoff_records
        WHERE from_session_id = ? AND to_role_layer IN ('executor', 'reviewer')`,
      [PM2_SESSION_ID],
    );
    expect(downstreamCount?.c).toBe(0);

    const returnToPm1 = dbModule.sqliteGet<{ id: string; available_at_ms: number | null }>(
      `SELECT id, available_at_ms
         FROM handoff_records
        WHERE from_session_id = ?
          AND to_role_layer = 'pm1'
          AND state = 'pending'
        ORDER BY created_at DESC
        LIMIT 1`,
      [RECEPTION_SESSION_ID],
    );
    expect(returnToPm1?.available_at_ms).not.toBeNull();
    expect((returnToPm1?.available_at_ms ?? 0) > Date.now()).toBe(true);
    expect(store.listPendingHandoffs(10).map((record) => record.id)).not.toContain(returnToPm1?.id);
  });

  it('architecture review 通过时保留 review artifact 并继续派发', async () => {
    seedArtifact({
      artifactId: 'spec-pass',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'spec',
      content: buildValidSpec('通过案例'),
      phase: 'spec',
    });
    seedArtifact({
      artifactId: 'plan-pass',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'plan',
      content: buildValidPlan('- 所有调用都经 gateway'),
      phase: 'plan',
    });
    seedArtifact({
      artifactId: 'tasks-pass',
      sessionId: PM1_SESSION_ID,
      userId: USER_ID,
      title: 'tasks',
      content: buildValidTasks([
        '- [ ] T001 [US1] [KIND:build] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 实现订单接口 - 返回订单详情',
        '- [ ] T002 [US1] [P] [KIND:review] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 评审订单接口 - 输出审查意见',
      ]),
      phase: 'tasks',
    });

    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM1_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        resultJson: {
          specArtifactId: 'spec-pass',
          planArtifactId: 'plan-pass',
          tasksArtifactId: 'tasks-pass',
        },
      },
    });

    const runner = pm2RunnerModule.createPm2Runner();
    await runner({
      handoff,
      toSessionId: PM2_SESSION_ID,
      signal: new AbortController().signal,
    });

    const resultRow = dbModule.sqliteGet<{ result_json: string | null }>(
      `SELECT result_json FROM handoff_records WHERE id = ?`,
      [handoff.id],
    );
    const resultJson = JSON.parse(resultRow?.result_json ?? '{}') as Record<string, unknown>;
    const review = resultJson['architectureReview'] as Record<string, unknown>;
    expect(review['passed']).toBe(true);
    expect(review['blockingCount']).toBe(0);
    expect(typeof resultJson['architectureReviewArtifactId']).toBe('string');
    expect(resultJson['qualityReviewPending']).toBe(true);

    const downstreamCount = dbModule.sqliteGet<{ c: number }>(
      `SELECT COUNT(*) AS c
         FROM handoff_records
        WHERE from_session_id = ? AND to_role_layer IN ('executor', 'reviewer')`,
      [PM2_SESSION_ID],
    );
    // T-18：成功路径也要留下「解析数 / 派发数 / 上限」，否则事后无法核对
    // 计划任务是否被上限截断（只在超限时才写会丢掉正常情况的对照）。
    expect(resultJson['parsedCount']).toBe(2);
    expect(resultJson['dispatchedCount']).toBe(downstreamCount?.c ?? 0);
    expect(resultJson['truncated']).toBe(0);
    expect(typeof resultJson['cap']).toBe('number');
    expect((downstreamCount?.c ?? 0) > 0).toBe(true);
  });
});
