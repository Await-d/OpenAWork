/**
 * 「思考过程」折叠占位行（`HiddenReasoningNotice`）的单行形态验收 harness（真实 Chromium）。
 *
 * 覆盖 jsdom 覆盖不到的部分：预览是否**真的**被截断成一行（`min-width: 0` +
 * `text-overflow: ellipsis` 在真实 flex 链里的效果）、整行高度是否等于一行、
 * 以及右侧是否把内容列撑出边界。断言由同目录 `verify-reasoning-notice-one-line.ts` 执行。
 *
 * 运行方式见同目录 `README.md`（需 dev server 已在 127.0.0.1:5173 运行）。
 */
import { createRoot } from 'react-dom/client';
import type { ChatMessage } from '../src/components/conversation-runtime/messages/support.js';
import { renderChatMessageContentWithOptions } from '../src/components/chat/session/ChatPageSections.js';
import { useDisplayPreferencesStore } from '../src/stores/settings/display-preferences.js';
import '../src/index.css';
import '../src/components/chat/message/chat-message.css';

document.documentElement.dataset.theme = 'carbon';
document.documentElement.dataset.mode =
  new URLSearchParams(location.search).get('mode') === 'light' ? 'light' : 'dark';
// 折叠占位行只在「关闭显示 AI 的思考过程」时渲染（生产默认是开启）。
useDisplayPreferencesStore.setState({ showReasoningBlock: false });

/** 远超 680px 内容列的一句：必须被省略号收尾，而不是把列撑宽。 */
const LONG_LINE =
  '我在核对服务端渲染与客户端渲染的分支判断，先确认入口参数是否已经带上会话 id，再决定要不要退回旧的占位提示路径，最后把这句话写得足够长以确保它必然溢出内容列并且被迫截断成一行。';

function reasoningMessage(id: string, text: string): ChatMessage {
  return {
    id,
    role: 'assistant',
    content: '',
    parts: [{ id: `${id}-reasoning`, type: 'reasoning', text }],
    reasoningBlocksEndedFlags: [true],
  };
}

const CASES: ReadonlyArray<{ id: string; text: string }> = [
  { id: 'long', text: LONG_LINE },
  { id: 'multi', text: '先读入口。\n再确认分支。\n最后一句：把预览换成最新一句话。' },
  { id: 'expandable', text: '第一段思考。\n第二段思考，展开后应看到完整正文。' },
];

function HarnessApp() {
  return (
    <div className="harness-root">
      <div className="harness-column" data-testid="column">
        {CASES.map((testCase) => (
          <div key={testCase.id} data-case={testCase.id}>
            {renderChatMessageContentWithOptions(reasoningMessage(testCase.id, testCase.text), {
              presentationMode: 'chat',
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('harness 缺少 #root 挂载点');
}
createRoot(rootElement).render(<HarnessApp />);
