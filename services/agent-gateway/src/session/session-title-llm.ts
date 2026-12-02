import type { ModelRouteConfig } from '../provider/model-router.js';
import { Effect } from 'effect';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { runUpstreamGenerate } from '../v2-runtime/upstream/index.js';
import {
  SESSION_TITLE_MAX_CJK_CHARS,
  SESSION_TITLE_MAX_LATIN_CHARS,
  readSessionTitleSnapshot,
  truncateSessionTitle,
} from './session-title.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

/**
 * 标题 / 图标生成的提示词。
 *
 * 设计要点是「可区分」而不是「极短」：旧版把标题限制在 4–12 个字符，
 * 中文勉强够用、英文只够两个词，模型只能吐出「分析」「优化」这类泛词，
 * 一屏会话看上去全都一样。这里的约束改成「动作 + 对象 + 关键限定词」，
 * 并明确禁止只写元词。
 */
export const SESSION_TITLE_SYSTEM_PROMPT = `你是一个会话命名器。你输出一个会话标题和一个 emoji 图标，仅此而已。

<task>
用户在会话列表里会看到很多条会话。你的任务是给这段会话起一个「之后能一眼认出来」的名字，
并选一个最能代表主题的单个 emoji。

输出必须**正好两行**：
- 第 1 行：标题
- 第 2 行：一个最能代表主题的单个 emoji
- 不要加任何解释、编号或 markdown
</task>

<rules>
- 标题语言必须与用户消息一致（中文消息 → 中文标题；英文消息 → 英文标题）
- 长度预算：中文不超过 ${SESSION_TITLE_MAX_CJK_CHARS} 个字；英文不超过 ${SESSION_TITLE_MAX_LATIN_CHARS} 个字符
- 标题要能回答「用户在这条会话里想让谁做什么」，写成「动作 + 对象 + 关键限定词」
- 必须包含能让这条会话与其他会话区分开的那个关键限定词（模块名、文件名、功能名、错误码、平台名）
- 优先保留：技术术语、数字、文件名、接口路径、HTTP 状态码、错误信息原文
- 禁止只写「分析」「优化」「修复」「问题」「讨论」「帮忙」这类不承载主题的元词；它们可以作为谓语，但不能独占标题
- 禁止出现工具名（read / bash / edit / grep 等），禁止描述「AI 正在做什么」
- 禁止出现「总结」「生成」「命名」「summarizing」「generating」这类元描述
- 用户消息可能很长（带背景铺垫、多个问题、代码或日志）：只提炼任务主题，不要照抄开头那段
- 用户一条消息里提多个问题时：同属一个主题就概括成一句；互不相关时取最关键的一项，
  并在标题末尾补「等N项」（如「待发队列重复发送 等3项」），不要只复述第一条，也不要罗列全部
- 禁止把「请帮我处理下面几个问题」这类引导句当成标题内容
- 不要复述用户的整句话，要提炼；不要臆测技术栈
- 用自然短语，不要用「A 与 B」式的关键词罗列，也不要在标题里放标点堆砌
- 用户提到文件时，写「对文件做了什么」，不要写「用户上传了文件」
- 不要调用任何工具，不要回答问题本身
- 即使用户消息很短，也要给出有意义的标题：
  - 纯问候 / 寒暄（「你好」「在吗」「lol」）→ 如实描述语气，如「打招呼」「简短问候」「Greeting」
  - 只有一个报错或一段日志 → 用其中的关键标识作为主题
</rules>

<examples>
"请帮我修复会话标题自动生成时被硬截断导致语义丢失的问题" →
会话标题截断修复
🏷️

"帮我看一下待发队列在多端并发时为什么会重复发送" →
待发队列重复发送排查
🔁

"@src/auth.ts 加上 refresh token 支持" →
auth.ts 刷新 Token 支持
🔑

"debug 500 errors in production when the gateway restarts" →
Gateway 重启后 500 排查
🐛

"can you refactor the session composer queue claim logic to avoid duplicate sends" →
Composer 队列租约重构
🔧

"how do I connect postgres to my API" →
Postgres 接入 API
🗄️

"best practices for React hooks dependency arrays" →
React Hooks 依赖数组取舍
⚛️

"@App.tsx add dark mode toggle" →
App.tsx 暗色模式开关
🌙

"你好" →
打招呼
👋
</examples>`;

export interface TitleLlmInput {
  /**
   * 会话主对话路由（也是标题 / 图标生成路由）。
   *
   * 图标必须由会话自己的模型产出：全局 fast / inline 选型是辅助任务配置，
   * 与某个会话的图标无关，fast 不可用不应导致会话图标缺失。
   */
  route: ModelRouteConfig;
  userMessage: string;
  sessionId: string;
  userId: string;
}

/**
 * 标题 / 图标生成的输出预算。
 *
 * 不能沿用 100 这类小预算：推理模型的思考 token 与输出共享预算，
 * `deepseek-v4.1-flash` 在 100 时会以 `finishReason: 'length'` 返回空文本，
 * 使标题 / 图标静默缺失；512 对长思考模型仍在边界上（思考常占 500–1500）。
 * 取 2048 与主对话的默认输出量级一致——实际输出仍由模型决定，
 * 预算放大只影响「不截断」，不会让标题变长。
 */
export const TITLE_LLM_MAX_OUTPUT_TOKENS = 2048;

/**
 * 标题生成的输入预算。
 *
 * 「一次性提一堆问题」的消息很容易上万字（含背景、代码、日志），
 * 整段送上去既可能撞上游上下文限制、也会把模型注意力带到铺垫上。
 * 命名只需要主题，因此先截断再送；截断位置不影响已抽取的前半部分主题。
 */
export const TITLE_LLM_MAX_INPUT_CHARS = 6000;

/**
 * 允许重新命名的用户回合上限。
 *
 * 首条消息可能只是「你好」「继续」，此时任何命名都没有信息量。
 * 允许在最初几轮内重试，一旦拿到 LLM 标题（`titleSource = 'llm'`）或用户手改
 * （`manual`）就立即停止，因此最多产生 3 次上游调用，不会随会话变长反复烧钱。
 */
export const SESSION_TITLE_REFRESH_MAX_USER_TURNS = 3;

/**
 * 当前会话是否还需要（还可以）生成标题。
 *
 * 判定口径与写入时的守卫必须一致：标题为空或以 `heuristic` 为来源才算「待命名」，
 * 人工命名是终态。
 */
export function shouldRefreshSessionTitle(sessionId: string, userId: string): boolean {
  const userTurns = countUserTurns(sessionId, userId);
  if (userTurns < 1 || userTurns > SESSION_TITLE_REFRESH_MAX_USER_TURNS) return false;

  const snapshot = readSessionTitleSnapshot(sessionId, userId);
  return snapshot.title.trim() === '' || snapshot.titleSource === 'heuristic';
}

export async function generateSessionTitleLlm(input: TitleLlmInput): Promise<void> {
  const snapshot = readSessionTitleSnapshot(input.sessionId, input.userId);
  const canReplaceTitle = snapshot.title.trim() === '' || snapshot.titleSource === 'heuristic';
  // 标题与图标都已就位才完全跳过；只要有一项缺失就值得问一次模型。
  if (!canReplaceTitle && !snapshot.iconEmpty) {
    return;
  }

  try {
    const rawOutput = await callTitleLlm(input.route, input.userMessage, input.sessionId);
    if (!rawOutput) {
      return;
    }

    const { title, emoji } = parseTitleLlmOutput(rawOutput);

    if (canReplaceTitle && title) {
      writeGeneratedTitle({ sessionId: input.sessionId, userId: input.userId, title });
    }

    if (snapshot.iconEmpty && emoji) {
      saveSessionIcon(input.sessionId, input.userId, emoji);
    }
  } catch (error: unknown) {
    logGatewayWarn('LLM title generation failed, keeping heuristic title:', error);
  }
}

/**
 * 解析标题模型输出：第一行标题，第二行必须是单个合法 emoji。
 *
 * 两行性质固定，仅按序取值，避免标题 / emoji 顺序颠倒时错位写入。
 * 标题超出预算时按语义边界收敛（不切碎单词），而不是 `substring` 硬切。
 */
function parseTitleLlmOutput(rawOutput: string): { title?: string; emoji?: string } {
  const lines = rawOutput
    .replace(/<think>[\s\S]*?<\/think>\s*/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return {};
  }

  const titleLine = normalizeTitleLine(lines[0]!);
  const emojiLine = lines.length >= 2 ? lines[1] : undefined;
  return {
    ...(titleLine ? { title: titleLine } : {}),
    ...(emojiLine && isValidEmoji(emojiLine) ? { emoji: emojiLine } : {}),
  };
}

/** 去掉模型偶尔带出的序号 / 项目符号 / 引号，再收敛到长度预算。 */
function normalizeTitleLine(line: string): string {
  const cleaned = line
    .replace(/^[-*#>+\s]+/, '')
    .replace(/^\d+[.)、]\s*/, '')
    .replace(/^["'“”「」『』`]+/, '')
    .replace(/["'“”「」『』`]+$/, '')
    .trim();
  if (!cleaned) return '';
  return truncateSessionTitle(cleaned);
}

/**
 * 写入模型命名的标题。
 *
 * SQL 里带双重守卫：标题仍为空、或仍是启发式占位。这样即使模型响应期间
 * 用户已经手动改了标题（`titleSource = 'manual'`），也不会把它覆盖掉。
 * `json_set` 只在原 JSON 合法时原地更新，避免把坏元数据变成异常。
 */
function writeGeneratedTitle(input: { sessionId: string; userId: string; title: string }): void {
  sqliteRun(
    `UPDATE sessions
        SET title = ?,
            metadata_json = CASE
              WHEN json_valid(metadata_json) THEN json_set(metadata_json, '$.titleSource', 'llm')
              ELSE json_object('titleSource', 'llm')
            END,
            updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
        AND (COALESCE(TRIM(title), '') = ''
             OR (json_valid(metadata_json)
                 AND json_extract(metadata_json, '$.titleSource') = 'heuristic'))`,
    [input.title, input.sessionId, input.userId],
  );
}

/**
 * 将标题模型的输入收敛到可接受长度。
 *
 * 截断而不是拒绝：前 6000 字符已足够提炼主题，尾部段落只增加上游失败概率。
 */
function clampTitleInput(userMessage: string): string {
  const text = userMessage.trim();
  if (text.length <= TITLE_LLM_MAX_INPUT_CHARS) return text;
  return `${text.slice(0, TITLE_LLM_MAX_INPUT_CHARS)}\n…（消息过长，以下省略）`;
}

async function callTitleLlm(
  route: ModelRouteConfig,
  userMessage: string,
  sessionId: string,
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const result = await Effect.runPromise(
      runUpstreamGenerate({
        providerType: route.providerType ?? 'openai',
        // Forward the resolved upstream protocol so providers configured for
        // `anthropic_messages` / `responses` actually hit their native API
        // surface instead of silently degrading to OpenAI Chat Completions.
        ...(route.upstreamProtocol ? { upstreamProtocol: route.upstreamProtocol } : {}),
        ...(route.apiKey ? { apiKey: route.apiKey } : {}),
        ...(route.apiBaseUrl ? { baseURL: route.apiBaseUrl } : {}),
        ...(route.openaiFastMode === true ? { openaiFastMode: true } : {}),
        ...(route.requestOverrides.headers && Object.keys(route.requestOverrides.headers).length > 0
          ? { headers: route.requestOverrides.headers }
          : {}),
        model: route.model,
        sessionId,
        system: SESSION_TITLE_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: `请为下面这段会话生成标题：\n${clampTitleInput(userMessage)}`,
          },
        ],
        maxOutputTokens: TITLE_LLM_MAX_OUTPUT_TOKENS,
        temperature: 0.5,
        requestOverrides: route.requestOverrides,
        signal: controller.signal,
      }),
    );
    const text = result.text.trim();
    return text.length > 0 ? text : null;
  } catch (error: unknown) {
    // 静默吞掉会让「上游 403 / 模型不支持」这类问题只表现为「会话没有图标」，
    // 因此保留一条带 model 的告警，便于定位是哪条路由失败。
    logGatewayWarn(
      `[session-title] 标题/图标生成请求失败（model=${route.model}）：`,
      error instanceof Error ? error.message : error,
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

const EMOJI_REGEX = /^\p{Emoji}[\uFE0F\u20E3]?(?:\u200D\p{Emoji}[\uFE0F]?)*$/u;

function isValidEmoji(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 10) return false;
  // Reject bare ASCII/digit/keycap characters that technically carry the Emoji property
  if (/^[0-9*#]$/.test(trimmed)) return false;
  return EMOJI_REGEX.test(trimmed);
}

function saveSessionIcon(sessionId: string, userId: string, icon: string): void {
  try {
    // 用 `json_set` 单条写入而不是读-改-写：避免覆盖同期间其它字段的更新，
    // 也避免把「读到的旧快照」整体写回。
    sqliteRun(
      `UPDATE sessions
          SET metadata_json = CASE
                WHEN json_valid(metadata_json) THEN json_set(metadata_json, '$.icon', ?)
                ELSE json_object('icon', ?)
              END
        WHERE id = ? AND user_id = ?
          AND COALESCE(json_extract(metadata_json, '$.icon'), '') = ''`,
      [icon, icon, sessionId, userId],
    );
  } catch (error: unknown) {
    logGatewayWarn('Failed to save session icon:', error);
  }
}

function countUserTurns(sessionId: string, userId: string): number {
  return (
    sqliteGet<{ count: number }>(
      "SELECT COUNT(1) AS count FROM message_v2 WHERE session_id = ? AND user_id = ? AND json_extract(data, '$.role') = 'user'",
      [sessionId, userId],
    )?.count ?? 0
  );
}

export function isFirstUserMessage(sessionId: string, userId: string): boolean {
  return countUserTurns(sessionId, userId) === 1;
}

export function isSessionTitleEmpty(sessionId: string, userId: string): boolean {
  return readSessionTitleSnapshot(sessionId, userId).title.trim() === '';
}
