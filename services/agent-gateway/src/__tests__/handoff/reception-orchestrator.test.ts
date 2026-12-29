/**
 * 260518-team-l1.3 · reception-orchestrator 单元测试
 *
 * 覆盖：
 *   - feature flag 关闭 → triggered=false
 *   - reception session 已有活跃 handoff → triggered=false（避免并行链路）
 *   - 无 LLM 配置 → triggered=false
 *   - 成功路径下不易在单元测试覆盖（需要 mock LLM HTTP），但可以验证基础守卫
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { HandleStreamResult } from '../../routes/stream-types.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readUserInputFileMeta } from '@openAwork/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as OrchestratorModule from '../../handoff/runner/reception-orchestrator.js';
import type * as HandoffStoreModule from '../../handoff/store/handoff-store.js';
import type * as PlannerModule from '../../team/init/team-init-planner.js';
import type * as MemoryStoreModule from '../../memory/memory-store.js';

async function defaultLlmCompletion({ prompt }: { prompt: string }): Promise<string> {
  if (prompt.includes('团队工具配置专家')) {
    return JSON.stringify({
      executor: { skillIds: [], mcpServerIds: [], rationale: '测试：空工具池' },
      pm1: { skillIds: [], mcpServerIds: [], rationale: '测试：无需 MCP' },
      pm2: { skillIds: [], mcpServerIds: [], rationale: '测试：无需 MCP' },
    });
  }
  if (prompt.includes('初始项目记忆骨架')) {
    return '# 项目记忆\n- 目标：创建一个任务看板';
  }
  return '【改写结果】创建一个任务看板\n【推荐角色】planner\n【下一步】拆解任务并派发执行';
}

interface MockReceptionDecision {
  decision:
    'direct' | 'light' | 'discuss' | 'orchestrate' | 'clarify' | 'resume' | 'grill' | 'cancel';
  reason: string;
  depth?: 'L1' | 'L2' | 'L3' | null;
  supersedeActiveWork: boolean;
  upgradeToFullWorkflow: boolean;
  continueExistingTask: boolean;
  changeExistingPlan: boolean;
  directExecutionOperation: boolean;
}

interface MockRewriteDecision {
  rewrittenIntent: string;
  recommendedRole: string;
  recommendedNextStep: string;
  preservesOriginalGoal: boolean;
  directExecutionOperation: boolean;
}

const defaultReceptionDecision = (
  overrides: Partial<MockReceptionDecision> = {},
): MockReceptionDecision => ({
  decision: 'orchestrate',
  reason: '测试默认按任务编排',
  depth: 'L2',
  supersedeActiveWork: false,
  upgradeToFullWorkflow: false,
  continueExistingTask: false,
  changeExistingPlan: false,
  directExecutionOperation: false,
  ...overrides,
});

let routerDecisionResponse: MockReceptionDecision = defaultReceptionDecision();
let rewriteDecisionResponse: MockRewriteDecision = {
  rewrittenIntent: '创建一个任务看板',
  recommendedRole: 'planner',
  recommendedNextStep: '拆解任务并派发执行',
  preservesOriginalGoal: true,
  directExecutionOperation: false,
};
let depthDecisionResponse: Record<string, unknown> = {
  depth: 'L2',
  reason: '测试默认深度',
};

const llmCompletion = vi.fn(defaultLlmCompletion);
const llmObject = vi.fn(async (config: { toolName?: string }) => {
  if (config.toolName === 'submit_reception_decision') return { ...routerDecisionResponse };
  if (config.toolName === 'submit_intent_rewrite') return { ...rewriteDecisionResponse };
  if (config.toolName === 'submit_orchestration_depth') return { ...depthDecisionResponse };
  throw new Error(`unexpected structured tool: ${config.toolName ?? '(missing)'}`);
});

function mockRouterDecision(
  decision: string,
  options: {
    reason?: string;
    depth?: string | null;
    supersedeActiveWork?: boolean;
    upgradeToFullWorkflow?: boolean;
    continueExistingTask?: boolean;
    changeExistingPlan?: boolean;
    directExecutionOperation?: boolean;
  } = {},
): void {
  routerDecisionResponse = defaultReceptionDecision({
    decision: decision.toLowerCase() as MockReceptionDecision['decision'],
    reason: options.reason ?? '测试路由判定',
    ...(options.depth !== undefined
      ? { depth: options.depth as MockReceptionDecision['depth'] }
      : {}),
    ...(options.supersedeActiveWork !== undefined
      ? { supersedeActiveWork: options.supersedeActiveWork }
      : {}),
    ...(options.upgradeToFullWorkflow !== undefined
      ? { upgradeToFullWorkflow: options.upgradeToFullWorkflow }
      : {}),
    ...(options.continueExistingTask !== undefined
      ? { continueExistingTask: options.continueExistingTask }
      : {}),
    ...(options.changeExistingPlan !== undefined
      ? { changeExistingPlan: options.changeExistingPlan }
      : {}),
    ...(options.directExecutionOperation !== undefined
      ? { directExecutionOperation: options.directExecutionOperation }
      : {}),
  });
}

function structuredCalls(): Array<{
  toolName?: string;
  prompt?: string;
  system?: string;
  signal?: AbortSignal;
}> {
  return llmObject.mock.calls.map(
    (call) => call[0] as { toolName?: string; prompt?: string; system?: string },
  );
}

function findStructuredConfig(
  toolName: string,
): { toolName?: string; prompt?: string; system?: string; signal?: AbortSignal } | undefined {
  return structuredCalls().find((config) => config.toolName === toolName) as
    { toolName?: string; prompt?: string; system?: string; signal?: AbortSignal } | undefined;
}

function rewritePromptText(): string {
  return findStructuredConfig('submit_intent_rewrite')?.prompt ?? '';
}

const runSessionInBackgroundMock = vi.fn<() => Promise<HandleStreamResult>>(async () => ({
  statusCode: 200,
  stopReason: 'end_turn',
}));

vi.mock('../../routes/workflow-llm.js', () => ({
  requestWorkflowLlmCompletion: (cfg: { prompt: string }) => llmCompletion(cfg),
  requestWorkflowLlmObject: (cfg: { toolName?: string }) => llmObject(cfg),
}));

vi.mock('../../routes/stream-runtime.js', () => ({
  runSessionInBackground: runSessionInBackgroundMock,
}));

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let orchestrator: typeof OrchestratorModule;
let handoffStore: typeof HandoffStoreModule;
let planner: typeof PlannerModule;
let memoryStore: typeof MemoryStoreModule;

const USER_ID = 'u-orch';
const SESSION_ID = 's-orch-reception';
const TEAM_WORKSPACE_ID = 'tw-orch';
const workspaceRoots: string[] = [];

function seedUser(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'orch@example.com',
  ]);
}

function seedReception(): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'reception', '{}', 'reception')`,
    [SESSION_ID, USER_ID],
  );
}

async function seedEmptyReceptionWithInit(sessionId: string, workingRoot: string): Promise<void> {
  const teamInit = await planner.planTeamInit({
    workingRoot,
    teamWorkspaceId: TEAM_WORKSPACE_ID,
    userId: USER_ID,
  });
  dbModule.sqliteRun(
    `INSERT OR REPLACE INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'empty reception', ?, 'reception')`,
    [
      sessionId,
      USER_ID,
      JSON.stringify({
        teamWorkspaceId: TEAM_WORKSPACE_ID,
        workingDirectory: workingRoot,
        teamInit,
        teamDefinition: {
          version: 2,
          source: { kind: 'blank' },
          requiredRoleBindings: [],
          memberSlots: [{ id: 'exec', layer: 'executor' }],
        },
      }),
    ],
  );
}

function listSessionTextParts(sessionId: string): string[] {
  const rows = dbModule.sqliteAll<{ data: string }>(
    `SELECT data
       FROM part_v2
      WHERE session_id = ?
      ORDER BY time_created ASC, id ASC`,
    [sessionId],
  );
  return rows
    .map((row) => {
      try {
        const data = JSON.parse(row.data) as Record<string, unknown>;
        return data['type'] === 'text' && typeof data['text'] === 'string' ? data['text'] : null;
      } catch {
        return null;
      }
    })
    .filter((text): text is string => text !== null);
}

async function seedExhaustedGrill(sessionId: string, intent: string): Promise<void> {
  const grill = await import('../../handoff/runner/reception-grill-runner.js');
  const awaiting = grill.advanceReceptionGrill({
    state: grill.startReceptionGrill(intent),
    reply: '1. 改单文件；2. 无约束；3. 代码变更；4. 测试通过',
  }).state;
  let exhausted = awaiting;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    exhausted = grill.advanceReceptionGrill({ state: exhausted, reply: '需修改' }).state;
  }
  grill.persistReceptionGrill(sessionId, exhausted, intent);
}

async function seedGrillAtConfirmation(
  sessionId: string,
  intent: string,
  sourceRequestIds?: string[],
): Promise<void> {
  const grill = await import('../../handoff/runner/reception-grill-runner.js');
  const awaiting = grill.advanceReceptionGrill({
    state: grill.startReceptionGrill(intent),
    reply: '1. 改单文件；2. 无约束；3. 代码变更；4. 测试通过',
  }).state;
  grill.persistReceptionGrill(sessionId, awaiting, intent, sourceRequestIds);
}

async function submitReceptionInbound(key: string, payload: Record<string, unknown>) {
  const { submitInboundWithHistory } = await import('../../handoff/store/inbound-delivery.js');
  return submitInboundWithHistory({
    userId: USER_ID,
    toSessionId: SESSION_ID,
    roleLayer: 'reception',
    fromRoleLayer: 'user',
    messageType: 'user_input',
    payload,
    clientIdempotencyKey: key,
    requestId: key,
  });
}

function listHandoffsFor(sessionId: string): Array<{ id: string }> {
  return dbModule.sqliteAll<{ id: string }>(
    `SELECT id FROM handoff_records WHERE from_session_id = ?`,
    [sessionId],
  );
}

function readHandoffPayload(handoffId: string): Record<string, unknown> {
  const row = dbModule.sqliteGet<{ payload_json: string }>(
    `SELECT payload_json FROM handoff_records WHERE id = ?`,
    [handoffId],
  );
  expect(row).toBeTruthy();
  return JSON.parse(row!.payload_json) as Record<string, unknown>;
}

function seedResumeChildSessions(prefix: string): { exec: string; pm1: string; pm2: string } {
  const pm1 = `${prefix}-pm1`;
  const pm2 = `${prefix}-pm2`;
  const exec = `${prefix}-exec`;
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, role_layer, team_parent_session_id)
     VALUES (?, ?, 'pm1', '{}', 'pm1', ?),
            (?, ?, 'pm2', '{}', 'pm2', ?),
            (?, ?, 'exec', '{}', 'executor', ?)`,
    [pm1, USER_ID, SESSION_ID, pm2, USER_ID, SESSION_ID, exec, USER_ID, SESSION_ID],
  );
  return { exec, pm1, pm2 };
}

function createCompletedReceptionHandoff(input: {
  payload: Record<string, unknown>;
  toSessionId: string;
}): string {
  const handoff = handoffStore.createHandoff({
    userId: USER_ID,
    fromSessionId: SESSION_ID,
    fromRoleLayer: 'reception',
    toRoleLayer: 'pm1',
    payload: input.payload,
  });
  handoffStore.claimHandoff({ handoffId: handoff.id, claimToken: `tok-init-${handoff.id}` });
  handoffStore.startHandoff({
    handoffId: handoff.id,
    claimToken: `tok-init-${handoff.id}`,
    toSessionId: input.toSessionId,
  });
  handoffStore.completeHandoff({ handoffId: handoff.id, claimToken: `tok-init-${handoff.id}` });
  return handoff.id;
}

function createRunningExecutorHandoff(input: {
  fromSessionId: string;
  goal: string;
  toSessionId: string;
}): string {
  const handoff = handoffStore.createHandoff({
    userId: USER_ID,
    fromSessionId: input.fromSessionId,
    fromRoleLayer: 'pm2',
    toRoleLayer: 'executor',
    payload: { goal: input.goal },
  });
  handoffStore.claimHandoff({ handoffId: handoff.id, claimToken: `tok-exec-${handoff.id}` });
  handoffStore.startHandoff({
    handoffId: handoff.id,
    claimToken: `tok-exec-${handoff.id}`,
    toSessionId: input.toSessionId,
  });
  return handoff.id;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  orchestrator = await import('../../handoff/runner/reception-orchestrator.js');
  handoffStore = await import('../../handoff/store/handoff-store.js');
  planner = await import('../../team/init/team-init-planner.js');
  memoryStore = await import('../../memory/memory-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM handoff_records', []);
  dbModule.sqliteRun('DELETE FROM message_v2', []);
  dbModule.sqliteRun('DELETE FROM part_v2', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  // 注意：message_v2 / part_v2 由 ON DELETE CASCADE 通过 sessions / users 清理
  seedUser();
  seedReception();
  // 自然语言路由由 AI 负责：默认提供可用的辅助模型配置，个别无配置用例会在测试内删除。
  process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
  process.env['AI_API_KEY'] = 'sk-test';
  process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
});

afterEach(() => {
  // 清理任何残留环境变量
  delete process.env['AI_API_BASE_URL'];
  delete process.env['AI_API_KEY'];
  delete process.env['AI_DEFAULT_MODEL'];
  llmCompletion.mockReset();
  llmCompletion.mockImplementation(defaultLlmCompletion);
  llmObject.mockReset();
  llmObject.mockImplementation(async (config: { toolName?: string }) => {
    if (config.toolName === 'submit_reception_decision') return { ...routerDecisionResponse };
    if (config.toolName === 'submit_intent_rewrite') return { ...rewriteDecisionResponse };
    if (config.toolName === 'submit_orchestration_depth') return { ...depthDecisionResponse };
    throw new Error(`unexpected structured tool: ${config.toolName ?? '(missing)'}`);
  });
  routerDecisionResponse = defaultReceptionDecision();
  rewriteDecisionResponse = {
    rewrittenIntent: '创建一个任务看板',
    recommendedRole: 'planner',
    recommendedNextStep: '拆解任务并派发执行',
    preservesOriginalGoal: true,
    directExecutionOperation: false,
  };
  depthDecisionResponse = { depth: 'L2', reason: '测试默认深度' };
  runSessionInBackgroundMock.mockReset();
  runSessionInBackgroundMock.mockResolvedValue({ statusCode: 200, stopReason: 'end_turn' });
});

afterAll(async () => {
  await dbModule.closeDb();
  for (const root of workspaceRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('orchestrateReceptionInput', () => {
  it('澄清副作用已提交但投递未ACK时，重投不重复推进状态', async () => {
    const { submitInboundWithHistory } = await import('../../handoff/store/inbound-delivery.js');
    const { dispatchInboundDeliveries } =
      await import('../../handoff/workflow/inbound-delivery-dispatcher.js');
    const original = submitInboundWithHistory({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      roleLayer: 'reception',
      fromRoleLayer: 'user',
      messageType: 'user_input',
      payload: { text: '重构整个系统架构' },
      requestId: 'durable-grill',
      clientIdempotencyKey: 'durable-grill',
    });
    await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '重构整个系统架构',
      streamClientRequestId: 'durable-grill',
      persistUserMessage: false,
    });
    const grill = await import('../../handoff/runner/reception-grill-runner.js');
    const before = grill.readReceptionGrill(SESSION_ID);
    dbModule.sqliteRun(
      "UPDATE team_inbound_outbox SET state='processing', lease_token='crashed', lease_until_ms=1 WHERE inbound_id=?",
      [original.record.id],
    );
    await dispatchInboundDeliveries();
    expect(grill.readReceptionGrill(SESSION_ID)).toEqual(before);
    expect(
      dbModule.sqliteGet<{ state: string }>(
        'SELECT state FROM team_inbound_outbox WHERE inbound_id=?',
        [original.record.id],
      )?.state,
    ).toBe('delivered');
    const { listSessionMessagesV2 } = await import('../../message/message-v2-adapter.js');
    expect(
      listSessionMessagesV2({ sessionId: SESSION_ID, userId: USER_ID }).filter(
        (m) => m.role === 'user',
      ),
    ).toHaveLength(1);
  });

  it('直答流返回错误不得报告已处理成功', async () => {
    mockRouterDecision('DIRECT', { reason: '问候语' });
    runSessionInBackgroundMock.mockResolvedValueOnce({ statusCode: 502, stopReason: 'error' });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '你好',
      persistAckMessage: false,
    });
    expect(result.reason).toBe('direct-failed');
  });

  it.each(['了解一下图片的布局', ''])(
    '图片输入 %j 保存到历史并进入接待模型，而不是空文本澄清',
    async (userIntent) => {
      mockRouterDecision('LIGHT', { reason: '只读提问' });
      const inputParts = [
        { type: 'input_image' as const, imageUrl: 'https://example.test/layout.png' },
      ];
      await orchestrator.orchestrateReceptionInput({
        userId: USER_ID,
        receptionSessionId: SESSION_ID,
        userIntent,
        inputParts,
        persistAckMessage: false,
      });
      expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
        expect.objectContaining({
          requestData: expect.objectContaining({ inputParts }),
        }),
      );
      const { listSessionMessagesV2 } = await import('../../message/message-v2-adapter.js');
      expect(
        listSessionMessagesV2({ sessionId: SESSION_ID, userId: USER_ID })[0]?.content,
      ).toContainEqual(expect.objectContaining(inputParts[0]!));
    },
  );

  it('reception 会话已有活跃 handoff 时，只读提问仍即时回答且不创建新 handoff', async () => {
    mockRouterDecision('LIGHT', { reason: '只读提问' });
    handoffStore.createHandoff({
      userId: USER_ID,
      fromSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: 'pre-existing' },
    });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '这个项目用了什么技术栈',
      persistUserMessage: false,
      persistAckMessage: false,
    });
    expect(result).toMatchObject({ triggered: false, reason: 'light-answer' });
    expect(runSessionInBackgroundMock).toHaveBeenCalledTimes(1);
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
    const substateStore = await import('../../handoff/store/substate-store.js');
    expect(substateStore.getSubstate(SESSION_ID)?.substate).toBe('awaiting_downstream');
  });

  it('下游子树仍有活跃 handoff 时，新工作意图也转 deferred，不并行建第二条链', async () => {
    const children = seedResumeChildSessions('downstream-active');
    createCompletedReceptionHandoff({
      payload: { sourceIntent: '实现 X', rewrittenIntent: '实现 X' },
      toSessionId: children.pm1,
    });
    createRunningExecutorHandoff({
      fromSessionId: children.pm2,
      goal: '子任务：还在运行',
      toSessionId: children.exec,
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '帮我实现一个登录页面',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(result).toMatchObject({ triggered: false, reason: 'deferred-until-handoff-free' });
    // 只保留原有的 reception→pm1 完成记录，没有新建第二条 reception→pm1 链
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
    expect(listSessionTextParts(SESSION_ID).join('\n')).toContain('当前已有任务在后台执行中');
  });

  it('reception 会话已有活跃 handoff 时，新工作意图回执并转 deferred，不并行建链', async () => {
    handoffStore.createHandoff({
      userId: USER_ID,
      fromSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: 'pre-existing' },
    });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '帮我实现一个登录页面',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(result).toMatchObject({ triggered: false, reason: 'deferred-until-handoff-free' });
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
    expect(listSessionTextParts(SESSION_ID).join('\n')).toContain('当前已有任务在后台执行中');
  });

  it('reception 会话已有活跃 handoff 时，「继续」回执 already-running 不重复续接', async () => {
    mockRouterDecision('RESUME', { reason: '用户要求继续', continueExistingTask: true });
    handoffStore.createHandoff({
      userId: USER_ID,
      fromSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: 'pre-existing' },
    });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '继续',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(result).toMatchObject({ triggered: false, reason: 'already-running' });
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
    expect(listSessionTextParts(SESSION_ID).join('\n')).toContain('已经在后台运行中');
  });

  it('reception 会话已有活跃 handoff 时，「升级为完整流程」回执并转 deferred 不并行建链', async () => {
    mockRouterDecision('ORCHESTRATE', {
      reason: '用户要求升级为完整流程',
      upgradeToFullWorkflow: true,
    });
    handoffStore.createHandoff({
      userId: USER_ID,
      fromSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: 'pre-existing' },
    });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '升级为完整流程',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(result).toMatchObject({ triggered: false, reason: 'deferred-until-handoff-free' });
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
    expect(listSessionTextParts(SESSION_ID).join('\n')).toContain('当前已有任务在后台执行中');
  });

  it('团队子树有活跃 handoff 时，新观点明确换方案会中止旧链路并按新意图重新规划', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    mockRouterDecision('ORCHESTRATE', {
      reason: '新方案替换当前实现方向',
      supersedeActiveWork: true,
      changeExistingPlan: true,
    });
    const children = seedResumeChildSessions('supersede-plan');
    createCompletedReceptionHandoff({
      payload: { sourceIntent: '用 Next.js 实现登录页', rewrittenIntent: '用 Next.js 实现登录页' },
      toSessionId: children.pm1,
    });
    const runningHandoffId = createRunningExecutorHandoff({
      fromSessionId: children.pm2,
      goal: '子任务：用 Next.js 实现登录页',
      toSessionId: children.exec,
    });
    dbModule.sqliteRun(
      `INSERT INTO permission_requests (id, session_id, tool_name, scope, reason, risk_level, status)
       VALUES ('perm-supersede', ?, 'bash', 'bash:rm', '测试待审批', 'high', 'pending')`,
      [children.exec],
    );

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '不想使用nextjs ，我想使用rust',
      autoRunInit: false,
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result.triggered).toBe(true);
    const oldRunning = dbModule.sqliteGet<{ state: string }>(
      'SELECT state FROM handoff_records WHERE id = ?',
      [runningHandoffId],
    );
    expect(oldRunning?.state).toBe('cancelled');
    const newHandoffs = dbModule.sqliteAll<{ id: string }>(
      `SELECT id FROM handoff_records
        WHERE from_session_id = ? AND state IN ('pending', 'claimed', 'running')`,
      [SESSION_ID],
    );
    expect(newHandoffs).toHaveLength(1);
    expect(readHandoffPayload(newHandoffs[0]!.id)['sourceIntent']).toBe(
      '不想使用nextjs ，我想使用rust',
    );
    expect(readHandoffPayload(newHandoffs[0]!.id)['reuseWorkspaceArtifacts']).toBeUndefined();
    // 下游会话：收到 cancel_signal + substate 置 cancelled + 待审批作废
    expect(
      dbModule.sqliteGet<{ substate: string }>('SELECT substate FROM sessions WHERE id = ?', [
        children.exec,
      ])?.substate,
    ).toBe('cancelled');
    expect(
      dbModule.sqliteGet<{ id: string }>(
        `SELECT id FROM session_inbound_messages
          WHERE to_session_id = ? AND message_type = 'cancel_signal' AND state = 'pending' LIMIT 1`,
        [children.exec],
      ),
    ).toBeTruthy();
    expect(
      dbModule.sqliteGet<{ status: string }>(
        `SELECT status FROM permission_requests WHERE id = 'perm-supersede'`,
      )?.status,
    ).toBe('rejected');
    // 早已完成的旧层会话不应被波及为 cancelled
    expect(
      dbModule.sqliteGet<{ substate: string | null }>(
        'SELECT substate FROM sessions WHERE id = ?',
        [children.pm1],
      )?.substate,
    ).not.toBe('cancelled');
    // 根会话不得残留 cancel_signal（否则 dispatcher 的控制信号门控会挡住后续输入）
    expect(
      dbModule.sqliteGet<{ id: string }>(
        `SELECT id FROM session_inbound_messages
          WHERE to_session_id = ? AND message_type = 'cancel_signal' AND state = 'pending' LIMIT 1`,
        [SESSION_ID],
      ),
    ).toBeFalsy();
    expect(listSessionTextParts(SESSION_ID).join('\n')).toContain('已中止上一轮任务');
  });

  it('团队子树有活跃 handoff 时，纯中止指令取消旧链路且不新建 handoff', async () => {
    mockRouterDecision('CANCEL', { reason: '用户要求停止当前任务', depth: null });
    const children = seedResumeChildSessions('cancel-active');
    createCompletedReceptionHandoff({
      payload: { sourceIntent: '实现 X', rewrittenIntent: '实现 X' },
      toSessionId: children.pm1,
    });
    const runningHandoffId = createRunningExecutorHandoff({
      fromSessionId: children.pm2,
      goal: '子任务：还在运行',
      toSessionId: children.exec,
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '停止当前任务',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'cancelled-active-work' });
    expect(
      dbModule.sqliteGet<{ state: string }>('SELECT state FROM handoff_records WHERE id = ?', [
        runningHandoffId,
      ])?.state,
    ).toBe('cancelled');
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
    expect(listSessionTextParts(SESSION_ID).join('\n')).toContain('已停止当前正在执行的团队任务');
  });

  it('新输入不含改方案关键词但 AI 判定与当前任务冲突时中止旧链路', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);
    const children = seedResumeChildSessions('semantic-supersede');
    createCompletedReceptionHandoff({
      payload: { sourceIntent: '用邮箱密码实现登录', rewrittenIntent: '用邮箱密码实现登录' },
      toSessionId: children.pm1,
    });
    const runningHandoffId = createRunningExecutorHandoff({
      fromSessionId: children.pm2,
      goal: '子任务：实现邮箱密码登录页',
      toSessionId: children.exec,
    });
    mockRouterDecision('ORCHESTRATE', {
      reason: '用户调整登录方式，新目标与当前任务冲突',
      supersedeActiveWork: true,
      changeExistingPlan: true,
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '登录页用手机号加验证码吧',
      autoRunInit: false,
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result.triggered).toBe(true);
    expect(
      dbModule.sqliteGet<{ state: string }>('SELECT state FROM handoff_records WHERE id = ?', [
        runningHandoffId,
      ])?.state,
    ).toBe('cancelled');
    const newHandoffs = dbModule.sqliteAll<{ id: string }>(
      `SELECT id FROM handoff_records
        WHERE from_session_id = ? AND state IN ('pending', 'claimed', 'running')`,
      [SESSION_ID],
    );
    expect(newHandoffs).toHaveLength(1);
    expect(readHandoffPayload(newHandoffs[0]!.id)['sourceIntent']).toBe('登录页用手机号加验证码吧');
    expect(listSessionTextParts(SESSION_ID).join('\n')).toContain('已中止上一轮任务');
  });

  it('辅助 LLM 判定新输入不冲突时仍保持 deferred，不误杀运行中任务', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);
    const children = seedResumeChildSessions('semantic-defer');
    createCompletedReceptionHandoff({
      payload: { sourceIntent: '实现 X', rewrittenIntent: '实现 X' },
      toSessionId: children.pm1,
    });
    const runningHandoffId = createRunningExecutorHandoff({
      fromSessionId: children.pm2,
      goal: '子任务：还在运行',
      toSessionId: children.exec,
    });
    mockRouterDecision('ORCHESTRATE', {
      reason: '新任务与当前任务不冲突',
      supersedeActiveWork: false,
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '帮我实现一个登录页面',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'deferred-until-handoff-free' });
    expect(
      dbModule.sqliteGet<{ state: string }>('SELECT state FROM handoff_records WHERE id = ?', [
        runningHandoffId,
      ])?.state,
    ).toBe('running');
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
  });

  it('无 LLM 配置 → triggered=false（reason=no-llm-config）', async () => {
    // 强制让 resolveAuxiliaryLlmConfig 返回 null：删除所有可能的 LLM 配置源
    delete process.env['AI_API_BASE_URL'];
    delete process.env['AI_API_KEY'];
    delete process.env['AI_DEFAULT_MODEL'];
    delete process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_API_BASE_URL'];
    delete process.env['ANTHROPIC_API_KEY'];
    delete process.env['LLM_API_KEY'];
    delete process.env['LLM_API_BASE_URL'];
    delete process.env['AUXILIARY_LLM_API_KEY'];
    delete process.env['AUXILIARY_LLM_API_BASE_URL'];

    // 使用"你好"触发 direct 路径（规则匹配问候语），避免走 orchestrate 的 LLM 调用
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '你好',
    });
    // "你好" 会被 router 分到 direct → 尝试 runSessionInBackground
    // 如果 session 不存在或 LLM 不可用，会 catch 并返回
    expect(result.triggered).toBe(false);
  }, 10_000);

  it('direct 路径会把前端选中的模型思考配置传给后台流', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    mockRouterDecision('DIRECT', { reason: '问候语' });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '你好',
      requestedProviderId: 'openai',
      requestedModelId: 'gpt-5.4',
      requestedThinkingEnabled: true,
      requestedReasoningEffort: 'high',
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'direct-answer' });
    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        userId: USER_ID,
        requestData: expect.objectContaining({
          // direct 轮必须用请求级非 clarify 模式回答：reception 会话 metadata 里
          // 默认是 clarify，若不带该覆盖，简单问候/轻量问题会套用"需求澄清助手"
          // 人设（多轮提问 + 强制 __grill_confirm__）。
          dialogueMode: 'coding',
          message: '你好',
          providerId: 'openai',
          model: 'gpt-5.4',
          thinkingEnabled: true,
          reasoningEffort: 'high',
        }),
      }),
    );
  });

  it('能力咨询「是否可以操作浏览器」由 AI 路由判定为 light，不创建 PM1 handoff', async () => {
    mockRouterDecision('LIGHT', { reason: '用户在询问能力边界，直接回答即可' });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '是否可以操作浏览器',
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'light-answer' });
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(0);
    expect(runSessionInBackgroundMock).toHaveBeenCalledTimes(1);
    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        requestData: expect.objectContaining({
          dialogueMode: 'coding',
          message: '是否可以操作浏览器',
        }),
      }),
    );
    const routeConfig = findStructuredConfig('submit_reception_decision');
    expect(routeConfig?.system).toContain('意图路由分类器');
    expect(routeConfig?.prompt).toContain('是否可以操作浏览器');
    // 命中 light 后走接待层直接回答，不应再调用意图改写模型。
    expect(findStructuredConfig('submit_intent_rewrite')).toBeUndefined();
    expect(llmObject).toHaveBeenCalledTimes(1);
  });

  it('light 路径直接留在 reception，不创建 handoff 或调用改写 LLM', async () => {
    mockRouterDecision('LIGHT', { reason: '只读了解' });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '了解一下当前项目',
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'light-answer' });
    expect(runSessionInBackgroundMock).toHaveBeenCalledTimes(1);
    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        userId: USER_ID,
        requestData: expect.objectContaining({
          dialogueMode: 'coding',
          message: '了解一下当前项目',
        }),
      }),
    );
    expect(llmObject).toHaveBeenCalledTimes(1);
    expect(findStructuredConfig('submit_reception_decision')?.system).toContain('意图路由分类器');

    const handoffs = dbModule.sqliteAll<{ id: string }>(
      `SELECT id FROM handoff_records WHERE from_session_id = ?`,
      [SESSION_ID],
    );
    expect(handoffs).toHaveLength(0);
  });

  it('discuss 路径用 clarify 只读模式回答，不创建 handoff 或调用改写 LLM', async () => {
    mockRouterDecision('DISCUSS', { reason: '方案讨论' });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '我们讨论一下这个方案',
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'discuss-answer' });
    expect(runSessionInBackgroundMock).toHaveBeenCalledTimes(1);
    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        userId: USER_ID,
        requestData: expect.objectContaining({
          dialogueMode: 'clarify',
          message: '我们讨论一下这个方案',
        }),
      }),
    );
    expect(llmObject).toHaveBeenCalledTimes(1);
    expect(findStructuredConfig('submit_reception_decision')?.system).toContain('意图路由分类器');
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(0);
    const audit = dbModule.sqliteGet<{ summary: string; detail: string }>(
      `SELECT summary, detail FROM team_audit_logs
        WHERE session_id = ? AND action = 'route_decision'
        ORDER BY id DESC LIMIT 1`,
      [SESSION_ID],
    );
    expect(audit?.summary).toContain('discuss');
    expect(JSON.parse(audit?.detail ?? '{}')).toMatchObject({ decision: 'discuss' });
  });

  it('讨论阶段裸确认（对 / 可以）由 AI 判定为 DISCUSS，不走实施派发', async () => {
    mockRouterDecision('DISCUSS', { reason: '讨论阶段短确认，继续 clarify 对话' });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '可以',
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'discuss-answer' });
    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        userId: USER_ID,
        requestData: expect.objectContaining({
          dialogueMode: 'clarify',
          message: '可以',
        }),
      }),
    );
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(0);
  });

  it('方案审批通过时忽略残留 grill 状态，仍进入实施编排', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    await seedGrillAtConfirmation(SESSION_ID, '重构整个系统架构');

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '确认执行已批准方案并开始实施',
      context: '用户已批准方案：\n## 登录方案\n- 新增登录接口',
      approvedPlan: '## 登录方案\n- 新增登录接口',
      autoRunInit: false,
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result.triggered).toBe(true);
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
  });

  it('方案审批通过（approvedPlan）时强制走完整编排并写入 handoff payload', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    llmCompletion.mockClear();
    runSessionInBackgroundMock.mockClear();

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '确认执行已批准方案并开始实施',
      context: '用户已批准以下方案：\n## 登录方案\n- 新增登录接口\n- 补充单测',
      approvedPlan: '## 登录方案\n- 新增登录接口\n- 补充单测',
      autoRunInit: false,
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result.triggered).toBe(true);
    expect(runSessionInBackgroundMock).not.toHaveBeenCalled();
    expect(rewritePromptText()).toContain('新增登录接口');
    const handoffs = listHandoffsFor(SESSION_ID);
    expect(handoffs).toHaveLength(1);
    const payload = readHandoffPayload(handoffs[0]!.id);
    expect(payload['approvedPlan']).toBe('## 登录方案\n- 新增登录接口\n- 补充单测');
    expect(payload['sourceIntent']).toBe('确认执行已批准方案并开始实施');
  });

  it('grill 决策交给接待层 clarify 模式，通过 AskUserQuestion 工具澄清而不是纯文本问卷', async () => {
    mockRouterDecision('GRILL', { reason: '高风险架构与数据迁移' });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '重构整个系统架构并把数据迁移到 Postgres',
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'grill-answer' });
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(0);
    expect(runSessionInBackgroundMock).toHaveBeenCalledTimes(1);
    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        userId: USER_ID,
        requestData: expect.objectContaining({
          dialogueMode: 'clarify',
          message: '重构整个系统架构并把数据迁移到 Postgres',
        }),
      }),
    );
  });

  it('路由超时信号透传给 workflow LLM', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    let receivedSignal: AbortSignal | undefined;
    llmObject.mockImplementationOnce(
      async (config: { toolName?: string; signal?: AbortSignal }) => {
        receivedSignal = config.signal;
        return {
          ...defaultReceptionDecision({ decision: 'clarify', reason: '意图不明确', depth: null }),
        };
      },
    );

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '这个请求',
      persistUserMessage: false,
      persistAckMessage: false,
    });

    expect(result.reason).toBe('clarify-needed');
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal?.aborted).toBe(false);
  });

  it('并发编排同一 reception 会话时只创建一条 handoff（in-flight 守卫，防并行 pm1 链路）', async () => {
    // 无 LLM 配置：body 在 await resolveAuxiliaryLlmConfig 后立刻返回 no-llm-config。
    // 第一次调用同步取得 in-flight 守卫后在该 await 处让出事件循环；第二次调用同步
    // 跑到守卫检查时发现已被占用，确定性地返回 orchestration-in-flight——不会越过
    // active-handoff 的 TOCTOU 窗口再创建第二条 reception→pm1 handoff。
    delete process.env['AI_API_BASE_URL'];
    delete process.env['AI_API_KEY'];
    delete process.env['AI_DEFAULT_MODEL'];
    delete process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_API_BASE_URL'];
    delete process.env['ANTHROPIC_API_KEY'];
    delete process.env['LLM_API_KEY'];
    delete process.env['LLM_API_BASE_URL'];
    delete process.env['AUXILIARY_LLM_API_KEY'];
    delete process.env['AUXILIARY_LLM_API_BASE_URL'];

    const [first, second] = await Promise.all([
      orchestrator.orchestrateReceptionInput({
        userId: USER_ID,
        receptionSessionId: SESSION_ID,
        userIntent: '帮我重构这个后端模块',
        persistUserMessage: false,
        persistAckMessage: true,
      }),
      orchestrator.orchestrateReceptionInput({
        userId: USER_ID,
        receptionSessionId: SESSION_ID,
        userIntent: '帮我重构这个后端模块',
        persistUserMessage: false,
        persistAckMessage: true,
      }),
    ]);

    const inFlightRejections = [first, second].filter(
      (r) => r.reason === 'orchestration-in-flight',
    );
    // 恰好一个被 in-flight 守卫挡下（另一个进入 body，因无 LLM 配置返回 no-llm-config）。
    expect(inFlightRejections).toHaveLength(1);
    // 两者都没真正创建 handoff（无 LLM 配置），但关键不变量是：第二个被守卫确定性挡下，
    // 绝不会与第一个并行越过 active-handoff 检查去 createHandoff。
    expect([first, second].some((r) => r.triggered)).toBe(false);
    // 守卫分支必须写入 ack（persistAck 默认 true 时不能再引用已删除的旧常量）。
    expect(
      listSessionTextParts(SESSION_ID).some((text) => text.includes('稍后会自动继续处理')),
    ).toBe(true);
  }, 10_000);

  it('空项目首次真实任务前写入初始化状态提示，并继续派发 handoff', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    const root = mkdtempSync(join(tmpdir(), 'openawork-orch-empty-'));
    workspaceRoots.push(root);
    const workingRoot = join(root, 'empty-project');
    mkdirSync(workingRoot, { recursive: true });
    await seedEmptyReceptionWithInit('s-orch-empty', workingRoot);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: 's-orch-empty',
      userIntent: '帮我创建一个任务看板',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result.triggered).toBe(true);
    const texts = listSessionTextParts('s-orch-empty');
    expect(texts.some((text) => text.includes('空项目') && text.includes('准备项目记忆'))).toBe(
      true,
    );
    expect(texts.some((text) => text.includes('团队开始接管'))).toBe(true);

    const handoffs = dbModule.sqliteAll<{ id: string }>(
      `SELECT id FROM handoff_records WHERE from_session_id = ? AND to_role_layer = 'pm1'`,
      ['s-orch-empty'],
    );
    expect(handoffs).toHaveLength(1);
  }, 10_000);

  it('输入过短触发 clarify 时写入专用提示文案', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '嗯',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result.triggered).toBe(false);
    expect(result.reason).toBe('clarify-needed');

    const texts = listSessionTextParts(SESSION_ID);
    expect(texts.some((text) => text.includes('输入的内容太少了'))).toBe(true);
    expect(texts.some((text) => text.includes('帮我解释 XX'))).toBe(true);
    expect(texts.some((text) => text.includes('路由判断'))).toBe(false);
  });

  it('路由 LLM 失败时写入结构化失败提示，而不是要求用户补充信息', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    llmObject.mockRejectedValueOnce(new Error('upstream 503'));

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '这个请求',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result.triggered).toBe(false);
    expect(result.reason).toBe('clarify-needed');
    const texts = listSessionTextParts(SESSION_ID);
    const ack = texts.find((text) => text.includes('意图路由调用失败'));
    expect(ack).toBeTruthy();
    expect(ack).toContain('**原因**');
    expect(ack).toContain('**下一步**');
    expect(ack).toContain('_技术详情：upstream 503_');
    expect(ack).not.toContain('我需要更多信息才能帮你');
  });

  it('「继续」由 AI 判定 RESUME 后续接，并把上一轮原任务目标带回规划层', async () => {
    mockRouterDecision('RESUME', { reason: '用户要求继续未完成任务', continueExistingTask: true });
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);
    const failedHandoff = handoffStore.createHandoff({
      userId: USER_ID,
      fromSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: {
        sourceIntent: '给登录页加验证码',
        rewrittenIntent: '给登录页增加图形验证码并补测试',
      },
    });
    handoffStore.claimHandoff({ handoffId: failedHandoff.id, claimToken: 'tok-resume-test' });
    handoffStore.startHandoff({
      handoffId: failedHandoff.id,
      claimToken: 'tok-resume-test',
      toSessionId: SESSION_ID,
    });
    handoffStore.failHandoff({
      handoffId: failedHandoff.id,
      claimToken: 'tok-resume-test',
      reason: 'planning-generation-failed: T005 标题格式错误；需要用户介入',
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '继续',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result.triggered).toBe(true);
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(2);
    expect(handoffStore.getHandoff({ userId: USER_ID, handoffId: failedHandoff.id })?.state).toBe(
      'cancelled',
    );
    const createdRows = dbModule.sqliteAll<{ payload_json: string }>(
      `SELECT payload_json FROM handoff_records WHERE from_session_id = ? AND id != ?`,
      [SESSION_ID, failedHandoff.id],
    );
    expect(createdRows).toHaveLength(1);
    const payload = JSON.parse(createdRows[0]!.payload_json) as Record<string, unknown>;
    expect(payload['isResume']).toBe(true);
    expect(payload['sourceIntent']).toBe('给登录页加验证码');
    expect(String(payload['rewrittenIntent'])).toContain(
      '原任务目标：给登录页增加图形验证码并补测试',
    );
    expect(payload['resumeGoal']).toBe('给登录页增加图形验证码并补测试');
    const texts = listSessionTextParts(SESSION_ID);
    expect(texts.some((text) => text.includes('续接上次未完成'))).toBe(true);
    expect(texts.some((text) => text.includes('原任务目标'))).toBe(true);
    expect(texts.some((text) => text.includes('我需要更多信息才能帮你'))).toBe(false);
  });

  it('仅 executor handoff 活跃时，续接回溯历史 intake 而非取子任务 goal', async () => {
    mockRouterDecision('RESUME', { reason: '用户要求继续', continueExistingTask: true });
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);
    const children = seedResumeChildSessions('s-orch-history');
    createCompletedReceptionHandoff({
      payload: {
        sourceIntent: '实现订单支付功能',
        rewrittenIntent: '实现订单支付功能并补齐测试',
      },
      toSessionId: children.pm1,
    });
    createRunningExecutorHandoff({
      fromSessionId: children.pm2,
      goal: '子任务：给支付按钮加 loading',
      toSessionId: children.exec,
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '继续',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result.triggered).toBe(true);
    const payload = readHandoffPayload(result.handoffId!);
    expect(payload['isResume']).toBe(true);
    expect(payload['sourceIntent']).toBe('实现订单支付功能');
    expect(payload['resumeGoal']).toBe('实现订单支付功能并补齐测试');
    expect(payload['resumeGoal']).not.toBe('子任务：给支付按钮加 loading');
    expect(String(payload['rewrittenIntent'])).toContain('原任务目标：实现订单支付功能并补齐测试');
    expect(String(payload['rewrittenIntent'])).not.toContain('子任务：给支付按钮加 loading');
  });

  it('连续两次「继续」续接后原任务目标仍保留，不会退化成续接命令字面量', async () => {
    mockRouterDecision('RESUME', { reason: '用户要求继续', continueExistingTask: true });
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);
    const children = seedResumeChildSessions('s-orch-resume-twice');
    createCompletedReceptionHandoff({
      payload: { sourceIntent: '实现 X', rewrittenIntent: '实现 X' },
      toSessionId: children.pm1,
    });
    createRunningExecutorHandoff({
      fromSessionId: children.pm2,
      goal: '子任务：修一个按钮样式',
      toSessionId: children.exec,
    });

    const first = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '继续',
      persistUserMessage: false,
      persistAckMessage: false,
    });
    expect(first.triggered).toBe(true);
    const firstPayload = readHandoffPayload(first.handoffId!);
    expect(firstPayload['sourceIntent']).toBe('实现 X');
    expect(firstPayload['resumeGoal']).toBe('实现 X');

    // 让第一次续接 handoff 结束，允许发起第二次续接。
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'completed', completed_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ?`,
      [first.handoffId!],
    );

    const second = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '继续',
      persistUserMessage: false,
      persistAckMessage: false,
    });
    expect(second.triggered).toBe(true);
    const secondPayload = readHandoffPayload(second.handoffId!);
    expect(secondPayload['isResume']).toBe(true);
    expect(secondPayload['sourceIntent']).toBe('实现 X');
    expect(secondPayload['resumeGoal']).toBe('实现 X');
    expect(secondPayload['sourceIntent']).not.toBe('继续');
    expect(secondPayload['resumeGoal']).not.toBe('继续');
  });

  it('无可用历史意图时不以「继续」覆盖 sourceIntent，重复续接也不产生命令字面量目标', async () => {
    mockRouterDecision('RESUME', { reason: '用户要求继续', continueExistingTask: true });
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);
    const legacy = handoffStore.createHandoff({
      userId: USER_ID,
      fromSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: {},
    });
    handoffStore.claimHandoff({ handoffId: legacy.id, claimToken: 'tok-empty-intent' });
    handoffStore.startHandoff({
      handoffId: legacy.id,
      claimToken: 'tok-empty-intent',
      toSessionId: SESSION_ID,
    });
    handoffStore.failHandoff({
      handoffId: legacy.id,
      claimToken: 'tok-empty-intent',
      reason: 'payload-missing',
    });

    const first = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '继续',
      persistUserMessage: false,
      persistAckMessage: false,
    });
    expect(first.triggered).toBe(true);
    const firstPayload = readHandoffPayload(first.handoffId!);
    expect(firstPayload['sourceIntent']).not.toBe('继续');
    expect(firstPayload['resumeGoal']).not.toBe('继续');

    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = 'no-target', updated_at = datetime('now')
        WHERE id = ?`,
      [first.handoffId!],
    );
    const second = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '重试',
      persistUserMessage: false,
      persistAckMessage: false,
    });
    expect(second.triggered).toBe(true);
    const secondPayload = readHandoffPayload(second.handoffId!);
    expect(secondPayload['sourceIntent']).not.toBe('重试');
    expect(secondPayload['resumeGoal']).not.toBe('重试');
  });

  it('纯新会话的「继续」没有可恢复工作时不会伪造续接 handoff', async () => {
    mockRouterDecision('RESUME', { reason: '用户要求继续', continueExistingTask: true });
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '继续',
      persistUserMessage: false,
      persistAckMessage: true,
      autoRunInit: false,
    });

    // AI 判了 RESUME 但没有可续接工作时，按普通新任务处理，不得伪造 isResume 标记。
    expect(result.triggered).toBe(true);
    const handoffs = listHandoffsFor(SESSION_ID);
    expect(handoffs).toHaveLength(1);
    expect(readHandoffPayload(handoffs[0]!.id)['isResume']).not.toBe(true);
    expect(listSessionTextParts(SESSION_ID).join('\n')).toContain('当前没有未完成的任务可以续接');
  });

  it('路由 LLM 失败时不按关键词自动续接，安全澄清并保留失败原因', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);
    const failedHandoff = handoffStore.createHandoff({
      userId: USER_ID,
      fromSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: {
        sourceIntent: '给登录页加验证码',
        rewrittenIntent: '给登录页增加图形验证码并补测试',
      },
    });
    handoffStore.claimHandoff({ handoffId: failedHandoff.id, claimToken: 'tok-resume-cue' });
    handoffStore.startHandoff({
      handoffId: failedHandoff.id,
      claimToken: 'tok-resume-cue',
      toSessionId: SESSION_ID,
    });
    handoffStore.failHandoff({
      handoffId: failedHandoff.id,
      claimToken: 'tok-resume-cue',
      reason: 'planning-generation-failed: 生成超时；需要用户介入',
    });
    llmObject.mockRejectedValueOnce(new Error('router LLM timeout (8s)'));

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '上次那个弄完它',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'clarify-needed' });
    // 只有原失败 handoff，没有伪造新的续接 handoff
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
    const texts = listSessionTextParts(SESSION_ID);
    expect(texts.some((text) => text.includes('意图路由调用失败'))).toBe(true);
    expect(texts.some((text) => text.includes('续接上次未完成'))).toBe(false);
    expect(texts.some((text) => text.includes('我需要更多信息才能帮你'))).toBe(false);
  });

  it('意图改写辅助 LLM prompt 注入 reception 可读工作区知识', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID }),
      SESSION_ID,
    ]);
    memoryStore.createMemory(USER_ID, {
      key: 'knowledge:reception-only',
      roleLayers: ['reception'],
      source: 'manual',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      type: 'project_context',
      value: '接待层改写模型必须使用的工作区知识。',
    });
    memoryStore.createMemory(USER_ID, {
      key: 'knowledge:pm1-only',
      roleLayers: ['pm1'],
      source: 'manual',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      type: 'project_context',
      value: 'PM1 专用知识不应进入接待层改写模型。',
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '优化代码中的团队知识图谱展示和入库流程',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistUserMessage: false,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const rewritePrompt = rewritePromptText();
    expect(rewritePrompt).toContain('workspace-knowledge:reception');
    expect(rewritePrompt).toContain('接待层改写模型必须使用的工作区知识。');
    expect(rewritePrompt).not.toContain('PM1 专用知识不应进入接待层改写模型。');
  }, 10_000);

  it('意图改写被历史任务线带偏时回退为原始意图，仍走执行型轻量路径', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    mockRouterDecision('ORCHESTRATE', {
      reason: '用户要求本地部署',
      directExecutionOperation: true,
    });
    rewriteDecisionResponse = {
      rewrittenIntent: '续接工作区已有部署任务线，补齐门禁脚本与证据矩阵归档',
      recommendedRole: 'planner',
      recommendedNextStep: '派发旧任务线',
      preservesOriginalGoal: false,
      directExecutionOperation: false,
    };

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '本地docker部署',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistUserMessage: false,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const handoffs = listHandoffsFor(SESSION_ID);
    expect(handoffs).toHaveLength(1);
    const payload = readHandoffPayload(handoffs[0]!.id);
    expect(payload['rewrittenIntent']).toBe('本地docker部署');
    expect(payload['recommendedRole']).toBe('executor');
    expect(String(payload['recommendedNextStep'])).not.toContain('旧任务线');
    expect(payload['executionFastPath']).toBe(true);
  }, 10_000);

  it('原始意图未命中但改写结果收敛为执行操作时也标记 executionFastPath', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    mockRouterDecision('ORCHESTRATE', {
      reason: '测试环境部署',
      directExecutionOperation: false,
    });
    rewriteDecisionResponse = {
      rewrittenIntent: '在测试环境执行 docker compose up 部署服务并验证结果',
      recommendedRole: 'planner',
      recommendedNextStep: '派发执行',
      preservesOriginalGoal: true,
      directExecutionOperation: true,
    };

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '部署到测试环境',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistUserMessage: false,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const handoffs = listHandoffsFor(SESSION_ID);
    expect(handoffs).toHaveLength(1);
    const payload = readHandoffPayload(handoffs[0]!.id);
    expect(payload['executionFastPath']).toBe(true);
  }, 10_000);

  it('直接执行型需求（本地 docker 部署）在 handoff payload 标记 executionFastPath', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    mockRouterDecision('ORCHESTRATE', {
      reason: '用户要求本地部署',
      directExecutionOperation: true,
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '本地docker部署',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistUserMessage: false,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const handoffs = listHandoffsFor(SESSION_ID);
    expect(handoffs).toHaveLength(1);
    const payload = readHandoffPayload(handoffs[0]!.id);
    expect(payload['executionFastPath']).toBe(true);
  }, 10_000);

  it('新执行目标的意图改写不注入工作区旧任务线，避免被历史任务清单劫持', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    const root = mkdtempSync(join(tmpdir(), 'openawork-orch-old-line-'));
    workspaceRoots.push(root);
    const docsDir = join(root, '.agentdocs');
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(
      join(docsDir, 'tasks.md'),
      [
        '# 任务清单',
        '- [ ] T001 [KIND:build] [SURFACE:backend] [scripts/deploy-gate.sh] 补齐旧任务线门禁脚本 - 通过',
        '- [ ] T002 [KIND:verify] [SURFACE:workflow] [docs/verification/x.md] 归档旧任务线证据 - 通过',
      ].join('\n'),
    );
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID, workingDirectory: root }),
      SESSION_ID,
    ]);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '部署到本地 Docker',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistUserMessage: false,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const rewritePrompt = rewritePromptText();
    expect(rewritePrompt).toBeTruthy();
    expect(rewritePrompt).not.toContain('工作区任务自动识别结果');
    expect(rewritePrompt).not.toContain('补齐旧任务线门禁脚本');
    expect(rewritePrompt).toContain('保持原始目标（强约束）');
    expect(rewritePrompt).toContain('不得把「部署 / 运行」改写成补文档');
    expect(rewritePrompt).toContain('不复用历史任务线的范围与验收标准');
  }, 10_000);

  it('明确执行现有任务时仍把工作区任务快照注入改写 prompt', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    const root = mkdtempSync(join(tmpdir(), 'openawork-orch-resume-line-'));
    workspaceRoots.push(root);
    const docsDir = join(root, '.agentdocs');
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(
      join(docsDir, 'tasks.md'),
      [
        '# 任务清单',
        '- [ ] T001 [KIND:build] [SURFACE:backend] [scripts/deploy-gate.sh] 补齐旧任务线门禁脚本 - 通过',
      ].join('\n'),
    );
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID, workingDirectory: root }),
      SESSION_ID,
    ]);

    mockRouterDecision('ORCHESTRATE', {
      reason: '用户要求执行现有任务清单',
      continueExistingTask: true,
    });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '执行任务清单',
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistUserMessage: false,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const rewritePrompt = rewritePromptText();
    expect(rewritePrompt).toBeTruthy();
    expect(rewritePrompt).toContain('工作区任务自动识别结果');
    expect(rewritePrompt).toContain('补齐旧任务线门禁脚本');
  }, 10_000);

  it('意图改写 prompt 注入主对话历史，并排除本轮输入', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const baseTime = Date.now() - 10_000;
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '我想给登录页加一个图形验证码' }],
      clientRequestId: 'history-turn-1',
      createdAt: baseTime,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '好的，我先看看登录页的现有实现。' }],
      clientRequestId: 'history-turn-1',
      createdAt: baseTime + 1000,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '顺便把按钮样式改成深色主题' }],
      clientRequestId: 'history-turn-2',
      createdAt: baseTime + 2000,
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '帮我实现这个登录页面',
      streamClientRequestId: 'history-current-turn',
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const rewritePrompt = rewritePromptText();
    expect(rewritePrompt).toBeTruthy();
    expect(rewritePrompt).toContain('对话历史');
    expect(rewritePrompt).toContain('我想给登录页加一个图形验证码');
    expect(rewritePrompt).toContain('好的，我先看看登录页的现有实现。');
    expect(rewritePrompt).toContain('顺便把按钮样式改成深色主题');
    const historyStart = rewritePrompt.indexOf('对话历史（与普通会话使用同一份活跃历史');
    expect(historyStart).toBeGreaterThanOrEqual(0);
    const historySection = rewritePrompt.slice(
      historyStart,
      rewritePrompt.indexOf('请调用工具返回结构化字段'),
    );
    expect(historySection).not.toContain('帮我实现这个登录页面');
  }, 10_000);

  it('路由与改写复用同一轮历史快照，不把路由期间到达的后续消息混入本轮', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const baseTime = Date.now() - 10_000;
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '之前确认要加图形验证码' }],
      clientRequestId: 'snapshot-history-1',
      createdAt: baseTime,
    });

    let routePrompt = '';
    let rewritePrompt = '';
    llmObject.mockImplementationOnce(async (config: { toolName?: string; prompt?: string }) => {
      routePrompt = config.prompt ?? '';
      appendSessionMessageV2({
        sessionId: SESSION_ID,
        userId: USER_ID,
        role: 'user',
        content: [{ type: 'text', text: '并发到达的后续消息不应进入本轮' }],
        clientRequestId: 'snapshot-concurrent-turn',
        createdAt: Date.now(),
      });
      return { ...defaultReceptionDecision({ reason: '测试快照' }) };
    });
    llmObject.mockImplementationOnce(async (config: { toolName?: string; prompt?: string }) => {
      rewritePrompt = config.prompt ?? '';
      return {
        rewrittenIntent: '实现登录页',
        recommendedRole: 'planner',
        recommendedNextStep: '派发执行',
        preservesOriginalGoal: true,
        directExecutionOperation: false,
      };
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '这个请求',
      streamClientRequestId: 'snapshot-current-turn',
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    expect(routePrompt).toContain('之前确认要加图形验证码');
    expect(routePrompt).not.toContain('并发到达的后续消息不应进入本轮');
    expect(rewritePrompt).toContain('之前确认要加图形验证码');
    expect(rewritePrompt).not.toContain('并发到达的后续消息不应进入本轮');
  }, 10_000);

  it('路由 LLM prompt 在没有未完成任务时也包含主对话历史', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const baseTime = Date.now() - 10_000;
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '我们刚聊到登录页的验证码' }],
      clientRequestId: 'route-history-1',
      createdAt: baseTime,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '是的，之前确认用图形验证码。' }],
      clientRequestId: 'route-history-1',
      createdAt: baseTime + 1000,
    });

    let routePrompt = '';
    llmObject.mockImplementationOnce(async (config: { toolName?: string; prompt?: string }) => {
      routePrompt = config.prompt ?? '';
      return {
        ...defaultReceptionDecision({ decision: 'clarify', reason: '测试用澄清', depth: null }),
      };
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '这个请求',
      streamClientRequestId: 'route-current-turn',
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.reason).toBe('clarify-needed');
    expect(routePrompt).toContain('历史任务上下文');
    expect(routePrompt).toContain('当前没有未完成的历史任务。');
    expect(routePrompt).toContain('对话历史');
    expect(routePrompt).toContain('我们刚聊到登录页的验证码');
    expect(routePrompt).toContain('是的，之前确认用图形验证码。');
    const routeHistoryStart = routePrompt.indexOf('历史任务上下文：\n');
    expect(routeHistoryStart).toBeGreaterThanOrEqual(0);
    const historySection = routePrompt.slice(routeHistoryStart, routePrompt.indexOf('用户输入：'));
    expect(historySection).not.toContain('这个请求');
  }, 10_000);

  it('意图改写失败时 ack 透出上游真实原因、模型与上游地址，而非只提示重试', async () => {
    process.env['AI_API_BASE_URL'] = 'https://relay.example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'qwen-test';

    const relayDetail =
      '全局密钥已绑定 14 个节点，存在可支持模型 qwen-test 的有效订单，但对应节点上游配置不可用';
    const upstreamError = Object.assign(
      new Error(`RequestExecutor.execute: Provider request failed with HTTP 403: ${relayDetail}`),
      {
        reason: {
          _tag: 'Authentication',
          kind: 'insufficient-permissions',
          message: relayDetail,
          http: { response: { status: 403 } },
        },
        retryable: false,
      },
    );

    const original = llmObject.getMockImplementation();
    llmObject.mockImplementation(async (config: { toolName?: string }) => {
      if (config.toolName === 'submit_reception_decision') {
        return { ...defaultReceptionDecision({ reason: '明确实现需求' }) };
      }
      throw upstreamError;
    });
    try {
      const result = await orchestrator.orchestrateReceptionInput({
        userId: USER_ID,
        receptionSessionId: SESSION_ID,
        userIntent: '帮我实现一个登录页面',
        persistUserMessage: false,
        persistAckMessage: true,
        autoRunInit: false,
      });

      expect(result.triggered).toBe(false);
      expect(result.reason).toBe('llm-failed');

      const ack = listSessionTextParts(SESSION_ID).join('\n');
      // 真实原因（上游原话 + 状态码）必须可见
      expect(ack).toContain(relayDetail);
      expect(ack).toContain('403');
      expect(ack).not.toContain('Provider request failed with HTTP');
      // 必须指出是哪家平台的哪个模型出的问题，便于用户直接去修配置
      expect(ack).toContain('`qwen-test`');
      expect(ack).toContain('relay.example.test');
      // 配置类错误不得再引导用户「稍后重试」
      expect(ack).not.toContain('稍后重试');
      expect(ack).toContain('重试是否有效：否');

      const handoffs = dbModule.sqliteAll<{ id: string }>(
        `SELECT id FROM handoff_records WHERE from_session_id = ?`,
        [SESSION_ID],
      );
      expect(handoffs).toHaveLength(0);
    } finally {
      if (original) {
        llmObject.mockImplementation(original);
      }
    }
  }, 10_000);

  it('图片需求经过澄清确认后仍把原图交给PM1与意图改写模型', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    const inputParts = [
      {
        type: 'input_image' as const,
        imageUrl: 'data:image/png;base64,aW1hZ2U=',
        mimeType: 'image/png',
      },
    ];
    const intent = '按截图重构整个系统架构';
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: intent }, ...inputParts],
      clientRequestId: 'image-origin',
    });
    const grill = await import('../../handoff/runner/reception-grill-runner.js');
    grill.persistReceptionGrill(SESSION_ID, grill.startReceptionGrill(intent), intent, [
      'image-origin',
    ]);
    const extraParts = [
      {
        type: 'input_image' as const,
        imageUrl: 'data:image/png;base64,ZXh0cmE=',
        mimeType: 'image/png',
      },
    ];
    await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '',
      inputParts: extraParts,
      streamClientRequestId: 'image-extra',
      persistAckMessage: false,
    });
    await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '1. 改单文件；2. 无约束；3. 代码变更；4. 测试通过',
      persistAckMessage: false,
    });
    await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '确认',
      persistAckMessage: false,
      autoRunInit: false,
    });
    const row = dbModule.sqliteGet<{ payload_json: string }>(
      'SELECT payload_json FROM handoff_records WHERE from_session_id = ? LIMIT 1',
      [SESSION_ID],
    );
    const expectedImages = [...inputParts, ...extraParts];
    expect(JSON.parse(row?.payload_json ?? '{}')).toMatchObject({ inputParts: expectedImages });
    const rewriteCall = llmObject.mock.calls.find(
      (call) =>
        (call[0] as { toolName?: string }).toolName === 'submit_intent_rewrite' &&
        Array.isArray((call[0] as { inputParts?: unknown[] }).inputParts),
    );
    expect(rewriteCall).toBeTruthy();
    expect((rewriteCall![0] as { inputParts?: unknown[] }).inputParts).toEqual(expectedImages);
  });

  it('确认后把已确认共识写入 handoff payload，并跳过重复路由（P4）', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    const intent = '把数据迁移到 Postgres';
    const grill = await import('../../handoff/runner/reception-grill-runner.js');
    const awaiting = grill.advanceReceptionGrill({
      state: grill.startReceptionGrill(intent),
      reply: '1. 改单文件；2. 无约束；3. 代码变更；4. 测试通过',
    }).state;
    grill.persistReceptionGrill(SESSION_ID, awaiting, intent);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '确认',
      persistUserMessage: false,
      persistAckMessage: true,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    // 确认后的 intent 仍是高影响措辞；若重跑路由会再次进入 grill，故必须以 orchestrate 收口。
    expect(findStructuredConfig('submit_intent_rewrite')).toBeTruthy();
    expect(findStructuredConfig('submit_reception_decision')).toBeUndefined();

    const row = dbModule.sqliteGet<{ payload_json: string }>(
      `SELECT payload_json FROM handoff_records WHERE from_session_id = ? ORDER BY created_at DESC LIMIT 1`,
      [SESSION_ID],
    );
    const payload = JSON.parse(row?.payload_json ?? '{}') as Record<string, unknown>;
    const confirmation = payload['grillConfirmation'] as
      | { kind?: string; intent?: string; answers?: Array<{ nodeId: string; answer: string }> }
      | undefined;
    expect(confirmation?.kind).toBe('reception-confirmed');
    expect(confirmation?.intent).toBe(intent);
    expect(confirmation?.answers).toContainEqual({ nodeId: 'goal', answer: '改单文件' });

    expect(grill.readReceptionGrill(SESSION_ID)).toBeNull();
  }, 10_000);

  it('耗尽后回复「按推荐项继续」→ handoff 携带 grillConfirmation，pm1 不再重问', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    const intent = '把数据迁移到 Postgres';
    await seedExhaustedGrill(SESSION_ID, intent);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '按推荐项继续',
      persistUserMessage: false,
      persistAckMessage: true,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);

    const row = dbModule.sqliteGet<{ payload_json: string }>(
      `SELECT payload_json FROM handoff_records WHERE from_session_id = ? ORDER BY created_at DESC LIMIT 1`,
      [SESSION_ID],
    );
    const payload = JSON.parse(row?.payload_json ?? '{}') as Record<string, unknown>;

    const { readGrillConfirmation } =
      await import('../../handoff/capability/grill-confirmation.js');
    const confirmation = readGrillConfirmation(payload);
    expect(confirmation?.kind).toBe('reception-confirmed');
    expect(confirmation?.intent).toBe(intent);
    expect(confirmation?.answers).toContainEqual({ nodeId: 'goal', answer: '改单文件' });
    if (!confirmation) {
      throw new Error('handoff payload 缺少 grillConfirmation');
    }

    const { buildConfirmedPm1GrillSeed } = await import('../../handoff/runner/pm1-grill-runner.js');
    const { computeFrontier } = await import('@openAwork/agent-core');
    const pm1Seed = buildConfirmedPm1GrillSeed(intent, confirmation);
    expect(typeof pm1Seed.confirmedAt).toBe('number');
    expect(computeFrontier(pm1Seed)).toHaveLength(0);

    const grill = await import('../../handoff/runner/reception-grill-runner.js');
    expect(grill.readReceptionGrill(SESSION_ID)).toBeNull();
  }, 10_000);

  it('耗尽后回复「取消」→ 清空 grill、写确认、不创建 handoff', async () => {
    const intent = '把数据迁移到 Postgres';
    await seedExhaustedGrill(SESSION_ID, intent);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '取消',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'grill-cancelled' });

    const grill = await import('../../handoff/runner/reception-grill-runner.js');
    expect(grill.readReceptionGrill(SESSION_ID)).toBeNull();
    expect(listSessionTextParts(SESSION_ID).some((text) => text.includes('已取消'))).toBe(true);
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(0);
  }, 10_000);

  it('耗尽后回复无关文本 → 仍 exhausted，不创建 handoff，不写 confirmedAt', async () => {
    const intent = '把数据迁移到 Postgres';
    await seedExhaustedGrill(SESSION_ID, intent);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '今天天气不错',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result).toMatchObject({ triggered: false, reason: 'grill-exhausted' });

    const grill = await import('../../handoff/runner/reception-grill-runner.js');
    const restored = grill.readReceptionGrill(SESSION_ID);
    expect(restored).not.toBeNull();
    expect(restored?.state.confirmedAt).toBeUndefined();
    expect(listSessionTextParts(SESSION_ID).some((text) => text.includes('先暂停澄清'))).toBe(true);
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(0);
  }, 10_000);

  it('不变量：用户未显式确认时永不获得 handoff', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';

    const intent = '把数据迁移到 Postgres';
    const grill = await import('../../handoff/runner/reception-grill-runner.js');
    const awaiting = grill.advanceReceptionGrill({
      state: grill.startReceptionGrill(intent),
      reply: '1. 改单文件；2. 无约束；3. 代码变更；4. 测试通过',
    }).state;
    grill.persistReceptionGrill(SESSION_ID, awaiting, intent);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '这个我想想再说',
      persistUserMessage: false,
      persistAckMessage: true,
    });

    expect(result.triggered).toBe(false);
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(0);
    expect(grill.readReceptionGrill(SESSION_ID)?.state.confirmedAt).toBeUndefined();
  }, 10_000);
});

// ─── 入站确定性业务拒绝收口 ────────────────────────────────────────────────
describe('入站确定性业务拒绝收口', () => {
  async function readOutcome(inboundId: string): Promise<Record<string, unknown>> {
    const row = dbModule.sqliteGet<{ outcome_json: string | null }>(
      'SELECT outcome_json FROM team_inbound_outbox WHERE inbound_id = ?',
      [inboundId],
    );
    expect(row?.outcome_json).toBeTruthy();
    return JSON.parse(row!.outcome_json!) as Record<string, unknown>;
  }

  it('grill 确认时图片超过 20 张：记录确定性结果，重放不再写 ack', async () => {
    await seedGrillAtConfirmation(SESSION_ID, '把需求图拼成海报');
    const inputParts = Array.from({ length: 21 }, (_, index) => ({
      type: 'input_image' as const,
      imageUrl: `https://example.test/poster-${index}.png`,
    }));
    const submitted = await submitReceptionInbound('grill-too-many-images', {
      text: '可以',
      inputParts,
    });

    const first = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '可以',
      inputParts,
      streamClientRequestId: 'grill-too-many-images',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(first).toMatchObject({ triggered: false, reason: 'too-many-images' });
    expect(await readOutcome(submitted.record.id)).toMatchObject({
      triggered: false,
      reason: 'too-many-images',
    });

    const replay = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '可以',
      inputParts,
      streamClientRequestId: 'grill-too-many-images',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(replay).toMatchObject({ triggered: false, reason: 'too-many-images' });
    expect(
      listSessionTextParts(SESSION_ID).filter((text) => text.includes('本次需求图片超过20张')),
    ).toHaveLength(1);
  });

  it('原始图片消息不可用：记录确定性结果，重放不再写 ack', async () => {
    await seedGrillAtConfirmation(SESSION_ID, '按图实现页面', ['missing-image-source']);
    const submitted = await submitReceptionInbound('grill-image-missing', { text: '可以' });

    const first = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '可以',
      streamClientRequestId: 'grill-image-missing',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(first).toMatchObject({ triggered: false, reason: 'image-source-unavailable' });
    expect(await readOutcome(submitted.record.id)).toMatchObject({
      triggered: false,
      reason: 'image-source-unavailable',
    });

    const replay = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '可以',
      streamClientRequestId: 'grill-image-missing',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(replay).toMatchObject({ triggered: false, reason: 'image-source-unavailable' });
    expect(
      listSessionTextParts(SESSION_ID).filter((text) => text.includes('原始图片消息已不可用')),
    ).toHaveLength(1);
  });

  it.each([
    {
      name: '补充图片轮次超过 20 次（图片-only 输入）',
      requestId: 'grill-image-only-too-many-sources',
      userIntent: '',
      payloadText: undefined,
    },
    {
      name: '补充图片轮次超过 20 次（回答澄清时带回图片）',
      requestId: 'grill-reply-too-many-sources',
      userIntent: '1. 改单文件；2. 无约束；3. 代码变更；4. 测试通过',
      payloadText: '1. 改单文件；2. 无约束；3. 代码变更；4. 测试通过',
    },
  ])('$name：记录确定性结果，重放不再写 ack', async (scenario) => {
    const grill = await import('../../handoff/runner/reception-grill-runner.js');
    const sources = Array.from({ length: 20 }, (_, index) => `grill-source-${index}`);
    grill.persistReceptionGrill(
      SESSION_ID,
      grill.startReceptionGrill('补充图片任务'),
      '补充图片任务',
      sources,
    );
    const inputParts = [
      { type: 'input_image' as const, imageUrl: 'https://example.test/extra.png' },
    ];
    const submitted = await submitReceptionInbound(scenario.requestId, {
      ...(scenario.payloadText !== undefined ? { text: scenario.payloadText } : {}),
      inputParts,
    });

    const first = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: scenario.userIntent,
      inputParts,
      streamClientRequestId: scenario.requestId,
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(first).toMatchObject({ triggered: false, reason: 'too-many-image-sources' });
    expect(await readOutcome(submitted.record.id)).toMatchObject({
      triggered: false,
      reason: 'too-many-image-sources',
    });

    const replay = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: scenario.userIntent,
      inputParts,
      streamClientRequestId: scenario.requestId,
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(replay).toMatchObject({ triggered: false, reason: 'too-many-image-sources' });
    expect(
      listSessionTextParts(SESSION_ID).filter((text) => text.includes('图片补充轮次超过20次')),
    ).toHaveLength(1);
  });
});

// ─── T-17 深度可见与升级入口 ────────────────────────────────────────────────
describe('T-17 编排深度可见与升级', () => {
  beforeEach(() => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
  });

  it('L2 派发文案标注本次深度并给出升级入口', async () => {
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '实现订单提交接口并让前端调用',
      persistUserMessage: false,
      persistAckMessage: true,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const ack = listSessionTextParts(SESSION_ID).join('\n');
    expect(ack).toContain('本次按 L2');
    expect(ack).toContain('升级为完整流程');
  }, 10_000);

  it('L1 快车道文案标注不建规划派发，并给出升级入口', async () => {
    mockRouterDecision('ORCHESTRATE', { reason: '单文件文案改动', depth: 'L1' });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '修改登录按钮的文案',
      persistUserMessage: false,
      persistAckMessage: true,
      autoRunInit: false,
    });

    expect(result.reason).toBe('l1-fast-lane');
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(0);
    const ack = listSessionTextParts(SESSION_ID).join('\n');
    expect(ack).toContain('本次按 L1');
    expect(ack).toContain('未创建规划与派发');
    expect(ack).toContain('升级为完整流程');
  }, 10_000);

  it('用户要求升级时走完整流程（L3），不再进 L1 快车道', async () => {
    mockRouterDecision('ORCHESTRATE', {
      reason: '用户要求升级为完整流程',
      upgradeToFullWorkflow: true,
    });
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '升级为完整流程',
      persistUserMessage: false,
      persistAckMessage: true,
      autoRunInit: false,
    });

    expect(result.reason).not.toBe('l1-fast-lane');
    expect(listHandoffsFor(SESSION_ID)).toHaveLength(1);
    expect(runSessionInBackgroundMock).not.toHaveBeenCalled();
    const ack = listSessionTextParts(SESSION_ID).join('\n');
    expect(ack).toContain('本次按 L3');
  }, 10_000);

  it('升级时从当前进度续接：复用已有产物而非重新规划', async () => {
    mockRouterDecision('ORCHESTRATE', {
      reason: '用户要求升级为完整流程',
      upgradeToFullWorkflow: true,
    });
    // 子树里已有一项活跃任务 = 可续接的进度；它挂在子会话上，
    // 因此不会触发「本会话已有活跃 handoff」的提前返回。
    const childSessionId = 's-upgrade-pm1';
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: 'tw-upgrade' }),
      SESSION_ID,
    ]);
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, role_layer, state_status, team_parent_session_id)
       VALUES (?, ?, 'pm1', '{}', 'pm1', 'idle', ?)`,
      [childSessionId, USER_ID, SESSION_ID],
    );
    handoffStore.createHandoff({
      userId: USER_ID,
      fromSessionId: childSessionId,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '升级为完整流程',
      persistUserMessage: false,
      persistAckMessage: true,
      autoRunInit: false,
    });

    const created = dbModule.sqliteAll<{ payload_json: string }>(
      `SELECT payload_json FROM handoff_records WHERE from_session_id = ?`,
      [SESSION_ID],
    );
    expect(created).toHaveLength(1);
    const payload = JSON.parse(created[0]!.payload_json) as Record<string, unknown>;
    // 续接模式：PM1 被要求读取已有 spec/plan/tasks，不重新规划
    expect(payload['isResume']).toBe(true);
    expect(payload['resumeRootSessionId']).toBe(SESSION_ID);
    expect(result.handoffId).toBeTruthy();
  }, 10_000);

  it('深度判据不确定时保守按L2并记录可观测降级事件', async () => {
    const {
      __resetTeamRuntimeDiagnosticsForTesting,
      getTeamRuntimeIncidentSummary,
      listTeamRuntimeIncidents,
    } = await import('../../team/team-runtime-diagnostics-store.js');
    // 事件存储是进程级的：同文件其他用例也会产生降级事件，断言前先清空，
    // 否则本用例在单独运行与全量运行下结果不一致。
    __resetTeamRuntimeDiagnosticsForTesting();
    // 路由 AI 判定为 orchestrate 但未返回深度 → 进入深度兜底 AI；
    // 兜底模型同样未返回合法深度时必须保守降级为 L2 并可观测。
    mockRouterDecision('ORCHESTRATE', { reason: '需要执行操作', depth: null });
    depthDecisionResponse = { depth: 'unknown' };
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '执行',
      persistUserMessage: false,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const incidents = listTeamRuntimeIncidents({ userId: USER_ID }).filter(
      (incident) => incident.category === 'depth_degraded',
    );
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.code).toBe('depth-ai-uncertain');
    expect(incidents[0]?.context['depth']).toBe('L2');
    expect(getTeamRuntimeIncidentSummary({ userId: USER_ID }).depth_degraded).toBe(1);

    // 降级后的深度仍要随任务落库，面板才能解释「为什么走了完整流程」。
    const payload = JSON.parse(
      dbModule.sqliteGet<{ payload_json: string }>(
        `SELECT payload_json FROM handoff_records WHERE from_session_id = ?`,
        [SESSION_ID],
      )!.payload_json,
    ) as Record<string, unknown>;
    expect(payload['orchestrationDepth']).toBe('L2');
  }, 10_000);

  it('「升级依赖版本」这类真实开发任务不被误判为编排升级', async () => {
    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '升级依赖版本到最新',
      persistUserMessage: false,
      persistAckMessage: true,
      autoRunInit: false,
    });

    // 该输入的实际深度由改动面判据决定（触碰依赖/构建配置 → L3），
    // 关键是不能被「升级」两字走成用户显式升级而绕过判据。
    const ack = listSessionTextParts(SESSION_ID).join('\n');
    expect(ack).not.toContain('用户要求升级');
    expect(result.reason).not.toBe('l1-fast-lane');
  }, 10_000);

  it('长输入落盘后模型 prompt 使用文件索引，规则仍用原文且 handoff 保留原文', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    const root = mkdtempSync(join(tmpdir(), 'openawork-orch-long-input-'));
    workspaceRoots.push(root);
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID, workingDirectory: root }),
      SESSION_ID,
    ]);
    const middleMarker = 'RAW_MIDDLE_MARKER_9F3A';
    const longText = `# 长需求\n请实现一个登录页面。\n${'详细说明与验收标准。'.repeat(1500)}\n${middleMarker}\n${'后续补充细节。'.repeat(1500)}`;
    expect(longText.length).toBeGreaterThan(20000);

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: longText,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const rewritePrompt = rewritePromptText();
    expect(rewritePrompt).toBeTruthy();
    expect(rewritePrompt).toContain('[用户长输入已自动转为文件索引]');
    expect(rewritePrompt).toContain('.openAwork/user-input/user-input-');
    // 中间段被节选省略，且整段 prompt 有界（不再注入全文）。
    expect(rewritePrompt).not.toContain(middleMarker);
    expect(rewritePrompt.length).toBeLessThan(longText.length);
    expect(rewritePrompt.length).toBeLessThan(15000);

    const handoffs = listHandoffsFor(SESSION_ID);
    expect(handoffs).toHaveLength(1);
    const payload = readHandoffPayload(handoffs[0]!.id);
    // 原文仍完整保存在 payload 中（供规则门禁 / 重试 / 续接使用）。
    expect(payload['sourceIntent']).toBe(longText);
    const sourceIntentFile = readUserInputFileMeta({
      userInputFile: payload['sourceIntentFile'],
    });
    expect(sourceIntentFile).not.toBeNull();
    if (!sourceIntentFile) return;
    expect(readFileSync(join(root, sourceIntentFile.path), 'utf8')).toBe(longText);

    const { listMessagesWithParts } = await import('../../message/message-store-v2.js');
    const stored = listMessagesWithParts({ sessionId: SESSION_ID, userId: USER_ID }).find(
      (message) => message.info.role === 'user',
    );
    const textPart = stored?.parts.find((part) => part.type === 'text');
    expect(textPart?.type).toBe('text');
    if (textPart?.type !== 'text') return;
    expect(textPart.text).toBe(longText);
    expect(readUserInputFileMeta(textPart.metadata)).toEqual(sourceIntentFile);
  }, 10_000);

  it('userInputFile 与正文不匹配时按正文重新生成索引，不串用旧元数据', async () => {
    process.env['AI_API_BASE_URL'] = 'https://example.test/v1';
    process.env['AI_API_KEY'] = 'sk-test';
    process.env['AI_DEFAULT_MODEL'] = 'gpt-test';
    const root = mkdtempSync(join(tmpdir(), 'openawork-orch-stale-meta-'));
    workspaceRoots.push(root);
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ teamWorkspaceId: TEAM_WORKSPACE_ID, workingDirectory: root }),
      SESSION_ID,
    ]);
    const { writeUserInputFileToWorkspace } =
      await import('../../session/user-input-file-offload.js');
    const staleMeta = writeUserInputFileToWorkspace({
      workspaceRoot: root,
      text: '旧的长文本'.repeat(1200),
    });
    expect(staleMeta).not.toBeNull();
    if (!staleMeta) return;
    const longText = `# 新需求\n请实现订单导出。\n${'新的验收标准。'.repeat(1200)}`;

    const result = await orchestrator.orchestrateReceptionInput({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: longText,
      userInputFile: staleMeta,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      persistAckMessage: false,
      autoRunInit: false,
    });

    expect(result.triggered).toBe(true);
    const handoffs = listHandoffsFor(SESSION_ID);
    const payload = readHandoffPayload(handoffs[0]!.id);
    const meta = readUserInputFileMeta({ userInputFile: payload['sourceIntentFile'] });
    expect(meta).not.toBeNull();
    if (!meta) return;
    expect(meta.sha256).not.toBe(staleMeta.sha256);
    expect(meta.chars).toBe(longText.length);
    expect(readFileSync(join(root, meta.path), 'utf8')).toBe(longText);
  }, 10_000);
});

describe('buildReceptionConversationHistory', () => {
  it('只保留可读的 user/assistant 文本，排除本轮请求族、synthetic、错误消息、内部事件与工具输出', async () => {
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const { buildReceptionConversationHistory } =
      await import('../../handoff/runner/reception-conversation-history.js');
    const baseTime = Date.now() - 20_000;
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '第一轮问题' }],
      clientRequestId: 'history-filter-1',
      createdAt: baseTime,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '第一轮回答' }],
      clientRequestId: 'history-filter-1',
      createdAt: baseTime + 100,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '合成上下文不应出现', synthetic: true }],
      clientRequestId: 'history-filter-synthetic',
      createdAt: baseTime + 200,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '错误消息不应出现' }],
      clientRequestId: 'history-filter-error',
      createdAt: baseTime + 300,
      status: 'error',
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '内部事件不应出现' }],
      clientRequestId: 'assistant_event:filter-1',
      createdAt: baseTime + 400,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '本轮输入不应出现' }],
      clientRequestId: 'history-filter-current',
      createdAt: baseTime + 500,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '本轮派生 ack 不应出现' }],
      clientRequestId: 'history-filter-current:ack',
      createdAt: baseTime + 600,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '本轮派生中间输出不应出现' }],
      clientRequestId: 'history-filter-current:assistant:0',
      createdAt: baseTime + 700,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [
        { type: 'text', text: '我先读一下登录页文件。' },
        {
          type: 'tool_call',
          toolCallId: 'history-filter-tool',
          toolName: 'read',
          input: { path: 'login.tsx' },
        },
        {
          type: 'tool_result',
          toolCallId: 'history-filter-tool',
          toolName: 'read',
          output: '工具结果不应出现',
          isError: false,
        },
      ],
      clientRequestId: 'history-filter-tool-turn',
      createdAt: baseTime + 450,
    });
    const history = buildReceptionConversationHistory({
      sessionId: SESSION_ID,
      userId: USER_ID,
      excludeClientRequestId: 'history-filter-current',
    });

    expect(history).toContain('用户：第一轮问题');
    expect(history).toContain('助手：第一轮回答');
    expect(history).toContain('助手：我先读一下登录页文件。');
    expect(history).not.toContain('合成上下文不应出现');
    expect(history).not.toContain('错误消息不应出现');
    expect(history).not.toContain('内部事件不应出现');
    expect(history).not.toContain('本轮输入不应出现');
    expect(history).not.toContain('本轮派生 ack 不应出现');
    expect(history).not.toContain('本轮派生中间输出不应出现');
    expect(history).not.toContain('工具结果不应出现');
  });

  it('定位不到本轮消息时，仍按请求族排除本轮派生输出', async () => {
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const { buildReceptionConversationHistory } =
      await import('../../handoff/runner/reception-conversation-history.js');
    const baseTime = Date.now() - 10_000;
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '上一轮保留的对话' }],
      clientRequestId: 'history-fallback-prior',
      createdAt: baseTime,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '本轮派生输出不应出现' }],
      clientRequestId: 'history-fallback-current:ack',
      createdAt: baseTime + 100,
    });

    const history = buildReceptionConversationHistory({
      sessionId: SESSION_ID,
      userId: USER_ID,
      excludeClientRequestId: 'history-fallback-current',
    });

    expect(history).toContain('用户：上一轮保留的对话');
    expect(history).not.toContain('本轮派生输出不应出现');
  });

  it('不按轮数截断：超过 8 轮的更早对话仍完整进入历史', async () => {
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const { buildReceptionConversationHistory } =
      await import('../../handoff/runner/reception-conversation-history.js');
    const baseTime = Date.now() - 30_000;
    for (let turn = 1; turn <= 10; turn += 1) {
      appendSessionMessageV2({
        sessionId: SESSION_ID,
        userId: USER_ID,
        role: 'user',
        content: [{ type: 'text', text: `第 ${turn} 轮问题` }],
        clientRequestId: `history-turn-${turn}`,
        createdAt: baseTime + turn * 100,
      });
      appendSessionMessageV2({
        sessionId: SESSION_ID,
        userId: USER_ID,
        role: 'assistant',
        agentId: 'interaction-agent',
        content: [{ type: 'text', text: `第 ${turn} 轮回答` }],
        clientRequestId: `history-turn-${turn}`,
        createdAt: baseTime + turn * 100 + 50,
      });
    }

    const history = buildReceptionConversationHistory({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(history).toContain('用户：第 1 轮问题');
    expect(history).toContain('助手：第 1 轮回答');
    expect(history).toContain('用户：第 10 轮问题');
    expect(history).toContain('助手：第 10 轮回答');
  });

  it('按普通会话的压缩边界投影：保留压缩摘要，丢弃压缩前的旧消息', async () => {
    const { appendCompactionMarkerMessageV2, appendSessionMessageV2 } =
      await import('../../message/message-v2-adapter.js');
    const { buildReceptionConversationHistory } =
      await import('../../handoff/runner/reception-conversation-history.js');
    const baseTime = Date.now() - 10_000;
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '压缩前的旧问题' }],
      clientRequestId: 'history-before-compaction',
      createdAt: baseTime,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '压缩前的旧回答' }],
      clientRequestId: 'history-before-compaction',
      createdAt: baseTime + 100,
    });
    appendCompactionMarkerMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      summary: '之前确认登录页使用图形验证码',
      trigger: 'auto',
      signature: 'history-compaction-sig',
    });
    const afterTime = Date.now() + 10_000;
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '压缩后的问题' }],
      clientRequestId: 'history-after-compaction',
      createdAt: afterTime,
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: '压缩后的回答' }],
      clientRequestId: 'history-after-compaction',
      createdAt: afterTime + 100,
    });

    const history = buildReceptionConversationHistory({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(history).toContain('之前确认登录页使用图形验证码');
    expect(history).toContain('压缩后的问题');
    expect(history).toContain('压缩后的回答');
    expect(history).not.toContain('压缩前的旧问题');
    expect(history).not.toContain('压缩前的旧回答');
  });
});
