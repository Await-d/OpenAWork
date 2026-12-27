/**
 * 执行层任务完成后，由网关自动把 `.agentdocs/tasks.md` 中对应任务勾选为 `[x]`。
 *
 * 背景：
 *   - executor 的 ownedPaths 写前守卫禁止它修改职责外的 `.agentdocs/tasks.md`
 *     （否则并行任务会互相覆盖共享任务清单）；
 *   - 但任务完成事实必须继续回填到工作区 tasks.md，否则 PM2 重派/断点续跑与
 *     用户看到的任务清单会长期停在 `- [ ]`。
 *
 * 因此把「任务完成 → tasks.md 勾选」收口到网关：handoff 确认完成后同步更新
 * tasks artifact 与工作区文件（单进程同步执行，避免并行完成时读改写竞态）。
 */

import { sqliteGet, sqliteRun } from '../../infra/db.js';
import { writeTeamArtifactWorkspaceFile } from './artifact-workspace-files.js';

interface HandoffPayloadShape {
  taskMarkers?: unknown;
  artifactRefs?: unknown;
  taskId?: unknown;
}

function readPayloadObject(payload: unknown): HandoffPayloadShape | null {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload
    : null;
}

function readTaskIdFromPayload(payload: unknown): string | null {
  const record = readPayloadObject(payload);
  if (!record) return null;
  const markers = record.taskMarkers;
  if (typeof markers === 'object' && markers !== null && !Array.isArray(markers)) {
    const taskId =
      typeof (markers as Record<string, unknown>)['taskId'] === 'string'
        ? ((markers as Record<string, unknown>)['taskId'] as string).trim()
        : '';
    if (taskId) return taskId;
  }
  if (typeof record.taskId === 'string' && record.taskId.trim().length > 0) {
    return record.taskId.trim();
  }
  return null;
}

function readTasksArtifactIdFromPayload(payload: unknown): string | null {
  const record = readPayloadObject(payload);
  if (!record) return null;
  const refs = record.artifactRefs;
  if (typeof refs === 'object' && refs !== null && !Array.isArray(refs)) {
    const tasksId =
      typeof (refs as Record<string, unknown>)['tasksId'] === 'string'
        ? ((refs as Record<string, unknown>)['tasksId'] as string).trim()
        : '';
    if (tasksId) return tasksId;
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function updateTaskCheckboxState(
  content: string,
  taskId: string,
  checked: boolean,
): { changed: boolean; content: string } {
  const normalizedTaskId = taskId.trim();
  if (!normalizedTaskId) return { changed: false, content };
  const pattern = new RegExp(
    `^(\\s*-\\s*\\[)([ xX])(\\]\\s*${escapeRegExp(normalizedTaskId)}\\b.*)$`,
    'im',
  );
  const match = pattern.exec(content);
  if (!match) return { changed: false, content };
  const currentChecked = (match[2] ?? '').toLowerCase() === 'x';
  if (currentChecked === checked) return { changed: false, content };
  const end = match.index + match[0].length;
  const nextState = checked ? 'x' : ' ';
  const updated = `${content.slice(0, match.index)}${match[1]}${nextState}${match[3]}${content.slice(end)}`;
  return { changed: true, content: updated };
}

export function markTaskCheckboxCompleted(
  content: string,
  taskId: string,
): { changed: boolean; content: string } {
  return updateTaskCheckboxState(content, taskId, true);
}

export function markTaskCheckboxPending(
  content: string,
  taskId: string,
): { changed: boolean; content: string } {
  return updateTaskCheckboxState(content, taskId, false);
}

/**
 * handoff 进入 completed 后调用：把对应 taskId 勾选到 tasks artifact 与工作区 tasks.md。
 * 同步执行（SQLite + 同步文件写），避免多个 executor 同时完成时互相覆盖。
 */
export function markCompletedTaskInWorkspaceTasks(input: {
  userId: string;
  fromSessionId: string;
  payload: unknown;
}): boolean {
  const taskId = readTaskIdFromPayload(input.payload);
  if (!taskId) return false;
  // 自动补的独立评审 / 降级综合任务不是 tasks.md 中的条目，不写勾选。
  if (taskId === 'T-REVIEW' || taskId === 'fallback-dispatch') return false;
  const tasksArtifactId = readTasksArtifactIdFromPayload(input.payload);
  if (!tasksArtifactId) return false;

  const artifact = sqliteGet<{ content: string }>(
    `SELECT content FROM artifacts WHERE id = ? AND user_id = ? LIMIT 1`,
    [tasksArtifactId, input.userId],
  );
  if (!artifact?.content) return false;
  const result = markTaskCheckboxCompleted(artifact.content, taskId);
  if (!result.changed) return false;

  sqliteRun(
    `UPDATE artifacts SET content = ?, updated_at = datetime('now')
      WHERE id = ? AND user_id = ?`,
    [result.content, tasksArtifactId, input.userId],
  );
  writeTeamArtifactWorkspaceFile({
    sessionId: input.fromSessionId,
    phase: 'tasks',
    content: result.content,
  });
  return true;
}

/**
 * 语义质量评审退回重派时，把将被重新执行的任务勾选从 `[x]` 重置为 `[ ]`，
 * 避免工作区任务清单错误显示为已完成；任务重新完成后由上面的完成回填再次勾选。
 */
export function resetTasksForRedispatch(input: {
  userId: string;
  sessionId: string;
  tasksArtifactId: string;
  taskIds: readonly string[];
}): { changed: boolean; content: string | null } {
  const artifact = sqliteGet<{ content: string }>(
    `SELECT content FROM artifacts WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.tasksArtifactId, input.userId],
  );
  if (!artifact?.content) return { changed: false, content: null };
  let content = artifact.content;
  let changed = false;
  for (const taskId of input.taskIds) {
    if (!taskId || taskId === 'T-REVIEW' || taskId === 'fallback-dispatch') continue;
    const result = markTaskCheckboxPending(content, taskId);
    if (result.changed) {
      content = result.content;
      changed = true;
    }
  }
  if (!changed) return { changed: false, content };
  sqliteRun(
    `UPDATE artifacts SET content = ?, updated_at = datetime('now')
      WHERE id = ? AND user_id = ?`,
    [content, input.tasksArtifactId, input.userId],
  );
  writeTeamArtifactWorkspaceFile({
    sessionId: input.sessionId,
    phase: 'tasks',
    content,
  });
  return { changed: true, content };
}
