/**
 * 请求工作流日志的 query 补记（只取「文件路径」这一个白名单参数）。
 *
 * `request_workflow_logs` 的 `request.handle` 步骤只记 `method` / `path`，而
 * `resolveRequestPath` 会把 query 整段剥掉。于是「GET /workspace/file → 404」
 * 在排障包里没有任何线索：既不知道哪个文件，也不知道是不是工作区根给错了
 * （2026-11-25 排障）。
 *
 * 这里刻意**不做通用 query 记录**：query 里常见 `token` / OAuth `code` 一类
 * 凭据，整串落库会把排障日志变成泄漏面。只对文件预览类端点取 `path` 参数，
 * 并且截断，保证「知道是哪个文件」而不扩大敏感面。
 */

/** 只对这两个端点补记 `path`：它们承载文本 / 二进制文件预览的 404 排查。 */
const FILE_PREVIEW_PATHS: ReadonlySet<string> = new Set([
  '/workspace/file',
  '/workspace/file/binary',
]);

/** 路径截断上限：足够定位目标文件，又不会把异常超长参数灌进日志表。 */
const MAX_QUERY_PATH_CHARS = 300;

/**
 * 从请求 URL 中读取可记录的 `path` 查询参数。
 *
 * 返回 `undefined` 的三种情况：端点不在白名单、没有 query、`path` 缺失或为空。
 */
export function readRequestQueryPath(requestUrl: string): string | undefined {
  const queryStart = requestUrl.indexOf('?');
  if (queryStart < 0) return undefined;
  if (!FILE_PREVIEW_PATHS.has(requestUrl.slice(0, queryStart))) return undefined;

  const raw = new URLSearchParams(requestUrl.slice(queryStart + 1)).get('path');
  if (raw === null || raw.trim().length === 0) return undefined;
  return raw.length > MAX_QUERY_PATH_CHARS ? `${raw.slice(0, MAX_QUERY_PATH_CHARS - 3)}...` : raw;
}
