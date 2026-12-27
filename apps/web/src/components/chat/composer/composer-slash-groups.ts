import type { SlashCommandItem } from '../../conversation-runtime/messages/support.js';

export type SlashCommandGroupKey =
  'quick' | 'command' | 'skill' | 'tool' | 'agent' | 'mcp' | 'other';

export interface SlashCommandGroupMeta {
  key: SlashCommandGroupKey;
  label: string;
}

/**
 * 分组顺序与 `useComposerMenuItems` 组装候选的顺序保持一致（快捷命令在前），
 * 否则菜单的视觉顺序会和上下键 / 悬浮选中的扁平下标错位。
 */
const SLASH_COMMAND_GROUP_ORDER: readonly SlashCommandGroupMeta[] = [
  { key: 'quick', label: '快捷命令' },
  { key: 'command', label: '命令' },
  { key: 'skill', label: '技能' },
  { key: 'tool', label: '工具' },
  { key: 'agent', label: 'Agent' },
  { key: 'mcp', label: 'MCP' },
  { key: 'other', label: '其他' },
];

export interface SlashCommandGroupEntry {
  item: SlashCommandItem;
  /** 该条目在原始扁平候选列表中的下标，菜单选中 / 键盘导航仍按它定位。 */
  index: number;
}

export interface SlashCommandGroup {
  key: SlashCommandGroupKey;
  label: string;
  entries: SlashCommandGroupEntry[];
}

export function resolveSlashCommandGroupKey(
  item: Pick<SlashCommandItem, 'source'>,
): SlashCommandGroupKey {
  switch (item.source) {
    case 'quick':
    case 'command':
    case 'skill':
    case 'tool':
    case 'agent':
    case 'mcp':
      return item.source;
    default:
      return 'other';
  }
}

/**
 * 按来源把斜杠候选分成展示分组。只输出有命中的分组（查询过滤后空组自动隐藏），
 * 组内保持原顺序，并保留每条目在扁平列表中的下标供菜单高亮 / 键盘导航复用。
 */
export function groupSlashCommandItems(items: SlashCommandItem[]): SlashCommandGroup[] {
  const buckets = new Map<SlashCommandGroupKey, SlashCommandGroupEntry[]>();
  items.forEach((item, index) => {
    const key = resolveSlashCommandGroupKey(item);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push({ item, index });
    } else {
      buckets.set(key, [{ item, index }]);
    }
  });

  const groups: SlashCommandGroup[] = [];
  for (const meta of SLASH_COMMAND_GROUP_ORDER) {
    const entries = buckets.get(meta.key);
    if (entries && entries.length > 0) {
      groups.push({ key: meta.key, label: meta.label, entries });
    }
  }
  return groups;
}
