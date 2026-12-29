import { describe, expect, it } from 'vitest';
import {
  validatePlanOutput,
  validateSpecOutput,
  validateTasksOutput,
} from '../../handoff/runner/artifact-chain.js';
import {
  analyzeTaskGraphConcurrency,
  checkPlanDependencyTaskCoverage,
  checkPlanTaskParallelAlignment,
  checkTaskGranularity,
  describeTasksValidationFailure,
  formatTaskGraphConcurrencyFeedback,
  parsePlanParallelStreams,
  resolveRequiredParallelBatch,
} from '../../handoff/capability/planning-validation.js';
import {
  buildDispatchPackages,
  parseAllTasks,
  validateParsedTasks,
} from '../../handoff/capability/dispatch-package.js';

describe('planning contract validators', () => {
  it('plan 要求依赖升级时，tasks 必须包含依赖清单文件任务', () => {
    const plan =
      '# 实施计划\nPhase 0：依赖升级到最新稳定版，新增 three 等依赖并重生成 pnpm-lock.yaml。';
    const missing = `- [ ] T001 [KIND:build] [SURFACE:ui] [apps/web/src/a.tsx] 实现组件 - 可渲染
**文件**：
- Create: \`apps/web/src/a.tsx\``;
    expect(checkPlanDependencyTaskCoverage({ planContent: plan, tasksContent: missing })).toContain(
      '依赖升级',
    );
    const covered = `- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:integration] [package.json, pnpm-lock.yaml] 升级依赖 - 安装完成
**文件**：
- Modify: \`package.json\`
- Modify: \`pnpm-lock.yaml\``;
    expect(
      checkPlanDependencyTaskCoverage({ planContent: plan, tasksContent: covered }),
    ).toBeNull();
    const planWithoutUpgrade = '# 实施计划\n修改登录页样式并补充按钮状态。';
    expect(
      checkPlanDependencyTaskCoverage({ planContent: planWithoutUpgrade, tasksContent: missing }),
    ).toBeNull();
    const planWithLockfile = '# 实施计划\nPhase 0：升级依赖到最新稳定版，并重生成 pnpm-lock.yaml。';
    const manifestOnly = `- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:integration] [package.json] 升级依赖 - 安装完成
**文件**：
- Modify: \`package.json\``;
    expect(
      checkPlanDependencyTaskCoverage({
        planContent: planWithLockfile,
        tasksContent: manifestOnly,
      }),
    ).toContain('锁文件');
  });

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
    expect(result.failed).toContain('复杂度评估字段完整');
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

  function buildTaskDoc(lines: string[]): string {
    const blocks = lines.map((line, index) => {
      const path = `src/task-${index + 1}.ts`;
      return [
        line,
        '**文件**：',
        `- Modify: \`${path}\``,
        '**验收**：fixture 可检查条件',
        '**依赖**：无',
        '**验证**：fixture 命令通过',
      ].join('\n');
    });
    return `# 任务清单：并行度\n\n${blocks.join('\n\n')}\n\n**检查点**：所有任务可独立验证。`;
  }

  it('任务图校验：>=4 个任务的长串行链被判定缺少并行度', () => {
    const serial = buildTaskDoc([
      '- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现模块甲 - 可运行',
      '- [ ] T002 [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块乙 - 可运行',
      '- [ ] T003 [DEPS:T002] [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块丙 - 可运行',
      '- [ ] T004 [DEPS:T003] [KIND:build] [SURFACE:backend] [src/task-4.ts] 实现模块丁 - 可运行',
    ]);

    expect(analyzeTaskGraphConcurrency(parseAllTasks(serial))).toEqual({
      taskCount: 4,
      batches: [['T001'], ['T002'], ['T003'], ['T004']],
      maxReadyBatch: 1,
      requiredReadyBatch: 2,
    });
    const validation = validateTasksOutput(serial);
    expect(validation.ok).toBe(false);
    expect(validation.failed).toContain('任务图具备并行度');

    const feedback = formatTaskGraphConcurrencyFeedback(parseAllTasks(serial));
    expect(feedback).toContain('最大同批就绪仅 1 个');
    expect(feedback).toContain('要求至少 2 个');
    expect(feedback).toContain('[T001] → [T002] → [T003] → [T004]');
  });

  it('任务图校验：独立/只依赖公共前置任务的并行批次通过', () => {
    const parallel = buildTaskDoc([
      '- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现契约 - 可运行',
      '- [ ] T002 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块乙 - 可运行',
      '- [ ] T003 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块丙 - 可运行',
      '- [ ] T004 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-4.ts] 实现模块丁 - 可运行',
      '- [ ] T005 [DEPS:T002,T003,T004] [KIND:build] [SURFACE:backend] [src/task-5.ts] 集成收口 - 全部接入',
    ]);

    expect(analyzeTaskGraphConcurrency(parseAllTasks(parallel))).toEqual({
      taskCount: 5,
      batches: [['T001'], ['T002', 'T003', 'T004'], ['T005']],
      maxReadyBatch: 3,
      requiredReadyBatch: 2,
    });
    expect(validateTasksOutput(parallel).failed).not.toContain('任务图具备并行度');
  });

  it('任务图校验：3 个及以下任务允许串行，4 个及以上按任务数提高并行门槛', () => {
    const threeSerial = buildTaskDoc([
      '- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现模块甲 - 可运行',
      '- [ ] T002 [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块乙 - 可运行',
      '- [ ] T003 [DEPS:T002] [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块丙 - 可运行',
    ]);
    expect(validateTasksOutput(threeSerial).failed).not.toContain('任务图具备并行度');
    expect(resolveRequiredParallelBatch(3)).toBe(0);
    expect(resolveRequiredParallelBatch(4)).toBe(2);
    expect(resolveRequiredParallelBatch(8)).toBe(2);
    expect(resolveRequiredParallelBatch(9)).toBe(3);
    expect(resolveRequiredParallelBatch(12)).toBe(3);
    expect(resolveRequiredParallelBatch(13)).toBe(4);
    expect(resolveRequiredParallelBatch(20)).toBe(4);
  });

  it('任务粒度校验：≤3 个源文件被拆成 4+ 个任务（含文档/测试/QA 拆任务）时拒绝', () => {
    const overSplit = `# 任务清单：入口接线

## Phase 1: 实现

- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:integration] [apps/web/src/main.tsx] 入口默认接线 - 默认启用持久化
**文件**：
- Modify: \`apps/web/src/main.tsx\`
**验收**：入口完成接线
**依赖**：无
**验证**：typecheck 通过
- [ ] T002 [P] [DEPS:T001] [KIND:build] [SURFACE:data] [apps/web/src/store/game-store.ts] 对齐仓储消费 - 自动恢复保存
**文件**：
- Modify: \`apps/web/src/store/game-store.ts\`
**验收**：仓储可恢复
**依赖**：T001
**验证**：单测通过
- [ ] T003 [P] [DEPS:T001] [KIND:docs] [SURFACE:data] [docs/play-guide.md] 同步文档口径 - 与实现一致
**文件**：
- Modify: \`docs/play-guide.md\`
**验收**：文档一致
**依赖**：T001
**验证**：文档核对
- [ ] T004 [DEPS:T001,T002,T003] [KIND:build] [SURFACE:integration] [apps/web/src/App.tsx] 集成收口 - 默认分支与提示出口
**文件**：
- Modify: \`apps/web/src/App.tsx\`
**验收**：集成完成
**依赖**：T001、T002、T003
**验证**：单测通过
- [ ] T005 [P] [DEPS:T004] [KIND:build] [SURFACE:integration] [apps/web/src/__tests__/entry-persistence.test.tsx] 新增入口恢复测试 - 覆盖默认启动
**文件**：
- Test: \`apps/web/src/__tests__/entry-persistence.test.tsx\`
**验收**：测试覆盖
**依赖**：T004
**验证**：测试通过
- [ ] T006 [P] [DEPS:T004] [KIND:build] [SURFACE:integration] [apps/web/src/__tests__/persistence-flow.test.tsx] 扩充重新开局测试 - 覆盖刷新恢复
**文件**：
- Test: \`apps/web/src/__tests__/persistence-flow.test.tsx\`
**验收**：测试覆盖
**依赖**：T004
**验证**：测试通过
- [ ] T007 [DEPS:T005,T006] [KIND:verify] [SURFACE:cross-cutting] [apps/web/src/__tests__] 全量验证 - 测试与类型检查全绿
**文件**：
- Test: \`apps/web/src/__tests__/full.test.tsx\`
**验收**：全部通过
**依赖**：T005、T006
**验证**：pnpm test 通过

**检查点**：所有任务完成。`;

    const validation = validateTasksOutput(overSplit);
    expect(validation.failed).toContain('任务粒度合理');
    expect(checkTaskGranularity(overSplit)).toContain('仅 3 个源文件的小改动被拆成 7 个任务');
    expect(describeTasksValidationFailure(overSplit, validation.failed)).toContain(
      '仅 3 个源文件的小改动被拆成 7 个任务',
    );
  });

  it('任务粒度校验：<=3 个任务的合并清单，或 >3 个独立源文件的任务不被误杀', () => {
    const consolidated = buildTaskDoc([
      '- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:integration] [src/a.ts] 实现模块甲 - 可运行',
      '- [ ] T002 [P] [DEPS:T001] [KIND:build] [SURFACE:integration] [src/b.ts] 实现模块乙 - 可运行',
      '- [ ] T003 [DEPS:T001,T002] [KIND:verify] [SURFACE:cross-cutting] [src/c.ts] 验证 - 通过',
    ]);
    expect(validateTasksOutput(consolidated).failed).not.toContain('任务粒度合理');

    const fourIndependent = buildTaskDoc([
      '- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现模块一 - 可运行',
      '- [ ] T002 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块二 - 可运行',
      '- [ ] T003 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块三 - 可运行',
      '- [ ] T004 [DEPS:T001,T002,T003] [KIND:build] [SURFACE:backend] [src/task-4.ts] 集成 - 可运行',
    ]);
    expect(validateTasksOutput(fourIndependent).failed).not.toContain('任务粒度合理');
  });

  it('任务图校验：旧格式无 DEPS 标记（也无块级依赖字段）的串行兜底仍生效', () => {
    const legacySerial = buildTaskDoc([
      '- [ ] T001 [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现模块甲 - 可运行',
      '- [ ] T002 [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块乙 - 可运行',
      '- [ ] T003 [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块丙 - 可运行',
      '- [ ] T004 [KIND:build] [SURFACE:backend] [src/task-4.ts] 实现模块丁 - 可运行',
    ]).replace(/^\*\*依赖\*\*：无\n/gm, '');

    expect(validateTasksOutput(legacySerial).failed).toContain('任务图具备并行度');
  });

  it('任务图校验：块级依赖字段声明无依赖时，不再被旧版串行兜底串行化', () => {
    const blockDeclaredParallel = buildTaskDoc([
      '- [ ] T001 [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现模块甲 - 可运行',
      '- [ ] T002 [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块乙 - 可运行',
      '- [ ] T003 [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块丙 - 可运行',
      '- [ ] T004 [KIND:build] [SURFACE:backend] [src/task-4.ts] 实现模块丁 - 可运行',
    ]);
    expect(analyzeTaskGraphConcurrency(parseAllTasks(blockDeclaredParallel)).maxReadyBatch).toBe(4);
    expect(validateTasksOutput(blockDeclaredParallel).failed).not.toContain('任务图具备并行度');
  });

  it('任务图校验：块级依赖字段可解析显式依赖（忽略括号内并行说明）', () => {
    const parsed = parseAllTasks(`# 任务清单

- [ ] T001 [KIND:build] [SURFACE:backend] [src/a.ts] 实现模块甲 - 可运行
**文件**：
- Modify: \`src/a.ts\`
**验收**：可用
**依赖**：无
**验证**：单测通过

- [ ] T002 [KIND:build] [SURFACE:backend] [src/b.ts] 实现模块乙 - 可运行
**文件**：
- Modify: \`src/b.ts\`
**验收**：可用
**依赖**：T001（与 T003 可并行）
**验证**：单测通过
`);
    expect(parsed[0]?.depsExplicit).toBe(true);
    expect(parsed[0]?.deps).toBeUndefined();
    expect(parsed[1]?.deps).toEqual(['T001']);
  });

  it('共享文件收口：模块局部 index.ts 可由并行任务独占，全局入口仍须收口', () => {
    const docWithPaths = (pathA: string, pathB: string): string => `# 任务清单

- [ ] T001 [P] [DEPS:无] [KIND:build] [SURFACE:backend] [${pathA}] 实现模块甲 - 可运行
**文件**：
- Modify: \`${pathA}\`
**验收**：可用
**依赖**：无
**验证**：单测通过

- [ ] T002 [P] [DEPS:无] [KIND:build] [SURFACE:backend] [${pathB}] 实现模块乙 - 可运行
**文件**：
- Modify: \`${pathB}\`
**验收**：可用
**依赖**：无
**验证**：单测通过

**检查点**：完成。`;

    const localEntry = docWithPaths(
      'services/agent-gateway/src/modules/a/index.ts',
      'services/agent-gateway/src/modules/b/index.ts',
    );
    expect(validateTasksOutput(localEntry).failed).not.toContain('共享文件仅由收口任务负责');

    const globalEntry = docWithPaths(
      'services/agent-gateway/src/routes/index.ts',
      'services/agent-gateway/src/modules/b/index.ts',
    );
    expect(validateTasksOutput(globalEntry).failed).toContain('共享文件仅由收口任务负责');
  });

  it('任务结构校验：每个任务必须有合法 KIND/SURFACE，依赖有效且标题合规', () => {
    const missingProfile = buildTaskDoc([
      '- [ ] T001 [SURFACE:backend] [src/task-1.ts] 实现模块甲 - 可运行',
      '- [ ] T002 [KIND:build] [src/task-2.ts] 实现模块乙 - 可运行',
    ]);
    const missingProfileResult = validateTasksOutput(missingProfile);
    expect(missingProfileResult.failed).toContain('任务包含 KIND 标记');
    expect(missingProfileResult.failed).toContain('任务包含 SURFACE 标记');
    expect(describeTasksValidationFailure(missingProfile, missingProfileResult.failed)).toContain(
      'T001、T002',
    );

    const invalidDeps = buildTaskDoc([
      '- [ ] T001 [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现模块甲 - 可运行',
      '- [ ] T002 [DEPS:T999] [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块乙 - 可运行',
      '- [ ] T002 [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块丙 - 可运行',
    ]);
    expect(validateTasksOutput(invalidDeps).failed).toContain('任务结构符合派发约定');
  });

  it('共享文件由 [P] 并行任务负责时被拦截，收口任务负责时通过', () => {
    const parallelWithShared = `# 任务清单：共享文件

- [ ] T001 [P] [DEPS:无] [KIND:build] [SURFACE:cross-cutting] [package.json] 修改共享依赖 - 安装依赖
**文件**：
- Modify: \`package.json\`
**验收**：依赖安装成功
**依赖**：无
**验证**：npm ls 通过

**检查点**：完成。`;
    const sharedResult = validateTasksOutput(parallelWithShared);
    expect(sharedResult.failed).toContain('共享文件仅由收口任务负责');
    expect(describeTasksValidationFailure(parallelWithShared, sharedResult.failed)).toContain(
      'T001（package.json）',
    );

    const integrationOwnsShared = `# 任务清单：共享文件

- [ ] T001 [P] [DEPS:无] [KIND:build] [SURFACE:backend] [src/a.ts] 实现模块甲 - 可运行
**文件**：
- Modify: \`src/a.ts\`
**验收**：模块可用
**依赖**：无
**验证**：单测通过

- [ ] T002 [DEPS:T001] [KIND:build] [SURFACE:cross-cutting] [package.json, src/index.ts] 集成收口 - 共享入口接线完成
**文件**：
- Modify: \`package.json\`
- Modify: \`src/index.ts\`
**验收**：入口接线完成
**依赖**：T001
**验证**：构建通过

**检查点**：完成。`;
    expect(validateTasksOutput(integrationOwnsShared).failed).not.toContain(
      '共享文件仅由收口任务负责',
    );
  });

  it('共享文件收口任务漏写并行依赖时与并行任务同批执行会被拦截', () => {
    const docs = [
      '- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:backend] [src/base.ts] 建立公共基础 - 可运行',
      '- [ ] T002 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/a.ts] 实现模块甲 - 可用',
      '- [ ] T003 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/b.ts] 实现模块乙 - 可用',
      '- [ ] T004 [DEPS:T001] [KIND:build] [SURFACE:cross-cutting] [package.json] 集成收口 - 接线完成',
    ];
    const taskBlocks = docs.map((line, index) => {
      const path = index === 3 ? 'package.json' : `src/${['base', 'a', 'b'][index] ?? 'x'}.ts`;
      return [
        line,
        '**文件**：',
        `- Modify: \`${path}\``,
        '**验收**：fixture 可检查条件',
        '**依赖**：无',
        '**验证**：fixture 命令通过',
      ].join('\n');
    });
    const missingBarrier = `# 任务清单：共享文件同批\n\n${taskBlocks.join('\n\n')}\n\n**检查点**：完成。`;
    expect(analyzeTaskGraphConcurrency(parseAllTasks(missingBarrier)).batches).toEqual([
      ['T001'],
      ['T002', 'T003', 'T004'],
    ]);
    const result = validateTasksOutput(missingBarrier);
    expect(result.failed).toContain('共享文件仅由收口任务负责');
    expect(describeTasksValidationFailure(missingBarrier, result.failed)).toContain(
      'T004（package.json）',
    );

    const withBarrier = missingBarrier.replace(
      '- [ ] T004 [DEPS:T001] [KIND:build]',
      '- [ ] T004 [DEPS:T001,T002,T003] [KIND:build]',
    );
    expect(validateTasksOutput(withBarrier).failed).not.toContain('共享文件仅由收口任务负责');
    expect(analyzeTaskGraphConcurrency(parseAllTasks(withBarrier)).batches).toEqual([
      ['T001'],
      ['T002', 'T003'],
      ['T004'],
    ]);
  });

  it('解析 plan.parallel_streams 并校验与 tasks 并行图一致', () => {
    const plan = `## 复杂度评估

| 维度 | 评估 |
|---|---|
| 原子步骤数 (atomic_steps) | 5 |
| 并行流 (parallel_streams) | 3（契约后 3 个模块可并行） |
| 路由结论 (chosen_mode) | Lightweight |
| 路由依据 (routing_rationale) | 需要恢复 |
`;
    expect(parsePlanParallelStreams(plan)).toBe(3);
    expect(parsePlanParallelStreams('## 复杂度评估\n| 并行流 | 无 |')).toBeNull();

    const serialTasks = buildTaskDoc([
      '- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现模块甲 - 可运行',
      '- [ ] T002 [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块乙 - 可运行',
      '- [ ] T003 [DEPS:T002] [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块丙 - 可运行',
      '- [ ] T004 [DEPS:T003] [KIND:build] [SURFACE:backend] [src/task-4.ts] 实现模块丁 - 可运行',
    ]);
    expect(
      checkPlanTaskParallelAlignment({ planContent: plan, tasksContent: serialTasks }),
    ).toContain('tasks 与 plan 并行度不一致');
    const parallelTasks = buildTaskDoc([
      '- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:backend] [src/task-1.ts] 实现契约 - 可运行',
      '- [ ] T002 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-2.ts] 实现模块乙 - 可运行',
      '- [ ] T003 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-3.ts] 实现模块丙 - 可运行',
      '- [ ] T004 [P] [DEPS:T001] [KIND:build] [SURFACE:backend] [src/task-4.ts] 实现模块丁 - 可运行',
      '- [ ] T005 [DEPS:T002,T003,T004] [KIND:build] [SURFACE:backend] [src/task-5.ts] 集成收口 - 全部接入',
    ]);
    expect(
      checkPlanTaskParallelAlignment({ planContent: plan, tasksContent: parallelTasks }),
    ).toBeNull();

    const zeroPlan = plan.replace('parallel_streams) | 3', 'parallel_streams) | 0');
    expect(
      checkPlanTaskParallelAlignment({ planContent: zeroPlan, tasksContent: parallelTasks }),
    ).toContain('plan 声明 parallel_streams=0');
    const onePlan = plan.replace('parallel_streams) | 3', 'parallel_streams) | 1');
    expect(
      checkPlanTaskParallelAlignment({ planContent: onePlan, tasksContent: parallelTasks }),
    ).toContain('不得低报实际并行批次');
    const lowPlan = plan.replace('parallel_streams) | 3', 'parallel_streams) | 2');
    expect(
      checkPlanTaskParallelAlignment({ planContent: lowPlan, tasksContent: parallelTasks }),
    ).toContain('不得低报实际并行批次');

    const completeComplexityPlan = `## 复杂度评估

| 维度 | 评估 |
|---|---|
| 原子步骤数 (atomic_steps) | 3 |
| 并行流 (parallel_streams) | 2 |
| 需要持久化计划 (persistence_needed) | 是 |
| 需要独立运行时 (runtime_needed) | 否 |
| 执行器能力 (executor_capabilities) | 并发执行 |
| 路由结论 (chosen_mode) | Lightweight |
| 路由依据 (routing_rationale) | 需要恢复记录 |
`;
    expect(validatePlanOutput(completeComplexityPlan).failed).not.toContain('复杂度评估字段完整');
  });
});
