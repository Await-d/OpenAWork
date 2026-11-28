/**
 * 固定提问条 · 真实浏览器验收入口
 *
 * 用**真实组件 + 真实 CSS + 真实摘要链路**挂在一个真实的滚动容器里，覆盖 jsdom
 * 测不到的部分：34px 实际高度、`backdrop-filter` 下的盒模型、收起态是否真的不可聚焦、
 * 窄视口是否溢出，以及**超长 / Markdown / 纯图片提问**在条上的最终呈现。
 *
 * 锚点带 `data-role="user"` 与 `data-message-id`（与 `message-row.tsx` 的真实属性一致，
 * 选择器才具有代表性）；摘要走 `resolvePinnedQuestionPreview`，与 `ChatConversationView`
 * 的派生完全同一条路径。
 */
import { useRef } from 'react';
import { createRoot } from 'react-dom/client';

import '../src/index.css';
import { ChatPinnedQuestionBar } from '../src/components/conversation-runtime/views/pinned-question-bar.js';
import {
  PINNED_QUESTION_EMPTY_PREVIEW,
  resolvePinnedQuestionPreview,
} from '../src/components/conversation-runtime/views/pinned-question-preview.js';
import {
  usePinnedQuestionTurn,
  type PinnedQuestionTurn,
} from '../src/components/conversation-runtime/views/use-pinned-question-turn.js';

/** 夹具原始内容（模拟 `message.content` 的真实形态，不是已规范化的摘要）。 */
const RAW_TURNS: Array<{ id: string; content: string }> = [
  {
    id: 'q1',
    content: '现在输入框排队消息只存在浏览器内存里，刷新就没了。我想改成网关落库，你怎么看？',
  },
  // 纯图片消息：`content` 规范化后为空，条上必须落到占位文案而不是空白
  { id: 'q2', content: '![](https://example.test/screenshot.png)' },
  {
    id: 'q3',
    content: [
      '# 报错日志',
      '',
      '```bash',
      'npm run build && node --experimental-strip-types ./scripts/check.ts --strict --verbose --log-level=debug --config=./config/production.json',
      '```',
      '',
      '> 输出：',
      '- `ERR_MODULE_NOT_FOUND`: Cannot find package **xxx**',
      '- 已经试过 `rm -rf node_modules` 和 **重装依赖**，都不行',
      '- 见 [官方文档](https://example.test/docs/build?section=module-resolution) 也没写清楚',
      '',
      '补充上下文：'.repeat(1) +
        '这是一段很长的重复内容，用来模拟用户把整份构建日志粘进输入框的场景。'.repeat(120),
    ].join('\n'),
  },
];

/** 与 `ChatConversationView` 的派生同口径：规范化 + 空值占位。 */
const TURNS: PinnedQuestionTurn[] = RAW_TURNS.map((turn) => {
  const preview = resolvePinnedQuestionPreview(turn.id, turn.content);
  return {
    id: turn.id,
    text: preview.length > 0 ? preview : PINNED_QUESTION_EMPTY_PREVIEW,
  };
});

/**
 * 让每条回复足够长，保证「读回复时提问被顶出去」这个主场景真的成立。
 *
 * 段落数刻意给到 14：三段回复加起来要让滚动区可滚 ≥ 1200px，否则
 * 「滚到第 2 轮 / 第 3 轮」的用例根本滚不过去（曾用 4 段，只能滚 109px，
 * 验证结果里三轮全是 #1）。
 */
function ReplyBlock({ turnId }: { turnId: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, margin: '10px 0 26px' }}>
      {Array.from({ length: 14 }, (_, index) => (
        <p
          key={`${turnId}-${index}`}
          style={{ margin: 0, color: 'var(--fg-default)', fontSize: 13 }}
        >
          这是第 {turnId} 轮的回复段落 {index + 1}。
          长回复会把手边的提问顶出视口，固定条就是为了这种时刻存在的：
          读到中段时仍然知道自己在回答哪一个问题，点一下就能跳回去。
        </p>
      ))}
    </div>
  );
}

function Harness() {
  const scrollRegionRef = useRef<HTMLDivElement>(null);
  const { activeIndex, jumpToTurn } = usePinnedQuestionTurn({
    scrollRegionRef,
    turns: TURNS,
    sessionKey: 'harness',
  });

  return (
    <div style={{ padding: 16, background: 'var(--bg-base)', minHeight: '100vh' }}>
      <p style={{ margin: '0 0 12px', color: 'var(--fg-muted)', fontSize: 12 }}>
        固定提问条验收：向下滚动，提问被顶出容器顶部后条应出现。
      </p>
      <div
        data-testid="pinned-host"
        style={{ position: 'relative', height: 420, borderRadius: 10, overflow: 'hidden' }}
      >
        <ChatPinnedQuestionBar turns={TURNS} activeIndex={activeIndex} onJumpToTurn={jumpToTurn} />
        <div
          ref={scrollRegionRef}
          data-testid="scroll-region"
          style={{
            position: 'absolute',
            inset: 0,
            overflowY: 'auto',
            background: 'var(--bg-base)',
            // 与真实 `chat-scroll-region` 同构：**容器自身带 padding**，内容在下一层
            // 内容列里。留成 `inset: 0` 的裸容器会掩盖「padding 参与滚动坐标」这一类
            // 几何问题（判据用 `getBoundingClientRect()`，padding 会进差值）。
            padding: '14px 18px 0',
          }}
        >
          <div style={{ padding: '0 0 40px' }}>
            {TURNS.map((turn) => (
              <div key={turn.id}>
                <div
                  data-role="user"
                  data-message-id={turn.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'flex-end',
                    color: 'var(--fg-strong)',
                    fontSize: 13,
                  }}
                >
                  {/* 消息本体保持原始内容，条上走的是摘要 —— 两者刻意不同 */}
                  <span style={{ maxWidth: '86%' }}>
                    {RAW_TURNS.find((raw) => raw.id === turn.id)?.content ?? turn.text}
                  </span>
                </div>
                <ReplyBlock turnId={turn.id} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('固定提问条验收缺少挂载点');
createRoot(root).render(<Harness />);
