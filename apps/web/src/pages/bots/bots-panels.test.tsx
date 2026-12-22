// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBotsClient,
  type BotGroupView,
  type BotRequestView,
  type BotView,
} from '@openAwork/web-client';
import { BotGroupsPanel } from './BotGroupsPanel.js';
import { BotMemoryPanel } from './BotMemoryPanel.js';
import { BotRequestsPanel } from './BotRequestsPanel.js';

const dialogMocks = vi.hoisted(() => ({
  confirmAction: vi.fn(),
  promptAction: vi.fn(),
}));

vi.mock('@openAwork/shared-ui', () => ({
  confirmAction: dialogMocks.confirmAction,
  promptAction: dialogMocks.promptAction,
}));

const originalFetch = globalThis.fetch;
const BASE_URL = 'http://gateway.test';

function makeResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

function stubFetch(responder: (url: string, init?: RequestInit) => Response) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, ...(init ? { init } : {}) });
    return Promise.resolve(responder(url, init));
  }) as typeof fetch;
  return requests;
}

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-a',
    ownerUserId: 'u-1',
    name: '值班助手',
    avatar: null,
    purpose: '巡检',
    persona: '',
    memory: '当前记忆',
    agentId: null,
    providerId: null,
    workspaceRoot: null,
    status: 'active',
    createdAt: '2026-12-21 00:00:00',
    updatedAt: '2026-12-21 00:00:00',
    ...overrides,
  };
}

function makeRequest(overrides: Partial<BotRequestView> = {}): BotRequestView {
  return {
    id: 'req-1',
    ownerUserId: 'u-1',
    fromBotId: 'bot-b',
    toBotId: 'bot-a',
    fromBotName: 'Ops',
    toBotName: '值班助手',
    kind: 'question',
    subject: '需要协助',
    body: '请协助排查',
    chainDepth: 1,
    parentRequestId: null,
    dedupeKey: 'dedupe-1',
    status: 'pending',
    answer: null,
    answerSessionId: null,
    fromSessionId: null,
    createdAt: '2026-12-21 00:00:00',
    answeredAt: null,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<BotGroupView> = {}): BotGroupView {
  return {
    id: 'group-1',
    ownerUserId: 'u-1',
    name: '值班室',
    avatar: null,
    sessionId: 'session-group-1',
    revision: 1,
    createdAt: '2026-12-21 00:00:00',
    updatedAt: '2026-12-21 00:00:00',
    members: [
      {
        groupId: 'group-1',
        botId: 'bot-a',
        botName: '值班助手',
        botAvatar: null,
        botStatus: 'active',
        joinedAt: '2026-12-21 00:00:00',
      },
    ],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  dialogMocks.confirmAction.mockReset();
  dialogMocks.promptAction.mockReset();
  vi.restoreAllMocks();
});

describe('BotsPage 面板', () => {
  it('BotRequestsPanel 展示列表、创建请求并回复待处理请求', async () => {
    const request = makeRequest();
    const requests = stubFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/bots/bot-a/requests?') && method === 'GET') {
        return makeResponse({ ok: true, requests: [request] });
      }
      if (url.endsWith('/bots/bot-a/requests') && method === 'POST') {
        return makeResponse(
          { ok: true, request: { ...request, id: 'req-2' }, duplicate: false },
          201,
        );
      }
      if (url.endsWith('/requests/req-1/reply') && method === 'POST') {
        return makeResponse({
          ok: true,
          request: { ...request, status: 'answered', answer: '已处理' },
          alreadyAnswered: false,
        });
      }
      return makeResponse({ ok: true });
    });
    const onError = vi.fn();
    render(
      <BotRequestsPanel
        token="token-1"
        client={createBotsClient(BASE_URL)}
        botId="bot-a"
        bots={[makeBot(), makeBot({ id: 'bot-b', name: 'Ops' })]}
        onError={onError}
      />,
    );

    await waitFor(() => expect(screen.getByText('请协助排查')).toBeTruthy());
    expect(screen.getByText('待处理')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('目标 Bot 名称或 ID'), {
      target: { value: 'Ops' },
    });
    fireEvent.change(screen.getByPlaceholderText('主题（可选）'), {
      target: { value: '请求标题' },
    });
    fireEvent.change(screen.getByPlaceholderText('请求内容'), {
      target: { value: '需要协助' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送请求' }));

    await waitFor(() => {
      const createCall = requests.find(
        (item) => item.url.endsWith('/bots/bot-a/requests') && item.init?.method === 'POST',
      );
      expect(createCall?.init?.body).toBe(
        JSON.stringify({
          toBotName: 'Ops',
          kind: 'question',
          subject: '请求标题',
          body: '需要协助',
        }),
      );
    });

    dialogMocks.promptAction.mockResolvedValue('已处理');
    fireEvent.click(screen.getByRole('button', { name: '回复' }));
    await waitFor(() => {
      const replyCall = requests.find((item) => item.url.endsWith('/requests/req-1/reply'));
      expect(replyCall?.init?.method).toBe('POST');
      expect(replyCall?.init?.body).toBe(JSON.stringify({ body: '已处理' }));
    });
    expect(dialogMocks.promptAction).toHaveBeenCalledWith(
      expect.objectContaining({ title: '回复 Bot 请求', label: '回复内容' }),
    );
  });

  it('BotMemoryPanel 触发整理 / 巡检并恢复历史版本', async () => {
    const bot = makeBot();
    const revision = {
      id: 'rev-1',
      botId: 'bot-a',
      ownerUserId: 'u-1',
      memory: '旧记忆内容',
      reason: '整理前快照',
      createdAt: '2026-12-21 00:00:00',
    };
    const requests = stubFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/bots/bot-a/memory/revisions') && method === 'GET') {
        return makeResponse({ ok: true, revisions: [revision] });
      }
      if (url.endsWith('/bots/bot-a/autonomy') && method === 'GET') {
        return makeResponse({
          ok: true,
          settings: {
            botId: 'bot-a',
            ownerUserId: 'u-1',
            memoryUpkeepEnabled: false,
            memoryUpkeepIntervalMs: 86_400_000,
            lookAroundEnabled: false,
            lookAroundIntervalMs: 14_400_000,
            lastMemoryUpkeepAt: null,
            lastLookAroundAt: null,
            updatedAt: '',
          },
        });
      }
      if (url.endsWith('/bots/bot-a/memory/upkeep') && method === 'POST') {
        return makeResponse({ ok: true, sessionId: 's-upkeep' }, 202);
      }
      if (url.endsWith('/bots/bot-a/look-around') && method === 'POST') {
        return makeResponse({ ok: true, sessionId: 's-look' }, 202);
      }
      if (url.endsWith('/bots/bot-a/memory/restore/rev-1') && method === 'POST') {
        return makeResponse({ ok: true, bot, memory: '旧记忆内容' });
      }
      return makeResponse({ ok: true });
    });
    const onMemoryRestored = vi.fn();
    const onOpenSession = vi.fn();
    render(
      <BotMemoryPanel
        token="token-1"
        client={createBotsClient(BASE_URL)}
        bot={bot}
        memoryDraft="当前记忆"
        onMemoryDraftChange={vi.fn()}
        savingMemory={false}
        onSaveMemory={vi.fn()}
        onMemoryRestored={onMemoryRestored}
        onError={vi.fn()}
        onOpenSession={onOpenSession}
      />,
    );

    await waitFor(() => expect(screen.getByText('整理前快照')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '整理记忆' }));
    await waitFor(() =>
      expect(
        requests.some(
          (item) => item.url.endsWith('/bots/bot-a/memory/upkeep') && item.init?.method === 'POST',
        ),
      ).toBe(true),
    );
    // 触发后返回的后台会话可直接跳转查看流式输出。
    fireEvent.click(await screen.findByRole('button', { name: '查看实时输出' }));
    expect(onOpenSession).toHaveBeenCalledWith('s-upkeep');

    fireEvent.click(screen.getByRole('button', { name: 'Look around' }));
    await waitFor(() =>
      expect(
        requests.some(
          (item) => item.url.endsWith('/bots/bot-a/look-around') && item.init?.method === 'POST',
        ),
      ).toBe(true),
    );
    fireEvent.click(screen.getByRole('button', { name: '查看实时输出' }));
    expect(onOpenSession).toHaveBeenCalledWith('s-look');

    dialogMocks.confirmAction.mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    await waitFor(() => {
      expect(onMemoryRestored).toHaveBeenCalledWith('旧记忆内容');
      expect(
        requests.some(
          (item) =>
            item.url.endsWith('/bots/bot-a/memory/restore/rev-1') && item.init?.method === 'POST',
        ),
      ).toBe(true);
    });
    expect(dialogMocks.confirmAction).toHaveBeenCalledWith(
      expect.objectContaining({ title: '恢复记忆历史版本', tone: 'danger' }),
    );
  });

  it('BotMemoryPanel 加载并保存自治配置，支持刷新记忆历史', async () => {
    const bot = makeBot();
    let revisionFetchCount = 0;
    const requests = stubFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/bots/bot-a/memory/revisions') && method === 'GET') {
        revisionFetchCount += 1;
        return makeResponse({ ok: true, revisions: [] });
      }
      if (url.endsWith('/bots/bot-a/autonomy') && method === 'GET') {
        return makeResponse({
          ok: true,
          settings: {
            botId: 'bot-a',
            ownerUserId: 'u-1',
            memoryUpkeepEnabled: false,
            memoryUpkeepIntervalMs: 86_400_000,
            lookAroundEnabled: false,
            lookAroundIntervalMs: 14_400_000,
            lastMemoryUpkeepAt: '2026-12-20 08:00:00',
            lastLookAroundAt: null,
            updatedAt: '2026-12-20 08:00:00',
          },
        });
      }
      if (url.endsWith('/bots/bot-a/autonomy') && method === 'PUT') {
        return makeResponse({
          ok: true,
          settings: {
            botId: 'bot-a',
            ownerUserId: 'u-1',
            memoryUpkeepEnabled: true,
            memoryUpkeepIntervalMs: 60_000,
            lookAroundEnabled: true,
            lookAroundIntervalMs: 7_200_000,
            lastMemoryUpkeepAt: '2026-12-20 08:00:00',
            lastLookAroundAt: null,
            updatedAt: '2026-12-21 08:00:00',
          },
        });
      }
      return makeResponse({ ok: true });
    });
    render(
      <BotMemoryPanel
        token="token-1"
        client={createBotsClient(BASE_URL)}
        bot={bot}
        memoryDraft="当前记忆"
        onMemoryDraftChange={vi.fn()}
        savingMemory={false}
        onSaveMemory={vi.fn()}
        onMemoryRestored={vi.fn()}
        onError={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText(/上次整理：2026-12-20 08:00:00/)).toBeTruthy());
    fireEvent.click(screen.getByLabelText('定时整理记忆'));
    fireEvent.change(screen.getByLabelText('记忆整理间隔（分钟）'), { target: { value: '1' } });
    fireEvent.click(screen.getByLabelText('定时 Look around'));
    fireEvent.change(screen.getByLabelText('巡检间隔（分钟）'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: '保存自治配置' }));

    await waitFor(() => {
      const putCall = requests.find(
        (item) => item.url.endsWith('/bots/bot-a/autonomy') && item.init?.method === 'PUT',
      );
      expect(putCall?.init?.body).toBe(
        JSON.stringify({
          memoryUpkeepEnabled: true,
          memoryUpkeepIntervalMs: 60_000,
          lookAroundEnabled: true,
          lookAroundIntervalMs: 7_200_000,
        }),
      );
    });
    await waitFor(() => expect(screen.getByText('已保存自治配置。')).toBeTruthy());

    const before = revisionFetchCount;
    fireEvent.click(screen.getByRole('button', { name: '刷新历史' }));
    await waitFor(() => expect(revisionFetchCount).toBe(before + 1));
  });

  it('BotGroupsPanel 支持创建群聊室、成员增删与发送消息', async () => {
    const group = makeGroup();
    const groupWithOps = makeGroup({
      revision: 2,
      members: [
        ...group.members,
        {
          groupId: 'group-1',
          botId: 'bot-b',
          botName: 'Ops',
          botAvatar: null,
          botStatus: 'active',
          joinedAt: '2026-12-21 00:01:00',
        },
      ],
    });
    const requests = stubFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/bot-groups') && method === 'GET') {
        return makeResponse({ ok: true, groups: [group] });
      }
      if (url.endsWith('/bot-groups') && method === 'POST') {
        const created = makeGroup({
          id: 'group-2',
          name: '新群',
          sessionId: 'session-group-2',
          members: [
            {
              groupId: 'group-2',
              botId: 'bot-a',
              botName: '值班助手',
              botAvatar: null,
              botStatus: 'active',
              joinedAt: '2026-12-21 00:00:00',
            },
          ],
        });
        return makeResponse({ ok: true, group: created }, 201);
      }
      if (url.endsWith('/bot-groups/group-1/members') && method === 'POST') {
        return makeResponse({ ok: true, group: groupWithOps }, 201);
      }
      if (url.endsWith('/bot-groups/group-1/members/bot-b') && method === 'DELETE') {
        return makeResponse({ ok: true, group: makeGroup({ revision: 3 }) });
      }
      if (url.endsWith('/bot-groups/group-2') && method === 'DELETE') {
        return makeResponse({ ok: true });
      }
      if (url.endsWith('/bot-groups/group-1/messages') && method === 'POST') {
        return makeResponse({
          ok: true,
          groupId: 'group-1',
          messageId: 'msg-1',
          revision: 3,
          audienceBotIds: ['bot-a'],
          replies: [{ botId: 'bot-a', botName: '值班助手', text: '收到' }],
        });
      }
      return makeResponse({ ok: true });
    });
    const onOpenSession = vi.fn();
    render(
      <BotGroupsPanel
        token="token-1"
        client={createBotsClient(BASE_URL)}
        bots={[makeBot(), makeBot({ id: 'bot-b', name: 'Ops' })]}
        onError={vi.fn()}
        onOpenSession={onOpenSession}
      />,
    );

    await waitFor(() => expect(screen.getByText('版本 1 · 1 个成员')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '打开群聊' }));
    expect(onOpenSession).toHaveBeenCalledWith('session-group-1');

    fireEvent.change(screen.getByLabelText('选择要添加的 Bot'), {
      target: { value: 'bot-b' },
    });
    fireEvent.click(screen.getByRole('button', { name: '添加成员' }));
    await waitFor(() => {
      const addCall = requests.find((item) => item.url.endsWith('/group-1/members'));
      expect(addCall?.init?.body).toBe(JSON.stringify({ botId: 'bot-b' }));
      expect(screen.getByText('版本 2 · 2 个成员')).toBeTruthy();
    });

    const removeButtons = screen.getAllByRole('button', { name: '移除' });
    const secondRemove = removeButtons.at(1);
    if (!secondRemove) throw new Error('缺少成员移除按钮');
    fireEvent.click(secondRemove);
    await waitFor(() => {
      expect(
        requests.some(
          (item) => item.url.endsWith('/group-1/members/bot-b') && item.init?.method === 'DELETE',
        ),
      ).toBe(true);
      expect(screen.getByText('版本 3 · 1 个成员')).toBeTruthy();
    });

    fireEvent.change(screen.getByPlaceholderText('输入消息，可用 @all 或 @Bot名称 指定受众'), {
      target: { value: '@all 你好' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => {
      const sendCall = requests.find((item) => item.url.endsWith('/group-1/messages'));
      const body = JSON.parse(String(sendCall?.init?.body ?? '{}')) as {
        messageId?: string;
        expectedRevision?: number;
        text?: string;
      };
      expect(body.expectedRevision).toBe(3);
      expect(body.text).toBe('@all 你好');
      expect(typeof body.messageId).toBe('string');
      expect(screen.getByText('收到')).toBeTruthy();
    });

    fireEvent.change(screen.getByPlaceholderText('群聊室名称'), {
      target: { value: '新群' },
    });
    fireEvent.click(screen.getByLabelText('值班助手（启用）'));
    fireEvent.click(screen.getByRole('button', { name: '创建群聊室' }));
    await waitFor(() => {
      const createCall = requests.find(
        (item) => item.url === `${BASE_URL}/bot-groups` && item.init?.method === 'POST',
      );
      expect(createCall?.init?.body).toBe(JSON.stringify({ name: '新群', botIds: ['bot-a'] }));
      expect(screen.getByRole('button', { name: /新群/ })).toBeTruthy();
    });

    dialogMocks.confirmAction.mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => {
      expect(
        requests.some(
          (item) => item.url.endsWith('/bot-groups/group-2') && item.init?.method === 'DELETE',
        ),
      ).toBe(true);
      expect(screen.queryByRole('button', { name: /新群/ })).toBeNull();
    });
    expect(dialogMocks.confirmAction).toHaveBeenCalledWith(
      expect.objectContaining({ title: '删除群聊室', tone: 'danger' }),
    );
  });

  it('BotRequestsPanel / BotGroupsPanel 收到 refreshSignal 后静默重拉列表', async () => {
    const requests = stubFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/bots/bot-a/requests?') && method === 'GET') {
        return makeResponse({ ok: true, requests: [] });
      }
      if (url.endsWith('/bot-groups') && method === 'GET') {
        return makeResponse({ ok: true, groups: [makeGroup()] });
      }
      return makeResponse({ ok: true });
    });
    const client = createBotsClient(BASE_URL);
    // 回调保持稳定引用：否则每次 rerender 换函数也会触发 effect，测不出 refreshSignal 的作用。
    const onError = vi.fn();
    const onOpenSession = vi.fn();
    const requestsPanel = (refreshSignal: number) => (
      <BotRequestsPanel
        token="token-1"
        client={client}
        botId="bot-a"
        bots={[makeBot()]}
        onError={onError}
        refreshSignal={refreshSignal}
      />
    );
    const groupsPanel = (refreshSignal: number) => (
      <BotGroupsPanel
        token="token-1"
        client={client}
        bots={[makeBot()]}
        onError={onError}
        onOpenSession={onOpenSession}
        refreshSignal={refreshSignal}
      />
    );

    const requestView = render(requestsPanel(0));
    const groupView = render(groupsPanel(0));
    const countRequests = () =>
      requests.filter((item) => item.url.includes('/bots/bot-a/requests?')).length;
    const countGroups = () => requests.filter((item) => item.url.endsWith('/bot-groups')).length;

    await waitFor(() => {
      expect(countRequests()).toBe(1);
      expect(countGroups()).toBe(1);
    });

    requestView.rerender(requestsPanel(1));
    groupView.rerender(groupsPanel(1));
    await waitFor(() => {
      expect(countRequests()).toBe(2);
      expect(countGroups()).toBe(2);
    });
  });

  it('BotMemoryPanel 收到 refreshSignal 后静默刷新自治配置', async () => {
    let autonomyFetches = 0;
    stubFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/bots/bot-a/autonomy') && method === 'GET') {
        autonomyFetches += 1;
        return makeResponse({
          ok: true,
          settings: {
            botId: 'bot-a',
            ownerUserId: 'u-1',
            memoryUpkeepEnabled: false,
            memoryUpkeepIntervalMs: 86_400_000,
            lookAroundEnabled: false,
            lookAroundIntervalMs: 14_400_000,
            lastMemoryUpkeepAt: autonomyFetches > 1 ? '2026-12-21 09:00:00' : null,
            lastLookAroundAt: null,
            updatedAt: '',
          },
        });
      }
      if (url.includes('/bots/bot-a/memory/revisions') && method === 'GET') {
        return makeResponse({ ok: true, revisions: [] });
      }
      return makeResponse({ ok: true });
    });
    const client = createBotsClient(BASE_URL);
    const onError = vi.fn();
    const onMemoryDraftChange = vi.fn();
    const onSaveMemory = vi.fn();
    const onMemoryRestored = vi.fn();
    const panel = (refreshSignal: number) => (
      <BotMemoryPanel
        token="token-1"
        client={client}
        bot={makeBot()}
        memoryDraft="当前记忆"
        onMemoryDraftChange={onMemoryDraftChange}
        savingMemory={false}
        onSaveMemory={onSaveMemory}
        onMemoryRestored={onMemoryRestored}
        onError={onError}
        refreshSignal={refreshSignal}
      />
    );

    const view = render(panel(0));
    await waitFor(() => expect(screen.getByText(/上次整理：从未/)).toBeTruthy());
    expect(autonomyFetches).toBe(1);

    view.rerender(panel(1));
    await waitFor(() => expect(screen.getByText(/上次整理：2026-12-21 09:00:00/)).toBeTruthy());
    expect(autonomyFetches).toBe(2);
  });
});
