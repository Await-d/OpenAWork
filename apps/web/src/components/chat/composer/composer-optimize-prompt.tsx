/**
 * 候选正文的层级渲染。
 *
 * 输入是 `parsePromptSections` 切好的块，这里只负责「把结构画出来」：小节标题加粗、
 * 列表带标记、段落保留换行。**不做 inline markdown**——提示词里的 `**`、`EXPLAIN`、
 * 路径都是原文的一部分，套上样式反而让人分不清哪些是标记、哪些是要发送的内容。
 */

import type { PromptSection } from './prompt-preview-sections.js';

export function PromptSectionList({ sections }: { sections: PromptSection[] }) {
  return (
    <div
      data-optimize-body-content="true"
      style={{
        display: 'flex',
        flexDirection: 'column',
        // 小节之间留 6px：比段落行距（1.55）大一点，层级才立得住。
        gap: 6,
        padding: '7px 9px',
        borderRadius: 8,
        // 正文用 surface 而不是 overlay：它嵌在弹窗（overlay）里，退一层才能区分
        // 「这是我的输入」与「这是弹窗外壳」。
        background: 'var(--bg-surface)',
        border: '1px solid var(--border-subtle)',
        minWidth: 0,
      }}
    >
      {sections.map((section, index) => (
        <PromptSectionBlock key={`${section.kind}-${index}`} section={section} />
      ))}
    </div>
  );
}

function PromptSectionBlock({ section }: { section: PromptSection }) {
  if (section.kind === 'heading') {
    return (
      <div
        data-optimize-section-heading="true"
        style={{
          fontSize: 10.5,
          fontWeight: 700,
          letterSpacing: '0.02em',
          lineHeight: 1.4,
          // 强调色（accent）：小节名是结构锚点，不是内容本身。
          color: 'var(--accent)',
          // 与上一块之间补一点空隙，标题才不像是上一段的一部分。
          marginTop: 2,
          wordBreak: 'break-word',
        }}
      >
        {section.text}
      </div>
    );
  }

  if (section.kind === 'list') {
    const ListTag = section.ordered ? 'ol' : 'ul';
    return (
      <ListTag
        data-optimize-section-list={section.ordered ? 'ordered' : 'unordered'}
        style={{
          margin: 0,
          paddingLeft: 16,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          fontSize: 11.5,
          lineHeight: 1.55,
          color: 'var(--fg-default)',
          // 有序列表用原生编号；无序用圆点（默认实心点在这里太黑，见下面 marker 覆盖）。
          listStyleType: section.ordered ? 'decimal' : 'disc',
        }}
      >
        {section.items.map((item, index) => (
          <li key={`${index}-${item}`} style={{ wordBreak: 'break-word' }}>
            {item}
          </li>
        ))}
      </ListTag>
    );
  }

  return (
    <div
      style={{
        fontSize: 11.5,
        lineHeight: 1.55,
        color: 'var(--fg-default)',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      }}
    >
      {section.text}
    </div>
  );
}
