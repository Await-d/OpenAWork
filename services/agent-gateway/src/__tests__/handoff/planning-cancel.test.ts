import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as HandoffStoreModule from '../../handoff/store/handoff-store.js';
import {
  __resetBackgroundTaskSchedulerForTesting,
  getBackgroundTaskScheduler,
} from '../../handoff/runner/scheduler.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let db: typeof DbModule;
let store: typeof HandoffStoreModule;

const USER_ID = 'u-cancel-abort';
const FROM_SESSION_ID = 's-from-cancel-abort';
const TO_SESSION_ID = 's-to-cancel-abort';

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.migrate();
  store = await import('../../handoff/store/handoff-store.js');
});

beforeEach(() => {
  __resetBackgroundTaskSchedulerForTesting();
  db.sqliteRun('DELETE FROM users', []);
  db.sqliteRun(
    "INSERT INTO users (id, email, password_hash) VALUES (?, 'cancel@example.com', 'x')",
    [USER_ID],
  );
  db.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'from', '{}')",
    [FROM_SESSION_ID, USER_ID],
  );
  db.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'to', '{}')",
    [TO_SESSION_ID, USER_ID],
  );
});

afterEach(() => {
  __resetBackgroundTaskSchedulerForTesting();
});

afterAll(async () => {
  await db.closeDb();
});

describe('cancelHandoff aborts in-flight planning task', () => {
  it('取消 running handoff 会 abort 调度器中对应任务的 AbortController', async () => {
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

    const scheduler = getBackgroundTaskScheduler();
    let capturedSignal: AbortSignal | undefined;
    scheduler.schedule({
      id: `handoff:${created.id}`,
      meta: { handoffId: created.id },
      run: (signal) =>
        new Promise<void>((resolve) => {
          capturedSignal = signal;
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
    });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    const cancelled = store.cancelHandoff({ userId: USER_ID, handoffId: created.id });
    expect(cancelled).toBe(true);
    expect(capturedSignal?.aborted).toBe(true);
    expect(scheduler.getStatus(`handoff:${created.id}`)?.status).toBe('cancelled');
    await Promise.resolve();
  });
});
