import type { SSHConnectionEntry } from '@openAwork/web-client';
import type { MentionItem } from '../../../../components/conversation-runtime/messages/support.js';

export const SSH_MENTION_PREFIX = 'ssh:';
const SSH_CATEGORY_LABEL = 'SSH 连接';
const SSH_CATEGORY_DESCRIPTION = '选择已保存的 SSH 连接作为上下文';

export function formatSshConnectionEndpoint(entry: SSHConnectionEntry): string {
  return `${entry.username}@${entry.host}:${entry.port}`;
}

export function getSshConnectionMentionLabel(entry: SSHConnectionEntry): string {
  const name = entry.name?.trim();
  return name && name.length > 0 ? name : formatSshConnectionEndpoint(entry);
}

function toSshMentionToken(entry: SSHConnectionEntry): string {
  // 自定义名称可能含空格，提及 token 内不能有空格，否则后续输入会与引用粘连。
  return `${SSH_MENTION_PREFIX}${getSshConnectionMentionLabel(entry).replace(/\s+/g, '-')}`;
}

/**
 * `@` 菜单里的 SSH 分类入口（与文件 / Bot 等分类并列，参考 Git / Docs 这类入口）。
 *
 * 选中后把当前 `@` token 替换成 `@ssh:` 并保持菜单打开，进入 SSH 连接列表下钻；
 * 没有已配置连接时不展示入口（用户输入 `@ssh` 时由菜单空状态给出配置引导）。
 */
export function buildSshCategoryMentionItem(
  connections: readonly SSHConnectionEntry[],
  query: string,
): MentionItem | null {
  if (connections.length === 0) return null;
  const normalizedQuery = query.trim().toLowerCase();
  // 已经下钻到 `@ssh:` 列表里，不再重复展示分类入口。
  if (normalizedQuery.startsWith(SSH_MENTION_PREFIX)) return null;
  if (
    normalizedQuery.length > 0 &&
    !`${SSH_CATEGORY_LABEL} ssh 配置`.toLowerCase().includes(normalizedQuery)
  ) {
    return null;
  }
  return {
    id: 'ssh-category',
    kind: 'mention',
    source: 'ssh-category',
    label: SSH_CATEGORY_LABEL,
    description: SSH_CATEGORY_DESCRIPTION,
    insertText: `@${SSH_MENTION_PREFIX}`,
    keepsMenuOpen: true,
  };
}

/**
 * 把当前用户已配置的 SSH 连接转成 `@` 菜单候选。
 *
 * - 空查询只展示分类入口（由 {@link buildSshCategoryMentionItem} 负责），不把所有
 *   连接平铺出来；输入 `@ssh:` 或选中分类入口后进入下钻列表，此时空过滤词展示全部。
 * - 输入 `@ssh` 只保留分类入口；其他查询词按名称 / 端点 / id 匹配连接（支持直接
 *   按连接名搜索）。
 * - 选中连接后插入 `@ssh:<配置名> (user@host:port) `：token 便于用户识别这是 SSH
 *   配置引用，端点随文本一并带上，模型无需额外工具即可知道目标主机。
 * - 这里只做文本引用，不自动切换会话绑定的 SSH Host（后者仍走工作区 / Host 选择器）。
 */
export interface BuildSshMentionItemsOptions {
  /** 选中连接后的附加动作（由输入框宿主提供：绑定当前会话 / 记录草稿选择）。 */
  onSelectConnection?: (connection: SSHConnectionEntry) => void | Promise<void>;
}

export function buildSshMentionItems(
  connections: readonly SSHConnectionEntry[],
  query: string,
  options?: BuildSshMentionItemsOptions,
): MentionItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (normalizedQuery.length === 0) return [];
  const isDrillDown = normalizedQuery.startsWith(SSH_MENTION_PREFIX);
  // `@ssh` 只匹配分类入口，避免与下钻后的连接列表重复展示。
  if (!isDrillDown && normalizedQuery === 'ssh') return [];
  const filterQuery = isDrillDown
    ? normalizedQuery.slice(SSH_MENTION_PREFIX.length).trim()
    : normalizedQuery;
  return connections
    .filter((connection) => {
      if (filterQuery.length === 0) return true;
      const endpoint = formatSshConnectionEndpoint(connection);
      return `${getSshConnectionMentionLabel(connection)} ${endpoint} ${connection.id}`
        .toLowerCase()
        .includes(filterQuery);
    })
    .map((connection) => {
      const endpoint = formatSshConnectionEndpoint(connection);
      const token = toSshMentionToken(connection);
      return {
        id: `ssh:${connection.id}`,
        kind: 'mention',
        source: 'ssh',
        label: getSshConnectionMentionLabel(connection),
        description: `SSH · ${endpoint}`,
        insertText: `@${token} (${endpoint}) `,
        ...(options?.onSelectConnection
          ? { onSelect: () => options.onSelectConnection!(connection) }
          : {}),
      };
    });
}
