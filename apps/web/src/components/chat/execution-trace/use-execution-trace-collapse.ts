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
 * | `minimal` | 不渲染（只留必须可见项） | 「简洁」 |
 *
 * ## 三条不可动的规则
 *
 * 1. **必须可见项优先于任何档位**：段内有运行中 / 等待审批 / 失败的工具，或
 *    compaction 事件时，段强制展开且折叠头置为不可交互 —— 用户点不到「批准」、
 *    看不出失败原因，是可用性缺陷而不是样式问题。等这些项结算完，段自动折回
 *    用户选定的档位。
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
      // 「简洁」档不可见时由调用方直接不渲染；可见时（只剩必须可见项）
      // 必须展开，否则那些项又一次被藏起来。
      return true;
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
  /** 是否渲染该段（「简洁」档下只有存在必须可见项时才为 true）。 */
  visible: boolean;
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

  const visible = mode !== 'minimal' || hasForcedVisible;
  /**
   * 「简洁」档**不渲染折叠头**。
   *
   * 它已经在「不显示过程」的语义里，而 `ExecutionTraceSection` 在该档只保留
   * 强制可见项 —— 若同时渲染折叠头，头里的摘要是基于**全部** items 算的
   * （「运行了 5 次命令」），屏幕上却只有 1 张待审批卡；且 `hasForcedVisible`
   * 会把 `interactive` 置 false，用户看到一条点不开、又对不上内容的摘要。
   */
  const showHeader = collapsible && mode !== 'never-collapse' && mode !== 'minimal';
  const interactive = showHeader && !hasForcedVisible;

  const toggle = useCallback(() => {
    setOverride(!expanded);
  }, [expanded]);

  return { visible, showHeader, interactive, expanded, toggle };
}
