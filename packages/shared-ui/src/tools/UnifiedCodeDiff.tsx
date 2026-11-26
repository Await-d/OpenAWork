import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { common, createLowlight } from 'lowlight';
import type { Root, RootContent } from 'hast';
import { tokens } from '../tokens.js';
import { shouldShowChangeBlockHeader } from './diff/diff-types.js';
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

export interface UnifiedCodeDiffProps {
  afterText?: string;
  beforeText?: string;
  chrome?: 'default' | 'minimal';
  diffText?: string;
  filePath?: string;
  /** 隐藏内部头部（文件路径 + `+N / -M`）——由调用方渲染文件头时使用。 */
  hideHeader?: boolean;
  /**
   * 滚动区高度上限。`'fill'` 表示撑满父容器可用高度（父容器需为 flex/grid 子项且 `min-height: 0`），
   * 用于「面板左右分栏」这类希望 diff 吃满剩余空间的场景——否则短 diff 下方会留大片空白。
   */
  maxHeight?: number | 'fill';
  revealFirstChange?: boolean;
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
 * 双栏内容的最小宽度是 720px（每侧 360px：行号 44 + 标记 18 + 文本区），阈值取
 * 760 留出内边距与滚动条余量——刚过阈值就横向滚动，比上下单栏更难读。
 */
const SPLIT_MIN_CONTAINER_WIDTH = 760;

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
  chrome = 'default',
  diffText,
  filePath,
  hideHeader = false,
  maxHeight = 360,
  revealFirstChange = false,
  viewMode = 'unified',
}: UnifiedCodeDiffProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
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
        <div style={{ minWidth: resolvedViewMode === 'split' ? 720 : undefined }}>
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
                const showBlockHead =
                  blockHead !== undefined && shouldShowChangeBlockHeader(blockHead);
                return (
                  <React.Fragment key={row.key}>
                    {showBlockHead && (
                      <ChangeBlockHeader block={blockHead} minimal={isMinimalChrome} />
                    )}
                    <UnifiedRowCell
                      row={row}
                      anchor={index === anchorIndex}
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
