import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { ModelRouteConfig } from '../../provider/model-router.js';

const mocks = vi.hoisted(() => ({
  sqliteGet: vi.fn(),
  sqliteRun: vi.fn(),
  runUpstreamGenerate: vi.fn(),
}));

vi.mock('../../infra/db.js', () => ({
  sqliteGet: mocks.sqliteGet,
  sqliteRun: mocks.sqliteRun,
  WORKSPACE_ROOT: '/workspace',
  WORKSPACE_ROOTS: ['/workspace'],
  WORKSPACE_ACCESS_MODE: 'unrestricted' as const,
  WORKSPACE_ACCESS_RESTRICTED: false,
}));

vi.mock('../../v2-runtime/upstream/index.js', () => ({
  runUpstreamGenerate: mocks.runUpstreamGenerate,
}));

import {
  generateSessionTitleLlm,
  TITLE_LLM_MAX_INPUT_CHARS,
  TITLE_LLM_MAX_OUTPUT_TOKENS,
} from '../../session/session-title-llm.js';

function createRoute(overrides?: {
  requestOverrides?: ModelRouteConfig['requestOverrides'];
  upstreamProtocol?: 'chat_completions' | 'responses' | 'anthropic_messages';
  providerType?: 'openai' | 'anthropic';
  model?: string;
  apiBaseUrl?: string;
}): ModelRouteConfig {
  return {
    model: overrides?.model ?? 'gpt-4o-mini',
    apiBaseUrl: overrides?.apiBaseUrl ?? 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    maxTokens: 256,
    temperature: 0.5,
    upstreamProtocol: overrides?.upstreamProtocol ?? 'chat_completions',
    requestOverrides: overrides?.requestOverrides ?? {},
    supportsThinking: false,
    providerType: overrides?.providerType ?? 'openai',
  };
}

/**
 * 有状态的假会话行：写入后的 title / metadata 对后续读取可见。
 *
 * 需要模拟 `json_set` 的效果（标题写入会同步落 `titleSource`），
 * 否则无法断言「启发式标题可被模型标题覆盖」这一核心语义。
 */
function installSessionState(initial?: {
  title?: string;
  titleSource?: 'heuristic' | 'llm' | 'manual';
  icon?: string;
}): { title: string; metadata: Record<string, unknown> } {
  const metadata: Record<string, unknown> = {};
  if (initial?.titleSource) metadata['titleSource'] = initial.titleSource;
  if (initial?.icon) metadata['icon'] = initial.icon;

  const state = { title: initial?.title ?? '', metadata };
  mocks.sqliteGet.mockImplementation(() => ({
    title: state.title,
    metadata_json: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null,
  }));
  mocks.sqliteRun.mockImplementation((sql: unknown, params: unknown) => {
    if (typeof sql !== 'string') return;
    const values = Array.isArray(params) ? params : [];
    if (sql.includes('SET title =')) {
      state.title = String(values[0] ?? '');
      const source = /'\$\.titleSource',\s*'(\w+)'/.exec(sql)?.[1];
      if (source) metadata['titleSource'] = source;
    }
    if (sql.includes("'$.icon'")) {
      const icon = values[0];
      if (typeof icon === 'string') metadata['icon'] = icon;
    }
  });
  return state;
}

describe('generateSessionTitleLlm', () => {
  beforeEach(() => {
    mocks.sqliteGet.mockReset();
    mocks.sqliteRun.mockReset();
    mocks.runUpstreamGenerate.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips the LLM request when the session already has both title and icon', async () => {
    mocks.sqliteGet.mockReturnValue({
      title: '人工标题',
      metadata_json: JSON.stringify({ icon: '🔑' }),
    });

    await generateSessionTitleLlm({
      route: createRoute(),
      userMessage: '帮我修复标题',
      sessionId: 'session-1',
      userId: 'user-1',
    });

    expect(mocks.runUpstreamGenerate).not.toHaveBeenCalled();
    expect(mocks.sqliteRun).not.toHaveBeenCalled();
  });

  // 回归：启发式标题只是占位，模型标题必须能把它换掉。
  // 旧实现只看「标题是否为空」，而启发式标题在同一事务里先落库，
  // 导致模型结果被静默丢弃、用户只能看到被硬截断的占位标题。
  it('overwrites a heuristic title with the model result', async () => {
    const state = installSessionState({
      title: '看一下待发队列在多端并发',
      titleSource: 'heuristic',
    });
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: '待发队列重复发送排查\n🔁',
        inputTokens: 10,
        outputTokens: 5,
        finishReason: 'stop',
      }),
    );

    await generateSessionTitleLlm({
      route: createRoute(),
      userMessage: '帮我看一下待发队列在多端并发时为什么会重复发送',
      sessionId: 'session-heuristic',
      userId: 'user-1',
    });

    expect(state.title).toBe('待发队列重复发送排查');
    expect(state.metadata['titleSource']).toBe('llm');
    expect(state.metadata['icon']).toBe('🔁');
  });

  it('never overwrites a manually renamed title', async () => {
    const state = installSessionState({ title: '我自己的名字', titleSource: 'manual' });
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: '模型想改的名字\n🔧',
        inputTokens: 10,
        outputTokens: 5,
        finishReason: 'stop',
      }),
    );

    await generateSessionTitleLlm({
      route: createRoute(),
      userMessage: '帮我修复标题',
      sessionId: 'session-manual',
      userId: 'user-1',
    });

    expect(state.title).toBe('我自己的名字');
    expect(state.metadata['titleSource']).toBe('manual');
    // 图标缺失时仍应补齐，人工命名只锁标题，不锁图标。
    expect(state.metadata['icon']).toBe('🔧');
  });

  it('calls upstream and updates the session title when title is empty', async () => {
    const state = installSessionState();
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: '升级后的标题',
        inputTokens: 10,
        outputTokens: 5,
        finishReason: 'stop',
      }),
    );

    await generateSessionTitleLlm({
      route: createRoute(),
      userMessage: '帮我修复标题',
      sessionId: 'session-2',
      userId: 'user-2',
    });

    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(1);
    expect(state.title).toBe('升级后的标题');
    expect(state.metadata['titleSource']).toBe('llm');
  });

  it("forwards the route's upstreamProtocol to runUpstreamGenerate", async () => {
    // Regression: prior to forwarding, anthropic / openai-responses providers
    // silently degraded to OpenAI Chat Completions inside session-title.
    mocks.sqliteGet.mockReturnValue({ title: '' });
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: '标题',
        inputTokens: 0,
        outputTokens: 0,
        finishReason: 'stop',
      }),
    );

    await generateSessionTitleLlm({
      route: createRoute({
        upstreamProtocol: 'anthropic_messages',
        providerType: 'anthropic',
        model: 'claude-3-5-sonnet-latest',
        apiBaseUrl: 'https://api.anthropic.com/v1',
      }),
      userMessage: '修复标题',
      sessionId: 'session-anthropic',
      userId: 'user-1',
    });

    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(1);
    const callArgs = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as
      { providerType?: string; upstreamProtocol?: string } | undefined;
    expect(callArgs?.providerType).toBe('anthropic');
    expect(callArgs?.upstreamProtocol).toBe('anthropic_messages');
  });

  it('swallows upstream errors and keeps the heuristic title', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.sqliteGet.mockReturnValue({ title: '' });
    mocks.runUpstreamGenerate.mockReturnValue(Effect.fail(new Error('upstream blew up')));

    await expect(
      generateSessionTitleLlm({
        route: createRoute(),
        userMessage: '帮我修复标题',
        sessionId: 'session-3',
        userId: 'user-3',
      }),
    ).resolves.toBeUndefined();

    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(1);
    expect(mocks.sqliteRun).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('forwards a budget large enough for reasoning models', async () => {
    installSessionState();
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: '标题够长了\n🔍',
        inputTokens: 10,
        outputTokens: 5,
        finishReason: 'stop',
      }),
    );

    await generateSessionTitleLlm({
      route: createRoute(),
      userMessage: '帮我修复标题',
      sessionId: 'session-budget',
      userId: 'user-1',
    });

    const callArgs = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as
      { maxOutputTokens?: number } | undefined;
    expect(TITLE_LLM_MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(256);
    expect(callArgs?.maxOutputTokens).toBe(TITLE_LLM_MAX_OUTPUT_TOKENS);
  });

  // 回归：用户一次性贴一堆问题（带背景、代码、日志）时消息可能上万字，
  // 整段送上上游既可能撞上下文限制，也会把模型注意力带到铺垫上。
  it('truncates an oversized user message before sending it upstream', async () => {
    installSessionState();
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: '多问题排查\n🧩',
        inputTokens: 10,
        outputTokens: 5,
        finishReason: 'stop',
      }),
    );

    const longMessage = '这一行是很长的背景铺垫与问题列表。'.repeat(400);
    expect(longMessage.length).toBeGreaterThan(TITLE_LLM_MAX_INPUT_CHARS);

    await generateSessionTitleLlm({
      route: createRoute(),
      userMessage: longMessage,
      sessionId: 'session-long-input',
      userId: 'user-1',
    });

    const callArgs = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as
      { messages?: Array<{ content?: string }> } | undefined;
    const content = callArgs?.messages?.[0]?.content ?? '';
    expect(content).toContain('消息过长');
    expect(content.length).toBeLessThan(TITLE_LLM_MAX_INPUT_CHARS + 100);
  });
});
