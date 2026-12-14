/**
 * 记忆候选池（`deferred`）回归：
 *   1. `upsertExtractedMemories({ deferProposal: true })` 落 `deferred` 行，且**不抬高**待确认计数；
 *   2. 缺省（不传 deferProposal）仍落 `pending`；
 *   3. `GET /memories/proposals?status=deferred` 只返回候选池行；
 *   4. 非法请求体请求 `deferred` 提议 → 4xx，且该行**仍是** `deferred`（先解析、后写库）。
 *
 * 真实内存 SQLite（DATABASE_URL=:memory: + migrate）+ Fastify inject，与
 * `memory-proposal-wiring.test.ts` 同一套夹具风格。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as MemoriesProposalsRoutesModule from '../../routes/memories-proposals.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as MemoryExtractionStoreModule from '../../memory/memory-extraction-store.js';
import type * as MemoryProposalStoreModule from '../../memory/governance/memory-proposal-store.js';
import type { MemorySettings } from '@openAwork/agent-core';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let proposalsRoutes: typeof MemoriesProposalsRoutesModule.memoriesProposalsRoutes;
let extractionStore: typeof MemoryExtractionStoreModule;
let proposalStore: typeof MemoryProposalStoreModule;

const USER_ID = 'u-candidate-pool';

const SETTINGS: MemorySettings = {
  enabled: true,
  autoExtract: true,
  maxTokenBudget: 2000,
  minConfidence: 0.3,
  autoWriteMinConfidence: 0.65,
  reviewLowConfidence: true,
};

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(proposalsRoutes);
  await app.ready();
  return app;
}

function bearerFor(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.com` })}`;
}

function countByStatus(status: string): number {
  return (
    dbModule.sqliteGet<{ n: number }>(
      'SELECT COUNT(*) AS n FROM memory_proposals WHERE user_id = ? AND status = ?',
      [USER_ID, status],
    )?.n ?? 0
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  proposalsRoutes = (await import('../../routes/memories-proposals.js')).memoriesProposalsRoutes;
  extractionStore = await import('../../memory/memory-extraction-store.js');
  proposalStore = await import('../../memory/governance/memory-proposal-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM memory_review_decisions', []);
  dbModule.sqliteRun('DELETE FROM memory_revisions', []);
  dbModule.sqliteRun('DELETE FROM memory_proposals', []);
  dbModule.sqliteRun('DELETE FROM memories', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('抽取存储 · 候选池', () => {
  it('deferProposal: true 落 deferred 行，且不抬高待确认计数', () => {
    const result = extractionStore.upsertExtractedMemories(
      USER_ID,
      [{ type: 'preference', key: 'editor', value: '以后统一使用 Vim 键位', confidence: 0.9 }],
      null,
      SETTINGS,
      { deferProposal: true },
    );

    expect(result.proposed).toBe(1);
    expect(result.deferred).toBe(1);
    expect(result.created).toBe(1);
    expect(countByStatus('deferred')).toBe(1);
    expect(countByStatus('pending')).toBe(0);
    expect(proposalStore.countPendingMemoryProposals(USER_ID)).toBe(0);
  });

  it('缺省不传 deferProposal 时仍落 pending', () => {
    const result = extractionStore.upsertExtractedMemories(
      USER_ID,
      [{ type: 'preference', key: 'editor', value: '以后统一使用 Vim 键位', confidence: 0.9 }],
      null,
      SETTINGS,
    );

    expect(result.proposed).toBe(1);
    expect(result.deferred).toBe(0);
    expect(countByStatus('pending')).toBe(1);
    expect(countByStatus('deferred')).toBe(0);
    expect(proposalStore.countPendingMemoryProposals(USER_ID)).toBe(1);
  });

  it('低置信自动候选降级到候选池（不再进待确认）', () => {
    const result = extractionStore.upsertExtractedMemories(
      USER_ID,
      [{ type: 'instruction', key: 'user_instruction', value: '以后都用中文', confidence: 0.5 }],
      null,
      SETTINGS,
      { origin: 'auto_extract' },
    );

    expect(result.proposed).toBe(1);
    expect(result.deferred).toBe(1);
    expect(countByStatus('deferred')).toBe(1);
    expect(countByStatus('pending')).toBe(0);
  });

  it('低置信候选在用户主动抽取（manual_extract）时仍进待确认', () => {
    const result = extractionStore.upsertExtractedMemories(
      USER_ID,
      [{ type: 'instruction', key: 'user_instruction', value: '以后都用中文', confidence: 0.5 }],
      null,
      SETTINGS,
      { origin: 'manual_extract' },
    );

    expect(result.proposed).toBe(1);
    expect(result.deferred).toBe(0);
    expect(countByStatus('pending')).toBe(1);
  });

  it('高置信自动候选仍进待确认（不被降级规则误伤）', () => {
    const result = extractionStore.upsertExtractedMemories(
      USER_ID,
      [{ type: 'fact', key: 'user_name', value: '以后都叫我柏舟', confidence: 0.8 }],
      null,
      SETTINGS,
      { origin: 'auto_extract' },
    );

    expect(result.deferred).toBe(0);
    expect(countByStatus('pending')).toBe(1);
  });
});

describe('提议列表路由 · 候选池筛选', () => {
  it('status=deferred 只返回候选池行，status=pending 只返回待确认行', async () => {
    const deferred = proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'candidate.key', value: '候选池里的内容' },
      origin: 'auto_extract',
      status: 'deferred',
    });
    const pending = proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'pending.key', value: '待确认的内容' },
      origin: 'auto_extract',
    });
    expect(deferred.outcome).toBe('created');
    expect(pending.outcome).toBe('created');

    const app = await buildApp();
    try {
      const auth = bearerFor(app);
      const deferredList = await app.inject({
        method: 'GET',
        url: '/memories/proposals?status=deferred',
        headers: { authorization: auth },
      });
      expect(deferredList.statusCode).toBe(200);
      const deferredBody = deferredList.json() as {
        proposals: Array<{ id: string; status: string }>;
      };
      expect(deferredBody.proposals).toHaveLength(1);
      expect(deferredBody.proposals[0]).toMatchObject({
        id: deferred.proposal?.id,
        status: 'deferred',
      });

      const pendingList = await app.inject({
        method: 'GET',
        url: '/memories/proposals?status=pending',
        headers: { authorization: auth },
      });
      const pendingBody = pendingList.json() as { proposals: Array<{ id: string }> };
      expect(pendingBody.proposals).toHaveLength(1);
      expect(pendingBody.proposals[0]?.id).toBe(pending.proposal?.id);
    } finally {
      await app.close();
    }
  });

  it('候选池提议可被用户手动确认：确认路由先提拔为 pending 再提交', async () => {
    const created = proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'candidate.confirm', value: '渠道里提到的构建命令' },
      origin: 'auto_extract',
      status: 'deferred',
    });
    expect(created.outcome).toBe('created');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/memories/proposals/${created.proposal?.id ?? ''}/decision`,
        headers: {
          authorization: bearerFor(app),
          'content-type': 'application/json',
        },
        payload: { decision: 'approve' },
      });

      expect(response.statusCode).toBe(200);
      const memoryCount =
        dbModule.sqliteGet<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?', [
          USER_ID,
        ])?.n ?? 0;
      expect(memoryCount).toBe(1);
      expect(countByStatus('deferred')).toBe(0);
      expect(countByStatus('applied')).toBe(1);
    } finally {
      await app.close();
    }
  });
});

/**
 * 候选池的两个回归锁：
 *   - B1（增长）：同一事实每轮抽取都会再落一行 deferred，候选池无上限膨胀；
 *   - B2（正确性）：过期的 deferred 行被提拔成 pending 后授权门才判「已过期」，留下一条
 *     用户从未申请过的待确认。
 */
describe('候选池 · 去重与提拔续期', () => {
  function createDeferred(payloadKey: string, payloadValue: string) {
    return proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: payloadKey, value: payloadValue },
      origin: 'auto_extract',
      status: 'deferred',
    });
  }

  it('同内容连续两次落 deferred → 第二次 duplicate，候选池只有 1 行', () => {
    const first = createDeferred('channel.build', '构建用 bun run build');
    const second = createDeferred('channel.build', '构建用 bun run build');

    expect(first.outcome).toBe('created');
    expect(second.outcome).toBe('duplicate');
    // duplicate 要把已有那条回给调用方，否则客户端无法从列表里定位它。
    expect(second.proposal?.id).toBe(first.proposal?.id);
    expect(countByStatus('deferred')).toBe(1);
    expect(countByStatus('pending')).toBe(0);
  });

  it('已过期的候选池行仍可确认：提拔时续期，提交后 expires_at 在未来', async () => {
    const created = createDeferred('channel.expired', '渠道里提到的发布流程');
    expect(created.outcome).toBe('created');
    const proposalId = created.proposal?.id ?? '';

    // 把 TTL 推到过去，模拟「用户隔了很久才来确认」（`expireStaleMemoryProposals` 不碰
    // deferred，所以这一行会带着过期的 expires_at 一直留在候选池里）。
    dbModule.sqliteRun('UPDATE memory_proposals SET expires_at = ? WHERE id = ?', [
      new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      proposalId,
    ]);

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/memories/proposals/${proposalId}/decision`,
        headers: {
          authorization: bearerFor(app),
          'content-type': 'application/json',
        },
        payload: { decision: 'approve' },
      });

      // 旧代码在这里回 403 `memory_proposal_forbidden`（行已被翻成 pending，却仍带旧 TTL），
      // 于是候选池里少一条、待确认里多一条用户没申请过且点不动的行。
      expect(response.statusCode).toBe(200);
      const memoryCount =
        dbModule.sqliteGet<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?', [
          USER_ID,
        ])?.n ?? 0;
      expect(memoryCount).toBe(1);
      expect(countByStatus('deferred')).toBe(0);
      expect(countByStatus('applied')).toBe(1);

      const row = dbModule.sqliteGet<{ expires_at: string }>(
        'SELECT expires_at FROM memory_proposals WHERE id = ?',
        [proposalId],
      );
      expect(Date.parse(row?.expires_at ?? '')).toBeGreaterThan(Date.now());
    } finally {
      await app.close();
    }
  });

  it('提拔撞上同内容待确认行 → 409，且候选池行原样保留', async () => {
    const deferred = createDeferred('channel.collide', '冲突检测用的同一句话');
    expect(deferred.outcome).toBe('created');
    const deferredId = deferred.proposal?.id ?? '';

    // 同内容再建一条**待确认**：pending 路径只跟 pending 撞索引，因此这里仍然创建成功。
    const pending = proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'channel.collide', value: '冲突检测用的同一句话' },
      origin: 'auto_extract',
    });
    expect(pending.outcome).toBe('created');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/memories/proposals/${deferredId}/decision`,
        headers: {
          authorization: bearerFor(app),
          'content-type': 'application/json',
        },
        payload: { decision: 'approve' },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'memory_proposal_conflict' });
      // 409 的文案必须指路：用户下一步该去哪处理那条已存在的（否则只能反复点同一个按钮）。
      expect((response.json() as { detail?: string }).detail).toContain('待确认');

      // 候选池那一行保持 deferred，正文没有被清空（过期才清 payload，提拔失败不清）。
      const row = dbModule.sqliteGet<{ status: string; payload_json: string }>(
        'SELECT status, payload_json FROM memory_proposals WHERE id = ?',
        [deferredId],
      );
      expect(row?.status).toBe('deferred');
      expect(row?.payload_json).toContain('冲突检测用的同一句话');
      expect(countByStatus('pending')).toBe(1);
      expect(countByStatus('deferred')).toBe(1);
    } finally {
      await app.close();
    }
  });
});

/**
 * 时序回归：确认路由必须**先解析请求体、再做任何写操作**。
 *
 * 旧实现先 `promoteDeferredMemoryProposal`（deferred → pending，且连带续期 `expires_at`）
 * 再 `parseBody`，于是「请求体非法」这条最普通的 400 也会留下一次状态变更：用户看到错误、
 * 候选池里少一条、待确认里多出一条自己没申请过（还带着被续期的时间戳）的行，之后既没有
 * 提交也没有拒绝，只能等 TTL 过期。
 */
describe('候选池 · 非法请求不得留下状态变更', () => {
  it('非法 body 请求 deferred 提议 → 4xx，且该行仍是 deferred（无任何写入副作用）', async () => {
    const created = proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'candidate.invalid-body', value: '构建统一走 bun run build' },
      origin: 'auto_extract',
      status: 'deferred',
    });
    expect(created.outcome).toBe('created');
    const proposalId = created.proposal?.id ?? '';

    const before = dbModule.sqliteGet<{ status: string; expires_at: string }>(
      'SELECT status, expires_at FROM memory_proposals WHERE id = ?',
      [proposalId],
    );
    expect(before?.status).toBe('deferred');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/memories/proposals/${proposalId}/decision`,
        headers: {
          authorization: bearerFor(app),
          'content-type': 'application/json',
        },
        payload: { decision: 'not-a-decision' },
      });

      // 4xx（具体码由统一错误处理器给 400），绝不接受「请求失败却已提拔」。
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.statusCode).toBeLessThan(500);

      const after = dbModule.sqliteGet<{
        status: string;
        expires_at: string;
        payload_json: string;
      }>('SELECT status, expires_at, payload_json FROM memory_proposals WHERE id = ?', [
        proposalId,
      ]);
      expect(after?.status).toBe('deferred');
      // 提拔会顺带续期；续期发生就说明写操作跑过了。
      expect(after?.expires_at).toBe(before?.expires_at);
      // 正文也不该被动过（只有过期清理才把 payload_json 置为 '{}'）。
      expect(after?.payload_json).toContain('构建统一走 bun run build');
      expect(countByStatus('deferred')).toBe(1);
      expect(countByStatus('pending')).toBe(0);
      expect(proposalStore.countPendingMemoryProposals(USER_ID)).toBe(0);
    } finally {
      await app.close();
    }
  });
});

/**
 * 读取侧：`GET /memories/proposals?sessionId=` 是**可选收窄**，不是默认隔离。
 *
 * 两件事必须同时成立：带 `sessionId` 时只回该会话触发的提议（chat 内联确认卡靠它取
 * 「这次对话的提议」）；不带时回该用户的全部（设置页的「待确认」列表要靠它跨会话汇总）。
 */
describe('提议列表 · 会话过滤（可选收窄）', () => {
  it('?sessionId= 只返回该会话触发的提议；不带时两条都返回', async () => {
    const fromA = proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'session.a', value: '会话 A 里提到的构建命令' },
      origin: 'auto_extract',
      sourceSessionId: 'session-A',
    });
    const fromB = proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'session.b', value: '会话 B 里提到的发布流程' },
      origin: 'auto_extract',
      sourceSessionId: 'session-B',
    });
    expect(fromA.outcome).toBe('created');
    expect(fromB.outcome).toBe('created');

    const app = await buildApp();
    try {
      const auth = bearerFor(app);
      const scoped = await app.inject({
        method: 'GET',
        url: '/memories/proposals?status=pending&sessionId=session-A',
        headers: { authorization: auth },
      });
      expect(scoped.statusCode).toBe(200);
      const scopedBody = scoped.json() as {
        proposals: Array<{ id: string; sourceSessionId: string | null }>;
      };
      expect(scopedBody.proposals).toHaveLength(1);
      expect(scopedBody.proposals[0]?.id).toBe(fromA.proposal?.id);
      expect(scopedBody.proposals[0]?.sourceSessionId).toBe('session-A');

      const unfiltered = await app.inject({
        method: 'GET',
        url: '/memories/proposals?status=pending',
        headers: { authorization: auth },
      });
      expect(unfiltered.statusCode).toBe(200);
      const unfilteredBody = unfiltered.json() as { proposals: Array<{ id: string }> };
      expect(unfilteredBody.proposals).toHaveLength(2);
      expect(unfilteredBody.proposals.map((proposal) => proposal.id).sort()).toEqual(
        [fromA.proposal?.id ?? '', fromB.proposal?.id ?? ''].sort(),
      );
    } finally {
      await app.close();
    }
  });
});

/**
 * `GET /memories/proposals/count?status=`：给「待确认 / 候选池」两个页签提供**全量**计数。
 *
 * 旧端点 `pending/count` 只认 pending，候选池页签因此只能凭「这一页是否满页」猜，页签角标
 * 也没数可显示。这里同时校验三件事：新端点按状态分组正确、旧端点形状不变、非法状态 400。
 */
describe('提议计数端点', () => {
  it('按状态分别统计：deferred 与 pending 互不混算', async () => {
    proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'count.deferred.a', value: '候选池计数 A' },
      origin: 'auto_extract',
      status: 'deferred',
    });
    proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'count.deferred.b', value: '候选池计数 B' },
      origin: 'auto_extract',
      status: 'deferred',
    });
    proposalStore.createMemoryProposal({
      userId: USER_ID,
      action: 'create',
      scope: { type: 'user', id: USER_ID },
      payload: { type: 'fact', key: 'count.pending', value: '待确认计数' },
      origin: 'auto_extract',
    });

    const app = await buildApp();
    try {
      const auth = bearerFor(app);

      const deferred = await app.inject({
        method: 'GET',
        url: '/memories/proposals/count?status=deferred',
        headers: { authorization: auth },
      });
      expect(deferred.statusCode).toBe(200);
      expect(deferred.json()).toEqual({ count: 2 });

      const pending = await app.inject({
        method: 'GET',
        url: '/memories/proposals/count?status=pending',
        headers: { authorization: auth },
      });
      expect(pending.json()).toEqual({ count: 1 });

      // 旧端点行为与形状保持不变。
      const legacy = await app.inject({
        method: 'GET',
        url: '/memories/proposals/pending/count',
        headers: { authorization: auth },
      });
      expect(legacy.statusCode).toBe(200);
      expect(legacy.json()).toEqual({ count: 1 });
    } finally {
      await app.close();
    }
  });

  it('status 不属于 pending / deferred 时返回 400', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/memories/proposals/count?status=applied',
        headers: { authorization: bearerFor(app) },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
