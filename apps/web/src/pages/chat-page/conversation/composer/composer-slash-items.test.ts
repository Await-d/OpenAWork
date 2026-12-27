/**
 * `buildComposerSlashItems` 输出的去重（回归）：`/` 触发的候选列表里同名条目重复。
 *
 * 网关侧已按 `(kind, 归一化 label)` 折叠过能力目录，但本函数会在其后**再拼上
 * 客户端快捷命令**，且各组之间仍可能撞名（技能 vs MCP vs Agent 的 label 由不同
 * 来源决定）。这里验证出口那一层兜底确实生效，且判定标准与网关共用同一份实现。
 */

import { describe, expect, it } from 'vitest';
import type { CommandDescriptor } from '@openAwork/shared';
import { buildComposerSlashItems } from './composer-slash-items.js';

function command(label: string): CommandDescriptor {
  return {
    id: `cmd-${label}`,
    label,
    description: `${label} 的说明`,
    contexts: ['composer'],
    execution: 'server',
    action: { kind: 'compact_session' },
  };
}

describe('buildComposerSlashItems 去重', () => {
  it('同名技能只保留一条', () => {
    const items = buildComposerSlashItems({
      commandDescriptors: [],
      installedSkills: [
        { id: 'local-system:/root/.agents/skills/tdd', label: 'tdd', description: 'a' },
        { id: 'local-system:/root/.claude/skills/tdd', label: 'tdd', description: 'a' },
      ],
    });

    expect(items.filter((item) => item.label === 'tdd')).toHaveLength(1);
    // 全组同优先级 → 保留先出现者
    expect(items.find((item) => item.label === 'tdd')?.id).toBe(
      'skill:local-system:/root/.agents/skills/tdd',
    );
  });

  it('label 仅大小写/空格差异也算同名', () => {
    const items = buildComposerSlashItems({
      commandDescriptors: [],
      installedSkills: [
        {
          id: 'github:Await-d/agentdocs-orchestrator/agentdocs-orchestrator',
          label: 'Agentdocs Orchestrator',
          description: 'a',
        },
        {
          id: 'local-system:/root/.claude/skills/agentdocs-orchestrator',
          label: 'agentdocs-orchestrator',
          description: 'a',
        },
      ],
    });

    expect(items.filter((item) => item.source === 'skill')).toHaveLength(1);
  });

  it('跨组同名（技能 vs MCP）也被折叠，命令优先保留', () => {
    const items = buildComposerSlashItems({
      commandDescriptors: [command('/compact')],
      installedSkills: [{ id: 'skill-x', label: 'lsp', description: '技能' }],
      mcpServers: [{ id: 'mcp-lsp', kind: 'mcp', label: 'lsp', description: 'MCP' }],
    });

    const lspItems = items.filter((item) => item.label === 'lsp');
    expect(lspItems).toHaveLength(1);
    expect(lspItems[0]?.source).toBe('skill');
  });

  it('不同名字的条目全部保留，且顺序仍是 命令 → 技能 → 工具 → Agent → MCP', () => {
    const items = buildComposerSlashItems({
      commandDescriptors: [command('/compact')],
      installedSkills: [{ id: 'skill-a', label: 'alpha', description: 'a' }],
      agentTools: [{ name: 'bash', description: 'b' }],
      agents: [{ id: 'agent-1', kind: 'agent', label: 'hephaestus', description: 'h' }],
      mcpServers: [{ id: 'mcp-1', kind: 'mcp', label: 'grep_app', description: 'g' }],
    });

    expect(items.map((item) => item.source)).toEqual(['command', 'skill', 'tool', 'agent', 'mcp']);
  });

  it('空输入不抛错', () => {
    expect(buildComposerSlashItems({ commandDescriptors: [] })).toEqual([]);
  });

  it('能力条目插入高亮 token，语义指令留在 promptText 供发送时展开', () => {
    const items = buildComposerSlashItems({
      commandDescriptors: [],
      installedSkills: [{ id: 'skill-git', label: 'git-master', description: 'git 工作流' }],
      agentTools: [{ name: 'bash', description: '执行命令' }],
      agents: [{ id: 'agent-1', kind: 'agent', label: 'Hephaestus', description: '实现' }],
      mcpServers: [{ id: 'mcp-1', kind: 'mcp', label: 'grep app', description: '检索' }],
    });

    expect(items.find((item) => item.source === 'skill')).toMatchObject({
      token: '/git-master',
      insertText: '/git-master ',
      promptText: '使用技能「git-master」：',
    });
    expect(items.find((item) => item.source === 'tool')).toMatchObject({
      token: '/bash',
      insertText: '/bash ',
      promptText: '使用 Agent 工具「bash」：',
    });
    expect(items.find((item) => item.source === 'agent')).toMatchObject({
      token: '/Hephaestus',
      insertText: '/Hephaestus ',
      promptText: '使用 Agent「Hephaestus」：',
    });
    expect(items.find((item) => item.source === 'mcp')).toMatchObject({
      token: '/grep-app',
      insertText: '/grep-app ',
      promptText: '使用 MCP「grep app」：',
    });
  });

  it('hidden 内部指令不进入菜单候选，可见指令保留', () => {
    const hiddenCommand: CommandDescriptor = {
      id: 'slash-internal',
      label: '/internal',
      description: '内部工作流指令',
      contexts: ['composer'],
      execution: 'server',
      action: { kind: 'generate_handoff' },
      hidden: true,
    };
    const visibleCommand: CommandDescriptor = {
      ...hiddenCommand,
      id: 'slash-visible',
      label: '/visible',
      hidden: false,
    };

    const items = buildComposerSlashItems({
      commandDescriptors: [hiddenCommand, visibleCommand],
    });

    expect(items.map((item) => item.id)).toEqual(['slash-visible']);
    expect(items.map((item) => item.label)).toEqual(['/visible']);
  });
});
