/**
 * `QuestionAnswerPreview` 三视口验收 harness。
 *
 * 用真实浏览器渲染真实组件，覆盖 jsdom 覆盖不到的部分：
 *   - 375px 下长问题题干换行（`word-break: break-word`）不横向溢出
 *   - 多选答案 chip 的 `flex-wrap` 换行与 `max-width: 100%` 截断
 *   - 卡片（`--bg-overlay` + 边框）与 accent chip 的**计算值**确实生效
 *
 * 运行方式见同目录 `README.md`；断言与截图由 `verify-question-answer-preview.ts` 产出。
 */
import { createRoot } from 'react-dom/client';
import { QuestionAnswerPreview } from '../src/components/chat/tool-call/previews/question-answer-preview.js';
import '../src/components/chat/message/chat-message.css';

/** 用户实际遇到的两问两答（终端 PTY 场景）。 */
const TWO_QUESTIONS = [
  { question: '终端 PTY 的修复方向选哪个？', answers: ['网关改用 Bun 运行时（推荐）'] },
  { question: '降级终端的可见性要不要一起加强？', answers: ['加强提示（推荐）'] },
];

/** 单题多选：三个 chip 在 375px 下必须换行而不是撑破卡片。 */
const MULTI_SELECT = [{ question: '要清理哪些产物？', answers: ['缓存', '日志', '临时文件'] }];

/** 长题干 + 长答案：验证两处换行都不溢出。 */
const LONG_TEXT = [
  {
    question:
      '如果网关改用 Bun 运行时，现有基于 better-sqlite3 的同步调用路径需要一并迁移到 bun:sqlite，这个迁移是否要在同一个改动里完成？',
    answers: [
      '同一改动内完成（推荐）—— 否则两种 SQLite 驱动会同时存在于进程里，事务语义与连接生命周期都难以对齐',
    ],
  },
];

const UNANSWERED = [{ question: '这一题当时没有被作答', answers: [] }];

function Case(props: { label: string; caseName: string; children: React.ReactNode }) {
  return (
    <div className="case" data-case={props.caseName}>
      <div className="case-label">{props.label}</div>
      {props.children}
    </div>
  );
}

function Viewport(props: { label: string; width: number }) {
  return (
    <div className="viewport" style={{ width: props.width }} data-viewport={props.width}>
      <div className="viewport-label">{props.label}</div>

      <Case label="多题两问两答（真实场景）" caseName="two-questions">
        <QuestionAnswerPreview items={TWO_QUESTIONS} />
      </Case>

      <Case label="单题多选（三个 chip）" caseName="multi-select">
        <QuestionAnswerPreview items={MULTI_SELECT} />
      </Case>

      <Case label="长题干 + 长答案" caseName="long-text">
        <QuestionAnswerPreview items={LONG_TEXT} />
      </Case>

      <Case label="未作答" caseName="unanswered">
        <QuestionAnswerPreview items={UNANSWERED} />
      </Case>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <>
    <Viewport label="375px" width={375} />
    <Viewport label="768px" width={768} />
    <Viewport label="1280px" width={1280} />
  </>,
);
