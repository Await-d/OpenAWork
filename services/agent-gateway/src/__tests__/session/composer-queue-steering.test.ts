/**
 * `composer-queue-steering` 的行为契约：「立刻发送」怎么取条目、怎么降级。
 *
 * 用真实内存 SQLite 而非 mock：这层依赖真实的 claim 租约、`delivery_mode` 过滤与
 * ON CONFLICT 幂等回填，mock 掉 db 只会验证到自己写的 mock。
 *
 * 落库（`persistStreamUserMessage`）不在这里测——它在 `stream.ts` 的插入点，属于回合
 * 循环的一部分；这里只保证「取走哪一条、取不到时怎么收场」这两件事不会错。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import {
  subscribeToComposerQueueEvents,
  type ComposerQueueChangedEvent,
} from '../../session/composer-queue-events-bus.js';
import {
  enqueueComposerQueueItem,
  getComposerQueueItem,
  listComposerQueueItems,
  setComposerQueueItemDeliveryMode,
  type ComposerQueueAttachment,
} from '../../session/composer-queue-store.js';
import { takeComposerQueueSteeringMessage } from '../../session/composer-queue-steering.js';

process.env['DATABASE_URL'] = ':memory:';

const OWNER_ID = 'u-steering-owner';
const SESSION_ID = 'sess-steering-1';

let dbModule: typeof DbModule;

function seed(input: {
  attachmentItems?: ComposerQueueAttachment[];
  deliveryMode?: 'queued' | 'steering';
  enqueuedAt: number;
  itemId: string;
  requiresAttachmentRebind?: boolean;
  text: string;
}) {
  enqueueComposerQueueItem({
    attachmentItems: input.attachmentItems ?? [],
    enqueuedAt: input.enqueuedAt,
    itemId: input.itemId,
    requiresAttachmentRebind: input.requiresAttachmentRebind ?? false,
    sessionId: SESSION_ID,
    text: input.text,
    userId: OWNER_ID,
  });
  if (input.deliveryMode === 'steering') {
    setComposerQueueItemDeliveryMode({
      deliveryMode: 'steering',
      itemId: input.itemId,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });
  }
}

function take() {
  return takeComposerQueueSteeringMessage({ sessionId: SESSION_ID, userId: OWNER_ID });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_composer_queue', []);
  dbModule.sqliteRun('DELETE FROM permission_requests', []);
  dbModule.sqliteRun('DELETE FROM question_requests', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OWNER_ID,
    'steering@example.com',
  ]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [SESSION_ID, OWNER_ID]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('takeComposerQueueSteeringMessage', () => {
  it('steering 条目优先于队首的普通排队条目', () => {
    // 队首是普通排队，steering 排在它后面：立刻发送不能被 FIFO 位置挡住。
    seed({ enqueuedAt: 10, itemId: 'queued-head', text: '普通排队' });
    seed({ deliveryMode: 'steering', enqueuedAt: 20, itemId: 'steer', text: '立刻发送' });

    const taken = take();

    expect(taken?.itemId).toBe('steer');
    expect(taken?.text).toBe('立刻发送');
    // 出队：普通条目仍在队列里，位置不变。
    expect(
      listComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID }).map((i) => i.id),
    ).toEqual(['queued-head']);
  });

  it('多条 steering 按入队顺序逐条取走（每次边界只插一条）', () => {
    seed({ deliveryMode: 'steering', enqueuedAt: 20, itemId: 'second', text: '第二条' });
    seed({ deliveryMode: 'steering', enqueuedAt: 10, itemId: 'first', text: '第一条' });

    expect(take()?.itemId).toBe('first');
    expect(take()?.itemId).toBe('second');
    expect(take()).toBeNull();
  });

  it('没有 steering 条目时不消费普通队列', () => {
    seed({ enqueuedAt: 10, itemId: 'queued', text: '普通排队' });

    expect(take()).toBeNull();
    expect(
      getComposerQueueItem({ itemId: 'queued', sessionId: SESSION_ID, userId: OWNER_ID }),
    ).not.toBeNull();
  });

  it('图片附件带跨端副本时装配成 input_image 并保留 artifactId', () => {
    seed({
      attachmentItems: [
        { artifactId: 'artifact-1', id: 'a1', name: 'shot.png', sizeBytes: 10, type: 'image' },
      ],
      deliveryMode: 'steering',
      enqueuedAt: 10,
      itemId: 'with-image',
      text: '看图',
    });

    const taken = take();

    expect(taken?.inputParts).toEqual([
      { type: 'input_image', artifactId: 'artifact-1', fileName: 'shot.png' },
    ]);
  });

  it('非图片附件无法在网关侧重建 → 降级为普通排队，条目保留', () => {
    seed({
      attachmentItems: [{ id: 'f1', name: 'report.pdf', sizeBytes: 10, type: 'file' }],
      deliveryMode: 'steering',
      enqueuedAt: 10,
      itemId: 'with-file',
      text: '看这个文件',
    });

    expect(take()).toBeNull();
    const item = getComposerQueueItem({
      itemId: 'with-file',
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });
    // 关键：不留在 steering 上，否则回合内插入点会一直跳过它、auto-run 也轮不到它。
    expect(item?.deliveryMode).toBe('queued');
  });

  it('图片但缺跨端副本 → 同样降级为排队（交给客户端带上真实 Blob 发送）', () => {
    seed({
      attachmentItems: [{ id: 'a1', name: 'shot.png', sizeBytes: 10, type: 'image' }],
      deliveryMode: 'steering',
      enqueuedAt: 10,
      itemId: 'missing-copy',
      text: '看图',
    });

    expect(take()).toBeNull();
    expect(
      getComposerQueueItem({ itemId: 'missing-copy', sessionId: SESSION_ID, userId: OWNER_ID })
        ?.deliveryMode,
    ).toBe('queued');
  });

  it('requiresAttachmentRebind 的条目降级为排队（不能让附件静默消失）', () => {
    seed({
      deliveryMode: 'steering',
      enqueuedAt: 10,
      itemId: 'rebind',
      requiresAttachmentRebind: true,
      text: '带附件',
    });

    expect(take()).toBeNull();
    expect(
      getComposerQueueItem({ itemId: 'rebind', sessionId: SESSION_ID, userId: OWNER_ID })
        ?.deliveryMode,
    ).toBe('queued');
  });

  it('空条目直接丢弃，不留僵尸行', () => {
    seed({ deliveryMode: 'steering', enqueuedAt: 10, itemId: 'empty', text: '   ' });

    expect(take()).toBeNull();
    expect(
      getComposerQueueItem({ itemId: 'empty', sessionId: SESSION_ID, userId: OWNER_ID }),
    ).toBeNull();
  });

  it('会话停在等待审批时不插入，条目保留 steering 语义', () => {
    seed({ deliveryMode: 'steering', enqueuedAt: 10, itemId: 'blocked', text: '等一下' });
    dbModule.sqliteRun(
      `INSERT INTO permission_requests (id, session_id, tool_name, scope, reason, risk_level, status)
       VALUES ('perm-1', ?, 'bash', 'bash *', '需要批准', 'medium', 'pending')`,
      [SESSION_ID],
    );

    expect(take()).toBeNull();
    // 原地保留（不是降级）：用户批准后的下一个边界仍应插进对话。
    expect(
      getComposerQueueItem({ itemId: 'blocked', sessionId: SESSION_ID, userId: OWNER_ID })
        ?.deliveryMode,
    ).toBe('steering');
  });

  it('restore 把条目按原语义回填（失败重试不降级成排队）', () => {
    seed({ deliveryMode: 'steering', enqueuedAt: 10, itemId: 'retry', text: '重试' });

    const taken = take();
    expect(taken?.itemId).toBe('retry');
    taken?.restore();

    const restored = getComposerQueueItem({
      itemId: 'retry',
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });
    expect(restored?.deliveryMode).toBe('steering');
    expect(restored?.enqueuedAt).toBe(10);
  });
});

/**
 * 广播契约：服务端消费同样必须发 `composer_queue.changed`。
 *
 * 现场缺陷：网关把 steering 条目取走并落库后，客户端面板仍显示那条待发消息，
 * 必须切会话 / 刷新才消失——因为客户端面板里的条目是它自己水合出来的副本，
 * 只有收到脏标记才会重读。回合内插入成功时 `user_message` 事件恰好替它兜了一次，
 * 但「客户端没 attach」「条目被降级 / 丢弃」「由 auto-run 消费」这几种情形都没有那条
 * 事件，于是面板停在旧值上，且没有任何报错可循。
 */
describe('composer_queue.changed 广播', () => {
  let received: ComposerQueueChangedEvent[] = [];
  let unsubscribe: (() => void) | null = null;

  beforeEach(() => {
    received = [];
    unsubscribe = subscribeToComposerQueueEvents((event) => received.push(event));
  });

  afterEach(() => {
    unsubscribe?.();
    unsubscribe = null;
  });

  it('出队成功发 removed（且只发一次）', () => {
    seed({ deliveryMode: 'steering', enqueuedAt: 10, itemId: 'steer', text: '立刻发送' });

    expect(take()?.itemId).toBe('steer');

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      reason: 'removed',
      sessionId: SESSION_ID,
      type: 'composer_queue.changed',
      userId: OWNER_ID,
    });
  });

  it('没有可插条目时不发（避免各端白拉一次全量）', () => {
    seed({ enqueuedAt: 10, itemId: 'queued-only', text: '普通排队' });

    expect(take()).toBeNull();
    expect(received).toHaveLength(0);
  });

  it('降级为排队发 enqueued（别端的面板要改回「待发」chip）', () => {
    seed({
      attachmentItems: [{ id: 'f1', name: 'report.pdf', sizeBytes: 10, type: 'file' }],
      deliveryMode: 'steering',
      enqueuedAt: 10,
      itemId: 'with-file',
      text: '看这个文件',
    });

    expect(take()).toBeNull();

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ reason: 'enqueued', sessionId: SESSION_ID });
  });

  it('空条目被丢弃发 removed（条目真的没了，别端必须摘掉）', () => {
    seed({ deliveryMode: 'steering', enqueuedAt: 10, itemId: 'empty', text: '   ' });

    expect(take()).toBeNull();

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ reason: 'removed', sessionId: SESSION_ID });
  });
});
