import * as SQLite from 'expo-sqlite';

/** 会话运行态。与网关 `sessions.state_status` 同词表。 */
export type LocalSessionStateStatus = 'idle' | 'running' | 'paused';

/** 最近一轮的终态结果；`null` 表示没有可报的结果（旧网关同样回落 null）。 */
export type LocalSessionTurnStatus = 'completed' | 'cancelled' | 'error' | null;

/**
 * 把网关下发的 `state_status` 收窄成枚举。
 *
 * 网关的类型是 `string`（`buildSafeSessionSelectColumns` 直接投影列值），未来新增状态
 * 值时老客户端应该**降级为空闲**而不是把它当运行中——那会让所有旧会话都亮起运行点。
 *
 * 放在 store 层而不是页面内联：`app/sessions.tsx`（Expo Router 活路由）与
 * `app/sessions/new.tsx` 都会写 `state_status`，收窄口径分叉会让同一个后端值
 * 在不同入口显示成不同状态。
 */
export function normalizeLocalSessionStateStatus(
  value: string | undefined,
): LocalSessionStateStatus {
  return value === 'running' || value === 'paused' ? value : 'idle';
}

/** 把网关 `last_turn_status` 收窄成可展示的枚举；未知值回落 null。 */
export function normalizeLocalSessionTurnStatus(value: unknown): LocalSessionTurnStatus {
  return value === 'completed' || value === 'cancelled' || value === 'error' ? value : null;
}

export interface LocalSession {
  id: string;
  title: string | null;
  messages_json: string;
  draft: string;
  created_at: number;
  updated_at: number;
  /**
   * 运行态（网关权威值）。
   *
   * 移动端过去没有这一列，于是**会话列表看不出哪个会话在跑 / 在等审批**——
   * 而网关 `/sessions` 是返回 `state_status` 的，只是本地没接。补上之后列表才能
   * 与 Web 侧栏同口径（运行中 / 等待处理）。
   */
  state_status: LocalSessionStateStatus;
  /** 最近一轮终态（completed / cancelled / error）；error 用于会话列表失败标识。 */
  last_turn_status: LocalSessionTurnStatus;
  /** 本地置顶标记（0 / 1）。网关会话列表不含置顶概念，由移动端本地维护。 */
  pinned: number;
}

export interface LocalMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoningBlocks?: string[];
}

let db: SQLite.SQLiteDatabase | null = null;

/**
 * 建表 + 补列。
 *
 * SQLite 不支持 `ADD COLUMN IF NOT EXISTS`，而 Expo 侧没有迁移框架，所以用
 * `PRAGMA table_info` 自查：升级前装的 App（老库）缺 `state_status` 时补一列。
 * 新库由 `CREATE TABLE` 直接带该列，两条路径结果一致。
 *
 * 补列的默认值必须是 `'idle'`：旧会话在网关那边的真实状态可能是任意值，但升级当下
 * 没有别的可信来源——默认 idle 只会让它们暂时显示成空闲（下一次列表同步就会纠正），
 * 而默认成 running 会让所有历史会话凭空显示成「正在跑」。
 */
async function ensureSchema(database: SQLite.SQLiteDatabase): Promise<void> {
  await database.execAsync(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      messages_json TEXT NOT NULL DEFAULT '[]',
      draft TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      state_status TEXT NOT NULL DEFAULT 'idle',
      last_turn_status TEXT,
      pinned INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
  `);

  const columns = await database.getAllAsync<{ name: string }>('PRAGMA table_info(sessions)');
  if (!columns.some((column) => column.name === 'state_status')) {
    await database.execAsync(
      "ALTER TABLE sessions ADD COLUMN state_status TEXT NOT NULL DEFAULT 'idle'",
    );
  }
  if (!columns.some((column) => column.name === 'last_turn_status')) {
    await database.execAsync('ALTER TABLE sessions ADD COLUMN last_turn_status TEXT');
  }
  if (!columns.some((column) => column.name === 'pinned')) {
    await database.execAsync('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
  }
}

async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!db) {
    const opened = await SQLite.openDatabaseAsync('openwork.db');
    await ensureSchema(opened);
    db = opened;
  }
  return db;
}

/**
 * 写入一条会话。
 *
 * **冲突时只更新「列表元数据」**（`title` / `updated_at` / `state_status`），
 * **不碰 `draft` 与 `messages_json`**。
 *
 * 为什么：这个函数的两个调用方语义完全不同——
 * ① 新建会话（`app/sessions/new.tsx` 与 `app/sessions.tsx` 的 createSession）：id 全新、
 *    不会冲突，INSERT 全字段生效；
 * ② 从网关同步会话列表（`app/sessions.tsx` 的 fetchSessions）：它只拿到列表摘要（标题 / 时间 /
 *    状态），**没有草稿和消息体**，过去却把 `draft` / `messages_json` 一起写成空值——
 *    于是**每次下拉刷新都会清空本地草稿**。`saveDraft` 有写方、暂时没有读方，所以
 *    这个数据破坏一直是隐性的；一旦接上读方就是「草稿莫名其妙消失」。
 *
 * 若将来需要「用远端消息覆盖本地缓存」，另开一个显式函数，不要放宽这里。
 */
export async function upsertSession(session: LocalSession): Promise<void> {
  const database = await getDb();
  await database.runAsync(
    `INSERT INTO sessions (id, title, messages_json, draft, created_at, updated_at, state_status, last_turn_status, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       updated_at = excluded.updated_at,
       state_status = excluded.state_status,
       last_turn_status = excluded.last_turn_status`,
    session.id,
    session.title,
    session.messages_json,
    session.draft,
    session.created_at,
    session.updated_at,
    session.state_status,
    session.last_turn_status,
    session.pinned ? 1 : 0,
  );
}

export async function getSession(id: string): Promise<LocalSession | null> {
  const database = await getDb();
  return database.getFirstAsync<LocalSession>('SELECT * FROM sessions WHERE id = ?', id);
}

export async function listSessions(): Promise<LocalSession[]> {
  const database = await getDb();
  return database.getAllAsync<LocalSession>(
    'SELECT * FROM sessions ORDER BY pinned DESC, updated_at DESC',
  );
}

export async function setSessionPinned(sessionId: string, pinned: boolean): Promise<void> {
  const database = await getDb();
  await database.runAsync('UPDATE sessions SET pinned = ? WHERE id = ?', pinned ? 1 : 0, sessionId);
}

export async function saveDraft(sessionId: string, draft: string): Promise<void> {
  const database = await getDb();
  await database.runAsync(
    'UPDATE sessions SET draft = ?, updated_at = ? WHERE id = ?',
    draft,
    Date.now(),
    sessionId,
  );
}

export async function appendMessage(sessionId: string, message: LocalMessage): Promise<void> {
  const database = await getDb();
  const row = await database.getFirstAsync<{ messages_json: string }>(
    'SELECT messages_json FROM sessions WHERE id = ?',
    sessionId,
  );
  const existing: LocalMessage[] = row ? (JSON.parse(row.messages_json) as LocalMessage[]) : [];
  existing.push(message);
  await database.runAsync(
    'UPDATE sessions SET messages_json = ?, updated_at = ? WHERE id = ?',
    JSON.stringify(existing),
    Date.now(),
    sessionId,
  );
}

export async function deleteSession(id: string): Promise<void> {
  const database = await getDb();
  await database.runAsync('DELETE FROM sessions WHERE id = ?', id);
}

export async function deleteSessions(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const database = await getDb();
  for (const id of ids) {
    await database.runAsync('DELETE FROM sessions WHERE id = ?', id);
  }
}

export async function renameSession(sessionId: string, title: string): Promise<void> {
  const database = await getDb();
  await database.runAsync(
    'UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?',
    title,
    Date.now(),
    sessionId,
  );
}

/** 用户打开失败会话并确认看过之后，清掉本地红点（网关侧 ack 成功后再调用）。 */
export async function clearSessionTurnFailure(sessionId: string): Promise<void> {
  const database = await getDb();
  await database.runAsync('UPDATE sessions SET last_turn_status = NULL WHERE id = ?', sessionId);
}
