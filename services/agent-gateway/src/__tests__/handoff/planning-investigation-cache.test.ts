process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as CacheModule from '../../handoff/runner/planning-investigation-cache.js';

let db: typeof DbModule;
let cache: typeof CacheModule;

const BASE_INPUT = {
  userId: 'u-cache',
  sessionId: 's-cache-pm1',
  handoffId: 'h-cache',
  directory: '/tmp/openawork-cache-project',
  intent: '核对未完成项并确认可游玩性',
};

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  cache = await import('../../handoff/runner/planning-investigation-cache.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM app_meta');
});

describe('planning-investigation-cache', () => {
  it('completed 缓存按 session + 目录 + 意图复用，并在过期后失效', () => {
    const now = 1_000_000;
    expect(
      cache.savePlanningInvestigationCache({
        ...BASE_INPUT,
        content: '项目调查结论',
        now,
      }),
    ).toBe(true);
    expect(cache.loadPlanningInvestigationCache({ ...BASE_INPUT, now: now + 1_000 })).toBe(
      '项目调查结论',
    );
    expect(
      cache.loadPlanningInvestigationCache({
        ...BASE_INPUT,
        intent: '另一个需求',
        now: now + 1_000,
      }),
    ).toBeNull();
    expect(
      cache.loadPlanningInvestigationCache({
        ...BASE_INPUT,
        directory: '/tmp/other-project',
        now: now + 1_000,
      }),
    ).toBeNull();
    expect(
      cache.loadPlanningInvestigationCache({
        ...BASE_INPUT,
        now: now + cache.PLANNING_INVESTIGATION_CACHE_TTL_MS + 1,
      }),
    ).toBeNull();
  });

  it('resume state 按 handoff 隔离并可从断点读回，完成后可清理', () => {
    const state = {
      round: 2,
      observations: ['文件 a.md：内容'],
      visited: ['read:a.md:0'],
      repeatedActions: 0,
      successfulReads: 1,
    };
    cache.savePlanningInvestigationResumeState({ ...BASE_INPUT, state, now: 2_000_000 });
    expect(cache.loadPlanningInvestigationResumeState({ ...BASE_INPUT, now: 2_001_000 })).toEqual(
      state,
    );
    expect(
      cache.loadPlanningInvestigationResumeState({
        ...BASE_INPUT,
        handoffId: 'h-other',
        now: 2_001_000,
      }),
    ).toBeNull();
    expect(
      cache.loadPlanningInvestigationResumeState({
        ...BASE_INPUT,
        now: 2_000_000 + cache.PLANNING_INVESTIGATION_RESUME_TTL_MS + 1,
      }),
    ).toBeNull();

    cache.clearPlanningInvestigationResumeState({
      userId: BASE_INPUT.userId,
      sessionId: BASE_INPUT.sessionId,
    });
    expect(
      cache.loadPlanningInvestigationResumeState({ ...BASE_INPUT, now: 2_001_000 }),
    ).toBeNull();
  });

  it('损坏的缓存记录不会抛错', () => {
    db.sqliteRun(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))`, [
      `planning_investigation_cache_v1:${BASE_INPUT.userId}:${BASE_INPUT.sessionId}`,
      '{broken',
    ]);
    expect(cache.loadPlanningInvestigationCache({ ...BASE_INPUT, now: 3_000_000 })).toBeNull();
  });
});
