import { describe, expect, it } from 'vitest';
import {
  validatePlanOutput,
  validateSpecOutput,
  validateTasksOutput,
} from '../../handoff/runner/artifact-chain.js';
import {
  buildDispatchPackages,
  parseAllTasks,
  validateParsedTasks,
} from '../../handoff/capability/dispatch-package.js';

describe('planning contract validators', () => {
  it('共享文件的两个任务保留需求，并在派发时串行化', () => {
    const tasks =
      parseAllTasks(`- [ ] T001 [KIND:build] [SURFACE:backend] [src/index.ts] 实现入口 - 服务启动
**文件**：
- Modify: \`src/index.ts\`
- [ ] T099 [KIND:build] [SURFACE:backend] [src/index.ts] 实现入口 - 服务启动
**文件**：
- Modify: \`src/index.ts\``);
    expect(validateParsedTasks(tasks)).toEqual([]);
    const packages = buildDispatchPackages({
      tasks,
      artifactRefs: { tasksId: 'shared-file-tasks' },
      context: '',
    });
    expect(packages.map((pkg) => pkg.taskMarkers.taskId)).toEqual(['T001', 'T099']);
    expect(packages[1]?.dependsOn).toEqual(['T001']);
  });
  it('会拒绝缺少验收覆盖矩阵的 spec', () => {
    const result = validateSpecOutput(
      `# 功能规格：点餐\n\n### 用户故事 1\n\n**验收场景**：\n1. **给定** A，**当** B，**则** C\n\n### 边界情况\n- 网络错误\n\n## 需求\n- **FR-001**：系统必须下单\n\n## 成功标准\n- **SC-001**：成功`,
    );
    expect(result.ok).toBe(false);
    expect(result.failed).toContain('包含验收场景覆盖矩阵');
  });

  it('会拒绝缺少实施映射的 plan', () => {
    const result = validatePlanOutput(
      `# 实施计划：点餐\n\n## 技术上下文\nTypeScript\n\n## 宪法对齐检查\n| 宪法条目 | 本计划是否符合 | 备注 |\n|---|---|---|\n| 禁止直连 DB | ✅ | 通过 |\n\n## 项目结构\n\n\`\`\`text\nservices/...\n\`\`\`\n\n## 复杂度评估\n| 维度 | 评估 |\n|---|---|\n| 影响文件数 | 3 |\n\n## 风险与缓解\n| 风险 | 缓解措施 |\n|---|---|\n| 网络失败 | 重试 |`,
    );
    expect(result.ok).toBe(false);
    expect(result.failed).toContain('包含验收场景实施映射');
  });

  it('会拒绝未带路径与结果的 tasks 标题', () => {
    const tasksContent = `# 任务清单：点餐\n\n## Phase 1\n- [ ] T001 [KIND:build] [SURFACE:backend] 未命名任务\n\n**检查点**：完成`;
    const validation = validateTasksOutput(tasksContent);
    expect(validation.ok).toBe(false);

    const parsed = parseAllTasks(tasksContent);
    const issues = validateParsedTasks(parsed);
    expect(issues.some((issue) => issue.includes('未命名任务'))).toBe(true);
  });

  it('接受检查点的常见 Markdown 写法（加粗/标题/冒号）', () => {
    const base = `# 任务清单：点餐

## Phase 1
- [ ] T001 [KIND:build] [SURFACE:backend] [src/a.ts] 实现入口 - 服务启动
**文件**：
- Modify: \`src/a.ts\`
**验收**：可启动
**验证**：\`bun test\` 通过
**依赖**：无

`;
    expect(validateTasksOutput(`${base}### 检查点\n用户故事 1 可用。`).ok).toBe(true);
    expect(validateTasksOutput(`${base}检查点：用户故事 1 可用。`).ok).toBe(true);
    expect(validateTasksOutput(base).failed).toContain('任务包含检查点');
  });

  it('接受验收/依赖/验证字段的常见同义写法', () => {
    const variants = `# 任务清单：点餐

## Phase 1
- [ ] T001 [KIND:build] [SURFACE:backend] [src/a.ts] 实现入口 - 服务启动
**文件**：
- Modify: \`src/a.ts\`
**验收标准**：可启动
**验证方式**：\`bun test\` 通过
- 依赖关系：无

### 阶段检查点：用户故事 1 可用。`;

    const result = validateTasksOutput(variants);
    expect(result.failed).not.toContain('任务包含验收与验证字段');
    expect(result.failed).not.toContain('任务包含检查点');
  });

  it('拒绝在半句话处截断的 tasks 响应', () => {
    const truncated = `# 任务清单：迁移

## Phase 1
- [ ] T001 [KIND:docs] [SURFACE:cross-cutting] [DEPS:无] [docs/a.md] 建立基线 - 明确范围

**文件**：
- Create: \`docs/a.md\`
**验收**：形成基线
**依赖**：无
**验证**：文档核对
**检查点**：基线可审查；限制明确的初稿可以支持条件性调研，但不解除`;

    const result = validateTasksOutput(truncated);
    expect(result.ok).toBe(false);
    expect(result.failed).toContain('任务正文完整');
  });

  it('会拒绝缺少文件清单的 tasks', () => {
    const tasksContent = `# 任务清单：点餐

## Phase 1
- [ ] T001 [KIND:build] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 实现订单接口 - 返回订单详情

**检查点**：完成`;

    const validation = validateTasksOutput(tasksContent);
    expect(validation.ok).toBe(false);
    expect(validation.failed).toContain('任务包含文件清单');
  });
});
