/**
 * compaction-prompt — system + user prompt builder for the compaction
 * LLM call.
 *
 * Aligned with opencode's concise seven-section checkpoint template:
 * - short, terse sections focused on handing work to the next agent
 * - no `<analysis>` drafting scratchpad (stripped before injection anyway)
 * - OpenAWork keeps its anchor-update mode: when `previousSummary` exists,
 *   the model merges new facts into `<previous-summary>` instead of
 *   re-summarizing from scratch
 * - headings stay literal so format validation is language-independent;
 *   summary prose follows the conversation language
 */

// ─── Analysis Stripping ──────────────────────────────────────────────────────

/**
 * Strip the <analysis> drafting scratchpad from the LLM output.
 * The analysis block improves summary quality but has no informational
 * value once the summary is written.
 */
export function stripAnalysisBlock(text: string): string {
  let result = text.replace(/<analysis>[\s\S]*?<\/analysis>/i, '');

  // Extract content from <summary> tags if present (legacy output shape)
  const summaryMatch = result.match(/<summary>([\s\S]*?)<\/summary>/i);
  if (summaryMatch && summaryMatch[1]) {
    result = summaryMatch[1].trim();
  }

  // Clean up extra whitespace
  result = result.replace(/\n{3,}/g, '\n\n');
  return result.trim();
}

/**
 * 中和摘要正文里回显的压缩控制标签（对齐 grok 的 `neutralize_compaction_control_tokens`）。
 *
 * 为什么必须做：清理后的正文会被**原样写进 marker**，并在下一轮作为
 * `previous-summary` 锚点再次送进压缩 prompt。若模型在正文里回显了
 * `</summary>` / `<analysis>` 这类标签，下一轮 `stripAnalysisBlock` 会把它们
 * 当成**活的**分段标记解析 —— 正文会被切错段或整段吞掉。
 *
 * 零宽空格（U+200B）对人是不可见的、对解析器能断开标签词法。
 * **闭合标签先替换**：反过来的话，先插入的哨兵会被后一次替换再次命中。
 */
export function neutralizeCompactionControlTokens(text: string): string {
  return text
    .replaceAll('</summary>', '<​/summary>')
    .replaceAll('<summary>', '<​summary>')
    .replaceAll('</analysis>', '<​/analysis>')
    .replaceAll('<analysis>', '<​analysis>')
    .replaceAll('</summary_request>', '<​/summary_request>')
    .replaceAll('<summary_request>', '<​summary_request>');
}

// ─── System Prompt ───────────────────────────────────────────────────────────

export const COMPACTION_SYSTEM_PROMPT = `你是一个针对编程会话的上下文压缩助手。

你的任务是把给定的对话历史整理成结构化摘要，交给另一个 agent 继续完成工作。
如果用户提示中包含 <previous-summary> 块，把它视为当前的锚点摘要：保留仍然成立的细节、删除已过期的、合并新事实，重新输出整份摘要。

严格按用户提示中的模板、章节标题和规则回复。摘要正文使用对话所用语言，但章节标题必须原样保留模板中的文字，不要翻译或改写。

重要规则：
- 不要调用任何工具。只输出纯文本。
- 不要回应对话本身。不要提及"摘要"、"压缩"等元信息。
- 只总结用户和助手说过、做过的事；不要复述系统指令、AGENTS.md 等指令文件或环境细节。`;

// ─── Output Template ─────────────────────────────────────────────────────────

/**
 * 输出模板：对齐 opencode 的七段精简摘要。
 *
 * 不再要求「完整代码片段 / 所有用户消息」这类会显著拉长摘要的内容：
 * 下一个 agent 能自己读代码和文件，摘要只保留继续工作必需的状态、
 * 决策、文件指针和未完成事项。
 */
const COMPACTION_OUTPUT_TEMPLATE = `你必须使用下面的格式回复（不适用的章节可以省略）。不要在你的回复中包含 <template> 标签。
<template>
## 目标
- [用一两句简短的话描述用户想完成什么]

## 需求
- [用户提出的约束、偏好、要求和范围边界；没有则写 "(none)"]

## 决策
- [已经做出的决定及原因；没有则写 "(none)"]

## 工作状态
把目标拆成更小的子目标，说明哪些已完成、哪些正在进行、哪些被阻塞。
### 已完成
- [已完成的子目标；没有则写 "(none)"]

### 进行中
- [正在进行的子目标；没有则写 "(none)"]

### 阻塞
- [阻碍进展的事项及原因；没有则写 "(none)"]

## 下一步
1. [按顺序列出下一步行动；没有则写 "(none)"]

## 相关文件
列出另一个 agent 要继续工作所必须打开的文件和目录（当前工作目录除外）。最多 15 个，按重要性排序。不要列出每个读过或改过的文件。必要时可包含当前工作目录之外的路径。没有则写 "(none)"。
- \`[文件或目录路径]\`: [它为什么重要]

## 重要上下文
- [下一个 agent 无法继续、且自己不容易找到的事实；没有则写 "(none)"]
</template>`;

const COMPACTION_OUTPUT_RULES = `规则：
- 每个章节保持简洁。使用简短的单项要点，不要写长段落或嵌套列表。
- 优先使用简短引用，而不是详细复述。下一个 agent 能从代码或上面列出的文件里恢复的信息可以省略。
- 精确保留文件路径、符号、命令、错误字符串、URL 和标识符。
- 只保留仍未回答或仍需执行的用户问题/请求；较新的历史已经回答或解决的不要重复。保留时必须逐字引用原话。
- 保留关键工作流状态，包括改动是未提交、已提交、已推送、审核中还是已合并。
- 不要提及摘要过程或上下文被压缩。`;

const COMPACTION_SUMMARY_SCOPE = `只总结用户和助手说过、做过的事。不要写入助手收到的指令和初始设定：仓库约定、AGENTS.md 等指令文件以及会话 ID 等环境细节——下一个 agent 会单独收到这些内容的最新版本。`;

export const COMPACTION_REQUIRED_HEADINGS = [
  '目标',
  '需求',
  '决策',
  '工作状态',
  '下一步',
  '相关文件',
  '重要上下文',
] as const;

const LEGACY_COMPACTION_HEADINGS = [
  '主要请求与意图',
  '关键技术概念',
  'Additional Context',
] as const;

export const COMPACTION_FORMAT_NUDGE =
  '上一条回复没有填写必需的摘要结构。不要调用工具，使用模板中的准确章节标题以纯文本返回完整摘要。';

function readHeadingTitle(rawLine: string): string {
  const line = rawLine
    .trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^\d+[.)、]\s*/, '');
  return line.split(/[:：]/, 1)[0]?.trim() ?? '';
}

export function hasCompactionSummaryHeading(summary: string): boolean {
  return summary.split(/\r?\n/).some((rawLine) => {
    const title = readHeadingTitle(rawLine);
    return COMPACTION_REQUIRED_HEADINGS.some((heading) => title === heading);
  });
}

function isLegacyCompactionSummary(summary: string): boolean {
  return summary.split(/\r?\n/).some((rawLine) => {
    const title = readHeadingTitle(rawLine);
    return LEGACY_COMPACTION_HEADINGS.some((heading) => title === heading);
  });
}

// ─── Prompt Builder ──────────────────────────────────────────────────────────

/**
 * Build the trailing user message that drives the compaction LLM.
 *
 * When `previousSummary` is provided, the prompt explicitly frames the
 * task as "update the anchor summary" and embeds the previous summary
 * inside `<previous-summary>` tags so the model can recognise the
 * boundary and merge incrementally. Otherwise it falls back to a
 * "create a new summary" instruction.
 */
export function buildCompactionUserPrompt(input?: { previousSummary?: string }): string {
  const previous = input?.previousSummary?.trim();

  if (previous) {
    return [
      '请使用以上对话历史更新下面的锚点摘要，合并成一份完整摘要。',
      '',
      ...(isLegacyCompactionSummary(previous)
        ? [
            '现有锚点摘要使用了较早的详细格式。请按下面的新模板重新整理，而不是把旧细节原样带过来；保留其中的需求、决策和未解决问题——它们来自之前与用户的对话。',
            '',
          ]
        : []),
      '较新的历史总是优先于现有锚点摘要。除非较新的历史明确矛盾、取代、解决或使某些信息过期，否则保留之前的信息；如果某些内容对继续工作不再相关，可以删除。',
      '合并新的需求、决策、进展和上下文。对齐「工作状态」和「下一步」：把已完成的工作移出「进行中」，移除已解决的阻塞和已回答的问题，保留未解决或待处理的事项。',
      '',
      '<previous-summary>',
      previous,
      '</previous-summary>',
      '',
      COMPACTION_SUMMARY_SCOPE,
      '',
      COMPACTION_OUTPUT_TEMPLATE,
      '',
      COMPACTION_OUTPUT_RULES,
      '',
      '不要继续执行任务或调用工具。',
      '只返回更新后的 Markdown 章节，不要复述 <conversation-checkpoint>、<summary> 或 <recent-context> 包装标签，不要写前言、解释或其他评论。',
    ].join('\n');
  }

  return [
    '请把以上对话总结成一份结构化摘要，交给另一个 agent 继续完成工作。',
    '',
    COMPACTION_SUMMARY_SCOPE,
    '',
    COMPACTION_OUTPUT_TEMPLATE,
    '',
    COMPACTION_OUTPUT_RULES,
    '',
    '不要继续执行任务或调用工具。',
    '只返回要求格式的结构化摘要，不要写前言、解释或其他评论。',
  ].join('\n');
}
