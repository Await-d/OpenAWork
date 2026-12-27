/**
 * 团队任务面向普通用户的摘要整理。
 *
 * 模型生成的 task goal 通常是 `[文件路径清单] 实现 xxx - 预期结果`；直接展示在
 * 主对话 / 交接事件 / 任务清单里会充满路径和验收术语，普通用户难以阅读。
 * 这里用确定性规则提取「动作标题」与「结果摘要」，不额外调用 LLM（避免每条
 * handoff 增加延迟和成本，也保证历史记录稳定可复现）。
 */

const DEFAULT_TITLE_MAX_LENGTH = 48;
const DEFAULT_RESULT_MAX_LENGTH = 96;

function truncateText(value: string, maxLength: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxLength) return value;
  return `${chars.slice(0, Math.max(1, maxLength - 1)).join('')}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFirstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

/** 判断方括号内容是否是文件路径 / 机器标记，而非用户可读的中文分组标签。 */
function looksLikeTechnicalBracket(inner: string): boolean {
  const candidates = inner
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (candidates.length === 0) return false;
  return candidates.some((candidate) => {
    if (candidate.includes('/') || candidate.includes('\\')) return true;
    if (/\.(?:[a-z0-9]{1,8})$/i.test(candidate)) return true;
    if (/^(?:P|US\d+)$/i.test(candidate)) return true;
    if (/^(?:KIND|SURFACE|DEPS|PRIORITY|STORY)\s*:/i.test(candidate)) return true;
    return false;
  });
}

/**
 * 去掉路径清单、任务编号、AC 编号、Markdown 标记等机器信息，只保留用户可读的
 * 任务动作标题（如 `实现文章保存事务化与失败整体回滚`）。
 */
export function cleanUserFacingTaskTitle(
  raw: unknown,
  maxLength = DEFAULT_TITLE_MAX_LENGTH,
): string {
  if (typeof raw !== 'string') return '';
  const original = raw.replace(/\r/g, '').trim();
  if (!original) return '';

  let text =
    original
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*]\s+(?:\[[ xX]\]\s*)?/, '')
    .trim();

  let previous = '';
  while (text !== previous) {
    previous = text;
    text = text.replace(/^\s*\[([^\]\n]*)\]\s*/, (full, inner: string) =>
      looksLikeTechnicalBracket(inner) ? '' : full,
    );
  }
  text = text.replace(/\[([^\]\n]*)\]/g, (full, inner: string) =>
    looksLikeTechnicalBracket(inner) ? ' ' : full,
  );

  // 去掉开头的任务编号 / 完成前缀（如 `T022 完成：`、`实现 T021 / AC-17 ...`）
  text = text
    .replace(/^(?:任务\s*)?T\d{2,4}\s*(?:[/\-–—:：]\s*)?/i, '')
    .replace(/^(?:AC-\d+(?:-\d+)?\s*(?:[/\-–—:：]\s*)?)+/i, '')
    .replace(/^(?:已完成|完成)\s*[：:]\s*/, '')
    .replace(/^完成\s+/, '')
    .replace(/\bT\d{2,4}\b/gi, ' ')
    .replace(/\bAC-\d+(?:-\d+)?\b/gi, ' ')
    .replace(/[（(][\s\-–—,，、/]*[)）]/g, ' ')
    .replace(/\s+\/\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const delimiters = [/\s+[-–—]\s+/, /[：:]/, /[。；;]/, /\s+\|\s+/];
  let cut = text.length;
  for (const delimiter of delimiters) {
    const match = delimiter.exec(text);
    if (match && match.index > 0 && match.index < cut) {
      cut = match.index;
    }
  }
  let title = text.slice(0, cut);
  title = title
    .replace(/^[\s\-–—:：/、，,。.]+|[\s\-–—:：/、，,。.]+$/g, '')
    .replace(/\s+/g, ' ')
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1')
    .trim();
  if (!title) {
    title = text.replace(/^[\s\-–—:：/、，,。.]+|[\s\-–—:：/、，,。.]+$/g, '').trim();
  }
  if (!title) {
    title = original.replace(/\s+/g, ' ').trim();
  }
  return truncateText(title, maxLength);
}

/** 把执行结果的长摘要压成一句可读的结果标题。 */
export function cleanUserFacingResultSummary(
  raw: unknown,
  maxLength = DEFAULT_RESULT_MAX_LENGTH,
): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const title = cleanUserFacingTaskTitle(text, maxLength);
  return title.length > 0 ? title : null;
}

export interface TeamHandoffSummaryInput {
  fromRoleLayer?: string | null;
  toRoleLayer?: string | null;
  payload?: unknown;
  fallbackSummary?: string | null;
}

/**
 * 生成主对话「交接事件行」/ 任务卡使用的用户可读摘要：
 *   - 执行 / 评审任务：清洗后的任务动作标题（去掉文件路径清单）
 *   - 需求规划 / 任务分派：固定阶段描述，不暴露 spec/plan/tasks 等内部术语
 */
export function formatTeamHandoffSummary(input: TeamHandoffSummaryInput): string | null {
  const payload = isRecord(input.payload) ? input.payload : {};
  const toLayer = (input.toRoleLayer ?? '').trim();
  const displaySummary = cleanUserFacingTaskTitle(
    readFirstString(payload, ['displaySummary', 'userSummary']),
    80,
  );
  if (displaySummary) return displaySummary;

  if (toLayer === 'executor' || toLayer === 'reviewer') {
    const taskTitle = cleanUserFacingTaskTitle(
      readFirstString(payload, ['goal', 'taskTitle', 'title', 'summary']),
    );
    if (taskTitle) return taskTitle;
    if (toLayer === 'reviewer') return '独立评审交付结果';
    return '执行任务';
  }
  if (toLayer === 'pm1') return '分析需求并制定执行计划';
  if (toLayer === 'pm2') return '整理任务清单并安排执行';
  if (toLayer === 'reception') {
    const fallback = cleanUserFacingTaskTitle(
      readFirstString(payload, ['summary', 'goal', 'recommendedNextStep', 'rewrittenIntent']),
    );
    return fallback || '同步处理进展';
  }

  const generic = cleanUserFacingTaskTitle(
    readFirstString(payload, ['goal', 'rewrittenIntent', 'sourceIntent', 'summary']) ??
      input.fallbackSummary,
  );
  return generic || null;
}
