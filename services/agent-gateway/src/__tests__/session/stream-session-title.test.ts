import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { ModelRouteConfig } from '../../provider/model-router.js';

const mocks = vi.hoisted(() => ({
  appendSessionEvent: vi.fn(),
  appendSessionMessage: vi.fn(),
  generateSessionTitleLlm: vi.fn(),
  getSessionMessageByRequestId: vi.fn(),
  shouldRefreshSessionTitle: vi.fn(() => false),
  maybeAutoTitle: vi.fn(),
  sqliteGet: vi.fn(() => ({ metadata_json: '{}' })),
}));

vi.mock('../../message/message-v2-adapter.js', () => ({
  appendSessionMessageV2: mocks.appendSessionMessage,
  getSessionMessageByRequestId: mocks.getSessionMessageByRequestId,
}));

vi.mock('../../session/session-entry-store.js', () => ({
  appendSessionEvent: mocks.appendSessionEvent,
}));

vi.mock('../../session/session-title.js', () => ({
  maybeAutoTitle: mocks.maybeAutoTitle,
}));

vi.mock('../../session/session-title-llm.js', () => ({
  generateSessionTitleLlm: mocks.generateSessionTitleLlm,
  shouldRefreshSessionTitle: mocks.shouldRefreshSessionTitle,
}));

vi.mock('../../infra/storage-paths.js', () => ({
  resolveGatewayArtifactsIndexPath: vi.fn(
    () => '/tmp/openawork-stream-session-title-artifacts.json',
  ),
}));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ACCESS_RESTRICTED: false,
  WORKSPACE_ROOTS: [],
  sqliteGet: mocks.sqliteGet,
  // 会话级图片预算（inline-image-retention）会查该会话的图片 part 行；
  // 返回空集即「无需淘汰」，不影响本文件对落库内容的断言。
  sqliteAll: () => [],
  // 用户消息落库被合并进一个事务（见 stream-session-title 的注释），桩必须提供它。
  // 真实实现的嵌套语义是「已在事务内则直接执行」，这里同理。
  sqliteTransaction: <T>(fn: () => T): T => fn(),
}));

import { persistStreamUserMessage } from '../../session/stream-session-title.js';
import { buildDelegatedChildClientRequestId } from '../../task/delegated-child-request-id.js';

const ARTIFACTS_INDEX_PATH = '/tmp/openawork-stream-session-title-artifacts.json';
const ARTIFACT_IMAGE_DIR = '/tmp/openawork-stream-session-title-fixtures';
const ARTIFACT_IMAGE_PATH = `${ARTIFACT_IMAGE_DIR}/photo.png`;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const PNG_MAGIC_BASE64 = PNG_MAGIC.toString('base64');

// 真实的 artifact 索引 + 图片文件，用于验证 artifactId → base64 data URL 的解析
// （`loadIndexedSessionArtifact` 直接读盘，mock 掉 fs 反而测不到这条路径）。
beforeAll(() => {
  mkdirSync(ARTIFACT_IMAGE_DIR, { recursive: true });
  writeFileSync(ARTIFACT_IMAGE_PATH, PNG_MAGIC);
  writeFileSync(
    ARTIFACTS_INDEX_PATH,
    JSON.stringify([
      {
        id: 'artifact-img-1',
        sessionId: 'session-1',
        path: ARTIFACT_IMAGE_PATH,
        mimeType: 'image/png',
        name: 'photo.png',
      },
    ]),
  );
});

afterAll(() => {
  rmSync(ARTIFACTS_INDEX_PATH, { force: true });
  rmSync(ARTIFACT_IMAGE_DIR, { force: true, recursive: true });
});

function firstImagePart(): Record<string, unknown> | undefined {
  const call = mocks.appendSessionMessage.mock.calls[0]?.[0] as
    { content: Array<Record<string, unknown>> } | undefined;
  return call?.content.find((part) => part['type'] === 'input_image');
}

function createChatRoute(): ModelRouteConfig {
  return {
    model: 'gpt-5.6-sol',
    apiBaseUrl: 'https://api.example.com/v1',
    apiKey: 'test-key',
    maxTokens: 512,
    temperature: 0.5,
    upstreamProtocol: 'chat_completions',
    requestOverrides: {},
    supportsThinking: false,
  };
}

describe('persistStreamUserMessage', () => {
  beforeEach(() => {
    mocks.appendSessionEvent.mockClear();
    mocks.appendSessionMessage.mockClear();
    // 真实实现返回已落库的消息；图片预算用它作为 `excludeMessageId`。
    mocks.appendSessionMessage.mockReturnValue({ id: 'msg-persisted-user' });
    mocks.generateSessionTitleLlm.mockClear();
    mocks.getSessionMessageByRequestId.mockReset();
    mocks.shouldRefreshSessionTitle.mockReturnValue(false);
    mocks.maybeAutoTitle.mockClear();
    mocks.sqliteGet.mockClear();
  });

  it('writes a prompt session event for entry replay when persisting a new user message', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-1',
      displayMessage: 'visible prompt',
      message: 'raw prompt',
      sessionId: 'session-1',
      userId: 'user-1',
    });

    expect(mocks.appendSessionMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        clientRequestId: 'request-1',
        role: 'user',
        sessionId: 'session-1',
        userId: 'user-1',
      }),
    );
    expect(mocks.appendSessionEvent).toHaveBeenCalledWith({
      clientRequestId: 'request-1',
      sessionId: 'session-1',
      userId: 'user-1',
      event: expect.objectContaining({
        text: 'visible prompt',
        type: 'prompt',
      }),
    });
  });

  // Regression: persist-time synthetic injection (websearch low-cache-hit fix).
  // The per-request synthetic block (capability context, keyword reminder,
  // companion prompt) must be persisted as a `synthetic: true` text part
  // *before* the user's real text part. That keeps Anthropic / OpenAI
  // prompt-cache prefixes byte-stable across turns instead of mutating the
  // bytes of whichever message currently happens to be the latest user turn.
  it('prepends a synthetic:true text part when syntheticContext has content', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-2',
      message: 'search for React 19',
      sessionId: 'session-1',
      userId: 'user-1',
      syntheticContext: {
        capabilityContext: '<capabilities>web_search</capabilities>',
        injectedPrompt: null,
        companionPrompt: null,
      },
    });

    const call = mocks.appendSessionMessage.mock.calls[0]?.[0] as {
      content: Array<{ type: string; text?: string; synthetic?: boolean }>;
    };
    expect(call).toBeDefined();
    expect(call.content).toHaveLength(2);
    expect(call.content[0]).toEqual({
      type: 'text',
      text: '<system-reminder>\n<capabilities>web_search</capabilities>\n</system-reminder>',
      synthetic: true,
    });
    expect(call.content[1]).toEqual({ type: 'text', text: 'search for React 19' });
  });

  it('does not add a synthetic part when syntheticContext block is empty', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-3',
      message: 'hi',
      sessionId: 'session-1',
      userId: 'user-1',
      syntheticContext: {
        capabilityContext: null,
        injectedPrompt: null,
        companionPrompt: null,
      },
    });

    const call = mocks.appendSessionMessage.mock.calls[0]?.[0] as {
      content: Array<{ type: string; text?: string; synthetic?: boolean }>;
    };
    expect(call.content).toHaveLength(1);
    expect(call.content[0]).toEqual({ type: 'text', text: 'hi' });
  });

  it('joins all three synthetic context fields with the legacy "---" separator', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-4',
      message: 'go',
      sessionId: 'session-1',
      userId: 'user-1',
      syntheticContext: {
        injectedPrompt: 'INJECTED',
        capabilityContext: 'CAPS',
        companionPrompt: 'COMPANION',
      },
    });

    const call = mocks.appendSessionMessage.mock.calls[0]?.[0] as {
      content: Array<{ type: string; text?: string; synthetic?: boolean }>;
    };
    expect(call.content[0]).toEqual({
      type: 'text',
      text: '<system-reminder>\nINJECTED\n\n---\n\nCAPS\n\n---\n\nCOMPANION\n</system-reminder>',
      synthetic: true,
    });
  });

  // Regression: persist-time thinking-language hint (websearch low-cache-hit
  // fix, second root cause). The legacy `applyThinkingLanguageHintToConversation`
  // mutated whichever user message currently happened to be the latest by
  // appending `[hint]` at end-of-content, which moved the hint between
  // earlier and later user turns across rounds and broke prompt-cache prefix
  // byte stability. Persisting the hint as a `synthetic: true` *trailing*
  // text part freezes it onto the user message that triggered it.
  it('appends a synthetic:true trailing text part for thinkingLanguageHint', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-5',
      message: '搜索一下 React 19',
      sessionId: 'session-1',
      userId: 'user-1',
      syntheticContext: {
        injectedPrompt: null,
        capabilityContext: null,
        companionPrompt: null,
        thinkingLanguageHint: '请用中文进行思考。你必须全程使用中文思考，绝对不要切换到英文。',
      },
    });

    const call = mocks.appendSessionMessage.mock.calls[0]?.[0] as {
      content: Array<{ type: string; text?: string; synthetic?: boolean }>;
    };
    expect(call.content).toHaveLength(2);
    expect(call.content[0]).toEqual({ type: 'text', text: '搜索一下 React 19' });
    expect(call.content[1]).toEqual({
      type: 'text',
      text: '\n[请用中文进行思考。你必须全程使用中文思考，绝对不要切换到英文。]',
      synthetic: true,
    });
  });

  it('emits both leading and trailing synthetic parts when both are present', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-6',
      message: '查一下天气',
      sessionId: 'session-1',
      userId: 'user-1',
      syntheticContext: {
        injectedPrompt: null,
        capabilityContext: 'CAPS',
        companionPrompt: null,
        thinkingLanguageHint: '请用中文进行思考。',
      },
    });

    const call = mocks.appendSessionMessage.mock.calls[0]?.[0] as {
      content: Array<{ type: string; text?: string; synthetic?: boolean }>;
    };
    expect(call.content).toHaveLength(3);
    expect(call.content[0]).toEqual({
      type: 'text',
      text: '<system-reminder>\nCAPS\n</system-reminder>',
      synthetic: true,
    });
    expect(call.content[1]).toEqual({ type: 'text', text: '查一下天气' });
    expect(call.content[2]).toEqual({
      type: 'text',
      text: '\n[请用中文进行思考。]',
      synthetic: true,
    });
  });

  it('omits the trailing thinking part when thinkingLanguageHint is empty', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-7',
      message: 'hello',
      sessionId: 'session-1',
      userId: 'user-1',
      syntheticContext: {
        injectedPrompt: null,
        capabilityContext: null,
        companionPrompt: null,
        thinkingLanguageHint: null,
      },
    });

    const call = mocks.appendSessionMessage.mock.calls[0]?.[0] as {
      content: Array<{ type: string; text?: string; synthetic?: boolean }>;
    };
    expect(call.content).toHaveLength(1);
    expect(call.content[0]).toEqual({ type: 'text', text: 'hello' });
  });

  // 回归：`fileId` 全仓库无生产者也无解析器，旧实现把它当作「已有来源」而短路，
  // 导致它与 artifactId 同时出现时跳过解析、图片被上游静默丢弃。
  it('同时带 fileId 与 artifactId 时仍按 artifactId 解析出 base64 data URL', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-img-1',
      message: '请看这张图',
      sessionId: 'session-1',
      userId: 'user-1',
      content: [
        { type: 'text', text: '请看这张图' },
        { type: 'input_image', artifactId: 'artifact-img-1', fileId: 'legacy-file-id' },
      ],
    });

    expect(firstImagePart()).toMatchObject({
      imageUrl: `data:image/png;base64,${PNG_MAGIC_BASE64}`,
      mimeType: 'image/png',
      fileName: 'photo.png',
    });
  });

  it('仅 fileId 而无 artifactId 时不编造来源，图片保持未解析', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);

    persistStreamUserMessage({
      clientRequestId: 'request-img-2',
      message: '未知来源',
      sessionId: 'session-1',
      userId: 'user-1',
      content: [{ type: 'input_image', fileId: 'legacy-file-id' }],
    });

    expect(firstImagePart()?.['imageUrl']).toBeUndefined();
  });

  // 回归：标题 / 图标生成必须使用会话自己的路由（会话主对话模型），
  // 不能依赖全局 fast / inline 选型——fast 未配置或上游不可用时会话图标会静默缺失。
  it('标题 / 图标生成使用会话主路由，不注入额外路由', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);
    mocks.shouldRefreshSessionTitle.mockReturnValue(true);
    const route = createChatRoute();

    persistStreamUserMessage({
      clientRequestId: 'request-title-route',
      message: '帮我看看会话图标',
      sessionId: 'session-1',
      userId: 'user-1',
      route,
    });

    expect(mocks.generateSessionTitleLlm).toHaveBeenCalledWith(
      expect.objectContaining({ route, sessionId: 'session-1', userId: 'user-1' }),
    );
    expect(mocks.generateSessionTitleLlm.mock.calls[0]?.[0]).not.toHaveProperty('fallbackRoute');
  });

  // task 子代理会话同样生成图标：只放行子会话自身的运行键
  // （`task:<parent>:child:<childSessionId>`，与 buildDelegatedChildClientRequestId 同源）。
  it('task 子代理会话用自身运行键时生成标题 / 图标', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);
    mocks.shouldRefreshSessionTitle.mockReturnValue(true);
    mocks.sqliteGet.mockReturnValueOnce({
      metadata_json: JSON.stringify({ createdByTool: 'task', parentSessionId: 'parent-1' }),
    });
    const route = createChatRoute();
    const clientRequestId = buildDelegatedChildClientRequestId({
      childSessionId: 'child-1',
      parentClientRequestId: 'parent-request-1',
    });

    persistStreamUserMessage({
      clientRequestId,
      message: '深挖一下这个话题',
      sessionId: 'child-1',
      userId: 'user-1',
      route,
    });

    expect(mocks.generateSessionTitleLlm).toHaveBeenCalledWith(
      expect.objectContaining({ route, sessionId: 'child-1', userId: 'user-1' }),
    );
  });

  it('task 子代理会话收到父侧通知键时仍跳过生成', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);
    mocks.shouldRefreshSessionTitle.mockReturnValue(true);
    mocks.sqliteGet.mockReturnValueOnce({
      metadata_json: JSON.stringify({ createdByTool: 'task', parentSessionId: 'parent-1' }),
    });

    persistStreamUserMessage({
      clientRequestId: 'task-parent-decision:child-1:00000000-0000-4000-8000-000000000000',
      message: '继续',
      sessionId: 'child-1',
      userId: 'user-1',
      route: createChatRoute(),
    });

    expect(mocks.generateSessionTitleLlm).not.toHaveBeenCalled();
  });

  it('普通会话收到网关内部键时跳过生成', () => {
    mocks.getSessionMessageByRequestId.mockReturnValue(null);
    mocks.shouldRefreshSessionTitle.mockReturnValue(true);

    persistStreamUserMessage({
      clientRequestId: 'cron-job-123-00000000-0000-4000-8000-000000000000',
      message: '定时任务',
      sessionId: 'session-1',
      userId: 'user-1',
      route: createChatRoute(),
    });

    expect(mocks.generateSessionTitleLlm).not.toHaveBeenCalled();
  });
});
