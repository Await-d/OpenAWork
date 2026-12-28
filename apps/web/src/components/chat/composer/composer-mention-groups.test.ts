import { describe, expect, it } from 'vitest';
import type { MentionItem } from '../../conversation-runtime/messages/support.js';
import { groupMentionItems, resolveMentionGroupKey } from './composer-mention-groups.js';

function item(overrides: Partial<MentionItem> & Pick<MentionItem, 'id'>): MentionItem {
  const { id, ...rest } = overrides;
  return {
    id,
    kind: 'mention',
    label: id,
    description: '',
    insertText: `@${id} `,
    ...rest,
  };
}

describe('groupMentionItems', () => {
  const file = item({ id: 'src/a.ts' });
  const directory = item({ id: 'dir:src', isDirectory: true });
  const bot = item({ id: 'bot:1', source: 'bot' });
  const ssh = item({ id: 'ssh:conn-1', source: 'ssh' });
  const sshCategory = item({ id: 'ssh-category', source: 'ssh-category', keepsMenuOpen: true });

  it('按 SSH 配置 → Bot → 目录 → 文件 分组，并保留扁平下标', () => {
    const groups = groupMentionItems([file, directory, bot, ssh]);

    expect(groups.map((group) => group.label)).toEqual(['SSH 配置', 'Bot', '目录', '文件']);
    expect(groups.map((group) => group.entries.map((entry) => entry.index))).toEqual([
      [3],
      [2],
      [1],
      [0],
    ]);
  });

  it('SSH 分类入口与 SSH 连接归入同一分组', () => {
    expect(resolveMentionGroupKey(ssh)).toBe('ssh');
    expect(resolveMentionGroupKey(sshCategory)).toBe('ssh');

    const groups = groupMentionItems([sshCategory]);
    expect(groups.map((group) => group.key)).toEqual(['ssh']);
    expect(groups[0]?.entries[0]?.item).toBe(sshCategory);
  });

  it('空列表不产生分组', () => {
    expect(groupMentionItems([])).toEqual([]);
  });
});
