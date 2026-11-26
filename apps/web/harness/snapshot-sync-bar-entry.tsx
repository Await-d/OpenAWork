/**
 * 会话切换同步提示的 harness 入口。
 *
 * 覆盖 jsdom 覆盖不到的三件事：
 * 1. **真实布局**：提示条是 composer 上方状态栈里的**文档流**块（不再是浮层），
 *    375 视口下 nowrap 文案不溢出、不横向撑破，且落在「消息区」与「composer」之间；
 * 2. **真实样式解析**：背景 / 边框用的 `color-mix(in oklch, …)`，只有真实引擎能算成
 *    具体色值（jsdom 里 `getComputedStyle` 一律返回空串，等于没验证）；
 * 3. **高度过渡**：展开把 composer 推下「条高」，收起后 composer 回到原位。
 *
 * 页面刻意用内联字面量搭骨架（不引入 chat 布局），只渲染被测的真实组件。
 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatSnapshotSyncBar } from '../src/components/chat/session/chat-snapshot-sync-bar.js';
import { SessionRunStateBar } from '../src/components/conversation-runtime/views/session-run-state-bar.js';
import { ChatScrollBottomButton } from '../src/components/conversation-runtime/views/scroll-bottom-button.js';
import '../src/index.css';

const noop = () => undefined;

/** 模拟 `ChatConversationView` 的纵向列：消息区（flex:1）+ 状态栈 + composer。 */
const COLUMN_STYLE = {
  background: 'var(--bg-base)',
  border: '1px solid var(--border-subtle)',
  borderRadius: 12,
  display: 'flex',
  flexDirection: 'column',
  height: 420,
  overflow: 'hidden',
  position: 'relative',
  width: '100%',
} as const;

const MESSAGE_REGION_STYLE = {
  alignItems: 'center',
  background: 'var(--bg-overlay)',
  color: 'var(--fg-subtle)',
  display: 'flex',
  flex: 1,
  fontSize: 12,
  justifyContent: 'center',
  minHeight: 0,
  overflow: 'hidden',
} as const;

const COMPOSER_STYLE = {
  alignItems: 'center',
  background: 'var(--bg-base)',
  borderTop: '1px solid var(--border-default)',
  color: 'var(--fg-default)',
  display: 'flex',
  flexShrink: 0,
  fontSize: 12,
  height: 96,
  justifyContent: 'center',
} as const;

/**
 * 状态栈场景：`pending` 可切换，脚本据此测量展开 / 收起两个方向的 composer 位移。
 *
 * 不把状态塞进 `window` 全局：页面通过 DOM 属性与文本暴露，验收脚本从 DOM 读，
 * 避免为一个夹具引入跨文件全局状态。
 */
function ComposerStackScene() {
  const [pending, setPending] = useState(true);

  return (
    <section style={{ marginBottom: 16 }}>
      <h2 style={{ fontSize: 12, margin: '0 0 8px' }}>
        composer 上方状态栈（缓存已上屏 · 快照未到）
      </h2>
      <div data-testid="conversation-column" style={COLUMN_STYLE}>
        <div data-testid="message-region" style={MESSAGE_REGION_STYLE}>
          消息区
        </div>
        <ChatSnapshotSyncBar pending={pending} />
        {/* 真实的同栈邻居：验证「两条提示是否同一套形态」只能靠真实组件同屏对比。 */}
        <SessionRunStateBar checkpointCount={2} status="running" />
        <div data-testid="composer" style={COMPOSER_STYLE}>
          composer
        </div>
      </div>
      <button
        data-testid="toggle-pending"
        onClick={() => {
          setPending((previous) => !previous);
        }}
        style={{
          background: 'var(--bg-overlay)',
          border: '1px solid var(--border-default)',
          borderRadius: 8,
          color: 'var(--fg-default)',
          cursor: 'pointer',
          fontFamily: 'inherit',
          fontSize: 12,
          marginTop: 8,
          padding: '6px 12px',
        }}
        type="button"
      >
        切换 pending
      </button>
    </section>
  );
}

/** 三种底部入口状态：定位 / 流式新内容 / 快照并入后的 N 条新消息。 */
const BUTTON_CASES = [
  { count: 0, key: 'locate', label: '定位最新对话', pending: false, streaming: false },
  { count: 0, key: 'follow', label: '有新内容 · 恢复聚焦', pending: true, streaming: true },
  { count: 7, key: 'count', label: '7 条新消息', pending: true, streaming: true },
] as const;

function ScrollButtonScenes() {
  return (
    <section>
      <h2 style={{ fontSize: 12, margin: '0 0 8px' }}>底部入口文案</h2>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        {BUTTON_CASES.map((item) => (
          <div
            key={item.key}
            data-testid={`button-scene-${item.key}`}
            style={{
              background: 'var(--bg-base)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 12,
              height: 120,
              minWidth: 0,
              overflow: 'hidden',
              position: 'relative',
              width: 'min(100%, 320px)',
            }}
          >
            <ChatScrollBottomButton
              hasPendingFollowContent={item.pending}
              onScrollToBottom={noop}
              pendingNewMessageCount={item.count}
              streaming={item.streaming}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('同步提示验收缺少挂载点');
createRoot(root).render(
  <main style={{ padding: 16 }}>
    <ComposerStackScene />
    <ScrollButtonScenes />
  </main>,
);
