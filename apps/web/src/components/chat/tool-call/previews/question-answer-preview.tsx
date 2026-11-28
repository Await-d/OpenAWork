import type { QuestionAnswerItem } from '../shared/question-answer-view.js';

/**
 * 提问工具**已结算**后的只读回看卡。
 *
 * 只负责渲染（解析在 `shared/question-answer-view.ts`）：历史会话没有待答面板，
 * 这张卡是「当时问了什么、用户选了什么」的唯一依据，所以两个信息都要显式表达——
 * 问题用强色（`--fg-strong`）压在首行，答案用 accent 色的 ✓ chip，与「主强调只用于
 * 选中 / active 态」的 token 约定一致（灰色 chip 会被读成标签，看不出这是用户的决定）。
 *
 * 多题时补序号：题干往往很长，没有序号时跨题对照要靠重读整句。
 *
 * **序号的摆放方式不是排版细节**：它决定答案区从哪开始。序号必须是 item 的**独立 grid 列**
 * （而不是塞进题干的 flex 行），题干与答案才会自动共享同一左列。塞进题干行时，序号把
 * 题干右推 24px 而答案仍贴 item 左边，chip 会比题干向左凸出整整一个序号宽，形成两条
 * 左对齐线——视觉上答案反而不像属于这道题。`auto` 列宽也让两位数题号自然撑开，无需
 * 用魔法 padding 猜「序号多宽」。
 */
export function QuestionAnswerPreview({ items }: { items: QuestionAnswerItem[] }) {
  const showIndex = items.length > 1;
  return (
    <div className="question-answers">
      {items.map((item, index) => (
        <div
          className="question-answer-item"
          data-indexed={showIndex ? 'true' : undefined}
          key={`${item.question}-${index}`}
        >
          {showIndex && (
            <span className="question-answer-index" aria-hidden="true">
              {index + 1}
            </span>
          )}
          <div className="question-answer-body">
            <span className="question-answer-q">{item.question}</span>
            {item.answers.length > 0 ? (
              <div className="question-answer-values">
                {item.answers.map((answer) => (
                  <span className="question-answer-chip" key={answer}>
                    <span className="question-answer-check" aria-hidden="true">
                      ✓
                    </span>
                    {answer}
                  </span>
                ))}
              </div>
            ) : (
              <div className="question-answer-empty">（未作答）</div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
