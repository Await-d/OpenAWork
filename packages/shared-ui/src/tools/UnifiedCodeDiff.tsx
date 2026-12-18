import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { common, createLowlight } from 'lowlight';
import type { Root, RootContent } from 'hast';
import { tokens } from '../tokens.js';
import { shouldShowChangeBlockHeader } from './diff/diff-types.js';
import type { DiffChangeBlock, UnifiedRowLineComment } from './diff/diff-types.js';
import { ChangeBlockHeader, DiffSideCell, UnifiedRowCell } from './diff/diff-row-cells.js';
import { collapseSnapshotRows } from './diff/collapse-rows.js';
import { parseSnapshotDiffRows, parseUnifiedDiffRows } from './diff/parse-diff.js';
import {
  computeHunkLabels,
  computeRowInlineSegments,
  findFirstChangedRowIndex,
  toUnifiedDisplayRows,
} from './diff/unified-rows.js';
import './UnifiedCodeDiff.css';

/*
 * 展示编排、解析、折叠、单元格渲染已按职责拆到 `./diff/*`。这里保持同名再导出，
 * 既有消费方（含单测）继续从 `./UnifiedCodeDiff.js` 导入即可，无需改动。
 */
export { parseSnapshotDiffRows, parseUnifiedDiffRows };
export { collapseSnapshotRows };
export { computeHunkLabels, findFirstChangedRowIndex, toUnifiedDisplayRows };
export { computeInlineDiff, tokenizeInline } from './diff/inline-diff.js';
export type {
  DiffChangeBlock,
  DiffRow,
  DiffSide,
  DiffSideKind,
  InlineSegment,
  UnifiedDisplayRow,
} from './diff/diff-types.js';

const lowlight = createLowlight(common);

/**
 * 高亮预算：超过就退回纯文本（避免大 diff 阻塞渲染）。
 * 高亮只影响观感，超限时 diff 仍然完整可见。
 */
const MAX_HIGHLIGHT_CHARS = 80_000;

/** 单次渲染的 diff 行数上限：超出部分由「展开全部」放开（轻量替代虚拟化）。 */
const MAX_RENDERED_DIFF_ROWS = 600;

/** 跳到变更块时，块首行与视口顶部留出的空隙（让上一行上下文可见）。 */
const CHANGE_NAVIGATION_TOP_OFFSET = 8;

/** 跳转失败时的重试上限：`requestAnimationFrame` 每帧一次，约 0.5s 后放弃。 */
const CHANGE_NAVIGATION_MAX_ATTEMPTS = 30;

/** 无变更块时的稳定引用，避免每次渲染换新数组让上报 effect 空转。 */
const EMPTY_CHANGE_BLOCKS: readonly DiffChangeBlock[] = [];

/** 单个高亮片段（`className` 为空表示普通文本）。 */
export interface DiffToken {
  className?: string;
  text: string;
}

const EXTENSION_LANGUAGES: Record<string, string> = {
  bash: 'bash',
  c: 'c',
  cc: 'cpp',
  cjs: 'javascript',
  cpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  cts: 'typescript',
  h: 'c',
  hpp: 'cpp',
  hs: 'haskell',
  htm: 'xml',
  html: 'xml',
  ini: 'ini',
  java: 'java',
  js: 'javascript',
  json: 'json',
  jsx: 'javascript',
  kt: 'kotlin',
  less: 'less',
  lua: 'lua',
  md: 'markdown',
  mjs: 'javascript',
  mts: 'typescript',
  php: 'php',
  py: 'python',
  r: 'r',
  rb: 'ruby',
  rs: 'rust',
  scss: 'scss',
  sh: 'bash',
  sql: 'sql',
  svg: 'xml',
  swift: 'swift',
  toml: 'ini',
  ts: 'typescript',
  tsx: 'typescript',
  vue: 'xml',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  zsh: 'bash',
};

/** 从文件路径猜高亮语言；猜不到返回 undefined（按纯文本渲染）。 */
export function detectLanguage(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  const normalized = filePath.toLowerCase().replaceAll('\\', '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot < 0) return undefined;
  return EXTENSION_LANGUAGES[base.slice(dot + 1)];
}

/** 把 hast 文本按行拆分，同时继承祖先的 `hljs-*` 类名。 */
function appendHighlightText(
  text: string,
  classNames: readonly string[],
  lines: DiffToken[][],
): void {
  const className = classNames.join(' ');
  const parts = text.split('\n');
  parts.forEach((part, index) => {
    if (index > 0) lines.push([]);
    if (part.length === 0) return;
    const line = lines[lines.length - 1];
    if (!line) return;
    const previous = line[line.length - 1];
    if (previous && previous.className === className) {
      previous.text += part;
      return;
    }
    line.push(className ? { className, text: part } : { text: part });
  });
}

/**
 * 用 highlight.js（经 lowlight 的 hast 树）把整段代码转成「按行的 token 列表」。
 * 多行结构（块注释 / 模板字符串）由整段高亮保证，行归属靠换行拆分。
 */
export function highlightCodeLines(
  code: string,
  language: string | undefined,
): DiffToken[][] | undefined {
  if (!language || code.length === 0 || code.length > MAX_HIGHLIGHT_CHARS) return undefined;
  let tree: Root;
  try {
    tree = lowlight.highlight(language, code);
  } catch {
    return undefined;
  }

  const lines: DiffToken[][] = [[]];
  const visit = (nodes: readonly RootContent[], classNames: readonly string[]): void => {
    for (const node of nodes) {
      if (node.type === 'text') {
        appendHighlightText(String(node.value), classNames, lines);
        continue;
      }
      if (node.type === 'element') {
        const classes = node.properties?.['className'];
        const next =
          Array.isArray(classes) && classes.length > 0
            ? [...classNames, ...classes.map(String)]
            : classNames;
        visit(node.children, next);
      }
    }
  };
  visit(tree.children, []);
  return lines;
}

export interface UnifiedCodeDiffSummary {
  added: number;
  removed: number;
}

/**
 * 变更块导航。
 *
 * 只在 unified 布局可用：split 布局消费的是未编排的解析结果（`DiffRow[]`），
 * 没有「变更块」这一层结构——与块级回滚「仅 unified」是同一个约束。
 * 调用方需要在 split 下自行把导航按钮置灰并说明原因，组件不做这个判断。
 */
export interface UnifiedCodeDiffChangeNavigation {
  /**
   * 外部请求跳到第 `index` 个变更块（0 基）。
   *
   * 用 `nonce` 触发而不是只比 `index`：用户想「回到当前这一块的顶部」时会再点一次
   * 同一个方向按钮，只比 index 会被 React 判成「值没变」直接丢弃。
   */
  readonly jumpRequest?: { readonly index: number; readonly nonce: number } | null;
  /** 视口顶部所在变更块的索引变化（0 基）。 */
  readonly onActiveIndexChange?: (index: number) => void;
  /** 变更块总数变化（无变更块时为 0）。 */
  readonly onBlockCountChange?: (count: number) => void;
}

export interface UnifiedCodeDiffLineCommentTarget {
  side: 'old' | 'new';
  lineNumber: number;
  /** 被评论行的原始文本（不含行号 / ± 标记），用于生成锚点哈希。 */
  text: string;
}

/**
 * 行级评论入口。
 *
 * 只在 unified 布局生效：split 布局消费的是 `DiffRow[]`，一行会同时承载旧侧与
 * 新侧两个位置，「这一行是哪一侧」没有唯一答案。调用方在 split 下不传即可。
 */
export interface UnifiedCodeDiffLineComments {
  /** 按 `${side}:${lineNumber}` 聚合的评论数；没有评论的行不出现。 */
  counts: Readonly<Record<string, number>>;
  disabled?: boolean;
  onRequestComment: (target: UnifiedCodeDiffLineCommentTarget) => void;
}

export interface UnifiedCodeDiffProps {
  afterText?: string;
  beforeText?: string;
  /** 传入后启用「上一处 / 下一处变更」所需的块序列与跳转能力。 */
  changeNavigation?: UnifiedCodeDiffChangeNavigation;
  chrome?: 'default' | 'minimal';
  diffText?: string;
  filePath?: string;
  /** 隐藏内部头部（文件路径 + `+N / -M`）——由调用方渲染文件头时使用。 */
  hideHeader?: boolean;
  /** 行级评论入口；只在 unified 布局生效。 */
  lineComments?: UnifiedCodeDiffLineComments;
  /**
   * 滚动区高度上限。`'fill'` 表示撑满父容器可用高度（父容器需为 flex/grid 子项且 `min-height: 0`），
   * 用于「面板左右分栏」这类希望 diff 吃满剩余空间的场景——否则短 diff 下方会留大片空白。
   */
  maxHeight?: number | 'fill';
  revealFirstChange?: boolean;
  /**
   * 每个变更块的操作槽（例如审查面板的「回滚此块」）。
   *
   * 传入后**所有**变更块都会渲染块头：块头是唯一能挂住「整块」粒度的位置，
   * 而默认只有变更行数达到阈值才渲染它——不放开这个条件，小改动（1 删 1 增）
   * 就没有任何可操作入口，用户会以为「有的块能回滚、有的不能」。
   * 仅 `unified` 布局生效：split 布局的解析结果不带块信息。
   */
  renderChangeBlockAction?: (block: DiffChangeBlock) => ReactNode;
  /**
   * 布局模式。
   * - `unified`：上下单栏（默认，窄屏友好）
   * - `split`：左右双栏
   * - `auto`：按容器宽度自动选择——足够宽用左右双栏，窄屏退回上下单栏
   */
  viewMode?: 'auto' | 'split' | 'unified';
}

/**
 * `viewMode="auto"` 切到左右双栏所需的最小容器宽度。
 *
 * 每侧 260px（行号 44 + 标记 18 + 文本约 178px ≈ 24 个等宽字符）是并排阅读的下限：
 * 再窄长行被裁切后只剩十几个字符，「并排对照」反而比上下单栏更难核对。
 *
 * 这个值同时是「面板拖到多宽才能用左右对比」的判据（审查面板浮条直接引用它），
 * 所以它必须是**导出**常量——两侧各写一份必然漂移，而漂移的现场就是
 * 「按钮说可用、点了却挤出横向滚动条」。
 */
export const SPLIT_MIN_CONTAINER_WIDTH = 520;

export function summarizeUnifiedDiff(diffText: string): UnifiedCodeDiffSummary {
  return diffText.split(/\r?\n/).reduce(
    (summary, line) => {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        summary.added += 1;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        summary.removed += 1;
      }
      return summary;
    },
    { added: 0, removed: 0 },
  );
}

export function summarizeSnapshotDiff(
  beforeText: string,
  afterText: string,
): UnifiedCodeDiffSummary {
  const rows = parseSnapshotDiffRows(beforeText, afterText);
  return rows.reduce(
    (summary, row) => {
      if (row.type !== 'change') {
        return summary;
      }
      if (row.left.kind === 'removed') {
        summary.removed += 1;
      }
      if (row.right.kind === 'added') {
        summary.added += 1;
      }
      return summary;
    },
    { added: 0, removed: 0 },
  );
}

export function UnifiedCodeDiff({
  afterText,
  beforeText,
  changeNavigation,
  chrome = 'default',
  diffText,
  filePath,
  hideHeader = false,
  lineComments,
  maxHeight = 360,
  renderChangeBlockAction,
  revealFirstChange = false,
  viewMode = 'unified',
}: UnifiedCodeDiffProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const navigationEnabled = changeNavigation !== undefined;
  /**
   * 导航回调一律经 ref 读取。
   *
   * 调用方很可能内联箭头函数（`onActiveIndexChange={(index) => setState(index)}`），
   * 直接写进依赖数组会让上报 effect 每轮渲染都重跑——而上报本身又会 setState，
   * 极易演变成「上报 → 渲染 → 再上报」的抖动。
   *
   * 这个 effect **必须排在其他导航 effect 之前**：React 按声明顺序执行 layout effect，
   * 排在后面时首个跳转请求会读到上一轮的回调。
   */
  const navigationRef = useRef(changeNavigation);
  useLayoutEffect(() => {
    navigationRef.current = changeNavigation;
  });
  const [showAllRows, setShowAllRows] = useState(false);
  /**
   * 是否放弃「只渲染变更区」的折叠。
   *
   * 折叠是默认路径（省渲染、保证变更可见），但「核对某处没被误删」是真实需求，
   * 必须留出口。只在用户点击后按完整行数渲染；展开后仍受 `MAX_RENDERED_DIFF_ROWS`
   * 约束，避免一次点击把几万行塞进 DOM。
   */
  const [expandCollapsed, setExpandCollapsed] = useState(false);
  // `auto` 模式的宽度判定结果。首帧按窄屏（unified）兜底：测量在 layout effect
  // 里同步完成，React 会在绘制前重渲染，用户看不到「先上下、再左右」的跳动。
  const [autoSplit, setAutoSplit] = useState(false);

  useLayoutEffect(() => {
    if (viewMode !== 'auto') {
      return;
    }
    const element = containerRef.current;
    if (!element) {
      return;
    }

    const measure = (width: number): void => {
      const next = width >= SPLIT_MIN_CONTAINER_WIDTH;
      setAutoSplit((previous) => (previous === next ? previous : next));
    };

    measure(element.getBoundingClientRect().width);
    // jsdom / SSR 没有 ResizeObserver：保留初始测量结果即可（通常退回 unified）。
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      measure(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [viewMode]);

  const resolvedViewMode: 'split' | 'unified' =
    viewMode === 'auto' ? (autoSplit ? 'split' : 'unified') : viewMode;
  const isMinimalChrome = chrome === 'minimal';
  const fillsHeight = maxHeight === 'fill';
  const usingSnapshot = typeof beforeText === 'string' || typeof afterText === 'string';
  const normalizedBefore = beforeText ?? '';
  const normalizedAfter = afterText ?? '';
  const derived = useMemo(() => {
    const parsedRows = usingSnapshot
      ? parseSnapshotDiffRows(normalizedBefore, normalizedAfter)
      : parseUnifiedDiffRows(diffText ?? '');
    // 快照对比没有 patch 自带的 hunk 信息，逐行全量输出。大文件下这既浪费渲染，
    // 又会让 `MAX_RENDERED_DIFF_ROWS` 的「从第 1 行截断」把靠后的真实变更整个切掉。
    // 折叠成「变更块 + 上下文」后，渲染量与文件大小解耦，变更永远可见。
    //
    // `expandCollapsed` 是用户的显式覆盖：折叠省的是默认路径，但「我要核对某处没被误删」
    // 是真实需求，必须留出口。只在点击后按完整行数渲染，默认永不铺全文。
    const shouldCollapse = usingSnapshot && !expandCollapsed;
    const rows = shouldCollapse ? collapseSnapshotRows(parsedRows) : parsedRows;
    return {
      rows,
      /** 折叠前的完整行数，用于「显示全部」按钮文案与是否展示该按钮。 */
      sourceRowCount: parsedRows.length,
      collapsible: rows.length < parsedRows.length,
      summary: usingSnapshot
        ? summarizeSnapshotDiff(normalizedBefore, normalizedAfter)
        : summarizeUnifiedDiff(diffText ?? ''),
      unifiedRows: resolvedViewMode === 'split' ? null : toUnifiedDisplayRows(rows),
    };
  }, [
    diffText,
    expandCollapsed,
    normalizedAfter,
    normalizedBefore,
    usingSnapshot,
    resolvedViewMode,
  ]);
  const { collapsible, rows, sourceRowCount, summary, unifiedRows } = derived;
  // split 与 unified 共用同一份 hunk 文案（见 `computeHunkLabels`）：左右布局下
  // 分隔条也必须说「⋯ N 行未变更」，不能退回原始 `@@ … @@`。unified 分支的文案
  // 已由 `toUnifiedDisplayRows` 算好，这里只在 split 下额外计算，避免重复遍历。
  const hunkLabels = useMemo(
    () => (resolvedViewMode === 'split' ? computeHunkLabels(rows) : null),
    [resolvedViewMode, rows],
  );
  // split 的行内高亮与 unified 同口径：同一个变更不该因为布局切换
  // （`viewMode="auto"` 在宽屏走左右对比）就丢掉「改了哪几个字」。
  const splitInlineSegments = useMemo(
    () => (resolvedViewMode === 'split' ? computeRowInlineSegments(rows) : null),
    [resolvedViewMode, rows],
  );
  const firstChangeIndex =
    resolvedViewMode === 'split'
      ? findFirstChangedRowIndex(rows)
      : (unifiedRows?.findIndex((row) => row.kind === 'added' || row.kind === 'removed') ?? -1);
  const anchorKey =
    resolvedViewMode === 'split'
      ? rows[firstChangeIndex]?.key
      : unifiedRows?.[firstChangeIndex]?.key;
  const anchorIndex = revealFirstChange ? firstChangeIndex : -1;

  const totalRowCount = unifiedRows ? unifiedRows.length : rows.length;
  const hiddenRowCount = showAllRows ? 0 : Math.max(0, totalRowCount - MAX_RENDERED_DIFF_ROWS);
  const visibleRows = useMemo(
    () => (hiddenRowCount > 0 ? rows.slice(0, MAX_RENDERED_DIFF_ROWS) : rows),
    [hiddenRowCount, rows],
  );
  const visibleUnifiedRows = useMemo(
    () =>
      unifiedRows && hiddenRowCount > 0
        ? unifiedRows.slice(0, MAX_RENDERED_DIFF_ROWS)
        : unifiedRows,
    [hiddenRowCount, unifiedRows],
  );

  /**
   * 变更块序列（unified 编排产物：每个 `blockHead` 恰好出现一次）。
   *
   * 只在调用方要求导航、且当前是 unified 布局时计算——split 布局没有「块」这一层，
   * `toUnifiedDisplayRows` 也不参与它渲染，白算一遍（含每块词级 diff）只是拖慢窄屏。
   */
  const changeBlocks = useMemo<readonly DiffChangeBlock[]>(() => {
    if (!navigationEnabled || !unifiedRows) {
      return EMPTY_CHANGE_BLOCKS;
    }
    const blocks: DiffChangeBlock[] = [];
    for (const row of unifiedRows) {
      if (row.blockHead !== undefined) {
        blocks.push(row.blockHead);
      }
    }
    return blocks;
  }, [navigationEnabled, unifiedRows]);

  useLayoutEffect(() => {
    navigationRef.current?.onBlockCountChange?.(changeBlocks.length);
  }, [changeBlocks]);

  const jumpRequest = changeNavigation?.jumpRequest ?? null;
  useLayoutEffect(() => {
    if (!jumpRequest) {
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    const block = changeBlocks[jumpRequest.index];
    if (!block) {
      return;
    }

    let cancelled = false;
    let frameId: number | undefined;
    let attempts = 0;

    const scrollToBlock = (): void => {
      if (cancelled) {
        return;
      }

      const target = container.querySelector(`[data-diff-block="${block.id}"]`);
      if (!target || container.clientHeight === 0) {
        if (attempts >= CHANGE_NAVIGATION_MAX_ATTEMPTS) {
          return;
        }
        attempts += 1;
        /**
         * 目标块可能不在 DOM 里：折叠态只渲染变更区+上下文，行数上限又会从第 1 行截断。
         * 这里顺手放开限制再重试——否则「跳到第 12 处」在长文件里会静默无效，
         * 而计数仍显示「12/30」，用户只会以为按钮坏了。
         */
        if (!target && collapsible && !expandCollapsed) {
          setExpandCollapsed(true);
        } else if (!target && hiddenRowCount > 0 && !showAllRows) {
          setShowAllRows(true);
        }
        frameId = requestAnimationFrame(scrollToBlock);
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      container.scrollTop = Math.max(
        0,
        container.scrollTop + targetRect.top - containerRect.top - CHANGE_NAVIGATION_TOP_OFFSET,
      );
    };

    scrollToBlock();

    return () => {
      cancelled = true;
      if (frameId !== undefined) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [changeBlocks, collapsible, expandCollapsed, hiddenRowCount, jumpRequest, showAllRows]);

  // 只高亮可见 snapshot 前缀，保留从文件起点开始的多行语法状态。
  // patch 缺失完整上下文，直接使用纯文本，不逐行重置解析器或绕过总预算。
  // key：unified 用 row.key；split 用 `${row.key}:left` / `${row.key}:right`。
  const rowTokens = useMemo(() => {
    const map = new Map<string, DiffToken[]>();
    const language = detectLanguage(filePath);
    if (!usingSnapshot || !language) return map;
    let beforeEnd = 0;
    let afterEnd = 0;
    if (visibleUnifiedRows) {
      for (const row of visibleUnifiedRows) {
        beforeEnd = Math.max(beforeEnd, row.leftLine ?? 0);
        afterEnd = Math.max(afterEnd, row.rightLine ?? 0);
      }
    } else {
      for (const row of visibleRows) {
        beforeEnd = Math.max(beforeEnd, row.left.lineNumber ?? 0);
        afterEnd = Math.max(afterEnd, row.right.lineNumber ?? 0);
      }
    }
    const beforePrefix = normalizedBefore.split('\n', beforeEnd).join('\n');
    const afterPrefix = normalizedAfter.split('\n', afterEnd).join('\n');
    if (beforePrefix.length + afterPrefix.length > MAX_HIGHLIGHT_CHARS) return map;
    const beforeLines = highlightCodeLines(beforePrefix, language);
    const afterLines = highlightCodeLines(afterPrefix, language);

    if (visibleUnifiedRows) {
      for (const row of visibleUnifiedRows) {
        if (row.kind === 'hunk') continue;
        const lineTokens =
          row.kind === 'removed'
            ? beforeLines?.[(row.leftLine ?? 0) - 1]
            : (afterLines?.[(row.rightLine ?? 0) - 1] ?? beforeLines?.[(row.leftLine ?? 0) - 1]);
        if (lineTokens && lineTokens.length > 0) map.set(row.key, lineTokens);
      }
      return map;
    }

    for (const row of visibleRows) {
      if (row.type === 'hunk') continue;
      const left = beforeLines?.[(row.left.lineNumber ?? 0) - 1];
      const right = afterLines?.[(row.right.lineNumber ?? 0) - 1];
      if (left && left.length > 0) map.set(`${row.key}:left`, left);
      if (right && right.length > 0) map.set(`${row.key}:right`, right);
    }
    return map;
  }, [filePath, normalizedAfter, normalizedBefore, visibleRows, visibleUnifiedRows, usingSnapshot]);

  useLayoutEffect(() => {
    if (!revealFirstChange) {
      return;
    }

    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }

    let cancelled = false;
    let frameId: number | undefined;
    let attempts = 0;

    const revealAnchor = () => {
      if (cancelled) {
        return;
      }

      const target = container.querySelector('[data-diff-anchor="true"]');
      if (!target || container.clientHeight === 0) {
        if (attempts < 30) {
          attempts += 1;
          frameId = requestAnimationFrame(revealAnchor);
        }
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      container.scrollTop = Math.max(
        0,
        container.scrollTop + targetRect.top - containerRect.top - 8,
      );
    };

    revealAnchor();

    return () => {
      cancelled = true;
      if (frameId !== undefined) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [anchorKey, revealFirstChange, viewMode]);

  /**
   * 跟随滚动上报「视口顶部所在块」。
   *
   * 用缓存的 `offsetTop` 做纯数值比较：滚动事件每帧都触发，逐个 `getBoundingClientRect()`
   * 会在长 diff 上把主线程拖住。为此内层内容容器必须是 `position: relative`——
   * 否则 `offsetTop` 的参照物会跑到更上层，算出的偏移在面板里完全对不上。
   */
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!navigationEnabled || !container || changeBlocks.length === 0) {
      return;
    }

    const offsets = changeBlocks.map((block) => {
      const element = container.querySelector<HTMLElement>(`[data-diff-block="${block.id}"]`);
      return element ? element.offsetTop : Number.POSITIVE_INFINITY;
    });

    let reported = -1;
    const report = (scrollTop: number): void => {
      // 一个都没越过时按「第 1 处」算：停在文件开头不等于没有变更。
      let active = 0;
      for (let index = 0; index < offsets.length; index += 1) {
        const offset = offsets[index];
        if (offset === undefined || offset > scrollTop + CHANGE_NAVIGATION_TOP_OFFSET) {
          break;
        }
        active = index;
      }
      if (active === reported) {
        return;
      }
      reported = active;
      navigationRef.current?.onActiveIndexChange?.(active);
    };

    let frameId: number | undefined;
    const handleScroll = (): void => {
      if (frameId !== undefined) {
        return;
      }
      frameId = requestAnimationFrame(() => {
        frameId = undefined;
        report(container.scrollTop);
      });
    };
    container.addEventListener('scroll', handleScroll, { passive: true });
    report(container.scrollTop);

    return () => {
      container.removeEventListener('scroll', handleScroll);
      if (frameId !== undefined) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [changeBlocks, expandCollapsed, navigationEnabled, showAllRows]);

  if (rows.length === 0) {
    return (
      <div
        style={{
          border: isMinimalChrome ? 'none' : `1px solid ${tokens.color.border}`,
          borderRadius: isMinimalChrome ? 0 : tokens.radius.lg,
          background: isMinimalChrome
            ? 'transparent'
            : `color-mix(in srgb, ${tokens.color.surface} 86%, transparent)`,
          padding: isMinimalChrome ? '4px 0' : '6px 10px',
          fontSize: 12,
          color: tokens.color.muted,
          ...(fillsHeight
            ? { display: 'flex', alignItems: 'center', height: '100%', minHeight: 0 }
            : {}),
        }}
      >
        暂无可展示的 diff。
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-diff-view-mode={resolvedViewMode}
      style={{
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        border: isMinimalChrome
          ? 'none'
          : `1px solid color-mix(in srgb, ${tokens.color.border} 88%, transparent)`,
        borderRadius: isMinimalChrome ? 0 : tokens.radius.md,
        background: isMinimalChrome
          ? 'transparent'
          : `color-mix(in srgb, ${tokens.color.surface} 96%, transparent)`,
        // fill 模式：作为 grid/flex 子项撑满父容器剩余高度，短 diff 不再留大片空白。
        ...(fillsHeight ? { flex: '1 1 auto', minHeight: 0 } : {}),
      }}
    >
      {!hideHeader && (filePath || summary.added > 0 || summary.removed > 0) && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: isMinimalChrome ? '3px 0 6px' : '6px 10px',
            borderBottom: `1px solid ${tokens.color.borderSubtle}`,
            background: isMinimalChrome
              ? 'transparent'
              : `color-mix(in srgb, ${tokens.color.surface} 12%, transparent)`,
            flexShrink: 0,
          }}
        >
          <div
            style={{
              minWidth: 0,
              fontSize: 11,
              color: tokens.color.text,
              fontFamily:
                'ui-monospace, SFMono-Regular, SFMono, Menlo, Monaco, Consolas, Liberation Mono, monospace',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
            title={filePath}
          >
            {filePath ?? 'Diff'}
          </div>
          <div
            style={{
              flexShrink: 0,
              fontSize: 11,
              color: tokens.color.muted,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            +{summary.added} / -{summary.removed}
          </div>
        </div>
      )}

      {/* minimal（工具卡内嵌）不渲染列头：文件卡头已经说明这是哪个文件的变更，
          而双列行号的语义由变更块头与 gutter 分隔线承担。 */}
      {!isMinimalChrome &&
        (resolvedViewMode === 'split' ? (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
              fontSize: 11,
              color: tokens.color.muted,
              fontWeight: 700,
              borderBottom: `1px solid ${tokens.color.borderSubtle}`,
              background: `color-mix(in srgb, ${tokens.color.surface} 8%, transparent)`,
            }}
          >
            <div
              style={{ padding: '6px 10px', borderRight: `1px solid ${tokens.color.borderSubtle}` }}
            >
              修改前
            </div>
            <div style={{ padding: '6px 10px' }}>修改后</div>
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '44px 44px 18px minmax(0, 1fr)',
              gap: 0,
              fontSize: 11,
              color: tokens.color.muted,
              fontWeight: 700,
              padding: '0 0 0 1px',
              borderBottom: `1px solid ${tokens.color.borderSubtle}`,
              background: `color-mix(in srgb, ${tokens.color.surface} 8%, transparent)`,
            }}
          >
            <div style={{ padding: '4px', textAlign: 'right' }}>旧</div>
            <div style={{ padding: '4px', textAlign: 'right' }}>新</div>
            <div style={{ padding: '4px 0', textAlign: 'center' }}>±</div>
            <div style={{ padding: '4px 8px' }}>内容</div>
          </div>
        ))}

      <div
        ref={scrollContainerRef}
        style={{
          overflow: 'auto',
          maxHeight: fillsHeight ? '100%' : maxHeight,
          ...(fillsHeight ? { flex: '1 1 auto', minHeight: 0 } : {}),
        }}
      >
        {/* `position: relative` 是变更导航定位的参照物（见上面的 `offsetTop` 缓存）。 */}
        <div
          style={{
            /*
             * 刻意**不**再写 `minWidth: 720`。固定内容宽度会把「容器不够宽」变成
             * 一条横向滚动条，而审查面板是要用户自己拖宽的：拖到 55% 上限仍不到 720 时，
             * 左右对比就永远是「能用但得左右拽」的半成品。
             * 去掉后两栏按容器平分，长行由 `DiffSideCell` 的 `overflow: hidden` 裁切
             * （该处早已显式处理，见其注释）。
             */
            minWidth: 0,
            position: 'relative',
          }}
        >
          {resolvedViewMode === 'split'
            ? visibleRows.map((row, index) => {
                if (row.type === 'hunk') {
                  return (
                    <div
                      key={row.key}
                      data-diff-row="hunk"
                      style={{
                        padding: '4px 10px',
                        fontSize: 11,
                        color: tokens.color.muted,
                        background: `color-mix(in srgb, ${tokens.color.surface} 55%, transparent)`,
                        borderTop: index === 0 ? 'none' : `1px solid ${tokens.color.borderSubtle}`,
                        borderBottom: `1px solid ${tokens.color.borderSubtle}`,
                        fontFamily:
                          'ui-monospace, SFMono-Regular, SFMono, Menlo, Monaco, Consolas, Liberation Mono, monospace',
                      }}
                    >
                      {hunkLabels?.get(row.key) ?? row.left.text}
                    </div>
                  );
                }

                return (
                  <div
                    key={row.key}
                    data-diff-anchor={index === anchorIndex ? 'true' : undefined}
                    data-diff-row="change"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
                      borderTop: index === 0 ? 'none' : `1px solid ${tokens.color.borderSubtle}`,
                    }}
                  >
                    <DiffSideCell
                      side={row.left}
                      segments={splitInlineSegments?.get(`${row.key}:left`)}
                      showRightBorder
                      tokens={rowTokens.get(`${row.key}:left`)}
                    />
                    <DiffSideCell
                      side={row.right}
                      segments={splitInlineSegments?.get(`${row.key}:right`)}
                      showRightBorder={false}
                      tokens={rowTokens.get(`${row.key}:right`)}
                    />
                  </div>
                );
              })
            : (visibleUnifiedRows ?? []).map((row, index) => {
                /*
                 * 变更块头把「一段连续的删除 + 新增」重新表达成一处变更：
                 * 先一句摘要（删几行、增几行、落在第几行），再往下展开细节。
                 * 只有块内变更行数达到阈值才渲染，单行改动加摘要反而更吵。
                 */
                const blockHead = row.blockHead;
                const blockAction =
                  blockHead && renderChangeBlockAction
                    ? renderChangeBlockAction(blockHead)
                    : undefined;
                const showBlockHead =
                  blockHead !== undefined &&
                  (shouldShowChangeBlockHeader(blockHead) || blockAction !== undefined);
                const lineComment: UnifiedRowLineComment | undefined =
                  lineComments !== undefined && row.kind !== 'hunk' && row.kind !== 'empty'
                    ? (() => {
                        const side: 'old' | 'new' = row.kind === 'removed' ? 'old' : 'new';
                        const lineNumber = side === 'old' ? row.leftLine : row.rightLine;
                        if (lineNumber === undefined) {
                          return undefined;
                        }
                        const key = `${side}:${lineNumber}`;
                        return {
                          count: lineComments.counts[key] ?? 0,
                          disabled: lineComments.disabled,
                          lineNumber,
                          onRequest: () =>
                            lineComments.onRequestComment({ lineNumber, side, text: row.text }),
                          side,
                        };
                      })()
                    : undefined;
                return (
                  <React.Fragment key={row.key}>
                    {showBlockHead && (
                      <ChangeBlockHeader
                        action={blockAction}
                        block={blockHead}
                        minimal={isMinimalChrome}
                      />
                    )}
                    <UnifiedRowCell
                      row={row}
                      anchor={index === anchorIndex}
                      lineComment={lineComment}
                      minimal={isMinimalChrome}
                      tokens={rowTokens.get(row.key)}
                    />
                  </React.Fragment>
                );
              })}
          {/*
           * 折叠默认只画「变更块 + 上下文」。但「核对某处没被误删」是真实需求，
           * 必须留出口——所以给一个显式入口，点了才按完整行数渲染。
           * 展开后若仍超过 `MAX_RENDERED_DIFF_ROWS`，下面的按钮继续兜底。
           */}
          {collapsible && !expandCollapsed && (
            <button
              type="button"
              className="diff-expand-button"
              data-diff-expand-collapsed="true"
              onClick={() => setExpandCollapsed(true)}
            >
              显示全部 {sourceRowCount} 行
            </button>
          )}
          {hiddenRowCount > 0 && (
            <button
              type="button"
              className="diff-expand-button"
              data-diff-expand="true"
              onClick={() => setShowAllRows(true)}
            >
              ⋯ 还有 {hiddenRowCount} 行未展示（点击展开）
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
