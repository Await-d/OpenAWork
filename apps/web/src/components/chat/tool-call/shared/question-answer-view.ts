/**
 * 提问工具的**结果解析**（纯函数，不含渲染）。
 *
 * 网关唯一的产出点是 `formatAnsweredQuestionOutput`（`tools/question-tools.ts`）：
 *
 * ```
 * 问题一="答案A"
 * 问题二="答案B, 答案C"
 * ```
 *
 * 多选答案用 `, ` 拼接，所以解析与渲染是两件独立的事——解析放在这里，渲染在
 * `previews/question-answer-preview.tsx`，摘要（`natural-language-summary.ts`）也能
 * 复用同一份判据判断「这题到底答了没有」，不必为了一个布尔值去 import 一个 tsx。
 */

/** 一道题及其答案。`answers` 为空数组表示「已提问但未作答」。 */
export interface QuestionAnswerItem {
  answers: string[];
  question: string;
}

const ANSWER_LINE_RE = /^(.+?)="(.*)"$/;

function unwrapText(output: unknown): string | null {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const candidate = (output as Record<string, unknown>)['output'];
    if (typeof candidate === 'string') return candidate;
  }
  return null;
}

/**
 * 把 `question="answer a, answer b"` 里的答案串还原成条目数组。
 *
 * 工具结果是**扁平字符串**，多选答案用逗号拼接，所以只能按逗号切分——但选项文本
 * 本身可能带逗号（例如「北京, 上海」这类地名、含参数的命令行选项），一刀切会把一个
 * 选项拆成多个碎片，界面上表现为「选了一项却显示成两三项」。
 *
 * 这里用两级切分：
 *   1. 优先按 `, `（逗号 + 空格）切——网关拼接多选时用的正是这个分隔符；
 *   2. 若整串里没有 `, `，再退回按裸 `,` 切，兼容单值里不含空格的旧格式。
 *
 * 不做更激进的「按已知选项反查」：提取函数只知道输出字符串，拿不到题目选项表；
 * 客户端侧无从判断 `a,b` 究竟是一个选项还是两个，猜错会把合法答案并成一个。
 */
function splitAnswers(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const separator = trimmed.includes(', ') ? ', ' : ',';
  return trimmed
    .split(separator)
    .map((answer) => answer.trim())
    .filter((answer) => answer.length > 0);
}

/**
 * 解析提问工具的已作答输出。认不出形状时返回 `null`（例如工具报错、参数校验失败
 * 的提示文本），调用方据此回退到通用渲染 / 判定「尚未作答」。
 */
export function extractQuestionAnswers(output: unknown): QuestionAnswerItem[] | null {
  const text = unwrapText(output);
  if (!text) return null;

  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  const items: QuestionAnswerItem[] = [];
  for (const line of lines) {
    const match = line.match(ANSWER_LINE_RE);
    if (!match) return null;
    const question = (match[1] ?? '').trim();
    const answers = splitAnswers(match[2] ?? '');
    if (question.length === 0) return null;
    items.push({ answers, question });
  }
  return items.length > 0 ? items : null;
}
