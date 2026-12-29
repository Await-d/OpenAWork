/**
 * 团队任务方案遵循内置 skill `agentdocs-orchestrator` 的回归测试。
 *
 * 覆盖：
 *   1. PM1 plan / tasks 的系统提示携带 agentdocs 工作流合同（章节 / 路由结论 / Work Unit 字段）；
 *   2. 会话 effective skill 中的 agentdocs-orchestrator 正文按 `<skill_content>` 注入 plan / tasks（不注入 spec）；
 *   3. 缺少 agentdocs 章节的 plan、缺少验收 / 依赖 / 验证字段的 tasks 被校验拦截；
 *   4. 技能被禁用时正文解析降级为 null，静态合同仍生效。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_TEAM_INBOUND_POLL_MS'] = '20';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as StoreModule from '../../handoff/store/handoff-store.js';
import type * as ArtifactChainModule from '../../handoff/runner/artifact-chain.js';
import type * as AgentdocsSkillModule from '../../skill/agentdocs-orchestrator.js';
import type * as ContractModule from '../../team-phase-c-content/agentdocs-orchestrator-contract.js';
import type * as PlanningValidationModule from '../../handoff/capability/planning-validation.js';
import type * as PlanTemplateModule from '../../team-phase-c-content/plan-template.js';
import {
  __clearTeamEventsBusForTesting,
  subscribeToTeamEvents,
  type TeamEventEnvelope,
} from '../../handoff/bus/team-events-bus.js';
import { __resetPlanningProgressForTesting } from '../../handoff/runner/planning-progress.js';

let dbModule: typeof DbModule;
let store: typeof StoreModule;
let artifactChain: typeof ArtifactChainModule;
let agentdocsSkill: typeof AgentdocsSkillModule;
let contract: typeof ContractModule;
let planningValidation: typeof PlanningValidationModule;
let planTemplate: typeof PlanTemplateModule;

const USER_ID = 'u-agentdocs-plan';
const SESSION_ID = 's-agentdocs-plan';
const FROM_SESSION_ID = 's-agentdocs-from';
const SKILL_BODY_SENTINEL = 'AGENTDOCS_ORCHESTRATOR_SKILL_BODY_SENTINEL';

function seedSkill(enabled: number): void {
  dbModule.sqliteRun(
    `INSERT OR REPLACE INTO installed_skills
       (skill_id, user_id, source_id, manifest_json, granted_permissions_json, enabled, installed_at, updated_at)
     VALUES (?, ?, ?, ?, '[]', ?, ?, ?)`,
    [
      'local-system:/tmp/agentdocs-orchestrator',
      USER_ID,
      'local-system:/tmp',
      JSON.stringify({
        apiVersion: 'agent-skill/v1',
        id: 'local-system:/tmp/agentdocs-orchestrator',
        name: 'agentdocs-orchestrator',
        displayName: 'Agentdocs Orchestrator',
        version: '2.0.0',
        description: '任务编排技能',
        descriptionForModel: SKILL_BODY_SENTINEL,
        capabilities: [],
        permissions: [],
      }),
      enabled,
      1_700_000_000_000,
      1_700_000_000_000,
    ],
  );
}

function validSpec(): string {
  return `# 功能规格：订单功能

### 用户故事 1 — 提交订单（优先级：P1）

用户提交订单

**验收场景**：

1. **给定** 订单页已打开，**当** 用户提交，**则** 返回订单确认

### 边界情况

- 网络失败时提示重试
- 输入为空时拒绝提交

## 验收场景覆盖矩阵

| 用户故事 | 场景编号 | 场景摘要 | 对应需求 | 预期验证方式 | 预期证据 |
|---|---|---|---|---|---|
| US1 | AC-1 | 提交订单 | FR-001 | API | 响应 |

## 需求

- **FR-001**：系统必须支持提交订单

## 成功标准

- **SC-001**：提交成功后 3 秒内返回确认`;
}

function validPlan(): string {
  return `# 实施计划：订单功能

## 任务概览

用户可提交订单并看到确认结果。

## 现状分析

现有页面缺少提交入口。

## 方案设计

新增订单接口与前端提交逻辑。

## 技术上下文

TypeScript（strict，NodeNext）/ Fastify 5 / React 19

## 宪法对齐检查

| 宪法条目 | 本计划是否符合 | 备注 |
|---|---|---|
| 禁止空 catch | ✅ | 通过 |

## 项目结构

\`\`\`text
services/agent-gateway/src/routes/orders.ts
apps/web/src/pages/order-page.tsx
\`\`\`

## 复杂度评估

| 维度 | 评估 |
|---|---|
| 原子步骤数 (atomic_steps) | 2 |
| 并行流 (parallel_streams) | 0 |
| 需要持久化计划 (persistence_needed) | 是 |
| 需要独立运行时 (runtime_needed) | 否 |
| 执行器能力 (executor_capabilities) | 串行执行 |
| 路由结论 (chosen_mode) | Lightweight |
| 路由依据 (routing_rationale) | 需要持久化计划但不需要独立运行时 |

## 实施计划

先实现订单接口，再实现页面提交。

## 验证策略

运行订单路由与页面测试，全部断言通过；未执行项标「待验证」。

## 非目标

- 不改支付流程

## 风险与缓解

| 风险 | 缓解措施 |
|---|---|
| 网络失败 | 提示重试 |

## 验收场景实施映射

| 场景编号 | 实现模块/文件 | 分层路径 | 验证方式 | 交付证据 |
|---|---|---|---|---|
| AC-1 | services/agent-gateway/src/routes/orders.ts | Route -> Service -> Store -> DB | API 测试 | 响应断言 |

## 架构守卫

- 数据访问只能通过 store/repository 层`;
}

function validTasks(): string {
  return `# 任务清单：订单功能

## Phase 1: 基础设施

- [ ] T001 [US1] [KIND:build] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 实现订单接口 - 返回订单摘要
**文件**：
- Modify: \`services/agent-gateway/src/routes/orders.ts\`
- Test: \`services/agent-gateway/src/routes/orders.test.ts\`
**验收**：合法请求返回订单摘要，非法参数返回 400
**依赖**：无
**验证**：\`bun test services/agent-gateway/src/routes/orders.test.ts\` 通过判定：全部断言通过

**检查点**：订单接口可独立验收。`;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../handoff/store/handoff-store.js');
  artifactChain = await import('../../handoff/runner/artifact-chain.js');
  agentdocsSkill = await import('../../skill/agentdocs-orchestrator.js');
  contract = await import('../../team-phase-c-content/agentdocs-orchestrator-contract.js');
  planningValidation = await import('../../handoff/capability/planning-validation.js');
  planTemplate = await import('../../team-phase-c-content/plan-template.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun('DELETE FROM installed_skills', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'agentdocs-plan@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'demo', '{}')`,
    [SESSION_ID, USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'demo', '{}')`,
    [FROM_SESSION_ID, USER_ID],
  );
  seedSkill(1);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('agentdocs-orchestrator 任务方案合同', () => {
  it('PM1 plan / tasks 系统提示携带合同，要求工作流章节与路由结论', () => {
    expect(planTemplate.PLAN_SYSTEM_INSTRUCTION).toContain('agentdocs-orchestrator');
    expect(planTemplate.PLAN_SYSTEM_INSTRUCTION).toContain('chosen_mode');
    expect(planTemplate.PLAN_SYSTEM_INSTRUCTION).toContain('routing_rationale');
    expect(planTemplate.PLAN_SYSTEM_INSTRUCTION).toContain('## 任务概览');
    expect(planTemplate.PLAN_SYSTEM_INSTRUCTION).toContain('## 非目标');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('**验收**');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('**依赖**');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('**验证**');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('纯文档任务');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('不要求运行测试');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('共享文件');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('收口任务');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('集成收口');
    // 小改动过度拆分防护：任务数按改动面收敛，禁止按文件/测试/文档/QA 拆成多层。
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('小改动');
    expect(planTemplate.TASKS_SYSTEM_INSTRUCTION).toContain('1–3 个');
    expect(planTemplate.PLAN_SYSTEM_INSTRUCTION).toContain('小改动');
    expect(planTemplate.TASKS_TEMPLATE).toContain('小改动收敛');
    // 模板示例本身必须通过当前任务校验（含并行度/结构/共享文件规则），避免教模型输出违规样例。
    expect(planningValidation.validateTasksOutput(planTemplate.TASKS_TEMPLATE)).toEqual({
      ok: true,
      failed: [],
    });
  });

  it('buildAgentdocsOrchestratorPlanSystemPrompt 追加 skill 正文、不重复静态合同', () => {
    const base = planTemplate.PLAN_SYSTEM_INSTRUCTION;
    const withBody = contract.buildAgentdocsOrchestratorPlanSystemPrompt(base, 'BODY');
    expect(withBody).toContain(
      `<skill_content name="agentdocs-orchestrator">\nBODY\n</skill_content>`,
    );
    expect(withBody.match(/【任务方案规范：遵循内置 skill/g)?.length).toBe(1);

    const raw = contract.buildAgentdocsOrchestratorPlanSystemPrompt('base', 'BODY');
    expect(raw).toContain(contract.AGENTDOCS_ORCHESTRATOR_TEAM_PLAN_CONTRACT);
    expect(raw).toContain('BODY');
  });

  it('解析 effective skill 中的 agentdocs-orchestrator 正文；禁用 / 无正文返回 null', () => {
    expect(agentdocsSkill.resolveAgentdocsOrchestratorSkillContent(SESSION_ID)).toBe(
      SKILL_BODY_SENTINEL,
    );
    expect(agentdocsSkill.isAgentdocsOrchestratorSkillName('Agentdocs Orchestrator')).toBe(true);
    expect(
      agentdocsSkill.isAgentdocsOrchestratorSkillName(
        'github:Await-d/agentdocs-orchestrator/agentdocs-orchestrator',
      ),
    ).toBe(true);
    expect(agentdocsSkill.isAgentdocsOrchestratorSkillName('frontend')).toBe(false);

    seedSkill(0);
    expect(agentdocsSkill.resolveAgentdocsOrchestratorSkillContent(SESSION_ID)).toBeNull();
  });

  it('runArtifactChain 将技能正文注入 plan / tasks 系统提示（spec 不注入）', async () => {
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: {},
    });
    const specSystems: string[] = [];
    const planSystems: string[] = [];
    const tasksSystems: string[] = [];
    await artifactChain.runArtifactChain({
      userId: USER_ID,
      sessionId: SESSION_ID,
      handoff,
      sourceIntent: '实现订单功能',
      rewrittenIntent: '实现订单功能',
      teamWorkspaceId: null,
      callLlm: async (system) => {
        if (system.includes('## 实施计划')) {
          planSystems.push(system);
          return validPlan();
        }
        if (system.includes('任务清单')) {
          tasksSystems.push(system);
          return validTasks();
        }
        specSystems.push(system);
        return validSpec();
      },
    });

    expect(specSystems.length).toBeGreaterThan(0);
    expect(planSystems.length).toBeGreaterThan(0);
    expect(tasksSystems.length).toBeGreaterThan(0);
    expect(planSystems[0]).toContain('agentdocs-orchestrator');
    expect(planSystems[0]).toContain(SKILL_BODY_SENTINEL);
    expect(tasksSystems[0]).toContain(SKILL_BODY_SENTINEL);
    expect(specSystems.join('\n')).not.toContain(SKILL_BODY_SENTINEL);
  });

  it('runArtifactChain 为 spec / plan / tasks 发布 planning.progress 并在阶段结束清理', async () => {
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: {},
    });
    const events: TeamEventEnvelope[] = [];
    const unsubscribe = subscribeToTeamEvents((event) => {
      if (event.type === 'planning.progress') events.push(event);
    });
    try {
      await artifactChain.runArtifactChain({
        userId: USER_ID,
        sessionId: SESSION_ID,
        handoff,
        sourceIntent: '实现订单功能',
        rewrittenIntent: '实现订单功能',
        teamWorkspaceId: null,
        callLlm: async (system) => {
          if (system.includes('## 实施计划')) return validPlan();
          if (system.includes('任务清单')) return validTasks();
          return validSpec();
        },
      });
    } finally {
      unsubscribe();
    }
    const stageStarts = events
      .filter((event) => event.payload['active'] === true)
      .map((event) => event.payload['stage']);
    expect(stageStarts).toEqual(expect.arrayContaining(['spec', 'plan', 'tasks']));
    expect(
      events.some(
        (event) =>
          event.payload['active'] === true &&
          event.payload['status'] === 'calling' &&
          event.payload['stageLabel'] === '生成规格 Spec',
      ),
    ).toBe(true);
    expect(events.at(-1)?.payload['active']).toBe(false);
    __resetPlanningProgressForTesting();
    __clearTeamEventsBusForTesting();
  });

  it('agentdocs 章节标题允许带「（必填）」/ 冒号等后缀', () => {
    const plan = validPlan()
      .replace('## 任务概览', '## 任务概览（必填）')
      .replace('## 现状分析', '## 现状分析：')
      .replace('## 非目标', '## 非目标（不做）');
    expect(planningValidation.hasAgentdocsWorkflowSections(plan)).toBe(true);
  });

  it('缺少 agentdocs 章节 / Work Unit 字段的产物被校验拦截', () => {
    const plan = validPlan()
      .replace(/^## 任务概览[\s\S]*?(?=^## 技术上下文)/m, '')
      .replace(/chosen_mode|routing_rationale|Lightweight/g, '省略');
    const planResult = planningValidation.validatePlanOutput(plan);
    expect(planResult.ok).toBe(false);
    expect(planResult.failed).toContain('包含 agentdocs 工作流章节');
    expect(planResult.failed).toContain('包含复杂度路由结论');

    const tasks = validTasks().replace(
      /\*\*验收\*\*[^\n]*\n|\*\*依赖\*\*[^\n]*\n|\*\*验证\*\*[^\n]*\n/g,
      '',
    );
    const tasksResult = planningValidation.validateTasksOutput(tasks);
    expect(tasksResult.ok).toBe(false);
    expect(tasksResult.failed).toContain('任务包含验收与验证字段');
  });
});
