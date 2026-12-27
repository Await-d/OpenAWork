/**
 * team-init-step-helpers · 步骤执行共用辅助
 *
 * 提供目标文本规范化、前序步骤结果读取，以及把初始化产物写成待确认记忆提议的
 * 副作用封装（261101：自动路径不直接落正式记忆，统一产生 origin=team_init 提议）。
 */

import type { TeamInitStepKey } from '@openAwork/shared';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { createMemoryProposal } from '../../memory/governance/memory-proposal-store.js';
import { scanMemoryWriteContent } from '../../memory/memory-security-scanner.js';
import { validateWorkspacePath } from '../../workspace/workspace-paths.js';
import type { TeamInitSessionContext } from './team-init-store.js';

const MAX_TASK_GOAL_CHARS = 1000;
export const TEAM_INIT_PROJECT_MEMORY_DIGEST_KEY = 'team-init:project-memory-digest';
export const TEAM_INIT_ARCHITECTURE_SUMMARY_KEY = 'team-init:architecture-summary';
export const TEAM_INIT_SCAFFOLD_MEMORY_KEY = 'team-init:scaffold-memory';

export function normalizeTaskGoal(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized) return null;
  return normalized.slice(0, MAX_TASK_GOAL_CHARS);
}

/**
 * 团队初始化产物 → 待确认提议。
 *
 * 261101：初始化步骤是**自动 / 后台**路径，不得静默写正式记忆；这里改为创建
 * `origin: 'team_init'` 的提议，确认后才落库。作用域归入团队工作区。
 */
export function syncTeamInitKnowledge(input: {
  ctx: TeamInitSessionContext;
  key: string;
  value: string | null | undefined;
  priority: number;
  label: string;
}): void {
  const value = input.value?.trim();
  if (!value) return;

  const teamWorkspaceId = input.ctx.teamWorkspaceId?.trim();
  if (!teamWorkspaceId) {
    console.warn(`[team-init-runner] ${input.label} 提议跳过：缺少 teamWorkspaceId`);
    return;
  }

  const workspaceRoot = input.ctx.workingDirectory
    ? validateWorkspacePath(input.ctx.workingDirectory)
    : null;

  for (const [field, fieldValue] of [
    ['key', input.key],
    ['value', value],
  ] as const) {
    const scan = scanMemoryWriteContent(fieldValue);
    if (!scan.ok) {
      console.warn(
        `[team-init-runner] ${input.label} 提议被安全扫描拦截：${field} ${scan.reason ?? 'blocked'}`,
      );
      return;
    }
  }

  try {
    createMemoryProposal({
      userId: input.ctx.userId,
      action: 'create',
      scope: { type: 'team', id: teamWorkspaceId },
      payload: {
        type: 'project_context',
        key: input.key,
        value,
        priority: input.priority,
        confidence: 1,
        roleLayers: null,
        teamWorkspaceId,
        workspaceRoot,
      },
      origin: 'team_init',
      reason: `团队初始化：${input.label}（待确认）。`,
    });
  } catch (error) {
    logGatewayWarn(
      `[team-init-runner] ${input.label} 提议创建失败，初始化步骤继续：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** 从 ctx 已完成的步骤里取某步的 result（供后续步骤复用前序产物）。 */
export function priorStepResult(
  ctx: TeamInitSessionContext,
  key: TeamInitStepKey,
): Record<string, unknown> | null {
  const step = ctx.teamInit?.steps.find((s) => s.key === key);
  return (step?.result as Record<string, unknown> | undefined) ?? null;
}
