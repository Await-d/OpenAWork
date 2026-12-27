import {
  appendSessionMessageV2 as appendSessionMessage,
  getSessionMessageByRequestId,
} from '../message/message-v2-adapter.js';
import type { MessageContent } from '@openAwork/shared';
import { resolveSessionInputImage } from '../message/input-image-resolver.js';
import { materializeInputImageFiles } from '../message/input-image-files.js';
import { maybeAutoTitle } from './session-title.js';
import type { ModelRouteConfig } from '../provider/model-router.js';
import { generateSessionTitleLlm, shouldRefreshSessionTitle } from './session-title-llm.js';
import { sqliteGet, sqliteTransaction } from '../infra/db.js';
import { parseSessionMetadataJson } from './session-workspace-metadata.js';
import { isGatewayInternalRequestKey } from '../handoff/store/handoff-store.js';
import { appendSessionEvent } from './session-entry-store.js';
import { maybePruneSessionInlineImages } from './inline-image-retention.js';
import { makeSessionEventId } from './session-event.js';
import { maybeOffloadUserInputContent } from './user-input-file-offload.js';
import {
  buildSyntheticRequestContextBlock,
  type SyntheticRequestContext,
} from '../routes/stream-system-prompts.js';

export interface PersistStreamUserMessageInput {
  clientRequestId: string;
  content?: MessageContent[];
  displayMessage?: string;
  message: string;
  sessionId: string;
  userId: string;
  /** 会话主对话路由，同时用于标题 / 图标生成（图标不依赖全局 fast 选型）。 */
  route?: ModelRouteConfig;
  /**
   * Per-request dynamic context (capability list, keyword-detector reminder,
   * companion prompt, ...) that mirrors oh-my-opencode's
   * `experimental.chat.messages.transform` injection. Persisted as a
   * `synthetic: true` text part *before* the user's text part so the prompt-
   * cache prefix stays byte-stable across turns instead of being mutated in
   * memory only when a message is the latest user turn.
   */
  syntheticContext?: SyntheticRequestContext;
}

/**
 * 解析用户正文的基础 part 列表（未包 synthetic 前后块）。
 *
 * 从 `resolvePersistedUserContent` 拆出：长输入自动落盘（`maybeOffloadUserInputContent`）
 * 必须在 `sqliteTransaction` **之外**做文件 I/O，所以基础 part 要先在事务外构造。
 */
export function resolvePersistedUserBaseContent(input: {
  sessionId: string;
  content: MessageContent[] | undefined;
  text: string;
}): MessageContent[] {
  if (!input.content || input.content.length === 0) {
    return [{ type: 'text', text: input.text }];
  }
  return input.content.map((item) =>
    item.type === 'input_image' ? resolveSessionInputImage(input.sessionId, item) : item,
  );
}

function resolvePersistedUserContent(
  baseContent: MessageContent[],
  syntheticContext: SyntheticRequestContext | undefined,
) {
  // Persist per-turn synthetic content as a leading `synthetic: true` text
  // part (`<system-reminder>...</system-reminder>`): injectedPrompt +
  // capabilityContext + memoryBlock + companionPrompt.
  //
  // Mirrors opencode's `insertReminders` → `sessions.updatePart()` flow so
  // the per-turn dynamic block becomes part of the message body and stays
  // byte-stable across subsequent turns, instead of being mutated only on
  // whichever message currently happens to be the latest user turn (which
  // broke prompt-cache prefixes — see `injectSyntheticRequestContextUnified`
  // history).
  const leadingPart: MessageContent | null = (() => {
    if (!syntheticContext) return null;
    const block = buildSyntheticRequestContextBlock(syntheticContext);
    if (!block) return null;
    return {
      type: 'text',
      text: `<system-reminder>\n${block}\n</system-reminder>`,
      synthetic: true,
    };
  })();

  return [...(leadingPart ? [leadingPart] : []), ...baseContent];
}

export function persistStreamUserMessage(input: PersistStreamUserMessageInput): string {
  const text = input.displayMessage ?? input.message;
  const existingMessage = getSessionMessageByRequestId({
    clientRequestId: input.clientRequestId,
    role: 'user',
    sessionId: input.sessionId,
    userId: input.userId,
  });
  if (existingMessage) {
    // 幂等早退：返回**已落库行的主键**，不是正文。
    //
    // 调用方（`routes/stream.ts` 的两条路径）把这个返回值当 `messageId` 广播给客户端，
    // 而客户端的去重判据是 `message.id === event.messageId`（等于 `message_v2` 主键）。
    // 历史上这里返回 `text`，于是「立刻发送」（steering）路径广播出去的 `messageId` 是
    // 正文本身：旁观端 attach 重放拿到正文、快照水合拿到真主键，两个 id 对不上 →
    // 同一条提问在界面上出现两遍，且刷新也不会消失。
    return existingMessage.message.id;
  }

  /**
   * 本次落库的消息主键。
   *
   * 必须在事务闭包外声明：`persisted` 是闭包内的局部量，而返回值要带出主键（见函数签名
   * 与上方早退分支的注释）。用空串作初值——事务抛错时函数不会走到返回语句。
   */
  let persistedMessageId = '';

  // 这批写入原本是 4–6 个独立事务：`appendSessionMessage` 对「消息」与「每个 part」
  // 各发一次事件、每次各自开事务，用户消息常带 2 个 part（正文 + 前置 system-reminder），
  // 于是首 token 之前要抢 2 次 SQLite 写锁，再叠加 session event 与
  // 自动标题。
  //
  // 网关用**同步** `bun:sqlite` 且 `busy_timeout=5000`：每次 `BEGIN IMMEDIATE` 撞上
  // 其它会话的并发写，整个事件循环会被同步阻塞最长 5 秒——期间 `/status`、SSE 心跳
  // （attach 的 10s keepalive）以及所有在途 HTTP 请求全部停摆。这正是「发一条消息要
  // 等很久才出字」「偶尔提示重连」的共同来源。
  //
  // 合并成一个事务后，这批写入只抢一次写锁。`sqliteTransaction` 支持嵌套（内部调用
  // 直接执行），所以包裹 `appendSessionMessage` 不会改变其内部逐 part 投影的语义。
  // 标题生成是 fire-and-forget，刻意留在事务外以免把上游调用纳入写事务。
  // 渠道入站图片落盘：渠道图片只有内联 base64、没有 artifactId，模型虽然能看到
  // 像素内容，却拿不到可读取 / 可复用的原图路径。落库前按内容寻址写到会话工作区
  // `.openAwork/user-input/` 并在 part 上挂 `filePath`，模型消息桥接会附带路径提示。
  //
  // 文件 I/O 必须在 `sqliteTransaction` **之前**做（同步 `bun:sqlite` 抢锁期间
  // 整个事件循环停摆）；SSH 远端工作区 / 写盘失败时原样返回，内联图片照旧进模型请求。
  const materializedContent = materializeInputImageFiles({
    sessionId: input.sessionId,
    userId: input.userId,
    content: input.content,
  });
  const baseContent = resolvePersistedUserBaseContent({
    sessionId: input.sessionId,
    content: materializedContent,
    text,
  });
  // 用户长输入自动落盘：把超长正文写成工作区文件，模型视图只带文件索引。
  //
  // 同样必须在 `sqliteTransaction` 之外做；失败 / SSH 远端工作区时
  // `maybeOffloadUserInputContent` 原样返回，模型照旧看到全文。
  const offloadedContent = maybeOffloadUserInputContent({
    sessionId: input.sessionId,
    userId: input.userId,
    content: baseContent,
  });

  sqliteTransaction(() => {
    const content = resolvePersistedUserContent(offloadedContent, input.syntheticContext);
    const persisted = appendSessionMessage({
      sessionId: input.sessionId,
      userId: input.userId,
      role: 'user',
      content,
      clientRequestId: input.clientRequestId,
    });
    persistedMessageId = persisted.id;
    appendSessionEvent({
      clientRequestId: input.clientRequestId,
      sessionId: input.sessionId,
      userId: input.userId,
      event: {
        id: makeSessionEventId(),
        timestamp: Date.now(),
        type: 'prompt',
        text,
      },
    });
    maybeAutoTitle({ sessionId: input.sessionId, userId: input.userId, text });
    // 会话级图片预算：base64 图片落库后会线性增长，超过阈值时最旧优先淘汰。
    // 只在本次落库带**内联**图片时检查——纯文本轮次不扫 part 行（长会话数千行
    // 的开销）；仅带 artifactId（无 data URL）的图片也不产生内联字节。
    // 与消息落库共享同一事务，`PartRemoved` 事件不会二次抢写锁。
    // `excludeMessageId` 保证本轮刚发的图不会被立刻淘汰（单轮即超预算时）。
    maybePruneSessionInlineImages({
      sessionId: input.sessionId,
      hasInlineImage: content.some(
        (part) => part.type === 'input_image' && (part.imageUrl ?? '').startsWith('data:'),
      ),
      excludeMessageId: persisted.id,
    });
  });

  const sessionRow = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.sessionId, input.userId],
  );
  const isTaskCreatedSession =
    sessionRow !== undefined &&
    parseSessionMetadataJson(sessionRow.metadata_json)['createdByTool'] === 'task';

  // Fire-and-forget LLM title/icon generation on the session's own chat route.
  // 图标与会话强相关：不使用全局 fast / inline 辅助选型，避免 fast 不可用
  // （未配置、上游 403、模型下线）时会话图标静默缺失。
  //
  // 网关内部请求键默认跳过（唤醒 / 定时 / 命令 / handoff 都不是会话自己的用户回合），
  // 唯一例外是 task 子代理会话自身的运行键（`task:<parent>:child:<childSessionId>`）——
  // 子代理同样生成图标；父侧 task-* 通知键（task-job / task-reminder /
  // task-parent-decision / task-auto-resume）仍按内部键跳过。
  //
  // 触发条件是「标题仍待命名」而不是「这是第一条消息」：首条消息常常只是
  // 「你好」「继续」，按条数判定会让标题永久停在无信息量的占位值上。
  // `shouldRefreshSessionTitle` 自带回合上限与来源判定，拿到模型标题或用户手改后即停止。
  const isInternalRequestKey = isGatewayInternalRequestKey(input.clientRequestId);
  const isTaskChildRun =
    isTaskCreatedSession && isDelegatedChildClientRequestId(input.clientRequestId);
  if (
    input.route &&
    shouldRefreshSessionTitle(input.sessionId, input.userId) &&
    (!isInternalRequestKey || isTaskChildRun)
  ) {
    void generateSessionTitleLlm({
      route: input.route,
      userMessage: text,
      sessionId: input.sessionId,
      userId: input.userId,
    });
  }

  return persistedMessageId;
}

/**
 * 判定请求键是否为 task 子代理会话自身的运行键。
 *
 * 形状由 `buildDelegatedChildClientRequestId`（task/delegated-child-request-id.ts）产出：
 * `task:<parentClientRequestId>:child:<childSessionId>`（超长时收敛为摘要）。
 * 父侧的 `task-*` 通知键是 `task-` 前缀而非 `task:`，不会误判。
 */
function isDelegatedChildClientRequestId(clientRequestId: string): boolean {
  return clientRequestId.startsWith('task:');
}
