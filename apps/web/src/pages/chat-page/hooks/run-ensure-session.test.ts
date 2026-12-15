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

  /**
   * 新建会话绑定的模型必须与**输入框显示**的一致。
   *
   * 旧实现用 `savedDefaults?.providerId || activeProviderId`（全局默认优先），而输入框
   * 走 `resolveEffectiveChatModelSelection`（当前选型优先）—— 两套相反的优先级，
   * 一旦两端不同源就会「界面显示 A、首条消息用 B」。
   */
  it('绑定输入框当前选型，而不是全局默认', async () => {
    let captured: Record<string, unknown> | undefined;
    await runEnsureSession(
      buildDeps({
        activeProviderId: 'provider-b',
        activeModelId: 'model-b',
        providers: [
          {
            id: 'provider-a',
            name: 'Provider A',
            type: 'openai',
            enabled: true,
            defaultModels: [{ id: 'model-a', label: 'Model A', enabled: true }],
          },
          {
            id: 'provider-b',
            name: 'Provider B',
            type: 'anthropic',
            enabled: true,
            defaultModels: [{ id: 'model-b', label: 'Model B', enabled: true }],
          },
        ] as EnsureSessionDeps['providers'],
        savedChatDefaultsRef: {
          current: {
            modelId: 'model-a',
            providerId: 'provider-a',
            reasoningEffort: 'medium',
            thinkingEnabled: false,
          },
        },
        sessionModelSelectionSourceRef: { current: null },
        buildSessionMetadata: (overrides) => {
          captured = overrides;
          return { ...(overrides ?? {}) };
        },
      }),
    );

    expect(captured).toMatchObject({ providerId: 'provider-b', modelId: 'model-b' });
    expect(sessionsClientMocks.create).toHaveBeenCalledWith(
      'test-token',
      expect.objectContaining({
        metadata: expect.objectContaining({ providerId: 'provider-b', modelId: 'model-b' }),
      }),
    );
  });

  /**
   * provider 与 model 必须**成对**解析。
   *
   * 旧实现两个字段各自 `||` 回落：默认值里 provider 有值、model 为空（或反过来）时，
   * 会拼出「A 的 provider + B 的 model」这种不存在的组合，网关 `getProviderForSelection`
   * 按显式选择原样路由 → 用错的凭据请求不存在的模型（上游 404）。
   */
  it('provider 与 model 成对取，不拼跨来源组合', async () => {
    let captured: Record<string, unknown> | undefined;
    await runEnsureSession(
      buildDeps({
        activeProviderId: 'provider-b',
        activeModelId: '',
        providers: [
          {
            id: 'provider-b',
            name: 'Provider B',
            type: 'anthropic',
            enabled: true,
            defaultModels: [{ id: 'model-b', label: 'Model B', enabled: true }],
          },
        ] as EnsureSessionDeps['providers'],
        savedChatDefaultsRef: {
          current: {
            modelId: '',
            providerId: 'provider-a',
            reasoningEffort: 'medium',
            thinkingEnabled: false,
          },
        },
        sessionModelSelectionSourceRef: { current: null },
        buildSessionMetadata: (overrides) => {
          captured = overrides;
          return { ...(overrides ?? {}) };
        },
      }),
    );

    expect(captured).toMatchObject({ providerId: 'provider-b', modelId: 'model-b' });
    expect(captured).not.toMatchObject({ providerId: 'provider-a' });
  });

  /**
   * 目录拿不到（`/settings/providers` 失败 / 尚未返回）时解析必然 unresolved。
   * 这一档必须按上报值原样绑定：清成空绑定会被网关的全局默认接管，
   * 而那份默认可能与输入框显示的完全不同 —— 正是本次要消除的路径。
   */
  it('目录不可用时按上报值原样绑定，不把选型清空', async () => {
    let captured: Record<string, unknown> | undefined;
    await runEnsureSession(
      buildDeps({
        buildSessionMetadata: (overrides) => {
          captured = overrides;
          return { ...(overrides ?? {}) };
        },
      }),
    );

    expect(captured).toMatchObject({ providerId: 'provider-a', modelId: 'model-a' });
  });
});
