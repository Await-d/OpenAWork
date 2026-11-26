import type { ChatMessage } from './message-model.js';
import {
  areStronglyIdenticalMessages,
  createSnapshotMessageComparator,
} from './message-equivalence.js';

function identityKeys(message: ChatMessage): string[] {
  const keys = [`id:${message.id}`];
  if (message.clientRequestId) {
    keys.push(`request:${message.role}:${message.clientRequestId}`);
  }
  if (message.role === 'assistant') {
    for (const part of message.parts ?? []) {
      keys.push(`part:${part.id}`);
      if (part.type === 'tool') keys.push(`tool:${part.toolCallId}`);
    }
  }
  return keys;
}

/**
 * 内容指纹：把模糊匹配的候选集从「该 role 的全部历史」收窄到「内容相同的那些」。
 *
 * 背景（实测）：旧实现对每条 `reconciled` 消息都取该 role 的**全部**历史索引做深比较，
 * 于是最终去重的成本是 O(n²)。2000 条历史实测 201ms/拍，而这条路径在会话 running
 * 期间每 1 秒跑一次 —— 单次 200ms 的长任务正是长会话卡顿的来源。
 *
 * 指纹只用于筛候选，是否算重复仍由 `areStronglyIdenticalMessages` / `equivalent`
 * 判定，因此收窄不会误合并。
 */
function buildContentKey(message: ChatMessage): string {
  return `${message.role}\u0000${message.content}`;
}

/**
 * 消息指纹缓存，**模块级**而非实例级。
 *
 * `SnapshotDuplicateIndex` 是每拍新建的（`reconcileSnapshotChatMessages` 内部），
 * 若把缓存挂在实例上，2000 条历史的指纹每拍都要重算一遍（每条要拼 role + 全文
 * content，合计每拍几百 KB 临时字符串）。消息对象不可变，且
 * `recycleUnchangedMessageReferences` 保证历史复用同一对象，因此可以安全跨实例
 * 复用；WeakMap 随消息对象回收，不滞留内存。
 */
const contentKeyByMessage = new WeakMap<ChatMessage, string>();

function contentKeyOf(message: ChatMessage): string {
  const cached = contentKeyByMessage.get(message);
  if (cached !== undefined) return cached;
  const key = buildContentKey(message);
  contentKeyByMessage.set(message, key);
  return key;
}

/**
 * 权威快照之间只比较强身份；模糊匹配仍仅用于本地副本。
 * 常见的全量快照不再为每条消息扫描整个前缀，且保留原来最早命中的语义。
 *
 * ## 候选集（改动的核心）
 *
 * | 查找方 | 模糊候选来源 | 理由 |
 * | --- | --- | --- |
 * | 快照消息 | `localByRole`（本地副本，数量极少） | 服务端可能给同一回合换了 id，本地副本要靠模糊匹配对上 |
 * | 历史消息 | `byContentKey` ∪ `snapshotByRole` | 内容相同者覆盖「同文不同 id」；快照消息按 role 兜底覆盖 content 不同的形态 |
 *
 * `snapshotByRole` 这一项不可省：`compareSnapshotMessages` 专门为「同一回答的本地终稿
 * vs 服务端快照」开了按**正文**比较的分支，而两者的 `content` JSON 会因工具状态序列化
 * 不同而不一致。只按内容指纹筛候选会漏掉这类副本，导致同一条回答显示两次。
 * 快照消息只有最近若干轮（`messageLimit` 量级），因此这项兜底的代价是 O(快照数)。
 */
export class SnapshotDuplicateIndex {
  private readonly identities = new Map<string, Set<number>>();
  /** 本地副本（非快照）按 role 索引，供快照消息模糊匹配。 */
  private readonly localByRole = new Map<ChatMessage['role'], Set<number>>();
  /** 快照消息按 role 索引，供历史消息兜底模糊匹配。 */
  private readonly snapshotByRole = new Map<ChatMessage['role'], Set<number>>();
  /** 内容指纹 → 已注册索引。模糊匹配只在这些候选里做深比较。 */
  private readonly byContentKey = new Map<string, Set<number>>();

  constructor(
    private readonly snapshotIds: ReadonlySet<string>,
    private readonly equivalent = createSnapshotMessageComparator(),
  ) {}

  register(index: number, message: ChatMessage): void {
    for (const key of identityKeys(message)) this.add(this.identities, key, index);
    if (this.snapshotIds.has(message.id)) {
      this.add(this.snapshotByRole, message.role, index);
    } else {
      this.add(this.localByRole, message.role, index);
    }
    this.add(this.byContentKey, contentKeyOf(message), index);
  }

  replace(index: number, previous: ChatMessage, next: ChatMessage): void {
    for (const key of identityKeys(previous)) this.remove(this.identities, key, index);
    this.remove(this.localByRole, previous.role, index);
    this.remove(this.snapshotByRole, previous.role, index);
    this.remove(this.byContentKey, contentKeyOf(previous), index);
    this.register(index, next);
  }

  find(message: ChatMessage, output: readonly ChatMessage[]): number {
    const candidates = new Set<number>();
    for (const key of identityKeys(message)) {
      for (const index of this.identities.get(key) ?? []) candidates.add(index);
    }
    const isSnapshot = this.snapshotIds.has(message.id);
    if (isSnapshot) {
      for (const index of this.localByRole.get(message.role) ?? []) candidates.add(index);
    } else {
      for (const index of this.byContentKey.get(contentKeyOf(message)) ?? []) {
        candidates.add(index);
      }
      for (const index of this.snapshotByRole.get(message.role) ?? []) candidates.add(index);
    }

    let firstMatch = -1;
    for (const index of candidates) {
      if (firstMatch >= 0 && index >= firstMatch) continue;
      const existing = output[index]!;
      const matches =
        isSnapshot && this.snapshotIds.has(existing.id)
          ? areStronglyIdenticalMessages(existing, message)
          : areStronglyIdenticalMessages(existing, message) ||
            (!(existing.clientRequestId && message.clientRequestId) &&
              this.equivalent(existing, message));
      if (matches) firstMatch = index;
    }
    return firstMatch;
  }

  private add<K>(map: Map<K, Set<number>>, key: K, index: number): void {
    let indices = map.get(key);
    if (!indices) {
      indices = new Set<number>();
      map.set(key, indices);
    }
    indices.add(index);
  }

  private remove<K>(map: Map<K, Set<number>>, key: K, index: number): void {
    const indices = map.get(key);
    if (!indices) return;
    indices.delete(index);
    if (indices.size === 0) map.delete(key);
  }
}
