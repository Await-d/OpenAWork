/**
 * 团队产物 → 工作区 `.agentdocs/*.md` 落盘。
 *
 * 背景：PM1 产出的 spec / plan / tasks 只写进了 `artifacts` 表（`createArtifact` /
 * `submit_artifact`），工作区目录里什么都没有 —— 于是：
 *   - 文件 tab（`/workspace/tree` 读盘）永远是空的，用户看不到规划文档；
 *   - `/converge` 读的是 `<workspaceRoot>/.agentdocs/spec.md|plan.md|tasks.md`，
 *     一直报「未找到 spec/plan/tasks 产物」；
 *   - 下游 executor / 评审用 read 工具也找不到这些文档。
 *
 * 这里在产物创建时同步落一份 markdown 到 `<workspaceRoot>/.agentdocs/<phase>.md`，
 * 并在网关启动时给历史产物补写一次（只补缺失文件，不覆盖用户手改过的内容）。
 */

import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sqliteAll } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { resolveRealPathClamped } from '../../workspace/workspace-path-tiers.js';
import { isPathWithinRoot } from '../../workspace/workspace-paths.js';
import { getSessionWorkspaceResolution } from '../../workspace/workspace-safety.js';
import { publishWorkspaceFilesDirtyForSession } from '../../workspace/workspace-files-events-bus.js';

/** 与 `/converge` 约定的目录保持一致。 */
export const TEAM_ARTIFACT_DOCS_DIR = '.agentdocs';

const PHASE_FILE_NAMES: Readonly<Record<string, string>> = {
  spec: 'spec.md',
  plan: 'plan.md',
  tasks: 'tasks.md',
  review_report: 'review-report.md',
  review: 'review.md',
};

/**
 * 把任务编号收敛成安全文件名片段：只保留字母数字 / `_` / `-`，防止任务编号里的
 * `/`、`..` 等字符改变目标路径或逃出 `.agentdocs`。
 */
function sanitizeTaskIdForFileName(taskId: string | null | undefined): string | null {
  if (typeof taskId !== 'string') return null;
  const cleaned = taskId
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * 解析产物落盘文件名。
 *
 * `review_report` 由 PM2 架构评审与各任务 reviewer 共用 phase：不传 `taskId` 时
 * 使用聚合文件名 `review-report.md`；传入 `taskId` 时写成
 * `review-report-<taskId>.md`，避免并行 reviewer 互相覆盖（也避免覆盖 PM2 的
 * 架构评审报告）。
 */
export function resolveTeamArtifactFileName(
  phase: string | null | undefined,
  options: { taskId?: string | null } = {},
): string | null {
  if (!phase) {
    return null;
  }
  if (phase === 'review_report') {
    const safeTaskId = sanitizeTaskIdForFileName(options.taskId);
    if (safeTaskId) {
      return `review-report-${safeTaskId}.md`;
    }
  }
  return PHASE_FILE_NAMES[phase] ?? null;
}

/** 会话绑定的本地工作区根；SSH 远端工作区不落本地（与 task-graph 的远端分支同口径）。 */
function resolveLocalWorkspaceRoot(sessionId: string): string | null {
  const resolution = getSessionWorkspaceResolution(sessionId);
  if (!resolution || resolution.remote) {
    return null;
  }
  return resolution.path;
}

export interface WriteTeamArtifactFileInput {
  sessionId: string;
  phase: string | null | undefined;
  content: string;
  /** 任务编号：`review_report` 按任务分文件（`review-report-<taskId>.md`），避免并行覆盖。 */
  taskId?: string | null;
  /** true：目标文件已存在时跳过（历史补写用，避免覆盖用户手改的文档）。 */
  onlyIfMissing?: boolean;
}

/**
 * 把一份团队产物写成工作区 `.agentdocs/<phase>.md`。
 *
 * 失败只告警、不抛错：产物已经入库，落盘是增强能力，不能让产物创建失败。
 * 返回写入（或已存在）的文件路径；未映射的 phase / 远端工作区 / 写失败返回 null。
 */
function readLstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

export function writeTeamArtifactWorkspaceFile(input: WriteTeamArtifactFileInput): string | null {
  const fileName = resolveTeamArtifactFileName(input.phase, { taskId: input.taskId });
  if (!fileName) {
    return null;
  }
  const workspaceRoot = resolveLocalWorkspaceRoot(input.sessionId);
  if (!workspaceRoot || !existsSync(workspaceRoot)) {
    return null;
  }
  const dir = join(workspaceRoot, TEAM_ARTIFACT_DOCS_DIR);
  const filePath = join(dir, fileName);
  try {
    const rootStat = statSync(workspaceRoot);
    if (!rootStat.isDirectory()) {
      logGatewayWarn('[team-artifact] 工作区根目录不是目录，跳过落盘', { workspaceRoot });
      return null;
    }
    const realRoot = realpathSync.native(workspaceRoot);

    let dirStat = readLstatOrNull(dir);
    if (dirStat) {
      if (dirStat.isSymbolicLink()) {
        logGatewayWarn('[team-artifact] 拒绝写入符号链接 .agentdocs 目录', { dir });
        return null;
      }
      if (!dirStat.isDirectory()) {
        logGatewayWarn('[team-artifact] .agentdocs 不是目录，跳过落盘', { dir });
        return null;
      }
      const realDir = realpathSync.native(dir);
      if (!isPathWithinRoot(realDir, realRoot)) {
        logGatewayWarn('[team-artifact] .agentdocs 解析路径越出工作区', { dir, realRoot });
        return null;
      }
    }

    const fileStat = readLstatOrNull(filePath);
    if (fileStat) {
      if (fileStat.isSymbolicLink()) {
        logGatewayWarn('[team-artifact] 拒绝写入符号链接目标文件', { filePath });
        return null;
      }
      if (!fileStat.isFile()) {
        logGatewayWarn('[team-artifact] 目标路径不是普通文件，跳过落盘', { filePath });
        return null;
      }
      const realFile = realpathSync.native(filePath);
      if (!isPathWithinRoot(realFile, realRoot)) {
        logGatewayWarn('[team-artifact] 目标文件解析路径越出工作区', { filePath, realRoot });
        return null;
      }
      if (input.onlyIfMissing) {
        return filePath;
      }
    } else {
      if (!dirStat) {
        mkdirSync(dir, { recursive: true });
        dirStat = readLstatOrNull(dir);
        if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          logGatewayWarn('[team-artifact] 创建后的 .agentdocs 目录不可信，跳过落盘', { dir });
          return null;
        }
        const realDir = realpathSync.native(dir);
        if (!isPathWithinRoot(realDir, realRoot)) {
          logGatewayWarn('[team-artifact] 创建后的 .agentdocs 解析路径越出工作区', {
            dir,
            realRoot,
          });
          return null;
        }
      }
      const clampedFilePath = resolveRealPathClamped(filePath);
      if (!clampedFilePath || !isPathWithinRoot(clampedFilePath, realRoot)) {
        logGatewayWarn('[team-artifact] 目标文件真实路径越出工作区', { filePath, realRoot });
        return null;
      }
    }

    const content = input.content.endsWith('\n') ? input.content : `${input.content}\n`;
    writeFileSync(filePath, content, 'utf8');
  } catch (error) {
    logGatewayWarn('[team-artifact] 产物落盘失败（不影响产物入库）', {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  // 让已打开的「文件」tab 收到脏标记并刷新（失败不影响写入结果）。
  try {
    publishWorkspaceFilesDirtyForSession({
      reason: 'http_write',
      sessionId: input.sessionId,
      workspaceRoot,
    });
  } catch {
    /* 广播是增强能力，忽略 */
  }
  return filePath;
}

/** 从 reviewer 产物标题 `review-report:<taskId>` 还原任务编号（架构评审标题为 Architecture Review）。 */
function readReviewTaskIdFromArtifactTitle(title: string | null): string | null {
  if (typeof title !== 'string') return null;
  const match = /^review-report\s*[:：]\s*(.+)$/i.exec(title.trim());
  const taskId = match?.[1]?.trim() ?? '';
  return taskId.length > 0 ? taskId : null;
}

/** 单次启动补写上限：防止大库启动时在 listen 之前同步遍历 / 写入过多历史产物。 */
export const TEAM_ARTIFACT_BACKFILL_DEFAULT_LIMIT = 2000;

export interface BackfillTeamArtifactOptions {
  /** 本次最多处理的 (session, phase) 组合数；默认 2000。 */
  limit?: number;
}

/**
 * 网关启动时给历史产物补写 `.agentdocs/*.md`。
 *
 * 每个 (session, phase) 只取最新一条（`review_report` 按标题区分任务，保留每任务最新一条）；
 * `onlyIfMissing` 保证用户手改过的文件不被覆盖。
 * 有界：用窗口函数在 SQL 内去重并 LIMIT，避免大库把所有产物正文读进内存。
 * 只补已存在的工作区目录，避免为已删除的工作区重新创建目录。
 * 任何异常都吞掉，只记日志 —— 补写失败不能阻塞网关启动。
 */
export function backfillTeamArtifactWorkspaceFiles(options: BackfillTeamArtifactOptions = {}): {
  written: number;
  scanned: number;
  truncated: boolean;
} {
  let scanned = 0;
  let written = 0;
  let truncated = false;
  try {
    const requestedLimit = Number.isFinite(options.limit)
      ? Math.floor(options.limit as number)
      : TEAM_ARTIFACT_BACKFILL_DEFAULT_LIMIT;
    const limit = Math.max(1, requestedLimit);
    const rows = sqliteAll<{
      session_id: string;
      phase: string | null;
      title: string | null;
      content: string;
    }>(
      `SELECT session_id, phase, title, content, created_at, id
         FROM (
           SELECT session_id,
                  phase,
                  title,
                  content,
                  created_at,
                  id,
                  ROW_NUMBER() OVER (
                    PARTITION BY session_id,
                                 phase,
                                 CASE
                                   WHEN phase = 'review_report' THEN COALESCE(title, '')
                                   ELSE ''
                                 END
                    ORDER BY datetime(created_at) DESC, id DESC
                  ) AS rn
             FROM artifacts
            WHERE phase IN ('spec', 'plan', 'tasks', 'review_report', 'review')
         )
        WHERE rn = 1
        ORDER BY datetime(created_at) DESC, id DESC
        LIMIT ?`,
      [limit + 1],
    );
    if (rows.length > limit) {
      truncated = true;
      rows.length = limit;
    }
    for (const row of rows) {
      const phase = row.phase;
      if (!phase) {
        continue;
      }
      scanned += 1;
      const workspaceRoot = resolveLocalWorkspaceRoot(row.session_id);
      const reviewTaskId =
        phase === 'review_report' ? readReviewTaskIdFromArtifactTitle(row.title) : null;
      const fileName = resolveTeamArtifactFileName(phase, { taskId: reviewTaskId });
      if (!workspaceRoot || !fileName || !existsSync(workspaceRoot)) {
        continue;
      }
      const filePath = join(workspaceRoot, TEAM_ARTIFACT_DOCS_DIR, fileName);
      if (existsSync(filePath)) {
        continue;
      }
      writeTeamArtifactWorkspaceFile({
        sessionId: row.session_id,
        phase,
        taskId: reviewTaskId,
        content: row.content,
        onlyIfMissing: true,
      });
      if (existsSync(filePath)) {
        written += 1;
      }
    }
  } catch (error) {
    logGatewayWarn('[team-artifact] 历史产物补写失败（忽略）', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { scanned, written, truncated };
}
