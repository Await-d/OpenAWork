import { useMemo, useState } from 'react';

import { CopyBtn } from '../../shared/copy-btn.js';
import { tokenizeCodeLines } from './tokenize-code.js';

/**
 * 代码 / 日志块：行号 + 着色 + 复制 + 折叠。
 *
 * ## 三条取舍
 *
 * 1. **行号必须有**。PTC 的代码是模型现场写的，排查时用户要能在同一段里指出
 *    「第 12 行那个 glob 写错了」——没有行号，这段代码只能整段引用。
 * 2. **折叠按行数**，不按字符数。代码的「长」是行数意义上的长；按字符数折叠
 *    会让一行 300 字符的压缩代码永远显示不全，而 200 行短代码却全摊开。
 * 3. **日志不着色**。日志是任意文本，套用 JS 词法会把数字、引号染成毫无意义的
 *    颜色，反而干扰「一行行读」这个唯一的使用方式。
 */

/** 折叠状态下默认展示的行数：够看到骨架，又不至于占满一屏。 */
const DEFAULT_VISIBLE_LINES = 24;

export function RunCodeCodeBlock({
  text,
  copyText,
  highlight = false,
  head = true,
  maxLines = DEFAULT_VISIBLE_LINES,
  label,
}: {
  text: string;
  /** 复制的内容；缺省时复制 `text` 本身（日志场景会和展示文本不同吗？目前相同）。 */
  copyText?: string;
  /** 是否着色。只有代码开，日志关（见文件头第 3 条）。 */
  highlight?: boolean;
  /** 是否渲染头部（行数 + 复制 + 折叠）。嵌在别处已有头部时不重复。 */
  head?: boolean;
  maxLines?: number;
  /** 头部左侧的说明（例如「已省略 5 条」）。 */
  label?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => {
    if (!highlight) {
      return text.split('\n').map((line) => [{ kind: 'plain' as const, text: line }]);
    }
    return tokenizeCodeLines(text);
  }, [text, highlight]);

  const total = lines.length;
  const collapsible = total > maxLines;
  const visible = collapsible && !expanded ? lines.slice(0, maxLines) : lines;
  const hidden = total - visible.length;
  const gutterWidth = `${String(total).length}`;

  return (
    <div className="tool-call-run-code-code">
      {head ? (
        <div className="tool-call-run-code-code-head">
          <span className="tool-call-run-code-code-meta">
            {total} 行{label ? <span className="tool-call-run-code-truncated">{label}</span> : null}
          </span>
          <span className="tool-call-run-code-code-actions">
            {collapsible ? (
              <button
                type="button"
                className="tool-call-run-code-code-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((previous) => !previous)}
              >
                {expanded ? '收起' : `展开全部 ${total} 行`}
              </button>
            ) : null}
            <CopyBtn text={copyText ?? text} title="复制内容" />
          </span>
        </div>
      ) : null}

      <div className="tool-call-run-code-code-body">
        <div
          className="tool-call-run-code-code-gutter"
          aria-hidden
          style={{ minWidth: `${gutterWidth}ch` }}
        >
          {visible.map((_, index) => (
            <span className="tool-call-run-code-code-line-number" key={index}>
              {index + 1}
            </span>
          ))}
        </div>
        <pre className="tool-call-run-code-code-content">
          {visible.map((line, lineIndex) => (
            <span className="tool-call-run-code-code-line" key={lineIndex}>
              {line.map((token, tokenIndex) => (
                <span
                  className={`tool-call-run-code-code-token`}
                  data-token-kind={token.kind}
                  key={tokenIndex}
                >
                  {token.text}
                </span>
              ))}
              {'\n'}
            </span>
          ))}
        </pre>
      </div>

      {hidden > 0 ? (
        <div className="tool-call-run-code-code-foot">还有 {hidden} 行未显示</div>
      ) : null}
    </div>
  );
}
