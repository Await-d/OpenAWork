import { describe, expect, it, vi } from 'vitest';
import type { SSHConnectionEntry } from '@openAwork/web-client';
import { buildSshCategoryMentionItem, buildSshMentionItems } from './ssh-mention-items.js';

function makeConnection(overrides: Partial<SSHConnectionEntry> = {}): SSHConnectionEntry {
  return {
    id: 'conn-1',
    name: '生产服务器',
    host: 'prod.example.com',
    port: 22,
    username: 'deploy',
    status: 'connected',
    ...overrides,
  };
}

describe('buildSshCategoryMentionItem', () => {
  const connections: SSHConnectionEntry[] = [makeConnection()];

  it('空查询 / @ssh 时给出分类入口，选中后插入 @ssh: 并保持菜单打开', () => {
    expect(buildSshCategoryMentionItem(connections, '')).toEqual({
      id: 'ssh-category',
      kind: 'mention',
      source: 'ssh-category',
      label: 'SSH 连接',
      description: '选择已保存的 SSH 连接作为上下文',
      insertText: '@ssh:',
      keepsMenuOpen: true,
    });
    expect(buildSshCategoryMentionItem(connections, 'ssh')).toMatchObject({ id: 'ssh-category' });
    expect(buildSshCategoryMentionItem(connections, '配置')).toMatchObject({ id: 'ssh-category' });
  });

  it('已下钻到 ssh: 或查询词不匹配分类时不展示入口', () => {
    expect(buildSshCategoryMentionItem(connections, 'ssh:')).toBeNull();
    expect(buildSshCategoryMentionItem(connections, 'ssh:prod')).toBeNull();
    expect(buildSshCategoryMentionItem(connections, 'prod')).toBeNull();
  });

  it('没有已配置的 SSH 连接时不展示分类入口', () => {
    expect(buildSshCategoryMentionItem([], '')).toBeNull();
  });
});

describe('buildSshMentionItems', () => {
  const connections: SSHConnectionEntry[] = [
    makeConnection(),
    makeConnection({
      id: 'conn-2',
      name: 'Staging Host',
      host: '10.0.0.2',
      port: 2222,
      username: 'ops',
      status: 'disconnected',
    }),
    makeConnection({
      id: 'conn-3',
      name: undefined,
      host: 'dev.local',
      port: 2200,
      username: 'dev',
    }),
  ];

  it('空查询与 @ssh 不直接平铺连接，由分类入口下钻', () => {
    expect(buildSshMentionItems(connections, '')).toEqual([]);
    expect(buildSshMentionItems(connections, 'ssh')).toEqual([]);
  });

  it('下钻到 @ssh: 后列出全部连接，并把端点写进插入文本', () => {
    expect(buildSshMentionItems(connections, 'ssh:')).toEqual([
      {
        id: 'ssh:conn-1',
        kind: 'mention',
        source: 'ssh',
        label: '生产服务器',
        description: 'SSH · deploy@prod.example.com:22',
        insertText: '@ssh:生产服务器 (deploy@prod.example.com:22) ',
      },
      {
        id: 'ssh:conn-2',
        kind: 'mention',
        source: 'ssh',
        label: 'Staging Host',
        description: 'SSH · ops@10.0.0.2:2222',
        insertText: '@ssh:Staging-Host (ops@10.0.0.2:2222) ',
      },
      {
        id: 'ssh:conn-3',
        kind: 'mention',
        source: 'ssh',
        label: 'dev@dev.local:2200',
        description: 'SSH · dev@dev.local:2200',
        insertText: '@ssh:dev@dev.local:2200 (dev@dev.local:2200) ',
      },
    ]);
  });

  it('传入 onSelectConnection 时给每个连接条目挂上选中回调', async () => {
    const onSelectConnection = vi.fn();
    const [item] = buildSshMentionItems(connections, 'ssh:', { onSelectConnection });

    await item?.onSelect?.();

    expect(onSelectConnection).toHaveBeenCalledTimes(1);
    expect(onSelectConnection).toHaveBeenCalledWith(connections[0]);
  });

  it('未传 onSelectConnection 时不产生 onSelect 字段', () => {
    const [item] = buildSshMentionItems(connections, 'ssh:');
    expect(item).not.toHaveProperty('onSelect');
  });

  it('按名称 / 端点 / id 大小写不敏感过滤（下钻内与直接搜索均可）', () => {
    expect(buildSshMentionItems(connections, 'ssh:staging').map((item) => item.id)).toEqual([
      'ssh:conn-2',
    ]);
    expect(buildSshMentionItems(connections, 'ssh:10.0.0.2').map((item) => item.id)).toEqual([
      'ssh:conn-2',
    ]);
    expect(buildSshMentionItems(connections, 'staging').map((item) => item.id)).toEqual([
      'ssh:conn-2',
    ]);
    expect(buildSshMentionItems(connections, 'CONN-3').map((item) => item.id)).toEqual([
      'ssh:conn-3',
    ]);
    expect(buildSshMentionItems(connections, '不存在')).toEqual([]);
  });
});
