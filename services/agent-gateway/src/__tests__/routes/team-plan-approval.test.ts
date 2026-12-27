/**
 * 团队接待层方案审批（ExitPlanMode）→ 自动进入实施编排的单元测试。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as TeamPlanApprovalModule from '../../routes/team-plan-approval.js';
import { buildExitPlanModeQuestionInput } from '../../tools/plan-mode-tools.js';

const orchestrateReceptionInputMock = vi.hoisted(() =>
  vi.fn(async () => ({ triggered: true, handoffId: 'h-approved' })),
);

vi.mock('../../handoff/runner/reception-orchestrator.js', () => ({
  orchestrateReceptionInput: orchestrateReceptionInputMock,
}));

let db: typeof DbModule;
let mod: typeof TeamPlanApprovalModule;

const USER_ID = 'u-team-plan-approval';
const SESSION_ID = 's-team-plan-approval';

function buildApprovedQuestion(plan?: string) {
  return {
    request_payload_json: plan ? JSON.stringify({ rawInput: { plan } }) : null,
    questions_json: JSON.stringify(buildExitPlanModeQuestionInput(plan ? { plan } : {}).questions),
    answers: [['Start implementation']],
  };
}

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  mod = await import('../../routes/team-plan-approval.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  orchestrateReceptionInputMock.mockClear();
  db.sqliteRun('DELETE FROM sessions');
  db.sqliteRun('DELETE FROM users');
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, 'tpa@test', 'x')", [
    USER_ID,
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'reception', ?, 'reception')`,
    [
      SESSION_ID,
      USER_ID,
      JSON.stringify({
        dialogueMode: 'clarify',
        teamWorkspaceId: 'tw-1',
        teamRoleInstance: { rootSessionId: SESSION_ID, roleLayer: 'reception' },
      }),
    ],
  );
});

describe('extractApprovedPlanText', () => {
  it('优先从 ExitPlanMode 的 rawInput.plan 恢复方案正文', () => {
    expect(
      mod.extractApprovedPlanText({
        request_payload_json: JSON.stringify({ rawInput: { plan: '## 方案\n- 改动 A' } }),
        questions_json: '[]',
        answers: [['Start implementation']],
      }),
    ).toBe('## 方案\n- 改动 A');
  });

  it('载荷缺失时从问题文本中恢复方案正文', () => {
    const questions = buildExitPlanModeQuestionInput({ plan: '## 备用方案\n- 改动 B' }).questions;
    expect(
      mod.extractApprovedPlanText({
        request_payload_json: null,
        questions_json: JSON.stringify(questions),
        answers: [['Start implementation']],
      }),
    ).toBe('## 备用方案\n- 改动 B');
  });

  it('无方案时返回空串', () => {
    expect(
      mod.extractApprovedPlanText({
        request_payload_json: null,
        questions_json: JSON.stringify(buildExitPlanModeQuestionInput({}).questions),
        answers: [['Start implementation']],
      }),
    ).toBe('');
  });
});

describe('resolveApprovedTeamPlanOrchestration', () => {
  it('reception 团队会话批准方案 → 生成带 approvedPlan 的完整编排输入', () => {
    const plan = '## 登录方案\n- 新增 POST /auth/login\n- 补充单元测试';
    const resolved = mod.resolveApprovedTeamPlanOrchestration({
      sessionId: SESSION_ID,
      ownerUserId: USER_ID,
      requestId: 'req-approve-1',
      question: buildApprovedQuestion(plan),
    });

    expect(resolved.shouldOrchestrate).toBe(true);
    expect(resolved.reason).toBe('team-plan-approved');
    expect(resolved.orchestrateInput).toMatchObject({
      userId: USER_ID,
      receptionSessionId: SESSION_ID,
      userIntent: '确认执行已批准方案并开始实施',
      teamWorkspaceId: 'tw-1',
      clientIdempotencyKey: 'team-plan-approved:req-approve-1',
      persistUserMessage: false,
      persistAckMessage: true,
    });
    expect(resolved.orchestrateInput?.approvedPlan).toBe(plan);
    expect(resolved.orchestrateInput?.context).toContain('新增 POST /auth/login');
  });

  it('超长方案被截断并标注', () => {
    const plan = `# 超长方案\n${'细'.repeat(10000)}方案末尾标记`;
    const resolved = mod.resolveApprovedTeamPlanOrchestration({
      sessionId: SESSION_ID,
      ownerUserId: USER_ID,
      requestId: 'req-approve-long',
      question: buildApprovedQuestion(plan),
    });
    const approvedPlan = resolved.orchestrateInput?.approvedPlan ?? '';
    expect(approvedPlan).toContain('方案过长，已截断');
    expect(approvedPlan.length).toBeLessThan(plan.length);
    expect(approvedPlan).not.toContain('方案末尾标记');
  });

  it('未批准方案（继续规划）不触发编排', () => {
    const resolved = mod.resolveApprovedTeamPlanOrchestration({
      sessionId: SESSION_ID,
      ownerUserId: USER_ID,
      requestId: 'req-continue',
      question: {
        request_payload_json: null,
        questions_json: JSON.stringify(buildExitPlanModeQuestionInput({ plan: 'x' }).questions),
        answers: [['Continue planning']],
      },
    });
    expect(resolved).toMatchObject({ shouldOrchestrate: false, reason: 'not-approved' });
  });

  it('非 reception 层（如 pm1）不触发编排', () => {
    db.sqliteRun("UPDATE sessions SET role_layer = 'pm1' WHERE id = ?", [SESSION_ID]);
    const resolved = mod.resolveApprovedTeamPlanOrchestration({
      sessionId: SESSION_ID,
      ownerUserId: USER_ID,
      requestId: 'req-pm1',
      question: buildApprovedQuestion('方案'),
    });
    expect(resolved).toMatchObject({ shouldOrchestrate: false, reason: 'not-reception' });
  });

  it('非团队普通会话不触发团队编排（仍走普通 clarify→coding 流程）', () => {
    db.sqliteRun(
      'UPDATE sessions SET metadata_json = \'{"dialogueMode":"clarify"}\' WHERE id = ?',
      [SESSION_ID],
    );
    const resolved = mod.resolveApprovedTeamPlanOrchestration({
      sessionId: SESSION_ID,
      ownerUserId: USER_ID,
      requestId: 'req-plain',
      question: buildApprovedQuestion('方案'),
    });
    expect(resolved).toMatchObject({ shouldOrchestrate: false, reason: 'not-team-session' });
  });

  it('maybeOrchestrateApprovedTeamPlan 触发后台编排并返回 true', async () => {
    const triggered = mod.maybeOrchestrateApprovedTeamPlan({
      sessionId: SESSION_ID,
      ownerUserId: USER_ID,
      requestId: 'req-fire',
      question: buildApprovedQuestion('## 方案正文'),
    });
    expect(triggered).toBe(true);
    await vi.waitFor(() => expect(orchestrateReceptionInputMock).toHaveBeenCalledTimes(1));
    expect(orchestrateReceptionInputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        receptionSessionId: SESSION_ID,
        approvedPlan: '## 方案正文',
      }),
    );
  });

  it('非团队会话 maybeOrchestrateApprovedTeamPlan 返回 false 且不启动编排', () => {
    db.sqliteRun("UPDATE sessions SET metadata_json = '{}' WHERE id = ?", [SESSION_ID]);
    const triggered = mod.maybeOrchestrateApprovedTeamPlan({
      sessionId: SESSION_ID,
      ownerUserId: USER_ID,
      requestId: 'req-noop',
      question: buildApprovedQuestion('方案'),
    });
    expect(triggered).toBe(false);
    expect(orchestrateReceptionInputMock).not.toHaveBeenCalled();
  });
});
