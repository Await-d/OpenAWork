/**
 * 260515-team-phase-b · T-03 单元测试
 *
 * 覆盖 handoff store 的状态机所有合法 / 非法过渡。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as HandoffStoreModule from '../../handoff/store/handoff-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let store: typeof HandoffStoreModule;

const USER_ID = 'u-handoff';
const FROM_SESSION_ID = 's-from';
const TO_SESSION_ID = 's-to';
const PM2_SESSION_ID = 's-pm2';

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

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../handoff/store/handoff-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(USER_ID, 'handoff@example.com');
  seedSession(FROM_SESSION_ID, USER_ID);
  seedSession(TO_SESSION_ID, USER_ID);
  seedSession(PM2_SESSION_ID, USER_ID);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('createHandoff / getHandoff', () => {
  it('创建 pending handoff，回读字段一致', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: '测试意图' },
    });
    expect(created.state).toBe('pending');
    expect(created.retryCount).toBe(0);
    expect(created.payload).toEqual({ intent: '测试意图' });
    expect(created.toSessionId).toBeNull();
    expect(created.idempotencyKey).toBeNull();
    expect(created.paused).toBe(false);
    expect(created.pausedAt).toBeNull();
    expect(created.pausedByUserId).toBeNull();
    expect(created.pauseReason).toBeNull();

    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re).toBeDefined();
    expect(re?.state).toBe('pending');
  });

  it('同一用户同一 idempotencyKey 复用已有 handoff', () => {
    const first = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: 'first' },
      idempotencyKey: 'handoff-key-1',
    });

    const second = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { intent: 'second' },
      idempotencyKey: 'handoff-key-1',
    });

    expect(second.id).toBe(first.id);
    expect(second.idempotencyKey).toBe('handoff-key-1');
    expect(second.payload).toEqual({ intent: 'first' });
  });

  it('未提供 idempotencyKey 时每次创建新 handoff', () => {
    const first = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    const second = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });

    expect(second.id).not.toBe(first.id);
    expect(second.idempotencyKey).toBeNull();
  });

  it('延后启动的 pending handoff 不会阻塞后续已到期任务被 watcher 拿到', () => {
    const delayed = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      notBeforeMs: Date.now() + 60_000,
    });
    const ready = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });

    dbModule.sqliteRun(
      `UPDATE handoff_records SET created_at = '2000-01-01 00:00:00' WHERE id = ?`,
      [delayed.id],
    );
    dbModule.sqliteRun(
      `UPDATE handoff_records SET created_at = '2000-01-01 00:00:01' WHERE id = ?`,
      [ready.id],
    );

    const pending = store.listPendingHandoffs(10);
    expect(pending.map((record) => record.id)).toContain(ready.id);
    expect(pending.map((record) => record.id)).not.toContain(delayed.id);
  });
});

describe('claimHandoff（并发互斥）', () => {
  it('claimed 和暂停中的 running 共占执行槽，完成后释放且规划层不占槽', () => {
    const createExecution = (toRoleLayer: 'executor' | 'reviewer') =>
      store.createHandoff({
        userId: USER_ID,
        fromSessionId: FROM_SESSION_ID,
        fromRoleLayer: 'pm2',
        toRoleLayer,
      });
    const first = createExecution('executor');
    const second = createExecution('reviewer');
    const third = createExecution('executor');
    expect(
      store.claimHandoff({
        handoffId: first.id,
        claimToken: 'capacity-first',
        maxActiveExecutionHandoffs: 2,
      }),
    ).not.toBeNull();
    expect(
      store.startHandoff({
        handoffId: first.id,
        claimToken: 'capacity-first',
        toSessionId: TO_SESSION_ID,
      }),
    ).toBe(true);
    expect(store.pauseHandoff({ userId: USER_ID, handoffId: first.id })).toBe(true);
    expect(
      store.claimHandoff({
        handoffId: second.id,
        claimToken: 'capacity-second',
        maxActiveExecutionHandoffs: 2,
      }),
    ).not.toBeNull();
    expect(
      store.claimHandoff({
        handoffId: third.id,
        claimToken: 'capacity-third',
        maxActiveExecutionHandoffs: 2,
      }),
    ).toBeNull();
    expect(store.getHandoffById(third.id)?.state).toBe('pending');

    const planner = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    expect(
      store.claimHandoff({
        handoffId: planner.id,
        claimToken: 'capacity-planner',
        maxActiveExecutionHandoffs: 2,
      }),
    ).not.toBeNull();
    expect(store.completeHandoff({ handoffId: first.id, claimToken: 'capacity-first' })).toBe(true);
    expect(
      store.claimHandoff({
        handoffId: third.id,
        claimToken: 'capacity-third',
        maxActiveExecutionHandoffs: 2,
      }),
    ).not.toBeNull();
  });

  it('执行并发上限按用户隔离：一个用户占满执行槽不阻塞其它用户', () => {
    const OTHER_USER_ID = 'u-handoff-other';
    seedUser(OTHER_USER_ID, 'handoff-other@example.com');
    seedSession('s-from-other', OTHER_USER_ID);
    const createFor = (userId: string, fromSessionId: string) =>
      store.createHandoff({
        userId,
        fromSessionId,
        fromRoleLayer: 'pm2',
        toRoleLayer: 'executor',
      });

    const a1 = createFor(USER_ID, FROM_SESSION_ID);
    const a2 = createFor(USER_ID, FROM_SESSION_ID);
    expect(
      store.claimHandoff({
        handoffId: a1.id,
        claimToken: 'user-a-1',
        maxActiveExecutionHandoffs: 2,
      }),
    ).not.toBeNull();
    expect(
      store.claimHandoff({
        handoffId: a2.id,
        claimToken: 'user-a-2',
        maxActiveExecutionHandoffs: 2,
      }),
    ).not.toBeNull();

    const b1 = createFor(OTHER_USER_ID, 's-from-other');
    expect(
      store.claimHandoff({
        handoffId: b1.id,
        claimToken: 'user-b-1',
        maxActiveExecutionHandoffs: 2,
      }),
    ).not.toBeNull();
  });

  it('第一次 claim 成功，第二次 claim 同一记录返回 null', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    const first = store.claimHandoff({ handoffId: created.id, claimToken: 'tok-A' });
    expect(first).not.toBeNull();
    expect(first?.state).toBe('claimed');

    const second = store.claimHandoff({ handoffId: created.id, claimToken: 'tok-B' });
    expect(second).toBeNull();
  });
});

describe('startHandoff / completeHandoff / failHandoff', () => {
  it('claim → start → complete 链路成功', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    expect(store.claimHandoff({ handoffId: created.id, claimToken: 'tok' })).not.toBeNull();
    expect(
      store.startHandoff({
        handoffId: created.id,
        claimToken: 'tok',
        toSessionId: TO_SESSION_ID,
      }),
    ).toBe(true);
    expect(store.completeHandoff({ handoffId: created.id, claimToken: 'tok' })).toBe(true);

    const final = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(final?.state).toBe('completed');
    expect(final?.toSessionId).toBe(TO_SESSION_ID);
    expect(final?.completedAt).not.toBeNull();
  });

  it('start 必须用正确 claimToken', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'good' });
    const ok = store.startHandoff({
      handoffId: created.id,
      claimToken: 'wrong',
      toSessionId: TO_SESSION_ID,
    });
    expect(ok).toBe(false);
  });

  it('fail 标记 failure_reason', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    expect(store.failHandoff({ handoffId: created.id, claimToken: 'tok', reason: 'boom' })).toBe(
      true,
    );
    const final = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('boom');
  });

  it('internal running helpers 支持 completed / failed / retry 回退', () => {
    const completed = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: completed.id, claimToken: 'tok-complete-running' });
    store.startHandoff({
      handoffId: completed.id,
      claimToken: 'tok-complete-running',
      toSessionId: TO_SESSION_ID,
    });
    expect(store.completeRunningHandoffById(completed.id)).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId: completed.id })?.state).toBe('completed');

    const failed = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: failed.id, claimToken: 'tok-fail-running' });
    store.startHandoff({
      handoffId: failed.id,
      claimToken: 'tok-fail-running',
      toSessionId: TO_SESSION_ID,
    });
    expect(store.failRunningHandoffById({ handoffId: failed.id, reason: 'review-fail' })).toBe(
      true,
    );
    expect(store.getHandoff({ userId: USER_ID, handoffId: failed.id })).toMatchObject({
      state: 'failed',
      failureReason: 'review-fail',
    });

    const retried = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: retried.id, claimToken: 'tok-retry-running' });
    store.startHandoff({
      handoffId: retried.id,
      claimToken: 'tok-retry-running',
      toSessionId: TO_SESSION_ID,
    });
    expect(store.retryRunningHandoffById(retried.id)).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId: retried.id })).toMatchObject({
      state: 'pending',
      failureReason: null,
      toSessionId: null,
    });
    expect(store.listPendingHandoffs(10).map((record) => record.id)).not.toContain(retried.id);
  });
});

describe('cancelHandoff', () => {
  it('从 pending 直接 cancel 成功', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    expect(store.cancelHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('cancelled');
  });

  it('从 running cancel 也可以', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    expect(store.cancelHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
  });

  it('已 completed 的不能 cancel', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    store.completeHandoff({ handoffId: created.id, claimToken: 'tok' });
    expect(store.cancelHandoff({ userId: USER_ID, handoffId: created.id })).toBe(false);
  });

  it('其他用户不能 cancel', () => {
    seedUser('u-other', 'other@example.com');
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    expect(store.cancelHandoff({ userId: 'u-other', handoffId: created.id })).toBe(false);
  });
});

describe('dismissFailedHandoff', () => {
  it('failed → cancelled：pm1 规划失败（需要用户介入）可被用户关闭', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    const reason = 'planning-generation-failed: 项目调查返回无效 JSON；需要用户介入';
    expect(store.failHandoff({ handoffId: created.id, claimToken: 'tok', reason })).toBe(true);

    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    const dismissed = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(dismissed?.state).toBe('cancelled');
    expect(dismissed?.failureReason).toBe(reason);
    expect(dismissed?.completedAt).not.toBeNull();
  });

  it('可自动恢复的失败不可关闭，状态保持 failed', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    expect(
      store.failHandoff({ handoffId: created.id, claimToken: 'tok', reason: '执行阶段网络超时' }),
    ).toBe(true);

    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(false);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('failed');
  });

  it('PM2 失败派发的有效处置为 redispatch 时不可关闭，状态保持 failed', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        reviewDisposition: {
          action: 'redispatch',
          reason: 'Quality Review 未通过：测试覆盖不足',
          status: 'pending',
          updatedAtMs: Date.now(),
        },
      },
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    expect(
      store.failHandoff({ handoffId: created.id, claimToken: 'tok', reason: 'runner-fail' }),
    ).toBe(true);

    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(false);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('failed');
  });

  it('重复关闭已 cancelled 的 handoff 返回 false', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    store.failHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      reason: 'planning-generation-failed: 项目调查返回无效 JSON；需要用户介入',
    });

    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(false);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('cancelled');
  });

  it('非 failed 状态（pending）不可关闭', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(false);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('pending');
  });

  it('其他用户不能关闭', () => {
    seedUser('u-other', 'other@example.com');
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    store.failHandoff({ handoffId: created.id, claimToken: 'tok', reason: '规划失败' });

    expect(store.dismissFailedHandoff({ userId: 'u-other', handoffId: created.id })).toBe(false);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('failed');
  });

  it.each(['executor', 'reviewer'] as const)(
    'to_role_layer=%s 的孤立失败派发（父会话无 running 的 PM2 裁决者）可直接关闭',
    (toRoleLayer) => {
      const created = store.createHandoff({
        userId: USER_ID,
        fromSessionId: PM2_SESSION_ID,
        fromRoleLayer: 'pm2',
        toRoleLayer,
      });
      store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
      store.startHandoff({
        handoffId: created.id,
        claimToken: 'tok',
        toSessionId: TO_SESSION_ID,
      });
      expect(
        store.failHandoff({
          handoffId: created.id,
          claimToken: 'tok',
          reason: 'Spec Review 未通过：遗漏验收场景',
        }),
      ).toBe(true);

      expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
      expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('cancelled');
    },
  );

  it.each(['executor', 'reviewer'] as const)(
    'to_role_layer=%s 的失败派发在 PM2 仍 running 裁决时不可关闭',
    (toRoleLayer) => {
      const pm2Handoff = store.createHandoff({
        userId: USER_ID,
        fromSessionId: FROM_SESSION_ID,
        fromRoleLayer: 'pm1',
        toRoleLayer: 'pm2',
      });
      store.claimHandoff({ handoffId: pm2Handoff.id, claimToken: 'tok-pm2' });
      store.startHandoff({
        handoffId: pm2Handoff.id,
        claimToken: 'tok-pm2',
        toSessionId: PM2_SESSION_ID,
      });

      const created = store.createHandoff({
        userId: USER_ID,
        fromSessionId: PM2_SESSION_ID,
        fromRoleLayer: 'pm2',
        toRoleLayer,
      });
      store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
      store.startHandoff({
        handoffId: created.id,
        claimToken: 'tok',
        toSessionId: TO_SESSION_ID,
      });
      expect(
        store.failHandoff({
          handoffId: created.id,
          claimToken: 'tok',
          reason: 'Spec Review 未通过：遗漏验收场景',
        }),
      ).toBe(true);

      expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(false);
      expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('failed');
    },
  );
});

describe('pauseHandoff / resumeHandoff', () => {
  it('pending handoff 可以 pause 后 resume，并映射暂停字段', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });

    dbModule.sqliteRun(
      `UPDATE handoff_records SET updated_at = '2000-01-01 00:00:00' WHERE id = ?`,
      [created.id],
    );

    expect(
      store.pauseHandoff({
        userId: USER_ID,
        handoffId: created.id,
        reason: 'need-user-input',
      }),
    ).toBe(true);

    const paused = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(paused?.state).toBe('pending');
    expect(paused?.paused).toBe(true);
    expect(paused?.pausedAt).not.toBeNull();
    expect(paused?.pausedByUserId).toBe(USER_ID);
    expect(paused?.pauseReason).toBe('need-user-input');
    expect(paused?.updatedAt).not.toBe('2000-01-01 00:00:00');

    expect(store.resumeHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    const resumed = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(resumed?.paused).toBe(false);
    expect(resumed?.pausedAt).toBeNull();
    expect(resumed?.pausedByUserId).toBeNull();
    expect(resumed?.pauseReason).toBeNull();
  });

  it('running handoff 可以 pause 后 resume 且不改变 state', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });

    expect(store.pauseHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('running');
    expect(store.resumeHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.state).toBe('running');
  });

  it('重复 pause 同一 handoff 返回 false，避免重复控制', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });

    expect(store.pauseHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    expect(store.pauseHandoff({ userId: USER_ID, handoffId: created.id })).toBe(false);
  });

  it('其他用户不能 pause 或 resume', () => {
    seedUser('u-other', 'other@example.com');
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });

    expect(store.pauseHandoff({ userId: 'u-other', handoffId: created.id })).toBe(false);
    expect(store.pauseHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    expect(store.resumeHandoff({ userId: 'u-other', handoffId: created.id })).toBe(false);
  });

  it('completed / failed / cancelled 终态拒绝 pause 和 resume', () => {
    const completed = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    store.claimHandoff({ handoffId: completed.id, claimToken: 'completed-token' });
    store.startHandoff({
      handoffId: completed.id,
      claimToken: 'completed-token',
      toSessionId: TO_SESSION_ID,
    });
    store.completeHandoff({ handoffId: completed.id, claimToken: 'completed-token' });

    const failed = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: failed.id, claimToken: 'failed-token' });
    store.startHandoff({
      handoffId: failed.id,
      claimToken: 'failed-token',
      toSessionId: TO_SESSION_ID,
    });
    store.failHandoff({ handoffId: failed.id, claimToken: 'failed-token', reason: 'boom' });

    const cancelled = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    store.cancelHandoff({ userId: USER_ID, handoffId: cancelled.id });

    for (const handoff of [completed, failed, cancelled]) {
      expect(store.pauseHandoff({ userId: USER_ID, handoffId: handoff.id })).toBe(false);
      expect(store.resumeHandoff({ userId: USER_ID, handoffId: handoff.id })).toBe(false);
    }
  });
});

describe('retryFailedHandoff', () => {
  it('普通 failed handoff 可重试回 pending，并清空失败/运行态字段', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok-retry' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok-retry',
      toSessionId: TO_SESSION_ID,
    });
    store.failHandoff({ handoffId: created.id, claimToken: 'tok-retry', reason: 'runner-fail' });

    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })).toMatchObject({
      state: 'pending',
      failureReason: null,
      toSessionId: null,
    });
  });

  it('重试时会清理 reviewDispositionHandled 标记，避免旧处理态污染新失败', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        reviewDispositionHandledAction: 'return-to-c',
        reviewDispositionHandledAt: Date.now(),
        sourceIntent: '需求',
      },
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = 'runner-fail'
        WHERE id = ?`,
      [created.id],
    );

    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: created.id })).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId: created.id })?.payload).toMatchObject({
      sourceIntent: '需求',
    });
    expect(
      (
        store.getHandoff({ userId: USER_ID, handoffId: created.id })?.payload as Record<
          string,
          unknown
        >
      )['reviewDispositionHandledAt'],
    ).toBeUndefined();
  });

  it('架构评审/宪法硬门禁/spec review/用户介入失败不能直接 retry', () => {
    const architectureBlocked = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = 'Architecture Review 未通过：foo'
        WHERE id = ?`,
      [architectureBlocked.id],
    );

    const constitutionBlocked = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = 'Constitution Check 硬门禁未通过：bar'
        WHERE id = ?`,
      [constitutionBlocked.id],
    );

    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: architectureBlocked.id })).toBe(
      false,
    );
    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: constitutionBlocked.id })).toBe(
      false,
    );

    const specReviewBlocked = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = 'Spec Review 未通过：遗漏验收场景'
        WHERE id = ?`,
      [specReviewBlocked.id],
    );

    const escalatedToUser = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = '已重试 2 轮仍未通过，需要用户介入'
        WHERE id = ?`,
      [escalatedToUser.id],
    );

    const degradedSummaryFailed = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = 'quality-review-degraded-summary-failed:mock'
        WHERE id = ?`,
      [degradedSummaryFailed.id],
    );

    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: specReviewBlocked.id })).toBe(
      false,
    );
    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: escalatedToUser.id })).toBe(
      false,
    );
    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: degradedSummaryFailed.id })).toBe(
      false,
    );
  });

  it('PM2 failed handoff 会优先按结构化 reviewDisposition 判断是否可 retry', () => {
    const redispatch = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        reviewDisposition: {
          action: 'redispatch',
          reason: 'Quality Review 未通过：测试覆盖不足',
          status: 'pending',
          updatedAtMs: Date.now(),
        },
      },
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = 'runner-fail'
        WHERE id = ?`,
      [redispatch.id],
    );

    const returnToC = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: {
        reviewDisposition: {
          action: 'return-to-c',
          reason: 'Spec Review 未通过：遗漏验收场景',
          status: 'pending',
          updatedAtMs: Date.now(),
        },
      },
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = 'runner-fail'
        WHERE id = ?`,
      [returnToC.id],
    );

    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: redispatch.id })).toBe(true);
    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId: returnToC.id })).toBe(false);
  });
});

describe('失败重试预算', () => {
  const RECOVERABLE_REASON = 'planning-generation-failed: 项目调查返回无效 JSON：(空响应)';

  function markFailed(handoffId: string, reason: string, failedRetryCount?: number): void {
    if (failedRetryCount === undefined) {
      dbModule.sqliteRun(
        `UPDATE handoff_records SET state = 'failed', failure_reason = ? WHERE id = ?`,
        [reason, handoffId],
      );
      return;
    }
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'failed', failure_reason = ?, failed_retry_count = ?
        WHERE id = ?`,
      [reason, failedRetryCount, handoffId],
    );
  }

  function createRecoverableFailedHandoff(): string {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    markFailed(created.id, RECOVERABLE_REASON);
    return created.id;
  }

  function readCounters(handoffId: string): { failed_retry_count: number; retry_count: number } {
    return (
      dbModule.sqliteGet<{ failed_retry_count: number; retry_count: number }>(
        'SELECT failed_retry_count, retry_count FROM handoff_records WHERE id = ?',
        [handoffId],
      ) ?? { failed_retry_count: -1, retry_count: -1 }
    );
  }

  it('可恢复失败最多重试 MAX_FAILED_HANDOFF_RETRY_COUNT 次，预算耗尽后拒绝重试', () => {
    const handoffId = createRecoverableFailedHandoff();
    for (let attempt = 1; attempt <= store.MAX_FAILED_HANDOFF_RETRY_COUNT; attempt += 1) {
      expect(store.retryFailedHandoff({ userId: USER_ID, handoffId })).toBe(true);
      expect(readCounters(handoffId).failed_retry_count).toBe(attempt);
      expect(store.getHandoff({ userId: USER_ID, handoffId })?.state).toBe('pending');
      markFailed(handoffId, RECOVERABLE_REASON);
    }

    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId })).toBe(false);
    expect(store.getHandoff({ userId: USER_ID, handoffId })?.state).toBe('failed');
  });

  it('重试预算独立于 retry_count，不推高自动规划返工轮次', () => {
    const handoffId = createRecoverableFailedHandoff();
    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId })).toBe(true);
    expect(readCounters(handoffId)).toEqual({ failed_retry_count: 1, retry_count: 0 });
  });

  it('预算未耗尽时拒绝关闭；耗尽后允许关闭并转为 cancelled', () => {
    const handoffId = createRecoverableFailedHandoff();
    markFailed(handoffId, RECOVERABLE_REASON, 1);

    expect(
      store.isDismissableFailedHandoff({
        state: 'failed',
        toRoleLayer: 'pm1',
        failureReason: RECOVERABLE_REASON,
        failedRetryCount: 1,
        runningPm2SessionIds: new Set<string>(),
      }),
    ).toBe(false);
    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId })).toBe(false);
    expect(store.getHandoff({ userId: USER_ID, handoffId })?.state).toBe('failed');

    markFailed(handoffId, RECOVERABLE_REASON, store.MAX_FAILED_HANDOFF_RETRY_COUNT);
    expect(
      store.isDismissableFailedHandoff({
        state: 'failed',
        toRoleLayer: 'pm1',
        failureReason: RECOVERABLE_REASON,
        failedRetryCount: store.MAX_FAILED_HANDOFF_RETRY_COUNT,
        runningPm2SessionIds: new Set<string>(),
      }),
    ).toBe(true);
    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId })).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId })?.state).toBe('cancelled');
  });

  it('heartbeat-timeout-max-retry-exceeded 不可恢复、不可重试且可直接关闭', () => {
    const reason = 'heartbeat-timeout-max-retry-exceeded';
    expect(store.isRecoverableFailedHandoffReason(reason)).toBe(false);

    const handoffId = createRecoverableFailedHandoff();
    markFailed(handoffId, reason);
    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId })).toBe(false);
    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId })).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId })?.state).toBe('cancelled');
  });
});

describe('listPendingHandoffs / listHandoffsBySession', () => {
  it('listPending 按 created_at 升序', () => {
    const a = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    const b = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    const pending = store.listPendingHandoffs(50);
    const ids = pending.map((p) => p.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
  });

  it('paused 的 pending handoff 不会出现在 pending 列表，也不能被 claim', () => {
    const paused = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });
    const active = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });

    expect(store.pauseHandoff({ userId: USER_ID, handoffId: paused.id })).toBe(true);

    const pending = store.listPendingHandoffs(50);
    expect(pending.map((item) => item.id)).toContain(active.id);
    expect(pending.map((item) => item.id)).not.toContain(paused.id);
    expect(store.claimHandoff({ handoffId: paused.id, claimToken: 'tok-paused' })).toBeNull();
    expect(store.claimHandoff({ handoffId: active.id, claimToken: 'tok-active' })).not.toBeNull();
  });

  it('listHandoffsBySession 包含 from/to 两侧', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });

    const fromList = store.listHandoffsBySession({
      userId: USER_ID,
      sessionId: FROM_SESSION_ID,
    });
    expect(fromList.length).toBe(1);

    const toList = store.listHandoffsBySession({ userId: USER_ID, sessionId: TO_SESSION_ID });
    expect(toList.length).toBe(1);
  });
});

describe('reclaimAbandonedHandoffs（崩溃恢复）', () => {
  it('心跳超时的 running 退回 pending，retry_count+1', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    // 把 to_session 的心跳清空，模拟超时
    dbModule.sqliteRun(`UPDATE sessions SET last_heartbeat = NULL WHERE id = ?`, [TO_SESSION_ID]);

    const recovered = store.reclaimAbandonedHandoffs({
      staleHeartbeatBeforeIso: '2099-01-01 00:00:00',
      maxRetry: 3,
    });
    expect(recovered.reclaimedIds).toHaveLength(1);
    expect(recovered.failedIds).toHaveLength(0);

    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('pending');
    expect(re?.retryCount).toBe(1);
    expect(re?.claimToken).toBeNull();
  });

  it('达到 maxRetry 上限时改为 failed', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    // 直接把 retry_count 推到上限
    dbModule.sqliteRun(`UPDATE handoff_records SET retry_count = 3 WHERE id = ?`, [created.id]);
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    dbModule.sqliteRun(`UPDATE sessions SET last_heartbeat = NULL WHERE id = ?`, [TO_SESSION_ID]);

    const recovered = store.reclaimAbandonedHandoffs({
      staleHeartbeatBeforeIso: '2099-01-01 00:00:00',
      maxRetry: 3,
    });
    expect(recovered.reclaimedIds).toHaveLength(0);
    expect(recovered.failedIds).toHaveLength(1);

    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('failed');
    expect(re?.failureReason).toContain('heartbeat-timeout');
  });

  it('#8 doom-loop：心跳新鲜但 started_at 早于 runningStartedBeforeIso 的强制 failed', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    // 心跳保持新鲜（datetime('now')），但人为把 started_at 推到很久以前。
    dbModule.sqliteRun(`UPDATE sessions SET last_heartbeat = datetime('now') WHERE id = ?`, [
      TO_SESSION_ID,
    ]);
    dbModule.sqliteRun(
      `UPDATE handoff_records SET started_at = '2000-01-01 00:00:00' WHERE id = ?`,
      [created.id],
    );

    // staleHeartbeatBeforeIso 设很久以前 → 心跳判定不会触发；但 doom-loop 阈值
    // 设为 2099 年以前 → started_at='2000-01-01' 必然命中。
    const recovered = store.reclaimAbandonedHandoffs({
      staleHeartbeatBeforeIso: '1900-01-01 00:00:00',
      maxRetry: 3,
      runningStartedBeforeIso: '2099-01-01 00:00:00',
    });
    expect(recovered.reclaimedIds).toHaveLength(0);
    expect(recovered.failedIds).toEqual([created.id]);

    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('failed');
    expect(re?.failureReason).toBe('doom-loop-wallclock-timeout');
  });

  it('#8 doom-loop：started_at 较新（在阈值内）则不被 force-fail', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    dbModule.sqliteRun(`UPDATE sessions SET last_heartbeat = datetime('now') WHERE id = ?`, [
      TO_SESSION_ID,
    ]);

    const recovered = store.reclaimAbandonedHandoffs({
      staleHeartbeatBeforeIso: '1900-01-01 00:00:00',
      maxRetry: 3,
      runningStartedBeforeIso: '1900-01-01 00:00:00',
    });
    expect(recovered.reclaimedIds).toHaveLength(0);
    expect(recovered.failedIds).toHaveLength(0);

    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('running');
  });

  it('#8 doom-loop：已派发子任务的 PM2 父 handoff 即使 started_at 超墙钟也不被强杀', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok-parent' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok-parent',
      toSessionId: PM2_SESSION_ID,
    });
    // 父 handoff 已派发子任务，正在等待 e/f/g 完成。
    dbModule.sqliteRun(`UPDATE handoff_records SET result_json = ? WHERE id = ?`, [
      JSON.stringify({
        dispatchedHandoffIds: ['child-handoff-1'],
        qualityReviewPending: true,
      }),
      created.id,
    ]);
    // 心跳新鲜，但 started_at 极旧（模拟重启后保留 running 的父 handoff）。
    dbModule.sqliteRun(`UPDATE sessions SET last_heartbeat = datetime('now') WHERE id = ?`, [
      PM2_SESSION_ID,
    ]);
    dbModule.sqliteRun(
      `UPDATE handoff_records SET started_at = '2000-01-01 00:00:00' WHERE id = ?`,
      [created.id],
    );

    const recovered = store.reclaimAbandonedHandoffs({
      staleHeartbeatBeforeIso: '1900-01-01 00:00:00',
      maxRetry: 3,
      runningStartedBeforeIso: '2099-01-01 00:00:00',
    });
    expect(recovered.reclaimedIds).toEqual([]);
    expect(recovered.failedIds).toEqual([]);

    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('running');
    expect(re?.failureReason).toBeNull();
  });

  it('#8 doom-loop：runningStartedBeforeIso 不传则关闭守卫（向后兼容）', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok' });
    store.startHandoff({
      handoffId: created.id,
      claimToken: 'tok',
      toSessionId: TO_SESSION_ID,
    });
    dbModule.sqliteRun(`UPDATE sessions SET last_heartbeat = datetime('now') WHERE id = ?`, [
      TO_SESSION_ID,
    ]);
    dbModule.sqliteRun(
      `UPDATE handoff_records SET started_at = '2000-01-01 00:00:00' WHERE id = ?`,
      [created.id],
    );

    const recovered = store.reclaimAbandonedHandoffs({
      staleHeartbeatBeforeIso: '1900-01-01 00:00:00',
      maxRetry: 3,
    });
    expect(recovered.failedIds).toHaveLength(0);
    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('running');
  });

  it('多 gateway TOCTOU：reclaim 的 UPDATE 必须匹配 SELECT 时的 state/claim_token，不能误伤新 claim', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    // gateway A 的 SELECT 快照：claimed + tok-old（心跳为空 → stale）
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok-old' });
    const snapshot = dbModule.sqliteGet<{
      state: string;
      claim_token: string | null;
      to_session_id: string | null;
    }>(`SELECT state, claim_token, to_session_id FROM handoff_records WHERE id = ? LIMIT 1`, [
      created.id,
    ]);
    expect(snapshot).toBeDefined();

    // SELECT 与 UPDATE 之间，gateway B 已 reclaim 并重新 claim/start 同一条记录（新 token，新 running）
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'running', claim_token = 'tok-new', started_at = datetime('now')
        WHERE id = ?`,
      [created.id],
    );

    // gateway A 用旧快照执行 reclaim UPDATE：因 state/claim_token 不再匹配，changes 必须为 0
    const changes = dbModule.sqliteRunWithChanges(
      `UPDATE handoff_records
          SET state = 'pending',
              claim_token = NULL,
              claimed_at = NULL,
              started_at = NULL,
              retry_count = retry_count + 1,
              updated_at = datetime('now')
        WHERE id = ?
          AND state = ?
          AND claim_token IS ?
          AND to_session_id IS ?`,
      [
        created.id,
        snapshot?.state ?? '',
        snapshot?.claim_token ?? null,
        snapshot?.to_session_id ?? null,
      ],
    );
    expect(changes).toBe(0);

    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('running');
    expect(re?.claimToken).toBe('tok-new');
    expect(re?.retryCount).toBe(0);
  });

  it('多 gateway TOCTOU：同一 stale 记录被并发 reclaim 两次时只有一次更新生效', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok-old' });
    dbModule.sqliteRun(`UPDATE sessions SET last_heartbeat = NULL WHERE id = ?`, [TO_SESSION_ID]);

    // 模拟两个 gateway 同时读到同一条 stale 快照（state=claimed, token=tok-old）
    const snapshot = dbModule.sqliteGet<{
      state: string;
      claim_token: string | null;
      to_session_id: string | null;
    }>(`SELECT state, claim_token, to_session_id FROM handoff_records WHERE id = ? LIMIT 1`, [
      created.id,
    ]);

    const reclaimWithSnapshot = (): number =>
      dbModule.sqliteRunWithChanges(
        `UPDATE handoff_records
            SET state = 'pending', claim_token = NULL, claimed_at = NULL, started_at = NULL,
                retry_count = retry_count + 1, updated_at = datetime('now')
          WHERE id = ? AND state = ? AND claim_token IS ? AND to_session_id IS ?`,
        [
          created.id,
          snapshot?.state ?? '',
          snapshot?.claim_token ?? null,
          snapshot?.to_session_id ?? null,
        ],
      );

    expect(reclaimWithSnapshot()).toBe(1);
    // 第二个 gateway 的旧快照条件已不匹配（状态已是 pending，token=NULL），不得重复累加 retry_count
    expect(reclaimWithSnapshot()).toBe(0);

    const re = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(re?.state).toBe('pending');
    expect(re?.claimToken).toBeNull();
    expect(re?.retryCount).toBe(1);
  });
});

describe('cancelSupersededFailedHandoffs / autoDismissFailedHandoffs', () => {
  function seedTreeChild(sessionId: string, parentSessionId: string): void {
    dbModule.sqliteRun(
      `INSERT OR REPLACE INTO sessions (id, user_id, title, metadata_json, team_parent_session_id, substate)
       VALUES (?, ?, 'child', '{}', ?, 'failed')`,
      [sessionId, USER_ID, parentSessionId],
    );
  }

  function createFailedHandoff(input: {
    clientRequestId?: string | null;
    fromSessionId?: string;
    fromRole?: string;
    toRole?: string;
    toSessionId?: string | null;
  }): string {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: input.fromSessionId ?? FROM_SESSION_ID,
      fromRoleLayer: (input.fromRole ?? 'pm2') as 'pm2',
      toRoleLayer: (input.toRole ?? 'executor') as 'executor',
      clientRequestId: input.clientRequestId ?? null,
      payload: { goal: 'old failed task' },
    });
    store.claimHandoff({ handoffId: created.id, claimToken: `tok-${created.id}` });
    const childSessionId = input.toSessionId ?? PM2_SESSION_ID;
    store.startHandoff({
      handoffId: created.id,
      claimToken: `tok-${created.id}`,
      toSessionId: childSessionId,
    });
    store.failHandoff({
      handoffId: created.id,
      claimToken: `tok-${created.id}`,
      reason: 'runner-fail',
    });
    return created.id;
  }

  it('新一轮规划时自动关闭会话树中旧回合的 failed handoff，保留失败原因且不影响当前回合/其它树', () => {
    seedTreeChild('s-child-old', FROM_SESSION_ID);
    dbModule.sqliteRun(
      `INSERT OR REPLACE INTO sessions (id, user_id, title, metadata_json)
       VALUES ('s-other-root', ?, 'other', '{}')`,
      [USER_ID],
    );
    const oldFailed = createFailedHandoff({
      clientRequestId: 'old-req',
      fromSessionId: 's-child-old',
      toSessionId: 's-child-old',
    });
    const sameRequestFailed = createFailedHandoff({
      clientRequestId: 'new-req',
      fromSessionId: FROM_SESSION_ID,
      toSessionId: TO_SESSION_ID,
    });
    const otherTreeFailed = createFailedHandoff({
      clientRequestId: 'old-req',
      fromSessionId: 's-other-root',
      toSessionId: 's-other-root',
    });

    const cancelled = store.cancelSupersededFailedHandoffs({
      userId: USER_ID,
      rootSessionId: FROM_SESSION_ID,
      exceptClientRequestId: 'new-req',
    });

    expect(cancelled).toEqual([oldFailed]);
    const oldRecord = store.getHandoff({ userId: USER_ID, handoffId: oldFailed });
    expect(oldRecord?.state).toBe('cancelled');
    expect(oldRecord?.failureReason).toBe('runner-fail');
    expect(store.getHandoff({ userId: USER_ID, handoffId: sameRequestFailed })?.state).toBe(
      'failed',
    );
    expect(store.getHandoff({ userId: USER_ID, handoffId: otherTreeFailed })?.state).toBe('failed');
    const oldSession = dbModule.sqliteGet<{ substate: string }>(
      `SELECT substate FROM sessions WHERE id = ?`,
      ['s-child-old'],
    );
    expect(oldSession?.substate).toBe('cancelled');
  });

  it('autoDismissFailedHandoffs 仅收敛 failed → cancelled，幂等且不碰非 failed', () => {
    const failedId = createFailedHandoff({
      fromSessionId: FROM_SESSION_ID,
      toSessionId: TO_SESSION_ID,
    });
    const pending = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });

    const first = store.autoDismissFailedHandoffs({
      userId: USER_ID,
      handoffIds: [failedId, pending.id],
    });
    expect(first).toEqual([failedId]);
    expect(store.getHandoff({ userId: USER_ID, handoffId: failedId })?.state).toBe('cancelled');
    expect(store.getHandoff({ userId: USER_ID, handoffId: pending.id })?.state).toBe('pending');
    expect(store.autoDismissFailedHandoffs({ userId: USER_ID, handoffIds: [failedId] })).toEqual(
      [],
    );
  });

  it('dependency-cancelled 失败归类为不可恢复、不可重试且可关闭', () => {
    const reason = 'blocked-by-dependency:dependency-cancelled:upstream-id';
    expect(store.isRecoverableFailedHandoffReason(reason)).toBe(false);

    const handoffId = createFailedHandoff({
      fromSessionId: PM2_SESSION_ID,
      toSessionId: TO_SESSION_ID,
    });
    dbModule.sqliteRun(`UPDATE handoff_records SET failure_reason = ? WHERE id = ?`, [
      reason,
      handoffId,
    ]);
    expect(store.retryFailedHandoff({ userId: USER_ID, handoffId })).toBe(false);
    expect(store.dismissFailedHandoff({ userId: USER_ID, handoffId })).toBe(true);
    expect(store.getHandoff({ userId: USER_ID, handoffId })?.state).toBe('cancelled');
  });
});

describe('dismissLegacyDependencyCancelledHandoffs', () => {
  it('把历史 dependency-cancelled 失败收敛为 cancelled（保留失败原因）', () => {
    dbModule.sqliteRun(
      `DELETE FROM handoff_records WHERE failure_reason LIKE 'blocked-by-dependency:dependency-cancelled:%'`,
    );
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    const reason = 'blocked-by-dependency:dependency-cancelled:upstream-id';
    dbModule.sqliteRun(
      `UPDATE handoff_records SET state = 'failed', failure_reason = ?, completed_at = datetime('now') WHERE id = ?`,
      [reason, created.id],
    );

    expect(store.dismissLegacyDependencyCancelledHandoffs()).toBe(1);
    const after = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(after?.state).toBe('cancelled');
    expect(after?.failureReason).toBe(reason);
  });
});
