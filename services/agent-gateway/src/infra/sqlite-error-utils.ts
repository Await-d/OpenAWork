export function isSqliteMalformedError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return /database disk image is malformed/iu.test(error.message);
}

/**
 * SQLite 约束错误（FK / UNIQUE / NOT NULL / CHECK）。这类失败由请求携带的数据违反约束
 * 引起，属于客户端/数据错误，不应被当作内部故障返回 500。`better-sqlite3` 会带上
 * `SQLITE_CONSTRAINT_*` 形式的 `code`，但消息文本是跨驱动稳定的兜底判据。
 */
export function isSqliteConstraintError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) {
    return true;
  }

  const message = 'message' in error ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' && /constraint failed/iu.test(message);
}

/**
 * SQLite 空间耗尽（`SQLITE_FULL`，errcode 13）。
 *
 * 两种来源都要认：① 库所在文件系统写满；② 查询需要的临时文件建不出来
 * （`temp_store` 默认落盘，大排序 / 临时 B-tree 都要它）。两者的运维处置相同，
 * 且**都不是代码缺陷**——所以不能继续按「未知错误 → 500 服务器内部错误」透出：
 * 那样满盘这件事在客户端和排障面板里会彻底隐身（2026-11-26 现场：三次
 * `GET /sessions` 500，日志只有一句 `database or disk is full`，没有一个数字
 * 说明「还剩多少空间、库多大」，得人工 `df` / `du` 才能把因果接上）。
 *
 * 判定同时认 `code` 与消息文本：`better-sqlite3` 给 `code: 'SQLITE_FULL'`，
 * `bun:sqlite` / `node:sqlite` 的 `code` 形状不完全一致，消息文本是跨驱动稳定的兜底。
 */
export function isSqliteFullError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code.startsWith('SQLITE_FULL')) {
    return true;
  }

  const message = 'message' in error ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' && /database or disk is full/iu.test(message);
}
