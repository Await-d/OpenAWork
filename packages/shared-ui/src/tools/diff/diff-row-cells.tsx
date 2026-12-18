import type React from 'react';
import { color } from '../../tokens.js';
import type {
  DiffChangeBlock,
  DiffSide,
  DiffSideKind,
  InlineSegment,
  UnifiedDisplayRow,
  UnifiedRowLineComment,
} from './diff-types.js';
import { composeLineDecorations } from './line-decoration.js';

/**
 * diff 单元格渲染。
 *
 * 从 `UnifiedCodeDiff.tsx` 拆出的原因：主组件已同时承担解析、布局与滚动，
 * 而「一行怎么画」包含配色、行内高亮、块边界等多个关注点，独立成模块更好维护。
 */

export interface DiffTokenSpan {
  className?: string;
  text: string;
}

/** 一行在某一侧的背景色：只用低饱和铺底，标识由左色条与文字色承担。 */
function sideBackground(kind: DiffSideKind): string {
  if (kind === 'added') return `color-mix(in srgb, ${color.success} 12%, transparent)`;
  if (kind === 'removed') return `color-mix(in srgb, ${color.danger} 12%, transparent)`;
  if (kind === 'empty') return `color-mix(in srgb, ${color.bgOverlay} 12%, transparent)`;
  return `color-mix(in srgb, ${color.bgOverlay} 22%, transparent)`;
}

function sideBorder(kind: DiffSideKind): string {
  if (kind === 'added') return `color-mix(in srgb, ${color.success} 35%, transparent)`;
  if (kind === 'removed') return `color-mix(in srgb, ${color.danger} 35%, transparent)`;
  return `color-mix(in srgb, ${color.fgMuted} 12%, transparent)`;
}

function markerFor(kind: DiffSideKind): string {
  if (kind === 'added') return '+';
  if (kind === 'removed') return '-';
  return ' ';
}

function renderLineNumber(value: number | undefined): string {
  return value === undefined ? '' : String(value);
}

const MONO_FONT =
  'ui-monospace, SFMono-Regular, SFMono, Menlo, Monaco, Consolas, Liberation Mono, monospace';

/** 词级差异片段的强标底色：比整行铺底再深一档，形成「行 → 片段」的层次。 */
function inlineChangeBackground(kind: DiffSideKind): string {
  return kind === 'removed'
    ? `color-mix(in srgb, ${color.danger} 40%, transparent)`
    : `color-mix(in srgb, ${color.success} 40%, transparent)`;
}

/**
 * 渲染一行的内容。
 *
 * 语法着色与词级差异由 `composeLineDecorations` 叠加后产出同一份片段序列：
 * 被改的行既要能看出「改了哪几个词」，也要保留「它是关键字 / 字符串 / 注释」。
 */
function renderLineContent(
  text: string,
  segments: readonly InlineSegment[] | undefined,
  highlightTokens: readonly DiffTokenSpan[] | undefined,
  kind: DiffSideKind,
): React.ReactNode {
  if (text.length === 0) return ' ';
  const decorations = composeLineDecorations(text, highlightTokens, segments);
  const changedBackground = inlineChangeBackground(kind);
  return decorations.map((decoration, index) => {
    const key = `${index}:${decoration.text.slice(0, 8)}`;
    if (decoration.changed) {
      return (
        <span
          key={key}
          className={decoration.className}
          style={{ background: changedBackground, borderRadius: 2 }}
        >
          {decoration.text}
        </span>
      );
    }
    return decoration.className ? (
      <span key={key} className={decoration.className}>
        {decoration.text}
      </span>
    ) : (
      <span key={key}>{decoration.text}</span>
    );
  });
}

/** 行号 gutter 的分隔线：minimal 也要一条极淡的竖线，否则「两列数字」无从解释。 */
function numberGutterBorder(show: boolean, minimal: boolean): string | undefined {
  if (!show) return undefined;
  if (minimal) return `1px solid color-mix(in srgb, ${color.borderSubtle} 55%, transparent)`;
  return `1px solid ${color.borderSubtle}`;
}

export interface ChangeBlockHeaderProps {
  /**
   * 块级操作槽（例如「回滚此块」）。
   *
   * 传了就必须渲染块头——调用方靠它把「这一块能不能单独撤销」暴露给用户，
   * 而块头是唯一能挂住「整块」这个粒度的位置（行级挂载会让同一块出现 N 个按钮）。
   */
  action?: React.ReactNode;
  block: DiffChangeBlock;
  minimal: boolean;
}

/**
 * 变更块头：用一句话概括「这一段删了几行、增了几行、落在第几行」。
 *
 * 存在的意义是把 `diff` 的逐行产物重新组织成「一处变更」这个用户真正关心的单位。
 * 只有块内变更行数达到阈值才渲染（单行改动加摘要反而更吵，判断在调用方）。
 */
export function ChangeBlockHeader({ action, block, minimal }: ChangeBlockHeaderProps) {
  const parts: React.ReactNode[] = [];
  if (block.removedCount > 0) {
    parts.push(
      <span key="removed" style={{ color: color.danger }}>
        −{block.removedCount}
      </span>,
    );
  }
  if (block.addedCount > 0) {
    parts.push(
      <span key="added" style={{ color: color.success }}>
        +{block.addedCount}
      </span>,
    );
  }
  const rangeLabel =
    block.startLine === undefined
      ? undefined
      : block.endLine !== undefined && block.endLine !== block.startLine
        ? `第 ${block.startLine}–${block.endLine} 行`
        : `第 ${block.startLine} 行`;

  return (
    <div
      data-diff-block-header={block.id}
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
        padding: minimal ? '3px 8px' : '4px 10px',
        borderInlineStart: `2px solid ${color.contrast}`,
        background: `color-mix(in srgb, ${color.bgOverlay} 45%, transparent)`,
        fontSize: 11,
        lineHeight: 1.5,
        color: color.fgMuted,
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <span>变更</span>
      {parts}
      {rangeLabel && <span>· {rangeLabel}</span>}
      {action !== undefined && (
        <span
          data-diff-block-action={block.id}
          style={{ marginInlineStart: 'auto', display: 'inline-flex', alignItems: 'center' }}
        >
          {action}
        </span>
      )}
    </div>
  );
}

export interface UnifiedRowCellProps {
  anchor?: boolean;
  lineComment?: UnifiedRowLineComment;
  minimal: boolean;
  row: UnifiedDisplayRow;
  tokens?: readonly DiffTokenSpan[];
}

/** unified 视图的一行：旧行号 | 新行号 | ± | 内容 |（可选）行评论入口。 */
export function UnifiedRowCell({
  anchor,
  lineComment,
  minimal,
  row,
  tokens: highlightTokens,
}: UnifiedRowCellProps) {
  if (row.kind === 'hunk') {
    return (
      <div
        data-diff-row="hunk"
        style={{
          padding: minimal ? '3px 10px' : '4px 12px',
          fontSize: 11,
          // 参考实现用中性表面表达「跳过未变更行」，不用信息色抢注意力。
          color: color.fgMuted,
          background: `color-mix(in srgb, ${color.bgOverlay} 55%, transparent)`,
          borderBottom: `1px solid ${color.borderSubtle}`,
          fontVariantNumeric: 'tabular-nums',
          fontFamily: MONO_FONT,
        }}
      >
        {row.text}
      </div>
    );
  }

  const cellPadding = minimal ? '1px 6px' : '2px 6px';
  // minimal 只画旧行号一侧的分隔线：两条竖线会让 375px 宽度下的正文区明显变窄，
  // 而「哪一列是什么」只需要一条线就能建立。
  const leftGutterBorder = numberGutterBorder(true, minimal);
  const rightGutterBorder = numberGutterBorder(!minimal, minimal);

  return (
    <div
      className="diff-unified-row"
      data-diff-anchor={anchor ? 'true' : undefined}
      data-diff-row={row.kind}
      data-diff-block={row.blockId}
      style={{
        display: 'grid',
        gridTemplateColumns:
          (minimal ? '40px 40px 16px minmax(0, 1fr)' : '44px 44px 18px minmax(0, 1fr)') +
          (lineComment === undefined ? '' : ' 28px'),
        alignItems: 'stretch',
        minWidth: 0,
        background: sideBackground(row.kind),
        // minimal（工具卡内嵌）不画每行分隔线：靠行底色区分，与参考实现一致。
        ...(minimal ? {} : { borderTop: `1px solid ${color.borderSubtle}` }),
      }}
    >
      <div
        style={{
          padding: cellPadding,
          textAlign: 'right',
          fontSize: 11,
          color: color.fgMuted,
          borderRight: leftGutterBorder,
          fontVariantNumeric: 'tabular-nums',
          userSelect: 'none',
        }}
      >
        {renderLineNumber(row.leftLine)}
      </div>
      <div
        style={{
          padding: cellPadding,
          textAlign: 'right',
          fontSize: 11,
          color: color.fgMuted,
          borderRight: rightGutterBorder,
          fontVariantNumeric: 'tabular-nums',
          userSelect: 'none',
        }}
      >
        {renderLineNumber(row.rightLine)}
      </div>
      <div
        style={{
          padding: '2px 0',
          textAlign: 'center',
          fontSize: 11,
          color:
            row.kind === 'added'
              ? color.success
              : row.kind === 'removed'
                ? color.danger
                : 'transparent',
          userSelect: 'none',
        }}
      >
        {markerFor(row.kind)}
      </div>
      <pre
        style={{
          margin: 0,
          padding: '2px 10px',
          minHeight: minimal ? 20 : 21,
          fontSize: minimal ? 13 : 12,
          lineHeight: minimal ? '20px' : 1.4,
          whiteSpace: 'pre',
          color: row.kind === 'empty' ? 'transparent' : color.fgStrong,
          fontFamily: MONO_FONT,
        }}
      >
        {renderLineContent(row.text, row.segments, highlightTokens, row.kind)}
      </pre>
      {lineComment !== undefined && (
        <div
          style={{
            alignItems: 'center',
            display: 'flex',
            justifyContent: 'center',
            padding: '0 2px',
            userSelect: 'none',
          }}
        >
          <button
            aria-label={`第 ${lineComment.lineNumber} 行（${lineComment.side === 'old' ? '旧' : '新'}侧）评论`}
            className="diff-line-comment-button"
            data-has-comments={lineComment.count > 0 ? 'true' : undefined}
            disabled={lineComment.disabled}
            onClick={lineComment.onRequest}
            title={lineComment.count > 0 ? `查看 / 添加评论（${lineComment.count}）` : '添加评论'}
            type="button"
          >
            {lineComment.count > 0 ? lineComment.count : '+'}
          </button>
        </div>
      )}
    </div>
  );
}

export interface DiffSideCellProps {
  /** 该侧的词级差异片段（由 `computeRowInlineSegments` 按行 key 提供）。 */
  segments?: readonly InlineSegment[];
  showRightBorder: boolean;
  side: DiffSide;
  tokens?: readonly DiffTokenSpan[];
}

/** split（左右双栏）视图的单侧单元格。 */
export function DiffSideCell({
  segments,
  showRightBorder,
  side,
  tokens: highlightTokens,
}: DiffSideCellProps) {
  return (
    <div
      // 单元格自带行语义（added / removed / context / empty）：与 unified 的
      // `UnifiedRowCell` 对齐，布局切换不影响「哪一行是新增/删除」的可查询性。
      data-diff-row={side.kind}
      style={{
        display: 'grid',
        gridTemplateColumns: '44px 18px minmax(0, 1fr)',
        alignItems: 'stretch',
        minWidth: 0,
        background: sideBackground(side.kind),
        borderRight: showRightBorder ? `1px solid ${sideBorder(side.kind)}` : 'none',
      }}
    >
      <div
        style={{
          padding: '2px 6px',
          textAlign: 'right',
          fontSize: 11,
          color: color.fgMuted,
          borderRight: `1px solid ${color.borderSubtle}`,
          fontVariantNumeric: 'tabular-nums',
          userSelect: 'none',
        }}
      >
        {renderLineNumber(side.lineNumber)}
      </div>
      <div
        style={{
          padding: '2px 0',
          textAlign: 'center',
          fontSize: 11,
          color:
            side.kind === 'added'
              ? color.success
              : side.kind === 'removed'
                ? color.danger
                : 'transparent',
          borderRight: `1px solid ${color.borderSubtle}`,
          userSelect: 'none',
        }}
      >
        {markerFor(side.kind)}
      </div>
      <pre
        style={{
          margin: 0,
          padding: '2px 10px',
          minHeight: 21,
          fontSize: 12,
          lineHeight: 1.4,
          whiteSpace: 'pre',
          /* 双栏时每个代码列只有约半栏宽，长行（深层 import、压缩代码、超长字符串）
             会以 `pre` 的固有宽度撑出单元格并压到右栏上。这里必须显式裁切并让外层
             滚动容器承接横向滚动，否则窄屏（768px）出现跨栏重叠。 */
          overflow: 'hidden',
          minWidth: 0,
          color: side.kind === 'empty' ? 'transparent' : color.fgStrong,
          fontFamily: MONO_FONT,
        }}
      >
        {renderLineContent(side.text, segments, highlightTokens, side.kind)}
      </pre>
    </div>
  );
}
