import { useMemo, useState } from 'react';

import { CopyBtn } from '../../shared/copy-btn.js';
import {
  DEFAULT_JSON_PREVIEW_OPTIONS,
  EXPANDED_JSON_PREVIEW_OPTIONS,
  buildJsonPreview,
  hasMoreJsonPreview,
  type JsonPreviewNode,
} from './json-preview.js';
import { RunCodeShapedResult } from './result-body.js';
import { describeResultKey } from './result-context.js';
import { describeRunCodeResultShape, detectRunCodeResultShape } from './result-shape.js';

/**
 * 「结构化结论」的渲染入口：形状视图 ↔ 原始 JSON 键值树。
 *
 * ## 为什么工具栏收在这一层
 *
 * 结论现在有五种形态（表格 / 行卡 / 路径 / 指标 / 键值树），但它们的工具栏必须是
 * **同一套**：同一位置、同样大小的「形态标签 + 操作 + 复制」。让每种形态各自带一份
 * toolbar 会出现四种行高与四种按钮顺序，用户在连续几次 PTC 调用之间移动视线时要重新
 * 找按钮。
 *
 * ## 「原始 JSON」是必须的退路
 *
 * 形状识别是启发式的（判据见 `result-shape.ts`）。它可能把一份本来有别的含义的数据
 * 认成表格，而形状视图**会丢掉原始结构**（例如行卡只保留顶层键与标量字段）。所以只要
 * 识别出了形状，就必须同时提供回到无损视图的入口 —— 没有退路的「智能渲染」比不做更危险。
 *
 * 反过来，**兜底成键值树时不需要这个按钮**：那时显示的就是原始结构。
 *
 * ## 树只在真的要画时才建
 *
 * `buildJsonPreview` 有节点 / 深度 / 字符串长度四道预算。形状视图下把树建出来再丢掉，
 * 等于为一份不显示的视图花掉预算（大会话里这个成本不可忽略）。
 *
 * ## 导出名保持不变
 *
 * `RunCodeJsonView` 在形状增强之前就存在，且被卡片与 `result-section` 两处引用。改名会
 * 让「谁忘了跟着改」变成一次白屏 —— 内部实现升级、对外签名不变是这里的取舍。
 */

const MAX_STRING_INLINE = 120;

/**
 * 默认展开的层数。
 *
 * 2 意味着「顶层对象 + 它的直接子容器」展开，第三层起折叠。这个档位覆盖
 * `{ files: [{ path, lines }] }` 这类常见结构——能看到数组有几项、每项有哪些字段名，
 * 但不会把每一项的每个字段都铺开。
 */
const DEFAULT_EXPAND_DEPTH = 2;

function formatSizeLabel(node: JsonPreviewNode): string {
  if (node.kind === 'object') {
    const total = node.entries.length + node.omitted;
    return `${total} 个字段`;
  }
  if (node.kind === 'array') {
    const total = node.items.length + node.omitted;
    return `${total} 项`;
  }
  return '';
}

export function RunCodeJsonView({ value, text }: { value: unknown; text: string }) {
  const shape = useMemo(() => detectRunCodeResultShape(value), [value]);
  const [showRaw, setShowRaw] = useState(false);
  // 形状识别成功且用户没要求看原始结构 → 走形状视图。
  const shaped = shape.kind !== 'json' && !showRaw;

  const [expanded, setExpanded] = useState(false);
  const options = expanded ? EXPANDED_JSON_PREVIEW_OPTIONS : DEFAULT_JSON_PREVIEW_OPTIONS;
  const node = useMemo(
    () => (shaped ? null : buildJsonPreview(value, options)),
    [shaped, value, options],
  );
  const more = useMemo(() => (node ? hasMoreJsonPreview(node) : false), [node]);
  const renderLimit = options.maxStringLength;

  const label = shaped ? describeRunCodeResultShape(shape) : node ? formatSizeLabel(node) : '';

  return (
    <div className="tool-call-run-code-json">
      <div className="tool-call-run-code-json-toolbar">
        {label.length > 0 ? <span className="tool-call-run-code-json-size">{label}</span> : null}
        <span className="tool-call-run-code-json-actions">
          {!shaped && more ? (
            <button
              type="button"
              className="tool-call-run-code-json-expand"
              aria-expanded={expanded}
              onClick={() => setExpanded((previous) => !previous)}
            >
              {expanded ? '收起' : '展开全部'}
            </button>
          ) : null}
          {shape.kind !== 'json' ? (
            <button
              type="button"
              className="tool-call-run-code-json-expand"
              aria-pressed={showRaw}
              onClick={() => setShowRaw((previous) => !previous)}
            >
              {showRaw ? '可视化视图' : '原始 JSON'}
            </button>
          ) : null}
          <CopyBtn text={text} title="复制结论 JSON" />
        </span>
      </div>
      {shaped ? (
        <RunCodeShapedResult shape={shape} />
      ) : node ? (
        <div className="tool-call-run-code-json-body">
          <JsonNodeView node={node} renderLimit={renderLimit} depth={0} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * 键值树。
 *
 * 三件事按重要性排列：
 * 1. **键值分开着色**，让「这次返回了什么结构」一眼可见（纯 `<pre>` 做不到）；
 * 2. **容器可逐节点折叠**：默认只展开两层，更深的容器收成 `{…} N 个字段`。
 *    100 项数组 × 每项 6 字段的结论，全展开是一面墙；折叠后先看到「有 100 项」，
 *    再按需展开某一项——这是「读结论」而不是「导数据」；
 * 3. **每个字符都在树上有归属**：被截断的字符串、被省略的条目、被深度限制的容器
 *    都显式标出来，而不是静默少显示几行。
 */
function JsonNodeView({
  node,
  renderLimit,
  depth,
}: {
  node: JsonPreviewNode;
  renderLimit: number;
  depth: number;
}) {
  if (node.kind === 'object' || node.kind === 'array') {
    return <JsonContainerView node={node} renderLimit={renderLimit} depth={depth} />;
  }

  if (node.kind === 'string') {
    return <JsonStringView node={node} renderLimit={renderLimit} />;
  }

  if (node.kind === 'number') {
    return <span className="tool-call-run-code-json-number">{node.value}</span>;
  }

  if (node.kind === 'boolean') {
    return <span className="tool-call-run-code-json-boolean">{node.value ? 'true' : 'false'}</span>;
  }

  if (node.kind === 'null') {
    return <span className="tool-call-run-code-json-null">null</span>;
  }

  return (
    <span className="tool-call-run-code-json-punct">{node.reason === 'depth' ? '{…}' : '…'}</span>
  );
}

/**
 * 容器节点（对象 / 数组）。
 *
 * 折叠状态是**每个容器各自持有**的（`useState` 在容器组件里），默认值由 `depth`
 * 决定。不要把它提到顶层用一张 `Set<path>` 管：路径要自己拼、key 冲突要自己防，
 * 而这里每个节点天然只属于一个父级，交给 React 的组件状态更省事。
 */
function JsonContainerView({
  node,
  renderLimit,
  depth,
}: {
  node: Extract<JsonPreviewNode, { kind: 'object' } | { kind: 'array' }>;
  renderLimit: number;
  depth: number;
}) {
  const [open, setOpen] = useState(depth < DEFAULT_EXPAND_DEPTH);
  const isObject = node.kind === 'object';
  const childCount = isObject ? node.entries.length : node.items.length;
  const total = childCount + node.omitted;

  if (total === 0) {
    return <span className="tool-call-run-code-json-punct">{isObject ? '{}' : '[]'}</span>;
  }

  if (!open) {
    return (
      <button
        type="button"
        className="tool-call-run-code-json-collapsed"
        aria-expanded={false}
        onClick={() => setOpen(true)}
        title="展开这个容器"
      >
        {`${isObject ? '{…}' : '[…]'} ${total} ${isObject ? '个字段' : '项'}`}
      </button>
    );
  }

  return (
    <div className="tool-call-run-code-json-group">
      <button
        type="button"
        className="tool-call-run-code-json-collapse"
        aria-expanded
        onClick={() => setOpen(false)}
        title="收起这个容器"
        aria-label="收起"
      >
        ▾
      </button>
      {/* 展开态的规模标注：折叠态已经写了「{…} N 个字段」，展开后这条信息就丢了——
          而「这个容器里有多少东西」正是用户决定要不要继续往下看的前提。只给
          `depth === 1`（根容器的直接值）加：更深的层级已经由折叠头交代过，
          每层都标会让树变成一排数字。 */}
      {depth === 1 ? (
        <span className="tool-call-run-code-json-group-size">
          {`${total} ${isObject ? '个字段' : '项'}`}
        </span>
      ) : null}
      <div className="tool-call-run-code-json-rows">
        {isObject
          ? node.entries.map((entry) => {
              // 副标只给顶层键：深层键名是数据字段（`files[0].path`），逐层加中文
              // 会把树变成双语对照表。顶层键回答的是「这次返回了什么结构」。
              const keyLabel = depth === 0 ? describeResultKey(entry.key) : undefined;
              return (
                <div className="tool-call-run-code-json-row" key={entry.key}>
                  <span className="tool-call-run-code-json-key">{entry.key}</span>
                  {/* 用 span 而不是 em：em 是「强调」语义，屏幕阅读器会重读它，
                      而这里只是一个不改变语气的注解。 */}
                  {keyLabel === undefined ? null : (
                    <span className="tool-call-run-code-json-key-label">{keyLabel}</span>
                  )}
                  <span className="tool-call-run-code-json-punct">: </span>
                  <JsonNodeView node={entry.value} renderLimit={renderLimit} depth={depth + 1} />
                </div>
              );
            })
          : node.items.map((item, index) => (
              <div className="tool-call-run-code-json-row" key={index}>
                <span className="tool-call-run-code-json-index">{index}</span>
                <span className="tool-call-run-code-json-punct">: </span>
                <JsonNodeView node={item} renderLimit={renderLimit} depth={depth + 1} />
              </div>
            ))}
        {node.omitted > 0 ? (
          <div className="tool-call-run-code-json-omitted">
            … 另有 {node.omitted} {isObject ? '个字段' : '项'}未显示
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 字符串值。
 *
 * 两种形态必须分开：**含换行的字符串按块渲染**（保留换行，一行行读得懂），
 * 单行字符串按内联渲染（带引号，与 JSON 语法一致）。全都内联会让换行被压成空格，
 * 而 PTC 的结论里「一段报告」几乎必然含换行。
 */
function JsonStringView({
  node,
  renderLimit,
}: {
  node: { value: string; truncated: boolean };
  renderLimit: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const effectiveLimit = expanded ? node.value.length : renderLimit;
  const truncated = node.truncated && !expanded;
  const shown = truncated ? node.value.slice(0, effectiveLimit) : node.value;
  const multiline = shown.includes('\n');

  const body = (
    <>
      <span className="tool-call-run-code-json-quote">&quot;</span>
      {shown}
      {truncated ? <span className="tool-call-run-code-json-ellipsis">…</span> : null}
      <span className="tool-call-run-code-json-quote">&quot;</span>
    </>
  );

  return (
    <span className="tool-call-run-code-json-value">
      {multiline ? (
        <span className="tool-call-run-code-json-string tool-call-run-code-json-string-block">
          {body}
        </span>
      ) : (
        <span className="tool-call-run-code-json-string">{body}</span>
      )}
      {truncated && shown.length > MAX_STRING_INLINE ? (
        <button
          type="button"
          className="tool-call-run-code-json-expand"
          onClick={() => setExpanded(true)}
        >
          展开
        </button>
      ) : null}
    </span>
  );
}
