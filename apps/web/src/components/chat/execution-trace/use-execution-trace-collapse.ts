/**
 * 执行过程段的折叠状态机。
 *
 * 四档语义（用户设置「折叠执行过程」）：
 *
 * | 档位 | 过程段 | 说明 |
 * | --- | --- | --- |
 * | `never-collapse` | 展开、不渲染折叠头 | 与「完全不折叠」对应 |
 * | `collapse-after-answer` | 回合进行中展开 → 回合结束折叠 | 默认档 |
 * | `collapse-always` | 始终折叠 | 「过程折叠」 |
 * | `minimal` | 始终折叠，展开体按「连续同类」再聚 | 「简洁」 |
 *
 * ## 「简洁」档为什么也要折叠头
 *
 * 它此前是「不渲染过程，只留必须可见项」。该语义有两个硬伤：用户看不出这一轮做了
 * 什么（只能从最终回答反推），且「纯工具轮」整条消失、只在 hover 时暴露复制按钮。
 * 现在改为 opencode compact 档的口径：**过程折成一行摘要、可展开**，展开体里再按
 * 「连续同类」聚成思考行 / 工具组 / 事件串（见 `groupProcessItemsIntoRuns`）。
 *
 * 与 `collapse-always` 的差别不在「折不折」，而在**展开后的形态**：本档按同类再聚，
 * 「过程折叠」档仍逐项平铺。
 *
 * ## 三条不可动的规则
 *
 * 1. **必须可见项优先于任何档位**：段内有等待审批 / 等待回答的工具（paused /
 *    pendingPermissionRequestId）、已结算提问、compaction 事件，或（非「简洁」档下）
 *    运行中 / 失败的工具时，段强制展开且折叠头置为不可交互 —— 用户点不到「批准」、
 *    看不出失败原因，是可用性缺陷而不是样式问题。等这些项结算完，段自动折回
 *    用户选定的档位。**「简洁」档例外**：普通运行中 / 失败项不算必须可见，
 *    由折叠头的「进行中」标签与红字「N 失败」呈现，避免每次工具执行都
 *    「运行中撑开 → 结算后折回一行」造成页面高度与滚动位置反复跳动。
 * 2. **手动操作优先于档位**：用户点开 / 收起过一次，就不再被自动状态覆盖
 *    （否则「回答完成后折叠」会在回合结束时把他刚点开的段又折回去）。
 * 3. **切换档位重置手动覆盖**：用户在设置里换了档，必须立刻看到新档的效果；
 *    残留的 `override` 会让第一次切换「看起来没生效」。
 *
 * ## 「回合结束」为什么不用 message.status
 *
 * 网关按**轮**持久化助手消息，中间轮在下一轮开始时就已经是 `completed`。按
 * 消息状态折叠会让 agent 跑 6 轮时，前 5 轮的过程块在用户眼前逐个收缩。
 * 完成判定必须由宿主按**请求 id** 给出（见 `turnActive`）。
 */

import type { ExecutionTraceDisplayMode } from '../../../stores/settings/display-preferences.js';
import { useCallback, useEffect, useState } from 'react';

/** 该档位在「没有用户手动覆盖」时的默认展开态。 */
export function resolveExecutionTraceExpanded(
  mode: ExecutionTraceDisplayMode,
  turnActive: boolean,
): boolean {
  switch (mode) {
    case 'never-collapse':
      return true;
    case 'collapse-after-answer':
      return turnActive;
    case 'collapse-always':
      return false;
    case 'minimal':
      // 「简洁」档与「过程折叠」同为始终收起：它的紧凑来自**展开体按同类再聚**
      // （思考聚一行、工具成组），而不是靠隐藏内容省空间。默认展开会让一条跑了
      // 十几次工具的回合重新铺满屏幕，与档位名相反。
      return false;
    default:
      return true;
  }
}

export interface UseExecutionTraceCollapseInput {
  mode: ExecutionTraceDisplayMode;
  /** 该段是否值得折叠（`items.length >= 2`）。 */
  collapsible: boolean;
  /** 该段所属回合是否仍在进行（宿主按请求 id 判定）。 */
  turnActive: boolean;
  /** 段内是否存在必须保持可见的过程项（运行中 / 待审批 / 失败 / compaction）。 */
  hasForcedVisible: boolean;
}

export interface ExecutionTraceCollapseState {
  /** 是否渲染折叠头（单项段与「完全不折叠」档不渲染）。 */
  showHeader: boolean;
  /** 折叠头是否可交互（存在必须可见项时置灰并说明原因）。 */
  interactive: boolean;
  /** 折叠头是否处于展开态。 */
  expanded: boolean;
  toggle: () => void;
}

export function useExecutionTraceCollapse({
  mode,
  collapsible,
  turnActive,
  hasForcedVisible,
}: UseExecutionTraceCollapseInput): ExecutionTraceCollapseState {
  /** `null` 表示「没有手动覆盖」，跟随档位的自动判定。 */
  const [override, setOverride] = useState<boolean | null>(null);

  // 换档必须重置手动覆盖，否则第一次切换看起来没生效。
  useEffect(() => {
    setOverride(null);
  }, [mode]);

  const autoExpanded = resolveExecutionTraceExpanded(mode, turnActive);
  // 必须可见项优先：即使「过程折叠」档也要展开，否则运行中的工具卡被藏起来。
  const expanded = hasForcedVisible ? true : (override ?? autoExpanded);

  /**
   * 折叠头的渲染判定只看两件事：**这段值不值得折**、**该档折不折**。
   *
   * 「简洁」档不再被排除在外 —— 它现在与其它档一样以一行摘要呈现过程，摘要基于
   * 全部 items 计算，与展开后看到的内容一致（此前该档只渲染强制可见项，头里的
   * 摘要与屏幕内容对不上，所以刻意不渲染头）。
   */
  const showHeader = collapsible && mode !== 'never-collapse';
  const interactive = showHeader && !hasForcedVisible;

  const toggle = useCallback(() => {
    setOverride(!expanded);
  }, [expanded]);

  return { showHeader, interactive, expanded, toggle };
}
