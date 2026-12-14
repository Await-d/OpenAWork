/**
 * Composer Queue Store — 会话待发队列的服务端持久化
 *
 * 背景：待发队列原先完全寄生在浏览器侧（Zustand + localStorage + IndexedDB），
 * 导致刷新、换浏览器、换设备（桌面端 ↔ Web）后条目不可见。改为落库后，
 * 网关成为唯一真相源，客户端只做乐观渲染 + 水合。
 *
 * 设计的三个要点：
 * 1. **幂等键复用客户端生成的 itemId**：与 `message/synthetic-message-injection.ts`
 *    一致——同一个 id 重复入队不会产生第二条，天然抵抗「入队请求重试 / 双标签页」。
 * 2. **只存附件元数据**：二进制 Blob 仍由客户端 IndexedDB 持有，避免为一个纯文本
 *    的排队功能引入文件上传 + 生命周期 GC。前端据此比对本地 Blob，对不上时回退为
 *    `requiresAttachmentRebind`，让用户重新选文件而不是静默丢附件。
 * 3. **归属用 `user_id` 而非 email**：与会话子域其它表（`session_entry` /
 *    `message_v2`）保持一致，且 email 可变更、不适合做约束键。
 *
 * 消费语义沿用「先落库、后唤醒」：是否发出由客户端依据会话空闲状态决定，
 * 本模块不注册任何定时重试。
 */

import {
  sqliteAll,
  sqliteGet,
  sqliteRun,
  sqliteRunWithChanges,
  sqliteTransaction,
} from '../infra/db.js';

/** 附件元数据（与前端 `AttachmentItem` 对齐，仅保留重建预览所需字段）。 */
export interface ComposerQueueAttachment {
  /**
   * 跨端存储引用：客户端入队后把附件上传到 `/sessions/:id/artifacts` 得到的 id。
   *
   * 有它，另一台设备水合时才能把二进制拉回去（`GET .../artifacts/:id/content`）；
   * 没有它，条目在这端只能退化成本地附件（取不到就标记需重新选择）。
   * 可选是刻意的：上传失败、旧版本客户端写入的条目都不带该字段。
   */
  artifactId?: string;
  id: string;
  name: string;
  sizeBytes: number;
  type: 'audio' | 'file' | 'image' | 'video';
}

/**
 * 队列条目的投递语义。
 *
 * - `queued`（默认）：等当前回合结束后按 FIFO 发出，即既有行为；
 * - `steering`：**立刻发送**——在会话正在跑时，于当前回合的**下一个工具调用边界**
 *   把这条消息插进对话历史，模型在同一回合内就能读到它并调整方向（见
 *   `composer-queue-steering.ts`）。会话空闲时它等价于「马上发这一条」，优先于
 *   队列里的其它条目。
 */
export type ComposerQueueDeliveryMode = 'queued' | 'steering';

export interface ComposerQueueItem {
  attachmentItems: ComposerQueueAttachment[];
  /**
   * 投递语义。缺省视为 `queued`：旧行（该列尚未存在的历史数据）与旧客户端
   * 都按既有「排队等空闲」路径处理。
   */
  deliveryMode: ComposerQueueDeliveryMode;
  enqueuedAt: number;
  id: string;
  requiresAttachmentRebind: boolean;
  text: string;
}

interface ComposerQueueRow {
  attachment_items_json: string;
  delivery_mode: string | null;
  enqueued_at: number;
  id: string;
  requires_attachment_rebind: number;
  text: string;
}

/** 把库里的原始字符串收敛成封闭枚举，脏值一律按 `queued` 处理。 */
function normalizeDeliveryMode(value: string | null): ComposerQueueDeliveryMode {
  return value === 'steering' ? 'steering' : 'queued';
}

/** 单条队列消息的文本长度上限——与前端输入框的实际上限同量级，防止单行塞爆库。 */
export const COMPOSER_QUEUE_TEXT_MAX_LENGTH = 200_000;

/** 单条队列消息允许携带的附件数量上限。 */
export const COMPOSER_QUEUE_ATTACHMENT_MAX_COUNT = 32;

function normalizeAttachmentType(value: string): ComposerQueueAttachment['type'] {
  return value === 'image' || value === 'audio' || value === 'video' ? value : 'file';
}

/**
 * 解析落库的附件 JSON。
 *
 * 库里的 JSON 是历史写入的产物，可能来自旧版本客户端，因此这里做**收敛解析**而非
 * 抛错：单条脏数据不应让整条队列读取失败——最坏情况退化成「无附件」，用户仍能
 * 看到并发出文本。
 */
function parseAttachmentItems(raw: string): ComposerQueueAttachment[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }

  const attachments: ComposerQueueAttachment[] = [];
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const candidate = entry as Record<string, unknown>;
    const id = typeof candidate.id === 'string' ? candidate.id : '';
    const name = typeof candidate.name === 'string' ? candidate.name : '';
    if (id.length === 0 || name.length === 0) {
      continue;
    }
    const rawSize = candidate.sizeBytes;
    const rawArtifactId = candidate.artifactId;
    attachments.push({
      ...(typeof rawArtifactId === 'string' && rawArtifactId.length > 0
        ? { artifactId: rawArtifactId }
        : {}),
      id,
      name,
      sizeBytes: typeof rawSize === 'number' && Number.isFinite(rawSize) ? rawSize : 0,
      type: normalizeAttachmentType(typeof candidate.type === 'string' ? candidate.type : 'file'),
    });
  }
  return attachments;
}

function toComposerQueueItem(row: ComposerQueueRow): ComposerQueueItem {
  return {
    attachmentItems: parseAttachmentItems(row.attachment_items_json),
    deliveryMode: normalizeDeliveryMode(row.delivery_mode),
    enqueuedAt: row.enqueued_at,
    id: row.id,
    requiresAttachmentRebind: row.requires_attachment_rebind === 1,
    text: row.text,
  };
}

/**
 * 列出某会话的待发队列，按入队时间升序（FIFO）。
 *
 * 同时按 `session_id` 与 `user_id` 过滤：即便路由层已经做过归属校验，
 * 这里再带一次 `user_id` 可以避免调用方误传他人 sessionId 时发生越权读取。
 */
export function listComposerQueueItems(input: {
  sessionId: string;
  userId: string;
}): ComposerQueueItem[] {
  const rows = sqliteAll<ComposerQueueRow>(
    `SELECT id, text, attachment_items_json, requires_attachment_rebind, enqueued_at, delivery_mode
       FROM session_composer_queue
      WHERE session_id = ? AND user_id = ?
      ORDER BY enqueued_at ASC, rowid ASC`,
    [input.sessionId, input.userId],
  );
  return rows.map(toComposerQueueItem);
}

/**
 * 列出「仍有待发条目」的会话（服务端兜底扫描用）。
 *
 * 只回 `session_id` / `user_id` 两列，**刻意不读条目内容**：调用方（空闲兜底扫描）
 * 的用途是「找出还挂着队列的会话，逐个唤醒消费」，把整行正文拉出来只会在长队列上
 * 白读一遍文本与附件 JSON。
 *
 * 三条口径：
 * - `GROUP BY session_id, user_id`：同一会话排了 N 条只返回一行（否则扫描预算会被
 *   一个会话吃光）；
 * - 排序取 `MIN(enqueued_at)`：**等得最久的那条排在前面**，扫描预算不足时先覆盖
 *   最可能被用户认为「卡住了」的会话；
 * - `limit` 收敛到 `[1, 500]`：调用方传 0 / 负数不应该变成「全表扫」，
 *   传超大值也不应该让一次扫描拖住事件循环（`bun:sqlite` 是同步 API）。
 */
export function listComposerQueueScopes(input: { limit: number }): Array<{
  sessionId: string;
  userId: string;
}> {
  const rawLimit = Number.isFinite(input.limit) ? Math.trunc(input.limit) : 1;
  const limit = Math.min(500, Math.max(1, rawLimit));
  const rows = sqliteAll<{ session_id: string; user_id: string }>(
    `SELECT session_id, user_id
       FROM session_composer_queue
      GROUP BY session_id, user_id
      ORDER BY MIN(enqueued_at) ASC, session_id ASC
      LIMIT ?`,
    [limit],
  );
  return rows.map((row) => ({ sessionId: row.session_id, userId: row.user_id }));
}

/**
 * 入队一条待发消息（幂等）。
 *
 * `itemId` 由客户端生成并作为唯一主键：重复提交同一条不会重复入库，调用方可
 * 无脑重试。已存在时**不覆盖**——这样「入队 → 响应丢包 → 重试」不会把条目重置到
 * 队尾，破坏 FIFO 顺序。
 */
export function enqueueComposerQueueItem(input: {
  attachmentItems: ComposerQueueAttachment[];
  enqueuedAt: number;
  itemId: string;
  requiresAttachmentRebind: boolean;
  sessionId: string;
  text: string;
  userId: string;
}): { created: boolean; item: ComposerQueueItem } {
  const attachmentItems = input.attachmentItems.slice(0, COMPOSER_QUEUE_ATTACHMENT_MAX_COUNT);
  const existing = sqliteGet<ComposerQueueRow>(
    `SELECT id, text, attachment_items_json, requires_attachment_rebind, enqueued_at, delivery_mode
       FROM session_composer_queue
      WHERE id = ? AND session_id = ? AND user_id = ?
      LIMIT 1`,
    [input.itemId, input.sessionId, input.userId],
  );
  if (existing) {
    return { created: false, item: toComposerQueueItem(existing) };
  }

  sqliteRun(
    `INSERT INTO session_composer_queue
       (id, session_id, user_id, text, attachment_items_json, requires_attachment_rebind, enqueued_at, delivery_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    [
      input.itemId,
      input.sessionId,
      input.userId,
      input.text.slice(0, COMPOSER_QUEUE_TEXT_MAX_LENGTH),
      JSON.stringify(attachmentItems),
      input.requiresAttachmentRebind ? 1 : 0,
      input.enqueuedAt,
      // 入队一律以 `queued` 起步：`steering` 是用户在面板上显式点「立刻发送」才设的
      // 一次性意图，不随入队参数传递（重试 / 双标签页写入不会把它卷回来）。
      'queued',
    ],
  );

  // 以 `created` 表达「本次是否真新建」：ON CONFLICT 命中时回读既有行，
  // 让调用方拿到的是库里的权威内容而非本次提交的入参。
  const persisted = sqliteGet<ComposerQueueRow>(
    `SELECT id, text, attachment_items_json, requires_attachment_rebind, enqueued_at, delivery_mode
       FROM session_composer_queue
      WHERE id = ? LIMIT 1`,
    [input.itemId],
  );
  if (!persisted) {
    // 理论上不可达（仅在并发删除命中时发生）；返回入参构造的等价视图，
    // 保证调用方不会因为一次竞态而丢掉刚入队的条目。
    return {
      created: true,
      item: {
        attachmentItems,
        deliveryMode: 'queued',
        enqueuedAt: input.enqueuedAt,
        id: input.itemId,
        requiresAttachmentRebind: input.requiresAttachmentRebind,
        text: input.text.slice(0, COMPOSER_QUEUE_TEXT_MAX_LENGTH),
      },
    };
  }
  return { created: true, item: toComposerQueueItem(persisted) };
}

/** 按 id 读取单条待发消息；不存在或不属于该会话 / 用户时返回 null。 */
export function getComposerQueueItem(input: {
  itemId: string;
  sessionId: string;
  userId: string;
}): ComposerQueueItem | null {
  const row = sqliteGet<ComposerQueueRow>(
    `SELECT id, text, attachment_items_json, requires_attachment_rebind, enqueued_at, delivery_mode
       FROM session_composer_queue
      WHERE id = ? AND session_id = ? AND user_id = ?
      LIMIT 1`,
    [input.itemId, input.sessionId, input.userId],
  );
  return row ? toComposerQueueItem(row) : null;
}

/**
 * 回填条目的附件元数据（客户端把跨端副本上传成功后写入 `artifactId`），
 * 可选地同时清除「需重新选择附件」标记。
 *
 * 只更新附件 JSON 与 rebind 两列：文本、入队时间与 claim 租约都不受影响——上传通常
 * 在入队后几百毫秒内完成，而此刻另一端可能已经抢到发送权，动 claim 字段会破坏租约互斥。
 * 条目不存在（已被消费 / 移出）时返回 null，调用方据此回收刚上传的孤儿副本。
 */
export function updateComposerQueueItemAttachments(input: {
  attachmentItems: ComposerQueueAttachment[];
  itemId: string;
  requiresAttachmentRebind?: boolean;
  sessionId: string;
  userId: string;
}): ComposerQueueItem | null {
  const existing = getComposerQueueItem(input);
  if (!existing) {
    return null;
  }
  const attachmentItems = input.attachmentItems.slice(0, COMPOSER_QUEUE_ATTACHMENT_MAX_COUNT);
  // 未显式传值时保持原状：附件回填与 rebind 标记是两个独立事实，不互相隐式覆盖。
  const requiresAttachmentRebind =
    input.requiresAttachmentRebind ?? existing.requiresAttachmentRebind;
  sqliteRun(
    `UPDATE session_composer_queue
        SET attachment_items_json = ?, requires_attachment_rebind = ?
      WHERE id = ? AND session_id = ? AND user_id = ?`,
    [
      JSON.stringify(attachmentItems),
      requiresAttachmentRebind ? 1 : 0,
      input.itemId,
      input.sessionId,
      input.userId,
    ],
  );
  return { ...existing, attachmentItems, requiresAttachmentRebind };
}

/**
 * 设置一条待发消息的投递语义（「立刻发送」/ 改回排队）。
 *
 * 只动 `delivery_mode` 一列：文本、附件、入队时间与 claim 租约全部不受影响。刻意**不动**
 * 入队时间——`steering` 条目的优先级由语义本身表达，不靠把它伪装成刚入队（否则用户
 * 连点两次会打乱同一会话里多条 steering 的相对顺序）。
 *
 * 条目不存在（已被消费 / 移出）时返回 null，路由据此回 404；调用方不应把它当成失败重试。
 */
export function setComposerQueueItemDeliveryMode(input: {
  deliveryMode: ComposerQueueDeliveryMode;
  itemId: string;
  sessionId: string;
  userId: string;
}): ComposerQueueItem | null {
  const existing = getComposerQueueItem(input);
  if (!existing) {
    return null;
  }
  if (existing.deliveryMode === input.deliveryMode) {
    // 幂等：重复点击同一状态不产生写入，也就不产生额外的行变化事件。
    return existing;
  }
  sqliteRun(
    `UPDATE session_composer_queue
        SET delivery_mode = ?
      WHERE id = ? AND session_id = ? AND user_id = ?`,
    [input.deliveryMode, input.itemId, input.sessionId, input.userId],
  );
  return { ...existing, deliveryMode: input.deliveryMode };
}

/** 重排结果：`updated` 带回权威顺序；`stale` 表示客户端拿的是一份过期的队列快照。 */
export type ComposerQueueReorderResult =
  { items: ComposerQueueItem[]; status: 'updated' } | { status: 'stale' };

/** 两个 id 序列是否「完全同集」——长度、去重后集合都必须一致。 */
function isSameIdSet(currentIds: readonly string[], requestedIds: readonly string[]): boolean {
  if (currentIds.length !== requestedIds.length) {
    return false;
  }
  const requestedSet = new Set(requestedIds);
  // 含重复 id 的请求必然是脏数据（长度相同但集合更小），不能按它重排。
  if (requestedSet.size !== requestedIds.length) {
    return false;
  }
  return currentIds.every((id) => requestedSet.has(id));
}

/** 待发队列重排的 id 数量上限。 */
export const COMPOSER_QUEUE_REORDER_MAX_ITEMS = 200;

/**
 * 重排队列：按给定 id 顺序重写每行的 `enqueued_at`。
 *
 * **为什么复用 `enqueued_at` 而不是新增 `sort_order` 列**：排序键
 * （`ORDER BY enqueued_at ASC, rowid ASC`）被四条路径共用——列表读取、steering 顺序、
 * 空闲兜底扫描的「等最久」排序、以及「起轮失败时按原 `enqueuedAt` 幂等回填以保持原位」。
 * 新增一列要求这四条路径全部改口径，且回填路径必须额外携带该列值；漏一处就是顺序
 * 静默错乱（正是最难排查的一类缺陷）。把顺序编码进既有的时间列，上述路径**零改动**
 * 即自动跟随。
 *
 * 四条不变量：
 * - **`base = MIN(enqueued_at)`**：编号从本会话最早时间起算，因此该会话在空闲扫描里的
 *   「等最久」优先级不变（MIN 不减，甚至更小）；
 * - **步进 1 且整队同批重写** ⇒ 新值在一个会话内互不重复，`rowid` 兜底排序不再介入；
 * - **`base + n - 1` 必须严格小于 `now`**：否则重排之后紧接着入队的新条目（`Date.now()`
 *   落在这些编号中间）会排到队首之前。时间戳异常（未来时间、同毫秒批量入队）时把 base
 *   收回到 `now - n`；
 * - **`itemIds` 必须与当前队列完全同集**：客户端发来的是它水合时的快照，两端并发入队 /
 *   消费会让快照过期。此时返回 `stale` 让调用方重读，而不是按一份残缺名单重排——那会把
 *   没列进去的条目甩到队尾，且没有任何一方知道顺序已经错了。
 *
 * 单条 / 空队列视为成功且不写入：顺序无从调整，重复调用保持幂等。
 */
export function reorderComposerQueueItems(input: {
  itemIds: readonly string[];
  now: number;
  sessionId: string;
  userId: string;
}): ComposerQueueReorderResult {
  const scope = { sessionId: input.sessionId, userId: input.userId };
  const current = listComposerQueueItems(scope);
  const currentIds = current.map((item) => item.id);
  if (!isSameIdSet(currentIds, input.itemIds)) {
    return { status: 'stale' };
  }
  if (currentIds.length <= 1) {
    return { items: current, status: 'updated' };
  }

  const minEnqueuedAt = current.reduce(
    (min, item) => (item.enqueuedAt < min ? item.enqueuedAt : min),
    current[0]?.enqueuedAt ?? input.now,
  );
  // `now - n` 而非 `now - n + 1`：最坏情况最后一个编号落在 `now - 1`，给下一次入队留出
  // 至少 1ms 的余量（同毫秒入队不会插到重排结果中间）。
  const base = Math.min(minEnqueuedAt, input.now - currentIds.length);

  sqliteTransaction(() => {
    input.itemIds.forEach((itemId, index) => {
      sqliteRun(
        `UPDATE session_composer_queue
            SET enqueued_at = ?
          WHERE id = ? AND session_id = ? AND user_id = ?`,
        [base + index, itemId, input.sessionId, input.userId],
      );
    });
  });

  return { items: listComposerQueueItems(scope), status: 'updated' };
}

/**
 * 列出某会话里所有「立刻发送」条目（按入队时间升序）。
 *
 * 面向回合内插入：它**不看 FIFO 位置**——`steering` 是用户显式表达的「插话」意图，
 * 不应被前面排队的普通条目挡住。这与 `takeComposerQueueAutoRun` 的「只消费队首」
 * 不矛盾：后者服务于回合结束后的 FIFO 消费，两者不会在同一时刻竞争（回合内 vs
 * 回合收尾）。多条 steering 之间仍按入队顺序，先排的先插，避免用户看到次序颠倒。
 */
export function listComposerQueueSteeringItems(input: {
  sessionId: string;
  userId: string;
}): ComposerQueueItem[] {
  const rows = sqliteAll<ComposerQueueRow>(
    `SELECT id, text, attachment_items_json, requires_attachment_rebind, enqueued_at, delivery_mode
       FROM session_composer_queue
      WHERE session_id = ? AND user_id = ? AND delivery_mode = 'steering'
      ORDER BY enqueued_at ASC, rowid ASC`,
    [input.sessionId, input.userId],
  );
  return rows.map(toComposerQueueItem);
}

/** 移除单条待发消息（移出队列 / 恢复回输入框）。返回是否确实删掉了行。 */
export function removeComposerQueueItem(input: {
  itemId: string;
  sessionId: string;
  userId: string;
}): boolean {
  return (
    sqliteRunWithChanges(
      'DELETE FROM session_composer_queue WHERE id = ? AND session_id = ? AND user_id = ?',
      [input.itemId, input.sessionId, input.userId],
    ) > 0
  );
}

/** 清空某会话的待发队列，返回删除条数。 */
export function clearComposerQueue(input: { sessionId: string; userId: string }): number {
  return sqliteRunWithChanges(
    'DELETE FROM session_composer_queue WHERE session_id = ? AND user_id = ?',
    [input.sessionId, input.userId],
  );
}

/** 待发队列条数——供会话删除 / 压缩路径判断是否还有残留。 */
export function countComposerQueueItems(input: { sessionId: string; userId: string }): number {
  const row = sqliteGet<{ count: number }>(
    'SELECT COUNT(*) AS count FROM session_composer_queue WHERE session_id = ? AND user_id = ?',
    [input.sessionId, input.userId],
  );
  return row?.count ?? 0;
}

/**
 * 默认消费租约时长。
 *
 * 取 60s 是权衡两端：必须显著长于一次正常发送（通常 <5s），否则另一端会在发送途中
 * 抢到租约造成重复；又不能太长，否则客户端崩溃/断网后条目要卡很久才能被别的端接手。
 */
export const COMPOSER_QUEUE_CLAIM_LEASE_MS = 60_000;

export interface ComposerQueueClaimResult {
  claimed: boolean;
  itemId: string;
}

/** 租约时长上下限——客户端传 0 或超大值都会让互斥语义失效，故在此夹紧。 */
const CLAIM_LEASE_MIN_MS = 5_000;
const CLAIM_LEASE_MAX_MS = 5 * 60_000;

function clampLeaseMs(leaseMs: number): number {
  if (!Number.isFinite(leaseMs)) {
    return COMPOSER_QUEUE_CLAIM_LEASE_MS;
  }
  return Math.min(CLAIM_LEASE_MAX_MS, Math.max(CLAIM_LEASE_MIN_MS, Math.trunc(leaseMs)));
}

/**
 * 原子 claim 一条待发消息，独占其发送权。
 *
 * **为什么需要它**：队列在服务端，而「判断空闲 → 发送」发生在客户端。同一会话被多端
 * （桌面端 ↔ Web）或同机多标签页打开时，各端都水合到了同一条待发消息，会各自把它发
 * 一遍——用户看到的是同一条消息被重复发送。claim 把互斥下沉到数据库：一条 UPDATE 的
 * WHERE 里同时判定「未被他人持有」与「自己的持有可续期」，天然原子，不依赖事务隔离级别。
 *
 * 三个细节：
 * 1. `claimed_by = ?` 也算命中——同一客户端重试（网络抖动导致响应丢失）能续自己的租约，
 *    不会把自己锁死；
 * 2. 租约过期（`claimed_until <= now`）即可被抢占，防止持权方崩溃后条目永久卡死；
 * 3. 返回 false **不是错误**，而是「别人正在处理」，调用方应跳过而非重试。
 */
export function claimComposerQueueItem(input: {
  clientId: string;
  itemId: string;
  leaseMs: number;
  now: number;
  sessionId: string;
  userId: string;
}): boolean {
  return (
    claimComposerQueueItems({
      ...input,
      itemIds: [input.itemId],
    })[0]?.claimed === true
  );
}

export function claimComposerQueueItems(input: {
  clientId: string;
  itemIds: readonly string[];
  leaseMs: number;
  now: number;
  sessionId: string;
  userId: string;
}): ComposerQueueClaimResult[] {
  const itemIds = [...new Set(input.itemIds)];
  if (itemIds.length === 0) {
    return [];
  }

  const leaseMs = clampLeaseMs(input.leaseMs);
  return sqliteTransaction(() =>
    itemIds.map((itemId) => ({
      claimed:
        sqliteRunWithChanges(
          `UPDATE session_composer_queue
              SET claimed_by = ?, claimed_until = ?
            WHERE id = ? AND session_id = ? AND user_id = ?
              AND (claimed_by IS NULL
                   OR claimed_until IS NULL
                   OR claimed_until <= ?
                   OR claimed_by = ?)`,
          [
            input.clientId,
            input.now + leaseMs,
            itemId,
            input.sessionId,
            input.userId,
            input.now,
            input.clientId,
          ],
        ) > 0,
      itemId,
    })),
  );
}

/**
 * 释放 claim——发送失败时调用，把条目交还给队列。
 *
 * 谓词里带 `claimed_by = ?`：只有当前持有者能释放，避免「A 失败释放时 B 已经抢到租约」
 * 这种交错把 B 的锁误删。
 */
export function releaseComposerQueueItem(input: {
  clientId: string;
  itemId: string;
  sessionId: string;
  userId: string;
}): boolean {
  return (
    sqliteRunWithChanges(
      `UPDATE session_composer_queue
          SET claimed_by = NULL, claimed_until = NULL
        WHERE id = ? AND session_id = ? AND user_id = ? AND claimed_by = ?`,
      [input.itemId, input.sessionId, input.userId, input.clientId],
    ) > 0
  );
}
