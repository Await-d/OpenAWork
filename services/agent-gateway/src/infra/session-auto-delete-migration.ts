/**
 * 会话自动清理的配置表。
 *
 * **单行表（`id = 1`）**：自动清理是网关级能力，一个进程只有一个 janitor，配置天然
 * 全局唯一，没有按用户分行的意义。与 `message_limits` 同构 —— 那里也是单行表。
 *
 * 用单行表而不是复用 `user_settings`：后者是 `UNIQUE(user_id, key)` 的**用户级**偏好，
 * 而 janitor 会删所有用户的会话。把全局配置挂在某个用户行上，语义上等于「谁先保存
 * 谁的话算数」，且管理员换人后配置归属会变得不可解释。
 */
export function migrateSessionAutoDeleteSettings(db: { exec(sql: string): unknown }): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_auto_delete_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL,
      idle_days INTEGER NOT NULL,
      dry_run INTEGER NOT NULL,
      max_roots INTEGER NOT NULL,
      max_sessions INTEGER NOT NULL,
      max_scanned INTEGER NOT NULL,
      batch_size INTEGER NOT NULL,
      interval_hours INTEGER NOT NULL,
      start_delay_ms INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
}
