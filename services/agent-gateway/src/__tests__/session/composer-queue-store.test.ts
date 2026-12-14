/**
 * `composer-queue-store` 的行为契约。
 *
 * 这层是「刷新 / 换端不丢待发消息」的唯一真相源，因此用**真实内存 SQLite** 而非
 * mock：幂等键、FIFO 排序、跨会话 / 跨用户隔离、脏数据收敛这几条都依赖真实 SQL 语义
 * （UNIQUE / ON CONFLICT / 复合 WHERE / FK CASCADE），mock 掉 db 只会验证到自己写的
 * mock。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import {
  claimComposerQueueItems,
  claimComposerQueueItem,
  clearComposerQueue,
  COMPOSER_QUEUE_CLAIM_LEASE_MS,
  countComposerQueueItems,
  enqueueComposerQueueItem,
  getComposerQueueItem,
  listComposerQueueItems,
  listComposerQueueSteeringItems,
  releaseComposerQueueItem,
  removeComposerQueueItem,
  reorderComposerQueueItems,
  setComposerQueueItemDeliveryMode,
  updateComposerQueueItemAttachments,
} from '../../session/composer-queue-store.js';

process.env['DATABASE_URL'] = ':memory:';

const OWNER_ID = 'u-composer-queue-owner';
const OTHER_USER_ID = 'u-composer-queue-other';
const SESSION_ID = 'sess-composer-queue-1';
const OTHER_SESSION_ID = 'sess-composer-queue-2';

let dbModule: typeof DbModule;

function enqueue(input: {
  enqueuedAt: number;
  itemId: string;
  sessionId?: string;
  text: string;
  userId?: string;
}) {
  return enqueueComposerQueueItem({
    attachmentItems: [],
    enqueuedAt: input.enqueuedAt,
    itemId: input.itemId,
    requiresAttachmentRebind: false,
    sessionId: input.sessionId ?? SESSION_ID,
    text: input.text,
    userId: input.userId ?? OWNER_ID,
  });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_composer_queue', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OWNER_ID,
    'owner@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'other@example.com',
  ]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [SESSION_ID, OWNER_ID]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [
    OTHER_SESSION_ID,
    OWNER_ID,
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('enqueueComposerQueueItem', () => {
  it('按入队时间升序返回（FIFO）', () => {
    enqueue({ enqueuedAt: 30, itemId: 'c', text: '第三条' });
    enqueue({ enqueuedAt: 10, itemId: 'a', text: '第一条' });
    enqueue({ enqueuedAt: 20, itemId: 'b', text: '第二条' });

    expect(
      listComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID }).map((i) => i.text),
    ).toEqual(['第一条', '第二条', '第三条']);
  });

  it('同一 itemId 重复入队幂等：不产生第二条，也不重置入队时间', () => {
    enqueue({ enqueuedAt: 10, itemId: 'dup', text: '原始文本' });
    // 模拟「入队响应丢包后客户端重试」：时间戳更晚、内容也不同。
    const retry = enqueue({ enqueuedAt: 99, itemId: 'dup', text: '重试时的文本' });

    expect(retry.created).toBe(false);
    const items = listComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID });
    expect(items).toHaveLength(1);
    // 保留库里的权威内容与原始入队时间，否则重试会把条目甩到队尾。
    expect(items[0]?.text).toBe('原始文本');
    expect(items[0]?.enqueuedAt).toBe(10);
  });

  it('enqueuedAt 相同时按写入顺序稳定排序', () => {
    enqueue({ enqueuedAt: 5, itemId: 'first', text: '先写' });
    enqueue({ enqueuedAt: 5, itemId: 'second', text: '后写' });

    expect(
      listComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID }).map((i) => i.text),
    ).toEqual(['先写', '后写']);
  });

  it('落库并回读附件元数据', () => {
    const result = enqueueComposerQueueItem({
      attachmentItems: [
        { id: 'att-1', name: '截图.png', sizeBytes: 2048, type: 'image' },
        { id: 'att-2', name: '录音.mp3', sizeBytes: 4096, type: 'audio' },
      ],
      enqueuedAt: 1,
      itemId: 'with-attachments',
      requiresAttachmentRebind: true,
      sessionId: SESSION_ID,
      text: '带附件的消息',
      userId: OWNER_ID,
    });

    expect(result.item.attachmentItems).toEqual([
      { id: 'att-1', name: '截图.png', sizeBytes: 2048, type: 'image' },
      { id: 'att-2', name: '录音.mp3', sizeBytes: 4096, type: 'audio' },
    ]);
    expect(result.item.requiresAttachmentRebind).toBe(true);
  });

  it('落库并回读附件的 artifactId（跨端副本引用）', () => {
    const result = enqueueComposerQueueItem({
      attachmentItems: [
        {
          artifactId: 'artifact-remote-1',
          id: 'att-1',
          name: '截图.png',
          sizeBytes: 2048,
          type: 'image',
        },
        { id: 'att-2', name: '录音.mp3', sizeBytes: 4096, type: 'audio' },
      ],
      enqueuedAt: 1,
      itemId: 'with-artifact-refs',
      requiresAttachmentRebind: false,
      sessionId: SESSION_ID,
      text: '带跨端副本的附件',
      userId: OWNER_ID,
    });

    expect(result.item.attachmentItems).toEqual([
      {
        artifactId: 'artifact-remote-1',
        id: 'att-1',
        name: '截图.png',
        sizeBytes: 2048,
        type: 'image',
      },
      // 没有副本的附件不凭空长出字段。
      { id: 'att-2', name: '录音.mp3', sizeBytes: 4096, type: 'audio' },
    ]);
    expect(
      listComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID })[0]?.attachmentItems,
    ).toEqual(result.item.attachmentItems);
  });

  it('附件 JSON 脏数据时收敛解析，不让整条队列读取失败', () => {
    enqueue({ enqueuedAt: 1, itemId: 'good', text: '正常条目' });
    dbModule.sqliteRun(
      `INSERT INTO session_composer_queue
         (id, session_id, user_id, text, attachment_items_json, requires_attachment_rebind, enqueued_at)
       VALUES (?, ?, ?, ?, ?, 0, 2)`,
      ['dirty', SESSION_ID, OWNER_ID, '脏附件条目', '这不是合法 JSON'],
    );

    const items = listComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID });
    expect(items.map((item) => item.text)).toEqual(['正常条目', '脏附件条目']);
    // 最坏退化成「无附件」，用户仍能看到并发出文本。
    expect(items[1]?.attachmentItems).toEqual([]);
  });
});

describe('listComposerQueueItems 隔离性', () => {
  it('看不到其他会话的条目', () => {
    enqueue({ enqueuedAt: 1, itemId: 'mine', text: '本会话' });
    enqueue({ enqueuedAt: 2, itemId: 'other-sess', sessionId: OTHER_SESSION_ID, text: '别的会话' });

    expect(
      listComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID }).map((item) => item.text),
    ).toEqual(['本会话']);
  });

  it('同一 sessionId 下换用户读不到他人条目（防越权）', () => {
    enqueue({ enqueuedAt: 1, itemId: 'mine', text: '我的条目' });

    expect(listComposerQueueItems({ sessionId: SESSION_ID, userId: OTHER_USER_ID })).toEqual([]);
  });
});

describe('removeComposerQueueItem', () => {
  it('删除命中时返回 true，重复删除返回 false（幂等）', () => {
    enqueue({ enqueuedAt: 1, itemId: 'gone', text: '待删除' });

    expect(
      removeComposerQueueItem({ itemId: 'gone', sessionId: SESSION_ID, userId: OWNER_ID }),
    ).toBe(true);
    expect(
      removeComposerQueueItem({ itemId: 'gone', sessionId: SESSION_ID, userId: OWNER_ID }),
    ).toBe(false);
    expect(countComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID })).toBe(0);
  });

  it('无法删除其他会话 / 其他用户的条目', () => {
    enqueue({ enqueuedAt: 1, itemId: 'mine', text: '本会话' });

    expect(
      removeComposerQueueItem({ itemId: 'mine', sessionId: OTHER_SESSION_ID, userId: OWNER_ID }),
    ).toBe(false);
    expect(
      removeComposerQueueItem({ itemId: 'mine', sessionId: SESSION_ID, userId: OTHER_USER_ID }),
    ).toBe(false);
    expect(countComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID })).toBe(1);
  });
});

describe('updateComposerQueueItemAttachments（回填跨端副本）', () => {
  it('写入 artifactId 并清除 rebind 标记，不触碰文本与 claim 租约', () => {
    enqueueComposerQueueItem({
      attachmentItems: [{ id: 'att-1', name: 'a.png', sizeBytes: 10, type: 'image' }],
      enqueuedAt: 1,
      itemId: 'fill',
      requiresAttachmentRebind: true,
      sessionId: SESSION_ID,
      text: '带附件',
      userId: OWNER_ID,
    });
    // 回填可能发生在另一端已经 claim 之后：租约不能被这次更新破坏。
    expect(
      claimComposerQueueItem({
        clientId: 'client-a',
        itemId: 'fill',
        leaseMs: COMPOSER_QUEUE_CLAIM_LEASE_MS,
        now: 1_700_000_000_000,
        sessionId: SESSION_ID,
        userId: OWNER_ID,
      }),
    ).toBe(true);

    const updated = updateComposerQueueItemAttachments({
      attachmentItems: [
        { artifactId: 'artifact-1', id: 'att-1', name: 'a.png', sizeBytes: 10, type: 'image' },
      ],
      itemId: 'fill',
      requiresAttachmentRebind: false,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });

    expect(updated?.attachmentItems).toEqual([
      { artifactId: 'artifact-1', id: 'att-1', name: 'a.png', sizeBytes: 10, type: 'image' },
    ]);
    expect(updated?.requiresAttachmentRebind).toBe(false);
    expect(updated?.text).toBe('带附件');
    expect(updated?.enqueuedAt).toBe(1);
    // claim 未被破坏：他端仍拿不到发送权。
    expect(
      claimComposerQueueItem({
        clientId: 'client-b',
        itemId: 'fill',
        leaseMs: COMPOSER_QUEUE_CLAIM_LEASE_MS,
        now: 1_700_000_000_001,
        sessionId: SESSION_ID,
        userId: OWNER_ID,
      }),
    ).toBe(false);
  });

  it('不传 requiresAttachmentRebind 时保持原值', () => {
    enqueueComposerQueueItem({
      attachmentItems: [],
      enqueuedAt: 1,
      itemId: 'keep-flag',
      requiresAttachmentRebind: true,
      sessionId: SESSION_ID,
      text: '保持标记',
      userId: OWNER_ID,
    });

    const updated = updateComposerQueueItemAttachments({
      attachmentItems: [{ id: 'att-9', name: 'b.txt', sizeBytes: 1, type: 'file' }],
      itemId: 'keep-flag',
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });

    expect(updated?.requiresAttachmentRebind).toBe(true);
  });

  it('条目不存在（已被消费 / 移出）时返回 null，调用方据此回收孤儿副本', () => {
    expect(
      updateComposerQueueItemAttachments({
        attachmentItems: [],
        itemId: 'missing',
        sessionId: SESSION_ID,
        userId: OWNER_ID,
      }),
    ).toBeNull();
  });

  it('无法回填其他会话 / 其他用户的条目', () => {
    enqueue({ enqueuedAt: 1, itemId: 'mine', text: '本会话' });

    expect(
      updateComposerQueueItemAttachments({
        attachmentItems: [],
        itemId: 'mine',
        sessionId: OTHER_SESSION_ID,
        userId: OWNER_ID,
      }),
    ).toBeNull();
    expect(
      updateComposerQueueItemAttachments({
        attachmentItems: [],
        itemId: 'mine',
        sessionId: SESSION_ID,
        userId: OTHER_USER_ID,
      }),
    ).toBeNull();
    // 原条目未被改动。
    expect(
      getComposerQueueItem({ itemId: 'mine', sessionId: SESSION_ID, userId: OWNER_ID })?.text,
    ).toBe('本会话');
  });
});

describe('clearComposerQueue', () => {
  it('只清空目标会话并返回删除条数', () => {
    enqueue({ enqueuedAt: 1, itemId: 'a', text: 'A1' });
    enqueue({ enqueuedAt: 2, itemId: 'b', text: 'A2' });
    enqueue({ enqueuedAt: 3, itemId: 'c', sessionId: OTHER_SESSION_ID, text: 'B1' });

    expect(clearComposerQueue({ sessionId: SESSION_ID, userId: OWNER_ID })).toBe(2);
    expect(countComposerQueueItems({ sessionId: OTHER_SESSION_ID, userId: OWNER_ID })).toBe(1);
  });
});

describe('claimComposerQueueItem（多端互斥）', () => {
  const NOW = 1_700_000_000_000;

  function claim(clientId: string, itemId: string, now = NOW) {
    return claimComposerQueueItem({
      clientId,
      itemId,
      leaseMs: COMPOSER_QUEUE_CLAIM_LEASE_MS,
      now,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });
  }

  it('先到者拿到发送权，后来者被拒', () => {
    enqueue({ enqueuedAt: 1, itemId: 'contended', text: '同一条' });

    expect(claim('client-a', 'contended')).toBe(true);
    expect(claim('client-b', 'contended')).toBe(false);
  });

  it('同一客户端重复 claim 可续租（网络重试不会把自己锁死）', () => {
    enqueue({ enqueuedAt: 1, itemId: 'retry', text: '重试' });

    expect(claim('client-a', 'retry')).toBe(true);
    expect(claim('client-a', 'retry')).toBe(true);
  });

  it('租约过期后其他端可以抢占', () => {
    enqueue({ enqueuedAt: 1, itemId: 'leased', text: '租约' });

    expect(claim('client-a', 'leased')).toBe(true);
    // 刚好在到期时刻即视为可抢占，避免边界上多等一个周期。
    expect(claim('client-b', 'leased', NOW + COMPOSER_QUEUE_CLAIM_LEASE_MS + 1)).toBe(true);
  });

  it('release 后其他端可以拿到', () => {
    enqueue({ enqueuedAt: 1, itemId: 'handover', text: '交还' });

    expect(claim('client-a', 'handover')).toBe(true);
    expect(
      releaseComposerQueueItem({
        clientId: 'client-a',
        itemId: 'handover',
        sessionId: SESSION_ID,
        userId: OWNER_ID,
      }),
    ).toBe(true);
    expect(claim('client-b', 'handover')).toBe(true);
  });

  it('非持有者无法释放他人的 claim', () => {
    enqueue({ enqueuedAt: 1, itemId: 'guarded', text: '守护' });

    expect(claim('client-a', 'guarded')).toBe(true);
    // 交错的场景：A 失败正要释放，B 已抢到租约——释放不得误删 B 的锁。
    expect(
      releaseComposerQueueItem({
        clientId: 'client-b',
        itemId: 'guarded',
        sessionId: SESSION_ID,
        userId: OWNER_ID,
      }),
    ).toBe(false);
    expect(claim('client-b', 'guarded')).toBe(false);
  });

  it('claim 越权：跨会话 / 跨用户一律失败', () => {
    enqueue({ enqueuedAt: 1, itemId: 'scoped', text: '隔离' });

    expect(
      claimComposerQueueItem({
        clientId: 'client-a',
        itemId: 'scoped',
        leaseMs: COMPOSER_QUEUE_CLAIM_LEASE_MS,
        now: NOW,
        sessionId: OTHER_SESSION_ID,
        userId: OWNER_ID,
      }),
    ).toBe(false);
    expect(
      claimComposerQueueItem({
        clientId: 'client-a',
        itemId: 'scoped',
        leaseMs: COMPOSER_QUEUE_CLAIM_LEASE_MS,
        now: NOW,
        sessionId: SESSION_ID,
        userId: OTHER_USER_ID,
      }),
    ).toBe(false);
  });

  it('单条条目的 claim 不影响同会话的其他条目', () => {
    enqueue({ enqueuedAt: 1, itemId: 'first', text: '第一条' });
    enqueue({ enqueuedAt: 2, itemId: 'second', text: '第二条' });

    expect(claim('client-a', 'first')).toBe(true);
    expect(claim('client-b', 'second')).toBe(true);
  });

  it('批量 claim 在一次调用中返回逐条结果并保持条目级互斥', () => {
    enqueue({ enqueuedAt: 1, itemId: 'batch-first', text: '第一条' });
    enqueue({ enqueuedAt: 2, itemId: 'batch-held', text: '已占用' });
    expect(claim('client-b', 'batch-held')).toBe(true);

    const result = claimComposerQueueItems({
      clientId: 'client-a',
      itemIds: ['batch-first', 'batch-held', 'batch-missing', 'batch-first'],
      leaseMs: COMPOSER_QUEUE_CLAIM_LEASE_MS,
      now: NOW,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });

    expect(result).toEqual([
      { claimed: true, itemId: 'batch-first' },
      { claimed: false, itemId: 'batch-held' },
      { claimed: false, itemId: 'batch-missing' },
    ]);
  });
});

describe('会话删除时的级联清理', () => {
  it('会话被删除后其待发条目一并消失', () => {
    enqueue({ enqueuedAt: 1, itemId: 'a', text: '随会话消亡' });

    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);

    expect(countComposerQueueItems({ sessionId: SESSION_ID, userId: OWNER_ID })).toBe(0);
  });
});

describe('reorderComposerQueueItems', () => {
  // 取「远早于 now」的基准，避免编号与 now 挨得太近让断言被时间收敛逻辑掩盖。
  const NOW = 1_700_000_000_000;

  function ids(sessionId = SESSION_ID, userId = OWNER_ID): string[] {
    return listComposerQueueItems({ sessionId, userId }).map((item) => item.id);
  }

  it('按给定顺序重排，列表与 steering 顺序同时跟随', () => {
    enqueue({ enqueuedAt: NOW - 30, itemId: 'a', text: '第一条' });
    enqueue({ enqueuedAt: NOW - 20, itemId: 'b', text: '第二条' });
    enqueue({ enqueuedAt: NOW - 10, itemId: 'c', text: '第三条' });
    for (const itemId of ['a', 'b']) {
      setComposerQueueItemDeliveryMode({
        deliveryMode: 'steering',
        itemId,
        sessionId: SESSION_ID,
        userId: OWNER_ID,
      });
    }

    const result = reorderComposerQueueItems({
      itemIds: ['c', 'a', 'b'],
      now: NOW,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });

    expect(result.status).toBe('updated');
    expect(ids()).toEqual(['c', 'a', 'b']);
    // steering 的插入顺序与 FIFO 位置共用同一个排序键：重排必须一并反映，
    // 否则「上移一条立刻发送」会在下一个工具边界按旧顺序插入。
    expect(
      listComposerQueueSteeringItems({ sessionId: SESSION_ID, userId: OWNER_ID }).map(
        (item) => item.id,
      ),
    ).toEqual(['a', 'b']);
  });

  it('重排之后新入队的条目仍排在队尾', () => {
    enqueue({ enqueuedAt: NOW - 30, itemId: 'a', text: '第一条' });
    enqueue({ enqueuedAt: NOW - 20, itemId: 'b', text: '第二条' });

    reorderComposerQueueItems({
      itemIds: ['b', 'a'],
      now: NOW,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });
    enqueue({ enqueuedAt: NOW, itemId: 'later', text: '后来排的' });

    expect(ids()).toEqual(['b', 'a', 'later']);
  });

  it('时间戳异常（未来时间）时仍保证新入队排在队尾', () => {
    // 现实里的来源：早期客户端把本地时钟写进了 enqueuedAt。若直接沿用这些值当编号，
    // 之后入队（真实 now）就会插到重排结果中间——现场表现是「新消息抢到了队首」。
    enqueue({ enqueuedAt: NOW + 5_000, itemId: 'future-1', text: '时钟在未来' });
    enqueue({ enqueuedAt: NOW + 6_000, itemId: 'future-2', text: '时钟在未来' });

    reorderComposerQueueItems({
      itemIds: ['future-2', 'future-1'],
      now: NOW,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });
    enqueue({ enqueuedAt: NOW, itemId: 'next', text: '下一条' });

    expect(ids()).toEqual(['future-2', 'future-1', 'next']);
  });

  it('id 集合与当前队列不一致时返回 stale 且不改动顺序', () => {
    enqueue({ enqueuedAt: NOW - 20, itemId: 'a', text: '第一条' });
    enqueue({ enqueuedAt: NOW - 10, itemId: 'b', text: '第二条' });

    // 客户端只知道自己快照里的那一条（另一条刚被另一端入队）：按残缺名单重排会把
    // 没列进去的条目静默甩到队尾，故一律判 stale。
    const missing = reorderComposerQueueItems({
      itemIds: ['b'],
      now: NOW,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });
    const duplicated = reorderComposerQueueItems({
      itemIds: ['b', 'a', 'b'],
      now: NOW,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });

    expect(missing.status).toBe('stale');
    expect(duplicated.status).toBe('stale');
    expect(ids()).toEqual(['a', 'b']);
  });

  it('单条队列视为成功且不写入', () => {
    enqueue({ enqueuedAt: NOW - 10, itemId: 'only', text: '唯一一条' });

    const result = reorderComposerQueueItems({
      itemIds: ['only'],
      now: NOW,
      sessionId: SESSION_ID,
      userId: OWNER_ID,
    });

    expect(result.status).toBe('updated');
    expect(ids()).toEqual(['only']);
  });

  it('越权：跨会话 / 跨用户一律 stale，且不碰他人顺序', () => {
    enqueue({ enqueuedAt: NOW - 20, itemId: 'a', text: '第一条' });
    enqueue({ enqueuedAt: NOW - 10, itemId: 'b', text: '第二条' });
    enqueue({ enqueuedAt: NOW - 5, itemId: 'x', text: '别的会话', sessionId: OTHER_SESSION_ID });

    expect(
      reorderComposerQueueItems({
        itemIds: ['b', 'a'],
        now: NOW,
        sessionId: OTHER_SESSION_ID,
        userId: OWNER_ID,
      }).status,
    ).toBe('stale');
    expect(
      reorderComposerQueueItems({
        itemIds: ['b', 'a'],
        now: NOW,
        sessionId: SESSION_ID,
        userId: OTHER_USER_ID,
      }).status,
    ).toBe('stale');

    expect(ids()).toEqual(['a', 'b']);
    expect(ids(OTHER_SESSION_ID)).toEqual(['x']);
  });
});
