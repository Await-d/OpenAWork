import type { MentionItem } from '../../conversation-runtime/messages/support.js';

export type MentionGroupKey = 'ssh' | 'bot' | 'directory' | 'file';

export interface MentionGroupMeta {
  key: MentionGroupKey;
  label: string;
}

/**
 * 分组顺序与 `useComposerMenuItems` 组装候选的顺序保持一致（SSH 配置在前），
 * 否则菜单的视觉顺序会和上下键 / 悬浮选中的扁平下标错位。
 */
const MENTION_GROUP_ORDER: readonly MentionGroupMeta[] = [
  { key: 'ssh', label: 'SSH 配置' },
  { key: 'bot', label: 'Bot' },
  { key: 'directory', label: '目录' },
  { key: 'file', label: '文件' },
];

export interface MentionGroupEntry {
  item: MentionItem;
  /** 该条目在原始扁平候选列表中的下标，菜单选中 / 键盘导航仍按它定位。 */
  index: number;
}

export interface MentionGroup {
  key: MentionGroupKey;
  label: string;
  entries: MentionGroupEntry[];
}

export function resolveMentionGroupKey(item: MentionItem): MentionGroupKey {
  if (item.source === 'ssh' || item.source === 'ssh-category') return 'ssh';
  if (item.source === 'bot') return 'bot';
  if (item.isDirectory === true) return 'directory';
  return 'file';
}

/**
 * 按来源把 `@` 候选分成展示分组（与 `/` 菜单的分组样式对齐）。
 * 只输出有命中的分组（查询过滤后空组自动隐藏），组内保持原顺序，并保留每条目在
 * 扁平列表中的下标供菜单高亮 / 键盘导航复用。
 */
export function groupMentionItems(items: MentionItem[]): MentionGroup[] {
  const buckets = new Map<MentionGroupKey, MentionGroupEntry[]>();
  items.forEach((item, index) => {
    const key = resolveMentionGroupKey(item);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push({ item, index });
    } else {
      buckets.set(key, [{ item, index }]);
    }
  });

  const groups: MentionGroup[] = [];
  for (const meta of MENTION_GROUP_ORDER) {
    const entries = buckets.get(meta.key);
    if (entries && entries.length > 0) {
      groups.push({ key: meta.key, label: meta.label, entries });
    }
  }
  return groups;
}
