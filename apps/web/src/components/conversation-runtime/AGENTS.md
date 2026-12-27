# conversation-runtime · 共享协议层

> 单 session 对话的协议层 hooks + 工具，与产品（chat / team）无关。

## 产权

- **所属人**：跨产品共享（chat、team 都依赖）
- **演进策略**：变更需要通知所有消费方；优先做向后兼容。

## 目录约定

```
conversation-runtime/
├── stream/        流式协议（use-conversation-stream / use-coalesced-stream-setters / stream-recovery / stream-usage / streaming-segments / streaming-thinking）
├── attach/        断线重连（use-stream-attach-retry / attach-stream-eligibility / attach-stream-reconnect / attach-stream-reconnect-wiring）
├── reveal/        流式逐字显现节奏（streaming-reveal / use-stream-reveal / think-keyword-detector）
├── scroll/        滚动管理（use-scroll-manager / scroll-alignment / scroll-constants / scroll-follow-state / use-scroll-intent）
├── messages/      消息 / 内容处理（support / reasoning-content / transcript-visibility / context-usage / ordered-id）
├── session/       session 协议（session-runtime / recovery-read-model / permission-auto-respond / inbound-types / sequential-polling）
├── terminals/     终端（terminals-api / use-session-terminals）
├── attachments/   附件 / 检测（attachment-upload / dev-server-detect）
└── views/         共享视图组件（scroll-bottom-button / stream-error-bar / session-run-state-bar / todo-bar /
                   history-edit-dialog + history-edit-attachments + history-edit-inline-editor.css / retry-mode-dialog /
                   pinned-question-*：顶部「当前提问」固定条，判据在 pinned-question-geometry.ts（纯函数、零 DOM；
                   零锚点挂载时用宿主 resolveMessageOrder 走「已遮住行→其前最近一轮」兜底），
                   测量与跳转在 use-pinned-question-turn.ts，挂载壳是 chat-pinned-question-layer.tsx）
```

## 依赖约束（关键）

- ❌ **禁止** import `pages/chat-page/conversation/**`（产品装配层）
- ❌ **禁止** import `pages/team/conversation/**`（产品装配层）
- ❌ **禁止** import `pages/team/runtime/**`（team 业务壳）
- ✅ **允许** import `@openAwork/*`（平台层）、React、本目录内其他模块
- ⚠️ **utils/chat** 共享纯逻辑（如 `DialogueMode`）可引，禁止反向依赖产品 pages
- ⚠️ **utils 例外**：可引 `utils/pending-permission-state`、`utils/chat-session-defaults` 等纯 utils

## 不变量（改动前必读）

- **滚动恢复只有三条路径**（`scroll/scroll-follow-state.ts` 的 `resolveFollowInterrupted` 是唯一裁决处）：
  ① 程序化落点落在 latest 边缘内（`scroll-alignment.ts` 的 `resolveAtLatestEdge`）；
  ② 非程序化位置回到**真正底部**（`distanceToBottom <= CHAT_TRUE_BOTTOM_TOLERANCE_PX`）；
  ③ **显式向下意图**（`seek-latest`：wheel 向下 / 触控朝新内容 / ArrowDown·PageDown·End·Space）
  且落在 latest 边缘内 —— 由 `use-scroll-manager.ts` 的 `handleSeekLatest` 处理。
  向上手势一律走 `leave-latest` 立即挂起。**禁止**引入时间窗口 / 防抖式"忽略若干毫秒内滚动事件"，
  也**禁止**把宽松的 latest 边缘判定开放给非向下意图：那正是历史回归（一个滚轮刻度被静默撤销）的来源。
- **挂起必须要求「位置确实位移」**（`positionMoved`）：非程序化位置 + 未到真正底部，但 `scrollTop`
  自上一次对账以来没有变化 ⇒ 只有**布局**在长（首批内容到达 / 高度重排），不构成用户 / 外部滚动的
  证据，保持原状态、交给自动跟随贴底。ResizeObserver 对账路径显式传 `layoutOnly: true`；
  未知基线按「已位移」保守处理。**禁止**把布局增长当成外部滚动挂起跟随——那会让会话开屏的第一帧
  就把跟随挂掉，慢机 / 后台标签页下永久停在中途。
- **`tool_result` 先到时必须就地占位**：live（`stream/streaming-segments.ts`
  `applyToolResultToStreamingSegment`）与持久化（`messages/trace-codec.ts`
  `partsFromOrderedAssistantContent`）两条路径必须**同序**；匹配不到 `tool_call` 时在**到达位置**
  插入占位 tool 段（`toolName` 回退字面量 `'tool'`，后续同 `toolCallId` 的 `tool_call_delta`
  原地补齐 name/input），**不得**推到数组末尾，也不得静默丢弃。
- **`tool_result` 的「已提交」判定必须用同步真相，两条链路各自实现**：已提交轮次的
  `tool_result`（审批通过后的续跑、`done` 之后迟到 / 重复的事件）归属是那条**历史消息**，
  **不得**在当前 `segments` 里插占位段 —— 否则会多出一条只有工具卡、服务端并不存在的
  幽灵消息，位置还落在后续正文之后；刷新走服务端快照所以看不到它（「只有盯着看才出现、
  刷新就正常」就是这么来的）。
  - **chat 主链路**（`pages/chat-page/hooks/run-send-message.ts`，**ChatPage 实际走的是这条**）：
    `applyStreamToolResult` 收 `committedToolCallIds`（`Set<string>`），在
    `closeCurrentStreamingRoundIntoMessage` 提交后、`liveToolCalls.clear()` **之前**写入。
    **不能**用 React state 判：`setMessages` 是异步提交，同一事件回调里读不到刚提交的消息。
  - **协议层 / team**（`stream/use-conversation-stream.ts` 的 `alreadyCommitted`）：通过
    `config.getMessages()` 读，调用方必须给**同步真相**（`use-chat-conversation-state.ts`
    用 `messagesRef`）。⚠️ 该 hook 目前**没有生产消费方**（ChatPage 走 `runSendMessage`），
    team 用独立版本且未传 `getMessages`，该判定在 team 上恒为 false —— 已知缺口。
  - **`applyStreamToolResult` 必须把 `event.toolName` 透传给
    `applyToolResultToStreamingSegment`**：漏传会让占位段永久渲染成字面量 `tool`
    （协议层那条调用点是传的，chat 这条曾经漏掉）。
  - 回归：`pages/chat-page/conversation/render/apply-stream-tool-event.test.ts` 的
    「已提交 / 未提交」两条用例；`stream/use-conversation-stream.round-boundary.test.tsx`
    的对照用例。
- **高频流式写入必须在协议层合并**：token 级 setter（text / thinking / segments）一律经
  `stream/use-coalesced-stream-setters.ts` 的「每帧至多一次」提交；同一状态的所有写入方必须
  共用同一份 coalesced setter——绕过缓冲直写真实 setter 会与帧提交乱序（旧值覆盖新值）。
  流式帧的消息分组必须保持前缀组对象引用稳定：`messages/group-render-entries.ts` 提供
  `reconcileChatRenderGroups`（前缀复用 + 边界合并）与 `appendRenderEntryToMessageGroups`
  （尾部追加），缓存消费方须成对保存 entries / groups 并校验装饰回调 identity。

## 演进规则

- 协议变更（消息 shape / 流式事件 / 滚动行为等）需要：
  1. 在 PR 描述中列出所有消费方（grep `from '\.\.\/conversation-runtime/'`）
  2. 同 PR 同步更新 chat / team 两侧的 state hook
  3. 确保两侧都有测试覆盖

## 关联文档

- `docs/chat/chat-conversation-reuse-plan.md` v1.5
