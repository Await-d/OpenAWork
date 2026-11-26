import { sqliteGet, sqliteRun } from '../infra/db.js';
import { parseSessionMetadataJson } from './session-workspace-metadata.js';

/**
 * 会话标题的来源。写入 `sessions.metadata_json.titleSource`。
 *
 * 存在的意义：启发式标题是「首条消息先有个占位」的兜底产物，而 LLM 标题是
 * 真正的命名结果。没有这个标记时两者在库中无法区分，LLM 只能靠「标题是否为空」
 * 判断能否写入——而启发式标题总是在同一事务里先落库，导致 LLM 结果被静默丢弃。
 */
export type SessionTitleSource = 'heuristic' | 'llm' | 'manual';

/** `sessions.metadata_json` 中记录标题来源的键。 */
export const SESSION_TITLE_SOURCE_KEY = 'titleSource';

/**
 * 标题的显示预算：中文按字符数、拉丁文按字符数分别约束。
 *
 * 旧实现统一硬切 12 个字符，中文会切在词中间（「修复会话标题自动生成时被」），
 * 英文 12 字符只够两个词（「Debug 500 er」）。侧边栏本身有 `text-overflow: ellipsis`，
 * 数据层不需要把语义切碎。
 */
export const SESSION_TITLE_MAX_CJK_CHARS = 20;
export const SESSION_TITLE_MAX_LATIN_CHARS = 40;

const leadCn =
  /^(请帮我|请帮忙|麻烦你帮我|麻烦帮我|麻烦你|麻烦|帮我|帮忙|我想请你|我想要你|我想要|我需要你|我需要|我想|请)/;
/** 剥掉「看一下 / 说说」这类不承载主题的引导动词，只在其后仍有内容时生效。 */
const leadFillerCn = /^(看一下|看下|看看|了解一下|了解下|研究一下|研究下|说说|讲讲)/;
const tailCn = /(的问题|这个问题|一下|一下子|吧)$/;
const leadEn =
  /^(please|can you|could you|would you|help me|i need to|need to|let's|lets|show me)\s+/i;
const drop = new Set(['a', 'an', 'the', 'my', 'this', 'that']);
const cjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
/** 只在两个中日韩字符之间的空白才需要压缩，去掉它会粘连拉丁词（`E Nebula` → `ENebula`）。 */
const cjkGap =
  /(?<=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])/g;
/** 可作为截断点的标点：优先在这些位置断开，读起来才成句。 */
const boundaries = new Set([
  '，',
  '。',
  '、',
  '；',
  '：',
  '？',
  '！',
  '…',
  '—',
  ',',
  '.',
  ';',
  ':',
  '?',
  '!',
  '|',
  '/',
  '(',
  ')',
]);

function split(text: string) {
  if (typeof Intl.Segmenter !== 'function') return Array.from(text);
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return Array.from(seg.segment(text), (item) => item.segment);
}

/**
 * 在 `maxChars` 以内找最后一个「完整词」的结束位置。
 *
 * 必须对**全文**分词：只对截断后的前缀分词时，跨界词会被当成独立词
 * （「…语义丢」里的「丢」与后续「失」本是一个词），于是又切在词中间。
 * 引擎不支持 `Intl.Segmenter` 时返回 0，调用方退回硬切。
 */
function lastWordBoundary(text: string, maxChars: number): number {
  if (typeof Intl.Segmenter !== 'function') return 0;
  const seg = new Intl.Segmenter(undefined, { granularity: 'word' });
  let end = 0;
  for (const item of seg.segment(text)) {
    const itemEnd = item.index + item.segment.length;
    if (itemEnd > maxChars) break;
    if (item.isWordLike) end = itemEnd;
  }
  return end;
}

/**
 * 把中日韩标题收敛到 `maxChars` 以内，优先切在标点、其次切在词边界。
 *
 * 两个边界都找不到合适的落点时（例如一长串数字或标识符）才硬切——
 * 这种情况下任何切法都会破坏语义，保证长度比保留一个残词更有用。
 */
function cutCjkAtBoundary(text: string, maxChars: number): string {
  const chars = split(text);
  if (chars.length <= maxChars) return text;

  const head = chars.slice(0, maxChars);
  // 太靠前的边界会留下过短的标题（如只有两个字的引导词），不值得为它牺牲信息量。
  const minKeep = Math.floor(maxChars * 0.6);

  for (let index = head.length - 1; index >= minKeep; index -= 1) {
    const unit = head[index];
    if (unit !== undefined && boundaries.has(unit)) {
      const trimmed = head.slice(0, index).join('').trim();
      if (trimmed.length > 0) return trimmed;
    }
  }

  const prefix = head.join('');
  const wordEnd = lastWordBoundary(text, maxChars);
  if (wordEnd >= minKeep) {
    const trimmed = chars.slice(0, wordEnd).join('').trim();
    if (trimmed.length > 0) return trimmed;
  }

  return prefix.trim();
}

/**
 * 把拉丁文标题收敛到 `maxChars` 以内，绝不在单词中间切断。
 *
 * 只有整条标题就是一个超长单词（URL、标识符）时才硬切，此时保留残词
 * 至少还能用于识别；正常的多词标题一律退到上一个空格。
 */
function cutLatinAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const head = text.slice(0, maxChars);
  if (/\s$/.test(head)) return head.trim();

  const lastSpace = head.lastIndexOf(' ');
  if (lastSpace > 0) return head.slice(0, lastSpace).trim();

  return head.trim();
}

function first(text: string) {
  return (
    text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.length > 0) ?? ''
  );
}

/** 行首列表标记：`1.` `1、` `(1)` `-` `*` `•` `- [ ]`。 */
const listMarker = /^\s*(?:[-*+•·]|\d{1,2}\s*[.)、）]|[(（]\d{1,2}[)）]|\[\s?[xX ]?\s?\])\s*/;
/**
 * 引导句结尾：「…情况如下」「…几个问题」——冒号前若是这种收尾，主题在冒号之后。
 *
 * 刻意不含英文 `Fix:` 这类前缀式冒号：`fix: auth token refresh` 本身就是标题形态。
 */
const introHeadTail =
  /(如下|以下|下面|下列|这几个|这些|几个|问题|需求|事项|任务|内容|情况|清单|几点|细节|详情)\s*$/;
/** 只用于判定「这行有没有主题」，不参与最终文案，因此宁多勿少。 */
const introWords = [
  '下面',
  '以下',
  '如下',
  '下列',
  '几个',
  '这些',
  '若干',
  '多个',
  '问题',
  '需求',
  '事项',
  '任务',
  '内容',
  '情况',
  '帮忙',
  '处理',
  '排查',
  '分析',
  '解决',
  '说明',
  '描述',
  '细节',
  '详情',
];
/** 英文侧的引导词，仅参与「是否实质」判定。 */
const introWordsEn = new Set([
  'help',
  'please',
  'following',
  'below',
  'issue',
  'issues',
  'problem',
  'problems',
  'task',
  'tasks',
  'thing',
  'things',
  'question',
  'questions',
  'list',
  'some',
  'these',
  'those',
  'with',
  'about',
  'regarding',
]);

/**
 * 逐层剥掉行首标记：`- [ ] xxx` 要先剥项目符号再剥 checkbox，
 * 单次 `replace` 只会吃掉最外层，留下 `[ ] xxx` 这种噪声。
 */
function stripListMarker(line: string): string {
  let next = line.trim();
  // 最多两层（项目符号 + checkbox），再多就是正文里的符号了。
  for (let pass = 0; pass < 2; pass += 1) {
    const stripped = next.replace(listMarker, '').trim();
    if (stripped === next) break;
    next = stripped;
  }
  return next;
}

/**
 * `帮我看下这几个：A、B、C` → `A、B、C`。
 *
 * 只在冒号前是引导式收尾时取后半段；正文里正常出现的冒号（`会话标题被截断：原因是硬切`）
 * 保持原样，否则会把一句完整的话从中间劈开。
 */
function stripIntroClause(line: string): string {
  const colonIndex = Math.max(line.lastIndexOf('：'), line.lastIndexOf(':'));
  if (colonIndex <= 0 || colonIndex >= line.length - 1) return line;

  const head = line.slice(0, colonIndex).trim();
  const tail = line.slice(colonIndex + 1).trim();
  if (!head || !tail) return line;
  if (introHeadTail.test(head)) return tail;
  return line;
}

/**
 * 整段铺垫之后用「具体是 X」收尾时，主题在标记词之后。
 *
 * 用户常写成「最近上线后出了一堆问题需要你排查一下，具体是待发队列重复发送」——
 * 若只按冒号识别引导句，这种没有冒号的写法会一直停在铺垫上。
 */
const focusMarkers = [
  '具体是',
  '具体来说',
  '具体来说就是',
  '具体表现是',
  '具体表现为',
  '实际是',
  '主要是',
  '现象是',
  '表现是',
  '详情是',
  '分别是',
  '问题在于',
];

function stripFocusClause(line: string): string {
  let cutIndex = -1;
  for (const marker of focusMarkers) {
    const index = line.lastIndexOf(marker);
    if (index >= 0) cutIndex = Math.max(cutIndex, index + marker.length);
  }
  if (cutIndex <= 0) return line;

  const tail = line
    .slice(cutIndex)
    .replace(/^[，,：:、\s]+/, '')
    .trim();
  return tail.length >= 3 ? tail : line;
}

/**
 * 判断一段文本自身是否携带主题。
 *
 * 「请帮我处理下面几个问题」这类整句都是引导语的条目会被判为无实质：
 * 它长得像标题，却完全无法让人回忆起这条会话在做什么。
 */
function isSubstantiveSegment(segment: string): boolean {
  if (cjk.test(segment)) {
    const plain = segment.replace(
      /[^\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g,
      '',
    );
    // 先剝「请 / 帮我」这类客套：否则「请帮我处理下面几个问题」到掉引导词后
    // 会剩下「请帮我」三个字，被误判成主题。
    let rest = plain.replace(leadCn, '');
    for (const word of introWords) rest = rest.split(word).join('');
    return rest.length >= 3;
  }

  // 标点先归并成空格：`issues:` 不属于任何词表，带冒号会漏过引导词过滤。
  const words = segment
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 0 && !drop.has(word) && !introWordsEn.has(word));
  if (words.length >= 2) return true;
  const only = words[0];
  return only !== undefined && only.length >= 4;
}

/**
 * 从整条消息里挑出「有主题」的条目。
 *
 * 用户常常一次性贴一堆问题（带编号 / 项目符号 / 「如下：」收尾的引导句）。
 * 只取首行会得到「处理下面几个问题」这种零信息量标题，因此这里逐行剥掉
 * 列表标记与引导前缀，再跳过纯引导行，只留下真正描述任务的条目。
 */
function collectTitleCandidates(raw: string): string[] {
  const candidates: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const unmarked = stripListMarker(line.trim());
    if (!unmarked) continue;
    const segment = stripFocusClause(stripIntroClause(unmarked));
    if (!segment) continue;
    if (isSubstantiveSegment(segment)) candidates.push(segment);
  }
  return candidates;
}

/**
 * 多条任务时补一个「等 N 项」，让标题能表达「这是一批事」而不是只像第一条。
 *
 * 后缀会占用预算，所以先把主干收敛到「预算 - 后缀长度」，保证总长不超上限。
 */
function withEntryCount(title: string, entryCount: number): string {
  if (entryCount < 2) return title;

  if (cjk.test(title)) {
    const suffix = ` 等${entryCount}项`;
    const budget = SESSION_TITLE_MAX_CJK_CHARS - Array.from(suffix).length;
    if (budget <= 0) return title;
    return `${cutCjkAtBoundary(title, budget)}${suffix}`;
  }

  const suffix = ` +${entryCount - 1} more`;
  const budget = SESSION_TITLE_MAX_LATIN_CHARS - suffix.length;
  if (budget <= 0) return title;
  return `${cutLatinAtWord(title, budget)}${suffix}`;
}

function unwrap(text: string) {
  const head = text[0];
  const tail = text.at(-1);
  if (!head || !tail) return text;
  if (head !== tail) return text;
  if (!['"', "'", '`', '“', '”'].includes(head)) return text;
  return text.slice(1, -1).trim();
}

function compactCn(text: string) {
  const normalized = text.replace(cjkGap, '').replace(/\s+/g, ' ').trim();
  const stripped = normalized.replace(leadCn, '').replace(leadFillerCn, '').replace(tailCn, '');
  const base = stripped.trim().length > 0 ? stripped : normalized;
  return cutCjkAtBoundary(base.replace(cjkGap, '').trim(), SESSION_TITLE_MAX_CJK_CHARS);
}

function capitalize(text: string) {
  const head = text.slice(0, 1);
  if (!head) return text;
  return head.toUpperCase() + text.slice(1);
}

function compactEn(text: string) {
  const clean = text
    .replace(leadEn, '')
    .replace(/[^A-Za-z0-9\s._:/-]+/g, ' ')
    .split(/\s+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .filter((item) => !drop.has(item.toLowerCase()))
    .join(' ');
  return cutLatinAtWord(capitalize(clean || text.trim()), SESSION_TITLE_MAX_LATIN_CHARS);
}

/**
 * 按标题自身的语言把任意文本收敛到显示预算内。
 *
 * LLM 输出与启发式输出共用这一入口，避免「拼出来是 20 字、落地又被切一刀」。
 */
export function truncateSessionTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) return '';
  return cjk.test(line)
    ? cutCjkAtBoundary(line, SESSION_TITLE_MAX_CJK_CHARS)
    : cutLatinAtWord(line, SESSION_TITLE_MAX_LATIN_CHARS);
}

export function buildSessionTitle(text: string): string | null {
  const candidates = collectTitleCandidates(text);
  if (candidates.length === 0) {
    // 整条消息都是引导语（「你好」「帮我处理一下」）：退回首行，至少留个占位。
    const line = unwrap(first(text)).replace(/\s+/g, ' ').trim();
    if (!line) return null;
    return cjk.test(line) ? compactCn(line) : compactEn(line);
  }

  const primary = candidates[0]!;
  const title = cjk.test(primary) ? compactCn(primary) : compactEn(primary);
  return withEntryCount(title, candidates.length);
}

/** 会话标题最大长度，与 `PATCH /sessions/:sessionId` 的 title 校验保持一致。 */
export const SESSION_TITLE_MAX_LENGTH = 200;

export interface SessionTitleSnapshot {
  title: string;
  titleSource: SessionTitleSource | null;
  iconEmpty: boolean;
}

function normalizeTitleSource(value: unknown): SessionTitleSource | null {
  if (value === 'heuristic' || value === 'llm' || value === 'manual') return value;
  return null;
}

/** 读取会话当前的标题、标题来源与图标状态。 */
export function readSessionTitleSnapshot(sessionId: string, userId: string): SessionTitleSnapshot {
  const row = sqliteGet<{ title: string | null; metadata_json: string | null }>(
    'SELECT title, metadata_json FROM sessions WHERE id = ? AND user_id = ?',
    [sessionId, userId],
  );
  const metadata = parseSessionMetadataJson(row?.metadata_json ?? '{}');
  const icon = metadata['icon'];
  return {
    title: row?.title ?? '',
    titleSource: normalizeTitleSource(metadata[SESSION_TITLE_SOURCE_KEY]),
    iconEmpty: typeof icon !== 'string' || icon.trim().length === 0,
  };
}

export interface RenameSessionTitleInput {
  sessionId: string;
  userId: string;
  title: string;
  /**
   * 元数据同时变更时与标题合并为同一条 UPDATE，避免两次写；不传则读现有值后仅补标题来源标记。
   */
  metadataJson?: string | null;
}

export type RenameSessionTitleResult = { ok: true; title: string } | { ok: false; error: string };

/** 目标会话是否存在且归属该用户。 */
export function sessionExistsForUser(sessionId: string, userId: string): boolean {
  return (
    sqliteGet<{ id: string }>('SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1', [
      sessionId,
      userId,
    ]) !== undefined
  );
}

/**
 * 给元数据补上「人工命名」标记。
 *
 * 调用方的 `metadataJson` 是它自己算好的全量快照，这里只注入 `titleSource`：
 * 解析失败时原样返回 —— 标题重命名不该因为一份坏元数据变成 500。
 */
function markMetadataAsManualTitle(input: RenameSessionTitleInput): string {
  if (input.metadataJson != null) {
    try {
      const metadata = JSON.parse(input.metadataJson) as Record<string, unknown>;
      metadata[SESSION_TITLE_SOURCE_KEY] = 'manual';
      return JSON.stringify(metadata);
    } catch {
      // 坏元数据不该让「改标题」变成 500：保留原值，标题仍然照常写入。
      return input.metadataJson;
    }
  }

  const row = sqliteGet<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
    [input.sessionId, input.userId],
  );
  const metadata = parseSessionMetadataJson(row?.metadata_json ?? '{}');
  metadata[SESSION_TITLE_SOURCE_KEY] = 'manual';
  return JSON.stringify(metadata);
}

/**
 * 更新会话标题（按传入值原样写入，仅做非空与长度防御性校验）。
 *
 * trim 由调用方负责：`session_rename` 工具会先 trim 再传入，而
 * `PATCH /sessions/:sessionId` 路由保持既有「原样存储」行为——
 * 抽取共享函数不得改变路由的字节级语义。
 *
 * 标题会同时被标记为 `manual`：人工命名是终态，LLM 与启发式都不应再覆盖它。
 */
export function renameSessionTitle(input: RenameSessionTitleInput): RenameSessionTitleResult {
  const title = input.title;
  if (title.length === 0) {
    return { ok: false, error: '会话标题不能为空。' };
  }
  if (title.length > SESSION_TITLE_MAX_LENGTH) {
    return { ok: false, error: `会话标题过长，最多 ${SESSION_TITLE_MAX_LENGTH} 个字符。` };
  }

  const metadataJson = markMetadataAsManualTitle(input);
  if (metadataJson != null) {
    sqliteRun(
      "UPDATE sessions SET title = ?, metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
      [title, metadataJson, input.sessionId, input.userId],
    );
  } else {
    sqliteRun(
      "UPDATE sessions SET title = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
      [title, input.sessionId, input.userId],
    );
  }

  return { ok: true, title };
}

/**
 * 首条用户消息落库后写入启发式标题，作为 LLM 命名返回之前的占位。
 *
 * 必须打 `titleSource = 'heuristic'` 标记：LLM 命名晚于本函数异步执行，
 * 只能靠这个标记判断「当前标题是占位、可以替换」，否则专业标题永远写不进来。
 * 元数据用 `json_set` 原地注入，不整份重写，避免覆盖同事务内其它字段的改动。
 */
export function maybeAutoTitle(input: { sessionId: string; userId: string; text: string }) {
  const title = buildSessionTitle(input.text);
  if (!title) return;

  const count =
    sqliteGet<{ count: number }>(
      "SELECT COUNT(1) AS count FROM message_v2 WHERE session_id = ? AND user_id = ? AND json_extract(data, '$.role') = 'user'",
      [input.sessionId, input.userId],
    )?.count ?? 0;
  if (count !== 1) return;

  sqliteRun(
    `UPDATE sessions
        SET title = ?,
            metadata_json = CASE
              WHEN json_valid(metadata_json) THEN json_set(metadata_json, '$.titleSource', 'heuristic')
              ELSE json_object('titleSource', 'heuristic')
            END,
            updated_at = datetime('now')
      WHERE id = ? AND user_id = ? AND COALESCE(TRIM(title), '') = ''`,
    [title, input.sessionId, input.userId],
  );
}
