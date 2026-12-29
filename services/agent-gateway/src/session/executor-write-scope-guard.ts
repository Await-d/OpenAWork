/**
 * 团队 executor 写前 ownedPaths 硬校验（共享工作区下的逻辑边界）。
 *
 * 派发阶段已经按路径重叠串行化并检查 `[P]` / `[DEPS]`，但并行代理仍可能越界
 * 修改同伴文件或共享入口（package.json / 路由注册表 / index.ts 等）。仅靠
 * 完成时 `changedFiles` 校验会把问题拖到任务结束，留下半成品与返工。
 *
 * 这里在写工具落盘前按当前运行中 executor handoff 的 `ownedPaths` 拦截：
 * - 只有 `to_role_layer='executor'` 且 `state IN ('claimed','running')` 的
 *   handoff 才生效；ownedPaths 为空（降级任务 / 旧数据）不拦截；
 * - 目标路径按会话工作目录转为工作区相对路径后，必须命中某个 ownedPath 本身或
 *   目录前缀；绝对路径形式的 ownedPath 直接按绝对路径比较；
 * - 本地路径还会解析真实路径，防止职责目录内的软链接指向共享/职责外文件；
 * - 共享文件被拦截时在错误文案里明确指出「交给收口任务」，与派发提示一致；
 * - 逃生门 `OPENAWORK_DISABLE_OWNED_PATHS_GUARD=1`（仅在守卫自身出问题时使用）。
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { isGlobalSharedWorkspacePath } from '../handoff/capability/shared-workspace-files.js';
import {
  getSessionWorkingDirectory,
  getSessionWorkspaceRoot,
} from '../workspace/workspace-safety.js';

export const EXECUTOR_WRITE_SCOPE_CODE = 'write_outside_owned_paths';

export interface ActiveExecutorWriteScope {
  handoffId: string;
  taskId: string | null;
  goal: string | null;
  ownedPaths: string[];
}

export interface ExecutorWriteScopeErrorInput {
  filePath: string;
  workspaceRoot: string | null;
  scope: ActiveExecutorWriteScope;
}

export class ExecutorWriteScopeError extends Error {
  readonly code = EXECUTOR_WRITE_SCOPE_CODE;
  readonly filePath: string;
  readonly ownedPaths: readonly string[];

  constructor(input: ExecutorWriteScopeErrorInput) {
    const displayPath = formatDisplayPath(input.filePath, input.workspaceRoot);
    const allowed = formatOwnedPathsPreview(input.scope.ownedPaths);
    const taskLabel = input.scope.taskId
      ? `${input.scope.taskId}${input.scope.goal ? `（${truncateGoal(input.scope.goal)}）` : ''}`
      : '当前任务';
    const sharedHint = isGlobalSharedWorkspacePath(displayPath)
      ? `该路径属于共享文件（入口/配置/依赖清单/注册表），只能由负责它的收口任务统一修改。`
      : '';
    const message = [
      `[${EXECUTOR_WRITE_SCOPE_CODE}] 文件 "${displayPath}" 不在${taskLabel}允许写入的 ownedPaths 内。`,
      `允许的路径：${allowed}。`,
      '请只修改自己负责的文件；如确需修改职责外文件，不要直接写入，请在 submit_execution_result 的 summary/blockedReason 中说明需要修改哪些文件及原因，由 PM2 或集成收口任务处理。',
      sharedHint,
    ]
      .filter((part) => part.length > 0)
      .join(' ');
    super(message);
    this.name = 'ExecutorWriteScopeError';
    this.filePath = input.filePath;
    this.ownedPaths = [...input.scope.ownedPaths];
  }
}

export function isOwnedPathsGuardDisabled(): boolean {
  const raw = globalThis.process?.env?.['OPENAWORK_DISABLE_OWNED_PATHS_GUARD'];
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function parsePayload(payloadJson: string | null): Record<string, unknown> | null {
  if (!payloadJson) return null;
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readStringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readTaskId(payload: Record<string, unknown>): string | null {
  const markers = payload['taskMarkers'];
  if (typeof markers === 'object' && markers !== null && !Array.isArray(markers)) {
    const taskId = readStringField(markers as Record<string, unknown>, 'taskId');
    if (taskId) return taskId;
  }
  return readStringField(payload, 'taskId');
}

function readOwnedPaths(payload: Record<string, unknown>): string[] {
  const raw = payload['ownedPaths'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export function readActiveExecutorWriteScope(sessionId: string): ActiveExecutorWriteScope | null {
  try {
    const row = sqliteGet<{ id: string; payload_json: string | null }>(
      `SELECT id, payload_json
         FROM handoff_records
        WHERE to_session_id = ?
          AND to_role_layer = 'executor'
          AND state IN ('claimed', 'running')
        ORDER BY updated_at DESC, id DESC
        LIMIT 1`,
      [sessionId],
    );
    if (!row) return null;
    const payload = parsePayload(row.payload_json);
    if (!payload) return null;
    const ownedPaths = readOwnedPaths(payload);
    if (ownedPaths.length === 0) return null;
    return {
      handoffId: row.id,
      taskId: readTaskId(payload),
      goal: readStringField(payload, 'goal'),
      ownedPaths,
    };
  } catch (error) {
    logGatewayWarn('[executor-write-scope-guard] 读取当前 executor handoff 失败，已跳过：', error);
    return null;
  }
}

function stripOwnedPathSyntax(raw: string): string {
  return raw
    .trim()
    .replace(/^[`"']+|[`"']+$/g, '')
    .trim();
}

function normalizeRelativeOwnedPath(value: string): string | null {
  const normalized = posix
    .normalize(value.replace(/\\/g, '/'))
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (normalized === '' || normalized === '.') return '';
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  return normalized;
}

function resolveTargetPath(filePath: string, workspaceRoot: string | null): string {
  return isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(workspaceRoot ?? process.cwd(), filePath);
}

/**
 * 解析真实路径（尽力而为），用于防「在职责目录内放一个指向共享文件的软链接」绕过边界。
 *
 * - 目标已存在（含普通 symlink）：`realpathSync` 直接解析到真实目标；
 * - 目标是尚未创建的新文件：解析最近存在祖先的真实路径再拼回剩余段；
 * - 目标是悬空 symlink：按 `lstat + readlink` 解析出它指向的路径（限制递归深度防环）。
 */
function resolveCanonicalPath(inputPath: string, depth = 0): string {
  const absolutePath = resolve(inputPath);
  try {
    return realpathSync(absolutePath);
  } catch {
    // 继续尝试解析祖先 / 悬空 symlink
  }
  if (depth < 8) {
    try {
      const stat = lstatSync(absolutePath);
      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(absolutePath);
        return resolveCanonicalPath(resolve(dirname(absolutePath), linkTarget), depth + 1);
      }
    } catch {
      // 路径不存在，继续解析祖先
    }
  }
  let cursor = dirname(absolutePath);
  const tail: string[] = [basename(absolutePath)];
  for (;;) {
    try {
      const realAncestor = realpathSync(cursor);
      return resolve(realAncestor, ...tail.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return absolutePath;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

function resolveRelativeTarget(targetAbs: string, workspaceRoot: string | null): string | null {
  if (!workspaceRoot) return null;
  const rel = relative(resolve(workspaceRoot), targetAbs);
  if (rel === '' || rel === '.') return '';
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

function maybeCanonicalPath(inputPath: string, canonicalize: boolean): string {
  const absolutePath = resolve(inputPath);
  return canonicalize ? resolveCanonicalPath(absolutePath) : absolutePath;
}

export function isPathAllowedByOwnedPaths(input: {
  filePath: string;
  ownedPaths: readonly string[];
  workspaceRoot?: string | null;
  targetKind?: 'file' | 'directory';
  canonicalize?: boolean;
}): boolean {
  if (input.ownedPaths.length === 0) return true;
  const canonicalize = input.canonicalize !== false;
  const rawWorkspaceRoot = input.workspaceRoot ?? null;
  const workspaceRoot = rawWorkspaceRoot
    ? maybeCanonicalPath(rawWorkspaceRoot, canonicalize)
    : null;
  const targetAbs = maybeCanonicalPath(
    resolveTargetPath(input.filePath, rawWorkspaceRoot ? resolve(rawWorkspaceRoot) : null),
    canonicalize,
  );
  const targetRel = resolveRelativeTarget(targetAbs, workspaceRoot);
  // 工作区之外的路径（如 /tmp 临时脚本）不归 ownedPaths 管：文件工具的工作区外
  // 访问已由 workspace-path-tiers 分级（scratch / user-output / configurable）把关，
  // shell 写边界（shell-write-scope-guard）对工作区外路径同样直接放行。若这里仍按
  // ownedPaths 拒绝，模型会按 bash 提示去 /tmp 写脚本却被 write 工具拦住
  // （2026-12-29 排障包：13+ 条 write_outside_owned_paths 都指向 /tmp 脚本）。
  // 用 realpath 后的 targetRel 判断：/tmp/link -> 工作区共享文件会解析回工作区内，
  // 继续走 ownedPaths 校验。
  if (rawWorkspaceRoot !== null && targetRel === null) return true;
  const targetKind = input.targetKind ?? 'file';
  for (const raw of input.ownedPaths) {
    const cleaned = stripOwnedPathSyntax(raw);
    if (cleaned.length === 0) continue;
    if (isAbsolute(cleaned)) {
      const ownedAbs = maybeCanonicalPath(resolve(cleaned), canonicalize);
      const ownedPrefix = ownedAbs.endsWith(sep) ? ownedAbs : `${ownedAbs}${sep}`;
      if (targetAbs === ownedAbs || targetAbs.startsWith(ownedPrefix)) {
        return true;
      }
      if (targetKind === 'directory') {
        const targetPrefix = targetAbs.endsWith(sep) ? targetAbs : `${targetAbs}${sep}`;
        if (ownedAbs.startsWith(targetPrefix)) return true;
      }
      continue;
    }
    if (targetRel === null) continue;
    const ownedRel = normalizeRelativeOwnedPath(cleaned);
    if (ownedRel === '') return true;
    if (!ownedRel) continue;
    if (targetRel === ownedRel || targetRel.startsWith(`${ownedRel}/`)) {
      return true;
    }
    if (targetKind === 'directory' && targetRel !== '' && ownedRel.startsWith(`${targetRel}/`)) {
      return true;
    }
  }
  return false;
}

function formatDisplayPath(filePath: string, workspaceRoot: string | null): string {
  const targetAbs = resolve(filePath);
  if (!workspaceRoot) return targetAbs;
  const rel = relative(resolve(workspaceRoot), targetAbs);
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return targetAbs;
  return rel.split(sep).join('/');
}

function formatOwnedPathsPreview(ownedPaths: readonly string[]): string {
  const clean = ownedPaths.map((item) => item.trim()).filter((item) => item.length > 0);
  const head = clean.slice(0, 10).join('、');
  return clean.length > 10 ? `${head} 等 ${clean.length} 项` : head || '（未配置）';
}

function truncateGoal(goal: string): string {
  const singleLine = goal.replace(/\s+/g, ' ').trim();
  return singleLine.length > 40 ? `${singleLine.slice(0, 37)}...` : singleLine;
}

/**
 * 写工具落盘前的硬校验：当前会话若正在执行带 ownedPaths 的 executor handoff，
 * 目标文件必须落在其负责范围内；否则抛出 `ExecutorWriteScopeError`。
 */
export function assertExecutorWriteAllowed(input: {
  sessionId?: string;
  filePath: string;
  workspaceRoot?: string | null;
  targetKind?: 'file' | 'directory';
  /** SSH 远端路径不能在本机做 realpath；调用方传 false 关闭软链接规范化。 */
  canonicalize?: boolean;
}): void {
  if (!input.sessionId || isOwnedPathsGuardDisabled()) return;
  const workspaceRoot =
    input.workspaceRoot ??
    getSessionWorkingDirectory(input.sessionId) ??
    getSessionWorkspaceRoot(input.sessionId);
  const scope = readActiveExecutorWriteScope(input.sessionId);
  if (!scope) return;
  const targetPath = resolveTargetPath(input.filePath, workspaceRoot);
  if (
    isPathAllowedByOwnedPaths({
      filePath: targetPath,
      ownedPaths: scope.ownedPaths,
      workspaceRoot,
      ...(input.targetKind ? { targetKind: input.targetKind } : {}),
      ...(input.canonicalize !== undefined ? { canonicalize: input.canonicalize } : {}),
    })
  ) {
    return;
  }
  throw new ExecutorWriteScopeError({ filePath: targetPath, workspaceRoot, scope });
}
