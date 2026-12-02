/**
 * 结论为 JSON 时用的「预览树」构造（纯函数、零 React）。
 *
 * ## 为什么不直接 `<pre>{JSON.stringify(value, null, 2)}</pre>`
 *
 * 因为那正是「看不到效果如何」的主要来源：一次 PTC 调用常常 `return` 一个
 * 几十上百字段的对象或数组，缩进后的 JSON 会把卡片撑成一面墙，而真正要紧的
 * 三五个字段就埋在里面。键名和值在同一个灰黑色里，扫不出结构。
 *
 * 这里把值转成一棵**有深度、有预算上限**的展示树，交给渲染层做键值着色与
 * 缩进。所有截断都在树上显式标出来（`omitted` / `truncated`）——静默丢弃会让
 * 用户以为看到的就是全部。
 *
 * ## 为什么先建树而不是在组件里递归
 *
 * 递归渲染 + 全局节点预算需要「跨兄弟节点共享的计数器」，在渲染期用一个可变对象
 * 传递它，会被 React 的并发渲染（中断 / 重放）累加错。改成**先算出不可变树**再渲染，
 * 预算只在一个同步的纯函数调用里消耗，天然安全，而且可以直接单测。
 */

/** 树节点。判别位 `kind` 覆盖 JSON 的全部值域。 */
export type JsonPreviewNode =
  | { kind: 'object'; entries: JsonPreviewEntry[]; omitted: number }
  | { kind: 'array'; items: JsonPreviewNode[]; omitted: number }
  | { kind: 'string'; value: string; truncated: boolean }
  | { kind: 'number'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }
  | { kind: 'omitted'; reason: 'depth' | 'budget' };

export interface JsonPreviewEntry {
  key: string;
  value: JsonPreviewNode;
}

export interface JsonPreviewOptions {
  /** 超过这个层数的容器只显示省略标记（不是 0 宽度，而是 `{…}`）。 */
  maxDepth: number;
  /** 每个容器最多展示多少个子项；其余计入 `omitted`。 */
  maxEntries: number;
  /** 单个字符串的展示上限；超出部分由渲染层提供「展开」。 */
  maxStringLength: number;
  /** 整棵树的节点预算：防止一个巨大的数组把渲染卡死。 */
  maxNodes: number;
}

/**
 * 默认档：够看清「这次返回了什么结构」，又不至于把卡片撑长。
 * 深度 4 覆盖 `{ files: [{ hunks: [{ header }] }] }` 这类常见嵌套。
 */
export const DEFAULT_JSON_PREVIEW_OPTIONS: JsonPreviewOptions = {
  maxDepth: 4,
  maxEntries: 30,
  maxStringLength: 240,
  maxNodes: 1200,
};

/**
 * 展开档：用户主动点了「展开全部」才用。
 * 预算放宽到 6000 个节点 —— 再大就不是「读结论」而是「导数据」了，
 * 那种场景应该去看「完整输出」或直接下载，不该由聊天卡片承担。
 */
export const EXPANDED_JSON_PREVIEW_OPTIONS: JsonPreviewOptions = {
  maxDepth: 10,
  maxEntries: 500,
  maxStringLength: 4000,
  maxNodes: 6000,
};

interface Budget {
  remaining: number;
}

function buildNode(
  value: unknown,
  depth: number,
  options: JsonPreviewOptions,
  budget: Budget,
): JsonPreviewNode {
  if (budget.remaining <= 0) return { kind: 'omitted', reason: 'budget' };
  budget.remaining -= 1;

  if (value === null) return { kind: 'null' };
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  if (typeof value === 'number') {
    return { kind: 'number', value: Number.isFinite(value) ? String(value) : 'null' };
  }
  if (typeof value === 'string') {
    // `value` 保留**完整原文**，`truncated` 只表示「超过展示上限」。
    // 截断发生在渲染层（由用户点「展开」解除），不在这里丢字符——否则点开也拿不回来。
    return { kind: 'string', value, truncated: value.length > options.maxStringLength };
  }
  // 函数 / symbol / bigint：JSON.stringify 会丢，这里也如实标成省略而不是伪造值。
  if (typeof value !== 'object') return { kind: 'omitted', reason: 'depth' };

  if (depth >= options.maxDepth) return { kind: 'omitted', reason: 'depth' };

  if (Array.isArray(value)) {
    const limit = Math.min(value.length, options.maxEntries);
    const items: JsonPreviewNode[] = [];
    for (let index = 0; index < limit; index += 1) {
      items.push(buildNode(value[index], depth + 1, options, budget));
    }
    return { kind: 'array', items, omitted: value.length - limit };
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const limit = Math.min(entries.length, options.maxEntries);
  const built: JsonPreviewEntry[] = [];
  for (let index = 0; index < limit; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    built.push({ key: entry[0], value: buildNode(entry[1], depth + 1, options, budget) });
  }
  return { kind: 'object', entries: built, omitted: entries.length - limit };
}

/** 把任意 JSON 值转成展示树。永不抛错。 */
export function buildJsonPreview(
  value: unknown,
  options: JsonPreviewOptions = DEFAULT_JSON_PREVIEW_OPTIONS,
): JsonPreviewNode {
  return buildNode(value, 0, options, { remaining: options.maxNodes });
}

/**
 * 展示树的「是否还有更多内容」判定。
 *
 * 用于决定要不要显示「展开全部」入口：整棵树都被预算/深度截断时给入口才有意义，
 * 否则点了什么都不会变（用户会以为按钮坏了）。
 */
export function hasMoreJsonPreview(node: JsonPreviewNode): boolean {
  switch (node.kind) {
    case 'omitted':
      return true;
    case 'array':
      return node.omitted > 0 || node.items.some(hasMoreJsonPreview);
    case 'object':
      return node.omitted > 0 || node.entries.some((entry) => hasMoreJsonPreview(entry.value));
    case 'string':
      return node.truncated;
    default:
      return false;
  }
}
