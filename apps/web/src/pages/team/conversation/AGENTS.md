# team/conversation · team 端对话装配

> team 产品独占的对话视图 + state hook + team-only chrome（TeamSubstateProgressBar / TeamSessionHeader / TeamSessionEmptyState）+ 提交路由（stream / inbound / handoff）。

## 产权

- **所属人**：team 产品（TeamPageV2.tsx / ConversationArea / LayerConversationDrawer 等业务壳）
- **演进策略**：可自由演进，不受 chat 端约束。

## 目录约定

```
team/conversation/
├── TeamConversationView.tsx              对话视图入口（adapter 壳，调 useTeamConversationState）
├── TeamConversationLayout.tsx            哑视图层（消息列表 + composer + chrome slots，是 ChatConversationView 的独立副本）
├── use-team-conversation-state.ts        state hook
├── team-handoff-event-groups.ts          handoff → 消息流「交接事件行」叠加层群组（demo `.handoff-event`）
├── submit/                               提交路由
│   ├── team-submit-router.ts             resolveTeamSubmitStrategy（stream / inbound / handoff）
│   └── team-submit-router.test.ts
└── extras/                               team-only 装饰组件
    ├── TeamSessionEmptyState.tsx
    ├── TeamSessionHeader.tsx
    ├── TeamSubstateProgressBar.tsx
    ├── TeamCurrentStateCard.tsx          顶部「当前步骤 / 卡点」卡（demo `.current-state-card`）
    ├── team-current-state.ts             当前步骤 / 卡点聚合纯函数（失败 / 澄清 / 卡住 / 阶段进度）
    ├── use-team-current-state.ts         上面纯函数的 store 订阅 hook（5s 刷新「最后活动」）
    ├── TeamMultiLayerCardWall.tsx        「角色窗口墙」：一个角色实例一张卡的层级泳道
    ├── team-layer-messages.ts            LayerMessages 契约 + 生命周期装配纯函数
    ├── card-wall-expanded-state.ts       卡片展开态的 localStorage 持久化（按会话分键）
    ├── TeamRuntimeNoticeCard.tsx         「运行时失败 / 异常提示」结构化卡片（标题 + 原因 + 下一步 + 可折叠技术详情）
    ├── team-runtime-notice.ts            上面卡片的解析纯函数（⚠️ PM1 规划未能完成 / ❌ 层任务执行失败 …）
    └── TeamMultiLayerFeed.tsx            与卡片墙并列的合并消息流视图
```

## 当前步骤 / 卡点（TeamCurrentStateCard）

- **顶部状态位的分工**：`team-conversation-view-top-bar.tsx` 在接待层按状态二选一 ——
  运行正常 / 已完成 / 断连 → 一行式 `TeamRunStateBanner`；`isTeamCurrentStateBlocked`
  （`failed` / `waiting` / `stalled`）→ `TeamCurrentStateCard`，把「卡在哪一层 + 完整原因 +
  下一步 + 五层阶段进度」一次讲清楚。其它层仍在 `TeamSubstateProgressBar` 下方补卡。
- **失败原因必须走 `humanizeTeamFailureReason`**：handoff 里存的是
  `planning-generation-failed: <原因>；需要用户介入` / `pm1 层任务执行失败：…` 这类内部串；
  卡片与卡片墙的失败条都先还原成面向用户的文案，且**不做单行省略**：默认最多两行，
  超长时提供「展开完整原因」完整换行展示，避免把顶部卡撑满整屏。
- **新一轮活跃 handoff 优先于上一轮失败**：`buildTeamCurrentState` 只在失败 handoff
  不早于当前作用域最新活跃 handoff 时才把它当「当前卡点」；否则用户重新发送需求、
  新任务已经在跑，顶部仍停在失败卡，看起来像对话无法继续。
- **卡片刻度与内容列同轴**：`TeamCurrentStateCard` 外层按与滚动区一致的水平内边距居中，
  卡片 `maxWidth` 取 `TEAM_CONVERSATION_COLUMN_MAX_WIDTH`（860），不再横跨整屏与
  居中的消息列 / composer 错位。
- **作用域只看当前会话子树**：`collectTeamScopedHandoffs` 先 `collectSessionScope`，再用
  handoff 端点做传递闭包扩展（层级节点未 hydrate 时也能顺着链路找到下游）；`reviewDispositionHandled`
  的失败与回退墓碑窗口内的 handoff 不计入卡点。

## 运行时提示卡片（TeamRuntimeNoticeCard）

- 网关写入会话的失败 / 异常提示（`⚠️ PM1 规划未能完成，已停止自动重试。`、`❌ executor 层任务执行失败：…`、
  编排 LLM 失败的 ack）不再铺成 markdown 文字墙：`parseTeamRuntimeNotice` 把「标题 / 原因 / 下一步 /
  提示 / 技术详情」解析成结构体，`TeamRuntimeNoticeCard` 渲染成卡片（技术详情默认折叠）。
- **接入点有两处**：`build-team-message-entries.tsx`（主对话 renderContent）与
  `team-message-content.tsx`（卡片墙 / feed 的 `TeamMessageBody` + `TeamRichTextContent`）；
  `getTeamRichTextPreviewText` 对提示消息取「标题 · 原因」作为折叠态一行预览。
- **解析必须保守**：只有 emoji 开头且首行是失败 / 异常语境，或带 `**原因**` / `**下一步**` / `**建议**`
  结构化标记的消息才命中；普通回复与普通带 emoji 的回复原样走 markdown。
- **失败原因走 `humanizeTeamFailureReason`**（与 `TeamCurrentStateCard` 同口径），`❌ <layer> 层任务执行失败`
  的层名统一翻译成中文层名（`executor` → 执行层）。

## 交接事件行（handoff-event 叠加层群组）

- 消息流里的 `接待层 → 规划层 · 失败/已完成/进行中` 一行，由 `team-handoff-event-groups.ts`
  从当前会话作用域的 handoff 生成，走 `ChatRenderGroup` 的 `handoff-event` 变体
  （与 `subagent-notice` / `dispatch-card` 同一套按 `createdAt` 插入算法），**不进入
  `ChatMessage[]`**；渲染组件是 `components/chat/message/handoff-event-row.tsx`。
- `createdAt` 取 `startedAt ?? updatedAt`（保证状态跃迁时位置稳定）；默认最多保留最近 40 条。

## 角色窗口墙（TeamMultiLayerCardWall）的几个硬约束

- **稀疏层级并排**：接待层与规划层（`COMPACT_LANE_LAYERS`）几乎只会有一个实例，实例数 ≤1 时
  并到同一行左右各占一半（单元格带 `data-compact-lane`），实例 ≥2 自动回落为整行泳道。
  并排只是布局合并，层级顺序（文档流）仍是 reception → pm1 → …，不改变泳道语义。
  但并排的单元格 basis = `CARD_WIDTH`：**两半各自都要放得下一张同宽卡片才并排**，
  面板不够宽时自动折成上下两行 —— 否则上半屏 280px、下半屏 560px 两种卡型会同时出现在一屏里。
- **卡片是「基准宽 + 等分剩余 + 上限」**：`CARD_WIDTH = 336` 是 flex-basis（不是硬宽度），
  泳道内 flex-wrap 折行、剩余横向空间由卡片等分吸收，单卡上限 `CARD_MAX_WIDTH = 448`。
  不要再写死一个 px 宽度：窄面板会挤、宽面板会留大片空白。
  但**高度**必须是定值（折叠态 `COLLAPSED_BODY_HEIGHT`）—— 高矮不齐会把墙面拉成参差的便签墙。
- **折叠态只显示「最新一条消息的一行」**：走 `getTeamMessagePreviewText` 的纯文本预览
  （去 markdown 标记、归纳 JSON、单行省略），不渲染 markdown、不显示角色标签与时间戳 ——
  这些细节只在展开态出现。`COLLAPSED_BODY_HEIGHT` 就是这一行的高度，不要再加回去。
- **卡片边界靠背景层级 + `--shadow-sm`，不描边**：高亮 / 终态用内描边
  （`boxShadow: inset 0 0 0 1px …`）。不要写 `borderStyle: 'dashed'` —— 没同时给 borderWidth
  时浏览器会按默认 `medium` 渲染成 3px 粗虚线，和「活着」的卡片对比会非常刺眼。
- **按钮不要写内联 `background`**：内联样式优先于 CSS，会直接压掉 `.team-v2-control` 的
  hover / active / focus-visible 规则，按钮就退化成「点了没反馈」的静态色块。
  底色交给 `team-v2-control--surface` 变体，见 `runtime/styles/team-runtime.css`。
- **泳道 meta 必须保持单一文本节点**：testing-library 的 `getNodeText` 只拼接**直接文本子节点**，
  把「第 N 层」「主会话所在层」拆进不同 `<span>` 会让 `/第 4 层.*主会话所在层/` 之类的既有断言直接失效。
- **底栏只放动作**：消息条数在身份头副行；底栏不要再放一个和头部按钮同义的「展开 / 收起」。

- **终态展示**：实例结束/关闭后卡片**不消失**，切终态展示态（已完成/已失败/已取消 + 结束时间）。
  判定「结束」只能走 handoff 记录（`sessions.state_status` 表达不了结束），且：
  - 归属只能用 `handoff.toSessionId` —— 回落 `sessionId` 会把上游接待层根会话误标成已取消；
  - 一个实例可能有多条 handoff（回收重试），只有最近一条是终态才算结束。
    两条规则都在 `team-layer-messages.ts` 的纯函数里，改动前先看它的注释。
  - ⚠️ **装配层必须把 lifecycle 挂上去**：`buildTeamConversationMultiLayerMessages` 的
    `lifecycleFields(...)` 是终态卡片的唯一数据入口，漏挂则整段功能静默失效
    （卡片永远「已就绪」、`endedInstanceCount` 恒 0）。由 `team-conversation-view-multi-layer.test.ts` 守卫。
- **权限条放在消息区之外**：折叠态消息区只有约 3 行高且 `overflow: hidden`，权限条塞进消息流
  会被直接裁掉；权限请求是必须被看见、必须被处置的。
- **权限按 `sessionId` 归位**：网关恢复接口返回整棵子树的待处理权限，不过滤就会在每张卡片上
  重复渲染同一个请求。
- **`onOpenSession` 由外壳注入**：卡片墙不猜「打开完整会话」意味着什么。外壳（TeamPageV2）
  实现为打开底部 `LayerConversationDrawer` 并聚焦该实例，刻意**不**切 `selectedTeamId` ——
  角色实例是子会话，通常不在 `workspaceGroups` 里，切过去会破坏整页 runtime 的作用域不变式。
- **消息区带 `data-testid="team-card-message-body"`，不要删**：真实浏览器验收靠它定位滚动容器。
  React 会把 `overflowX` + `overflowY` 合成 `overflow: hidden auto` 简写，harness 里用
  `div[style*="overflow-y"]` 匹配会拿到 0 个元素 —— 曾因此把「已贴底」误判成「贴底失效」。
- **贴底必须能追上「迟到增长」**：`useStickToBottom` 的两段 rAF 只覆盖「本轮提交完成」，
  而卡片正文走 `MarkdownMessageContent`（代码块高亮 / 表格 / 图片是提交之后异步补的）。
  只靠 rAF 时 `scrollTop` 会落在一个偏小值上，内容撑高后视口停在中间 ——
  用户看到被截断的旧内容，表现为「展开卡片看不到最新消息」。
  因此额外挂 `MutationObserver`（下一帧再贴一次底，仍受 `pinnedRef` 门控）。
  回归分工：**「迟到增长」由 `extras/use-stick-to-bottom.test.ts` 直接构造 mutation 守卫**
  （harness 的夹具是同步渲染的纯文本，没有迟到增长，它只能证明「展开后被贴到底」）。

## 实时性：子会话（各层级）的消息怎么追上

- **子会话不享受「当前会话」那条流**：主会话的 `startStream` / `attach` 只推当前会话的
  `text_delta`。各层级角色的输出走 multi-attach SSE（`stores/team/use-multi-session-attach.ts`，
  按 `useLayerStore` 里 running 的节点建连，**并发上限 3**），没连上的走快照轮询兜底。
- **子会话 handler 不做层级白名单**：`role_layer` 合法值是
  `user / reception / pm1 / pm2 / executor / tester / reviewer`。历史实现只放行
  pm1/pm2/executor/reviewer，于是 `tester` 与 `user` 层的实时输出被静默丢弃。
  `childSessions` 本身已只含子会话，不需要再按层级筛。
- **`done` / 终态 error 必须清理流式占位**：`text_delta` 累积出的那条 `streaming:<sessionId>`
  只在本地存在。丢掉 `done` 会让卡片一直显示「正在生成」+ 半截文本，直到某次快照覆盖它。
  现在终态分支先本地摘掉占位、再拉一次权威快照。
- **非正文内容事件按窗口合并刷新**：`tool_call_delta` / `tool_result` / `tool_progress` 不在客户端
  重建（正文只有快照里才有），但完全不刷新会让卡片停在旧内容上。
  走 `TEAM_CHILD_SESSION_REFRESH_DEBOUNCE_MS`（600ms）合并成一次 `reload()`。
- **轮询在流式期间降频而不是停摆**：`use-team-conversation-state-snapshot.ts` 的轮询在
  `multiAttachActive && streaming` 时用 `TEAM_CONVERSATION_ACTIVE_POLL_INTERVAL_MS`（5s）而不是
  直接跳过。跳过会让「主对话在动、层级卡片不动」——只要当前会话在流式（团队协作里几乎全程），
  子会话落库的工具调用与消息边界就永远回不来，用户只能刷新页面。

## dual 布局的宽度口径

- **主对话区按比例分配，禁止 px 上限**：`resolveTeamConversationMainPanelStyle('dual')`
  返回 `flex: 1 1 55%`（+ `minWidth: 360` 兜底），侧栏 `flex: 1 1 45%`。
  历史实现是 `clamp(360px, 55%, 640px)` —— 1920 视口下容器约 1670px，主对话只剩 640px（38%），
  侧栏吃掉 62%，**主次颠倒**：用户真正在打字、读回复的地方被挤成一条窄带，
  角色窗口墙无论几张卡片都占满剩余宽度。回归：`team-conversation-view-helpers.test.ts`
  与 `harness/verify-team-card-wall.ts` 的 `[dual]` 用例（断言主对话 ≥ 50%）。
- **并排单元格与卡片共用上限**：`COMPACT_CELL_STYLE` 的 `maxWidth` 必须等于
  `CARD_MAX_WIDTH`，两者不一致时卡片会在单元格里左对齐、右侧留一条死空白
  （实测 1030px 面板下每格留 57px）；剩余空间交给 `COMPACT_ROW_STYLE` 的 `space-between`。

## 合并 feed（TeamMultiLayerFeed）的排序与渲染口径

- **排序只有一处**：`extras/TeamMultiLayerFeed.tsx` 的 `resolveRawListOrdering(layers)`
  （纯函数，导出仅供单测）。规则：**层内以数组下标为准**（时间戳不参与层内重排）；跨层按
  _可比时间戳_ 交错（数字毫秒或 ISO 走 `conversation-runtime/messages/message-coercion.ts`
  的 `getComparableCreatedAt`，不可比即 `undefined`）；缺失时间戳**继承本层前一条**有效值，
  不得回落成 `0` 被顶到最前；平局用 `(layerIndex, inLayerIndex)` 给出全序。
  ⚠️ 层与层之间**没有全局时间线**（`messages` 只保证层内有序），别把跨层顺序当因果或时序证据。
- **直播占位钉在本层末尾**：流式占位消息的排序键取自本层末条的有效时间戳 + 层内下标排层尾，
  **不要**用 `Date.now()`（那会让它在每次重算时都被顶到全列表最底，并让 `useMemo` 每帧失效）。
- **侧栏「最新一条」与 feed 同序**：`TeamConversationLayerSidePanel.tsx` 的
  `findLatestFinalizedAssistantId` 复用 `resolveRawListOrdering` 的结果倒扫，不要另写一套
  "按 layers 数组顺序"的判定，否则侧栏豁免折叠的那条和 feed 显示的末条会不一致。
- **直播消息必须走流式渲染分流**：`rawListToEntries` 对 `status === 'streaming'` 的消息用
  `renderStreamingChatMessageContentWithOptions`（与 `build-team-grouped-message-entries.tsx`
  同口径）。若统一走非流式分支，流式期间会重新命中围栏块折叠 → 卡片墙/feed 自己的贴底会停。
- **折叠豁免**：流式期间与"最新一条已完成助手回复"都不折叠长内容（见
  `components/chat/markdown/fold-policy.ts` 的 `FoldDisabledContext`）；team 主对话视图已通过
  `LatestAssistantMessageContext` 获得同样豁免，侧栏 feed 由上面那条 provider 提供。

## 依赖约束（关键）

- ❌ **禁止** import `pages/chat-page/**`（chat 是平级产品，不互引）
  - **历史例外：现存 5 条，全在运行路径上，没有一条是死代码**（2026-11-28 实测清点）

    | #   | 跨引                                                                                 | 文件:行                                                              | team 端真实用途                                                                                   |
    | --- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
    | 1   | `pages/chat-page/conversation/views/history-edit-dialog` → `HistoryEditInlineEditor` | `TeamConversationLayout.tsx:59`                                      | 「编辑重发」原位编辑器（见下 §1）                                                                 |
    | 2   | `pages/chat-page/conversation/views/retry-mode-dialog` → `RetryModeDialog`           | `TeamConversationLayout.tsx:60`                                      | 「重试」弹窗（见下 §1）                                                                           |
    | 3   | `pages/chat-page/conversation/composer/prepare-standard-chat-send-input`             | `TeamConversationView.tsx:34`（用点 `:356`）                         | **提交主路径**：组装标准发送入参（附件 / 图片 / 文本规整），`dispatchTeamText` 之前必过           |
    | 4   | `pages/chat-page/conversation/settings/resolve-chat-thinking-request`                | `use-team-conversation-state-streaming.ts:29`（用点 `:199`、`:354`） | 把 thinkingEnabled / reasoningEffort 归一成请求参数，两条起流路径共用                             |
    | 5   | `pages/chat-page/mode/dialogue-mode` → `DialogueMode`                                | `TeamConversationLayout.tsx:48`                                      | type-only；`dialogueMode` prop 与 `welcomeScreen.onSelectMode` 的类型来源（team 恒传 `"coding"`） |

    **§1 两个对话框不是 chat 遗留物，禁止随 chat 重构一并清理**——删了等于掐掉 team 的编辑重发 / 重试：

    | 环节       | 位置                                                                                                                                                                               |
    | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | 状态源     | `team-conversation-view-composer-actions.ts:171`（`historyEditPrompt`）/ `:172`（`retryPrompt`），都是 `useState<T \| null>(null)`                                                 |
    | 置非空     | 同文件 `:376`（user 消息「编辑重试」→ `setHistoryEditPrompt`）/ `:392`（assistant 消息「重试」→ `setRetryPrompt`），入口在 `useTeamConversationViewEntryActions.buildEntryActions` |
    | 透传       | `TeamConversationView.tsx:798` / `:802`                                                                                                                                            |
    | 渲染       | `TeamConversationLayout.tsx:596`（`groupsWithHistoryEdit` 内联编辑器）/ `:669`（`<RetryModeDialog open={retryPrompt !== null}>`）                                                  |
    | 落库副作用 | 弹窗回调 → `truncateAndResend` → `sessionsClient.truncateMessages`（同文件 `:181`）                                                                                                |

    两个弹窗的「分支」动作是**可选 prop**（`onCreateBranchFromHistoryEdit` / `onRetryBranch`），
    `TeamConversationView` 刻意不传 ⇒ 分支按钮在 team 端不渲染。这是**能力裁剪**，不是「整个对话框不渲染」。
    旧版文档把这条能力裁剪错写成了「对话框不会渲染」，结论反了：`historyEditPrompt` / `retryPrompt`
    由 `useState` 持有，用户点消息动作就会置非空，对话框如实渲染。

    已消除的跨引：`pages/chat-page/conversation/render/image-edit-reference-artifacts` 的 type 跨引**已不存在**。
    team 侧只剩字符串 prop `selectedImageEditReferenceArtifactId`（`TeamConversationLayout.tsx:291`、`:893`），
    由 `TeamConversationView.tsx:815` 传 `null` —— 普通 prop，不构成模块依赖，别把它当跨引再登记回来。

    **这份清单由机器守卫**：`conversation/team-chat-page-cross-imports.test.ts` 扫描 `pages/team/**`
    的 `pages/chat-page/**` import，断言「实际集合 == 上表 5 条」且上表 5 条路径都还出现在本文件里。
    新增 / 删除跨引而不改本段，测试会红——这条守卫存在的理由就是本段曾漂移（登记 3 条，实际 5 条）。

    彻底剥离的前提是先有 team 自己的实现（尤其是 #3 提交主路径），属跨目录决策，
    见 `.agentdocs/workflow/team-backlog.md` 的「需要人工决策」。

  - **已下沉的协议工具（不再跨引）**：
    - `groupChatRenderEntries` → `components/conversation-runtime/messages/group-render-entries.ts`
    - scroll 常量 → `components/conversation-runtime/scroll/scroll-constants.ts`

- ✅ **允许** import `components/conversation-runtime/**`（共享协议层）
- ✅ **允许** import `components/chat/**`（共享 atoms：UnifiedComposer / ChatMessageGroupList / InlineQuestionPanel / chat-search-overlay 等）
- ✅ **允许** import `pages/team/**`（同产品的 team runtime / shell / tabs / stores）

## 演进规则

- 增加 team-only feature（handoff 卡片 / 层级折叠 / agent 泳道等）：
  - 改动只发生在本目录与 `pages/team/runtime/`
  - 不需要通知 chat
- 提交路由调整（stream / inbound / handoff 之间增加新 messageType）：
  - 在 `submit/team-submit-router.ts` 添加新 case，并加 `team-submit-router.test.ts` 测试
  - 同步检查 `useTeamConversationState.submitInbound` 类型是否需要扩展（取决于 backend 是否落地新 inbound type）
- 改动协议层（流式 / 滚动 / attach）：
  - 只能在 `components/conversation-runtime/` 改，不要 fork 一份到本目录
  - 同步通知 chat

## 关联文档

- `docs/chat/chat-conversation-reuse-plan.md` v1.5 D5 决策
- `docs/architecture/team-architecture-l1-3-streaming-handoff-spec.md` §1.3
