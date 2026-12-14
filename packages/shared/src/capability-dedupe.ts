/**
 * 能力目录去重 —— **唯一事实来源**。
 *
 * 背景：技能 / 指令的「身份」在持久化层是安装实例（`installed_skills` 的
 * `skill_id`，系统扫描技能更是直接用绝对目录路径派生），而它们在
 * **界面展示**与**提示词注入**里的语义身份是「名字」。两者的粒度不一致，
 * 于是同一个技能的两个副本会合法地变成两个不同技能：
 *
 * - 同一技能同时存在于多个扫描根（`~/.claude/skills` 与 `~/.agents/skills`）；
 * - 磁盘扫描技能与内置资源技能同名（如 `skill-creator`）；
 * - 默认播种技能与磁盘扫描技能同名（如 `agentdocs-orchestrator`）。
 *
 * 结果就是 `/` 触发的候选列表与系统提示词的能力目录里出现同名重复行。
 * 本模块把「要不要合并」的判定收口成一份实现，网关与前端都从这里引入，
 * 避免 `2026-11-02 渠道能力分组` 那类两端各写一份、随后漂移的问题。
 *
 * 去重依据（**判定标准**）：
 *   1. **分组键** = `kind` + `\u0000` + {@link normalizeCapabilityLabel}(label)。
 *      - `kind` 参与分组：`skill` / `tool` / `mcp` / `agent` / `command` 是
 *        不同实体，同名也不合并。
 *      - label 归一化：去首尾空白、转小写、把连续空白与下划线折叠成 `-`。
 *        这样 `Agentdocs Orchestrator` 与 `agentdocs-orchestrator` 视为同名。
 *   2. **组内胜者**：先比 `priorityOf`（小者优先），平手再比 `idOf`
 *      （字典序），仍平手则保留输入顺序里先出现的那个。
 *   3. **不参与键的字段**：`id`、`description`、`badgeLabel` 等一律不参与
 *      判定 —— `id` 只作为平手时的裁决依据，不作为分组依据。
 */

import type { CapabilitySource } from './index.js';

/** label 归一化：分组键的可读部分。必须与前端菜单过滤保持同一套归一化。 */
export function normalizeCapabilityLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

/**
 * 能力来源的保留优先级（**数值越小越优先**）。
 *
 * 语义依据：越靠前代表「用户意图越明确」，冲突时应当保留用户自己的那份，
 * 而不是被内置或参考目录覆盖。
 * - `custom`     用户自定义 Agent
 * - `configured` 用户配置的 MCP / 自定义项
 * - `installed`  用户安装（市场 / GitHub / 本地目录）与默认播种
 * - `runtime`    运行时工具
 * - `builtin`    产品内置
 * - `reference`  仅参考目录（不可调用）
 */
export const CAPABILITY_SOURCE_PRIORITY: Readonly<Record<CapabilitySource, number>> = {
  custom: 0,
  configured: 1,
  installed: 2,
  runtime: 3,
  builtin: 4,
  reference: 5,
};

/** 未登记来源的兜底优先级：排在所有已知来源之后，但不报错。 */
export const UNKNOWN_CAPABILITY_SOURCE_PRIORITY = 99;

/**
 * 查表取值 + 兜底。调用方（网关 / 前端）一律走这里，不要自己索引
 * {@link CAPABILITY_SOURCE_PRIORITY} —— 未来新增 `CapabilitySource` 而漏更新表时，
 * 直接索引会得到 `undefined`，参与相减变成 `NaN`，让「谁赢」退化成隐式的输入顺序。
 */
export function resolveCapabilitySourcePriority(source: string): number {
  const table: Readonly<Record<string, number>> = CAPABILITY_SOURCE_PRIORITY;
  return table[source] ?? UNKNOWN_CAPABILITY_SOURCE_PRIORITY;
}

export interface CapabilityDedupeOptions<T> {
  /**
   * 组内胜者裁决的第一关键字（小者优先）。缺省视为全部相同，
   * 即退化为「保留先出现的那个」。
   */
  readonly priorityOf?: (item: T) => number;
  /**
   * 组内胜者裁决的第二关键字（`localeCompare` 字典序小者优先）。
   * 网关传 `id`，让「显式安装」优先于「磁盘扫描」这类同来源冲突有确定结果。
   */
  readonly idOf?: (item: T) => string;
}

export interface CapabilityDedupeDroppedEntry<T> {
  readonly kept: T;
  readonly dropped: T;
}

export interface CapabilityDedupeResult<T> {
  /** 折叠后的集合，**相对顺序与输入一致**（只移除被折叠项，不重排）。 */
  readonly items: T[];
  /** 被折叠掉的条目及其胜者，供调用方记录日志 / 排查溯源。 */
  readonly dropped: ReadonlyArray<CapabilityDedupeDroppedEntry<T>>;
}

interface DedupeCandidate {
  readonly kind: string;
  readonly label: string;
}

/**
 * 按 `(kind, 归一化 label)` 折叠重复能力项。
 *
 * 纯函数，不读环境、不打日志；调用方负责决定观察方式。
 */
export function dedupeCapabilities<T extends DedupeCandidate>(
  items: readonly T[],
  options: CapabilityDedupeOptions<T> = {},
): CapabilityDedupeResult<T> {
  const { priorityOf, idOf } = options;
  const priority = (item: T): number => (priorityOf ? priorityOf(item) : 0);

  const groups = new Map<string, number[]>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) continue;
    const key = `${item.kind}\u0000${normalizeCapabilityLabel(item.label)}`;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(index);
    } else {
      groups.set(key, [index]);
    }
  }

  const droppedIndexes = new Set<number>();
  const dropped: CapabilityDedupeDroppedEntry<T>[] = [];

  for (const indexes of groups.values()) {
    if (indexes.length < 2) continue;

    const seedIndex = indexes[0];
    if (seedIndex === undefined) continue;

    let winnerIndex = seedIndex;
    for (let cursor = 1; cursor < indexes.length; cursor += 1) {
      const challengerIndex = indexes[cursor];
      if (challengerIndex === undefined) continue;

      const challenger = items[challengerIndex];
      const champion = items[winnerIndex];
      if (challenger === undefined || champion === undefined) continue;

      const priorityDelta = priority(challenger) - priority(champion);
      if (priorityDelta < 0) {
        winnerIndex = challengerIndex;
        continue;
      }
      if (priorityDelta > 0) continue;

      if (idOf) {
        const idDelta = idOf(challenger).localeCompare(idOf(champion));
        if (idDelta < 0) {
          winnerIndex = challengerIndex;
        }
      }
    }

    const winner = items[winnerIndex];
    if (winner === undefined) continue;

    for (const index of indexes) {
      if (index === winnerIndex) continue;
      const loser = items[index];
      if (loser === undefined) continue;
      droppedIndexes.add(index);
      dropped.push({ kept: winner, dropped: loser });
    }
  }

  const result: T[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (droppedIndexes.has(index)) continue;
    const item = items[index];
    if (item === undefined) continue;
    result.push(item);
  }

  return { items: result, dropped };
}

/** `dedupeCapabilities` 的便捷封装：只要折叠结果，不要 dropped 明细。 */
export function dedupeCapabilitiesByLabel<T extends DedupeCandidate>(
  items: readonly T[],
  options: CapabilityDedupeOptions<T> = {},
): T[] {
  return dedupeCapabilities(items, options).items;
}
