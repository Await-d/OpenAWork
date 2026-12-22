import { useEffect, useMemo, useState } from 'react';
import type { CommandDescriptor } from '@openAwork/shared';
import { createBotsClient, type BotView } from '@openAwork/web-client';
import type { ComposerWorkspaceCatalog } from '../../../../hooks/chat/useComposerWorkspaceCatalog.js';
import {
  buildMentionItemsFromSearch,
  type ComposerMenuState,
  type MentionSearchResult,
  type SlashCommandItem,
  type MentionItem,
} from '../../../../components/conversation-runtime/messages/support.js';
import { useAuthStore } from '../../../../stores/auth/auth.js';
import { logger } from '../../../../utils/log/logger.js';
import { buildBotMentionItems } from './bot-mention-items.js';
import { buildComposerSlashItems } from './composer-slash-items.js';
import { requestStartDispatch } from '../../../../utils/session/dispatch-events.js';

export interface ComposerMenuItemsDeps {
  composerMenu: ComposerMenuState;
  composerCommandDescriptors: CommandDescriptor[];
  composerWorkspaceCatalog: ComposerWorkspaceCatalog;
  mentionSearch: MentionSearchResult | null | undefined;
}

export interface ComposerMenuItemsReturn {
  slashCommandItems: SlashCommandItem[];
  mentionItems: MentionItem[];
}

export function useComposerMenuItems(deps: ComposerMenuItemsDeps): ComposerMenuItemsReturn {
  const { composerMenu, composerCommandDescriptors, composerWorkspaceCatalog, mentionSearch } =
    deps;
  const token = useAuthStore((state) => state.accessToken);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const mentionMenuOpen = composerMenu?.type === 'mention';
  const [mentionBots, setMentionBots] = useState<BotView[]>([]);

  const slashCommandItems = useMemo<SlashCommandItem[]>(() => {
    const allItems = buildComposerSlashItems({
      agents: composerWorkspaceCatalog.agents,
      commandDescriptors: composerCommandDescriptors,
      installedSkills: composerWorkspaceCatalog.installedSkills,
      agentTools: composerWorkspaceCatalog.agentTools,
      mcpServers: composerWorkspaceCatalog.mcpServers,
    });

    // Add client-side utility commands
    const clientItems: SlashCommandItem[] = [
      {
        id: 'client:dispatch',
        kind: 'slash',
        source: 'command',
        type: 'action',
        label: '/dispatch',
        // 用输入框当前内容作为派工目标；跨多个 Agent 并行执行。
        description: '把当前这段需求派给多个 Agent 并行执行',
        badgeLabel: '快捷',
        insertText: '',
        onSelect: async () => {
          requestStartDispatch();
        },
      },
      {
        id: 'client:templates',
        kind: 'slash',
        source: 'command',
        type: 'action',
        label: '/templates',
        description: '打开提示词模板库',
        badgeLabel: '快捷',
        insertText: '',
        onSelect: async () => {
          window.dispatchEvent(new CustomEvent('openAwork:open-templates'));
        },
      },
      {
        id: 'client:export',
        kind: 'slash',
        source: 'command',
        type: 'action',
        label: '/export',
        description: '导出当前对话',
        badgeLabel: '快捷',
        insertText: '',
        onSelect: async () => {
          window.dispatchEvent(new CustomEvent('openAwork:export-chat'));
        },
      },
      {
        id: 'client:browser',
        kind: 'slash',
        source: 'command',
        type: 'action',
        label: '/browser',
        description: '打开内置浏览器预览',
        badgeLabel: '快捷',
        insertText: '',
        onSelect: async () => {
          window.dispatchEvent(new CustomEvent('openAwork:open-browser'));
        },
      },
    ];

    const combined = [...allItems, ...clientItems];

    if (!composerMenu || composerMenu.type !== 'slash') {
      return [];
    }
    const query = composerMenu.query.toLowerCase();
    return combined.filter((item) =>
      `${item.label} ${item.description} ${item.badgeLabel ?? ''}`.toLowerCase().includes(query),
    );
  }, [composerMenu, composerCommandDescriptors, composerWorkspaceCatalog]);

  // `@` 菜单打开时按需拉取当前用户的 Bot 列表：Bot 候选与文件候选并列展示。
  // 拉取失败只记日志并保持文件提及可用，不阻断输入。
  useEffect(() => {
    if (!token) {
      setMentionBots([]);
      return;
    }
    if (!mentionMenuOpen) {
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const client = createBotsClient(gatewayUrl);
    void client
      .list(token, { signal: controller.signal })
      .then((bots) => {
        if (cancelled) return;
        setMentionBots(bots);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        logger.warn('读取 @ 提及 Bot 候选失败', error);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [gatewayUrl, mentionMenuOpen, token]);

  const mentionItems = useMemo<MentionItem[]>(() => {
    if (!composerMenu || composerMenu.type !== 'mention') {
      return [];
    }
    const botItems = buildBotMentionItems(mentionBots, composerMenu.query);
    const fileItems = buildMentionItemsFromSearch(mentionSearch);
    return [...botItems, ...fileItems];
  }, [composerMenu, mentionBots, mentionSearch]);

  return { slashCommandItems, mentionItems };
}
