// @vitest-environment jsdom
import React, { useRef, useState } from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttachmentItem } from '@openAwork/shared-ui';
import type {
  ComposerMenuState,
  WorkspaceFileMentionItem,
} from '../../conversation-runtime/messages/support.js';
import type { UnifiedComposerFeatures } from './UnifiedComposer.js';
import type { ComposerWorkspaceCatalog } from '../../../hooks/chat/useComposerWorkspaceCatalog.js';
import { useComposerInputHistoryStore } from '../../../stores/chat/composer-input-history.js';
import { useChatQueueStore } from '../../../stores/chat/chat-queue.js';
import { useUnifiedComposerState } from './use-unified-composer-state.js';
import { notifyQueuedMessageSendRejected } from '../../../utils/chat/composer-queue-events.js';
import { logger } from '../../../utils/log/logger.js';

let hydrationGate: { promise: Promise<void>; resolve: () => void } | null = null;
/**
 * 可控 reject 的队列水合闸门：置上后 `list` 会等到用例显式 reject。
 *
 * 用于制造「卸载之后才 reject」的时序——生产里 fetch 在组件卸载 / 测试结束后才失败，
 * 迟到的 catch 会把日志写进已关闭的 worker，导致 EnvironmentTeardownError。
 */
let queueListGate: { promise: Promise<void>; reject: (error: unknown) => void } | null = null;

vi.mock('../../../pages/chat-page/conversation/composer/queued-composer-file-store.js', () => ({
  restoreQueuedComposerFiles: async () => {
    if (hydrationGate) await hydrationGate.promise;
    return { files: [], restored: false };
  },
  persistQueuedComposerFiles: async () => false,
  deleteQueuedComposerFiles: async () => undefined,
}));

interface FakeQueueItem {
  attachmentItems: unknown[];
  enqueuedAt: number;
  id: string;
  requiresAttachmentRebind: boolean;
  text: string;
}

/** 附件跨端副本的假网关：上传返回递进的 artifactId，下载按预置内容还原。 */
const { fakeArtifacts } = vi.hoisted(() => ({
  fakeArtifacts: {
    downloadContentByArtifactId: new Map<string, string>(),
    downloadCalls: [] as string[],
    removeCalls: [] as string[],
    uploadCalls: [] as Array<{ artifactId: string; name: string }>,
    uploadCount: 0,
  },
}));

/**
 * 假网关队列。
 *
 * 待发队列的真相源已从 localStorage 迁到网关，测试因此必须断言「网关里有什么」，
 * 而不是「浏览器快照里有什么」。用 `vi.hoisted` 提前实例化，保证 mock 工厂执行时
 * 该对象已可用（`vi.mock` 会被提升到 import 之前）。
 */
const { fakeInputHistory, fakeQueue } = vi.hoisted(() => ({
  /**
   * 假网关输入历史。语义与服务端对齐：旧 → 新、相邻去重、最多 50 条。
   * 记录 append 调用供「pending 历史迁移后必须落库」断言使用。
   */
  fakeInputHistory: {
    appendCalls: [] as Array<{ entries: string[]; sessionId: string }>,
    entriesBySession: new Map<string, string[]>(),
  },
  fakeQueue: {
    messageMaxChars: 32768,
    /** 置 true 后 enqueue 一律失败，用于验证「入队落库失败」的回滚路径。 */
    enqueueShouldFail: false,
    enqueueCalls: [] as Array<{ itemId: string; sessionId: string }>,
    /** 置 true 后 claim 一律返回 false，模拟「另一端正在处理」。 */
    claimHeldByOther: false,
    claimAttempts: 0,
    claimCalls: [] as Array<{ clientId: string; itemId: string; sessionId: string }>,
    itemsBySession: new Map<string, FakeQueueItem[]>(),
    listCalls: 0,
    /** claim 抛错，用于验证「没问成」时条目必须保留而不是消失。 */
    claimShouldThrow: false,
    releaseCalls: [] as Array<{ clientId: string; itemId: string; sessionId: string }>,
    removeCalls: [] as Array<{ itemId: string; sessionId: string }>,
    /** 附件引用回填（PATCH）的调用记录。 */
    updateAttachmentsCalls: [] as Array<{ itemId: string; sessionId: string }>,
    /** 置 true 后 claim 返回 session_running:模拟「会话仍被单飞锁占用」。 */
    claimSessionRunning: false,
    /** 顺序调整（PATCH /order）的调用记录，断言「下发的是整队顺序」。 */
    reorderCalls: [] as Array<{ itemIds: string[]; sessionId: string }>,
    /** 置 true 后 reorder 抛错，用于验证本地顺序必须回滚。 */
    reorderShouldFail: false,
    /** 置 true 后 reorder 返回 null（网关 409：客户端快照已过期）。 */
    reorderStale: false,
  },
}));

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createMessageLimitsClient: () => ({
      read: async () => ({
        maxChars: fakeQueue.messageMaxChars,
        minChars: 1024,
        hardMaxChars: 200000,
        defaultMaxChars: 32768,
        canEdit: false,
      }),
    }),
    createComposerInputHistoryClient: () => ({
      append: async (_token: string, sessionId: string, entries: readonly string[]) => {
        fakeInputHistory.appendCalls.push({ entries: [...entries], sessionId });
        let current = fakeInputHistory.entriesBySession.get(sessionId) ?? [];
        for (const text of entries) {
          if (current.at(-1) === text) {
            continue;
          }
          current = [...current, text].slice(-50);
        }
        fakeInputHistory.entriesBySession.set(sessionId, current);
        return [...current];
      },
      list: async (_token: string, sessionId: string) => {
        return [...(fakeInputHistory.entriesBySession.get(sessionId) ?? [])];
      },
    }),
    createArtifactsClient: () => ({
      downloadFromSession: async (_token: string, _sessionId: string, artifactId: string) => {
        fakeArtifacts.downloadCalls.push(artifactId);
        const content = fakeArtifacts.downloadContentByArtifactId.get(artifactId);
        if (!content) {
          throw new Error('产物不存在');
        }
        return new Blob([content]);
      },
      removeFromSession: async (_token: string, _sessionId: string, artifactId: string) => {
        fakeArtifacts.removeCalls.push(artifactId);
        return true;
      },
      uploadToSession: async (_token: string, _sessionId: string, input: { name: string }) => {
        fakeArtifacts.uploadCount += 1;
        const artifactId = `artifact-${fakeArtifacts.uploadCount}`;
        fakeArtifacts.uploadCalls.push({ artifactId, name: input.name });
        return { artifact: { id: artifactId } };
      },
    }),
    createComposerQueueClient: () => ({
      claim: async (
        _token: string,
        sessionId: string,
        itemId: string,
        input: { clientId: string },
      ) => {
        // 无论成败都计数：抛错路径进不了 claimCalls，缺了它就分不清
        // 「条目被移除」和「claim 被反复重试」。
        fakeQueue.claimAttempts += 1;
        if (fakeQueue.claimShouldThrow) {
          throw new Error('网关不可达');
        }
        fakeQueue.claimCalls.push({ clientId: input.clientId, itemId, sessionId });
        if (fakeQueue.claimSessionRunning) {
          return { claimed: false, reason: 'session_running' as const };
        }
        if (fakeQueue.claimHeldByOther) {
          return { claimed: false, reason: 'held_by_other' as const };
        }
        return { claimed: true };
      },
      claimMany: async (
        _token: string,
        _sessionId: string,
        itemIds: readonly string[],
        input: { clientId: string },
      ) => {
        const results = [];
        for (const itemId of itemIds) {
          results.push(
            await (async () => {
              fakeQueue.claimAttempts += 1;
              if (fakeQueue.claimShouldThrow) {
                throw new Error('网关不可达');
              }
              fakeQueue.claimCalls.push({
                clientId: input.clientId,
                itemId,
                sessionId: _sessionId,
              });
              if (fakeQueue.claimSessionRunning) {
                return { claimed: false, itemId, reason: 'session_running' as const };
              }
              if (fakeQueue.claimHeldByOther) {
                return { claimed: false, itemId, reason: 'held_by_other' as const };
              }
              return { claimed: true, itemId };
            })(),
          );
        }
        return results;
      },
      clear: async () => 0,
      enqueue: async (
        _token: string,
        sessionId: string,
        input: {
          itemId: string;
          requiresAttachmentRebind: boolean;
          text: string;
        },
      ) => {
        if (fakeQueue.enqueueShouldFail) {
          throw new Error('网关不可用');
        }
        fakeQueue.enqueueCalls.push({ itemId: input.itemId, sessionId });
        const items = fakeQueue.itemsBySession.get(sessionId) ?? [];
        // 与网关一致：同一 itemId 重复入队幂等，不覆盖既有入队时间。
        const existing = items.find((item) => item.id === input.itemId);
        if (existing) {
          return { created: false, item: { ...existing } };
        }
        const item: FakeQueueItem = {
          attachmentItems: [],
          enqueuedAt: items.length + 1,
          id: input.itemId,
          requiresAttachmentRebind: input.requiresAttachmentRebind,
          text: input.text,
        };
        fakeQueue.itemsBySession.set(sessionId, [...items, item]);
        return { created: true, item: { ...item } };
      },
      list: async (_token: string, sessionId: string) => {
        fakeQueue.listCalls += 1;
        if (queueListGate) {
          await queueListGate.promise;
        }
        return (fakeQueue.itemsBySession.get(sessionId) ?? []).map((item) => ({ ...item }));
      },
      releaseClaim: async (_token: string, sessionId: string, itemId: string, clientId: string) => {
        fakeQueue.releaseCalls.push({ clientId, itemId, sessionId });
        return true;
      },
      reorder: async (_token: string, sessionId: string, itemIds: readonly string[]) => {
        fakeQueue.reorderCalls.push({ itemIds: [...itemIds], sessionId });
        if (fakeQueue.reorderShouldFail) {
          throw new Error('网关不可达');
        }
        if (fakeQueue.reorderStale) {
          return null;
        }
        const items = fakeQueue.itemsBySession.get(sessionId) ?? [];
        const byId = new Map(items.map((item) => [item.id, item]));
        // 与网关一致：按 id 顺序整体重排，名单外的条目不会凭空出现。
        const next = itemIds.flatMap((id) => {
          const item = byId.get(id);
          return item ? [item] : [];
        });
        fakeQueue.itemsBySession.set(sessionId, next);
        return next.map((item) => ({ ...item }));
      },
      remove: async (_token: string, sessionId: string, itemId: string) => {
        fakeQueue.removeCalls.push({ itemId, sessionId });
        const items = fakeQueue.itemsBySession.get(sessionId) ?? [];
        const next = items.filter((item) => item.id !== itemId);
        fakeQueue.itemsBySession.set(sessionId, next);
        return next.length !== items.length;
      },
      updateAttachments: async (
        _token: string,
        sessionId: string,
        itemId: string,
        input: { attachmentItems: unknown[]; requiresAttachmentRebind?: boolean },
      ) => {
        fakeQueue.updateAttachmentsCalls.push({ itemId, sessionId });
        const items = fakeQueue.itemsBySession.get(sessionId) ?? [];
        const existing = items.find((item) => item.id === itemId);
        if (!existing) {
          return null;
        }
        const updated: FakeQueueItem = {
          ...existing,
          attachmentItems: input.attachmentItems,
          requiresAttachmentRebind:
            input.requiresAttachmentRebind ?? existing.requiresAttachmentRebind,
        };
        fakeQueue.itemsBySession.set(
          sessionId,
          items.map((item) => (item.id === itemId ? updated : item)),
        );
        return { ...updated };
      },
    }),
  };
});

/** 预置网关侧队列，替代旧测试里对 localStorage 快照的 seeding。 */
function seedBackendQueue(sessionId: string, items: FakeQueueItem[]): void {
  fakeQueue.itemsBySession.set(
    sessionId,
    items.map((item) => ({ ...item })),
  );
}

function backendQueue(sessionId: string): FakeQueueItem[] {
  return fakeQueue.itemsBySession.get(sessionId) ?? [];
}

const TEST_FEATURES = {
  attachments: false,
  voice: false,
  modelPicker: false,
  modelSettings: false,
  webSearch: false,
  imageGen: false,
  promptOptimize: false,
  slashCommands: false,
  mentions: false,
  agentSwitch: false,
  queuedMessages: true,
  queuedMessageSteering: false,
  permissionMode: false,
} satisfies Required<UnifiedComposerFeatures>;

interface HarnessProps {
  readonly initialInput: string;
  readonly sessionId: string | null;
  readonly sessionBusyState?: 'running' | 'paused' | null;
  readonly streaming?: boolean;
  /** 参数可选：多数用例不关心 payload，但队列附件恢复用例需要断言 files。 */
  readonly onSubmit?: (payload?: { files?: File[]; text?: string }) => boolean | Promise<boolean>;
  readonly slashCommands?: boolean;
  readonly composerWorkspaceCatalog?: ComposerWorkspaceCatalog;
}

function createDeferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });

  return {
    promise,
    resolve: resolvePromise,
  };
}

/**
 * 等 reject 之后的微任务 / 宏任务链跑完。
 *
 * 断言「不再记录日志」时不能直接用 `waitFor`——条件一开始就成立会立刻通过，
 * 反而盖住「取消门缺失时迟到 catch 仍会写日志」的回归。必须给 reject 后的链路
 * 留出真实的执行窗口。
 */
async function flushRejection(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function UnifiedComposerStateHarness(props: HarnessProps) {
  const {
    initialInput,
    sessionId,
    sessionBusyState = null,
    streaming = false,
    onSubmit = async () => true,
    slashCommands = false,
    composerWorkspaceCatalog,
  } = props;
  const [input, setInput] = useState(initialInput);
  const [attachmentItems, setAttachmentItems] = useState<AttachmentItem[]>([]);
  const [workspaceFileItems, setWorkspaceFileItems] = useState<WorkspaceFileMentionItem[]>([]);
  const [composerMenu, setComposerMenu] = useState<ComposerMenuState>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const state = useUnifiedComposerState({
    sessionId,
    gatewayUrl: 'http://gateway.test',
    token: 'token-1',
    currentUserEmail: 'user@example.com',
    streaming,
    stoppingStream: false,
    canStopSession: false,
    stopCapability: 'none',
    sessionBusyState,
    providers: [],
    activeProviderId: 'openai',
    activeModelId: 'gpt-5-mini',
    dialogueMode: 'coding',
    manualAgentId: '',
    webSearchEnabled: false,
    thinkingEnabled: false,
    features: { ...TEST_FEATURES, slashCommands },
    ...(composerWorkspaceCatalog ? { composerWorkspaceCatalog } : {}),
    imageReferenceArtifacts: [],
    selectedImageReferenceArtifactId: null,
    onSubmit,
    onStop: () => undefined,
    stopActiveMessage: () => undefined,
    input,
    setInput,
    attachmentItems,
    setAttachmentItems,
    workspaceFileItems,
    setWorkspaceFileItems,
    composerMenu,
    setComposerMenu,
    textareaRef,
  });

  return (
    <div>
      <textarea
        aria-label="composer"
        ref={state.textareaRef}
        value={state.input}
        onChange={state.handleInputChange}
        onKeyDown={state.handleKeyDown}
      />
      <button type="button" onClick={() => void state.sendMessage()}>
        send
      </button>
      <button type="button" onClick={() => void state.enqueueComposerMessage()}>
        queue
      </button>
      <button
        type="button"
        onClick={() =>
          state.appendFiles([new File(['binary'], 'screenshot.png', { type: 'image/png' })])
        }
      >
        attach
      </button>
      <span data-testid="attachment-count">{state.attachmentItems.length}</span>
      {/* 队列条数探针：断言「条目是否还在」比匹配文本更稳，也不会被输入框残留干扰。 */}
      <span data-testid="queue-count">{state.queuedComposerPreviews.length}</span>
      {/* 顺序探针：断言「谁先发」只需要这一串 id。 */}
      <span data-testid="queue-order">
        {state.queuedComposerPreviews.map((preview) => preview.id).join(',')}
      </span>
      <span data-testid="queue-limit-paused">
        {String(state.queuedComposerPreviews[0]?.exceedsMessageLimit ?? false)}
      </span>
      <span data-testid="stream-error">{state.streamError ?? ''}</span>
      <button
        type="button"
        onClick={() => {
          const combined = '折叠的粘贴文本\n\n用户追加的输入';
          setInput(combined);
          void state.sendMessage(combined);
        }}
      >
        send-override
      </button>
      {state.queuedComposerPreviews.map((preview) => (
        <span key={preview.id}>
          {preview.title}
          <button
            type="button"
            onClick={() => state.removeQueuedComposerMessage(preview.id)}
          >{`remove:${preview.id}`}</button>
          <button
            type="button"
            onClick={() => state.moveQueuedMessage(preview.id, 'up')}
          >{`up:${preview.id}`}</button>
          <button
            type="button"
            onClick={() => state.moveQueuedMessage(preview.id, 'down')}
          >{`down:${preview.id}`}</button>
        </span>
      ))}
    </div>
  );
}

afterEach(() => {
  cleanup();
  hydrationGate = null;
  queueListGate = null;
  useComposerInputHistoryStore.setState((state) => ({ ...state, historyByScope: {} }));
  useChatQueueStore.setState({ queuesByScope: {} });
  fakeInputHistory.appendCalls.length = 0;
  fakeInputHistory.entriesBySession.clear();
  fakeQueue.itemsBySession.clear();
  fakeQueue.enqueueCalls.length = 0;
  fakeQueue.removeCalls.length = 0;
  fakeQueue.enqueueShouldFail = false;
  fakeQueue.claimCalls.length = 0;
  fakeQueue.claimAttempts = 0;
  fakeQueue.claimHeldByOther = false;
  fakeQueue.claimShouldThrow = false;
  fakeQueue.listCalls = 0;
  fakeQueue.releaseCalls.length = 0;
  fakeQueue.updateAttachmentsCalls.length = 0;
  fakeQueue.claimSessionRunning = false;
  fakeQueue.reorderCalls.length = 0;
  fakeQueue.reorderShouldFail = false;
  fakeQueue.reorderStale = false;
  fakeQueue.messageMaxChars = 32768;
  fakeArtifacts.downloadContentByArtifactId.clear();
  fakeArtifacts.downloadCalls.length = 0;
  fakeArtifacts.removeCalls.length = 0;
  fakeArtifacts.uploadCalls.length = 0;
  fakeArtifacts.uploadCount = 0;
  vi.restoreAllMocks();
});

it('超过 maxChars 但未超硬上限的文本仍可发送与排队（网关转文件索引）', async () => {
  const onSubmit = vi.fn(async (_payload?: { files?: File[]; text?: string }) => true);
  const text = '字'.repeat(32769);
  const view = render(
    <UnifiedComposerStateHarness initialInput={text} sessionId="limit-test" onSubmit={onSubmit} />,
  );
  fireEvent.click(view.getByText('send'));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  expect(onSubmit.mock.calls[0]?.[0]?.text).toBe(text);

  // 发送成功后草稿被清空，重新填入同一条超限文本走排队路径。
  fireEvent.change(view.getByLabelText('composer'), { target: { value: text } });
  fireEvent.click(view.getByText('queue'));
  await waitFor(() => expect(fakeQueue.enqueueCalls).toHaveLength(1));
});

it('超过硬上限的文本不能直接发送或排队，且保留完整草稿', async () => {
  const onSubmit = vi.fn(async () => true);
  const text = '字'.repeat(200001);
  const view = render(
    <UnifiedComposerStateHarness
      initialInput={text}
      sessionId="limit-test-hard"
      onSubmit={onSubmit}
    />,
  );
  fireEvent.click(view.getByText('send'));
  fireEvent.click(view.getByText('queue'));
  await flushRejection();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(fakeQueue.enqueueCalls).toHaveLength(0);
  expect((view.getByLabelText('composer') as HTMLTextAreaElement).value).toBe(text);
});

it('发送时把输入框里的技能 token 展开为原模型指令，草稿仍保留 token 形态', async () => {
  const onSubmit = vi.fn(async (_payload?: { files?: File[]; text?: string }) => true);
  const view = render(
    <UnifiedComposerStateHarness
      initialInput="/git-master 帮我提交"
      sessionId="skill-expand"
      onSubmit={onSubmit}
      slashCommands
      composerWorkspaceCatalog={{
        agents: [],
        agentTools: [],
        mcpServers: [],
        installedSkills: [{ id: 'skill-git', label: 'git-master', description: 'git 工作流' }],
      }}
    />,
  );

  fireEvent.click(view.getByText('send'));

  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  expect(onSubmit).toHaveBeenCalledWith(
    expect.objectContaining({ text: '使用技能「git-master」：帮我提交' }),
  );
});

describe('useUnifiedComposerState', () => {
  it('降低 maxChars 不再暂停队列：超限输入由网关落库转文件索引', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput={'字'.repeat(2048)}
        sessionId="limit-queue"
        streaming
        onSubmit={onSubmit}
      />,
    );
    fireEvent.click(view.getByText('queue'));
    await waitFor(() => expect(view.getByTestId('queue-count').textContent).toBe('1'));
    fakeQueue.messageMaxChars = 1024;
    fireEvent(window, new Event('openawork:message-limits-saved'));
    await waitFor(() => expect(view.getByTestId('queue-limit-paused').textContent).toBe('false'));
    view.rerender(
      <UnifiedComposerStateHarness initialInput="" sessionId="limit-queue" onSubmit={onSubmit} />,
    );
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(fakeQueue.claimCalls).toHaveLength(1);
    await waitFor(() => expect(view.getByTestId('queue-count').textContent).toBe('0'));
    expect(view.getByTestId('queue-limit-paused').textContent).toBe('false');
  });
  const SCOPE_A = 'user@example.com:session-1';
  const SCOPE_B = 'user@example.com:session-2';

  function getComposer(view: ReturnType<typeof render>) {
    const composer = view.getByLabelText('composer');
    if (!(composer instanceof HTMLTextAreaElement)) {
      throw new TypeError('Expected composer textarea.');
    }
    return composer;
  }

  it('会把 pending scope 的首条输入迁移到真实 session scope', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness initialInput="首条输入" sessionId={null} onSubmit={onSubmit} />,
    );

    fireEvent.click(view.getByText('send'));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(getComposer(view).value).toBe('');
    });

    view.rerender(
      <UnifiedComposerStateHarness initialInput="" sessionId="session-1" onSubmit={onSubmit} />,
    );

    fireEvent.keyDown(getComposer(view), { key: 'ArrowUp' });
    expect(getComposer(view).value).toBe('首条输入');
  });

  it('pending 历史迁移到真实会话后会写入网关，刷新后仍可调出', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="需要跨刷新保留"
        sessionId={null}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('send'));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    view.rerender(
      <UnifiedComposerStateHarness initialInput="" sessionId="session-1" onSubmit={onSubmit} />,
    );

    await waitFor(() => {
      expect(fakeInputHistory.entriesBySession.get('session-1')).toEqual(['需要跨刷新保留']);
    });
    expect(fakeInputHistory.appendCalls).toEqual([
      { entries: ['需要跨刷新保留'], sessionId: 'session-1' },
    ]);
  });

  it('进入会话时从网关水合输入历史', async () => {
    fakeInputHistory.entriesBySession.set('session-1', ['历史一', '历史二']);
    const view = render(<UnifiedComposerStateHarness initialInput="" sessionId="session-1" />);

    const sessionScope = 'http://gateway.test::user@example.com::session:session-1';
    await waitFor(() => {
      expect(useComposerInputHistoryStore.getState().historyByScope[sessionScope]).toEqual([
        '历史一',
        '历史二',
      ]);
    });

    fireEvent.keyDown(getComposer(view), { key: 'ArrowUp' });
    expect(getComposer(view).value).toBe('历史二');
  });

  it('session 在提交完成前切换时也会把 pending 历史迁移到真实 session scope', async () => {
    const deferredSubmit = createDeferred<boolean>();
    const onSubmit = vi.fn(() => deferredSubmit.promise);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="竞态首条输入"
        sessionId={null}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('send'));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    view.rerender(
      <UnifiedComposerStateHarness initialInput="" sessionId="session-1" onSubmit={onSubmit} />,
    );

    deferredSubmit.resolve(true);

    const sessionScope = 'http://gateway.test::user@example.com::session:session-1';
    await waitFor(() => {
      expect(useComposerInputHistoryStore.getState().historyByScope[sessionScope]).toEqual([
        '竞态首条输入',
      ]);
    });

    fireEvent.keyDown(getComposer(view), { key: 'ArrowUp' });
    expect(getComposer(view).value).toBe('竞态首条输入');
  });

  it('提交成功但期间用户改了新草稿时，不会清掉新的输入', async () => {
    const deferredSubmit = createDeferred<boolean>();
    const onSubmit = vi.fn(() => deferredSubmit.promise);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="原始待发文本"
        sessionId="session-1"
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('send'));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    fireEvent.change(getComposer(view), { target: { value: '新的草稿' } });
    deferredSubmit.resolve(true);

    await waitFor(() => {
      expect(getComposer(view).value).toBe('新的草稿');
    });

    const sessionScope = 'http://gateway.test::user@example.com::session:session-1';
    expect(useComposerInputHistoryStore.getState().historyByScope[sessionScope]).toEqual([
      '原始待发文本',
    ]);
  });

  it('提交成功但用户把新草稿改回原文时，仍不会误清空新的输入', async () => {
    const deferredSubmit = createDeferred<boolean>();
    const onSubmit = vi.fn(() => deferredSubmit.promise);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="会重复的文本"
        sessionId="session-1"
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('send'));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    fireEvent.change(getComposer(view), { target: { value: '会重复的文本-编辑中' } });
    fireEvent.change(getComposer(view), { target: { value: '会重复的文本' } });
    deferredSubmit.resolve(true);

    await waitFor(() => {
      expect(getComposer(view).value).toBe('会重复的文本');
    });

    const sessionScope = 'http://gateway.test::user@example.com::session:session-1';
    expect(useComposerInputHistoryStore.getState().historyByScope[sessionScope]).toEqual([
      '会重复的文本',
    ]);
  });

  it('queued composer 入口也会写入输入历史', async () => {
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="需要排队的消息"
        sessionId="session-1"
        sessionBusyState="running"
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(getComposer(view).value).toBe('');
    });

    fireEvent.keyDown(getComposer(view), { key: 'ArrowUp' });
    expect(getComposer(view).value).toBe('需要排队的消息');
  });

  it('折叠粘贴合并后的文本会直接作为提交内容，且不因草稿写回而漏掉清空', async () => {
    const deferredSubmit = createDeferred<boolean>();
    const onSubmit = vi.fn(() => deferredSubmit.promise);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="用户追加的输入"
        sessionId="session-1"
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('send-override'));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ text: '折叠的粘贴文本\n\n用户追加的输入' }),
    );
    // 发送前的写回会让草稿修订号变化，此时输入框里仍是完整文本
    expect(getComposer(view).value).toBe('折叠的粘贴文本\n\n用户追加的输入');

    deferredSubmit.resolve(true);

    await waitFor(() => {
      expect(getComposer(view).value).toBe('');
    });
  });

  it('上层明确返回 false 时会保留输入且不会把输入写入历史', async () => {
    const onSubmit = vi.fn(async () => false);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="不会写入历史"
        sessionId="session-1"
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('send'));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(getComposer(view).value).toBe('不会写入历史');
    });

    fireEvent.change(getComposer(view), { target: { value: '' } });
    fireEvent.keyDown(getComposer(view), { key: 'ArrowUp' });
    expect(getComposer(view).value).toBe('');
  });

  it('会话 A 流式中入队后切到空闲会话 B，不会把队列消息发送到 B', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="追加到 A 的消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // 切到空闲的 B：旧会话队列不得被 flush 到 B
    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-2"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );

    await waitFor(() => {
      expect(backendQueue('session-2')).toHaveLength(0);
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('从 A 切到已有队列的 B 时，不会用 A 的陈旧队列覆盖 B', async () => {
    seedBackendQueue('session-2', [
      {
        attachmentItems: [],
        enqueuedAt: 1,
        id: 'persisted-b',
        requiresAttachmentRebind: false,
        text: 'B 原有的排队消息',
      },
    ]);

    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="A 的排队消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });

    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-2"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );

    // B 空闲，flush 只应发送 B 自己的队列消息（A 的陈旧队列不得被发送）
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ text: 'B 原有的排队消息' }));
    // A 的条目仍留在 A 名下，不会被 B 的 flush 带走。
    expect(backendQueue('session-1').map((item) => item.id)).toHaveLength(1);
  });

  it('切到已有队列的 B 后，在水合完成前入队的新消息不会被水合结果覆盖', async () => {
    seedBackendQueue('session-2', [
      {
        attachmentItems: [],
        enqueuedAt: 1,
        id: 'persisted-b1',
        requiresAttachmentRebind: false,
        text: 'B 原有 1',
      },
      {
        attachmentItems: [],
        enqueuedAt: 2,
        id: 'persisted-b2',
        requiresAttachmentRebind: false,
        text: 'B 原有 2',
      },
    ]);

    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="A 的排队消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });

    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-2"
        streaming
        onSubmit={onSubmit}
      />,
    );

    // hydration 尚未完成，立即入队新消息
    fireEvent.change(getComposer(view), { target: { value: 'B 新入队消息' } });
    fireEvent.click(view.getByText('queue'));

    await waitFor(() => {
      expect(backendQueue('session-2').map((item) => item.text)).toEqual([
        'B 原有 1',
        'B 原有 2',
        'B 新入队消息',
      ]);
    });
    expect(backendQueue('session-1').map((item) => item.text)).toEqual(['A 的排队消息']);
  });

  it('网关已消费队列（服务端清空）后重新水合会清掉本地残留的待发条目', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="已被网关自动发出的消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(view.getByTestId('queue-count').textContent).toBe('1');
    });
    fireEvent.change(getComposer(view), { target: { value: '第二条排队消息' } });
    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(view.getByTestId('queue-count').textContent).toBe('2');
    });

    // 模拟网关 auto-run 把队列消费掉（出队 + 起新一轮）：服务端队列已经空了，
    // 客户端收到 composer_queue.changed 后会重读全量。这里走 409 重排触发的
    // 同一条「重新水合」路径（同样会 bump queueResyncNonce 重跑水合 effect）。
    fakeQueue.itemsBySession.set('session-1', []);
    fakeQueue.reorderStale = true;
    const upButtons = view.getAllByText(/^up:/);
    fireEvent.click(upButtons[1] as HTMLElement);

    // 关键断言：本地残留必须被服务端空队列清掉，而不是被当成「水合期间新追加」
    // 保留下来——否则界面会一直挂着「待发」气泡，而消息其实早已发出。
    await waitFor(() => {
      expect(view.getByTestId('queue-count').textContent).toBe('0');
    });
    expect(backendQueue('session-1')).toHaveLength(0);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('网关不可达导致水合失败时，不会清掉内存里的待发条目', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="离线保留的消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(view.getByTestId('queue-count').textContent).toBe('1');
    });
    fireEvent.change(getComposer(view), { target: { value: '第二条离线消息' } });
    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(view.getByTestId('queue-count').textContent).toBe('2');
    });

    // 网关不可达：list 抛错 → hydrate 返回 null。没拿到服务端权威结果时必须保留
    // 内存里的队列，不能按「服务端已清空」把它们清掉。
    const listCallsBefore = fakeQueue.listCalls;
    let rejectList!: (error: unknown) => void;
    queueListGate = {
      promise: new Promise<void>((_resolve, reject) => {
        rejectList = reject;
      }),
      reject: (error: unknown) => rejectList(error),
    };
    fakeQueue.reorderStale = true;
    const upButtons = view.getAllByText(/^up:/);
    fireEvent.click(upButtons[1] as HTMLElement);
    await waitFor(() => {
      expect(fakeQueue.listCalls).toBeGreaterThan(listCallsBefore);
    });
    rejectList(new Error('网关不可达'));
    await flushRejection();

    expect(view.getByTestId('queue-count').textContent).toBe('2');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('入队落库失败时，文本与附件一起退回输入框', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="带附件的排队消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('attach'));
    await waitFor(() => {
      expect(view.getByTestId('attachment-count').textContent).toBe('1');
    });

    fakeQueue.enqueueShouldFail = true;
    fireEvent.click(view.getByText('queue'));

    // 文本必须回到输入框：clearComposerDraft 在入队时已清空过，不回滚就是静默丢失。
    await waitFor(() => {
      expect(getComposer(view).value).toBe('带附件的排队消息');
    });
    // 附件同样要回来——只还文本等于连带把文件丢了，比丢文本更严重。
    await waitFor(() => {
      expect(view.getByTestId('attachment-count').textContent).toBe('1');
    });
    // 队列不留残影，服务端也不该有这条记录。
    expect(backendQueue('session-1')).toHaveLength(0);
    expect(view.getByTestId('stream-error').textContent).toContain('退回输入框');
    // 流式中不得被自动 flush 出去。
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('入队落库失败时，纯文本消息也会退回并给出提示', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="纯文本排队"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fakeQueue.enqueueShouldFail = true;
    fireEvent.click(view.getByText('queue'));

    await waitFor(() => {
      expect(getComposer(view).value).toBe('纯文本排队');
    });
    expect(backendQueue('session-1')).toHaveLength(0);
    expect(fakeQueue.enqueueCalls).toHaveLength(0);
  });

  it('发送权被另一端持有时，本端不发送且丢弃本地副本', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="另一端正在发的消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });

    // 切到空闲触发 flush，但服务端报告该条目已被另一端持有
    fakeQueue.claimHeldByOther = true;
    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-1"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );

    await waitFor(() => {
      expect(fakeQueue.claimCalls).toHaveLength(1);
    });
    // 核心断言：绝不重复发送同一条。
    expect(onSubmit).not.toHaveBeenCalled();
    // 本地副本作废，避免下一轮又去 claim 同一条形成死循环。
    await waitFor(() => {
      expect(view.queryByText('另一端正在发的消息')).toBeNull();
    });
    // 服务端记录仍在——由持有权的那一端负责发出并删除。
    expect(backendQueue('session-1')).toHaveLength(1);
  });

  it('发送权没问成时，保留本地条目而不是让它消失', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="网关暂时不可达"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });
    expect(view.getByTestId('queue-count').textContent).toBe('1');

    fakeQueue.claimShouldThrow = true;
    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-1"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );

    await waitFor(() => {
      expect(fakeQueue.claimAttempts).toBe(1);
    });
    expect(onSubmit).not.toHaveBeenCalled();
    // 与「他人持有」相反：所有权未知时必须保留条目，否则消息会静默消失。
    expect(view.getByTestId('queue-count').textContent).toBe('1');

    // 网关恢复后应能自动补发，无需用户重新操作。
    fakeQueue.claimShouldThrow = false;
    await waitFor(
      () => {
        expect(onSubmit).toHaveBeenCalledTimes(1);
      },
      { timeout: 5_000 },
    );
  });

  it('发送失败时交还发送权并回填队首', async () => {
    // 第一次失败、第二次成功：模拟真实的一次抖动。
    // 这里刻意不让 onSubmit 永远返回 false——那会暴露 flush 的紧密重试问题，
    // 属于既有缺陷、不在本次改动范围，测试不去固化那种行为。
    const onSubmit = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="发不出去的消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });

    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-1"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );

    // 第一次失败后回填，并等 flush 退避定时器（首个失败 2s）兑现后自动重试，第二次成功——
    // 两跳之间没有可稳定观察的中间态，因此只断言最终结果：交还过发送权、共发送两次、队列清空。
    await waitFor(() => {
      expect(fakeQueue.releaseCalls).toHaveLength(1);
    });
    // 重试发生在退避之后，waitFor 默认 1s 超时不够，必须显式放宽。
    await waitFor(
      () => {
        expect(onSubmit).toHaveBeenCalledTimes(2);
      },
      { timeout: 5_000 },
    );
    expect(view.getByTestId('queue-count').textContent).toBe('0');
  });

  it('flush 发送期间切走且 onSubmit 返回 false 时，消息回填到原会话而不是新会话', async () => {
    const deferredSend = createDeferred<boolean>();
    const onSubmit = vi.fn(() => deferredSend.promise);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="会被回填的消息"
        sessionId="session-1"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    // flush 条件满足（非流式），onSubmit 挂起
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    // 切到 B 后再让发送失败
    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-2"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );
    deferredSend.resolve(false);

    await waitFor(() => {
      expect(
        useChatQueueStore.getState().queuesByScope[SCOPE_A]?.map((item) => item.text),
      ).toContain('会被回填的消息');
    });
    expect(useChatQueueStore.getState().queuesByScope[SCOPE_B]).toBeUndefined();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('A 的在途 flush 结算后，不会清掉 B 的在途 flush 标记', async () => {
    const deferredA = createDeferred<boolean>();
    const onSubmit = vi.fn((payload: { text: string }) =>
      payload.text === 'A 在途消息' ? deferredA.promise : Promise.resolve(true),
    );

    const view = render(
      <UnifiedComposerStateHarness
        initialInput="A 在途消息"
        sessionId="session-1"
        streaming={false}
        onSubmit={onSubmit as unknown as () => boolean | Promise<boolean>}
      />,
    );

    // A 队列 flush 启动，onSubmit 挂起
    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    // 切到 B，B 立即 flush 自己的队列
    seedBackendQueue('session-2', [
      {
        attachmentItems: [],
        enqueuedAt: 1,
        id: 'b-inflight',
        requiresAttachmentRebind: false,
        text: 'B 在途消息',
      },
    ]);
    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-2"
        streaming={false}
        onSubmit={onSubmit as unknown as () => boolean | Promise<boolean>}
      />,
    );
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(2);
    });

    // A 的挂起发送此刻才结算：不得干扰 B 的在途标记
    deferredA.resolve(true);

    // 触发一次 B 的 flush 依赖变化（重新挂载同一 session 触发 re-render 不够，直接改 streaming）
    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-2"
        streaming
        onSubmit={onSubmit as unknown as () => boolean | Promise<boolean>}
      />,
    );
    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-2"
        streaming={false}
        onSubmit={onSubmit as unknown as () => boolean | Promise<boolean>}
      />,
    );

    await new Promise((resolve) => setTimeout(resolve, 30));
    // B 的每条消息只发送一次，未因 A 结算而被重复启动
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls.filter((call) => call[0]?.text === 'B 在途消息')).toHaveLength(1);
  });

  it('会话暂停（等待回答 / 审批）时，发送键改为入队而不是开新一轮', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="等回答之后再问"
        sessionId="session-1"
        sessionBusyState="paused"
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('send'));

    // `paused` 不是「空闲」：直接开跑会撞 SESSION_PENDING_INTERACTION，而且旧提问卡
    // 还挂在界面上——那正是「界面说在等你回答、助手却已经继续往下跑」。
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(view.getByTestId('queue-count').textContent).toBe('1');
  });

  it('会话暂停时待发队列不抢发，等交互消解后由网关 drain 接手', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="排队等回答"
        sessionId="session-1"
        sessionBusyState="paused"
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });

    // 暂停期间客户端不 claim、不发：交互消解后的消费由网关侧的 drain 完成
    // （回合收尾 / 答复路由），客户端抢发只会撞同一条待交互门禁。
    await flushRejection();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fakeQueue.claimCalls).toHaveLength(0);
  });

  it('会话仍在运行时,待发消息不发送——等网关宣告空闲再发', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="等会话空闲再发"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });

    // 本端以为空闲(streaming=false),但网关侧会话仍被单飞锁占用。这正是队列消息
    // 撞上「当前会话已有请求正在运行。」的现场:挂载快照未回、网关自己唤醒的 run、
    // 另一端的运行,本端统统看不见。
    fakeQueue.claimSessionRunning = true;
    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-1"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );

    // 网关在 claim 里直接拒绝(不发放租约):不发送,条目原样留着。
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fakeQueue.claimCalls).toHaveLength(1);
    expect(backendQueue('session-1')).toHaveLength(1);
    expect(view.getByTestId('queue-count').textContent).toBe('1');

    // 网关释放单飞锁后,退避定时器到点自动补发,不需要用户再操作。
    fakeQueue.claimSessionRunning = false;
    await waitFor(
      () => {
        expect(onSubmit).toHaveBeenCalledTimes(1);
      },
      { timeout: 5_000 },
    );
  });

  it('队列消息发送被单飞锁拒绝时,回流到队列并自动重试', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="被拒的消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('queue'));
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });
    const itemId = backendQueue('session-1')[0]?.id ?? '';

    view.rerender(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-1"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(view.getByTestId('queue-count').textContent).toBe('0');

    // 模拟网关把这次发送拒成 SESSION_ALREADY_RUNNING(run-send-message 会通知回流)。
    notifyQueuedMessageSendRejected({
      attachmentItems: [],
      files: [],
      itemId,
      sessionId: 'session-1',
      text: '被拒的消息',
    });

    // 回流:服务端记录用原 itemId 幂等重写,本地队列回填,条目不丢。
    await waitFor(() => {
      expect(view.getByTestId('queue-count').textContent).toBe('1');
    });
    await waitFor(() => {
      expect(backendQueue('session-1')).toHaveLength(1);
    });

    // 下一轮 flush 自动重试,不需要用户重新输入。
    await waitFor(
      () => {
        expect(onSubmit).toHaveBeenCalledTimes(2);
      },
      { timeout: 5_000 },
    );
    expect(view.getByTestId('queue-count').textContent).toBe('0');
  });

  it('入队后附件副本在后台自动上传并回填条目', async () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <UnifiedComposerStateHarness
        initialInput="带附件的跨端消息"
        sessionId="session-1"
        streaming
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(view.getByText('attach'));
    await waitFor(() => {
      expect(view.getByTestId('attachment-count').textContent).toBe('1');
    });
    fireEvent.click(view.getByText('queue'));

    // 入队响应不等上传：条目先落库，副本在后台补传后经 PATCH 回填 artifactId。
    await waitFor(() => {
      expect(fakeArtifacts.uploadCalls).toHaveLength(1);
    });
    await waitFor(() => {
      expect(fakeQueue.updateAttachmentsCalls).toHaveLength(1);
    });
    const [item] = backendQueue('session-1');
    expect(item?.attachmentItems).toMatchObject([
      { artifactId: 'artifact-1', name: 'screenshot.png' },
    ]);
    // 副本就绪后「需重新选择附件」不再成立（本地 IndexedDB 写失败曾被标记）。
    expect(item?.requiresAttachmentRebind).toBe(false);
    // 流式中不得被自动 flush 出去。
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('换端水合时本地无 Blob，凭 artifactId 从网关拉回附件并自动发送', async () => {
    seedBackendQueue('session-1', [
      {
        attachmentItems: [
          {
            artifactId: 'artifact-remote-1',
            id: 'att-remote-1',
            name: '远端图片.png',
            sizeBytes: 3,
            type: 'image',
          },
        ],
        enqueuedAt: 1,
        id: 'queued-cross-device',
        requiresAttachmentRebind: false,
        text: '跨端恢复的消息',
      },
    ]);
    fakeArtifacts.downloadContentByArtifactId.set('artifact-remote-1', '123');

    const onSubmit = vi.fn(async (_payload?: { files?: File[]; text?: string }) => true);
    render(
      <UnifiedComposerStateHarness
        initialInput=""
        sessionId="session-1"
        streaming={false}
        onSubmit={onSubmit}
      />,
    );

    await waitFor(() => {
      expect(fakeArtifacts.downloadCalls).toEqual(['artifact-remote-1']);
    });
    // 附件恢复成功 → 条目不再被「需重新选择附件」挡住，队列自动 flush 且带着文件。
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    const payload = onSubmit.mock.calls[0]?.[0];
    expect(payload?.text).toBe('跨端恢复的消息');
    expect(payload?.files?.map((file) => file.name)).toEqual(['远端图片.png']);
  });

  it('卸载后迟到的队列水合失败不再记录日志（避免 teardown 期间写 console）', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    let rejectList!: (error: unknown) => void;
    queueListGate = {
      promise: new Promise<void>((_resolve, reject) => {
        rejectList = reject;
      }),
      reject: (error: unknown) => rejectList(error),
    };

    const view = render(<UnifiedComposerStateHarness initialInput="草稿" sessionId="session-1" />);

    // 卸载（生产里是切走会话 / 测试结束），此时队列水合的 list 仍在飞行。
    view.unmount();
    // 请求在卸载之后才 reject。
    queueListGate.reject(new Error('网关不可达'));
    // 跑完 reject 之后的链路再断言，否则断言会在 catch 执行前通过（失去回归价值）。
    await flushRejection();

    const hydrationWarns = warnSpy.mock.calls.filter(
      (call) => call[0] === '待发队列水合失败，保留本地数据',
    );
    expect(hydrationWarns).toHaveLength(0);
  });

  it('未卸载时的队列水合失败仍会记录日志（证明取消门没有吞掉有效日志）', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    let rejectList!: (error: unknown) => void;
    queueListGate = {
      promise: new Promise<void>((_resolve, reject) => {
        rejectList = reject;
      }),
      reject: (error: unknown) => rejectList(error),
    };

    render(<UnifiedComposerStateHarness initialInput="草稿" sessionId="session-1" />);

    // 组件仍在挂载状态，请求失败必须留下可诊断的日志。
    queueListGate.reject(new Error('网关不可达'));
    await flushRejection();

    const hydrationWarns = warnSpy.mock.calls.filter(
      (call) => call[0] === '待发队列水合失败，保留本地数据',
    );
    expect(hydrationWarns).toHaveLength(1);
  });
});

describe('待发队列的顺序调整', () => {
  const SESSION_ID = 'reorder-session';

  function seedThree(): void {
    seedBackendQueue(SESSION_ID, [
      { attachmentItems: [], enqueuedAt: 1, id: 'a', requiresAttachmentRebind: false, text: 'A' },
      { attachmentItems: [], enqueuedAt: 2, id: 'b', requiresAttachmentRebind: false, text: 'B' },
      { attachmentItems: [], enqueuedAt: 3, id: 'c', requiresAttachmentRebind: false, text: 'C' },
    ]);
  }

  /**
   * 会话保持 streaming：否则 flush effect 会把队首真的发出去，
   * 队列在断言前就被消费光了。
   */
  async function renderQueue(): Promise<ReturnType<typeof render>> {
    seedThree();
    const view = render(
      <UnifiedComposerStateHarness initialInput="" sessionId={SESSION_ID} streaming />,
    );
    await waitFor(() => {
      expect(view.getByTestId('queue-order').textContent).toBe('a,b,c');
    });
    return view;
  }

  function order(view: ReturnType<typeof render>): string | null {
    return view.getByTestId('queue-order').textContent;
  }

  it('上移 / 下移把整队顺序同步给网关', async () => {
    const view = await renderQueue();

    fireEvent.click(view.getByText('up:b'));
    await waitFor(() => {
      expect(order(view)).toBe('b,a,c');
    });
    // 下发的是整队顺序（不是「把 b 移到第 1 位」），网关据此做同集校验 + 全量赋值。
    expect(fakeQueue.reorderCalls.at(-1)?.itemIds).toEqual(['b', 'a', 'c']);
    expect(fakeQueue.reorderCalls.at(-1)?.sessionId).toBe(SESSION_ID);
    // 网关侧也真的换了顺序：另一端与自动续跑读到的就是它。
    expect(backendQueue(SESSION_ID).map((item) => item.id)).toEqual(['b', 'a', 'c']);

    fireEvent.click(view.getByText('down:b'));
    await waitFor(() => {
      expect(order(view)).toBe('a,b,c');
    });
    expect(fakeQueue.reorderCalls.at(-1)?.itemIds).toEqual(['a', 'b', 'c']);
  });

  it('队首上移 / 队尾下移不发请求（本地也不抖动）', async () => {
    const view = await renderQueue();

    fireEvent.click(view.getByText('up:a'));
    fireEvent.click(view.getByText('down:c'));
    await flushRejection();

    expect(fakeQueue.reorderCalls).toHaveLength(0);
    expect(order(view)).toBe('a,b,c');
  });

  it('网关写入失败时回滚本地顺序并提示', async () => {
    const view = await renderQueue();
    fakeQueue.reorderShouldFail = true;

    fireEvent.click(view.getByText('up:c'));

    await waitFor(() => {
      expect(view.getByTestId('stream-error').textContent).toContain('队列顺序没能同步到网关');
    });
    // 回滚：留着错位的顺序会让用户以为「点了没生效」，而下一次「上移」又会把
    // 这份错位顺序整队下发给网关。
    expect(order(view)).toBe('a,b,c');
    expect(backendQueue(SESSION_ID).map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('409（本地快照过期）触发重新水合，用服务端顺序覆盖', async () => {
    const view = await renderQueue();
    const listCallsBefore = fakeQueue.listCalls;
    fakeQueue.reorderStale = true;

    fireEvent.click(view.getByText('up:c'));

    await waitFor(() => {
      expect(fakeQueue.listCalls).toBeGreaterThan(listCallsBefore);
    });
    // 服务端顺序未变（这次调整没生效），本地必须收敛回去而不是停在乐观结果上。
    await waitFor(() => {
      expect(order(view)).toBe('a,b,c');
    });
    expect(view.getByTestId('stream-error').textContent).toBe('');
  });
});
