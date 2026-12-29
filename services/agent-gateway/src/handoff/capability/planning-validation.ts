import {
  computeTaskDependencies,
  extractComparablePathsFromText,
  parseAllTasks,
  resolveDispatchTaskProfile,
  resolveDispatchTaskRole,
  validateParsedTasks,
  type ParsedTaskLine,
} from './dispatch-package.js';
import { findGlobalSharedWorkspacePaths } from './shared-workspace-files.js';

export interface ValidationRule {
  name: string;
  check: (content: string) => boolean;
  patch?: (content: string) => string;
}

const AGENTDOCS_REQUIRED_PLAN_SECTIONS = [
  '任务概览',
  '现状分析',
  '方案设计',
  '实施计划',
  '验证策略',
  '非目标',
] as const;

function hasMarkdownSection(content: string, title: string): boolean {
  // 标题可能带「（必填）」「：」等后缀（团队既有 plan 模板就是这种写法），
  // 只要求标题名后紧跟空白 / 冒号 / 括号 / 破折号或行尾。
  return new RegExp(`^##\\s*${title}(?=$|[\\s：:（(—\\-])`, 'm').test(content);
}

/** plan 是否覆盖 agentdocs-orchestrator 工作流文档的必需语义章节。 */
export function hasAgentdocsWorkflowSections(content: string): boolean {
  return AGENTDOCS_REQUIRED_PLAN_SECTIONS.every((title) => hasMarkdownSection(content, title));
}

/** 复杂度评估是否给出 agentdocs-orchestrator 要求的模式路由结论与依据。 */
export function hasAgentdocsComplexityRouting(content: string): boolean {
  const section =
    /^##\s*复杂度评估[^\n]*\n([\s\S]*?)(?=\n##\s|(?![\s\S]))/m.exec(content)?.[1] ?? '';
  if (section.length === 0) return false;
  // 模板占位（三个模式并列未替换）不算给出路由结论。
  if (/Direct\s*\/\s*Lightweight\s*\/\s*Full orchestration/i.test(section)) return false;
  const hasMode = /\b(?:Direct|Lightweight|Full orchestration)\b/i.test(section);
  const hasModeLabel = /chosen_mode|路由结论/i.test(section);
  const hasRationale = /routing_rationale|路由依据/i.test(section);
  return hasMode && hasModeLabel && hasRationale;
}

/** 复杂度评估是否完整包含 agentdocs-orchestrator 的七个必填维度。 */
export function hasCompleteAgentdocsComplexityAssessment(content: string): boolean {
  const section =
    /^##\s*复杂度评估[^\n]*\n([\s\S]*?)(?=\n##\s|(?![\s\S]))/m.exec(content)?.[1] ?? '';
  if (section.length === 0) return false;
  const requiredFields: ReadonlyArray<RegExp> = [
    /atomic_steps|原子步骤/i,
    /parallel_streams|并行流/i,
    /persistence_needed|需要持久化/i,
    /runtime_needed|需要(?:独立)?运行时/i,
    /executor_capabilities|执行器能力/i,
    /chosen_mode|路由结论/i,
    /routing_rationale|路由依据/i,
  ];
  return requiredFields.every((pattern) => pattern.test(section));
}

/** tasks 的每个任务块是否包含 agentdocs Work Unit 的验收 / 依赖 / 验证字段。 */
export function tasksHaveAgentdocsWorkUnitFields(content: string): boolean {
  const lines = content.split('\n');
  let foundTask = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (!/^-\s*\[[ x]\]\s*T\d+/i.test(line.trim())) continue;
    foundTask = true;
    const block: string[] = [line];
    let probe = index + 1;
    while (probe < lines.length) {
      const next = lines[probe] ?? '';
      const trimmed = next.trim();
      if (/^-\s*\[[ x]\]\s*T\d+/i.test(trimmed)) break;
      if (/^##\s/.test(trimmed)) break;
      if (/^---$/.test(trimmed)) break;
      if (/^\*\*检查点\*\*/.test(trimmed)) break;
      block.push(next);
      probe += 1;
    }
    const joined = block.join('\n');
    // 模型常把标签写成「**验收标准**」「**验证方式**」或省略粗体直接 `验收：...`；
    // 这些都是等价的 Work Unit 字段，不应因为措辞变体把完整任务清单判死。
    const hasAcceptance =
      /\*\*\s*验收(?:标准|条件|说明|方式)?\s*\*\*|(?:^|\n)\s*(?:[-*]\s*)?验收(?:标准|条件)?\s*[:：]/.test(
        joined,
      );
    const hasVerification =
      /\*\*\s*验证(?:方式|方法|策略|标准)?\s*\*\*|(?:^|\n)\s*(?:[-*]\s*)?验证(?:方式|方法|策略)?\s*[:：]/.test(
        joined,
      );
    const hasDependency =
      /\*\*\s*依赖(?:关系)?\s*\*\*|\[DEPS:[^\]]*\]|(?:^|\n)\s*(?:[-*]\s*)?依赖(?:关系)?\s*[:：]/.test(
        joined,
      );
    if (!hasAcceptance || !hasVerification || !hasDependency) {
      return false;
    }
    index = probe - 1;
  }
  return foundTask;
}

export const SPEC_VALIDATION_RULES: ValidationRule[] = [
  {
    name: '包含用户故事',
    check: (c) => /###\s*用户故事\s*\d+/i.test(c),
    patch: (c) =>
      c +
      '\n\n### 用户故事 1 — [待补充]\n\n（LLM 未按格式输出用户故事，此为程序化兜底占位。请在后续评审中细化。）\n',
  },
  {
    name: '包含验收场景',
    check: (c) => /\*\*验收场景\*\*/.test(c) && /给定.+当.+则/s.test(c),
    patch: (c) =>
      c +
      '\n\n**验收场景**：\n\n1. **给定** 系统处于初始状态，**当** 用户执行操作，**则** 系统返回预期结果\n',
  },
  {
    name: '包含边界情况',
    check: (c) => /###\s*边界情况/.test(c),
    patch: (c) =>
      c +
      '\n\n### 边界情况\n\n- 当输入为空时，系统应给出友好提示\n- 当网络异常时，系统应降级处理\n',
  },
  {
    name: '包含验收场景覆盖矩阵',
    check: (c) => /##\s*验收场景覆盖矩阵/.test(c) && /\|\s*用户故事\s*\|\s*场景编号\s*\|/.test(c),
    patch: (c) =>
      c +
      '\n\n## 验收场景覆盖矩阵\n\n| 用户故事 | 场景编号 | 场景摘要 | 对应需求 | 预期验证方式 | 预期证据 |\n|----------|----------|----------|----------|--------------|----------|\n| US1 | AC-1 | 主流程验证 | FR-001 | API 测试 | 响应断言 |\n',
  },
  {
    name: '包含需求',
    check: (c) => /FR-\d+/i.test(c),
    patch: (c) => c + '\n\n## 需求\n\n- **FR-001**：系统必须支持核心功能\n',
  },
  {
    name: '包含成功标准',
    check: (c) => /SC-\d+/i.test(c),
    patch: (c) =>
      c +
      '\n\n## 成功标准\n\n- **SC-001**：核心功能在 3 秒内返回响应\n- **SC-002**：错误率低于 1%\n',
  },
];

export const PLAN_VALIDATION_RULES: ValidationRule[] = [
  {
    name: '包含技术上下文',
    check: (c) => /##\s*技术上下文/.test(c),
    patch: (c) =>
      c +
      '\n\n## 技术上下文\n\n**语言/版本**：TypeScript（strict，NodeNext）\n**主要依赖**：见项目 package.json\n**存储**：SQLite\n**测试**：Vitest\n',
  },
  {
    name: '包含宪法对齐',
    check: (c) => /##\s*宪法对齐检查/.test(c) && /\|\s*宪法条目\s*\|/.test(c),
    patch: (c) =>
      c +
      '\n\n## 宪法对齐检查\n\n| 宪法条目 | 本计划是否符合 | 备注 |\n|----------|---------------|------|\n| 无宪法（未设置） | ✅ | 当前团队工作区未配置 constitution_md |\n',
  },
  {
    name: '包含项目结构',
    check: (c) => /##\s*项目结构/.test(c) && /```text[\s\S]+```/.test(c),
    patch: (c) => c + '\n\n## 项目结构\n\n```text\n[待补充——请在后续评审中细化文件路径]\n```\n',
  },
  {
    name: '包含复杂度评估',
    check: (c) => /##\s*复杂度评估/.test(c),
    patch: (c) =>
      c +
      '\n\n## 复杂度评估\n\n| 维度 | 评估 |\n|------|------|\n| 影响文件数 | 待评估 |\n| 新增模块数 | 待评估 |\n| 是否涉及 DB schema | 待评估 |\n',
  },
  {
    name: '包含风险与缓解',
    check: (c) => /##\s*风险与缓解/.test(c) && /\|\s*风险\s*\|\s*缓解措施\s*\|/.test(c),
    patch: (c) =>
      c + '\n\n## 风险与缓解\n\n| 风险 | 缓解措施 |\n|------|----------|\n| 待评估 | 待补充 |\n',
  },
  {
    name: '包含验收场景实施映射',
    check: (c) =>
      /##\s*验收场景实施映射/.test(c) && /\|\s*场景编号\s*\|\s*实现模块\/文件\s*\|/.test(c),
    patch: (c) =>
      c +
      '\n\n## 验收场景实施映射\n\n| 场景编号 | 实现模块/文件 | 分层路径 | 验证方式 | 交付证据 |\n|----------|---------------|----------|----------|----------|\n| AC-1 | 待补充 | 待补充 | 测试 | 断言 |\n',
  },
  {
    name: '包含架构守卫',
    check: (c) => /##\s*架构守卫/.test(c),
    patch: (c) =>
      c +
      '\n\n## 架构守卫\n\n- 数据访问只能通过 store/repository 层\n- 前端访问网关只能通过 @openAwork/web-client\n',
  },
  {
    name: '包含 agentdocs 工作流章节',
    check: hasAgentdocsWorkflowSections,
    patch: (c) =>
      c +
      '\n\n## 任务概览\n\n[待补充]\n\n## 现状分析\n\n[待补充]\n\n## 方案设计\n\n[待补充]\n\n## 实施计划\n\n[待补充]\n\n## 验证策略\n\n[待补充]\n\n## 非目标\n\n- [待补充]\n',
  },
  {
    name: '包含复杂度路由结论',
    check: hasAgentdocsComplexityRouting,
    patch: (c) =>
      c +
      '\n\n## 复杂度评估\n\n| 维度 | 评估 |\n|------|------|\n| 路由结论 (chosen_mode) | Lightweight |\n| 路由依据 (routing_rationale) | 待评估 |\n',
  },
  {
    name: '复杂度评估字段完整',
    check: hasCompleteAgentdocsComplexityAssessment,
  },
];

export interface TaskGraphConcurrencyStats {
  taskCount: number;
  /** 按真实派发依赖图（显式 DEPS + 旧格式串行兜底 + 文件路径重叠）模拟后的批次任务 ID。 */
  batches: string[][];
  /** 按真实派发依赖图模拟后，同时就绪的最大任务数。 */
  maxReadyBatch: number;
  /** 当前任务数要求的最小并行就绪宽度；<=3 个任务时不强制。 */
  requiredReadyBatch: number;
}

/**
 * 根据任务数推导要求的最小并行批次宽度。
 *
 * 小任务（<=3）允许纯串行，避免把一个简单改动硬拆成假并行；从 4 个任务起要求
 * 至少存在可同时就绪的批次：4–8 个任务 >=2、9–12 个 >=3、13 个及以上 >=4。
 * 这样 12 个任务全写成 T001→T002→… 的单链会被 Planning Contract 拦截并让 PM1 重排。
 */
export function resolveRequiredParallelBatch(taskCount: number): number {
  if (!Number.isFinite(taskCount) || taskCount < 4) return 0;
  return Math.min(4, Math.max(2, Math.ceil(taskCount / 4)));
}

/**
 * 分析 tasks 任务图在真实派发规则下能形成的最大并行批次。
 *
 * 使用与 `buildDispatchPackages` 完全相同的依赖计算（共用 computeTaskDependencies），
 * 因此校验不会出现「看起来并行、PM2 实际因路径重叠又串行」的错配。
 * 轮次模拟：每轮取出所有前置依赖已完成的任务作为同一批，记录最大批次宽度。
 */
export function analyzeTaskGraphConcurrency(
  tasks: readonly ParsedTaskLine[],
): TaskGraphConcurrencyStats {
  const taskCount = tasks.length;
  const requiredReadyBatch = resolveRequiredParallelBatch(taskCount);
  if (taskCount === 0) {
    return { taskCount, batches: [], maxReadyBatch: 0, requiredReadyBatch };
  }
  const graphNodes = tasks.map((task) => {
    const taskProfile = resolveDispatchTaskProfile(task);
    return {
      taskId: task.taskId,
      parallel: task.parallel,
      ...(task.deps !== undefined ? { deps: task.deps } : {}),
      ...(task.depsExplicit ? { depsExplicit: true } : {}),
      ownedPaths:
        task.ownedPaths.length > 0 ? task.ownedPaths : extractComparablePathsFromText(task.title),
      role: resolveDispatchTaskRole(task, taskProfile),
    };
  });
  const edges = computeTaskDependencies(graphNodes);

  const indexById = new Map<string, number>();
  tasks.forEach((task, index) => {
    if (!indexById.has(task.taskId)) {
      indexById.set(task.taskId, index);
    }
  });
  const pending = new Map<number, string[]>();
  edges.forEach((edge, index) => {
    pending.set(index, edge.dependsOn);
  });
  const completed = new Set<number>();
  const batches: string[][] = [];
  let maxReadyBatch = 0;
  while (pending.size > 0) {
    const ready: number[] = [];
    for (const [index, deps] of pending) {
      const readyNow = deps.every((depId) => {
        const depIndex = indexById.get(depId);
        // 未知依赖由 validateParsedTasks 单独拒绝；这里不要因为坏 ID 卡死图分析。
        if (depIndex === undefined) return true;
        return completed.has(depIndex);
      });
      if (readyNow) ready.push(index);
    }
    if (ready.length === 0) break;
    batches.push(ready.map((index) => tasks[index]?.taskId ?? `#${index}`));
    maxReadyBatch = Math.max(maxReadyBatch, ready.length);
    for (const index of ready) {
      completed.add(index);
      pending.delete(index);
    }
  }
  return { taskCount, batches, maxReadyBatch, requiredReadyBatch };
}

/** 生成可直接反馈给 PM1 的任务图并行度诊断（含实际依赖批次）。 */
export function formatTaskGraphConcurrencyFeedback(tasks: readonly ParsedTaskLine[]): string {
  const stats = analyzeTaskGraphConcurrency(tasks);
  if (stats.taskCount === 0) {
    return '当前任务清单为空，无法形成可并行任务图。';
  }
  const shownBatches = stats.batches.slice(0, 12).map((batch) => `[${batch.join('、')}]`);
  if (stats.batches.length > 12) {
    shownBatches.push(`…（共 ${stats.batches.length} 批）`);
  }
  return [
    `当前任务图：共 ${stats.taskCount} 个任务，依赖批次为 ${shownBatches.join(' → ')}；`,
    `最大同批就绪仅 ${stats.maxReadyBatch} 个，要求至少 ${stats.requiredReadyBatch} 个。`,
    '请把文件清单互不重叠且无真实数据依赖的任务改为共同依赖前置基础任务（标 [P] 并删除它们之间的串行 [DEPS]），',
    '只在共享文件 / 真实依赖处保留 [DEPS]，把集成收口与验证任务放最后。',
  ].join('');
}

function taskValidationPaths(task: ParsedTaskLine): string[] {
  return task.ownedPaths.length > 0 ? task.ownedPaths : extractComparablePathsFromText(task.title);
}

function findSharedFileTaskOffenders(
  tasks: readonly ParsedTaskLine[],
): Array<{ taskId: string; shared: string[] }> {
  const sharedByTaskId = new Map<string, string[]>();
  for (const task of tasks) {
    const shared = findGlobalSharedWorkspacePaths(taskValidationPaths(task));
    if (shared.length > 0) {
      sharedByTaskId.set(task.taskId, shared);
    }
  }
  if (sharedByTaskId.size === 0) return [];
  const offenderIds = new Set<string>();
  for (const task of tasks) {
    if (task.parallel && sharedByTaskId.has(task.taskId)) {
      offenderIds.add(task.taskId);
    }
  }
  // 真实派发图里未标 [P] 的任务也可能与其他任务同批就绪（例如收口任务漏写并行依赖）。
  // 共享文件一旦与其它任务同批执行就会产生并发写入冲突，因此按批次再检查一次。
  const stats = analyzeTaskGraphConcurrency(tasks);
  for (const batch of stats.batches) {
    if (batch.length < 2) continue;
    for (const taskId of batch) {
      if (sharedByTaskId.has(taskId)) {
        offenderIds.add(taskId);
      }
    }
  }
  return tasks
    .filter((task) => offenderIds.has(task.taskId))
    .map((task) => ({ taskId: task.taskId, shared: sharedByTaskId.get(task.taskId) ?? [] }));
}

/** 根据校验失败规则生成任务清单的具体诊断（供 PM1 修复提示 / PM2 退回反馈复用）。 */
export function describeTasksValidationFailure(
  content: string,
  failed: readonly string[],
): string | null {
  const tasks = parseAllTasks(content);
  const details: string[] = [];
  if (failed.includes('任务图具备并行度')) {
    details.push(formatTaskGraphConcurrencyFeedback(tasks));
  }
  if (failed.includes('任务粒度合理')) {
    const granularityIssue = checkTaskGranularity(content);
    if (granularityIssue) details.push(granularityIssue);
  }
  if (failed.includes('任务结构符合派发约定')) {
    const parsedIssues = validateParsedTasks(tasks);
    if (parsedIssues.length > 0) {
      details.push(
        `派发结构问题：${parsedIssues.slice(0, 8).join('；')}${parsedIssues.length > 8 ? '；…' : ''}`,
      );
    }
  }
  if (failed.includes('共享文件仅由收口任务负责')) {
    const offenders = findSharedFileTaskOffenders(tasks).map(
      (entry) => `${entry.taskId}（${entry.shared.join('、')}）`,
    );
    if (offenders.length > 0) {
      details.push(
        `共享文件被并行任务占用或与其它任务同批执行：${offenders.join('；')}；请移交最后的非并行集成收口任务统一修改，并让该任务显式依赖全部前置任务、单独成批执行`,
      );
    }
  }
  if (failed.includes('任务包含 KIND 标记') || failed.includes('任务包含 SURFACE 标记')) {
    const missing = tasks
      .filter((task) => task.explicitProfile === null)
      .map((task) => task.taskId);
    if (missing.length > 0) {
      details.push(`缺少合法 [KIND:<kind>] 与 [SURFACE:<surface>] 的任务：${missing.join('、')}`);
    }
  }
  return details.length > 0 ? details.join(' ') : null;
}

/** 解析 plan 复杂度评估中的 parallel_streams 数量；缺失返回 null。 */
export function parsePlanParallelStreams(planContent: string): number | null {
  const section =
    /^##\s*复杂度评估[^\n]*\n([\s\S]*?)(?=\n##\s|(?![\s\S]))/m.exec(planContent)?.[1] ?? '';
  if (section.length === 0) return null;
  for (const line of section.split('\n')) {
    if (!/并行流|parallel_streams/i.test(line)) continue;
    const match = /(\d+)/.exec(line);
    if (match) return Number.parseInt(match[1]!, 10);
  }
  return null;
}

/**
 * 校验 tasks 并行度和 plan 复杂度评估声明是否一致。
 * 返回 null 表示通过；有不一致时返回可写入 Planning Contract 的提示。
 */
export function checkPlanTaskParallelAlignment(input: {
  planContent: string;
  tasksContent: string;
}): string | null {
  const declared = parsePlanParallelStreams(input.planContent);
  if (declared === null) return null;
  const stats = analyzeTaskGraphConcurrency(parseAllTasks(input.tasksContent));
  if (stats.taskCount < 4) return null;
  if (declared <= 0) {
    return `tasks 与 plan 并行度不一致：plan 声明 parallel_streams=${declared}，但 ${stats.taskCount} 个任务要求至少 ${stats.requiredReadyBatch} 个任务同批就绪（tasks 当前最大同批就绪 ${stats.maxReadyBatch} 个）`;
  }
  const required = Math.min(4, declared);
  if (stats.maxReadyBatch < required) {
    return `tasks 与 plan 并行度不一致：plan 声明 parallel_streams=${declared}，但 tasks 最大同批就绪仅 ${stats.maxReadyBatch} 个（要求至少 ${required} 个）`;
  }
  const actual = Math.min(4, stats.maxReadyBatch);
  if (declared < actual) {
    return `tasks 与 plan 并行度不一致：plan 声明 parallel_streams=${declared}，但 tasks 最大同批就绪 ${stats.maxReadyBatch} 个（不得低报实际并行批次）`;
  }
  return null;
}

/**
 * 判断任务文件路径是否属于「非源头文件」（文档 / 测试 / 验收目录）。
 *
 * 用于任务粒度校验：只统计真正要改的源文件数，避免把文档、测试、QA 任务
 * 算成独立改动面，从而放过「3 个源文件被拆成 7 个任务」的过度拆分。
 */
function isNonSourceTaskPath(path: string): boolean {
  const normalized = path.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (normalized.length === 0) return true;
  if (/\.(md|mdx|rst|txt)$/i.test(normalized)) return true;
  if (/(^|\/)(docs?|\.agentdocs)(\/|$)/i.test(normalized)) return true;
  if (/(^|\/)(__tests__|tests?|specs?|__pycache__)(\/|$)/i.test(normalized)) return true;
  if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(normalized)) return true;
  if (/(^|\/)test_[^/]+\.py$/i.test(normalized)) return true;
  return false;
}

/**
 * 任务粒度防过度拆分：小改动（源文件 ≤3 个）被拆成 4 个以上任务时拒绝。
 *
 * 典型反例：一次入口接线只改 3 个源文件，却按「源文件 / 文档 / 测试 / QA」
 * 拆成 T001–T007，派生 5 个 executor 会话与 7 条 handoff，既慢又制造「多层」
 * 观感。小改动应合并为 1–3 个可交付任务（实现 + 测试 + 文档放进同一任务或
 * 同一任务的验收项）。源文件足够多（>3）的复杂改动不受此限制。
 */
export function checkTaskGranularity(content: string): string | null {
  const tasks = parseAllTasks(content);
  if (tasks.length <= 3) return null;
  const sourceFiles = new Set<string>();
  for (const task of tasks) {
    for (const entry of task.fileEntries) {
      const normalized = entry.path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (isNonSourceTaskPath(normalized)) continue;
      sourceFiles.add(normalized.replace(/\/+$/, ''));
    }
  }
  if (sourceFiles.size > 3) return null;
  return `仅 ${sourceFiles.size} 个源文件的小改动被拆成 ${tasks.length} 个任务：应按最小任务数收敛为 1–3 个任务，把实现、测试与文档合并进同一任务或同一任务的验收项；不要按文件 / 测试 / 文档 / QA 单独拆任务`;
}

export const TASKS_VALIDATION_RULES: ValidationRule[] = [
  {
    name: '包含任务列表',
    check: (c) => /\[[ x]\]\s*T\d+|Phase \d|阶段/i.test(c),
    patch: (c) =>
      c +
      '\n\n## Phase 1: 基础设施\n\n- [ ] T001 [KIND:build] [SURFACE:cross-cutting] [src/index.ts] 实现入口模块 - 系统可启动\n',
  },
  {
    name: '任务包含文件路径格式',
    check: (c) => /^-\s*\[[ x]\]\s*T\d+.*\[[^\]\n]+\]\s+.+\s+-\s+.+$/m.test(c),
    patch: (c) =>
      c +
      '\n- [ ] T099 [KIND:build] [SURFACE:cross-cutting] [src/index.ts] 实现入口模块 - 系统可启动\n',
  },
  {
    name: '任务包含文件清单',
    check: (c) => {
      const tasks = parseAllTasks(c);
      return tasks.length > 0 && tasks.every((task) => task.fileEntries.length > 0);
    },
    patch: (c) => {
      const lines = c.split('\n');
      const patched: string[] = [];

      const inferChecklistLines = (taskLine: string): string[] => {
        const paths = extractComparablePathsFromText(taskLine);
        if (paths.length === 0) {
          return ['**文件**：', '- Modify: `src/index.ts`'];
        }
        return [
          '**文件**：',
          ...paths.map((path) =>
            /\.test\.[A-Za-z0-9_-]+$/i.test(path) ? `- Test: \`${path}\`` : `- Modify: \`${path}\``,
          ),
        ];
      };

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        patched.push(line);
        if (!/^\s*-\s*\[[ x]\]\s*T\d+/i.test(line)) {
          continue;
        }

        let probe = index + 1;
        let hasChecklist = false;
        while (probe < lines.length) {
          const next = lines[probe] ?? '';
          const trimmed = next.trim();
          if (/^\s*-\s*\[[ x]\]\s*T\d+/i.test(next)) break;
          if (/^##\s*Phase\b/i.test(trimmed)) break;
          if (/^\*\*检查点\*\*/.test(trimmed)) break;
          if (/^---$/.test(trimmed)) break;
          if (/^\*\*文件\*\*/.test(trimmed) || /^-\s*(Create|Modify|Test):\s*`/.test(trimmed)) {
            hasChecklist = true;
          }
          probe += 1;
        }

        if (!hasChecklist) {
          patched.push(...inferChecklistLines(line));
        }
      }

      return patched.join('\n');
    },
  },
  {
    name: '任务包含 KIND 标记',
    check: (c) => {
      const tasks = parseAllTasks(c);
      return tasks.length > 0 && tasks.every((task) => task.explicitProfile !== null);
    },
    patch: (c) => c + '\n\n<!-- 兜底 KIND 标记：[KIND:build] -->\n',
  },
  {
    name: '任务包含 SURFACE 标记',
    check: (c) => {
      const tasks = parseAllTasks(c);
      return tasks.length > 0 && tasks.every((task) => task.explicitProfile !== null);
    },
    patch: (c) => c + '\n\n<!-- 兜底 SURFACE 标记：[SURFACE:cross-cutting] -->\n',
  },
  {
    name: '任务结构符合派发约定',
    check: (c) => validateParsedTasks(parseAllTasks(c)).length === 0,
  },
  {
    name: '共享文件仅由收口任务负责',
    check: (c) => findSharedFileTaskOffenders(parseAllTasks(c)).length === 0,
  },
  {
    name: '任务包含检查点',
    // 模板要求「每个用户故事有独立检查点」，但模型常写成 `### 检查点`、`- **阶段检查点**：`
    // 或 `检查点：` 而非固定 `**检查点**`；这里只要求文档确实写出了检查点，
    // 不因 Markdown 标题层级 / 粗体修饰差异把完整 tasks 判死。
    check: (c) => /检查点/.test(c),
    patch: (c) => c + '\n\n**检查点**：所有任务可独立验证\n',
  },
  {
    name: '任务包含验收与验证字段',
    check: tasksHaveAgentdocsWorkUnitFields,
  },
  {
    name: '任务图具备并行度',
    check: (c) => {
      const stats = analyzeTaskGraphConcurrency(parseAllTasks(c));
      return stats.requiredReadyBatch === 0 || stats.maxReadyBatch >= stats.requiredReadyBatch;
    },
  },
  {
    name: '任务粒度合理',
    check: (c) => checkTaskGranularity(c) === null,
  },
  {
    name: '任务正文完整',
    // 上游偶发返回中途截断的响应（finishReason 仍为 stop）：例如只输出到 T001 的
    // 检查点句子中间就结束，任务后续章节/T002-T006 全部缺失。仅靠字段规则无法发现
    // （截断文档里 T001 字段是齐的），因此要求正文以完整句末 / Markdown 收尾符号结束。
    check: (c) => {
      const trimmed = c.trimEnd();
      return trimmed.length > 0 && /[。！？.!?`*_）)\]】|~》」』”’]$/.test(trimmed);
    },
  },
];

export function validateSpecOutput(content: string): { ok: boolean; failed: string[] } {
  return validateOutput(content, SPEC_VALIDATION_RULES);
}

export function validatePlanOutput(content: string): { ok: boolean; failed: string[] } {
  return validateOutput(content, PLAN_VALIDATION_RULES);
}

const DEPENDENCY_MANIFEST_PATH_PATTERN =
  /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.toml|Cargo\.lock|pyproject\.toml|requirements(?:-[\w-]+)?\.txt|go\.mod|go\.sum)$/i;
const DEPENDENCY_LOCKFILE_PATH_PATTERN =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum)$/i;
const PLAN_MENTIONS_LOCKFILE_PATTERN =
  /(?:lockfile|lock\s*file|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|frozen-lockfile|锁文件)/i;

/**
 * 依赖升级任务覆盖校验：plan 明确要求升级/新增依赖时，tasks 必须至少有一个
 * 任务的文件清单包含依赖清单；若 plan 明确要求重生成 / 校验锁文件，还必须有
 * 任务覆盖对应锁文件。避免模型把 Phase 0 依赖升级只在备注中「并入」业务/
 * 集成任务后实际丢失。
 */
export function checkPlanDependencyTaskCoverage(input: {
  planContent: string;
  tasksContent: string;
}): string | null {
  const mentionsDependencyUpgrade =
    /(?:依赖升级|依赖.{0,12}升级|升级.{0,24}(?:依赖|版本|库)|(?:新增|引入|添加).{0,24}(?:依赖|库|three|@react-three)|(?:升级|更新).{0,12}到最新)/i.test(
      input.planContent,
    );
  if (!mentionsDependencyUpgrade) return null;
  const tasks = parseAllTasks(input.tasksContent);
  const normalizedPaths = tasks.flatMap((task) =>
    task.fileEntries.map((entry) => entry.path.trim().replace(/\\/g, '/')),
  );
  const manifestCovered = normalizedPaths.some((path) =>
    DEPENDENCY_MANIFEST_PATH_PATTERN.test(path),
  );
  if (!manifestCovered) {
    return 'plan 声明了依赖升级/新增依赖，但 tasks 中没有任何任务的文件清单包含 package.json / pnpm-lock.yaml / Cargo.toml / Cargo.lock 等依赖清单；请新增独立的 Phase 0 依赖升级任务（列出这些清单文件并作为后续任务前置依赖），不要只在备注里声称并入其它任务';
  }
  if (
    PLAN_MENTIONS_LOCKFILE_PATTERN.test(input.planContent) &&
    !normalizedPaths.some((path) => DEPENDENCY_LOCKFILE_PATH_PATTERN.test(path))
  ) {
    return 'plan 要求重生成/校验锁文件，但 tasks 中没有任何任务的文件清单包含 pnpm-lock.yaml / package-lock.json / yarn.lock / Cargo.lock 等锁文件；请在 Phase 0 依赖升级任务中显式列出锁文件并包含重生成与 frozen-lockfile 校验验收';
  }
  return null;
}

export function validateTasksOutput(content: string): { ok: boolean; failed: string[] } {
  return validateOutput(content, TASKS_VALIDATION_RULES);
}

export function validateOutput(
  content: string,
  rules: readonly ValidationRule[],
): { ok: boolean; failed: string[] } {
  const failed = rules.filter((r) => !r.check(content)).map((r) => r.name);
  return { ok: failed.length === 0, failed };
}
