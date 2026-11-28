import type { CommandDescriptor } from '@openAwork/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runPreStreamCommand, type PreStreamCommandContext } from './run-pre-stream-command.js';

const executeServerCommandMock = vi.hoisted(() => {
  // 只声明本文件用到的字段（真实接口 `ExecuteServerCommandParams` 未导出）。
  type ServerCommandParams = {
    command: { id: string };
    currentSessionId: string | null;
    isSessionActive: (sessionId: string) => boolean;
  };
  return vi.fn(async (_params: ServerCommandParams) => undefined);
});
const cleanupConsumedQueuedMessageMock = vi.hoisted(() => vi.fn());

vi.mock('../conversation/composer/server-command-item.js', () => ({
  executeServerCommand: executeServerCommandMock,
}));

vi.mock('./run-send-message-queue-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./run-send-message-queue-helpers.js')>();
  return {
    ...actual,
    cleanupConsumedQueuedMessage: cleanupConsumedQueuedMessageMock,
  };
});

const compactCommand: CommandDescriptor = {
  id: 'slash-compact',
  label: '/compact',
  description: '压缩当前会话上下文',
  contexts: ['composer'],
  execution: 'server',
  action: { kind: 'compact_session' },
};

function createContext(overrides: Partial<PreStreamCommandContext> = {}): PreStreamCommandContext {
  return {
    activeSessionRef: { current: 'session-1' },
    appendAssistantEventMessages: vi.fn(),
    appendCommandCard: vi.fn(),
    appendImageGenerationSummaryMessage: vi.fn(),
    bumpCompanionPanelSignal: vi.fn(),
    currentSessionId: 'session-1',
    effectiveFiles: [],
    ensureSession: vi.fn(async () => ({ sessionId: 'session-1' })),
    forcedSessionId: undefined,
    gatewayUrl: 'https://gateway.test',
    generateImageForSession: vi.fn(async () => {
      throw new Error('本用例不应触达图片生成');
    }),
    hasConfiguredImageModel: false,
    imageGenerationMode: false,
    imageModelLabel: 'image-model',
    matchedClientCommand: null,
    matchedServerCommand: compactCommand,
    openBrowserPreview: vi.fn(),
    overrideText: '/compact',
    queuedComposerScope: null,
    queuedMessageId: undefined,
    requestOriginSessionId: 'session-1',
    requestSessionListRefresh: vi.fn(),
    selectedImageEditReferenceArtifact: null,
    setInput: vi.fn(),
    setLatestGeneratedImageResult: vi.fn(),
    setMessages: vi.fn(),
    setRightOpen: vi.fn(),
    setRightPanelState: vi.fn(),
    setRightTab: vi.fn(),
    setSessionReloadNonce: vi.fn(),
    setStreamError: vi.fn(),
    text: '/compact',
    token: 'token-1',
    ...overrides,
  };
}

beforeEach(() => {
  executeServerCommandMock.mockClear();
  cleanupConsumedQueuedMessageMock.mockClear();
});

describe('runPreStreamCommand · server 命令的会话归属', () => {
  it('输入框回车跑 /compact 时把会话归属判定交给 executeServerCommand', async () => {
    const ctx = createContext();

    await expect(runPreStreamCommand(ctx)).resolves.toBe(true);

    expect(executeServerCommandMock).toHaveBeenCalledTimes(1);
    const params = executeServerCommandMock.mock.calls[0]?.[0];
    if (!params) throw new Error('executeServerCommand 未被调用');
    expect(params.currentSessionId).toBe('session-1');
    expect(params.command.id).toBe('slash-compact');
  });

  it('归属判定必须读 ref 的当前值（切走后立刻返回 false，不得是闭包快照）', async () => {
    const ctx = createContext();

    await runPreStreamCommand(ctx);

    const params = executeServerCommandMock.mock.calls[0]?.[0];
    if (!params) throw new Error('executeServerCommand 未被调用');

    // 命令在途：仍是发起会话。
    expect(params.isSessionActive('session-1')).toBe(true);

    // 用户切到 session-2：同一个判定必须立刻翻成 false，
    // 否则压缩响应回来时会把卡片写进切换后的会话。
    ctx.activeSessionRef.current = 'session-2';
    expect(params.isSessionActive('session-1')).toBe(false);
    expect(params.isSessionActive('session-2')).toBe(true);
  });
});
