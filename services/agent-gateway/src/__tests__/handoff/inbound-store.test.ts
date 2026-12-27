/**
 * 260518-team-l1.3 改造 1 单元测试
 *
 * 覆盖：
 *   - submitInboundMessage：基础写入 + 客户端幂等
 *   - consumePendingInboundMessage：优先级排序 + 消费幂等
 *   - hasPendingCancelSignal
 *   - 过期消息自动转 expired
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as InboundStoreModule from '../../handoff/store/inbound-store.js';
import type * as TeamEventsBusModule from '../../handoff/bus/team-events-bus.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let store: typeof InboundStoreModule;
let teamEventsBus: typeof TeamEventsBusModule;

const USER_ID = 'u-inbound';
const SESSION_ID = 's-inbound';

function seedUser(id: string, email: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    email,
  ]);
}

function seedSession(sessionId: string, userId: string): void {
  // 用 pm1 role_layer 是因为本测试覆盖所有 inbound 类型（包括 clarification_answer
  // 只对 pm1 / pm2 合法）。layer-capabilities 矩阵会按 to_session.role_layer 校验。
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'demo', '{}', 'pm1')`,
    [sessionId, userId],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../handoff/store/inbound-store.js');
  teamEventsBus = await import('../../handoff/bus/team-events-bus.js');
});

beforeEach(() => {
  teamEventsBus.__clearTeamEventsBusForTesting();
  dbModule.sqliteRun('DELETE FROM session_inbound_messages', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(USER_ID, 'inbound@example.com');
  seedSession(SESSION_ID, USER_ID);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('submitInboundMessage', () => {
  it('基础写入：返回 record + reused=false', () => {
    const result = store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'hello' },
    });
    expect(result.reused).toBe(false);
    expect(result.record.id).toBeTruthy();
    expect(result.record.state).toBe('pending');
    expect(result.record.messageType).toBe('user_input');
  });

  it('客户端幂等：同一 idempotencyKey 复用记录', () => {
    const first = store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'hello' },
      clientIdempotencyKey: 'key-1',
    });
    const second = store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'world' }, // 不同 payload，但 key 同 → 应复用
      clientIdempotencyKey: 'key-1',
    });
    expect(second.reused).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    // payload 仍是第一次的
    expect((second.record.payload as { text: string }).text).toBe('hello');
  });

  it('cancel_signal 默认无 expires_at（永不过期）', () => {
    const r = store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'cancel_signal',
      payload: { reason: 'user-cancelled' },
    });
    expect(r.record.expiresAt).toBeNull();
  });

  it('内部层 submitInbound 也会发布 session.inbound.submitted 实时事件', () => {
    dbModule.sqliteRun(`UPDATE sessions SET role_layer = 'reception' WHERE id = ?`, [SESSION_ID]);
    const events: TeamEventsBusModule.TeamEventEnvelope[] = [];
    const unsubscribe = teamEventsBus.subscribeToTeamEvents((event) => {
      events.push(event);
    });
    try {
      store.submitInboundMessage({
        userId: USER_ID,
        toSessionId: SESSION_ID,
        fromRoleLayer: 'pm2',
        messageType: 'escalation_request',
        payload: {
          fromLayer: 'pm2',
          fromSessionId: 'pm2-session',
          pm2HandoffId: 'handoff-pm2-review',
          reason: 'review_failed_threshold',
          context: '评审连续失败，等待用户决策',
          suggestedActions: [
            { label: '修宪法', action: 'edit_constitution' },
            { label: '改需求', action: 'edit_original_request' },
          ],
        },
      });

      expect(events).toEqual([
        expect.objectContaining({
          type: 'session.inbound.submitted',
          sessionId: SESSION_ID,
          layer: 'pm2',
          userId: USER_ID,
          payload: expect.objectContaining({
            blocking: true,
            fromSessionId: 'pm2-session',
            handoffId: 'handoff-pm2-review',
            messageType: 'escalation_request',
            reason: 'review_failed_threshold',
            summary: '评审连续失败，等待用户决策',
            suggestedActions: [
              { label: '修宪法', action: 'edit_constitution' },
              { label: '改需求', action: 'edit_original_request' },
            ],
          }),
        }),
      ]);
    } finally {
      unsubscribe();
    }
  });
});

describe('consumePendingInboundMessage', () => {
  it('返回 null 当没有 pending', () => {
    const m = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 0,
    });
    expect(m).toBeNull();
  });

  it('优先级：cancel > pause > clarification > user_input', () => {
    // 故意倒序提交
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'a' },
    });
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'clarification_answer',
      payload: { answer: 'b' },
    });
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'pause_signal',
      payload: { pausedBy: USER_ID },
    });
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'cancel_signal',
      payload: { reason: 'x' },
    });

    const first = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 0,
    });
    expect(first?.messageType).toBe('cancel_signal');
    const second = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 1,
    });
    expect(second?.messageType).toBe('pause_signal');
    const third = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 2,
    });
    expect(third?.messageType).toBe('clarification_answer');
    const fourth = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 3,
    });
    expect(fourth?.messageType).toBe('user_input');
  });

  it('已消费的不再返回', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'x' },
    });
    const first = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 0,
    });
    expect(first).not.toBeNull();
    const second = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 1,
    });
    expect(second).toBeNull();
  });
});

describe('业务消息租约', () => {
  it('通用消费者不能领取 reception outbox 负责的消息', () => {
    const submitted = store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: {},
      clientIdempotencyKey: 'outbox-owned',
    });
    dbModule.sqliteRun('INSERT INTO team_inbound_outbox (inbound_id, request_id) VALUES (?, ?)', [
      submitted.record.id,
      'outbox-request',
    ]);
    expect(
      store.consumePendingInboundMessage({ toSessionId: SESSION_ID, loopIteration: 0 }),
    ).toBeNull();
    expect(store.listPendingInboundMessages(SESSION_ID)).toHaveLength(1);
  });

  it('失败释放可重试，五次失败进入 dead，续租和释放拒绝失效 token', () => {
    const submitted = store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: {},
      clientIdempotencyKey: 'exhausted',
    });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const claimed = store.consumePendingInboundMessage({
        toSessionId: SESSION_ID,
        loopIteration: attempt,
        nowMs: 1000,
      });
      expect(claimed?.attemptCount).toBe(attempt);
      const lease = { messageId: claimed!.id, leaseToken: claimed!.leaseToken!, nowMs: 1001 };
      expect(store.releaseInboundMessage({ ...lease, leaseToken: 'wrong' })).toBe(false);
      expect(store.renewInboundMessage(lease)).toBe(true);
      expect(store.releaseInboundMessage({ ...lease, lastError: 'retryable' })).toBe(true);
    }
    expect(
      store.consumePendingInboundMessage({
        toSessionId: SESSION_ID,
        loopIteration: 6,
        nowMs: 1002,
      }),
    ).toBeNull();
    expect(
      store.submitInboundMessage({
        userId: USER_ID,
        toSessionId: SESSION_ID,
        fromRoleLayer: 'reception',
        messageType: 'user_input',
        payload: {},
        clientIdempotencyKey: 'exhausted',
      }).record,
    ).toMatchObject({ id: submitted.record.id, state: 'dead' });
  });

  it('五次领取均租约过期后不再重投，且过期 token 不可续租或释放', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: {},
    });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const claimed = store.consumePendingInboundMessage({
        toSessionId: SESSION_ID,
        loopIteration: attempt,
        nowMs: attempt * 60_000,
      });
      const expired = {
        messageId: claimed!.id,
        leaseToken: claimed!.leaseToken!,
        nowMs: (attempt + 1) * 60_000,
      };
      expect(store.ackInboundMessage(expired)).toBe(false);
      expect(store.renewInboundMessage(expired)).toBe(false);
      expect(store.releaseInboundMessage(expired)).toBe(false);
    }
    expect(
      store.consumePendingInboundMessage({
        toSessionId: SESSION_ID,
        loopIteration: 5,
        nowMs: 300_000,
      }),
    ).toBeNull();
  });

  it('幂等范围含目标 session，延后事件不会提前发布或带租约 token', () => {
    seedSession('second-inbound', USER_ID);
    const events: TeamEventsBusModule.TeamEventEnvelope[] = [];
    const unsubscribe = teamEventsBus.subscribeToTeamEvents((event) => events.push(event));
    try {
      dbModule.sqliteTransaction(() => {
        const first = store.submitInboundMessage({
          userId: USER_ID,
          toSessionId: SESSION_ID,
          fromRoleLayer: 'reception',
          messageType: 'user_input',
          payload: {},
          clientIdempotencyKey: 'shared',
        });
        const second = store.submitInboundMessage({
          userId: USER_ID,
          toSessionId: 'second-inbound',
          fromRoleLayer: 'reception',
          messageType: 'user_input',
          payload: {},
          clientIdempotencyKey: 'shared',
        });
        expect(second.reused).toBe(false);
        expect(second.record.id).not.toBe(first.record.id);
        expect(events).toHaveLength(0);
        expect(first.record).not.toHaveProperty('leaseToken');
      });
      expect(events).toHaveLength(2);
      expect(events[0]?.payload).not.toHaveProperty('leaseToken');
      expect(() =>
        dbModule.sqliteTransaction(() => {
          store.submitInboundMessage({
            userId: USER_ID,
            toSessionId: SESSION_ID,
            fromRoleLayer: 'reception',
            messageType: 'user_input',
            payload: {},
            clientIdempotencyKey: 'rolled-back',
          });
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
      expect(events).toHaveLength(2);
    } finally {
      unsubscribe();
    }
  });

  it('原子领取独占、过期重投且旧 token 不得 ACK', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'retry' },
    });
    const first = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 0,
      nowMs: 1000,
    });
    expect(first?.state).toBe('processing');
    expect(
      store.consumePendingInboundMessage({
        toSessionId: SESSION_ID,
        loopIteration: 1,
        nowMs: 1001,
      }),
    ).toBeNull();
    const second = store.consumePendingInboundMessage({
      toSessionId: SESSION_ID,
      loopIteration: 2,
      nowMs: 61000,
    });
    expect(second?.id).toBe(first?.id);
    expect(second?.attemptCount).toBe(2);
    expect(second?.leaseToken).not.toBe(first?.leaseToken);
    expect(
      store.ackInboundMessage({
        messageId: first!.id,
        leaseToken: first!.leaseToken!,
        nowMs: 61001,
      }),
    ).toBe(false);
    expect(
      store.ackInboundMessage({ messageId: second!.id, leaseToken: 'wrong', nowMs: 61001 }),
    ).toBe(false);
    expect(
      store.ackInboundMessage({
        messageId: second!.id,
        leaseToken: second!.leaseToken!,
        nowMs: 61001,
      }),
    ).toBe(true);
  });
});

describe('hasPendingCancelSignal', () => {
  it('无 cancel 时返回 false', () => {
    expect(store.hasPendingCancelSignal(SESSION_ID)).toBe(false);
  });

  it('有 cancel 时返回 true', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'cancel_signal',
      payload: { reason: 'x' },
    });
    expect(store.hasPendingCancelSignal(SESSION_ID)).toBe(true);
  });

  it('cancel 已消费后返回 false', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'cancel_signal',
      payload: { reason: 'x' },
    });
    store.consumePendingInboundMessage({ toSessionId: SESSION_ID, loopIteration: 0 });
    expect(store.hasPendingCancelSignal(SESSION_ID)).toBe(false);
  });
});

describe('consumePendingControlSignal', () => {
  it('只消费控制信号，cancel 优先于 pause/resume', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'system',
      messageType: 'pause_signal',
      payload: {},
    });
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'system',
      messageType: 'cancel_signal',
      payload: { reason: 'stop' },
    });
    const first = store.consumePendingControlSignal({ toSessionId: SESSION_ID, loopIteration: 0 });
    expect(first?.messageType).toBe('cancel_signal');
    const second = store.consumePendingControlSignal({ toSessionId: SESSION_ID, loopIteration: 1 });
    expect(second?.messageType).toBe('pause_signal');
    const third = store.consumePendingControlSignal({ toSessionId: SESSION_ID, loopIteration: 2 });
    expect(third).toBeNull();
  });

  it('绝不消费业务消息（user_input / clarification_answer）', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'hi' },
    });
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'clarification_answer',
      payload: { questionId: 'q1', answer: 'a' },
    });

    // 没有任何控制信号 → 返回 null，且业务消息仍 pending（未被吞）。
    expect(store.consumePendingControlSignal({ toSessionId: SESSION_ID })).toBeNull();
    const stillPending = store.listPendingInboundMessages(SESSION_ID);
    expect(stillPending).toHaveLength(2);
    expect(stillPending.every((m) => m.state === 'pending')).toBe(true);
  });

  it('消费后幂等：同一信号不会被返回两次', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'system',
      messageType: 'cancel_signal',
      payload: { reason: 'x' },
    });
    expect(store.consumePendingControlSignal({ toSessionId: SESSION_ID })?.messageType).toBe(
      'cancel_signal',
    );
    expect(store.consumePendingControlSignal({ toSessionId: SESSION_ID })).toBeNull();
  });
});

describe('discardPendingControlSignals', () => {
  it('只丢弃 pending 控制信号，不碰业务消息', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'system',
      messageType: 'cancel_signal',
      payload: { reason: 'stale' },
    });
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'system',
      messageType: 'resume_signal',
      payload: {},
    });
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: '还在' },
    });
    expect(
      store.discardPendingControlSignals({
        toSessionId: SESSION_ID,
        beforeMs: Date.now() + 5_000,
      }),
    ).toBe(2);
    expect(store.consumePendingControlSignal({ toSessionId: SESSION_ID })).toBeNull();
    const pending = store.listPendingInboundMessages(SESSION_ID);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.messageType).toBe('user_input');
    expect(pending[0]?.state).toBe('pending');
  });
});

describe('listPendingInboundMessages', () => {
  it('返回当前 pending（按 created_at 升序）', () => {
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'a' },
    });
    store.submitInboundMessage({
      userId: USER_ID,
      toSessionId: SESSION_ID,
      fromRoleLayer: 'reception',
      messageType: 'user_input',
      payload: { text: 'b' },
    });
    const list = store.listPendingInboundMessages(SESSION_ID);
    expect(list).toHaveLength(2);
    expect(list.every((m) => m.state === 'pending')).toBe(true);
  });
});

describe('resolveClarificationEscalationRequest', () => {
  it('回答单条澄清会更新 escalation_request payload，并在全部解决后转 consumed', () => {
    dbModule.sqliteRun(
      `INSERT INTO session_inbound_messages
        (id, user_id, to_session_id, from_role_layer, message_type, payload_json, state)
       VALUES ('clarify-inbound-store', ?, ?, 'pm1', 'escalation_request', ?, 'pending')`,
      [
        USER_ID,
        SESSION_ID,
        JSON.stringify({
          fromLayer: 'pm1',
          fromSessionId: 'pm1-session',
          reason: 'needs_clarification',
          escalationRound: 0,
          context: '需要补充信息',
          suggestedActions: [{ label: '回答', action: 'answer' }],
          questions: [
            { id: 'q-1', question: '认证方式？', context: '登录模块' },
            { id: 'q-2', question: '部署方式？', context: '运维模块' },
          ],
        }),
      ],
    );

    const first = store.resolveClarificationEscalationRequest({
      answer: 'OAuth',
      answeredAt: 123,
      questionId: 'q-1',
      sessionId: SESSION_ID,
      status: 'answered',
      userId: USER_ID,
    });
    expect(first?.state).toBe('pending');
    expect(
      (first?.payload as { questions: Array<Record<string, unknown>> }).questions[0],
    ).toMatchObject({
      id: 'q-1',
      answer: 'OAuth',
      answeredAt: 123,
      status: 'answered',
    });

    const second = store.resolveClarificationEscalationRequest({
      answeredAt: 456,
      questionId: 'q-2',
      sessionId: SESSION_ID,
      status: 'dismissed',
      userId: USER_ID,
    });
    expect(second?.state).toBe('consumed');
    expect(
      (second?.payload as { questions: Array<Record<string, unknown>> }).questions[1],
    ).toMatchObject({
      id: 'q-2',
      answeredAt: 456,
      status: 'dismissed',
    });

    const row = dbModule.sqliteGet<{ state: string }>(
      `SELECT state FROM session_inbound_messages WHERE id = ? LIMIT 1`,
      ['clarify-inbound-store'],
    );
    expect(row?.state).toBe('consumed');
  });

  it('同一 user 两个会话使用相同 questionId 时，只更新 sessionId 匹配的会话', () => {
    const OTHER_SESSION_ID = 's-inbound-other';
    seedSession(OTHER_SESSION_ID, USER_ID);
    const payload = (fromSessionId: string) =>
      JSON.stringify({
        fromLayer: 'pm1',
        fromSessionId,
        reason: 'needs_clarification',
        escalationRound: 0,
        context: '需要确认',
        questions: [{ id: 'q-1', question: '认证方式？', context: '登录模块' }],
      });
    dbModule.sqliteRun(
      `INSERT INTO session_inbound_messages
        (id, user_id, to_session_id, from_role_layer, message_type, payload_json, state, created_at)
       VALUES ('clarify-scope-a', ?, ?, 'pm1', 'escalation_request', ?, 'pending', datetime('now', '-2 minutes'))`,
      [USER_ID, SESSION_ID, payload('pm1-a')],
    );
    dbModule.sqliteRun(
      `INSERT INTO session_inbound_messages
        (id, user_id, to_session_id, from_role_layer, message_type, payload_json, state, created_at)
       VALUES ('clarify-scope-b', ?, ?, 'pm1', 'escalation_request', ?, 'pending', datetime('now'))`,
      [USER_ID, OTHER_SESSION_ID, payload('pm1-b')],
    );

    const resolved = store.resolveClarificationEscalationRequest({
      answer: 'OAuth',
      answeredAt: 789,
      questionId: 'q-1',
      sessionId: SESSION_ID,
      status: 'answered',
      userId: USER_ID,
    });
    expect(resolved?.id).toBe('clarify-scope-a');
    expect(resolved?.state).toBe('consumed');

    const queryState = (id: string) =>
      dbModule.sqliteGet<{ payload_json: string; state: string }>(
        `SELECT payload_json, state FROM session_inbound_messages WHERE id = ? LIMIT 1`,
        [id],
      );
    const rowA = queryState('clarify-scope-a');
    const rowB = queryState('clarify-scope-b');
    expect(rowA?.state).toBe('consumed');
    expect(JSON.parse(rowA?.payload_json ?? '{}').questions[0]).toMatchObject({
      id: 'q-1',
      answer: 'OAuth',
      answeredAt: 789,
      status: 'answered',
    });
    expect(rowB?.state).toBe('pending');
    expect(JSON.parse(rowB?.payload_json ?? '{}').questions[0]).toMatchObject({
      id: 'q-1',
      question: '认证方式？',
    });
    expect(JSON.parse(rowB?.payload_json ?? '{}').questions[0].status).toBeUndefined();

    expect(
      store.resolveClarificationEscalationRequest({
        answeredAt: 790,
        questionId: 'q-1',
        sessionId: 's-inbound-not-matching',
        status: 'dismissed',
        userId: USER_ID,
      }),
    ).toBeNull();
    expect(queryState('clarify-scope-b')?.state).toBe('pending');
  });

  it('按 payload.fromSessionId 匹配当前澄清发起会话（兼容前端提交路径）', () => {
    dbModule.sqliteRun(
      `INSERT INTO session_inbound_messages
        (id, user_id, to_session_id, from_role_layer, message_type, payload_json, state)
       VALUES ('clarify-from-session', ?, ?, 'pm1', 'escalation_request', ?, 'pending')`,
      [
        USER_ID,
        SESSION_ID,
        JSON.stringify({
          fromLayer: 'pm1',
          fromSessionId: 'pm1-session-x',
          reason: 'needs_clarification',
          escalationRound: 0,
          context: '需要确认',
          questions: [{ id: 'q-from', question: '谁负责？' }],
        }),
      ],
    );

    expect(
      store.resolveClarificationEscalationRequest({
        answeredAt: 100,
        questionId: 'q-from',
        sessionId: 'pm1-other-session',
        status: 'dismissed',
        userId: USER_ID,
      }),
    ).toBeNull();

    const resolved = store.resolveClarificationEscalationRequest({
      answeredAt: 101,
      questionId: 'q-from',
      sessionId: 'pm1-session-x',
      status: 'dismissed',
      userId: USER_ID,
    });
    expect(resolved?.id).toBe('clarify-from-session');
    expect(resolved?.state).toBe('consumed');
  });
});

describe('parseGrillClarificationAnswerPayload', () => {
  it('解析含 roundNumber 的合法载荷', () => {
    expect(
      store.parseGrillClarificationAnswerPayload({
        questionId: 'goal',
        answer: '改单文件',
        roundNumber: 0,
      }),
    ).toEqual({ questionId: 'goal', answer: '改单文件', roundNumber: 0 });
  });

  it('roundNumber 可选：缺失时仍解析成功', () => {
    expect(
      store.parseGrillClarificationAnswerPayload({ questionId: 'goal', answer: 'ok' }),
    ).toEqual({
      questionId: 'goal',
      answer: 'ok',
    });
  });

  it('确认门控载荷（保留节点 id）可解析', () => {
    expect(
      store.parseGrillClarificationAnswerPayload({
        questionId: '__grill_confirm__',
        answer: 'confirmed',
        roundNumber: 3,
      }),
    ).toEqual({ questionId: '__grill_confirm__', answer: 'confirmed', roundNumber: 3 });
  });

  it('忽略额外字段', () => {
    expect(
      store.parseGrillClarificationAnswerPayload({
        questionId: 'goal',
        answer: 'ok',
        extra: 'ignored',
      }),
    ).toEqual({ questionId: 'goal', answer: 'ok' });
  });

  it('非对象 / 数组 / null 返回 null', () => {
    expect(store.parseGrillClarificationAnswerPayload(null)).toBeNull();
    expect(store.parseGrillClarificationAnswerPayload('text')).toBeNull();
    expect(store.parseGrillClarificationAnswerPayload([])).toBeNull();
  });

  it('questionId 缺失或为空字符串返回 null', () => {
    expect(store.parseGrillClarificationAnswerPayload({ answer: 'ok' })).toBeNull();
    expect(store.parseGrillClarificationAnswerPayload({ questionId: '', answer: 'ok' })).toBeNull();
  });

  it('answer 缺失或为空字符串返回 null', () => {
    expect(store.parseGrillClarificationAnswerPayload({ questionId: 'goal' })).toBeNull();
    expect(
      store.parseGrillClarificationAnswerPayload({ questionId: 'goal', answer: '' }),
    ).toBeNull();
  });

  it('roundNumber 非法（负数 / 非整数 / 非数字）返回 null', () => {
    expect(
      store.parseGrillClarificationAnswerPayload({
        questionId: 'goal',
        answer: 'ok',
        roundNumber: -1,
      }),
    ).toBeNull();
    expect(
      store.parseGrillClarificationAnswerPayload({
        questionId: 'goal',
        answer: 'ok',
        roundNumber: 1.5,
      }),
    ).toBeNull();
    expect(
      store.parseGrillClarificationAnswerPayload({
        questionId: 'goal',
        answer: 'ok',
        roundNumber: '0',
      }),
    ).toBeNull();
  });
});
