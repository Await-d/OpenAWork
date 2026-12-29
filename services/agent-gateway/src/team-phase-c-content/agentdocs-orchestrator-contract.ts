/**
 * 团队任务方案（PM1 plan / tasks）的 agentdocs-orchestrator 工作流规范。
 *
 * 团队规划链（spec → plan → tasks）走的是独立的非流式 LLM 调用，不经过 chat
 * 的 `skill` 工具注入，因此 `agentdocs-orchestrator` 的要求此前完全缺失：
 * plan 没有复杂度路由结论，tasks 没有验收 / 依赖 / 验证字段，与内置 skill 的
 * Workflow Document / Work Unit 契约脱节。
 *
 * 这里提供：
 *   - 静态合同片段（始终拼进 PM1 的 plan / tasks 系统提示，保证新部署只播了默认
 *     skill manifest 时也生效）；
 *   - 动态 skill 正文注入（当用户会话的 effective skill 集里确实有已启用且带
 *     `descriptionForModel` 的 agentdocs-orchestrator 时，按 `<skill_content>`
 *     形状追加，与 `skill` 工具返回同构）。skill 缺失 / 禁用时仍按静态合同执行。
 */

export const AGENTDOCS_ORCHESTRATOR_SKILL_NAME = 'agentdocs-orchestrator';

/** 防止异常大的 skill 正文把规划系统提示撑爆（agentdocs-orchestrator 正文约 3KB）。 */
export const MAX_AGENTDOCS_ORCHESTRATOR_SKILL_CHARS = 12_000;

export const AGENTDOCS_ORCHESTRATOR_TEAM_PLAN_CONTRACT = [
  '【任务方案规范：遵循内置 skill `agentdocs-orchestrator`】',
  '- plan 与 tasks 是团队任务方案，必须按内置 skill `agentdocs-orchestrator` 的工作流规范组织；若下方附有 `<skill_content name="agentdocs-orchestrator">`，以其内容为准，本段与之互补。',
  '- 工作区若已有 `.agentdocs/index.md` 与相关 `.agentdocs/workflow/*.md`，沿用既有命名、章节与已确认结论，只在本次范围内增量规划，不推翻既有已确认决策；若既有任务依赖图不满足并行度/文件独立性要求，可以重排任务依赖与拆分并说明变更。',
  '- plan 必须同时保留团队既有必填章节，并补齐 agentdocs 工作流语义：任务概览（目标 / 范围 / 用户可观察的验收标准）、现状分析、方案设计（已确认决策与暂定假设分开）、复杂度评估、实施计划、验证策略、风险与缓解、非目标。',
  '- 复杂度评估必须给出可复算的维度（至少包含 atomic_steps、parallel_streams、persistence_needed、runtime_needed、executor_capabilities 与 routing_rationale）和路由结论：chosen_mode 只能取 Direct / Lightweight / Full orchestration 之一；不得只写「简单 / 复杂」或省略依据。',
  '- 并行流必须真实可落地并与 tasks 依赖图一致：任务数 ≥ 4 时须在公共基础任务之后拆出多个文件清单互不重叠的 [P] 并行任务（4–8 个任务至少 2 个同批就绪、9–12 个至少 3 个、13 个及以上至少 4 个），严禁把所有任务写成 T001→T002→T003… 单链；plan 的 parallel_streams 数量不得与 tasks 实际并行批次矛盾。',
  '- 实施计划按 Phase 组织并标明任务依赖；每个任务保留稳定的逻辑任务 ID（团队 tasks 行仍使用 T001 格式以便 PM2 派发；重试 / 返工不改号）。',
  '- 验证策略必须把每个核心目标 / 验收场景映射到可执行验证方式与通过判定（命令 / 断言 / 证据类型）；未执行的验证明确写「待验证」，禁止编造已验证结果。',
  '- tasks 的每个任务除 `[KIND:...] [SURFACE:...] [文件路径] 动作 - 预期结果` 与 `**文件**` 清单外，还必须写 `**验收**：<可检查条件>`、`**依赖**：<前置任务或「无」>`（同时把依赖写进任务行 `[DEPS:...]`）与 `**验证**：<验证方法 / 命令 + 通过判定>`。纯文档任务（`[KIND:docs]`）的验证写文档结构 / 一致性检查（read / grep / 逐项核对）与通过判定，不要求运行测试 / 构建 / 启动服务；只有 `[KIND:verify]` 任务执行真实测试 / 构建命令并记录退出码。',
  '- 任务必须自包含、一个任务对应一个可独立验收的交付单元；不得把一个交付物拆成多个步骤任务。',
  '- 小改动不得过度拆分：仅改动 ≤3 个源文件（文档 / 测试不计入）时必须收敛为 1–3 个任务（优先 1–2 个），把实现、测试与文档合并进同一任务或同一任务的验收项；禁止按文件 / 测试 / 文档 / QA 拆成 4+ 个任务，禁止为凑并行度门槛硬拆小改动。',
].join('\n');

export function buildAgentdocsOrchestratorPlanSystemPrompt(
  basePrompt: string,
  skillContent?: string | null,
): string {
  const blocks = [basePrompt];
  if (!basePrompt.includes(AGENTDOCS_ORCHESTRATOR_TEAM_PLAN_CONTRACT)) {
    blocks.push(AGENTDOCS_ORCHESTRATOR_TEAM_PLAN_CONTRACT);
  }
  const trimmed = typeof skillContent === 'string' ? skillContent.trim() : '';
  if (trimmed.length > 0) {
    const bounded =
      trimmed.length > MAX_AGENTDOCS_ORCHESTRATOR_SKILL_CHARS
        ? `${trimmed.slice(0, MAX_AGENTDOCS_ORCHESTRATOR_SKILL_CHARS)}\n...`
        : trimmed;
    blocks.push(
      [
        `<skill_content name="${AGENTDOCS_ORCHESTRATOR_SKILL_NAME}">`,
        bounded,
        '</skill_content>',
      ].join('\n'),
    );
  }
  return blocks.join('\n\n');
}
