/**
 * 规划产物级「目标守恒」门禁（纯函数）。
 *
 * 意图改写阶段已有关键词漂移校验，但仍可能被模型换一种说法绕过：
 * 例如用户要求「部署到测试环境」，规划出的任务却全是补文档 / 补证据 / 核对配置。
 * 这里在 PM1 产出任务清单后做一道确定性兜底：若用户原始意图是直接执行操作，
 * 任务清单中必须至少有一个直接执行该动作、且不是纯文档/取证/评审类任务。
 */

import { parseAllTasks } from './dispatch-package.js';
import { EXECUTION_ACTION_PATTERN, isDirectExecutionOperationIntent } from './execution-intent.js';

const DOC_OR_EVIDENCE_TITLE_PATTERN =
  /(文档|说明|证据|取证|归档|验收矩阵|门禁|脚本|核对|梳理|整理|评审|README)/i;
const NON_EXECUTING_TITLE_PREFIX =
  /^(?:核对|检查|盘点|梳理|整理|更新|编写|补全|补齐|补充|撰写|记录|汇总|归档|验证|确认|评估)/;
const NON_EXECUTING_KINDS = new Set(['docs', 'review']);

export interface GoalConservationResult {
  ok: boolean;
  reason?: string;
}

export function validateExecutionGoalConservation(input: {
  sourceIntent: string;
  tasksContent: string;
}): GoalConservationResult {
  if (!isDirectExecutionOperationIntent(input.sourceIntent)) {
    return { ok: true };
  }
  const tasks = parseAllTasks(input.tasksContent);
  if (tasks.length === 0) {
    return {
      ok: false,
      reason: '任务清单为空，缺少直接执行用户请求的操作任务',
    };
  }
  const directExecutionTasks = tasks.filter((task) => {
    const kind = task.explicitProfile?.kind;
    if (kind && NON_EXECUTING_KINDS.has(kind)) return false;
    const title = task.title.trim();
    if (DOC_OR_EVIDENCE_TITLE_PATTERN.test(title)) return false;
    const titleBody = title.replace(/^\[[^\]]+\]\s*/, '').trim();
    if (NON_EXECUTING_TITLE_PREFIX.test(titleBody)) return false;
    return EXECUTION_ACTION_PATTERN.test(title);
  });
  if (directExecutionTasks.length === 0) {
    const summary = input.sourceIntent.replace(/\s+/g, ' ').trim().slice(0, 80);
    return {
      ok: false,
      reason: `任务清单只有文档/取证/核对类任务，缺少直接执行「${summary}」的任务`,
    };
  }
  return { ok: true };
}
