/**
 * `session_read` 的分页回归。
 *
 * 背景：此前只能「取最近 limit 条 + 调大 limit（上限 500）」，长会话既读不全
 * （>500 条）也不实用（500 条 × 600 字符 ≈ 30 万字符）。`before` / `after` 提供
 * 真正的翻页：值是输出里 `[Message N/M]` 的 N（1-based 绝对序号），两者都是开区间。
 *
 * 四条不变量：
 *   1. 都不传时行为与历史完全一致（最近 limit 条）；
 *   2. `before` 往前、`after` 往后，序号与 `[Message N/M]` 对得上；
 *   3. 越界值夹紧而不是报错（模型算错一格不该让整次调用失败）；
 *   4. `Pagination:` 行必须留在**消息之前**——放到消息之后会被客户端解析成
 *      最后一条消息的正文（`session-read-view.ts` 的 `current.lines.push`）。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as MessageV2AdapterModule from '../../message/message-v2-adapter.js';
import type * as SessionManagerToolsModule from '../../session/session-manager-tools.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let appendSessionMessageV2: typeof MessageV2AdapterModule.appendSessionMessageV2;
let runSessionReadTool: typeof SessionManagerToolsModule.runSessionReadTool;
let resolveSessionReadWindow: typeof SessionManagerToolsModule.resolveSessionReadWindow;

const USER_ID = 'u-session-read-pagination';
const SESSION_ID = 'sess-read-pagination';
const MESSAGE_COUNT = 25;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  appendSessionMessageV2 = (await import('../../message/message-v2-adapter.js'))
    .appendSessionMessageV2;
  const tools = await import('../../session/session-manager-tools.js');
  runSessionReadTool = tools.runSessionReadTool;
  resolveSessionReadWindow = tools.resolveSessionReadWindow;
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, messages_json, metadata_json, state_status, created_at, updated_at)
     VALUES (?, ?, 'pagination', '[]', '{}', 'idle', datetime('now'), datetime('now'))`,
    [SESSION_ID, USER_ID],
  );
  for (let index = 1; index <= MESSAGE_COUNT; index += 1) {
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: index % 2 === 0 ? 'assistant' : 'user',
      content: [{ type: 'text', text: `[msg-${index}]` }],
      clientRequestId: `${SESSION_ID}:seed:${index}`,
      messageId: `${SESSION_ID}:seed:${index}`,
      status: 'final',
    });
  }
});

afterAll(async () => {
  await dbModule.closeDb();
});

function read(input: { limit?: number; before?: number; after?: number }): string {
  return runSessionReadTool(USER_ID, {
    session_id: SESSION_ID,
    include_todos: false,
    include_transcript: false,
    limit: input.limit ?? 10,
    full: false,
    ...(input.before === undefined ? {} : { before: input.before }),
    ...(input.after === undefined ? {} : { after: input.after }),
  });
}

describe('resolveSessionReadWindow', () => {
  it('都不传时取最近 limit 条（历史行为）', () => {
    expect(resolveSessionReadWindow({ total: 25, limit: 10 })).toEqual({
      start: 15,
      end: 25,
      atEarliest: false,
      atLatest: true,
    });
  });

  it('before 取「序号 < before」的前 limit 条', () => {
    // before=16 → 第 1..15 条中最近 10 条 = 第 6..15 条
    expect(resolveSessionReadWindow({ total: 25, limit: 10, before: 16 })).toEqual({
      start: 5,
      end: 15,
      atEarliest: false,
      atLatest: false,
    });
  });

  it('before 触达头部时 atEarliest 为真', () => {
    expect(resolveSessionReadWindow({ total: 25, limit: 10, before: 6 })).toEqual({
      start: 0,
      end: 5,
      atEarliest: true,
      atLatest: false,
    });
  });

  it('after 取「序号 > after」的 limit 条，after=0 表示从最早开始', () => {
    expect(resolveSessionReadWindow({ total: 25, limit: 10, after: 0 })).toEqual({
      start: 0,
      end: 10,
      atEarliest: true,
      atLatest: false,
    });
    expect(resolveSessionReadWindow({ total: 25, limit: 10, after: 15 })).toEqual({
      start: 15,
      end: 25,
      atEarliest: false,
      atLatest: true,
    });
  });

  it('越界值夹紧而不是报错', () => {
    expect(resolveSessionReadWindow({ total: 25, limit: 10, before: 9999 })).toEqual({
      start: 15,
      end: 25,
      atEarliest: false,
      atLatest: true,
    });
    expect(resolveSessionReadWindow({ total: 25, limit: 10, after: 9999 })).toEqual({
      start: 25,
      end: 25,
      atEarliest: false,
      atLatest: true,
    });
    expect(resolveSessionReadWindow({ total: 25, limit: 10, before: 0 })).toEqual({
      start: 0,
      end: 0,
      atEarliest: true,
      atLatest: false,
    });
  });

  it('同时给 before / after 时区间取交集，且不超过 limit', () => {
    expect(resolveSessionReadWindow({ total: 25, limit: 3, after: 5, before: 12 })).toEqual({
      start: 5,
      end: 8,
      atEarliest: false,
      atLatest: false,
    });
  });

  it('空会话返回空窗口', () => {
    expect(resolveSessionReadWindow({ total: 0, limit: 10 })).toEqual({
      start: 0,
      end: 0,
      atEarliest: true,
      atLatest: true,
    });
  });
});

it('按消息 ID 回读时仍限制会话和用户归属', () => {
  const otherSessionId = `${SESSION_ID}-other`;
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, messages_json, metadata_json, state_status)
     VALUES (?, ?, 'other', '[]', '{}', 'idle')`,
    [otherSessionId, USER_ID],
  );
  const input = {
    session_id: SESSION_ID,
    message_id: `${SESSION_ID}:seed:1`,
    before: 0,
    include_todos: false,
    include_transcript: false,
    limit: 1,
    full: true,
  };
  expect(runSessionReadTool(USER_ID, input)).toContain('[msg-1]');
  expect(runSessionReadTool(USER_ID, { ...input, session_id: otherSessionId })).toBe(
    `Message not found: ${input.message_id}`,
  );
  expect(runSessionReadTool('another-user', input)).toBe(`Session not found: ${SESSION_ID}`);
});

describe('runSessionReadTool 分页', () => {
  it('默认视图不变：取最近 limit 条并标已到最新', () => {
    const output = read({ limit: 10 });

    expect(output).toContain(`Messages: ${MESSAGE_COUNT}（仅显示最近 10 条`);
    expect(output).toContain(`[Message ${MESSAGE_COUNT - 9}/${MESSAGE_COUNT}]`);
    expect(output).toContain(`[Message ${MESSAGE_COUNT}/${MESSAGE_COUNT}]`);
    expect(output).not.toContain(`[Message ${MESSAGE_COUNT - 10}/${MESSAGE_COUNT}]`);
    expect(output).toContain('已到最新');
  });

  it('before 往前翻页，序号与 [Message N/M] 对齐', () => {
    const output = read({ limit: 10, before: 16 });

    expect(output).toContain('（显示第 6–15 条）');
    expect(output).toContain(`[Message 6/${MESSAGE_COUNT}]`);
    expect(output).toContain(`[Message 15/${MESSAGE_COUNT}]`);
    expect(output).not.toContain(`[Message 16/${MESSAGE_COUNT}]`);
    expect(output).not.toContain(`[Message 5/${MESSAGE_COUNT}]`);
    // 本页两侧都还有内容。
    expect(output).toContain('更早还有 5 条 → 传 before=6');
    expect(output).toContain('更新还有 10 条 → 传 after=15');
  });

  it('before 翻到最早时给出「已到最早」而不是继续提示', () => {
    const output = read({ limit: 10, before: 6 });

    expect(output).toContain('已到最早');
    expect(output).toContain(`[Message 1/${MESSAGE_COUNT}]`);
    expect(output).not.toContain('更早还有');
  });

  it('after 往后翻页，after=0 即从最早一条开始读', () => {
    const output = read({ limit: 10, after: 0 });

    expect(output).toContain('（显示第 1–10 条）');
    expect(output).toContain(`[Message 1/${MESSAGE_COUNT}]`);
    expect(output).toContain(`[Message 10/${MESSAGE_COUNT}]`);
    expect(output).toContain('已到最早');
  });

  it('越界游标不报错，退化成空页或贴边页', () => {
    const beyond = read({ limit: 10, after: 9999 });
    expect(beyond).toContain('（本页为空）');
    expect(beyond).toContain('已到最新');

    const clamped = read({ limit: 10, before: 9999 });
    expect(clamped).toContain(`[Message ${MESSAGE_COUNT}/${MESSAGE_COUNT}]`);
  });

  it('Pagination 行必须在消息之前（否则会被解析成最后一条消息的正文）', () => {
    const output = read({ limit: 10 });
    const paginationAt = output.indexOf('Pagination:');
    const firstMessageAt = output.indexOf('[Message ');

    expect(paginationAt).toBeGreaterThan(-1);
    expect(firstMessageAt).toBeGreaterThan(-1);
    expect(paginationAt).toBeLessThan(firstMessageAt);
  });

  it('翻页两次即可覆盖全量，且不重不漏', () => {
    const tail = read({ limit: 10 });
    const middle = read({ limit: 10, before: 16 });
    const head = read({ limit: 10, before: 6 });

    const seen = new Set<string>();
    for (const output of [head, middle, tail]) {
      for (const match of output.matchAll(/\[Message (\d+)\//g)) {
        const index = match[1] ?? '';
        expect(seen.has(index), `第 ${index} 条被重复返回`).toBe(false);
        seen.add(index);
      }
    }
    expect(seen.size).toBe(MESSAGE_COUNT);
  });
});

describe('runSessionReadTool 输出预算', () => {
  const BUDGET_SESSION_ID = 'sess-read-budget';
  const LONG_MESSAGE_COUNT = 20;
  const LONG_BODY_CHARS = 3_000;

  /**
   * 单条约 3 KB、共 20 条 ⇒ 远超 40 KiB 预算。
   *
   * 关键回归点：外层 `truncateToolOutput` 是纯 head-keep，会把尾部砍掉却**保留头部**。
   * 若工具自己不按预算收敛，输出就会变成「头部说第 1–20 条、正文只有前 13 条」，
   * 而 `Pagination` 还会说「已到最新」—— 模型据此会误判已读完。
   */
  function seedLongMessages(): void {
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, messages_json, metadata_json, state_status, created_at, updated_at)
       VALUES (?, ?, 'budget', '[]', '{}', 'idle', datetime('now'), datetime('now'))`,
      [BUDGET_SESSION_ID, USER_ID],
    );
    for (let index = 1; index <= LONG_MESSAGE_COUNT; index += 1) {
      appendSessionMessageV2({
        sessionId: BUDGET_SESSION_ID,
        userId: USER_ID,
        role: 'user',
        content: [{ type: 'text', text: `[long-${index}] ${'z'.repeat(LONG_BODY_CHARS)}` }],
        clientRequestId: `${BUDGET_SESSION_ID}:seed:${index}`,
        messageId: `${BUDGET_SESSION_ID}:seed:${index}`,
        status: 'final',
      });
    }
  }

  function readBudget(input: { limit: number; full: boolean; after?: number }): string {
    return runSessionReadTool(USER_ID, {
      session_id: BUDGET_SESSION_ID,
      include_todos: false,
      include_transcript: false,
      limit: input.limit,
      full: input.full,
      ...(input.after === undefined ? {} : { after: input.after }),
    });
  }

  function parseEmitted(output: string): number {
    const match = /（仅显示最近 (\d+) 条，即第 1–(\d+) 条）/.exec(output);
    expect(match, '头部必须写明实际返回的条数区间').not.toBeNull();
    const shown = Number.parseInt(match?.[1] ?? '0', 10);
    // 两个数字必须一致，否则「显示 N 条」与「第 1–M 条」自相矛盾。
    expect(shown).toBe(Number.parseInt(match?.[2] ?? '0', 10));
    return shown;
  }

  it('超出预算时头部与正文一致，Pagination 基于真实边界给续读参数', () => {
    seedLongMessages();

    const output = readBudget({ limit: LONG_MESSAGE_COUNT, full: true });
    const emitted = parseEmitted(output);

    expect(emitted).toBeGreaterThan(0);
    expect(emitted).toBeLessThan(LONG_MESSAGE_COUNT);
    // 正文里确实只到最后一条被返回的消息。
    expect(output).toContain(`[Message ${emitted}/${LONG_MESSAGE_COUNT}]`);
    expect(output).not.toContain(`[Message ${emitted + 1}/${LONG_MESSAGE_COUNT}]`);
    // 续读参数必须指向「下一条未返回的」，而不是候选窗口的末尾。
    expect(output).toContain(`更新还有 ${LONG_MESSAGE_COUNT - emitted} 条 → 传 after=${emitted}`);
    expect(output).not.toContain('已到最新');
    expect(output).toContain('超出单次输出预算');
  });

  it('按 Pagination 续读可以接着拿到剩余内容', () => {
    seedLongMessages();

    const first = readBudget({ limit: LONG_MESSAGE_COUNT, full: true });
    const emitted = parseEmitted(first);
    const second = readBudget({ limit: LONG_MESSAGE_COUNT, full: true, after: emitted });

    expect(second).toContain(`[Message ${emitted + 1}/${LONG_MESSAGE_COUNT}]`);
    // 第二页从 after 之后开始，不应重复第一页已返回的最后一条。
    expect(second).not.toContain(`[Message ${emitted}/${LONG_MESSAGE_COUNT}]`);
  });

  it('单条自身超出预算时仍返回该条，不退化成空页', () => {
    // 单条就要超过 40 KiB，才能命中「至少返回一条」的例外分支。
    const SINGLE_BODY_CHARS = 50_000;
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, messages_json, metadata_json, state_status, created_at, updated_at)
       VALUES (?, ?, 'budget-single', '[]', '{}', 'idle', datetime('now'), datetime('now'))`,
      [BUDGET_SESSION_ID, USER_ID],
    );
    appendSessionMessageV2({
      sessionId: BUDGET_SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: 'q'.repeat(SINGLE_BODY_CHARS) }],
      clientRequestId: `${BUDGET_SESSION_ID}:seed:1`,
      messageId: `${BUDGET_SESSION_ID}:seed:1`,
      status: 'final',
    });

    const output = runSessionReadTool(USER_ID, {
      session_id: BUDGET_SESSION_ID,
      include_todos: false,
      include_transcript: false,
      limit: 1,
      full: true,
    });

    // 「至少返回一条」：否则模型拿到空页，既没有内容也没有线索。
    expect(output).toContain('[Message 1/1]');
    expect(output).toContain('q'.repeat(1_000));
  });
});
