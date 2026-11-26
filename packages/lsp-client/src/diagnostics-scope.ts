import { isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * 判断 `target` 是否位于 `root` 之内（含 `root` 自身）。
 *
 * 用 `path.relative` 而不是 `startsWith`：`/repo-other/a.ts` 以 `/repo` 为前缀，
 * 却不是它的子路径——前缀判断会把隔壁项目整个算进工作区，这正是「LSP 报的错
 * 属于另一个项目」的成因之一。
 *
 * 大小写：Windows / macOS 的默认文件系统大小写不敏感，统一按小写比较。否则
 * `C:\Repo` 与 `c:\repo` 会被当成不同位置，同一文件在诊断 key 与工作区根写法
 * 不一致时会被静默漏掉。
 */
export function isPathInside(target: string, root: string): boolean {
  if (!target || !root) return false;
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  const normalize = (input: string): string => {
    const absolute = resolve(input);
    return caseInsensitive ? absolute.toLowerCase() : absolute;
  };

  const rel = relative(normalize(root), normalize(target));
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${sep}`);
}

/**
 * 按工作区根过滤 `filePath → 诊断` 映射。
 *
 * 过滤在**文件路径**上做，而不是在 LSP client 的 `root` 上：`root` 是「最近的
 * package.json」（子包级，见 `server.ts` 的 `NearestRoot`），同一个工作区在
 * monorepo 里会 spawn 出多个 root——按 root 筛会漏掉同工作区其它子包的诊断，
 * 按路径筛不会。
 *
 * `workspaceRoot` 为空时原样返回：未绑定工作区的会话保持既有全量语义，不因
 * 本次收口变成「什么都看不到」。
 */
export function filterDiagnosticsByWorkspace<T>(
  diagnostics: Record<string, T[]>,
  workspaceRoot?: string,
): Record<string, T[]> {
  if (!workspaceRoot) return diagnostics;

  const filtered: Record<string, T[]> = {};
  for (const [filePath, entries] of Object.entries(diagnostics)) {
    if (!isPathInside(filePath, workspaceRoot)) continue;
    filtered[filePath] = entries;
  }
  return filtered;
}
