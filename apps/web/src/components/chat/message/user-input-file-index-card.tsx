import { useState } from 'react';
import { formatUserInputFileBytes, type UserInputFileMeta } from '@openAwork/shared';
import { CollapsibleUserContent } from './collapsible-user-content.js';

/**
 * 用户长输入「文件索引」卡。
 *
 * 网关在落库时把超长用户正文写成工作区文件，并在 text part 上挂
 * `metadata.userInputFile`（原文仍在 part.text 里）。消息气泡展示这张卡说明
 * 「内容已转成文件索引、模型按需用 read 工具读取」，但**原文内容默认展开可见**
 * （限高滚动），避免用户只看到路径 / 体量却看不见自己发出去的内容；需要精简时
 * 可点「收起原文」，收起后保留开头摘录。
 *
 * 与 `CollapsibleUserContent` 的折叠不同：折叠只是把原文收起来，卡片是把**索引**
 * 显式摆出来（路径 / 体量 / 章节），两者承载的语义不同。
 */
export function UserInputFileIndexCard({
  meta,
  content,
}: {
  meta: UserInputFileMeta;
  content: string;
}) {
  const [showOriginal, setShowOriginal] = useState(true);

  return (
    <div className="chat-user-input-file-index" data-testid="user-input-file-index">
      <div className="chat-user-input-file-index-header">
        <span className="chat-user-input-file-index-badge">文件索引</span>
        <span className="chat-user-input-file-index-path" title={meta.path}>
          {meta.path}
        </span>
      </div>
      <div className="chat-user-input-file-index-meta">
        {meta.chars.toLocaleString()} 字符 · {meta.lines.toLocaleString()} 行 ·{' '}
        {formatUserInputFileBytes(meta.bytes)}
      </div>
      <p className="chat-user-input-file-index-hint">
        输入内容较长，已自动保存为工作区文件；模型只收到这份索引，会按需用 read
        工具读取原文以节省上下文 token。
      </p>
      {meta.outline.length > 0 ? (
        <ul className="chat-user-input-file-index-outline">
          {meta.outline.map((entry) => (
            <li key={entry}>{entry}</li>
          ))}
        </ul>
      ) : null}
      {!showOriginal && meta.preview.trim().length > 0 ? (
        <p className="chat-user-input-file-index-preview">{meta.preview}</p>
      ) : null}
      <button
        type="button"
        className="chat-user-input-file-index-toggle"
        aria-expanded={showOriginal}
        onClick={() => setShowOriginal((previous) => !previous)}
      >
        {showOriginal ? '收起原文' : '查看原文'}
      </button>
      {showOriginal ? (
        <div className="chat-user-input-file-index-original">
          <CollapsibleUserContent content={content} />
        </div>
      ) : null}
    </div>
  );
}
