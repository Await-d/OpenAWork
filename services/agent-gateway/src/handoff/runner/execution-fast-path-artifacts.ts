/**
 * 执行型需求（如「本地 docker 部署」「重启服务」）的轻量规划产物构造器。
 *
 * 这类需求的目标明确、动作单一，走完整 spec/plan/tasks 三段 LLM 生成既慢又容易
 * 因输出截断 / 校验失败反复重试。这里用确定性模板生成仍满足 Planning Contract
 * 的三份产物，让 PM1 直接交付 PM2 派发给执行层执行。
 *
 * 纯函数模块，不访问数据库，便于用 planning-validation 校验测试。
 */

export interface ExecutionFastPathBundleInput {
  sourceIntent: string;
  rewrittenIntent: string;
}

export interface ExecutionFastPathArtifacts {
  spec: string;
  plan: string;
  tasks: string;
}

function summarizeIntent(intent: string): string {
  const normalized = intent
    .replace(/[`*_#>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length === 0) return '执行用户请求的操作';
  return normalized.length > 120 ? `${normalized.slice(0, 119)}…` : normalized;
}

function inferTaskFiles(intent: string): { primaryFile: string; files: string[] } {
  if (/(docker|docker-compose|compose|容器|镜像)/i.test(intent)) {
    return {
      primaryFile: 'docker-compose.yml',
      files: ['docker-compose.yml', 'Dockerfile', '.dockerignore', '.env.example'],
    };
  }
  return {
    primaryFile: '.openawork/execution-note.md',
    files: ['.openawork/execution-note.md'],
  };
}

export function buildExecutionFastPathArtifacts(
  input: ExecutionFastPathBundleInput,
): ExecutionFastPathArtifacts {
  const intentSummary = summarizeIntent(input.sourceIntent || input.rewrittenIntent);
  const title = `执行型操作：${intentSummary.slice(0, 48)}`;
  const { primaryFile, files } = inferTaskFiles(`${input.sourceIntent} ${intentSummary}`);

  const spec = `# 功能规格：${title}

## 用户场景与验收（必填）

### 用户故事 1 — 按用户请求直接执行本地操作（优先级：P1）

用户直接要求对当前工作区执行明确操作（部署 / 启动 / 重启 / 构建等），本轮走执行型轻量路径，直接交给执行层完成并验证。

**验收场景**：

1. **给定** 工作区与运行环境就绪，**当** 执行层执行用户请求对应的命令，**则** 命令退出码为 0 且结果可观察

### 边界情况

- 当运行环境或依赖不可用时，如实记录错误原文与退出码并给出替代路径，不得伪造成功

## 验收场景覆盖矩阵（必填）

| 用户故事 | 场景编号 | 场景摘要 | 对应需求 | 预期验证方式 | 预期证据 |
|----------|----------|----------|----------|--------------|----------|
| US1 | AC-1 | 执行用户请求的操作并验证结果 | FR-001 | 命令退出码与状态检查 | 退出码与关键输出摘要 |

## 需求（必填）

### 功能需求

- **FR-001**：直接执行用户请求的本地操作，并以命令输出 / 运行状态证明结果

## 成功标准（必填）

- **SC-001**：命令执行成功（退出码 0）且结果可观察
`;

  const plan = `# 实施计划：${title}

## 任务概览

直接执行型需求：${intentSummary}。本轮仅产出一个可派发任务，由执行层运行对应命令并验证结果。

## 现状分析

用户请求为明确的执行操作，不需要重新规划完整功能；执行前由执行层核对工作区与运行环境现状。

## 方案设计

复用工作区既有资产，按用户请求执行操作；仅在必要时修改与本次操作直接相关的文件。

## 技术上下文

沿用工作区现有技术栈与配置；由执行层在执行前读取实际文件确认。

## 宪法对齐检查

| 宪法条目 | 本计划是否符合 | 备注 |
|----------|---------------|------|
| 无额外约束 | ✅ | 执行型轻量路径不引入无关改动 |

## 项目结构

\`\`\`text
保持工作区现有结构；目标路径：${primaryFile}
\`\`\`

## 复杂度评估

| 维度 | 评估 |
|------|------|
| 原子步骤数 (atomic_steps) | 1 |
| 并行流 (parallel_streams) | 0 |
| 需要持久化计划 (persistence_needed) | 否 |
| 需要独立运行时 (runtime_needed) | 否 |
| 执行器能力 (executor_capabilities) | 本地命令行执行与结果验证 |
| 路由结论 (chosen_mode) | Direct |
| 路由依据 (routing_rationale) | 明确的本地执行操作，单任务即可闭环 |

## 实施计划

- 由执行层按用户请求运行命令，记录退出码与关键输出；失败时如实回传原因。

## 验证策略

- 检查命令退出码、运行状态与关键输出；必要时执行健康检查。

## 非目标

- 不做与本次执行操作无关的功能研发、文档修订或证据归档

## 风险与缓解

| 风险 | 缓解措施 |
|------|----------|
| 环境依赖不可用 | 如实记录错误并给出替代路径 |
| 端口或服务冲突 | 记录现场状态并报告冲突来源 |

## 验收场景实施映射（必填）

| 场景编号 | 实现模块/文件 | 分层路径 | 验证方式 | 交付证据 |
|----------|---------------|----------|----------|----------|
| AC-1 | ${primaryFile} | 执行层 | 命令退出码与状态检查 | 退出码与关键输出 |

## 架构守卫（必填）

- 不引入与用户请求无关的结构调整
- 不伪造执行成功或跳过真实验证
`;

  const fileLines = files.map((file) => `- Modify: \`${file}\``).join('\n');
  const tasks = `# 任务清单：${title}

## Phase 1: 直接执行

- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:cross-cutting] [${primaryFile}] 执行用户请求「${intentSummary}」并验证结果 - 操作退出码为 0 且结果可观察
**文件**：
${fileLines}
**验收**：按用户请求完成本地操作（${intentSummary}），命令退出码为 0 且关键输出 / 运行状态已记录；失败时如实记录原因。
**依赖**：无
**验证**：在执行层按请求运行对应命令，检查退出码与关键输出 / 健康状态。

**检查点**：用户请求的操作已执行并完成结果验证。
`;

  return { spec, plan, tasks };
}
