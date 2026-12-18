/**
 * 工具章节生成器
 *
 * 根据启用的工具动态生成使用指南章节
 */

import {
  LSP_TOOL_USAGE_GUIDE,
  LSP_TOOLS_LIST,
  WEB_SEARCH_TOOL_USAGE_GUIDE,
  WEB_SEARCH_TOOLS_LIST,
  HASH_EDIT_TOOL_USAGE_GUIDE,
  HASH_EDIT_TOOLS_LIST,
  POST_WRITE_LINT_USAGE_GUIDE,
  POST_WRITE_LINT_TOOLS_LIST,
} from '@openAwork/agent-core';

export interface ToolSection {
  title: string;
  content: string;
  tools: readonly string[];
}

/**
 * 获取所有可用的工具章节
 */
export function getAllToolSections(): ToolSection[] {
  return [
    {
      title: 'LSP 工具',
      content: LSP_TOOL_USAGE_GUIDE,
      tools: LSP_TOOLS_LIST,
    },
    {
      title: 'Web 搜索工具',
      content: WEB_SEARCH_TOOL_USAGE_GUIDE,
      tools: WEB_SEARCH_TOOLS_LIST,
    },
    {
      title: '哈希锚定编辑工具',
      content: HASH_EDIT_TOOL_USAGE_GUIDE,
      tools: HASH_EDIT_TOOLS_LIST,
    },
    {
      title: 'Post-Write Lint 工具',
      content: POST_WRITE_LINT_USAGE_GUIDE,
      tools: POST_WRITE_LINT_TOOLS_LIST,
    },
  ];
}

/**
 * 根据启用的工具筛选章节
 */
export function getEnabledToolSections(enabledTools: Set<string>): ToolSection[] {
  return getAllToolSections().filter((section) =>
    section.tools.some((tool) => enabledTools.has(tool)),
  );
}

/**
 * 生成工具使用章节文本
 */
export function buildToolUsageSections(enabledTools: Set<string>): string {
  const sections = getEnabledToolSections(enabledTools);

  if (sections.length === 0) {
    return '';
  }

  const header = '# 工具使用指南\n\n';
  const content = sections.map((s) => s.content).join('\n\n---\n\n');

  return header + content;
}

/**
 * 工具使用纪律章节（从工具描述迁出的行为指引）。
 *
 * 对齐 Codex CLI 的分工：工具 `description` 只留接口语义与必要约束，行为纪律
 * 集中写在系统提示的「工具使用指南」里。bash / todo 的长描述原本混着大量行为
 * 纪律，又与系统提示的「工具调用纪律」重复；这里集中承载它们，只在对应工具
 * 进入本轮工具面时注入 stable 段。
 *
 * 注意：LSP / Web / 编辑 / Lint 的旧章节仍由 `buildToolUsageSections` 保留给
 * 既有测试；LSP 指引另有 `buildCodeIntelToolGuidance` 单独注入，不要在这里重复。
 */
const BASH_TOOL_DISCIPLINE_SECTION = [
  '## bash 工具使用纪律',
  '',
  '- 文件操作一律用专用工具，不要走 shell：',
  '  - 找文件：`glob`（不要用 find / ls）',
  '  - 搜内容：`grep`（不要用 grep / rg）',
  '  - 读文件：`read`（不要用 cat / head / tail）',
  '  - 改文件：`edit`（不要用 sed / awk）',
  '  - 写文件：`write`（不要用 echo > / cat <<EOF）',
  '  - 回话：直接输出文本（不要用 echo / printf）',
  '  - Windows PowerShell 下 grep / find / sed / awk 通常不在 PATH，`ls` 只是 Get-ChildItem 的别名，照 bash 习惯写会直接报“术语不会被识别”；只有装了 Git Bash 并加进 PATH 才可用',
  '- 相互独立的命令，请在**同一条消息**里发起多次 bash 调用（如同时跑 `git status` 与 `git diff`）',
  '- 只在意顺序、不在意前一条是否失败时用 `;`',
].join('\n');

const TODO_TOOL_DISCIPLINE_SECTION = [
  '## 任务清单（todo）使用策略',
  '',
  '- 何时使用：复杂的多步骤任务（≥3 个独立步骤或动作）、需要认真规划或多项操作、用户明确要求使用 todo list、用户一次给出多项任务、接到新指令后。',
  '- 何时不要用：只有单一明确任务、任务轻微、纯对话 / 信息性需求（只有一项轻微任务时直接动手更高效）。',
  '- 语言：todo 内容使用与用户最近请求或会话语言一致的语言；用户说中文就写中文，除非用户明确要求否则不要翻译成英文。',
  '- 状态：pending / in_progress / completed / cancelled；并行推进时实时更新，同一时间**只保持一项**为 in_progress，完成一项立刻标 completed（不要批量完结）。',
  '- 完成门槛：**仅**在**完全**完成后才标 completed；遇到阻碍、未解决错误、部分实现，保持 in_progress 或补一项后续 todo。',
  '- 条目要求：每项 todo 必须包含 content / status / priority；content 简洁、可行动，描述「要做什么」。',
  '- 拿不准是否该用时，就用。',
].join('\n');

const TOOL_DISCIPLINE_SECTIONS: ToolSection[] = [
  {
    title: 'bash 工具使用纪律',
    content: BASH_TOOL_DISCIPLINE_SECTION,
    tools: ['bash'],
  },
  {
    title: '任务清单（todo）使用策略',
    content: TODO_TOOL_DISCIPLINE_SECTION,
    tools: ['todowrite', 'todoread', 'subtodowrite', 'subtodoread'],
  },
];

/**
 * 生成「工具使用纪律」章节（仅包含从工具描述迁出的 bash / todo 章节）。
 *
 * 与 `buildToolUsageSections` 分开：后者包含 LSP / Web 等完整指南，会与
 * `buildCodeIntelToolGuidance` 注入的 LSP 指引重复；生产路径只用本函数。
 */
export function buildToolDisciplineSections(enabledTools: Set<string>): string {
  const sections = TOOL_DISCIPLINE_SECTIONS.filter((section) =>
    section.tools.some((tool) => enabledTools.has(tool)),
  );

  if (sections.length === 0) {
    return '';
  }

  const header = '# 工具使用指南\n\n';
  return header + sections.map((s) => s.content).join('\n\n---\n\n');
}
