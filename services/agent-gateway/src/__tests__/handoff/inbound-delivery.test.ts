import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readUserInputFileMeta } from '@openAwork/shared';
import type * as Db from '../../infra/db.js';
import type * as Delivery from '../../handoff/workflow/inbound-delivery-dispatcher.js';
import { submitInboundWithHistory } from '../../handoff/store/inbound-delivery.js';
import { SESSION_RUNTIME_THREAD_STALE_AFTER_MS } from '../../session/session-runtime-thread-store.js';

const mocks = vi.hoisted(() => ({ orchestrate: vi.fn() }));
vi.mock('../../handoff/runner/reception-orchestrator.js', () => ({
  orchestrateReceptionInput: mocks.orchestrate,
}));
process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
let db: typeof Db;
let delivery: typeof Delivery;
const userId = 'u-delivery';
const sessionId = 's-delivery';
const workspaceRoots: string[] = [];

function seedSession(id = sessionId, status = 'idle') {
  db.sqliteRun(
    "INSERT INTO sessions(id,user_id,title,role_layer,state_status,metadata_json) VALUES (?,?,'reception','reception',?,'{}')",
    [id, userId, status],
  );
}
function submit(id = sessionId, key = 'delivery-1') {
  return submitInboundWithHistory({
    userId,
    toSessionId: id,
    roleLayer: 'reception',
    fromRoleLayer: 'user',
    messageType: 'user_input',
    payload: { text: '你好' },
    clientIdempotencyKey: key,
    requestId: key,
  });
}
function read(id: string) {
  return db.sqliteGet<{ state: string; attempt_count: number; last_error: string | null }>(
    'SELECT state, attempt_count, last_error FROM team_inbound_outbox WHERE inbound_id = ?',
    [id],
  );
}
beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.migrate();
  delivery = await import('../../handoff/workflow/inbound-delivery-dispatcher.js');
});
beforeEach(() => {
  db.sqliteRun('DELETE FROM users');
  db.sqliteRun("INSERT INTO users(id,email,password_hash) VALUES (?,'delivery@example.test','x')", [
    userId,
  ]);
  seedSession();
  mocks.orchestrate.mockReset().mockResolvedValue({ triggered: false, reason: 'direct-answer' });
});
afterAll(async () => {
  await db.closeDb();
  for (const root of workspaceRoots) rmSync(root, { recursive: true, force: true });
});

describe('持久入站投递', () => {
  it('提交后尚未执行仍保留责任，新dispatcher扫描后确认且幂等', async () => {
    const item = submit();
    expect(read(item.record.id)?.state).toBe('pending');
    expect(mocks.orchestrate).not.toHaveBeenCalled();
    await delivery.dispatchInboundDeliveries();
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
    expect(read(item.record.id)).toMatchObject({ state: 'delivered', attempt_count: 1 });
  });

  it('确定性业务拒绝直接 delivered，不重试且不追加死信文案', async () => {
    for (const reason of [
      'too-many-images',
      'too-many-image-sources',
      'image-source-unavailable',
      'l1-fast-lane',
      'cancelled-active-work',
      'discuss-answer',
      'grill-answer',
    ]) {
      db.sqliteRun('DELETE FROM sessions WHERE id = ?', [sessionId]);
      db.sqliteRun('DELETE FROM users WHERE id = ?', [userId]);
      db.sqliteRun(
        "INSERT INTO users(id,email,password_hash) VALUES (?,'delivery@example.test','x')",
        [userId],
      );
      seedSession();
      mocks.orchestrate.mockReset().mockResolvedValueOnce({ triggered: false, reason });
      const item = submit(sessionId, `deterministic-${reason}`);
      await delivery.dispatchInboundDeliveries();
      expect(read(item.record.id)).toMatchObject({
        state: 'delivered',
        attempt_count: 1,
        last_error: null,
      });
      await delivery.dispatchInboundDeliveries();
      expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
      expect(read(item.record.id)).toMatchObject({ state: 'delivered', attempt_count: 1 });
      const { listSessionMessagesV2 } = await import('../../message/message-v2-adapter.js');
      const assistantTexts = listSessionMessagesV2({ sessionId, userId })
        .filter((message) => message.role === 'assistant')
        .flatMap((message) =>
          message.content
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text),
        );
      expect(assistantTexts.some((text) => text.includes('多次投递'))).toBe(false);
    }
  });

  it('瞬时失败原因仍保留投递责任并允许重试', async () => {
    const item = submit();
    mocks.orchestrate.mockResolvedValueOnce({ triggered: false, reason: 'llm-failed' });
    await delivery.dispatchInboundDeliveries();
    expect(read(item.record.id)).toMatchObject({ state: 'pending', attempt_count: 1 });
  });

  it('业务失败保留投递责任，重试后不重复用户历史', async () => {
    const item = submit();
    mocks.orchestrate.mockRejectedValueOnce(new Error('temporary'));
    await delivery.dispatchInboundDeliveries();
    expect(read(item.record.id)).toMatchObject({ state: 'pending', attempt_count: 1 });
    db.sqliteRun('UPDATE team_inbound_outbox SET available_at_ms = 0');
    await delivery.dispatchInboundDeliveries();
    expect(read(item.record.id)?.state).toBe('delivered');
    const { listSessionMessagesV2 } = await import('../../message/message-v2-adapter.js');
    expect(
      listSessionMessagesV2({ sessionId, userId }).filter((m) => m.role === 'user'),
    ).toHaveLength(1);
  });

  it('取件进程消失后过期租约可恢复，已持久化业务收据不重跑', async () => {
    const item = submit();
    db.sqliteRun(
      "UPDATE team_inbound_outbox SET state='processing', lease_token='crashed', lease_until_ms=1, attempt_count=1, outcome_json=?",
      [JSON.stringify({ triggered: false, reason: 'grill-question' })],
    );
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).not.toHaveBeenCalled();
    expect(read(item.record.id)?.state).toBe('delivered');
  });

  it('忙时等待而非消费，空闲后无需再次提交即可处理', async () => {
    const { upsertSessionRuntimeThread, clearSessionRuntimeThread } =
      await import('../../session/session-runtime-thread-store.js');
    upsertSessionRuntimeThread({ sessionId, userId, clientRequestId: 'live-stream' });
    db.sqliteRun("UPDATE sessions SET state_status='running' WHERE id=?", [sessionId]);
    const item = submit();
    await delivery.dispatchInboundDeliveries();
    expect(read(item.record.id)).toMatchObject({ state: 'pending', attempt_count: 0 });
    clearSessionRuntimeThread({ sessionId, userId });
    db.sqliteRun("UPDATE sessions SET state_status='idle' WHERE id=?", [sessionId]);
    await delivery.dispatchInboundDeliveries();
    expect(read(item.record.id)?.state).toBe('delivered');
  });

  it('reception 有活跃 handoff 时普通输入仍即时投递，不被后台链长期阻塞', async () => {
    const { createHandoff } = await import('../../handoff/store/handoff-store.js');
    createHandoff({
      userId,
      fromSessionId: sessionId,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: '后台任务' },
    });
    const item = submit(sessionId, 'question-during-handoff');
    mocks.orchestrate.mockResolvedValueOnce({ triggered: false, reason: 'light-answer' });
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
    expect(read(item.record.id)).toMatchObject({ state: 'delivered', attempt_count: 1 });
  });

  it('deferred 工作意图等活跃 handoff 结束后自动重投，且不阻塞后续提问', async () => {
    const { createHandoff } = await import('../../handoff/store/handoff-store.js');
    const active = createHandoff({
      userId,
      fromSessionId: sessionId,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: '后台任务' },
    });
    const deferredItem = submit(sessionId, 'deferred-work');
    mocks.orchestrate.mockResolvedValueOnce({
      triggered: false,
      reason: 'deferred-until-handoff-free',
    });
    await delivery.dispatchInboundDeliveries();
    expect(read(deferredItem.record.id)?.state).toBe('deferred');
    expect(mocks.orchestrate).toHaveBeenCalledTimes(1);

    // 后续只读提问仍能在后台 handoff 运行期间即时交付
    const questionItem = submit(sessionId, 'question-after-deferred');
    mocks.orchestrate.mockResolvedValueOnce({ triggered: false, reason: 'direct-answer' });
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).toHaveBeenCalledTimes(2);
    expect(read(questionItem.record.id)?.state).toBe('delivered');
    expect(read(deferredItem.record.id)?.state).toBe('deferred');

    // handoff 结束后调度器自动重新投递 deferred 项，无需用户重发
    db.sqliteRun("UPDATE handoff_records SET state = 'completed' WHERE id = ?", [active.id]);
    mocks.orchestrate.mockResolvedValueOnce({ triggered: false, reason: 'direct-answer' });
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).toHaveBeenCalledTimes(3);
    expect(read(deferredItem.record.id)?.state).toBe('delivered');
  });

  it('下游子树仍有活跃 handoff 时，deferred 消息保持等待而不提前重投', async () => {
    const { createHandoff } = await import('../../handoff/store/handoff-store.js');
    // 先制造一条待重投的 deferred 记录
    const active = createHandoff({
      userId,
      fromSessionId: sessionId,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: '后台任务' },
    });
    const deferredItem = submit(sessionId, 'deferred-downstream');
    mocks.orchestrate.mockResolvedValueOnce({
      triggered: false,
      reason: 'deferred-until-handoff-free',
    });
    await delivery.dispatchInboundDeliveries();
    expect(read(deferredItem.record.id)?.state).toBe('deferred');
    db.sqliteRun("UPDATE handoff_records SET state = 'completed' WHERE id = ?", [active.id]);

    // 接待层自身 handoff 已完成，但下游子会话仍有活跃 handoff
    const childSessionId = 's-delivery-pm1-child';
    db.sqliteRun(
      `INSERT INTO sessions(id,user_id,title,role_layer,state_status,metadata_json,team_parent_session_id)
       VALUES (?,?,'pm1','pm1','idle','{}',?)`,
      [childSessionId, userId, sessionId],
    );
    const childHandoff = createHandoff({
      userId,
      fromSessionId: childSessionId,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
      payload: { goal: '下游仍在执行' },
    });
    mocks.orchestrate.mockClear();
    mocks.orchestrate.mockResolvedValue({ triggered: false, reason: 'direct-answer' });
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).not.toHaveBeenCalled();
    expect(read(deferredItem.record.id)?.state).toBe('deferred');

    // 下游链结束后才允许自动重投
    db.sqliteRun("UPDATE handoff_records SET state = 'completed' WHERE id = ?", [childHandoff.id]);
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
    expect(read(deferredItem.record.id)?.state).toBe('delivered');
  });

  it('快重启旧心跳过期后，pending输入不需访问前端即可恢复', async () => {
    const item = submit();
    const { upsertSessionRuntimeThread } =
      await import('../../session/session-runtime-thread-store.js');
    const now = Date.now();
    upsertSessionRuntimeThread({
      sessionId,
      userId,
      clientRequestId: 'crashed-stream',
      heartbeatAtMs: now,
    });
    db.sqliteRun("UPDATE sessions SET state_status='running' WHERE id=?", [sessionId]);
    await delivery.dispatchInboundDeliveries({ nowMs: now });
    expect(read(item.record.id)).toMatchObject({ state: 'pending', attempt_count: 0 });
    // 必须越过心跳过期阈值本身，不能写一个比它小的魔数：阈值是
    // `SESSION_RUNTIME_THREAD_STALE_AFTER_MS`（45s），而这里原先写的是 21s ——
    // 那时心跳仍算新鲜，会话还停在 running，投递当然不会发生，用例白白变红。
    await delivery.dispatchInboundDeliveries({
      nowMs: now + SESSION_RUNTIME_THREAD_STALE_AFTER_MS + 1_000,
    });
    expect(read(item.record.id)?.state).toBe('delivered');
  });

  it('崩溃遗留running且无活跃线程时，过期投递自动恢复', async () => {
    const item = submit();
    db.sqliteRun("UPDATE sessions SET state_status='running' WHERE id=?", [sessionId]);
    db.sqliteRun(
      "UPDATE team_inbound_outbox SET state='processing', lease_token='crashed', lease_until_ms=1, attempt_count=1",
    );
    await delivery.dispatchInboundDeliveries();
    expect(read(item.record.id)?.state).toBe('delivered');
  });

  it('崩溃遗留 running 且入站已 deferred 时也能恢复投递', async () => {
    const item = submit();
    db.sqliteRun("UPDATE sessions SET state_status='running' WHERE id=?", [sessionId]);
    db.sqliteRun(
      "UPDATE team_inbound_outbox SET state='deferred', attempt_count=0, available_at_ms=0, lease_token=NULL, lease_until_ms=NULL WHERE inbound_id=?",
      [item.record.id],
    );
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
    expect(read(item.record.id)?.state).toBe('delivered');
  });

  it('队首16个忙会话不会遮住后方空闲会话', async () => {
    const { upsertSessionRuntimeThread } =
      await import('../../session/session-runtime-thread-store.js');
    for (let i = 0; i < 16; i++) {
      const id = `busy-${i}`;
      seedSession(id, 'running');
      upsertSessionRuntimeThread({ sessionId: id, userId, clientRequestId: `live-${i}` });
      submit(id, id);
    }
    const item = submit();
    await delivery.dispatchInboundDeliveries();
    expect(read(item.record.id)?.state).toBe('delivered');
  });

  it('长请求未结束时扫描及时返回，下一会话仍可领取', async () => {
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocks.orchestrate.mockImplementationOnce(async () => {
      await slow;
      return { triggered: false, reason: 'direct-answer' };
    });
    const first = submit();
    try {
      await delivery.dispatchInboundDeliveries({ waitForCompletion: false });
      expect(read(first.record.id)?.state).toBe('processing');
      seedSession('next-idle');
      const next = submit('next-idle', 'next-idle');
      await delivery.dispatchInboundDeliveries();
      expect(read(next.record.id)?.state).toBe('delivered');
      expect(read(first.record.id)?.state).toBe('processing');
    } finally {
      finish();
      await vi.waitFor(() => expect(read(first.record.id)?.state).toBe('delivered'));
    }
  });

  it('租约超时达到上限后显式死信，不无限重投', async () => {
    const item = submit();
    db.sqliteRun(
      "UPDATE team_inbound_outbox SET state='processing', lease_token='crashed', lease_until_ms=1, attempt_count=5",
    );
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).not.toHaveBeenCalled();
    expect(read(item.record.id)?.state).toBe('dead');
  });

  it('取消信号待处理时不得先运行新的业务输入', async () => {
    const item = submit();
    const { submitInboundMessage } = await import('../../handoff/store/inbound-store.js');
    submitInboundMessage({
      userId,
      toSessionId: sessionId,
      fromRoleLayer: 'user',
      messageType: 'cancel_signal',
      payload: {},
    });
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).not.toHaveBeenCalled();
    expect(read(item.record.id)?.state).toBe('pending');
  });

  it('空闲会话的取消信号被消费后，下一轮仍会投递业务输入（不永久卡死）', async () => {
    const item = submit();
    const { submitInboundMessage } = await import('../../handoff/store/inbound-store.js');
    submitInboundMessage({
      userId,
      toSessionId: sessionId,
      fromRoleLayer: 'system',
      messageType: 'cancel_signal',
      payload: { reason: 'cascade-cancel' },
    });
    // 第一轮：控制信号优先被消费，业务输入本轮不抢跑。
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).not.toHaveBeenCalled();
    expect(read(item.record.id)?.state).toBe('pending');
    // 第二轮：pending control 已清空，业务输入正常投递（此前的实现会永久停在这里）。
    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
    expect(read(item.record.id)?.state).toBe('delivered');
  });

  it('心跳写库异常不逃逸，旧worker不确认已失去的租约', async () => {
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocks.orchestrate.mockImplementationOnce(async () => {
      await slow;
      return { triggered: false, reason: 'direct-answer' };
    });
    const item = submit();
    vi.useFakeTimers();
    try {
      await delivery.dispatchInboundDeliveries({ waitForCompletion: false });
      db.sqliteRun(
        "CREATE TRIGGER reject_delivery_heartbeat BEFORE UPDATE OF lease_until_ms ON team_inbound_outbox BEGIN SELECT RAISE(ABORT, 'heartbeat unavailable'); END",
      );
      await vi.advanceTimersByTimeAsync(20_000);
      expect(read(item.record.id)?.state).toBe('processing');
    } finally {
      db.sqliteRun('DROP TRIGGER IF EXISTS reject_delivery_heartbeat');
      finish();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
    expect(read(item.record.id)?.state).toBe('processing');
    db.sqliteRun('UPDATE team_inbound_outbox SET lease_until_ms = 1');
    await delivery.dispatchInboundDeliveries();
    expect(read(item.record.id)?.state).toBe('delivered');
  });

  it('过期输入不再执行且不能永久遮住下一个输入', async () => {
    const old = submit();
    db.sqliteRun(
      "UPDATE session_inbound_messages SET expires_at='2000-01-01 00:00:00' WHERE id=?",
      [old.record.id],
    );
    const next = submit(sessionId, 'next');
    await delivery.dispatchInboundDeliveries();
    expect(read(old.record.id)?.state).toBe('dead');
    await delivery.dispatchInboundDeliveries();
    expect(read(next.record.id)?.state).toBe('delivered');
  });

  it('长 user_input 落盘为工作区文件索引，并把元数据传给编排层', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openawork-team-long-input-'));
    workspaceRoots.push(root);
    db.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ workingDirectory: root }),
      sessionId,
    ]);
    const longText = `# 长需求\n${'需要团队处理的详细内容。'.repeat(800)}`;
    expect(longText.length).toBeGreaterThan(8000);

    const item = submitInboundWithHistory({
      userId,
      toSessionId: sessionId,
      roleLayer: 'reception',
      fromRoleLayer: 'user',
      messageType: 'user_input',
      payload: { text: longText },
      clientIdempotencyKey: 'long-input-1',
      requestId: 'long-input-1',
    });

    const { listMessagesWithParts } = await import('../../message/message-store-v2.js');
    const stored = listMessagesWithParts({ sessionId, userId }).find(
      (message) => message.info.role === 'user',
    );
    const textPart = stored?.parts.find((part) => part.type === 'text');
    expect(textPart?.type).toBe('text');
    if (textPart?.type !== 'text') return;
    // 原文完整保留（UI / 编辑重发仍用原文），metadata 携带文件索引。
    expect(textPart.text).toBe(longText);
    const meta = readUserInputFileMeta(textPart.metadata);
    expect(meta).not.toBeNull();
    if (!meta) return;
    expect(meta.path).toMatch(/^\.openAwork\/user-input\/user-input-[0-9a-f]{16}\.md$/);
    expect(readFileSync(join(root, meta.path), 'utf8')).toBe(longText);

    const payloadRow = db.sqliteGet<{ payload_json: string }>(
      'SELECT payload_json FROM session_inbound_messages WHERE id = ?',
      [item.record.id],
    );
    expect(readUserInputFileMeta(JSON.parse(payloadRow!.payload_json))).toEqual(meta);

    await delivery.dispatchInboundDeliveries();
    expect(mocks.orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({ userIntent: longText, userInputFile: meta }),
    );
  });

  it('关闭时停止新领取并等待已启动worker完成', async () => {
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocks.orchestrate.mockImplementationOnce(async () => {
      await slow;
      return { triggered: false, reason: 'direct-answer' };
    });
    const first = submit();
    await delivery.dispatchInboundDeliveries({ waitForCompletion: false });
    let stopped = false;
    const closing = delivery.stopInboundDeliveries().then(() => {
      stopped = true;
    });
    try {
      await Promise.resolve();
      expect(stopped).toBe(false);
      seedSession('after-stop');
      const next = submit('after-stop', 'after-stop');
      await delivery.dispatchInboundDeliveries();
      expect(read(next.record.id)?.state).toBe('pending');
    } finally {
      finish();
      await closing;
    }
    expect(read(first.record.id)?.state).toBe('delivered');
    expect(stopped).toBe(true);
  });
});
