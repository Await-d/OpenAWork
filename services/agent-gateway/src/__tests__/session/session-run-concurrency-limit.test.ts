import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as ConcurrencyModule from '../../session/session-run-concurrency.js';
import type * as LimitModule from '../../session/session-run-concurrency-limit.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'session-run-concurrency-limit-test-secret-1234567890';

let dbModule: typeof DbModule;
let concurrencyModule: typeof ConcurrencyModule;
let limitModule: typeof LimitModule;

const USER_ID = 'u-run-concurrency-limit';
const OTHER_USER_ID = 'u-run-concurrency-limit-other';

function writeSubagentLimits(userId: string, maxActivePerRoot: number): void {
  dbModule.sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'subagent_limits', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`,
    [userId, JSON.stringify({ maxActivePerRoot, maxNestingDepth: 1 })],
  );
}

beforeAll(async () => {
  vi.resetModules();
  dbModule = await import('../../infra/db.js');
  concurrencyModule = await import('../../session/session-run-concurrency.js');
  limitModule = await import('../../session/session-run-concurrency-limit.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  for (const id of [USER_ID, OTHER_USER_ID]) {
    dbModule.sqliteRun('INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
      id,
      `${id}@example.test`,
      'x',
    ]);
  }
});

afterAll(async () => {
  await dbModule.closeDb();
});

beforeEach(() => {
  concurrencyModule.__resetSessionRunConcurrencyForTesting();
  dbModule.sqliteRun('DELETE FROM user_settings WHERE user_id IN (?, ?)', [USER_ID, OTHER_USER_ID]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  concurrencyModule.__resetSessionRunConcurrencyForTesting();
});

describe('resolveSessionRunConcurrencyLimitForUser（数据库用户设置）', () => {
  it('未设置时回落默认并发上限 4', () => {
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID)).toBe(
      concurrencyModule.DEFAULT_SESSION_RUN_CONCURRENCY,
    );
  });

  it('读取设置页保存的 subagent_limits.maxActivePerRoot', () => {
    writeSubagentLimits(USER_ID, 10);
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID)).toBe(10);
  });

  it('团队执行上限独立读取 maxActiveTeamExecutors，不占用 maxActivePerRoot', () => {
    dbModule.sqliteRun(
      `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'subagent_limits', ?)
       ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`,
      [
        USER_ID,
        JSON.stringify({
          maxActivePerRoot: 4,
          maxNestingDepth: 1,
          maxActiveTeamExecutors: 12,
        }),
      ],
    );
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID)).toBe(4);
    expect(limitModule.resolveTeamRunConcurrencyLimitForUser(USER_ID)).toBe(12);
    expect(limitModule.resolveTeamRunConcurrencyLimitForUser(OTHER_USER_ID)).toBe(
      concurrencyModule.DEFAULT_TEAM_RUN_CONCURRENCY,
    );
  });

  it('每次读取数据库：改设置后下一次调用立即生效（不需要重启）', () => {
    writeSubagentLimits(USER_ID, 10);
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID)).toBe(10);
    writeSubagentLimits(USER_ID, 6);
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID)).toBe(6);
  });

  it('不同用户各读自己的设置', () => {
    writeSubagentLimits(USER_ID, 10);
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID)).toBe(10);
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(OTHER_USER_ID)).toBe(
      concurrencyModule.DEFAULT_SESSION_RUN_CONCURRENCY,
    );
  });

  it('环境变量 OPENAWORK_SESSION_MAX_CONCURRENT 不再影响上限', () => {
    vi.stubEnv('OPENAWORK_SESSION_MAX_CONCURRENT', '50');
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID)).toBe(
      concurrencyModule.DEFAULT_SESSION_RUN_CONCURRENCY,
    );
    writeSubagentLimits(USER_ID, 10);
    expect(limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID)).toBe(10);
  });
});

describe('并发闸门与数据库上限联动', () => {
  it('按数据库上限放行/排队；页面改大后下一次 drain 立即按新上限放行', async () => {
    writeSubagentLimits(USER_ID, 2);
    const resolveLimit = () => limitModule.resolveSessionRunConcurrencyLimitForUser(USER_ID);

    const first = await concurrencyModule.acquireSessionRunSlot({
      priority: 'background',
      resolveLimit,
    });
    const second = await concurrencyModule.acquireSessionRunSlot({
      priority: 'background',
      resolveLimit,
    });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(concurrencyModule.readSessionRunConcurrencySnapshot(resolveLimit())).toMatchObject({
      active: 2,
      limit: 2,
    });

    let thirdGranted = false;
    const thirdWait = concurrencyModule
      .acquireSessionRunSlot({ priority: 'background', resolveLimit })
      .then((lease) => {
        thirdGranted = true;
        return lease;
      });
    await Promise.resolve();
    expect(thirdGranted).toBe(false);

    // 设置页把同时活跃上限从 2 调成 3：等待者在下一个槽位释放时按新值放行。
    writeSubagentLimits(USER_ID, 3);
    first?.release();
    const third = await thirdWait;
    expect(thirdGranted).toBe(true);
    expect(third).not.toBeNull();
    expect(concurrencyModule.readSessionRunConcurrencySnapshot(resolveLimit()).active).toBe(2);

    second?.release();
    third?.release();
  });
});
