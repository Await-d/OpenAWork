/**
 * runEnsureSession —— 新建会话的本地通告。
 *
 * 侧栏看到新会话不应依赖 `GET /sessions` 往返（会话多 / 库大时可达数秒）。
 * 这里锁住契约：创建接口成功后必须立刻广播「会话已创建」，让列表本地先插一条；
 * 同时仍要广播刷新，供权威数据覆盖。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject, RefObject } from 'react';
import { runEnsureSession } from './run-ensure-session.js';
import type { EnsureSessionDeps } from './run-ensure-session.js';
import {
  subscribeSessionCreated,
  subscribeSessionListRefresh,
  type SessionCreatedSummary,
} from '../../../utils/session/session-list-events.js';

// `createSessionsClient().create()` 把网关的 `{ sessionId }` 归一成 `{ id }`，
// mock 必须走同一形状（否则测到的是永远拿不到 id 的假路径）。
const sessionsClientMocks = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: 'session-created' })),
}));

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createSessionsClient: () => ({
      create: sessionsClientMocks.create,
    }),
  };
});

function buildDeps(overrides?: Partial<EnsureSessionDeps>): EnsureSessionDeps {
  const ref = <T>(current: T): MutableRefObject<T> => ({ current });
  return {
    activateSessionView: () => 0,
    activeModelId: 'model-a',
    activeProviderId: 'provider-a',
    activeSessionRef: ref<string | null>(null),
    applySavedImageDefaults: () => undefined,
    buildSessionMetadata: () => ({ workingDirectory: '/ws/new' }),
    clearSessionMetadataDirty: () => undefined,
    currentSessionId: null,
    currentSessionViewRef: ref({ epoch: 0, sessionId: null }),
    gatewayUrl: 'http://localhost:3000',
    hasAppliedSavedImageDefaultsRef: ref(true) as RefObject<boolean>,
    lastPersistedSessionMetadataSnapshotRef: ref<string | null>(null),
    loadSavedChatDefaults: async () => null,
    navigate: () => undefined,
    pendingBootstrapSessionRef: ref<string | null>(null),
    providers: [],
    reasoningEffort: 'medium',
    savedChatDefaultsRef: ref({
      modelId: 'model-a',
      providerId: 'provider-a',
      reasoningEffort: 'medium' as const,
      thinkingEnabled: false,
    }),
    draftThinkingOverrideRef: ref(false),
    sessionModelSelectionSourceRef: ref<'defaults' | 'manual' | null>('defaults'),
    setActiveModelId: () => undefined,
    setActiveProviderId: () => undefined,
    setCurrentSessionId: () => undefined,
    setProviders: () => undefined,
    setReasoningEffort: () => undefined,
    setSessionModesHydrated: () => undefined,
    setThinkingEnabled: () => undefined,
    thinkingEnabled: false,
    token: 'test-token',
    ...overrides,
  } as EnsureSessionDeps;
}

beforeEach(() => {
  sessionsClientMocks.create.mockClear();
});

describe('runEnsureSession — 新建会话的本地通告', () => {
  it('创建成功后广播会话摘要（供侧栏本地插入），并同时请求权威刷新', async () => {
    const created: SessionCreatedSummary[] = [];
    let refreshCount = 0;
    const unsubscribeCreated = subscribeSessionCreated((summary) => {
      created.push(summary);
    });
    const unsubscribeRefresh = subscribeSessionListRefresh(() => {
      refreshCount += 1;
    });

    try {
      const result = await runEnsureSession(buildDeps());
      expect(result.sessionId).toBe('session-created');
    } finally {
      unsubscribeCreated();
      unsubscribeRefresh();
    }

    expect(created).toHaveLength(1);
    expect(created[0]?.id).toBe('session-created');
    expect(created[0]?.metadata_json).toContain('/ws/new');
    expect(created[0]?.state_status).toBe('idle');
    // 乐观插入不改变「仍然要拉一次权威列表」的既有语义。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshCount).toBe(1);
  });

  it('已存在会话时（currentSessionId 命中）不重复广播创建', async () => {
    const created: SessionCreatedSummary[] = [];
    const unsubscribe = subscribeSessionCreated((summary) => {
      created.push(summary);
    });

    try {
      const activeSessionRef = { current: 'session-existing' } as MutableRefObject<string | null>;
      const result = await runEnsureSession(
        buildDeps({ currentSessionId: 'session-existing', activeSessionRef }),
      );
      expect(result.sessionId).toBe('session-existing');
    } finally {
      unsubscribe();
    }

    expect(created).toHaveLength(0);
    expect(sessionsClientMocks.create).not.toHaveBeenCalled();
  });
});
