import { describe, expect, it } from 'vitest';
import type { SlashCommandItem } from '../../conversation-runtime/messages/support.js';
import { groupSlashCommandItems, resolveSlashCommandGroupKey } from './composer-slash-groups.js';

function slashItem(id: string, source: SlashCommandItem['source']): SlashCommandItem {
  return {
    id,
    kind: 'slash',
    source,
    type: 'insert',
    label: id,
    description: '',
    insertText: `${id} `,
    onSelect: async () => undefined,
  };
}

describe('groupSlashCommandItems', () => {
  it('按快捷命令 → 命令 → 技能 → 工具 → Agent → MCP 的固定顺序分组', () => {
    const items = [
      slashItem('cmd', 'command'),
      slashItem('skill', 'skill'),
      slashItem('quick', 'quick'),
      slashItem('tool', 'tool'),
      slashItem('agent', 'agent'),
      slashItem('mcp', 'mcp'),
    ];

    const groups = groupSlashCommandItems(items);

    expect(
      groups.map((group) => [group.key, group.label, group.entries.map((entry) => entry.item.id)]),
    ).toEqual([
      ['quick', '快捷命令', ['quick']],
      ['command', '命令', ['cmd']],
      ['skill', '技能', ['skill']],
      ['tool', '工具', ['tool']],
      ['agent', 'Agent', ['agent']],
      ['mcp', 'MCP', ['mcp']],
    ]);
  });

  it('保留条目在原始扁平列表中的下标，供键盘导航与选中复用', () => {
    const items = [
      slashItem('skill-a', 'skill'),
      slashItem('quick-a', 'quick'),
      slashItem('skill-b', 'skill'),
    ];

    const groups = groupSlashCommandItems(items);

    expect(groups.map((group) => group.key)).toEqual(['quick', 'skill']);
    expect(groups[0]?.entries.map((entry) => entry.index)).toEqual([1]);
    expect(groups[1]?.entries.map((entry) => entry.index)).toEqual([0, 2]);
  });

  it('只输出有命中的分组', () => {
    expect(groupSlashCommandItems([])).toEqual([]);
    expect(groupSlashCommandItems([slashItem('skill', 'skill')]).map((group) => group.key)).toEqual(
      ['skill'],
    );
  });

  it('未知来源归入 other 分组', () => {
    const unknown = {
      ...slashItem('x', 'command'),
      source: 'unknown' as SlashCommandItem['source'],
    };

    const groups = groupSlashCommandItems([unknown]);

    expect(groups.map((group) => group.key)).toEqual(['other']);
    expect(resolveSlashCommandGroupKey(unknown)).toBe('other');
  });
});
