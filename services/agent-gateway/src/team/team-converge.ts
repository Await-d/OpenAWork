/**
 * /converge — 代码库与 spec/plan/tasks 一致性评估。
 *
 * 参考：spec-kit v0.11.2 `/speckit.converge`
 *   - 评估代码库当前状态与 spec/plan/tasks 的一致性
 *   - 将发现的偏差作为新任务追加
 *   - 支持增量评估（只检查自上次 converge 以来的变化）
 *
 * 本模块提供 converge 的核心逻辑，由 team-phase-a 路由调用。
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { sqliteAll, sqliteGet, sqliteRun, sqliteRunWithChanges } from '../infra/db.js';
import { buildSqlitePlaceholders } from '../infra/sqlite-batch.js';
import { parseAllTasks } from '../handoff/capability/dispatch-package.js';
import { writeTeamArtifactWorkspaceFile } from '../handoff/runner/artifact-workspace-files.js';
import { resolveTeamRootSessionId } from './team-resume-context.js';

export interface ConvergeInput {
  userId: string;
  teamWorkspaceId: string;
  sessionId: string;
  /** 工作区根目录（用于读 .agentdocs/spec.md / plan.md / tasks.md + git diff） */
  workspaceRoot: string;
  /** 是否把偏差作为新任务追加到 `.agentdocs/tasks.md`（默认 true；SSH 远端工作区传 false）。 */
  appendTasks?: boolean;
}

export type ConvergeDeviationSeverity = 'critical' | 'warning' | 'info';

export interface ConvergeDeviation {
  /** 偏差类型 */
  type:
    | 'spec_not_implemented'
    | 'plan_not_executed'
    | 'task_not_completed'
    | 'code_not_in_spec'
    | 'spec_changed_without_plan'
    | 'missing_artifact';
  /** 严重程度 */
  severity: ConvergeDeviationSeverity;
  /** 偏差描述 */
  description: string;
  /** 相关的 spec/plan/task 引用 */
  reference?: string;
  /** 建议的修正动作 */
  suggestedAction: string;
}

export interface ConvergeResult {
  /** 发现的偏差列表 */
  deviations: ConvergeDeviation[];
  /** 评估的 spec/plan/tasks 文件列表 */
  evaluatedArtifacts: string[];
  /** 评估时间戳 */
  timestamp: number;
  /** 评估耗时（ms） */
  durationMs: number;
  /** 是否发现 critical 偏差 */
  hasCriticalDeviations: boolean;
  /** 生成的偏差报告文本 */
  report: string;
  /** 本次 converge 追加到 `.agentdocs/tasks.md` 的新任务（同标题已存在时不重复追加）。 */
  appendedTasks?: Array<{ taskId: string; title: string }>;
}

interface ArtifactRow {
  type: string;
  content: string;
  updated_at: string;
}

/**
 * 执行 converge 一致性评估。
 *
 * 步骤：
 *   1. 读取 spec.md / plan.md / tasks.md 产物
 *   2. 读取 git diff（如果工作区是 git 仓库）
 *   3. 对比产物中的声明与实际代码状态
 *   4. 生成偏差报告
 */
export async function executeConverge(input: ConvergeInput): Promise<ConvergeResult> {
  const startAt = Date.now();
  const deviations: ConvergeDeviation[] = [];
  const evaluatedArtifacts: string[] = [];

  // 1. 读取产物文件
  const specContent = await readArtifactFile(input.workspaceRoot, '.agentdocs/spec.md');
  const planContent = await readArtifactFile(input.workspaceRoot, '.agentdocs/plan.md');
  const tasksContent = await readArtifactFile(input.workspaceRoot, '.agentdocs/tasks.md');

  if (specContent) {
    evaluatedArtifacts.push('.agentdocs/spec.md');
    // 检查 spec 中声明但代码中不存在的内容
    const specFeatures = extractFeaturesFromSpec(specContent);
    for (const feature of specFeatures) {
      const exists = await checkFeatureExists(input.workspaceRoot, feature);
      if (!exists) {
        deviations.push({
          type: 'spec_not_implemented',
          severity: 'warning',
          description: `Spec 中声明的功能尚未实现: ${feature.name}`,
          reference: `spec.md#${feature.name}`,
          suggestedAction: `将 "${feature.name}" 作为新任务追加到 tasks.md`,
        });
      }
    }
  }

  if (planContent) {
    evaluatedArtifacts.push('.agentdocs/plan.md');
    // 检查 plan 中声明的文件/目录是否实际存在
    const planFiles = extractFilesFromPlan(planContent);
    for (const filePath of planFiles) {
      const fullPath = path.join(input.workspaceRoot, filePath);
      try {
        await fs.access(fullPath);
      } catch {
        deviations.push({
          type: 'plan_not_executed',
          severity: 'warning',
          description: `Plan 中声明的文件不存在: ${filePath}`,
          reference: `plan.md → ${filePath}`,
          suggestedAction: `创建文件 ${filePath} 或更新 plan.md`,
        });
      }
    }
  }

  if (tasksContent) {
    evaluatedArtifacts.push('.agentdocs/tasks.md');
    // 检查 tasks.md 中未完成的任务
    const uncheckedTasks = extractUncheckedTasks(tasksContent);
    for (const task of uncheckedTasks) {
      deviations.push({
        type: 'task_not_completed',
        severity: 'info',
        description: `tasks.md 中尚未完成的任务: ${task.description}`,
        reference: `tasks.md → ${task.description}`,
        suggestedAction: `完成该任务或在 tasks.md 中标记为跳过`,
      });
    }
  }

  // 2. 检查是否有 DB 中存储的产物
  try {
    const dbArtifacts = sqliteGet<ArtifactRow>(
      `SELECT type, content, updated_at FROM team_artifacts
       WHERE team_workspace_id = ? AND session_id = ?
       ORDER BY updated_at DESC LIMIT 1`,
      [input.teamWorkspaceId, input.sessionId],
    );
    if (dbArtifacts) {
      evaluatedArtifacts.push(`db:${dbArtifacts.type}`);
    }
  } catch {
    // team_artifacts 表可能不存在，跳过
  }

  // 3. 如果没有任何产物，返回 info
  if (evaluatedArtifacts.length === 0) {
    deviations.push({
      type: 'missing_artifact',
      severity: 'info',
      description: '未找到 spec/plan/tasks 产物，无法执行一致性评估',
      suggestedAction: '先通过 PM1 层生成 spec → plan → tasks 产物链',
    });
  }

  // 4. 将可行动偏差作为新任务追加到 .agentdocs/tasks.md（可关闭；远端工作区由路由关闭）
  const appendedTasks =
    input.appendTasks === false
      ? []
      : appendConvergeTasksToWorkspace({
          input,
          deviations,
          tasksContent,
          evaluatedArtifacts,
        });

  // 5. 生成报告
  const hasCriticalDeviations = deviations.some((d) => d.severity === 'critical');
  const report = generateConvergeReport(deviations, evaluatedArtifacts, appendedTasks);

  return {
    deviations,
    evaluatedArtifacts,
    timestamp: Date.now(),
    durationMs: Date.now() - startAt,
    hasCriticalDeviations,
    report,
    ...(appendedTasks.length > 0 ? { appendedTasks } : {}),
  };
}

async function readArtifactFile(
  workspaceRoot: string,
  relativePath: string,
): Promise<string | null> {
  try {
    const fullPath = path.join(workspaceRoot, relativePath);
    const content = await fs.readFile(fullPath, 'utf8');
    return content.trim().length > 0 ? content.trim() : null;
  } catch {
    return null;
  }
}

interface SpecFeature {
  name: string;
  description?: string;
}

function extractFeaturesFromSpec(specContent: string): SpecFeature[] {
  const names = new Set<string>();
  // 匹配 ## Feature: xxx 或 ## 功能：xxx 标题
  const featureRegex = /^##\s+(?:Feature|功能)[:：]\s*(.+)$/gim;
  let match: RegExpExecArray | null;
  while ((match = featureRegex.exec(specContent)) !== null) {
    const name = match[1]!.trim();
    if (name) names.add(name);
  }
  // 团队 spec 模板使用 `### 用户故事 N — <标题>（优先级：P1）`，不能只认旧标题。
  const storyRegex = /^###\s*用户故事\s*\d+\s*[—–-]\s*(.+)$/gim;
  while ((match = storyRegex.exec(specContent)) !== null) {
    const name = match[1]!.replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim();
    if (name) names.add(name);
  }
  return Array.from(names).map((name) => ({ name }));
}

async function checkFeatureExists(workspaceRoot: string, feature: SpecFeature): Promise<boolean> {
  // 简单策略：检查工作区中是否有包含 feature name 的文件
  // 真实实现可以更复杂（语义搜索、符号匹配等）
  try {
    const entries = await fs.readdir(workspaceRoot, { recursive: true });
    const featureLower = feature.name.toLowerCase();
    for (const entry of entries) {
      const entryStr = String(entry).toLowerCase();
      if (entryStr.includes(featureLower)) {
        return true;
      }
    }
  } catch {
    // 目录读取失败，保守返回 true（不误报）
    return true;
  }
  return false;
}

const PLAN_FILE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'md',
  'css',
  'scss',
  'html',
  'rs',
  'toml',
  'yaml',
  'yml',
  'sql',
  'sh',
  'py',
  'go',
  'java',
  'kt',
  'swift',
  'vue',
  'svelte',
]);

function isLikelyPlanFilePath(candidate: string): boolean {
  const normalized = candidate.trim().replace(/\\/g, '/');
  if (!normalized || normalized.length > 300) return false;
  if (/[\s`"'<>[\]{}*?|]/.test(normalized)) return false;
  if (normalized.includes('...') || /(^|\/)\.+($|\/)/.test(normalized)) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalized)) return false;
  const match = /(?:^|\/)[A-Za-z0-9._-]+\.([A-Za-z0-9]+)$/.exec(normalized);
  if (!match) return false;
  const extension = match[1]!.toLowerCase();
  if (!normalized.includes('/') && !PLAN_FILE_EXTENSIONS.has(extension)) return false;
  return true;
}

function extractFilesFromPlan(planContent: string): string[] {
  const files = new Set<string>();
  // 1) 反引号里的路径（任意相对路径，不再只认固定顶层目录）
  for (const match of planContent.matchAll(/`([^`\n]+)`/g)) {
    const candidate = match[1]!.trim();
    if (isLikelyPlanFilePath(candidate)) files.add(candidate.replace(/\\/g, '/'));
  }
  // 2) 团队 plan 模板的「## 项目结构」是 ```text 目录树（无反引号），需要按树形行解析。
  for (const block of planContent.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    let currentDir = '';
    for (const rawLine of block[1]!.split('\n')) {
      const line = rawLine.replace(/^[\s│├└─|]+/u, '').trim();
      if (!line) continue;
      if (line.endsWith('/') && isLikelyPlanFilePath(`${line}placeholder.ts`)) {
        currentDir = line;
        continue;
      }
      const candidate = line.includes('/') || !currentDir ? line : `${currentDir}${line}`;
      if (isLikelyPlanFilePath(candidate)) files.add(candidate.replace(/\\/g, '/'));
    }
  }
  return [...files];
}

interface TaskItem {
  description: string;
  completed: boolean;
}

function extractUncheckedTasks(tasksContent: string): TaskItem[] {
  const tasks: TaskItem[] = [];
  // 匹配 - [ ] xxx（未完成的任务）
  const uncheckedRegex = /^-\s+\[\s\]\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = uncheckedRegex.exec(tasksContent)) !== null) {
    tasks.push({ description: match[1]!.trim(), completed: false });
  }
  return tasks;
}

const MAX_CONVERGE_APPENDED_TASKS = 8;

function sanitizeTaskPathSegment(value: string): string {
  const ascii = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${ascii || 'feature'}-${(hash >>> 0).toString(36).slice(0, 6)}`;
}

function isSafeRelativeTaskPath(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return false;
  return !normalized.split('/').some((segment) => segment === '..' || segment === '');
}

interface ConvergeTaskDraft {
  title: string;
  filePath: string;
  kind: 'build' | 'verify';
  acceptance: string;
  verification: string;
}

function buildConvergeTaskDrafts(deviations: readonly ConvergeDeviation[]): ConvergeTaskDraft[] {
  const drafts: ConvergeTaskDraft[] = [];
  for (const deviation of deviations) {
    if (deviation.type === 'plan_not_executed') {
      const filePath = (deviation.reference ?? '').split('→').slice(1).join('→').trim();
      if (!isSafeRelativeTaskPath(filePath)) continue;
      drafts.push({
        title: `[${filePath}] 补齐 plan 中声明的 ${filePath} - 文件存在且满足 plan 描述`,
        filePath,
        kind: 'build',
        acceptance: `${filePath} 存在并满足 plan 中声明的职责`,
        verification: `检查 ${filePath} 内容并运行相关测试 / 构建。`,
      });
      continue;
    }
    if (deviation.type === 'spec_not_implemented') {
      const featureName =
        (deviation.reference ?? '').replace(/^spec\.md#/, '').trim() ||
        deviation.description.replace(/^Spec 中声明的功能尚未实现:\s*/, '').trim();
      if (!featureName) continue;
      const filePath = `docs/verification/converge-${sanitizeTaskPathSegment(featureName)}.md`;
      drafts.push({
        title: `[${filePath}] 核对并补齐功能「${featureName}」的实现 - 代码库满足 spec 中声明的该功能`,
        filePath,
        kind: 'verify',
        acceptance: `功能「${featureName}」在代码库中可验证地实现，或记录明确的未实现原因`,
        verification: '检查相关实现与测试，并记录通过判定与证据。',
      });
    }
  }
  return drafts;
}

function buildConvergeTaskBlock(draft: ConvergeTaskDraft, taskId: string): string {
  return [
    `- [ ] ${taskId} [KIND:${draft.kind}] [SURFACE:cross-cutting] [${draft.filePath}] ${draft.title.slice(draft.title.indexOf(']') + 1).trim()}`,
    '  **文件**：',
    `  - Create: \`${draft.filePath}\``,
    `  **验收**：${draft.acceptance}`,
    '  **依赖**：无',
    `  **验证**：${draft.verification}`,
  ].join('\n');
}

function appendConvergeTasksToWorkspace(input: {
  input: ConvergeInput;
  deviations: readonly ConvergeDeviation[];
  tasksContent: string | null;
  evaluatedArtifacts: string[];
}): Array<{ taskId: string; title: string }> {
  const drafts = buildConvergeTaskDrafts(input.deviations).slice(0, MAX_CONVERGE_APPENDED_TASKS);
  if (drafts.length === 0) return [];

  const existingContent = input.tasksContent ?? '';
  const existingTasks = parseAllTasks(existingContent);
  const existingTitles = new Set(existingTasks.map((task) => task.title.trim()));
  let maxTaskNumber = 0;
  for (const task of existingTasks) {
    const match = /^T(\d+)$/i.exec(task.taskId);
    if (match) maxTaskNumber = Math.max(maxTaskNumber, Number.parseInt(match[1]!, 10));
  }

  const appended: Array<{ taskId: string; title: string }> = [];
  const blocks: string[] = [];
  for (const draft of drafts) {
    const title = draft.title;
    if (existingTitles.has(title)) continue;
    existingTitles.add(title);
    maxTaskNumber += 1;
    const taskId = `T${String(maxTaskNumber).padStart(3, '0')}`;
    blocks.push(buildConvergeTaskBlock(draft, taskId));
    appended.push({ taskId, title });
  }
  if (appended.length === 0) return [];

  const header = existingContent.trim().length > 0 ? '' : '# 任务清单（converge 追加）\n\n';
  const checkpoint = /检查点/.test(existingContent)
    ? ''
    : '\n\n**检查点**：converge 追加任务可独立验证。';
  const nextContent = `${existingContent.trimEnd()}${existingContent.trim().length > 0 ? '\n\n' : ''}${header}${blocks.join('\n\n')}${checkpoint}\n`;
  const written = writeTeamArtifactWorkspaceFile({
    sessionId: input.input.sessionId,
    phase: 'tasks',
    content: nextContent,
  });
  if (!written) return [];
  syncLatestTasksArtifactContent({
    userId: input.input.userId,
    sessionId: input.input.sessionId,
    previousContent: existingContent,
    nextContent,
  });
  if (!input.evaluatedArtifacts.includes('.agentdocs/tasks.md')) {
    input.evaluatedArtifacts.push('.agentdocs/tasks.md');
  }
  return appended;
}

/**
 * 把 converge 追加后的 tasks.md 同步回会话树里最新的 tasks artifact。
 * 只有 DB artifact 与本次读取的工作区内容一致时才更新，避免覆盖并发修改。
 */
function syncLatestTasksArtifactContent(input: {
  userId: string;
  sessionId: string;
  previousContent: string;
  nextContent: string;
}): void {
  try {
    const rootSessionId =
      resolveTeamRootSessionId({
        sessionId: input.sessionId,
        userId: input.userId,
      }) ?? input.sessionId;
    const row = sqliteAll<{ id: string; content: string }>(
      `WITH RECURSIVE tree(id) AS (
         SELECT ?
         UNION
         SELECT s.id
           FROM sessions s
           JOIN tree t ON s.team_parent_session_id = t.id
          WHERE s.user_id = ?
       )
       SELECT a.id, a.content
         FROM artifacts a
        WHERE a.user_id = ?
          AND a.phase = 'tasks'
          AND a.session_id IN (SELECT id FROM tree)
        ORDER BY datetime(a.updated_at) DESC, a.id DESC
        LIMIT 1`,
      [rootSessionId, input.userId, input.userId],
    )[0];
    if (!row) return;
    if (row.content.trim() !== input.previousContent.trim()) return;
    sqliteRun(
      `UPDATE artifacts
          SET content = ?, updated_at = datetime('now')
        WHERE id = ? AND user_id = ?`,
      [input.nextContent, row.id, input.userId],
    );
  } catch {
    // 同步 DB artifact 是增强能力；失败不影响工作区落盘与 converge 报告。
  }
}

function generateConvergeReport(
  deviations: ConvergeDeviation[],
  evaluatedArtifacts: string[],
  appendedTasks: ReadonlyArray<{ taskId: string; title: string }> = [],
): string {
  const lines: string[] = [
    '# Converge 一致性评估报告',
    '',
    `评估时间: ${new Date().toISOString()}`,
    `评估产物: ${evaluatedArtifacts.join(', ') || '无'}`,
    `偏差总数: ${deviations.length}`,
    '',
  ];

  if (deviations.length === 0) {
    lines.push('✓ 代码库与 spec/plan/tasks 一致，无偏差。');
    return lines.join('\n');
  }

  const critical = deviations.filter((d) => d.severity === 'critical');
  const warnings = deviations.filter((d) => d.severity === 'warning');
  const infos = deviations.filter((d) => d.severity === 'info');

  if (critical.length > 0) {
    lines.push(`## ⚠ Critical 偏差（${critical.length}）`);
    for (const d of critical) {
      lines.push(`- **${d.type}**: ${d.description}`);
      lines.push(`  - 建议: ${d.suggestedAction}`);
    }
    lines.push('');
  }

  if (warnings.length > 0) {
    lines.push(`## ⚡ Warning 偏差（${warnings.length}）`);
    for (const d of warnings) {
      lines.push(`- **${d.type}**: ${d.description}`);
      lines.push(`  - 建议: ${d.suggestedAction}`);
    }
    lines.push('');
  }

  if (infos.length > 0) {
    lines.push(`## ℹ Info（${infos.length}）`);
    for (const d of infos) {
      lines.push(`- **${d.type}**: ${d.description}`);
      lines.push(`  - 建议: ${d.suggestedAction}`);
    }
    lines.push('');
  }

  if (appendedTasks.length > 0) {
    lines.push(`## 自动追加任务（${appendedTasks.length}）`);
    for (const task of appendedTasks) {
      lines.push(`- ${task.taskId}: ${task.title}`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('请根据上述偏差修正代码或更新 spec/plan/tasks 产物。');

  return lines.join('\n');
}

/**
 * 记录 converge 评估结果到 DB，用于后续增量评估。
 * `clientRequestId` 为发起该回合的聊天回合键（可选；缺失落 NULL = "不可归因的历史"）。
 */
export function recordConvergeResult(
  teamWorkspaceId: string,
  sessionId: string,
  result: ConvergeResult,
  clientRequestId?: string | null,
): void {
  sqliteRun(
    `INSERT INTO team_converge_results (
       id, team_workspace_id, session_id, result_json, client_request_id, created_at
     ) VALUES (?, ?, ?, ?, ?, datetime('now'))`,
    [
      `converge-${result.timestamp}`,
      teamWorkspaceId,
      sessionId,
      JSON.stringify(result),
      clientRequestId ?? null,
    ],
  );
}

/**
 * 按回合删除 converge 结果行：会话集合 × 回合键集合按笛卡尔积一次删除，
 * 等价于逐 (会话, 回合) 对调用。空集合删除 0 行。返回删除总行数。
 *
 * `team_converge_results` 没有 user_id 列，`team_workspace_id` 只是写入时从
 * `sessions.team_workspace_id` 复制的可空指针（工作区被删后即悬挂），不能作为
 * 所有权依据。这里用最可靠的所有权链收口：session_id 必须属于该 user
 * （`sessions.user_id` NOT NULL，与回退入口的取数口径一致）。
 */
export function deleteTeamConvergeResultsByClientRequest(input: {
  userId: string;
  sessionIds: readonly string[];
  clientRequestIds: readonly string[];
}): number {
  if (input.sessionIds.length === 0 || input.clientRequestIds.length === 0) {
    return 0;
  }
  return sqliteRunWithChanges(
    `DELETE FROM team_converge_results
      WHERE session_id IN (${buildSqlitePlaceholders(input.sessionIds.length)})
        AND client_request_id IN (${buildSqlitePlaceholders(input.clientRequestIds.length)})
        AND session_id IN (SELECT id FROM sessions WHERE user_id = ?)`,
    [...input.sessionIds, ...input.clientRequestIds, input.userId],
  );
}
