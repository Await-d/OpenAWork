/**
 * Question Label Truncator
 *
 * Ported from oh-my-opencode's question-label-truncator hook.
 * Truncates overly long option labels in ask_user_question tool calls
 * to prevent UI overflow issues.
 *
 * In oh-my-opencode this was a tool.execute.before hook.
 * In OpenAWork it's applied before tool execution in the sandbox.
 */

const MAX_LABEL_LENGTH = 30;

/**
 * 只处理真正的普通对象。
 *
 * 字符串 / 数组 / null 必须**原样透传**：`{ ...'abc' }` 在 JS 里会退化成
 * `{0:'a',1:'b',2:'c'}`，把「元素类型不对」变成「对象缺字段」。实测现场
 * （2026-11-27）模型把 21 个字符串塞进 `questions` 数组，本函数把每个字符串
 * 展开成 `{"0":"a",…,"options":[]}`，于是审计里看到的 input 与模型真实输出
 * 完全不一致，zod 也只报 60+ 条 `Required`，模型无法据此自纠。
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Truncate a single label if it exceeds max length.
 */
export function truncateLabel(label: string, maxLength: number = MAX_LABEL_LENGTH): string {
  if (label.length <= maxLength) return label;
  return label.substring(0, maxLength - 3) + '...';
}

function truncateOptionLabel(option: unknown): unknown {
  if (!isPlainRecord(option) || typeof option.label !== 'string') {
    return option;
  }
  return { ...option, label: truncateLabel(option.label) };
}

function truncateQuestionLabel(question: Record<string, unknown>): Record<string, unknown> {
  // 只在 options 真的是数组时重建，不注入 `options: []` 之类的默认值：
  // 越权归一（把缺失 / 类型错误悄悄改成空数组）会让 zod 报出误导性的
  // `Array must contain at least 1 element(s)`，掩盖「根本没传 options」。
  if (!Array.isArray(question.options)) {
    return question;
  }
  return {
    ...question,
    options: question.options.map((option: unknown) => truncateOptionLabel(option)),
  };
}

/**
 * Truncate question labels in ask_user_question tool arguments.
 * Modifies the args object in place.
 */
export function truncateQuestionLabels(args: Record<string, unknown>): Record<string, unknown> {
  const questions = args.questions;
  if (!Array.isArray(questions)) return args;

  return {
    ...args,
    questions: questions.map((question: unknown) =>
      isPlainRecord(question) ? truncateQuestionLabel(question) : question,
    ),
  };
}
