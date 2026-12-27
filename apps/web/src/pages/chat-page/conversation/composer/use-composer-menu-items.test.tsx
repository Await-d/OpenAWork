// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotView } from '@openAwork/web-client';
import type { CommandDescriptor } from '@openAwork/shared';
import { useAuthStore } from '../../../../stores/auth/auth.js';
import { buildBotMentionItems } from './bot-mention-items.js';
import { useComposerMenuItems } from './use-composer-menu-items.js';

const originalFetch = globalThis.fetch;

function makeBot(overrides: Partial<BotView>): BotView {
  return {
    id: 'bot-1',
    ownerUserId: 'u-1',
    name: '值班助手',
    avatar: null,
    purpose: '巡检构建',
    persona: '',
    memory: '',
    agentId: null,
    providerId: null,
    workspaceRoot: null,
    status: 'active',
    createdAt: '',
    updatedAt: '',
    ...overrides,
  };
}

function makeResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

const EMPTY_CATALOG = {
  agents: [],
  agentTools: [],
  installedSkills: [],
  mcpServers: [],
};

const MENTION_MENU = {
  type: 'mention' as const,
  query: '',
  start: 0,
  end: 1,
  selectedIndex: 0,
};

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  useAuthStore.setState({ accessToken: null });
  vi.restoreAllMocks();
});

describe('buildBotMentionItems', () => {
  const bots: BotView[] = [
    makeBot({ id: 'bot-1', name: '值班助手', purpose: '巡检构建' }),
    makeBot({ id: 'bot-2', name: 'Ops Bot', purpose: '', status: 'paused' }),
    makeBot({ id: 'bot-3', name: '归档助手', purpose: '', status: 'archived' }),
    makeBot({ id: 'bot-4', name: '部署助手', purpose: '发布上线' }),
  ];

  it('只保留启用中的 Bot，并生成 @name 插入文本', () => {
    const items = buildBotMentionItems(bots, '');

    expect(items.map((item) => item.id)).toEqual(['bot:bot-1', 'bot:bot-4']);
    expect(items[0]).toMatchObject({
      kind: 'mention',
      label: '值班助手',
      description: 'Bot · 巡检构建',
      insertText: '@值班助手 ',
    });
    expect(items[1]?.description).toBe('Bot · 发布上线');
  });

  it('按名称 / 职责 / id 做大小写不敏感匹配', () => {
    expect(buildBotMentionItems(bots, '部署').map((item) => item.label)).toEqual(['部署助手']);
    expect(buildBotMentionItems(bots, '巡检').map((item) => item.label)).toEqual(['值班助手']);
    expect(buildBotMentionItems(bots, 'BOT-4').map((item) => item.label)).toEqual(['部署助手']);
    expect(buildBotMentionItems(bots, '不存在')).toEqual([]);
  });
});

describe('useComposerMenuItems @ 提及 Bot 候选', () => {
  it('@ 菜单打开时拉取当前用户 Bot，并与文件候选并列展示', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, ...(init ? { init } : {}) });
      return Promise.resolve(
        makeResponse({ ok: true, bots: [makeBot({ id: 'bot-1', name: '值班助手' })] }),
      );
    }) as typeof fetch;
    useAuthStore.setState({
      accessToken: 'token-1',
      gatewayUrl: 'http://gateway.test',
    });

    const { result } = renderHook(() =>
      useComposerMenuItems({
        composerMenu: MENTION_MENU,
        composerCommandDescriptors: [],
        composerWorkspaceCatalog: EMPTY_CATALOG,
        mentionSearch: { files: ['src/a.ts'], directories: ['src'] },
      }),
    );

    await waitFor(() => {
      expect(result.current.mentionItems.some((item) => item.id === 'bot:bot-1')).toBe(true);
    });

    expect(result.current.mentionItems.map((item) => item.id)).toEqual([
      'bot:bot-1',
      'dir:src',
      'src/a.ts',
    ]);
    expect(result.current.mentionItems[0]?.insertText).toBe('@值班助手 ');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('http://gateway.test/bots');
    expect(requests[0]?.init?.headers).toMatchObject({ Authorization: 'Bearer token-1' });
  });

  it('菜单未打开时不请求 Bot 列表，也不产生提及候选', () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    useAuthStore.setState({
      accessToken: 'token-1',
      gatewayUrl: 'http://gateway.test',
    });

    const { result } = renderHook(() =>
      useComposerMenuItems({
        composerMenu: null,
        composerCommandDescriptors: [],
        composerWorkspaceCatalog: EMPTY_CATALOG,
        mentionSearch: { files: ['src/a.ts'], directories: [] },
      }),
    );

    expect(result.current.mentionItems).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('Bot 列表拉取失败时保留文件提及候选', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('Failed to fetch')));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    useAuthStore.setState({
      accessToken: 'token-1',
      gatewayUrl: 'http://gateway.test',
    });

    const { result } = renderHook(() =>
      useComposerMenuItems({
        composerMenu: MENTION_MENU,
        composerCommandDescriptors: [],
        composerWorkspaceCatalog: EMPTY_CATALOG,
        mentionSearch: { files: ['src/a.ts'], directories: ['src'] },
      }),
    );

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalled();
    });
    expect(result.current.mentionItems.map((item) => item.id)).toEqual(['dir:src', 'src/a.ts']);
  });
});

describe('useComposerMenuItems 斜杠命令分组顺序', () => {
  it('扁平候选按快捷命令 → 命令 → 技能 → 工具 → Agent → MCP 排列，与菜单分组顺序一致', () => {
    const compactCommand: CommandDescriptor = {
      id: 'slash-compact',
      label: '/compact',
      description: '压缩当前会话上下文',
      contexts: ['composer'],
      execution: 'server',
      action: { kind: 'compact_session' },
    };

    const { result } = renderHook(() =>
      useComposerMenuItems({
        composerMenu: { type: 'slash', query: '', start: 0, end: 1, selectedIndex: 0 },
        composerCommandDescriptors: [compactCommand],
        composerWorkspaceCatalog: {
          agents: [{ id: 'agent-1', kind: 'agent', label: 'hephaestus', description: 'agent' }],
          agentTools: [{ name: 'bash', description: 'tool' }],
          installedSkills: [{ id: 'skill-1', label: 'tdd', description: 'skill' }],
          mcpServers: [{ id: 'mcp-1', kind: 'mcp', label: 'grep_app', description: 'mcp' }],
        },
        mentionSearch: null,
      }),
    );

    expect(result.current.slashCommandItems.map((item) => item.source)).toEqual([
      'quick',
      'quick',
      'quick',
      'quick',
      'command',
      'skill',
      'tool',
      'agent',
      'mcp',
    ]);
    expect(result.current.slashCommandItems.map((item) => item.label)).toEqual([
      '/dispatch',
      '/templates',
      '/export',
      '/browser',
      'compact',
      'tdd',
      'bash',
      'hephaestus',
      'grep_app',
    ]);
  });

  it('查询过滤后仍保持分组顺序，空分组不会产生候选', () => {
    const { result } = renderHook(() =>
      useComposerMenuItems({
        composerMenu: { type: 'slash', query: 'tdd', start: 0, end: 4, selectedIndex: 0 },
        composerCommandDescriptors: [],
        composerWorkspaceCatalog: {
          agents: [],
          agentTools: [],
          installedSkills: [{ id: 'skill-1', label: 'tdd', description: '测试驱动开发' }],
          mcpServers: [],
        },
        mentionSearch: null,
      }),
    );

    expect(result.current.slashCommandItems.map((item) => item.id)).toEqual(['skill:skill-1']);
  });
});
