import { useState } from 'react';

import { FilePathListPreview } from '../../previews/file-path-list-preview.js';
import { ResultViewPreview } from '../../previews/result-view-preview.js';
import type { RunCodeResultField } from './result-fields.js';
import type { RunCodeMetric, RunCodeResultShape } from './result-shape.js';

/**
 * 形状的渲染层。
 *
 * 四种形状各有落点，但**都复用既有组件**，不新造视觉：
 *
 * - `table` / `rows` → `ResultViewPreview`（管理类工具已经在用的行卡 + 表格）；
 * - `paths` → `FilePathListPreview`（`glob` / `grep` 已经在用的路径清单，带公共前缀折叠）；
 * - `metrics` → 本文件的指标条（唯一的新视觉，因为它没有现成等价物）。
 *
 * 为什么复用而不是各写一套：同一份「文件清单」在 `glob` 卡与 PTC 结论里长得不一样，
 * 用户会以为它们是两种东西。视觉语言一致比「为 PTC 定制」重要。
 *
 * `json` 形状不在这里处理 —— 那是兜底，由 `result-content.tsx` 渲染键值树。
 */
export function RunCodeShapedResult({ shape }: { shape: RunCodeResultShape }) {
  if (shape.kind === 'table') {
    return (
      <ResultViewPreview
        view={{
          table: shape.table,
          ...(shape.truncated > 0
            ? { note: `共 ${shape.rowCount} 行，显示前 ${shape.rowCount - shape.truncated} 行` }
            : {}),
        }}
      />
    );
  }

  if (shape.kind === 'rows') return <ResultViewPreview view={shape.view} />;

  // `FilePathListPreview` 的 `paths` 是可变数组契约（内部要排序/折叠前缀），
  // 而形状里保存的是 `readonly string[]`——复制一份比放宽契约更安全。
  if (shape.kind === 'paths') return <FilePathListPreview paths={[...shape.paths]} />;

  if (shape.kind === 'metrics') return <RunCodeMetricStrip metrics={shape.metrics} />;

  if (shape.kind === 'fields') return <RunCodeFieldList fields={shape.fields} />;

  return null;
}

/**
 * 字段列表：一行一个字段，内容字段折叠。
 *
 * 与 JSON 树的区别不是「好看不好看」，而是**读的顺序**：JSON 树先给结构语法
 * （花括号、缩进、逗号），要读出「哪个文件、改了什么」得自己穿过这些符号；
 * 字段列表直接给「键 → 值」，拐点全在左侧。结论区常驻可见，这个差别值得
 * 单独一个组件。
 *
 * **内容字段折叠是刚需**：before / after 各是一整份文件内容，展开就是几百行，
 * 而它恰恰是最不该占版面的一项（用户要看的是改了哪里）。折叠态给「N 行 ·
 * M 字符」加首行摘要，展开后才铺全文——入口留着，默认不吓人。
 */
function RunCodeFieldList({ fields }: { fields: readonly RunCodeResultField[] }) {
  return (
    <dl className="tool-call-run-code-fields">
      {fields.map((field) => (
        <RunCodeFieldRow field={field} key={field.key} />
      ))}
    </dl>
  );
}

function RunCodeFieldRow({ field }: { field: RunCodeResultField }) {
  const [open, setOpen] = useState(false);

  // 标量与容器共用同一行布局：容器只是值换成「数组 · 12 项」，不需要额外交互
  // （要看内容要点「原始 JSON」——那才是键值树该干的事）。
  if (field.kind !== 'content') {
    return (
      <div className="tool-call-run-code-field" data-field-kind={field.kind}>
        <dt className="tool-call-run-code-field-key">{field.key}</dt>
        <dd className="tool-call-run-code-field-value">{field.value}</dd>
      </div>
    );
  }

  return (
    <div className="tool-call-run-code-field" data-field-kind="content">
      <dt className="tool-call-run-code-field-key">{field.key}</dt>
      <dd className="tool-call-run-code-field-value">
        <button
          type="button"
          className="tool-call-run-code-field-toggle"
          aria-expanded={open}
          onClick={() => setOpen((previous) => !previous)}
          title={open ? '收起这段内容' : '展开这段内容'}
        >
          {/* 折叠态先给体量再给首行：几百行的字段光给首行，用户不知道下面还有多少。 */}
          <span className="tool-call-run-code-field-size">
            {`${field.lineCount ?? 0} 行 · ${field.charCount ?? 0} 字符`}
          </span>
          <span className="tool-call-run-code-field-preview">{field.value}</span>
        </button>
        {open ? <pre className="tool-call-run-code-field-full">{field.fullText}</pre> : null}
      </dd>
    </div>
  );
}

/**
 * 指标条。
 *
 * 布局是**值在上、键在下**：读一份计数结论时先看「12」再看「total」，比先读标签
 * 更接近人的扫视顺序。数字与布尔走等宽，多个指标并排时小数点才对得齐。
 *
 * `data-tone` 只影响值的颜色（键名永远中性），因为「哪个数是红的」比「哪个标签是红的」
 * 更直接。色档由 `result-shape.ts` 的 `resolveMetricTone` 判定，这里不重复推断。
 */
function RunCodeMetricStrip({ metrics }: { metrics: readonly RunCodeMetric[] }) {
  return (
    <div className="tool-call-run-code-metrics">
      {metrics.map((metric) => (
        <div
          className="tool-call-run-code-metric"
          key={metric.key}
          data-kind={metric.kind}
          data-tone={metric.tone ?? 'none'}
          title={`${metric.key}: ${metric.value}`}
        >
          <span className="tool-call-run-code-metric-value">{metric.value}</span>
          <span className="tool-call-run-code-metric-key">{metric.key}</span>
        </div>
      ))}
    </div>
  );
}
