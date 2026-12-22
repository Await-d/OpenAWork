import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModelRouteConfig } from '../../provider/model-router.js';
import { closeDb, connectDb, migrate, sqliteRun } from '../../infra/db.js';

const callCompactionLlmMock = vi.hoisted(() => vi.fn());

vi.mock('../../compaction/compaction-llm.js', () => ({
  callCompactionLlm: callCompactionLlmMock,
}));

import {
  appendCompactionMarkerMessageV2,
  appendSessionMessageV2,
  listActiveSessionMessagesV2,
} from '../../message/message-v2-adapter.js';
import { streamMessagesWithParts } from '../../message/message-store-v2.js';
import { filterCompacted, toModelMessages } from '../../message/message-to-model-messages.js';
import { unifiedConversationToNativeMessages } from '../../v2-runtime/upstream/native-message-bridge.js';
import { createCompactionRequestPrefix } from '../../compaction/compaction-request-prefix.js';
import { createMessagePrefixFingerprints } from '../../routes/stream-model-request.js';
import { executeSessionCompaction } from '../../session/session-compaction.js';

const SESSION_ID = 'session-compaction-native-prefix';
const USER_ID = 'user-compaction-native-prefix';
const ROUTE: ModelRouteConfig = {
  model: 'mock-model',
  providerId: 'custom',
  providerType: 'custom',
  apiBaseUrl: 'http://localhost:0',
  apiKey: 'mock',
  maxTokens: 1024,
  temperature: 0,
  upstreamProtocol: 'chat_completions',
  requestOverrides: {},
  supportsThinking: false,
};

let temporaryDatabaseDirectory = '';
let previousDatabasePath: string | undefined;

beforeAll(async () => {
  previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
  temporaryDatabaseDirectory = await mkdtemp(join(tmpdir(), 'openawork-compaction-prefix-'));
  await closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = join(temporaryDatabaseDirectory, 'gateway.sqlite');
  await connectDb();
  await migrate();
});

beforeEach(() => {
  callCompactionLlmMock.mockReset();
  sqliteRun('DELETE FROM sessions');
  sqliteRun('DELETE FROM users');
  sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  sqliteRun(
    `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status)
     VALUES (?, ?, '[]', '{}', 'idle')`,
    [SESSION_ID, USER_ID],
  );
});

afterAll(async () => {
  await closeDb();
  if (previousDatabasePath === undefined) {
    delete process.env['OPENAWORK_DATABASE_PATH'];
  } else {
    process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
  }
  await rm(temporaryDatabaseDirectory, { recursive: true, force: true });
  await connectDb();
});

function appendTextMessage(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  createdAt: number,
): ReturnType<typeof appendSessionMessageV2> {
  return appendSessionMessageV2({
    sessionId: SESSION_ID,
    userId: USER_ID,
    messageId: id,
    role,
    content: [{ type: 'text', text }],
    createdAt,
    ...(role === 'assistant' ? { status: 'final' } : {}),
  });
}

describe('compaction native prefix after a prior compaction marker', () => {
  it('does not reintroduce a superseded marker inside an overlapping retained tail', () => {
    const session = { sessionId: SESSION_ID, userId: USER_ID };
    appendTextMessage('first', 'user', 'first turn', 100);
    appendTextMessage('second', 'user', 'retained turn', 200);
    const previous = appendCompactionMarkerMessageV2({
      ...session,
      summary: 'old summary',
      trigger: 'automatic',
      signature: 'old',
      tailStartMessageId: 'first',
    });
    appendTextMessage('third', 'user', 'latest turn', previous.createdAt + 1);
    const latest = appendCompactionMarkerMessageV2({
      ...session,
      summary: 'new summary',
      trigger: 'automatic',
      signature: 'new',
      tailStartMessageId: 'second',
    });
    const active = filterCompacted(streamMessagesWithParts(session));
    expect(active.map((message) => message.info.id)).toEqual([latest.id, 'second', 'third']);
    expect(listActiveSessionMessagesV2(session).map((message) => message.id)).toEqual([
      latest.id,
      'second',
      'third',
    ]);
    expect(toModelMessages(active).map((message) => message.content)).toEqual([
      'What did we do so far?',
      'new summary',
      'retained turn',
      'latest turn',
    ]);
  });

  it('keeps post-compaction requests bounded across multiple turns and compaction markers', () => {
    const oldUser = appendTextMessage('large-old-user', 'user', '旧上下文'.repeat(40_000), 100);
    appendTextMessage('large-old-assistant', 'assistant', '旧回复'.repeat(40_000), 101);
    appendTextMessage('tail-user', 'user', '压缩后保留的上下文', 200);
    appendTextMessage('tail-assistant', 'assistant', '保留回复', 201);
    const firstMarker = appendCompactionMarkerMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      summary: '第一次压缩摘要',
      trigger: 'automatic',
      signature: 'first-round',
      tailStartMessageId: 'tail-user',
    });
    appendTextMessage('follow-up-user', 'user', '压缩后的第一轮追问', firstMarker.createdAt + 1);
    appendTextMessage('follow-up-assistant', 'assistant', '第一轮回答', firstMarker.createdAt + 2);

    const firstFollowUp = filterCompacted(
      streamMessagesWithParts({ sessionId: SESSION_ID, userId: USER_ID }),
    );
    expect(firstFollowUp.map((message) => message.info.id)).toEqual([
      firstMarker.id,
      'tail-user',
      'tail-assistant',
      'follow-up-user',
      'follow-up-assistant',
    ]);
    expect(firstFollowUp.some((message) => message.info.id === oldUser.id)).toBe(false);
    expect(toModelMessages(firstFollowUp).map((message) => message.content)).toEqual([
      'What did we do so far?',
      '第一次压缩摘要',
      '压缩后保留的上下文',
      '保留回复',
      '压缩后的第一轮追问',
      '第一轮回答',
    ]);

    const secondMarker = appendCompactionMarkerMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      summary: '第二次压缩摘要',
      trigger: 'automatic',
      signature: 'second-round',
      tailStartMessageId: 'follow-up-user',
    });
    appendTextMessage('second-follow-up-user', 'user', '再继续一轮', secondMarker.createdAt + 1);
    const secondFollowUp = filterCompacted(
      streamMessagesWithParts({ sessionId: SESSION_ID, userId: USER_ID }),
    );
    expect(secondFollowUp.map((message) => message.info.id)).toEqual([
      secondMarker.id,
      'follow-up-user',
      'follow-up-assistant',
      'second-follow-up-user',
    ]);
    expect(secondFollowUp.some((message) => message.info.id === oldUser.id)).toBe(false);
    const secondModelInput = toModelMessages(secondFollowUp);
    expect(secondModelInput.map((message) => message.content)).toEqual([
      'What did we do so far?',
      '第二次压缩摘要',
      '压缩后的第一轮追问',
      '第一轮回答',
      '再继续一轮',
    ]);
    expect(JSON.stringify(secondModelInput)).not.toContain('旧上下文');
  });

  it('reuses the active-history prefix and keeps it byte-identical to the main request', async () => {
    const oldUser = appendTextMessage('old-user', 'user', '已压缩的旧历史', 100);
    const oldAssistant = appendTextMessage('old-assistant', 'assistant', '已压缩的旧回复', 101);
    const keptUser = appendTextMessage('kept-user', 'user', '保留的近期用户消息', 200);
    const keptAssistant = appendTextMessage('kept-assistant', 'assistant', '保留的近期回复', 201);
    const newUser = appendTextMessage('new-user', 'user', '压缩后的新用户消息', 300);
    const newAssistant = appendTextMessage('new-assistant', 'assistant', '压缩后的新回复', 301);
    const marker = appendCompactionMarkerMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      summary: '上一轮摘要',
      trigger: 'automatic',
      signature: 'previous-signature',
      tailStartMessageId: keptUser.id,
    });

    const activeMessages = listActiveSessionMessagesV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      statuses: ['final'],
    });
    expect(activeMessages.map((message) => message.id)).toEqual([
      marker.id,
      keptUser.id,
      keptAssistant.id,
      newUser.id,
      newAssistant.id,
    ]);
    expect(activeMessages.some((message) => message.id === oldUser.id)).toBe(false);
    expect(activeMessages.some((message) => message.id === oldAssistant.id)).toBe(false);

    const activeHistory = filterCompacted(
      streamMessagesWithParts({ sessionId: SESSION_ID, userId: USER_ID }),
    );
    const expectedNative = unifiedConversationToNativeMessages(
      toModelMessages(activeHistory, {
        currentModel: { providerID: 'custom', modelID: ROUTE.model },
      }),
    );
    const requestPrefix = createCompactionRequestPrefix({
      system: [
        {
          type: 'text',
          text: 'stable system prompt',
          cache: { type: 'ephemeral' },
        },
      ],
      tools: {
        read: {
          name: 'read',
          description: 'Read a file',
          inputSchema: { type: 'object' },
        },
      },
      thinking: undefined,
      messageFingerprints: createMessagePrefixFingerprints(expectedNative),
      firstHistoryMessageId: activeHistory[0]?.info.id,
      route: ROUTE,
    });

    callCompactionLlmMock.mockResolvedValue({
      summary: '压缩后的新摘要',
      inputTokens: 10,
      outputTokens: 5,
    });

    const result = await executeSessionCompaction({
      messages: activeMessages,
      metadataJson: '{}',
      recentMessagesKept: 2,
      requestPrefix,
      route: ROUTE,
      sessionId: SESSION_ID,
      trigger: 'manual',
      userId: USER_ID,
    });

    expect(result.committed).toBe(true);
    expect(callCompactionLlmMock).toHaveBeenCalledTimes(1);
    const compactionInput = callCompactionLlmMock.mock.calls[0]?.[0] as
      | {
          nativePrefix?: {
            readonly messages: readonly unknown[];
            readonly firstHistoryMessageId?: string;
          };
        }
      | undefined;
    expect(compactionInput?.nativePrefix).toBeDefined();
    expect(compactionInput?.nativePrefix?.firstHistoryMessageId).toBe(marker.id);
    const prefixMessages = compactionInput?.nativePrefix?.messages ?? [];
    expect(prefixMessages.length).toBeGreaterThan(0);
    expect(prefixMessages.length).toBeLessThan(expectedNative.length);
    expect(prefixMessages).toEqual(expectedNative.slice(0, prefixMessages.length));
  });
});
