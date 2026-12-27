/**
 * team-init-runner · 初始化步骤执行的对外入口
 *
 * 具体职责已拆分为同目录模块：
 *   - team-init-evidence.ts       项目证据采集与精简证据复用
 *   - team-init-llm.ts            辅助 LLM 调用与 JSON 解析
 *   - team-init-step-helpers.ts   目标规范化 / 前序结果读取 / 产物提议同步
 *   - team-init-project-steps.ts  read / extract / understand / scaffold 步骤执行体
 *   - team-init-tool-binding.ts   bind-tools-per-layer 步骤执行体
 *   - team-init-step-runner.ts    单步执行入口（in-flight 守卫 + session 锁 + 合并写回）
 *   - team-init-batch.ts          批量 DAG 执行与有限并发调度
 *
 * 本模块保留原有对外导出名（runTeamInitStep / runTeamInitSteps / 相关类型与
 * ProjectEvidence），路由、autorun 与测试继续从 './team-init-runner.js' 引用即可。
 */

export { runTeamInitStep, type RunTeamInitStepResult } from './team-init-step-runner.js';
export {
  runTeamInitSteps,
  type RunTeamInitStepsInput,
  type RunTeamInitStepsResult,
  type TeamInitStepRunOutcome,
} from './team-init-batch.js';
export type { ProjectEvidence } from './team-init-evidence.js';
