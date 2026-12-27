import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { parseTaskLine } from '../handoff/capability/dispatch-package.js';

export interface WorkspaceTaskItem {
  id: string;
  title: string;
  completed: boolean;
}

export interface WorkspaceTaskSnapshot {
  tasksFile: string;
  totalTaskCount: number;
  completedTaskCount: number;
  pendingTaskCount: number;
  completedTasks: WorkspaceTaskItem[];
  pendingTasks: WorkspaceTaskItem[];
  /** `.agentdocs/*.md` 中已存在的规划产物文件名（如 spec.md / plan.md / tasks.md）。 */
  artifactFiles: string[];
}

export function parseWorkspaceTasksContent(content: string): WorkspaceTaskItem[] {
  const tasks: WorkspaceTaskItem[] = [];
  for (const line of content.split('\n')) {
    const match = /^\s*-\s*\[([ xX])\]\s*(T\d+)\b/i.exec(line);
    if (!match) continue;
    const parsed = parseTaskLine(line);
    if (!parsed) continue;
    tasks.push({
      completed: match[1] !== ' ',
      id: parsed.taskId,
      title: parsed.title,
    });
  }
  return tasks;
}

/**
 * 自动读取工作区 `.agentdocs/tasks.md`（以及 `.agentdocs/` 下已存在的规划产物）。
 *
 * 新开会话时 DB 里的任务图 / handoff 是空的，但工作区可能已有上一轮会话留下的
 * 任务清单（如 T001~T015）。团队路由与状态快照必须能识别这份工作区事实，不能
 * 只依赖当前会话的数据库投影。读不到 / 解析不到时返回 null，不影响原有流程。
 */
export async function readWorkspaceTaskSnapshot(
  workspaceRoot: string,
): Promise<WorkspaceTaskSnapshot | null> {
  const tasksFile = join(workspaceRoot, '.agentdocs', 'tasks.md');
  let content: string;
  try {
    content = await fs.readFile(tasksFile, 'utf8');
  } catch {
    return null;
  }
  const tasks = parseWorkspaceTasksContent(content);
  if (tasks.length === 0) return null;

  let artifactFiles: string[] = [];
  try {
    const entries = await fs.readdir(join(workspaceRoot, '.agentdocs'), { withFileTypes: true });
    artifactFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    artifactFiles = [];
  }

  const pendingTasks = tasks.filter((task) => !task.completed);
  const completedTasks = tasks.filter((task) => task.completed);
  return {
    artifactFiles,
    completedTaskCount: completedTasks.length,
    completedTasks,
    pendingTaskCount: pendingTasks.length,
    pendingTasks,
    tasksFile: '.agentdocs/tasks.md',
    totalTaskCount: tasks.length,
  };
}

export function formatWorkspaceTaskSnapshotForPrompt(
  snapshot: WorkspaceTaskSnapshot,
  options: { maxTasks?: number } = {},
): string {
  const maxTasks = options.maxTasks ?? 8;
  const lines = [
    `工作区 ${snapshot.tasksFile} 识别到任务 ${snapshot.totalTaskCount} 个：已完成 ${snapshot.completedTaskCount} 个，未完成 ${snapshot.pendingTaskCount} 个。`,
  ];
  if (snapshot.pendingTasks.length > 0) {
    lines.push('未完成任务：');
    for (const [index, task] of snapshot.pendingTasks.slice(0, maxTasks).entries()) {
      lines.push(`${index + 1}. ${task.id} ${task.title.slice(0, 160)}`);
    }
    if (snapshot.pendingTasks.length > maxTasks) {
      lines.push(`- 另有 ${snapshot.pendingTasks.length - maxTasks} 个未完成任务已省略。`);
    }
  }
  if (snapshot.artifactFiles.length > 0) {
    lines.push(
      `已有规划产物：${snapshot.artifactFiles.map((file) => `.agentdocs/${file}`).join('、')}`,
    );
  }
  return lines.join('\n');
}
