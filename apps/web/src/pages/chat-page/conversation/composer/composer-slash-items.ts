import { dedupeCapabilitiesByLabel, formatCanonicalRole } from '@openAwork/shared';
import type { CommandDescriptor } from '@openAwork/shared';
import type {
  ComposerAgentTool,
  ComposerCapabilityItem,
  InstalledComposerSkill,
  SlashCommandItem,
} from '../../../../components/conversation-runtime/messages/support.js';
import { toComposerSlashToken } from '../../../../components/conversation-runtime/messages/support.js';
import { createServerSlashCommandItem } from './server-command-item.js';

function describeCapability(agent: ComposerCapabilityItem): string {
  const canonicalRole = agent.canonicalRole ? formatCanonicalRole(agent.canonicalRole) : null;
  return canonicalRole ? `${agent.description} · 规范角色：${canonicalRole}` : agent.description;
}

interface BuildComposerSlashItemsParams {
  agents?: ComposerCapabilityItem[];
  agentTools?: ComposerAgentTool[];
  commandDescriptors: CommandDescriptor[];
  installedSkills?: InstalledComposerSkill[];
  mcpServers?: ComposerCapabilityItem[];
}

export function buildComposerSlashItems(params: BuildComposerSlashItemsParams): SlashCommandItem[] {
  // hidden 指令（start-work gate、ULW 验证等内部工作流指令）只留在命令注册表里
  // 供精确输入 / 内部流程执行，不进入 `/` 菜单候选。
  const commandItems = params.commandDescriptors
    .filter((command) => command.hidden !== true)
    .map((command) => createServerSlashCommandItem(command));

  const skillItems = (params.installedSkills ?? []).map<SlashCommandItem>((skill) => {
    const token = toComposerSlashToken(skill.label) || toComposerSlashToken(skill.id);
    return {
      id: `skill:${skill.id}`,
      kind: 'slash',
      source: 'skill',
      type: 'insert',
      label: skill.label,
      description: skill.description,
      badgeLabel: skill.source === 'reference' ? '参考技能' : '技能',
      token,
      insertText: `${token} `,
      promptText: `使用技能「${skill.label}」：`,
      onSelect: async () => undefined,
    };
  });

  const toolItems = (params.agentTools ?? []).map<SlashCommandItem>((tool) => {
    const token = toComposerSlashToken(tool.name);
    return {
      id: `tool:${tool.name}`,
      kind: 'slash',
      source: 'tool',
      type: 'insert',
      label: tool.name,
      description: tool.description,
      badgeLabel: '工具',
      token,
      insertText: `${token} `,
      promptText: `使用 Agent 工具「${tool.name}」：`,
      onSelect: async () => undefined,
    };
  });

  const agentItems = (params.agents ?? []).map<SlashCommandItem>((agent) => {
    const token = toComposerSlashToken(agent.label) || toComposerSlashToken(agent.id);
    return {
      id: `agent:${agent.id}`,
      kind: 'slash',
      source: 'agent',
      type: 'insert',
      label: agent.label,
      description: describeCapability(agent),
      badgeLabel: agent.source === 'custom' ? '自定义Agent' : '内置Agent',
      token,
      insertText: `${token} `,
      promptText: `使用 Agent「${agent.label}」：`,
      onSelect: async () => undefined,
    };
  });

  const mcpItems = (params.mcpServers ?? []).map<SlashCommandItem>((mcp) => {
    const token = toComposerSlashToken(mcp.label) || toComposerSlashToken(mcp.id);
    return {
      id: `mcp:${mcp.id}`,
      kind: 'slash',
      source: 'mcp',
      type: 'insert',
      label: mcp.label,
      description: mcp.description,
      badgeLabel: mcp.source === 'reference' ? '参考MCP' : 'MCP',
      token,
      insertText: `${token} `,
      promptText: `使用 MCP「${mcp.label}」：`,
      onSelect: async () => undefined,
    };
  });

  // 兜底去重：网关侧已按同一判定标准折叠过能力目录，但这里还会再拼上客户端
  // 快捷命令（/dispatch 等），并且不同 kind 之间仍可能撞名。用同一份 shared
  // 实现收口（分组键 = kind + 归一化 label），保证「界面展示」这一环不再出现
  // 同名双行。全组同优先级 → 保留先出现者，即命令 → 技能 → 工具 → Agent → MCP。
  return dedupeCapabilitiesByLabel([
    ...commandItems,
    ...skillItems,
    ...toolItems,
    ...agentItems,
    ...mcpItems,
  ]);
}
