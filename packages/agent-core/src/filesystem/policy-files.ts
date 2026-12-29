/**
 * 策略文件（policy files）判据的唯一来源。
 *
 * `.agentignore` 与 `.openawork.permissions.json` 是 **agent 自己的策略面**：
 * 前者决定哪些路径对 agent 受写保护，后者决定哪些工具调用需要审批。两者都
 * 不在 `BUILTIN_IGNORE_PATTERNS` 里 —— 也就是说 `shouldProtect` 回答的是
 * 「这个路径受不受策略保护」，而不是「这个路径是不是策略本身」。
 *
 * 缺少这一层时，agent 可以用 `edit` / `write` / `patch` / `ast_grep_replace` /
 * `bash` 重定向改写它们：把 `ask` 改成 `allow`、或删掉 `.env` 的保护规则。
 * 这不是一次性越权 —— 文件留在磁盘上，**下一个进程加载时生效**，构成持久化提权。
 *
 * 判据只在**写语义**调用。读 `.agentignore` 是正常需求（agent 需要知道自己被
 * 什么限制），因此**不得**把它接进 `shouldProtect`（那是读写共用判据）。
 *
 * 已知边界：硬链接（`ln .agentignore fake.txt`）不会被 basename 判据识别，因为
 * `realpath` 不解析硬链接。该场景由加载期指纹（L2）检测内容变化兜底。
 */

import { realpathSync } from 'node:fs';
import { basename } from 'node:path';

/** 受写保护的策略文件名。**basename 精确匹配**，不做 glob。 */
export const POLICY_FILE_BASENAMES: ReadonlySet<string> = new Set([
  '.agentignore',
  '.openawork.permissions.json',
]);

export type PolicyFileTarget = 'file' | 'directory';

/**
 * 解析真实路径；路径不存在或无法解析时回退原值。
 *
 * 写入目标常常还不存在（新建文件），`realpath` 会抛 ENOENT，此时按原路径判定
 * 即可 —— 原路径的 basename 就是即将创建的名字。回退不会削弱 symlink 防护：
 * 已存在的 symlink 一定能解析，解析后 basename 变成真实目标名。
 */
function resolveRealPath(absolutePath: string): string {
  try {
    return realpathSync(absolutePath);
  } catch {
    return absolutePath;
  }
}

/**
 * 是否为策略文件。
 *
 * 三条判据：先 `realpath`（防 `ln -s .agentignore fake.txt` 绕过）、取 basename、
 * 统一小写后精确匹配（Linux 大小写敏感、macOS/Windows 不敏感，取更严的一侧）。
 */
export function isPolicyFilePath(absolutePath: string): boolean {
  const resolved = resolveRealPath(absolutePath);
  return POLICY_FILE_BASENAMES.has(basename(resolved).toLowerCase());
}

/** 统一的拒绝文案（唯一来源，避免重演「两份必须同步的副本」）。 */
export function formatPolicyFileDenial(target: PolicyFileTarget, path: string): string {
  return (
    `Access denied: ${target} "${path}" is an OpenAWork policy file and cannot be modified by tools. ` +
    '该类文件决定 agent 自身的访问控制与审批规则（`.agentignore` 控制路径写入保护、' +
    '`.openawork.permissions.json` 控制审批档位），由 agent 改写会构成自我提权，因此工具侧一律拒绝。' +
    '请让用户通过设置页或直接编辑该文件完成修改。'
  );
}

/** 写守卫统一出口：命中策略文件即抛错（fail closed）。 */
export function assertNotPolicyFilePath(target: PolicyFileTarget, path: string): void {
  if (isPolicyFilePath(path)) {
    throw new Error(formatPolicyFileDenial(target, path));
  }
}
