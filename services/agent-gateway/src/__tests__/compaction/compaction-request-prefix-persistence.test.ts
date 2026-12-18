import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Message, ToolDefinition } from '@openAwork/opencode-llm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  countMatchingPrefixMessages,
  createCompactionRequestPrefix,
  matchCompactionRequestPrefix,
  readCompactionRequestPrefix,
  rememberCompactionRequestPrefix,
} from '../../compaction/compaction-request-prefix.js';
import {
  closeDb,
  connectDb,
  getCurrentDbPath,
  migrate,
  sqliteGet,
  sqliteRun,
} from '../../infra/db.js';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import { createMessagePrefixFingerprints } from '../../routes/stream-model-request.js';

const route: ModelRouteConfig = {
  apiBaseUrl: 'https://private.endpoint.example',
  apiKey: 'secret-route-key',
  providerType: 'openai',
  model: 'stub-model',
  temperature: 0,
  upstreamProtocol: 'responses',
  requestOverrides: {},
  supportsThinking: true,
};
const messages = [
  Message.user('不要持久化这段话'),
  Message.assistant('私有回复'),
  Message.user('末尾'),
];
const messageFingerprints = createMessagePrefixFingerprints(messages);
const projection = {
  lastUserIndex: 2,
  userPrefix: '提醒\n',
  userSuffix: '\n文件变更',
  userContentHash: 'a'.repeat(64),
  historyLength: 2,
  removedImages: 1,
};
const prefix = createCompactionRequestPrefix({
  route,
  system: [{ type: 'text', text: '稳定提示', cache: { type: 'ephemeral', ttlSeconds: 300 } }],
  tools: {
    read: new ToolDefinition({
      name: 'read',
      description: '读取文件',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    }),
  },
  thinking: {
    config: { type: 'enabled', budgetTokens: 1024 },
    effort: 'low',
    providerType: 'openai',
    supportsThinking: true,
  },
  firstHistoryMessageId: 'head',
  messageFingerprints,
  budgetDecisions: new Map([
    ['tool-1', 'reference'],
    ['tool-2', 'drop'],
  ]),
  projection,
});

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'openawork-prefix-'));
  const path = join(directory, 'gateway.sqlite');
  vi.stubEnv('OPENAWORK_DATABASE_PATH', path);
  await connectDb();
  expect(getCurrentDbPath()).toBe(path);
  await migrate();
});

afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
  await connectDb();
});

beforeEach(() => {
  sqliteRun('DELETE FROM users');
  sqliteRun(
    "INSERT INTO users (id, email, password_hash) VALUES ('u', 'u@example.test', 'x'), ('v', 'v@example.test', 'x')",
  );
  sqliteRun(
    "INSERT INTO sessions (id, user_id) VALUES ('s', 'u'), ('other', 'u'), ('private', 'v')",
  );
});

function rawSnapshot() {
  return sqliteGet<{ snapshot_json: string }>(
    "SELECT snapshot_json FROM session_compaction_prefixes WHERE session_id = 's'",
  )?.snapshot_json;
}

describe('最近成功请求的会话前缀', () => {
  it('文件库关闭重连后仍能重放原生工具、缓存提示、思考、预算及投影，不落路由或正文', async () => {
    const request = {
      ...prefix,
      route,
      messages,
      projection: { ...projection, messages },
      image: 'data:image/png;base64,AAAA',
    };
    rememberCompactionRequestPrefix('u', 's', request);
    await closeDb();
    await connectDb();
    await migrate();
    const json = rawSnapshot();
    expect(json).toBeDefined();
    for (const secret of [
      route.apiKey,
      route.apiBaseUrl,
      '不要持久化这段话',
      '私有回复',
      request.image,
    ]) {
      expect(json).not.toContain(secret);
    }
    const restored = readCompactionRequestPrefix('u', 's');
    expect(restored).toEqual(prefix);
    expect(restored?.tools?.['read']).toBeInstanceOf(ToolDefinition);
    expect(restored?.budgetDecisions?.get('tool-1')).toBe('reference');
    expect(restored?.budgetDecisions?.get('tool-2')).toBe('drop');
  });

  it('不再受五分钟或跨会话条数限制，无用户消息的投影也能重放', () => {
    const noUser = {
      ...prefix,
      projection: { ...projection, lastUserIndex: -1, userContentHash: '' },
    };
    rememberCompactionRequestPrefix('u', 's', noUser);
    for (let i = 0; i < 32; i++) {
      sqliteRun("INSERT INTO sessions (id, user_id) VALUES (?, 'u')", [`other-${i}`]);
      rememberCompactionRequestPrefix('u', `other-${i}`, prefix);
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 6 * 60_000);
      expect(readCompactionRequestPrefix('u', 's')).toEqual(noUser);
    } finally {
      vi.useRealTimers();
    }
  });

  it('读写均需当前会话归属，最近一次覆盖且删除会话时级联清除', () => {
    rememberCompactionRequestPrefix('u', 's', prefix);
    const newer = {
      ...prefix,
      tools: undefined,
      projection: undefined,
      thinking: { type: 'adaptive' as const },
      budgetDecisions: undefined,
    };
    rememberCompactionRequestPrefix('v', 's', newer);
    rememberCompactionRequestPrefix('u', 'private', prefix);
    expect(readCompactionRequestPrefix('v', 's')).toBeUndefined();
    expect(readCompactionRequestPrefix('u', 'other')).toBeUndefined();
    expect(readCompactionRequestPrefix('u', 'private')).toBeUndefined();
    expect(readCompactionRequestPrefix('u', 's')).toEqual(prefix);
    rememberCompactionRequestPrefix('u', 's', newer);
    expect(readCompactionRequestPrefix('u', 's')).toEqual(newer);
    sqliteRun("UPDATE sessions SET user_id = 'v' WHERE id = 's'");
    expect(readCompactionRequestPrefix('v', 's')).toBeUndefined();
    expect(readCompactionRequestPrefix('u', 's')).toBeUndefined();
    sqliteRun("DELETE FROM sessions WHERE id = 's'");
    expect(rawSnapshot()).toBeUndefined();
  });

  it('仅匹配同路由同起点的连续相同前缀，不因尾部改动丢掉已匹配部分', () => {
    const changed = [
      Message.user('不要持久化这段话'),
      Message.assistant('新回复'),
      Message.user('末尾'),
    ];
    expect(countMatchingPrefixMessages(prefix, route, messages, 'head')).toBe(3);
    expect(countMatchingPrefixMessages(prefix, route, changed, 'head')).toBe(1);
    expect(matchCompactionRequestPrefix(prefix, route, changed, 'head')).toBe(true);
    expect(countMatchingPrefixMessages(prefix, route, messages, 'new-head')).toBe(0);
    expect(countMatchingPrefixMessages(prefix, route, messages, undefined)).toBe(0);
    expect(matchCompactionRequestPrefix(prefix, route, messages.slice(1), 'head')).toBe(false);
    for (const change of [
      { apiKey: 'rotated' },
      { model: 'different' },
      { apiBaseUrl: 'https://other.example' },
    ]) {
      expect(countMatchingPrefixMessages(prefix, { ...route, ...change }, messages, 'head')).toBe(
        0,
      );
    }
  });

  it('拒绝保存含内联媒体的临时注入和超限快照，不残留上一轮', () => {
    for (const userPrefix of ['附图：data:image/png;base64,AAAA', 'x'.repeat(3 * 1024 * 1024)]) {
      rememberCompactionRequestPrefix('u', 's', prefix);
      expect(rawSnapshot()).toBeDefined();
      rememberCompactionRequestPrefix('u', 's', {
        ...prefix,
        projection: { ...projection, userPrefix },
      });
      expect(rawSnapshot()).toBeUndefined();
    }
  });

  it('损坏 JSON、未知版本、异常原生声明及预算数据均视为未命中', () => {
    rememberCompactionRequestPrefix('u', 's', prefix);
    const stored: Record<string, unknown> = JSON.parse(rawSnapshot() ?? 'null');
    for (const patch of [
      { version: 999 },
      { system: [{ type: 'text', text: null }] },
      { tools: { read: {} } },
      { thinking: { type: 'enabled' } },
      { budgetDecisions: [['tool', 'other']] },
      { messageFingerprints: ['原始文本'] },
      { projection: { ...projection, removedImages: -1 } },
      { projection: { ...projection, userContentHash: '' } },
      null,
    ]) {
      sqliteRun('UPDATE session_compaction_prefixes SET snapshot_json = ?', [
        patch ? JSON.stringify({ ...stored, ...patch }) : '{',
      ]);
      expect(readCompactionRequestPrefix('u', 's')).toBeUndefined();
    }
  });

  it('数据库不可用时读写不阻断请求', async () => {
    await closeDb();
    try {
      expect(() => rememberCompactionRequestPrefix('u', 's', prefix)).not.toThrow();
      expect(readCompactionRequestPrefix('u', 's')).toBeUndefined();
    } finally {
      await connectDb();
    }
  });
});
