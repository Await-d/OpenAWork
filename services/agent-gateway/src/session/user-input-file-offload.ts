/**
 * 用户长输入自动落盘（长输入 → 工作区文件 → 模型只看文件索引）。
 *
 * ## 为什么在网关做
 *
 * 用户输入进入模型的唯一通道是 `message_v2` 的 text part（见
 * `message/message-to-model-messages.ts` 的 `buildUserInput`）。在**落库时**把
 * 超长正文写成工作区文件、只在 part 上挂一份 `metadata.userInputFile`，
 * 模型渲染时就能把整段原文换成一份短索引；Web / 桌面 / 移动端 / IM 渠道 / 待发
 * 队列全部走同一条 `persistStreamUserMessage`，因此一处改动对所有入口生效。
 *
 * ## 五条不变量
 *
 * 1. **原文不丢**：`part.text` 仍是用户原文（客户端照常展示），文件里也是原文
 *    逐字节副本；模型视图才换成索引（见 `@openAwork/shared` 的 `user-input-file-reference.ts`）。
 * 2. **写文件在 SQLite 事务之外**：`persistStreamUserMessage` 把落库压进一个
 *    `sqliteTransaction`（同步 `bun:sqlite`，抢锁期间整个事件循环停摆），文件
 *    I/O 必须在进事务之前做完。
 * 3. **失败一律回落原文**：工作区未绑定 / SSH 远端工作区 / 写盘失败 → 原样返回
 *    `content`（不挂 metadata），模型照旧看到全文。优化绝不能变成功能故障。
 * 4. **幂等**：文件名按内容 SHA-256 寻址（`user-input-<hash16>.md`），同一内容
 *    重复落盘覆盖同一路径；part 上已有 metadata 时不重复处理。
 * 5. **超限兜底**：入口不再按消息上限（`maxChars`）拒绝长输入；正文长度超过
 *    `maxChars` 时**一律**落盘转索引（即使 `threshold=0` 关闭了长输入优化），
 *    否则模型会收到超限原文。`threshold` 只决定「未超限但较长」的正文是否也转索引。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MessageContent, TextContent, UserInputFileMeta } from '@openAwork/shared';
import {
  buildUserInputFileIndexText,
  buildUserInputFilePreview,
  extractUserInputFileOutline,
  readUserInputFileMeta,
  USER_INPUT_FILE_METADATA_KEY,
} from '@openAwork/shared';
import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { MESSAGE_MIN_CHARS, readMessageMaxChars } from '../infra/message-limits-store.js';
import { resolveUnboundSessionWorkspaceFallback } from '../workspace/workspace-safety.js';
import { resolveSessionWorkspaceResolution } from './session-workspace-resolution.js';
import {
  extractSessionSshConnectionId,
  parseSessionMetadataJson,
} from './session-workspace-metadata.js';

/** 落盘目录（相对会话工作区根）。与 `.openAwork/tool-output` 同属工具产物目录。 */
export const USER_INPUT_FILE_DIR_RELATIVE = '.openAwork/user-input';

/** 默认阈值：正文字符数达到该值即自动落盘（约 2k–8k token，视语言而定）。 */
export const USER_INPUT_FILE_THRESHOLD_DEFAULT_CHARS = 8000;
/** 阈值下限：低于它索引本身就快赶上原文了，没有省 token 的意义。 */
export const USER_INPUT_FILE_THRESHOLD_MIN_CHARS = 1000;
/** 阈值上限（与消息硬上限同量级，避免配置写成天文数字后形同关闭）。 */
export const USER_INPUT_FILE_THRESHOLD_MAX_CHARS = 200000;
/**
 * 环境变量：阈值字符数；`0` = 关闭「未超限长文本」自动优化。
 *
 * 超过消息字符上限（`maxChars`）的输入仍会强制落盘转索引——那是超限兜底，
 * 不是可关闭的优化。
 */
export const USER_INPUT_FILE_THRESHOLD_ENV = 'OPENAWORK_USER_INPUT_FILE_THRESHOLD_CHARS';

/**
 * 读取生效阈值（字符数）。
 *
 * 缺省 / 非法值回落默认值；显式 `0`（或负数）表示关闭「未超限长文本」优化
 * （超过消息上限的超限兜底仍生效）。夹在 [MIN, MAX] 之间，避免「阈值写成 10」
 * 把每句话都变成文件。
 */
export function resolveUserInputFileThresholdChars(): number {
  const raw = process.env[USER_INPUT_FILE_THRESHOLD_ENV];
  if (raw === undefined) return USER_INPUT_FILE_THRESHOLD_DEFAULT_CHARS;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return USER_INPUT_FILE_THRESHOLD_DEFAULT_CHARS;
  if (parsed <= 0) return 0;
  return Math.min(
    USER_INPUT_FILE_THRESHOLD_MAX_CHARS,
    Math.max(USER_INPUT_FILE_THRESHOLD_MIN_CHARS, parsed),
  );
}

function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split(/\r\n|\r|\n/).length;
}

/** 由内容哈希推导相对工作区根的落盘路径（内容寻址 → 天然幂等）。 */
export function buildUserInputFileRelativePath(sha256: string): string {
  return `${USER_INPUT_FILE_DIR_RELATIVE}/user-input-${sha256.slice(0, 16)}.md`;
}

/**
 * 把一段用户正文写进工作区并返回文件索引元数据。
 *
 * 写盘失败（目录不可建 / 只读 / 路径冲突）返回 `null`，调用方回落到原文。
 */
export function writeUserInputFileToWorkspace(input: {
  workspaceRoot: string;
  text: string;
}): UserInputFileMeta | null {
  try {
    const sha256 = createHash('sha256').update(input.text, 'utf8').digest('hex');
    const relativePath = buildUserInputFileRelativePath(sha256);
    const absoluteDir = join(input.workspaceRoot, '.openAwork', 'user-input');
    mkdirSync(absoluteDir, { recursive: true });
    writeFileSync(join(input.workspaceRoot, relativePath), input.text, 'utf8');
    return {
      path: relativePath,
      chars: input.text.length,
      bytes: Buffer.byteLength(input.text, 'utf8'),
      lines: countTextLines(input.text),
      sha256,
      preview: buildUserInputFilePreview(input.text),
      outline: extractUserInputFileOutline(input.text),
    };
  } catch (error) {
    logGatewayWarn('用户长输入落盘失败，已回落到内联原文', {
      workspaceRoot: input.workspaceRoot,
      ...(error instanceof Error ? { message: error.message } : { error: String(error) }),
    });
    return null;
  }
}

/**
 * 解析「本地会话工作区根」。
 *
 * SSH 远端工作区（`remote: true`）返回 `null`：路径语义是远端主机上的绝对路径，
 * 本地写盘会落到网关本机（甚至写到 `/` 下）。
 *
 * **未绑定工作区的会话也要落盘**：工具执行根对这类会话回退到
 * `resolveUnboundSessionWorkspaceFallback()`（见 `assertSessionWorkspacePath` 的
 * `relativePathBase` 与 `routes/stream.ts` 的工具工作目录），所以把文件写到同一目录，
 * `read` 工具同样读得到。早期版本直接返回 null，导致「新建对话（未选工作区）」或
 * 渠道 / 定时任务会话里的长输入永远走内联原文。
 */
export function resolveOffloadWorkspaceRoot(sessionId: string, userId: string): string | null {
  const row = sqliteGet<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  if (!row) return null;
  const metadataJson = typeof row.metadata_json === 'string' ? row.metadata_json : '{}';
  // SSH 会话即使没绑定 workingDirectory 也是远端语义：不能写本机路径。
  if (extractSessionSshConnectionId(parseSessionMetadataJson(metadataJson)) !== null) {
    return null;
  }
  const resolution = resolveSessionWorkspaceResolution({ metadataJson, sessionId, userId });
  if (resolution?.remote) return null;
  if (resolution?.path) return resolution.path;
  return resolveUnboundSessionWorkspaceFallback();
}

/**
 * 把超过阈值的用户文本 part 落盘，并在 part 上挂 `metadata.userInputFile`。
 *
 * 只处理**非 synthetic** 的 text part（`synthetic: true` 是网关自己注入的
 * system-reminder / 思考提示，不是用户原文）。没有任何 part 需要落盘时原样返回
 * （同一引用，调用方可用 `===` 判未变）。
 *
 * 触发条件取并集：
 * - `part.text.length >= threshold`（未超限的长输入自动优化；`threshold=0` 时关闭）；
 * - `part.text.length > maxInlineChars`（超过消息字符上限的**超限兜底**，始终生效）。
 */
export function maybeOffloadUserInputContent(input: {
  sessionId: string;
  userId: string;
  content: MessageContent[];
  /** 测试注入用；缺省走 `resolveUserInputFileThresholdChars()`。 */
  thresholdChars?: number;
  /** 测试注入用；缺省走 `readMessageMaxChars()`（当前消息内联上限）。 */
  maxInlineChars?: number;
}): MessageContent[] {
  const threshold = input.thresholdChars ?? resolveUserInputFileThresholdChars();
  // 延迟读库：只有长度可能触发的 part 才去读当前 `maxChars`。合法配置下
  // `maxChars >= MESSAGE_MIN_CHARS`，所以不超过最小上限的短文本一定不会超限；
  // 这样绝大多数短消息落库时不会多一次 SQLite 查询（也避免测试里额外 mock 调用）。
  const candidateNeedsInlineCheck = (text: string): boolean =>
    input.maxInlineChars !== undefined
      ? text.length > input.maxInlineChars
      : text.length > MESSAGE_MIN_CHARS;
  const hasOffloadCandidate = input.content.some(
    (part): part is TextContent =>
      part.type === 'text' &&
      part.synthetic !== true &&
      part.metadata?.[USER_INPUT_FILE_METADATA_KEY] === undefined &&
      (candidateNeedsInlineCheck(part.text) || (threshold > 0 && part.text.length >= threshold)),
  );
  if (!hasOffloadCandidate) return input.content;

  const maxInlineChars = input.maxInlineChars ?? readMessageMaxChars();
  const shouldOffload = (text: string): boolean =>
    text.length > maxInlineChars || (threshold > 0 && text.length >= threshold);

  const needsOffload = input.content.some(
    (part): part is TextContent =>
      part.type === 'text' &&
      part.synthetic !== true &&
      shouldOffload(part.text) &&
      part.metadata?.[USER_INPUT_FILE_METADATA_KEY] === undefined,
  );
  if (!needsOffload) return input.content;

  const workspaceRoot = resolveOffloadWorkspaceRoot(input.sessionId, input.userId);
  if (!workspaceRoot) return input.content;

  let changed = false;
  const next = input.content.map((part) => {
    if (part.type !== 'text' || part.synthetic === true) return part;
    if (!shouldOffload(part.text)) return part;
    if (part.metadata?.[USER_INPUT_FILE_METADATA_KEY] !== undefined) return part;
    const meta = writeUserInputFileToWorkspace({ workspaceRoot, text: part.text });
    if (!meta) return part;
    changed = true;
    return {
      ...part,
      metadata: { ...part.metadata, [USER_INPUT_FILE_METADATA_KEY]: meta },
    } satisfies TextContent;
  });

  return changed ? next : input.content;
}

/**
 * 从已落盘的 content 里取回 `metadata.userInputFile` 元数据（没有则返回 null）。
 *
 * 供 team inbound 等调用方在落库后把同一份索引元数据传给下游编排层，避免下游
 * 再读一次文件或重新计算索引。
 */
export function findUserInputFileMeta(
  content: readonly MessageContent[],
): UserInputFileMeta | null {
  for (const part of content) {
    if (part.type !== 'text' || part.synthetic === true) continue;
    const meta = readUserInputFileMeta(part.metadata);
    if (meta) return meta;
  }
  return null;
}

/** 判断索引元数据是否确实对应当前正文（防止 grill 确认等改写 userIntent 的路径串用旧元数据）。 */
export function userInputFileMatchesText(meta: UserInputFileMeta, text: string): boolean {
  if (meta.chars !== text.length) return false;
  return meta.sha256 === createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 把已生成的索引元数据挂到第一条非 synthetic 的 text part 上（幂等）。 */
export function attachUserInputFileMeta(
  content: MessageContent[],
  meta: UserInputFileMeta,
): MessageContent[] {
  let changed = false;
  const next = content.map((part) => {
    if (part.type !== 'text' || part.synthetic === true) return part;
    if (part.metadata?.[USER_INPUT_FILE_METADATA_KEY] !== undefined) return part;
    changed = true;
    return {
      ...part,
      metadata: { ...part.metadata, [USER_INPUT_FILE_METADATA_KEY]: meta },
    } satisfies TextContent;
  });
  return changed ? next : content;
}

/**
 * 无工具辅助 LLM 的节选上限（索引 + 首尾节选）。
 *
 * team 编排链路里的路由 / 改写 / PM1 规划都是纯文本补全、没有 read 工具；
 * 只给索引可能丢失需求细节，整段原文又会撑爆上下文。这里统一用「索引 + 首尾
 * 节选」把单次注入限制在固定字符预算内，完整原文仍留在工作区文件里。
 */
export const TEAM_PROMPT_INTENT_EXCERPT_MAX_CHARS = 4000;

/** 构造无工具辅助 LLM 可用的长输入文本：文件索引 + 有界首尾节选。 */
export function buildBoundedUserInputPromptText(
  meta: UserInputFileMeta,
  rawText: string,
  maxExcerptChars = TEAM_PROMPT_INTENT_EXCERPT_MAX_CHARS,
): string {
  const index = buildUserInputFileIndexText(meta, { readToolAvailable: false });
  if (maxExcerptChars <= 0 || rawText.length === 0) return index;
  if (rawText.length <= maxExcerptChars) {
    return `${index}\n\n[原文全文（${rawText.length} 字符）]\n${rawText}`;
  }
  const headChars = Math.ceil(maxExcerptChars * 0.7);
  const tailChars = maxExcerptChars - headChars;
  const head = rawText.slice(0, headChars);
  const tail = tailChars > 0 ? rawText.slice(-tailChars) : '';
  return [
    index,
    '',
    `[原文节选：前 ${head.length} 字符 + 后 ${tail.length} 字符；中间省略，完整内容见文件]`,
    head,
    '…（中间省略）…',
    tail,
  ].join('\n');
}
