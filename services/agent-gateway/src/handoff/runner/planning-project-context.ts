import { open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

/** Bounded, read-only project evidence. Never traverse dependencies or symlinks. */
export async function collectPlanningProjectContext(directory: string): Promise<string> {
  const root = await realpath(directory);
  const evidence = [`项目根目录：${root}`];
  const ignored = new Set(['node_modules', '.git', '.env', 'dist', 'build', '.evidence']);
  const queue = [{ path: root, depth: 0 }];
  let count = 0;
  while (queue.length && count < 160) {
    const current = queue.shift()!;
    const entries = await readdir(current.path, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink() || ignored.has(entry.name) || entry.name.startsWith('.')) continue;
      const path = join(current.path, entry.name);
      evidence.push(`${relative(root, path)}${entry.isDirectory() ? '/' : ''}`);
      count += 1;
      if (entry.isDirectory() && current.depth < 2) queue.push({ path, depth: current.depth + 1 });
      if (count >= 160) break;
    }
  }
  for (const name of [
    'AGENTS.md',
    'package.json',
    'README.md',
    'tsconfig.json',
    'bun.lock',
    'pnpm-workspace.yaml',
    'Cargo.toml',
  ]) {
    try {
      const path = await realpath(join(root, name));
      const rel = relative(root, path);
      if (rel.startsWith('..') || isAbsolute(rel) || !(await stat(path)).isFile()) continue;
      const file = await open(path, 'r');
      try {
        const buffer = Buffer.alloc(12_000);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        evidence.push(
          `\n--- ${name}（最多 12000 字节）---\n${buffer.subarray(0, bytesRead).toString('utf8')}`,
        );
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
      evidence.push(`${name} 读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return evidence.join('\n');
}

/**
 * 项目调查阶段失败时的规划输入。
 *
 * - 已经收集到目录/配置文件快照：保留真实证据，只说明调查阶段失败；
 *   不能把它覆盖成「目录不可读」，否则规划模型会在没有项目依据的情况下
 *   按错误技术栈臆造路径，进而被 PM2 串成串行依赖链。
 * - 连目录快照都拿不到（目录不存在 / 无权限）：才如实标记目录不可读。
 */
export function formatPlanningProjectInvestigationFailure(input: {
  collectedContext: string | null;
  errorMessage: string;
  workingDir: string;
}): string {
  if (input.collectedContext && input.collectedContext.trim().length > 0) {
    return `${input.collectedContext}\n\n（项目调查阶段失败：${input.errorMessage}。以上是直接采集的目录与配置文件证据，请仅依据这些真实路径与技术栈规划，不要臆造未出现的路径。）`;
  }
  return `（团队工作目录 ${input.workingDir} 当前不可读：${input.errorMessage}。本次规划没有任何项目文件依据；若该目录本应有内容，请检查它是否已挂载进网关容器。）`;
}
