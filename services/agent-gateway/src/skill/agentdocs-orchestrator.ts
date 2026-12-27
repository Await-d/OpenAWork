/**
 * 解析当前会话 effective skill 中的 `agentdocs-orchestrator` 正文。
 *
 * 团队 PM1 规划走非流式 LLM 调用，没有 `skill` 工具可调用；这里复用与
 * `skill` 工具相同的 effective skill 解析结果（已考虑 workspace 选择、会话覆盖、
 * 用户禁用与 `metadata.requestedSkills`），把已启用技能的 `descriptionForModel`
 * 正文交给规划系统提示。技能未安装 / 被用户禁用 / 无正文时返回 null，调用方
 * 仍会使用内置合同片段，不阻塞规划。
 */

import { logGatewayWarn } from '../infra/gateway-logger.js';
import { getEffectiveSkillsForSession } from './skill-selection-context.js';
import {
  AGENTDOCS_ORCHESTRATOR_SKILL_NAME,
  MAX_AGENTDOCS_ORCHESTRATOR_SKILL_CHARS,
} from '../team-phase-c-content/agentdocs-orchestrator-contract.js';

function normalizeSkillName(value: unknown): string {
  return typeof value === 'string'
    ? value
        .trim()
        .toLowerCase()
        .replace(/[\s_]+/g, '-')
    : '';
}

/** `agentdocs-orchestrator` / `github:owner/repo/agentdocs-orchestrator` 等形态统一命中。 */
export function isAgentdocsOrchestratorSkillName(value: unknown): boolean {
  const normalized = normalizeSkillName(value);
  if (normalized.length === 0) return false;
  return (
    normalized === AGENTDOCS_ORCHESTRATOR_SKILL_NAME ||
    normalized.endsWith(`/${AGENTDOCS_ORCHESTRATOR_SKILL_NAME}`) ||
    normalized.endsWith(`:${AGENTDOCS_ORCHESTRATOR_SKILL_NAME}`)
  );
}

export function resolveAgentdocsOrchestratorSkillContent(sessionId: string): string | null {
  try {
    const effective = getEffectiveSkillsForSession(sessionId);
    if (!effective || effective.length === 0) return null;
    for (const entry of effective) {
      if (!entry.enabled) continue;
      const names = [
        entry.skillId,
        entry.manifest?.id,
        entry.manifest?.name,
        entry.manifest?.displayName,
      ];
      if (!names.some(isAgentdocsOrchestratorSkillName)) continue;
      const content = entry.manifest?.descriptionForModel?.trim() ?? '';
      if (content.length === 0) continue;
      return content.slice(0, MAX_AGENTDOCS_ORCHESTRATOR_SKILL_CHARS);
    }
  } catch (err) {
    logGatewayWarn(
      `[agentdocs-orchestrator] 解析会话技能正文失败（降级用内置合同）：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return null;
}
