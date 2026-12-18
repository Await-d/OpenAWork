/**
 * 执行过程段的活动计数 —— 「+ 38 命令 · 62 编辑 · 40 思考」紧凑统计行。
 *
 * ## 与 `summarizeExecutionSegment` 的分工
 *
 * 文字摘要（`思考 12.3s · 运行了 5 次命令 · 读取了 3 个文件`）信息密度高，但
 * agent 长回合里桶多文案长，一行塞不下就被省略号截断。紧凑统计行借鉴终端 UI
 * 的计数风格：只按**大类**报数，全部桶压成 2–4 个数字，小屏也不会截断。
 *
 * 分类词表与文案格式化在 `@openAwork/shared` 的 `activity-counts`（移动端共用
 * 同一份）——本模块只负责把 web 的 `ExecutionProcessItem[]` 喂给共享判定。
 *
 * ## 只读契约
 *
 * 纯函数，只读入参、不修改任何对象；与 `summarizeExecutionSegment` 同层，
 * 结果仅用于渲染。
 */

import {
  classifyActivityCategory,
  formatActivityStatsText,
  type ActivityCounts,
} from '@openAwork/shared';
import { resolveGroupKey } from '../tool-call/shared/group-consecutive-tools.js';
import type { ExecutionProcessItem } from './group-execution-segments.js';

export { formatActivityStatsText };
export type { ActivityCounts };

/**
 * 统计段内各活动大类的调用数。
 *
 * 工具组的计数走组内 `calls`（与 `summarizeExecutionSegment` 相同口径——摘要行
 * 的计数必须与展开后看到的卡片数一致）；`tool-single` 走 `resolveGroupKey`
 * （分组层只在「≥2 连续同桶」时才产出组，落单的调用要单独归类）。
 */
export function summarizeActivityCounts(items: readonly ExecutionProcessItem[]): ActivityCounts {
  const counts: ActivityCounts = { commands: 0, edits: 0, thoughts: 0, others: 0, totalTools: 0 };

  for (const item of items) {
    if (item.type === 'reasoning') {
      counts.thoughts += 1;
      continue;
    }
    if (item.type === 'tool-single') {
      counts[
        classifyActivityCategory(
          item.part.toolName,
          resolveGroupKey(item.part.toolName, item.part.kind),
        )
      ] += 1;
      counts.totalTools += 1;
      continue;
    }
    if (item.type === 'tool-group') {
      const toolName = item.calls[0]?.toolName ?? item.groupKey;
      for (const call of item.calls) {
        counts[classifyActivityCategory(toolName, item.groupKey)] += 1;
        counts.totalTools += 1;
        void call;
      }
    }
  }

  return counts;
}
