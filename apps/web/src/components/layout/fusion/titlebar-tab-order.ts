/**
 * 顶部标签栏的**渲染顺序**派生。
 *
 * 三条不可动的语义（改之前先读一遍）：
 *
 * 1. **只派生渲染顺序，不改 `tabs` 数组**。`tabs` 同时承载「打开顺序」「用户拖拽
 *    结果」与持久化顺序，`reorderTabs(from, to)` 的下标语义直接绑定在它上面。
 *    在这里改数组会让拖拽索引错位，也会把自动排序结果写回持久化。
 * 2. **置顶工作区整组前置**：命中 `pinnedWorkspaces` 的 tab 排在最前，分区顺序 =
 *    置顶列表顺序（用户点选的先后即优先级）。未绑定工作区（草稿 / 无工作区会话）
 *    不参与置顶——它不是一个可置顶的工作区。
 * 3. **排序必须稳定**：同分区、同活跃时刻的 tab 保持原有相对顺序。列表会随会话
 *    更新频繁重算，任何不稳定排序都会让标签在用户眼皮底下互相换位。
 *
 * 排序模式只决定**分区内**顺序：
 * - `manual`：保持 `tabs` 原顺序（等价于只做置顶分区）；
 * - `recency`：按会话 `updated_at` 降序，活跃的排前面。
 */

import { parseServerTimestamp } from '@openAwork/shared';
import type { SessionTab, TitlebarTabSortMode } from '../../../stores/ui/ui-state-types.js';

/** 排序结果的一项：`originalIndex` 是 `tabs` 里的原始下标，拖拽必须用它。 */
export interface TitlebarTabOrderEntry {
  readonly tab: SessionTab;
  readonly originalIndex: number;
  /** 工作区键（`getWorkspaceGroupKey` 口径）；`null` = 未绑定工作区，不参与置顶。 */
  readonly workspaceKey: string | null;
}

export interface OrderTitlebarTabsParams {
  readonly tabs: readonly SessionTab[];
  readonly sortMode: TitlebarTabSortMode;
  /** 置顶工作区键列表，顺序即优先级。 */
  readonly pinnedWorkspaces: readonly string[];
  /**
   * 解析 tab 的工作区键。会话 tab 的 SSH 绑定只能从会话数据反查
   * （`SessionTab` 本身只带 `workspacePath`），因此由调用方注入。
   * 返回 `null` 表示「未绑定工作区」。
   */
  readonly resolveWorkspaceKey: (tab: SessionTab) => string | null;
  /**
   * 会话最近活跃时间（服务端 `updated_at` 原文）。取不到时返回 `null`/`undefined`，
   * 该 tab 在同分区内沉底（视为最旧），而不是被丢弃或随机插队。
   */
  readonly resolveSessionUpdatedAt: (sessionId: string) => string | null | undefined;
  /**
   * 会话是否正在跑（`state_status === 'running'`）。
   *
   * 为什么必须单独一档：`updated_at` 只在「状态写入 / 元数据写入 / 标题生成」时
   * 推进，而一轮里可能长时间没有这些写入（长命令、等首 token、长文本流式输出）。
   * 于是**正在跑的会话会被一个刚聊过的空闲会话顶到后面** —— 与「最近活跃优先」
   * 直接矛盾，用户看到的是「标签栏里看不见正在跑的那个」。
   *
   * 缺省视为「全部空闲」：不传就退化成旧行为，不静默改变其它调用方。
   */
  readonly resolveSessionRunning?: (sessionId: string) => boolean;
}

/** 无法解析的活跃时刻统一视为最旧，保证它们稳定沉到分区末尾。 */
const UNKNOWN_RECENCY_MS = Number.NEGATIVE_INFINITY;

function toRecencyMs(value: string | null | undefined): number {
  if (!value) {
    return UNKNOWN_RECENCY_MS;
  }
  // 必须走 parseServerTimestamp：网关投影是秒级、本地新建会话是毫秒级 ISO，
  // 直接比字符串会因标点权重把同秒内的先后判反（与侧栏排序同源问题）。
  return parseServerTimestamp(value) ?? UNKNOWN_RECENCY_MS;
}

export function orderTitlebarTabs({
  tabs,
  sortMode,
  pinnedWorkspaces,
  resolveWorkspaceKey,
  resolveSessionUpdatedAt,
  resolveSessionRunning,
}: OrderTitlebarTabsParams): TitlebarTabOrderEntry[] {
  const pinRank = new Map<string, number>();
  pinnedWorkspaces.forEach((key, index) => {
    if (!pinRank.has(key)) {
      pinRank.set(key, index);
    }
  });

  const entries: TitlebarTabOrderEntry[] = tabs.map((tab, originalIndex) => ({
    tab,
    originalIndex,
    workspaceKey: resolveWorkspaceKey(tab),
  }));

  // 草稿标签没有会话可跑，不参与运行态优先级。
  const isRunningEntry = (entry: TitlebarTabOrderEntry): boolean =>
    entry.tab.type === 'session' &&
    typeof entry.tab.sessionId === 'string' &&
    resolveSessionRunning?.(entry.tab.sessionId) === true;

  // 稳定排序：`Array.prototype.sort` 在 ES2019 起保证稳定，但这里仍显式用
  // `originalIndex` 做兜底比较——排序结果会被拖拽逻辑当作视觉顺序使用，
  // 任何引擎差异都会变成「拖一下跳两格」。
  return [...entries].sort((left, right) => {
    const leftRank = left.workspaceKey === null ? undefined : pinRank.get(left.workspaceKey);
    const rightRank = right.workspaceKey === null ? undefined : pinRank.get(right.workspaceKey);
    const leftPin = leftRank ?? Number.POSITIVE_INFINITY;
    const rightPin = rightRank ?? Number.POSITIVE_INFINITY;
    if (leftPin !== rightPin) {
      return leftPin - rightPin;
    }

    if (sortMode === 'recency') {
      // 运行中优先：先于时间戳比较，否则长回合里的会话会排到空闲会话后面。
      // 只在 recency 生效 —— manual 是用户自己拖出来的顺序 + 持久化顺序，
      // 在那里插队会让「拖一下就跳两格」。
      const leftRunning = isRunningEntry(left);
      const rightRunning = isRunningEntry(right);
      if (leftRunning !== rightRunning) {
        return leftRunning ? -1 : 1;
      }

      const leftMs = toRecencyMs(
        left.tab.type === 'session' && left.tab.sessionId
          ? resolveSessionUpdatedAt(left.tab.sessionId)
          : null,
      );
      const rightMs = toRecencyMs(
        right.tab.type === 'session' && right.tab.sessionId
          ? resolveSessionUpdatedAt(right.tab.sessionId)
          : null,
      );
      if (leftMs !== rightMs) {
        // 大的在前（最近活跃优先）；两侧同为 UNKNOWN 时落到下面的原序兜底。
        return rightMs > leftMs ? 1 : -1;
      }
    }

    return left.originalIndex - right.originalIndex;
  });
}
