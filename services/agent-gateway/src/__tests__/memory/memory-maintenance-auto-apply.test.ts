/**
 * 低风险整理自动应用回归（真实内存 SQLite + migrate）。
 *
 * 覆盖四条不变量：
 *   1. 开关打开：完全重复的 `merge` 提议当场生效，且 revision 记为 `maintenance`；
 *   2. 开关关闭：同样的数据只产出 `pending` 提议，正式记忆一字不动；
 *   3. 冲突（`update`）即使在开关打开时也永不自动应用；
 *   4. 自动提交失败（写 revision 被拒）时提议保留 `pending`、tick 不抛错也不失败。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MemoryProposal } from '@openAwork/agent-core';
import type * as DbModule from '../../infra/db.js';
import type * as TasksModule from '../../memory/maintenance/memory-maintenance-tasks.js';
import type * as ProposalStoreModule from '../../memory/governance/memory-proposal-store.js';
import type * as MemoryStoreModule from '../../memory/memory-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let tasks: typeof TasksModule;
let proposals: typeof ProposalStoreModule;
let memoryStore: typeof MemoryStoreModule;

const USER_ID = 'u-maint-auto-apply';
const OWNER = 'maintenance-owner';
const BASE_TIME = new Date('2026-11-01T03:00:00.000Z');

function scope(): { type: 'user'; id: string } {
  return { type: 'user', id: USER_ID };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  tasks = await import('../../memory/maintenance/memory-maintenance-tasks.js');
  proposals = await import('../../memory/governance/memory-proposal-store.js');
  memoryStore = await import('../../memory/memory-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM memory_jobs', []);
  dbModule.sqliteRun('DELETE FROM memory_maintenance_reports', []);
  dbModule.sqliteRun('DELETE FROM memory_maintenance_state', []);
  dbModule.sqliteRun('DELETE FROM memory_scope_watermarks', []);
  dbModule.sqliteRun('DELETE FROM memory_proposals', []);
  dbModule.sqliteRun('DELETE FROM memory_review_decisions', []);
  dbModule.sqliteRun('DELETE FROM memory_revisions', []);
  dbModule.sqliteRun('DELETE FROM memories', []);
  dbModule.sqliteRun('DELETE FROM user_settings', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

function seedMemory(key: string, value: string): string {
  return memoryStore.createMemory(USER_ID, {
    type: 'fact',
    key,
    value,
    source: 'manual',
    scope: scope(),
  }).id;
}

/** 打开「低风险整理自动应用」（保留其余默认设置）。 */
function enableAutoApply(): void {
  memoryStore.writeMemorySettings(USER_ID, {
    ...memoryStore.readMemorySettings(USER_ID),
    autoApplySafeMaintenance: true,
  });
}

function listProposals(status: MemoryProposal['status']): MemoryProposal[] {
  return proposals.listMemoryProposals(USER_ID, { status: [status], limit: 100 });
}

function lastRevision(): { actor_kind: string; operation: string; proposal_id: string | null } {
  const row = dbModule.sqliteGet<{
    actor_kind: string;
    operation: string;
    proposal_id: string | null;
  }>(
    'SELECT actor_kind, operation, proposal_id FROM memory_revisions ORDER BY created_at DESC LIMIT 1',
    [],
  );
  if (!row) {
    throw new Error('缺少 revision 记录');
  }
  return row;
}

/** 「大小写 / 空白不同、规范化后相同」的两条 —— 正是日巡检识别的完全重复。 */
function seedExactDuplicatePair(): { firstId: string; secondId: string } {
  return {
    firstId: seedMemory('编辑器', 'VSCode'),
    secondId: seedMemory('  编辑器 ', '  vscode '),
  };
}

describe('低风险整理自动应用 · 开关打开', () => {
  it('完全重复的 merge 提议当场生效，revision 记为 maintenance', () => {
    const { firstId, secondId } = seedExactDuplicatePair();
    enableAutoApply();

    const summary = tasks.buildDailyPatrolSummary(USER_ID, scope(), BASE_TIME);

    // 两个计数同时 +1：提议确实被创建了，只是随后立即被提交。
    expect(summary.proposalsCreated).toBe(1);
    expect(summary.autoApplied).toBe(1);

    const applied = listProposals('applied');
    expect(applied).toHaveLength(1);
    expect(applied[0]?.action).toBe('merge');
    expect(applied[0]?.decidedBy).toBe('system:auto-apply');
    // `merge` 的 decision_note 由提交器写成合并说明（信息量更大），自动应用身份以
    // `decidedBy` 为准；`archive` 没有专属说明，才会落到自动应用的备注上（见下一个用例）。
    expect(applied[0]?.decisionNote).toContain('重复条目已被');
    expect(listProposals('pending')).toEqual([]);

    // 正式记忆体现合并结果：只剩一条 active，另一条被标记为 superseded（未删除）。
    expect(memoryStore.listActiveMemoriesForScope(USER_ID, scope())).toHaveLength(1);
    const first = memoryStore.getMemoryById(USER_ID, firstId);
    const second = memoryStore.getMemoryById(USER_ID, secondId);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    const superseded = [first, second].filter((entry) => entry?.lifecycle === 'superseded');
    expect(superseded).toHaveLength(1);

    const revision = lastRevision();
    expect(revision.actor_kind).toBe('maintenance');
    expect(revision.operation).toBe('merge');
    expect(revision.proposal_id).toBe(applied[0]?.id);
  });

  it('疑似临时条目的 archive 提议同样当场归档', () => {
    const id = seedMemory('临时分支', '临时用一下这个分支');
    enableAutoApply();

    const summary = tasks.buildDailyPatrolSummary(USER_ID, scope(), BASE_TIME);

    expect(summary.proposalsCreated).toBe(1);
    expect(summary.autoApplied).toBe(1);

    const archived = memoryStore.getMemoryById(USER_ID, id);
    expect(archived?.lifecycle).toBe('archived');
    expect(archived?.enabled).toBe(false);

    const revision = lastRevision();
    expect(revision.actor_kind).toBe('maintenance');
    expect(revision.operation).toBe('archive');
  });
});

describe('低风险整理自动应用 · 开关关闭', () => {
  it('同样的重复数据只产出 pending 提议，正式记忆不动', () => {
    const { firstId, secondId } = seedExactDuplicatePair();

    const summary = tasks.buildDailyPatrolSummary(USER_ID, scope(), BASE_TIME);

    expect(summary.proposalsCreated).toBe(1);
    expect(summary.autoApplied).toBe(0);

    const pending = listProposals('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.action).toBe('merge');
    expect(listProposals('applied')).toEqual([]);

    expect(memoryStore.listActiveMemoriesForScope(USER_ID, scope())).toHaveLength(2);
    expect(memoryStore.getMemoryById(USER_ID, firstId)?.lifecycle).toBe('active');
    expect(memoryStore.getMemoryById(USER_ID, secondId)?.lifecycle).toBe('active');
    expect(dbModule.sqliteGet('SELECT id FROM memory_revisions LIMIT 1', [])).toBeUndefined();
  });
});

describe('低风险整理自动应用 · 冲突永远手动', () => {
  it('同键不同值的 update 提议在开关打开时仍保持 pending，两个旧值都还在', () => {
    const firstId = seedMemory('部署环境', '生产 A');
    const secondId = seedMemory('部署环境 ', '生产 B');
    enableAutoApply();

    // 水位设为 0 ⇒ 视为「有变化」，触发冲突检测。
    const { summary } = tasks.buildIncrementalSummary(USER_ID, scope(), 0, BASE_TIME);

    expect(summary.conflicts).toBe(1);
    expect(summary.proposalsCreated).toBe(1);
    expect(summary.autoApplied).toBe(0);

    const pending = listProposals('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.action).toBe('update');
    expect(pending[0]?.decidedBy).toBeNull();
    expect(listProposals('applied')).toEqual([]);

    expect(memoryStore.getMemoryById(USER_ID, firstId)?.value).toBe('生产 A');
    expect(memoryStore.getMemoryById(USER_ID, secondId)?.value).toBe('生产 B');
  });

  it('白名单只含 merge / archive，其余动作一律不在其中', () => {
    expect(tasks.AUTO_APPLICABLE_MAINTENANCE_ACTIONS.has('merge')).toBe(true);
    expect(tasks.AUTO_APPLICABLE_MAINTENANCE_ACTIONS.has('archive')).toBe(true);
    for (const action of ['create', 'update', 'restore', 'rule'] as const) {
      expect(tasks.AUTO_APPLICABLE_MAINTENANCE_ACTIONS.has(action)).toBe(false);
    }
  });
});

describe('低风险整理自动应用 · 失败降级', () => {
  it('写 revision 被拒时提议保留 pending，tick 不抛错也不记失败', async () => {
    seedExactDuplicatePair();
    enableAutoApply();
    tasks.planMemoryMaintenanceJobs({ now: BASE_TIME, userIds: [USER_ID] });

    // 用触发器让提交事务在写 `memory_revisions` 时抛错：走真实的回滚 + 异常路径。
    dbModule.sqliteRun(
      `CREATE TEMP TRIGGER fail_memory_revision BEFORE INSERT ON memory_revisions
       BEGIN SELECT RAISE(ABORT, 'revision write failed'); END`,
    );
    let result: Awaited<ReturnType<typeof tasks.runMemoryMaintenanceTick>>;
    try {
      result = await tasks.runMemoryMaintenanceTick({
        now: BASE_TIME,
        owner: OWNER,
        maxJobs: 10,
      });
    } finally {
      dbModule.sqliteRun('DROP TRIGGER fail_memory_revision');
    }

    // 自动应用失败只降级、不拖垮整轮：任务全部完成，没有 failed。
    expect(result.failed).toBe(0);
    expect(result.completed).toBeGreaterThanOrEqual(1);

    // 提议仍在，等用户手动确认；正式记忆回滚成两条 active。
    const pending = listProposals('pending').filter((entry) => entry.action === 'merge');
    expect(pending).toHaveLength(1);
    expect(listProposals('applied')).toEqual([]);
    expect(memoryStore.listActiveMemoriesForScope(USER_ID, scope())).toHaveLength(2);
  });
});
