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
                   pinned-question-*：顶部「当前提问」固定条，判据在 pinned-question-geometry.ts（纯函数、零 DOM；
                   零锚点挂载时用宿主 resolveMessageOrder 走「已遮住行→其前最近一轮」兜底），
                   测量与跳转在 use-pinned-question-turn.ts，挂载壳是 chat-pinned-question-layer.tsx）
```

## 依赖约束（关键）

- ❌ **禁止** import `pages/chat-page/conversation/**`（产品装配层）
- ❌ **禁止** import `pages/team/conversation/**`（产品装配层）
- ❌ **禁止** import `pages/team/runtime/**`（team 业务壳）
- ✅ **允许** import `@openAwork/*`（平台层）、React、本目录内其他模块
- ⚠️ **type-only** 例外：可保留对 `pages/dialogue-mode.ts` 的 type 引用（DialogueMode 是普适 string union）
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
- **`getMessages` 必须读同步真相，不能读渲染期闭包快照**：流层用它判定「这个
  `toolCallId` 是否已随某轮提交进历史」（`stream/use-conversation-stream.ts` 的
  `alreadyCommitted`），据此决定 `tool_result` 要不要在当前 `segments` 插占位段。
  `closeCurrentStreamingRoundIntoMessage` 的提交是**异步 state 更新**，同一轮更晚到达的
  `tool_result` 若读不到那条消息，占位段就会被 push 进**下一轮**的 segments ——
  界面上表现为「同一条消息内，上一轮的工具卡跑到新一轮正文里」，刷新后消失（刷新走服务端
  快照，所以只有盯着看的那个客户端才看得到）。chat 侧以 `use-chat-conversation-state.ts`
  的 `messagesRef` 为真相源（`setMessages` 包装先同步写 ref、再把值交给 React）。
  **team 侧尚未传 `getMessages`**（`use-team-conversation-state-streaming.ts`），该判定恒为
  false，属已知缺口。回归：`stream/use-conversation-stream.round-boundary.test.tsx` 的
  「切轮提交之后才到达的上一轮 tool_result…」与它的对照用例。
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
