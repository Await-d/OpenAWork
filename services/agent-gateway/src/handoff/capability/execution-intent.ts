/**
 * 执行型需求的意图识别与改写漂移校验（纯函数）。
 *
 * 放在 capability 层以便 reception-router、reception-orchestrator 与 PM1 规划门禁共用，
 * 避免同一规则在多处漂移。
 */

const DIRECT_EXECUTION_QUESTION_PATTERN =
  /[?？]|为什么|为何|怎么|如何|是否|能不能|可不可以|\bhow\b|\bwhy\b/i;
const DIRECT_EXECUTION_DEV_PATTERN =
  /(讨论|方案|设计|分析|排查|脚本|重构|优化|修复|编写|开发|新增|添加|改造|升级|补全|补齐|补充|文档|说明|实现.*(功能|接口|页面|模块))/i;
const DIRECT_EXECUTION_OPERATION_PATTERNS: readonly RegExp[] = [
  /\b(?:docker|docker-compose|compose)\b.*\b(?:up|build|start|stop|restart|down|deploy|run)\b/i,
  /^(?:docker\s+compose|docker-compose|systemctl|kubectl|make\s+(?:deploy|build|start|stop|restart))\b/i,
  /(?:本地|本机|docker|容器|compose).{0,12}(?:部署|启动|运行|重启|拉起|起服务|跑一下|起一下)/i,
  /(?:部署|启动|运行|重启|拉起|起服务|跑一下|起一下).{0,12}(?:本地|本机|docker|容器|compose)/i,
  /^(?:请|帮我|帮忙)?(?:部署|启动|运行|重启|重新部署|重新启动)(?:一下)?(?:这个|当前|本地|本机)?(?:项目|服务|应用|站点|容器)?$/i,
  /(?:把|将)?(?:这个|当前|本地|本机)?(?:容器|服务|应用|项目|站点|镜像).{0,6}(?:起|跑|启动|重启|拉起)(?:一下|起来|来|吧)?\s*$/i,
  /(?:重新|再)(?:起|跑|启动|重启|部署|构建)(?:一下|一次)?(?:服务|容器|项目|镜像|应用|部署|站点)/i,
];

/**
 * 是否为「直接执行型操作」需求（本地部署 / 启动 / 重启 / compose up 等）。
 *
 * 命中后 PM1 走轻量直达路径：用确定性模板生成合规的 spec/plan/tasks，
 * 跳过三段 LLM 规划，直接交给 PM2 → executor 执行。
 *
 * 规则刻意保守：排除提问 / 讨论 / 研发改造类需求，避免把
 * 「为什么没部署」「实现部署脚本」误判成执行命令。
 */
export function isDirectExecutionOperationIntent(userIntent: string): boolean {
  const trimmed = userIntent.trim();
  if (trimmed.length === 0) return false;
  if (DIRECT_EXECUTION_QUESTION_PATTERN.test(trimmed)) return false;
  if (DIRECT_EXECUTION_DEV_PATTERN.test(trimmed)) return false;
  return DIRECT_EXECUTION_OPERATION_PATTERNS.some((pattern) => pattern.test(trimmed));
}

const REWRITE_DRIFT_PATTERNS: readonly RegExp[] = [
  /续接.{0,8}(?:已有|历史)?任务线/,
  /已有任务线/,
  /证据矩阵|ac-evidence-matrix/i,
  /门禁脚本|deploy-gate/i,
  /取证/,
  /验收归档|归档.{0,4}(?:证据|验收)|证据.{0,4}归档|验收矩阵/,
  /补全?.{0,4}(?:文档|证据|验收)/,
];

export const EXECUTION_ACTION_PATTERN =
  /(部署|启动|运行|构建|重启|拉起|起服务|\b(?:up|build|start|restart|deploy|down|run)\b)/i;

/**
 * 意图改写是否偏离用户原始目标。
 *
 * 仅做保守的确定性校验，命中任意一条即判定漂移：
 *   1. 用户原始意图是直接执行型操作，但改写结果丢失了执行动作词；
 *   2. 改写结果引入历史任务线 / 证据归档类词，而用户原始意图并未提及。
 */
export function isIntentRewriteDriftedFromSource(
  sourceIntent: string,
  rewrittenIntent: string,
): boolean {
  const source = sourceIntent.trim();
  const rewritten = rewrittenIntent.trim();
  if (source.length === 0 || rewritten.length === 0) return false;
  if (isDirectExecutionOperationIntent(source) && !EXECUTION_ACTION_PATTERN.test(rewritten)) {
    return true;
  }
  const sourceMentionsDrift = REWRITE_DRIFT_PATTERNS.some((pattern) => pattern.test(source));
  if (!sourceMentionsDrift) {
    return REWRITE_DRIFT_PATTERNS.some((pattern) => pattern.test(rewritten));
  }
  return false;
}

/**
 * 是否走执行型轻量直达路径。
 *
 * 原始意图命中直接执行操作时直接命中；否则当原始意图不是提问 / 研发改造，
 * 且改写结果明确收敛为单一直接执行操作时也命中（覆盖「部署到测试环境」等
 * 正则未覆盖但语义明确的操作型表达）。
 */
export function shouldUseExecutionFastPath(sourceIntent: string, rewrittenIntent: string): boolean {
  if (isDirectExecutionOperationIntent(sourceIntent)) return true;
  const source = sourceIntent.trim();
  if (source.length === 0) return false;
  if (DIRECT_EXECUTION_QUESTION_PATTERN.test(source)) return false;
  if (DIRECT_EXECUTION_DEV_PATTERN.test(source)) return false;
  return isDirectExecutionOperationIntent(rewrittenIntent);
}
