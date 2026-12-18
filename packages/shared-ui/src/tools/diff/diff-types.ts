/**
 * diff 展示层的共享类型。
 *
 * 拆到独立文件的原因：`UnifiedCodeDiff.tsx` 同时承担「解析」「布局」「渲染」三件事，
 * 已经接近单文件 1500 行上限。把纯数据结构单独落一个模块后，
 * 解析、折叠、统一视图编排、单元格渲染可以各自按职责演进，且都能被单测直接覆盖。
 */

/** diff 单元格的语义类型：新增 / 删除 / 上下文 / 占位（对侧在此处没有对应内容）。 */
export type DiffSideKind = 'added' | 'context' | 'empty' | 'removed';

/** 一行在某一侧的内容。`split` 布局下左右两侧各一个。 */
export interface DiffSide {
  kind: DiffSideKind;
  lineNumber?: number;
  text: string;
}

/**
 * 解析结果的一行。
 *
 * `left` / `right` 是「旧侧 / 新侧」的内容，`type === 'hunk'` 时表示分隔条
 * （`@@ … @@` 头或折叠占位行），两侧文本承载同一句话。
 */
export interface DiffRow {
  key: string;
  left: DiffSide;
  right: DiffSide;
  type: 'change' | 'hunk';
}

/**
 * 行内词级差异片段。
 *
 * `changed === true` 表示该片段是本次改写命中的部分——渲染层会给它更强的底色，
 * 让用户一眼看到「这一行到底改了哪几个词」，而不是把整行涂成红/绿。
 */
export interface InlineSegment {
  text: string;
  changed: boolean;
}

/**
 * 一个「变更块」＝一段连续的删除 + 新增。
 *
 * 这是展示层改造的核心：unified 视图不再逐行输出 `-` / `+`，
 * 而是先给出一句话摘要（删了几行、增了几行、落在第几行），再展开细节。
 */
export interface DiffChangeBlock {
  addedCount: number;
  /** 块内新增行的末行号（无新增行时退回删除行区间）。 */
  endLine?: number;
  id: string;
  removedCount: number;
  /** 块内新增行的首行号（无新增行时退回删除行区间）。 */
  startLine?: number;
}

/**
 * unified（上下单栏）视图的渲染行。
 *
 * 与 `DiffRow` 的区别：一行只承载一侧内容，且带上「属于哪个变更块」的信息。
 */
export interface UnifiedDisplayRow {
  /** 所属变更块 id；`context` / `hunk` 行为 undefined。 */
  blockId?: string;
  /** 该行是变更块首行时携带块汇总，渲染层据此插入块头。 */
  blockHead?: DiffChangeBlock;
  kind: DiffSideKind | 'hunk';
  key: string;
  leftLine?: number;
  rightLine?: number;
  /** 行内词级差异片段（仅被配对成功的删除行 / 新增行才有）。 */
  segments?: InlineSegment[];
  text: string;
}

/**
 * unified 行级评论入口。
 *
 * `lineNumber` / `side` 决定评论锚点：删除行记旧侧，新增与上下文行记新侧。
 * `count > 0` 时行尾按钮常显并显示评论数；否则只在行 hover / 聚焦时出现。
 */
export interface UnifiedRowLineComment {
  count: number;
  disabled?: boolean;
  lineNumber: number;
  onRequest: () => void;
  side: 'old' | 'new';
}

/**
 * 变更块头只在「**任一侧**行数达到该阈值」时显示。
 *
 * 为什么不是「两侧总和」：`1 删 1 增` 的总和正好是 2，会误撞上阈值，于是单行替换
 * 也会多出一条「变更 −1 +1 · 第 N 行」——而这两行内容就在下面，块头只是把同样的
 * 信息再说一遍。反过来，「2 行纯新增」却是有摘要价值的（读者需要先知道这一段
 * 新加了两行），总额则判不出来（2 = 2）。按单侧算两个方向都正确。
 */
export const CHANGE_BLOCK_HEADER_MIN_SIDE_ROWS = 2;

/**
 * 块头是否值得显示。
 *
 * 抽成纯函数而不是写在渲染分支里：这个判定决定「会不会多出一行摘要」，
 * 值得被单测直接盯住，而不是靠渲染整个组件去向接验证。
 */
export function shouldShowChangeBlockHeader(block: DiffChangeBlock): boolean {
  return Math.max(block.removedCount, block.addedCount) >= CHANGE_BLOCK_HEADER_MIN_SIDE_ROWS;
}
