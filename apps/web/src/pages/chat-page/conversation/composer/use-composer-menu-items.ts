import { useEffect, useMemo, useState } from 'react';
import type { CommandDescriptor } from '@openAwork/shared';
import { createBotsClient, type BotView, type SSHConnectionEntry } from '@openAwork/web-client';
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
import { buildSshCategoryMentionItem, buildSshMentionItems } from './ssh-mention-items.js';
import { getCachedSshConnections, loadSshConnections } from './ssh-connections-cache.js';
import { requestStartDispatch } from '../../../../utils/session/dispatch-events.js';

export interface ComposerMenuItemsDeps {
  composerMenu: ComposerMenuState;
  composerCommandDescriptors: CommandDescriptor[];
  composerWorkspaceCatalog: ComposerWorkspaceCatalog;
  mentionSearch: MentionSearchResult | null | undefined;
  /** 选中 SSH 连接引用时回调（宿主用来把当前会话绑定到该连接）。 */
  onSelectSshConnection?: (connection: SSHConnectionEntry) => void | Promise<void>;
}

export interface ComposerMenuItemsReturn {
  slashCommandItems: SlashCommandItem[];
  /**
   * 全量斜杠条目（不按当前菜单查询过滤）：供输入框高亮与发送时展开 token 使用。
   * 菜单关闭时 `slashCommandItems` 为空，但这里仍需保留完整目录。
   */
  slashCommandCatalog: SlashCommandItem[];
  mentionItems: MentionItem[];
}

export function useComposerMenuItems(deps: ComposerMenuItemsDeps): ComposerMenuItemsReturn {
  const {
    composerMenu,
    composerCommandDescriptors,
    composerWorkspaceCatalog,
    mentionSearch,
    onSelectSshConnection,
  } = deps;
  const token = useAuthStore((state) => state.accessToken);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const mentionMenuOpen = composerMenu?.type === 'mention';
  const [mentionBots, setMentionBots] = useState<BotView[]>([]);
  const [mentionSshConnections, setMentionSshConnections] = useState<SSHConnectionEntry[]>(
    () => getCachedSshConnections(gatewayUrl) ?? [],
  );

  const slashCommandCatalog = useMemo<SlashCommandItem[]>(() => {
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
        source: 'quick',
        type: 'action',
        label: '/dispatch',
        // 用输入框当前内容作为派工目标；跨多个 Agent 并行执行。
        description: '把当前这段需求派给多个 Agent 并行执行',
        badgeLabel: '快捷',
        token: '/dispatch',
        insertText: '',
        onSelect: async () => {
          requestStartDispatch();
        },
      },
      {
        id: 'client:templates',
        kind: 'slash',
        source: 'quick',
        type: 'action',
        label: '/templates',
        description: '打开提示词模板库',
        badgeLabel: '快捷',
        token: '/templates',
        insertText: '',
        onSelect: async () => {
          window.dispatchEvent(new CustomEvent('openAwork:open-templates'));
        },
      },
      {
        id: 'client:export',
        kind: 'slash',
        source: 'quick',
        type: 'action',
        label: '/export',
        description: '导出当前对话',
        badgeLabel: '快捷',
        token: '/export',
        insertText: '',
        onSelect: async () => {
          window.dispatchEvent(new CustomEvent('openAwork:export-chat'));
        },
      },
      {
        id: 'client:browser',
        kind: 'slash',
        source: 'quick',
        type: 'action',
        label: '/browser',
        description: '打开内置浏览器预览',
        badgeLabel: '快捷',
        token: '/browser',
        insertText: '',
        onSelect: async () => {
          window.dispatchEvent(new CustomEvent('openAwork:open-browser'));
        },
      },
    ];

    // 扁平顺序必须与 `ChatComposerMenu` 的分组顺序一致（快捷命令 → 命令 → 技能 →
    // 工具 → Agent → MCP），否则上下键 / 悬浮高亮的下标会与视觉顺序错位。
    return [...clientItems, ...allItems];
  }, [composerCommandDescriptors, composerWorkspaceCatalog]);

  const slashCommandItems = useMemo<SlashCommandItem[]>(() => {
    if (!composerMenu || composerMenu.type !== 'slash') {
      return [];
    }
    const query = composerMenu.query.toLowerCase();
    return slashCommandCatalog.filter((item) =>
      `${item.label} ${item.description} ${item.badgeLabel ?? ''}`.toLowerCase().includes(query),
    );
  }, [composerMenu, slashCommandCatalog]);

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

  // `@` 菜单打开时按需拉取当前用户的 SSH 连接配置：连接配置与 Bot / 文件候选
  // 并列展示。走短时缓存 + 在途合并，反复开关菜单不再重复请求；拉取失败只记日志
  // 并保持其余提及可用，不阻断输入。
  useEffect(() => {
    if (!token) {
      setMentionSshConnections([]);
      return;
    }
    if (!mentionMenuOpen) {
      return;
    }
    let cancelled = false;
    void loadSshConnections(gatewayUrl, token)
      .then((connections) => {
        if (cancelled) return;
        setMentionSshConnections(connections);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        logger.warn('读取 @ 提及 SSH 连接候选失败', error);
      });
    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, mentionMenuOpen, token]);

  const mentionItems = useMemo<MentionItem[]>(() => {
    if (!composerMenu || composerMenu.type !== 'mention') {
      return [];
    }
    const sshCategoryItem = buildSshCategoryMentionItem(mentionSshConnections, composerMenu.query);
    const botItems = buildBotMentionItems(mentionBots, composerMenu.query);
    const sshItems = buildSshMentionItems(mentionSshConnections, composerMenu.query, {
      ...(onSelectSshConnection ? { onSelectConnection: onSelectSshConnection } : {}),
    });
    const fileItems = buildMentionItemsFromSearch(mentionSearch);
    // 顺序必须与 `groupMentionItems` 的分组顺序一致（SSH 配置 → Bot → 目录 → 文件），
    // 否则键盘导航 / 悬浮高亮的下标会与视觉顺序错位。
    return [...(sshCategoryItem ? [sshCategoryItem] : sshItems), ...botItems, ...fileItems];
  }, [composerMenu, mentionBots, mentionSshConnections, mentionSearch]);

  return { slashCommandItems, slashCommandCatalog, mentionItems };
}
