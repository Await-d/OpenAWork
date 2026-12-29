import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sqliteGet, sqliteRun, sqliteTransaction } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { parseAllTasks, validateParsedTasks } from '../capability/dispatch-package.js';
import {
  validatePlanOutput,
  validateSpecOutput,
  validateTasksOutput,
} from '../capability/planning-validation.js';
import { setSubstate, SUBSTATES_C } from '../store/substate-store.js';
import { writeTeamArtifactWorkspaceFile } from './artifact-workspace-files.js';

const WORKSPACE_SPEC_FILE = join('.agentdocs', 'spec.md');
const WORKSPACE_PLAN_FILE = join('.agentdocs', 'plan.md');
const WORKSPACE_TASKS_FILE = join('.agentdocs', 'tasks.md');

async function readWorkspaceText(
  workspaceRoot: string,
  relativePath: string,
): Promise<string | null> {
  try {
    const content = await readFile(join(workspaceRoot, relativePath), 'utf8');
    return content.trim().length > 0 ? content : null;
  } catch {
    return null;
  }
}

/**
 * 归一化旧版工作区 tasks.md，使其满足当前 PM1/PM2 的 Planning Contract：
 *   - `**验收标准**` → `**验收**`
 *   - 每个任务块补齐 `**验证**` 字段（缺失时在 `**依赖**` 前插入）
 *   - 缺失 `**依赖**` 时补 `**依赖**：无`
 *
 * 归一到 artifact 副本后会同步写回工作区 tasks.md（仅补齐校验字段，不改变任务语义/依赖/验收内容）。
 */
export function normalizeWorkspaceTasksForAdoption(content: string): string {
  const normalized = content.replace(/\*\*验收标准\*\*/g, '**验收**');
  const lines = normalized.split('\n');
  const result: string[] = [];
  let block: string[] = [];
  let inTask = false;

  const flushBlock = (): void => {
    if (!inTask) return;
    const joined = block.join('\n');
    if (!/\*\*验收\*\*/.test(joined)) {
      block.push('  **验收**：满足任务目标中声明的预期结果。');
    }
    if (!/\*\*验证\*\*/.test(joined)) {
      const depIndex = block.findIndex((line) => /^\s*\*\*依赖\*\*/.test(line));
      const verifyLine =
        '  **验证**：按验收标准执行检查并记录证据（文档任务用只读核对，不运行测试/构建）。';
      if (depIndex >= 0) {
        block.splice(depIndex, 0, verifyLine);
      } else {
        block.push(verifyLine);
      }
    }
    if (!/\*\*依赖\*\*/.test(joined) && !/\[DEPS:/i.test(joined)) {
      block.push('  **依赖**：无');
    }
    result.push(...block);
    block = [];
    inTask = false;
  };

  for (const line of lines) {
    if (/^\s*-\s*\[[ xX]\]\s*T\d+\b/i.test(line)) {
      flushBlock();
      inTask = true;
      block.push(line);
      continue;
    }
    if (
      inTask &&
      (/^##\s/.test(line) || /^---\s*$/.test(line) || /^\*\*检查点\*\*/.test(line.trim()))
    ) {
      flushBlock();
      result.push(line);
      continue;
    }
    if (inTask) {
      block.push(line);
    } else {
      result.push(line);
    }
  }
  flushBlock();
  const joinedResult = result.join('\n');
  return /\*\*检查点\*\*/.test(joinedResult)
    ? joinedResult
    : `${joinedResult}\n\n**检查点**：所有任务可独立验证\n`;
}

export async function readWorkspacePlanningArtifacts(workspaceRoot: string): Promise<{
  planContent: string;
  specContent: string;
  tasksContent: string;
} | null> {
  const [specContent, planContent, rawTasks] = await Promise.all([
    readWorkspaceText(workspaceRoot, WORKSPACE_SPEC_FILE),
    readWorkspaceText(workspaceRoot, WORKSPACE_PLAN_FILE),
    readWorkspaceText(workspaceRoot, WORKSPACE_TASKS_FILE),
  ]);
  if (!specContent || !planContent || !rawTasks) return null;
  return {
    planContent,
    specContent,
    tasksContent: normalizeWorkspaceTasksForAdoption(rawTasks),
  };
}

/**
 * 自动同步工作区 `.agentdocs` 最新规划产物到当前会话的 DB artifacts。
 *
 * 网关在 executor handoff 完成时自动勾选 `.agentdocs/tasks.md` 的 `[x]`（见
 * `workspace-task-completion.ts`）；用户也可能手工修正真实仓库路径或补充说明。
 * PM2 重派时若只用首次派发落库的旧 artifact，就会拿错误路径/已完成状态重新派发，
 * 形成「永远从第一层重跑」的假死循环。这里在工作区内容通过 Planning Contract
 * 校验时自动回写 artifact，确保层级自动推进基于最新事实。
 */
export async function syncWorkspacePlanningArtifacts(input: {
  tasksArtifactId: string;
  specArtifactId?: string | null;
  planArtifactId?: string | null;
  userId: string;
  workspaceRoot: string;
}): Promise<{
  changed: boolean;
  planContent: string;
  specContent: string;
  tasksContent: string;
} | null> {
  const files = await readWorkspacePlanningArtifacts(input.workspaceRoot);
  if (!files) return null;
  if (
    !validateSpecOutput(files.specContent).ok ||
    !validatePlanOutput(files.planContent).ok ||
    !validateTasksOutput(files.tasksContent).ok
  ) {
    return null;
  }
  const parsedTasks = parseAllTasks(files.tasksContent);
  if (parsedTasks.length === 0 || validateParsedTasks(parsedTasks).length > 0) {
    return null;
  }
  let changed = false;
  const syncArtifact = (artifactId: string | null | undefined, content: string): void => {
    if (!artifactId) return;
    const current = sqliteGet<{ content: string }>(
      `SELECT content FROM artifacts WHERE id = ? AND user_id = ? LIMIT 1`,
      [artifactId, input.userId],
    );
    if (!current || current.content === content) return;
    sqliteRun(
      `UPDATE artifacts SET content = ?, updated_at = datetime('now')
        WHERE id = ? AND user_id = ?`,
      [content, artifactId, input.userId],
    );
    changed = true;
  };
  syncArtifact(input.specArtifactId ?? null, files.specContent);
  syncArtifact(input.planArtifactId ?? null, files.planContent);
  syncArtifact(input.tasksArtifactId, files.tasksContent);
  return {
    changed,
    planContent: files.planContent,
    specContent: files.specContent,
    tasksContent: files.tasksContent,
  };
}

/**
 * PM1 接管工作区已有 `.agentdocs/spec.md | plan.md | tasks.md`：
 * 直接写入当前 PM1 会话的 artifacts 表并回填 handoff result_json，跳过重新规划。
 * 校验失败 / 文件缺失时返回 null，调用方回退正常 artifact-chain 规划。
 */
export async function adoptWorkspacePlanningArtifacts(input: {
  handoffId: string;
  rewrittenIntent: string;
  sessionId: string;
  teamWorkspaceId: string | null;
  userId: string;
  workspaceRoot: string;
}): Promise<{
  planArtifactId: string;
  specArtifactId: string;
  tasksArtifactId: string;
} | null> {
  const files = await readWorkspacePlanningArtifacts(input.workspaceRoot);
  if (!files) return null;

  const handoffRow = sqliteGet<{ id: string }>(
    'SELECT id FROM handoff_records WHERE id = ? LIMIT 1',
    [input.handoffId],
  );
  if (!handoffRow) return null;

  const specValidation = validateSpecOutput(files.specContent);
  const planValidation = validatePlanOutput(files.planContent);
  const tasksValidation = validateTasksOutput(files.tasksContent);
  const parsedTasks = parseAllTasks(files.tasksContent);
  const parsedIssues = validateParsedTasks(parsedTasks);
  if (
    !specValidation.ok ||
    !planValidation.ok ||
    !tasksValidation.ok ||
    parsedTasks.length === 0 ||
    parsedIssues.length > 0
  ) {
    logGatewayWarn('[workspace-artifact-adoption] 工作区产物未通过规划校验，回退正常规划', {
      handoffId: input.handoffId,
      planIssues: planValidation.failed,
      specIssues: specValidation.failed,
      tasksIssues: [...tasksValidation.failed, ...parsedIssues],
    });
    return null;
  }

  const insertArtifact = (
    phase: 'spec' | 'plan' | 'tasks',
    title: string,
    content: string,
    parentArtifactId: string | null,
  ): string => {
    const id = randomUUID();
    sqliteRun(
      `INSERT INTO artifacts (
         id, session_id, user_id, type, title, content, version,
         phase, team_workspace_id, parent_artifact_id
       ) VALUES (?, ?, ?, 'markdown', ?, ?, 1, ?, ?, ?)`,
      [
        id,
        input.sessionId,
        input.userId,
        title,
        content,
        phase,
        input.teamWorkspaceId,
        parentArtifactId,
      ],
    );
    return id;
  };

  const artifactIds = sqliteTransaction(() => {
    const specArtifactId = insertArtifact(
      'spec',
      `spec: ${input.rewrittenIntent.slice(0, 60)}`,
      files.specContent,
      null,
    );
    const planArtifactId = insertArtifact(
      'plan',
      `plan: ${input.rewrittenIntent.slice(0, 60)}`,
      files.planContent,
      specArtifactId,
    );
    const tasksArtifactId = insertArtifact(
      'tasks',
      `tasks: ${input.rewrittenIntent.slice(0, 60)}`,
      files.tasksContent,
      planArtifactId,
    );
    sqliteRun(
      `UPDATE handoff_records
          SET result_json = ?, updated_at = datetime('now')
        WHERE id = ?`,
      [
        JSON.stringify({
          adoptedFromWorkspace: true,
          planArtifactId,
          specArtifactId,
          tasksArtifactId,
        }),
        input.handoffId,
      ],
    );
    return { planArtifactId, specArtifactId, tasksArtifactId };
  });
  // 同步归一化后的 tasks.md 到工作区，保持 DB artifact 与文件一致。
  writeTeamArtifactWorkspaceFile({
    sessionId: input.sessionId,
    phase: 'tasks',
    content: files.tasksContent,
  });
  setSubstate({
    sessionId: input.sessionId,
    substate: SUBSTATES_C.COMPLETED,
    userId: input.userId,
    roleLayer: 'pm1',
  });

  return artifactIds;
}
