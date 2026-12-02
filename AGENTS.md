# OpenAWork — 项目知识库

**生成时间：** 2026-03-21
**提交：** 7c73b44 | **分支：** main
**文档版本：** v2（含构建命令、测试命令、代码风格完整指引）

## 交互语言

- **所有对话必须使用中文**——包括回复、解释、提问、确认等一切交互内容，不得使用英文回复用户。

## 概述

跨平台 AI Agent 工作台：Fastify 网关 + React Web + Tauri 桌面端 + Expo 移动端。
技术栈：TypeScript（严格模式，NodeNext 模块），bun monorepo，Zod 校验，SQLite + Postgres。

## 目录结构

```
OpenAWork/
├── apps/
│   ├── web/          # React SPA（Vite），主要 UI
│   ├── desktop/      # Tauri v2 封装——通过相对导入直接复用 Web 页面
│   └── mobile/       # Expo Router（React Native），聊天 + 会话 + 设置
├── packages/
│   ├── agent-core/   # 核心 Agent 状态机、工具、会话、Provider 管理
│   ├── shared/       # 仅含消息/流类型——零业务逻辑
│   ├── shared-ui/    # 60+ React 组件，被所有应用使用
│   ├── multi-agent/  # 多 Agent 工作流 DAG 编排器
│   ├── skill-registry/ # 技能安装/生命周期/安全沙箱
│   ├── web-client/   # 浏览器端 WS + SSE 客户端及认证辅助
│   ├── platform-adapter/ # 平台路径解析（桌面 vs Web vs 移动端）
│   ├── mcp-client/   # MCP 协议客户端
│   ├── lsp-client/   # 网关 LSP 客户端
│   ├── pairing/      # 设备配对（二维码流程）
│   ├── browser-automation/ # 基于 Playwright 的浏览器工具
│   ├── logger/       # 结构化日志
│   ├── telemetry/    # Sentry + 分析
│   ├── artifacts/    # 产物存储与检索
│   └── skill-types/  # 共享技能类型定义
├── services/
│   └── agent-gateway/ # Fastify 5 HTTP/WS 服务器——后端
├── docs/             # 运行手册、技能开发指南、故障复盘模板
├── scripts/          # version.mjs、vite-plugin-version.mjs
└── .evidence/        # 参考实现（fastify、ioredis、postgres）——只读
```

## 查找指引

| 任务                | 位置                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| Agent 状态机        | `packages/agent-core/src/state-machine.ts`                                                        |
| LLM Provider 配置   | `packages/agent-core/src/provider/`                                                               |
| 工具定义            | `packages/agent-core/src/tools/` + `tool-contract.ts`                                             |
| 会话持久化          | `packages/agent-core/src/sqlite-session-store.ts`                                                 |
| 多 Agent DAG        | `packages/multi-agent/src/dag.ts` + `orchestrator.ts`                                             |
| 网关 HTTP 路由      | `services/agent-gateway/src/routes/`                                                              |
| 网关 WS 流式        | `services/agent-gateway/src/routes/stream.ts`                                                     |
| 消息渠道            | `services/agent-gateway/src/channels/`                                                            |
| 待发队列（服务端）  | `services/agent-gateway/src/session/composer-queue-store.ts` + `routes/session-composer-queue.ts` |
| 技能安装/安全       | `packages/skill-registry/src/`                                                                    |
| 共享类型（消息/流） | `packages/shared/src/index.ts`                                                                    |
| UI 组件             | `packages/shared-ui/src/`                                                                         |
| Web 应用路由        | `apps/web/src/App.tsx`                                                                            |
| 桌面 Tauri 命令     | `apps/desktop/src-tauri/src/`                                                                     |
| 认证状态（Zustand） | `apps/web/src/stores/auth/auth.ts`                                                                |
| 浏览器端网关客户端  | `packages/web-client/src/`                                                                        |
| Docker 基础设施     | `docker-compose.yml`                                                                              |
| CI 流水线           | `.github/workflows/ci.yml`                                                                        |
| Agent 路由逻辑      | `packages/agent-core/src/routing.ts`                                                              |

## 架构说明

- **桌面端复用 Web 页面**：`apps/desktop/src/App.tsx` 直接从 `../../web/src/pages/` 和 `../../web/src/stores/` 相对导入——非构建产物依赖，是直接 TS 导入。
- **网关作为桌面端 Sidecar**：通过 `bun build --compile` 编译为单文件可执行程序（产物名 `openawork-gateway`），由 `apps/desktop/src-tauri/scripts/bundle-sidecar.mjs` 暂存到 `apps/desktop/src-tauri/binaries/openawork-gateway-<target-triple>`。
- **流式输出**：网关通过 SSE（`/stream` 路由）+ WebSocket 实现实时 Agent 输出。
- **消息渠道**：Telegram、Discord、飞书、钉钉、Slack 各自实现 `MessagingChannelService` 接口，位于 `services/agent-gateway/src/channels/`。
- **HTML 预览的脚本策略与资源内联**：预览 iframe 的 sandbox 恒为 `allow-scripts`（高度同步脚本要用），**绝不能**追加 `allow-same-origin`——同源会让预览内容读到 zustand `persist` 里的 `accessToken`，沙箱等于不存在；`meta refresh` 无论是否允许脚本都剥离。文档构建入口唯一：`buildPreviewDocument(kind, code, { allowScripts })`（`apps/web/src/utils/file/file-preview.ts`，对话内与文件预览共用，不再各留一份副本）。`allowScripts` 默认 `false`——对话内代码块是模型刚吐出的内容，未经确认不执行，UI 另有「运行脚本」按钮切到 `true`；文件编辑器 / 产物预览传 `true`。`srcDoc` 的文档基址是 `about:srcdoc`，相对引用一律解析不到真实文件，因此 `utils/file/preview-asset-inliner.ts` 会把 `<script src>` / `<link rel=stylesheet>` / `<img src>` 等相对引用经网关 `/workspace/file/binary` 读回后内联（脚本→行内文本并转义 `</script`、样式→`<style>`、其余→`data:` URL；上限 24 个 / 12MiB；任一失败降级为原内容）。**不要改成网关侧静态资源服务**：那需要把凭据（`?token=`）带进 iframe，而不透明源里的脚本能读到 `document.baseURI` 再转发出去。已知不覆盖：`<script type="module">`（内联会改严格模式 / defer / 解析基址）、CSS 内的 `url()` / `@import`、脚本运行时拼出的相对路径。
- **哈希锚定编辑**：自定义文件编辑工具（`packages/agent-core/src/tools/hash-edit.ts`）使用 SHA-256 行哈希替代行号，防止编辑漂移。
- **`run_code`（PTC / Programmatic Tool Calling）**：定义在 `services/agent-gateway/src/tools/code-tools.ts`，执行在 `services/agent-gateway/src/tools/sandbox/handlers/code.ts`。与 `batch` 互补而非重复——batch 是「并发跑一组**预先声明**的调用，全部子结果回到上下文」，run_code 是「顺序跑一段**模型生成**的代码，代码自己消费子结果，只把 `return` 的结论回到上下文」，省的是往返次数与上下文体积。四条硬约束：① 子调用一律经 `ctx.executeNestedTool`（完整权限阶梯），不得直连 handler；② **回传模型的只有 `calls[].preview`（300 字符头部）**，全文只在代码内存里——把全文塞进 tool_result 就退化成 batch，PTC 的存在理由消失；③ 撞审批必须冒泡 `pendingPermissionRequestId`（落成 `error` 会让刷新后的 UI 把「等批准」显示成「失败」）；④ 续跑用 `buildSubCallIdentity` + `ResumedSubCallPool`，重放时已完成的子调用**不得再执行**（`write` / `bash` 做第二遍是 P0）。配套：`routes/blocked-tool-call-resume.ts` 的 `readResumeCompletedSubCalls` 必须**同时读 `output.results`（batch）与 `output.calls`（run_code）**——漏读后者就是重放重复副作用；run_code 只留 preview，取回时包成 `{ preview, isError }`，产出里另标 `resumed: true` 与 `degradedCalls` 计数，让模型知道该条数据不完整。**隔离不是安全边界**：代码跑在 `node:vm` 独立 realm（`process` / `require` 不可见），但 Bun 不认 `codeGeneration: { strings: false }`，实测 `this.constructor.constructor('return process')()` 仍能拿到宿主对象——因此权限按 `custom`（默认 ask）显式登记，与 `bash` 同级；**不要**映射到 `bash` 类别（bash 的审批规则是命令前缀匹配，对 JS 源码无意义）。**总开关 `OPENAWORK_DISABLE_RUN_CODE=1`** 会把它从模型工具面整体摘掉（`tool-definitions.ts` 的 `visibleGatewayTools` 过滤）并在 handler 入口直接拒绝——**两层都要**：只隐藏定义挡不住手工构造的请求（历史会话重放 / 第三方客户端），只拦执行又会让模型看到一个必然失败的工具；`setReservedNames` 仍用**完整清单**，否则禁用期间插件能抢占这个名字，开关重新打开时静默接管这个高权能力。**SSH 绑定会话下必须阻断**（`ssh-remote-execution.ts` 的 `SSH_REMOTE_BLOCKED_TOOLS`）：JS 跑在网关本机、只有子调用走远端，这种「代码在本地、副作用在远端」的错位最容易被误读成「一切都在远端」，而代码本身能通过 vm 逃逸碰到本机文件系统——与 `interactive_bash` / `run_bash_in_background` 同口径，未实现远程执行就明确拒绝（回归：`__tests__/tools/ssh-remote-tool-policy.test.ts`）。前端是**专属卡片** `RunCodeToolCallCard`（`cards/run-code-tool-call-card.tsx` + `css/run-code.css`，经 `tool-call-display.tsx` 的 `run_code` 分支路由）：**结论常驻可见**，代码 / 日志 / 子调用收在「详情」里。不复用 `BatchToolCallCard` 的理由是两者的主体信息不同——batch 的主体是「N 个子调用各自跑成什么样」，run_code 的主体是「代码跑完模型拿到了什么结论」；共用一张卡会让结论只能从原始 JSON 里翻出来。子调用行因此只占一行（`calls[]` 没有 input，参数本就没落库），`resumed` 的调用额外标「未重跑」。**两个必须理解的数据契约（2026-12-01 排障，改这块前先读）**：① **工具返回给模型的对象必须 JSON-safe**——`codegraph_*` 的返回类型里 `latestRun?` / `degradedReason?` 都是可选字段，实现上会显式写成 `key: undefined`，而 JS 里这与「键不存在」并不等价：`JSON.stringify` 会丢掉该键，但 `Object.entries()` 会把它当成一项，于是模型写的 `JSON.stringify(v).length` 直接抛 `TypeError: undefined is not an object`（那段代码是完全合理的写法，且 `run_code` 的 `tools.*` 返回的是**内存对象**、不经 JSON 往返）。收口在 `tools/codegraph-tool-execute.ts` 的 `stripUndefinedDeep`：唯一出口 `withCodegraphFallback` 统一归一化（对象删 `undefined` 键、数组换 `null` 保索引），回归 `codegraph-tools.test.ts` 的 `collectUndefinedPaths` 断言整棵树无 `undefined`。新增工具或新增可选返回字段时同样适用。② **vm 的错误是跨 realm 的，不能 `instanceof Error`**——`node:vm` 的 context 是独立 realm，其 `Error` 构造函数与宿主不同，`error instanceof Error` 为 **false**；同时 `withTimeout` 的 reject **必须原样透传**（`reject(error)`），包装成 `new Error(String(error))` 会把原始 `stack`（含 `run_code.js:LINE:COL` 定位帧）整段丢掉。两者叠加的现场就是「报错只有一句 message、看不出哪一行」。`node-vm-provider.ts` 的 `buildExceptionDetail` 用鸭子类型读 `stack`、把行号换算回「模型提交的第几行」（包装头 `(async () => {` 占 1 行）、并丢掉指向包装尾的帧；宿主错误（超时 / `ERR_SCRIPT_EXECUTION_TIMEOUT`）的栈里没有 `run_code.js` 帧，因此不会编造位置。回归：`__tests__/tools/code-run.test.ts`（网关）与 `cards（⚠ 此处之后的原文在 2026-12 的工作区改动中被工具输出截断而丢失，git 历史中亦无对应内容；需要时请重新补充。）
- **顶部固定提问条只能读缓存的内容坐标，禁止实时 `getBoundingClientRect`**：判据与测量在 `apps/web/src/components/conversation-runtime/views/pinned-question-geometry.ts`（纯函数，零 DOM）与 `use-pinned-question-turn.ts`；判据是「锚点底部的内容坐标 `< scrollTop`」。**不要改成测实时 rect**——消息列表按 role 分组、`OVERSCAN_PX = 720` 切片，而 `canJoinEntry` 要求同 role 才能并组，所以提问与它的回复必然分属两个 group；长回复读到中段时提问节点已被卸载，`getBoundingClientRect()` 返回**全 0 矩形**，直接拿它判定会把「没有锚点」读成「已越过顶部」——固定条会在最该收起时亮着且永不消失（方向相反的错）。同一份缓存也是「跳回该提问」的唯一依据（`scrollIntoView` 对已卸载节点静默失效，且会连带滚动所有可滚动祖先）。收起态必须 `visibility: hidden`：`aria-hidden` 不阻止键盘聚焦，只加 `pointer-events: none` 仍能 Tab 到看不见的按钮。**一条提问锚点都没挂载时不得直接返回 -1**：视口停在超长回复中段（回复高于「视口 + overscan」）或提问被「加载更早」分页裁掉时，坐标与挂载边界都无从推断，`resolvePinnedQuestionIndexWithMountedBoundary` 必须靠宿主传入的 `resolveMessageOrder`（`messages` 索引）走「已整行越过顶边的已挂载行 → 它之前最近的一轮」这条兜底（`resolvePinnedQuestionIndexByDocumentOrder`），三条判据取 `Math.max`。漏掉它，固定条会在最该出现的时候整条消失；但**不能**放宽成「只要有已挂载行就推断」——该行必须整行越过顶边，否则它之前的提问可能还露着半截。验收用例：`pinned-question-geometry.test.ts`（判据 / 挂载边界 / 平移）、`use-pinned-question-turn.test.tsx`（jsdom 自建内容坐标系，含零锚点反查）、`pinned-question-bar.test.tsx`。真实 Chromium harness（`apps/web/harness/pinned-question.html`）已不在当前树中，34px 高度 / 真实布局省略 / 375 无溢出这类断言当前无覆盖；重建 harness 时必须让**整条**提问越过顶边，否则会停在第 2 轮。
- **路由分级**：`packages/agent-core/src/routing.ts` 定义 R0–R3 路由分级（复杂度层级），用于 Agent 任务调度。
- **通知中心生命周期（收口 + 对账）**：`notifications` 表的状态五态 `unread / read / acted / archived / expired`，语义分类 `actionable`（权限、提问，进红点）/ `informational`（任务结果，不进铃铛）。**铃铛「待处理」= `kind='actionable' AND status='unread'`**，`pendingActionableCount` 与列表行必须同口径（统一由 `session/notification-store.ts` 的 `buildPendingNotificationSnapshot` 产出，HTTP `view=pending` 与 `/notification-events` 的 `sync` 快照共用）。终结路径只有三类：①用户真的响应 → `acted`（`markPermissionNotificationsActedByRequestIds` / `markQuestionNotificationsActedByRequestIds`，同时认 `dedupe_key=<eventType>:<requestId>` 与 body 首行 `requestId=` 前缀，兼容存量行）；②会话终止 / 停止运行 → `expired`（`expireActionableNotificationsForSession`）；③超过 TTL 惰性过期。**关键不变量：新增任何「消解 pending 交互」的路径（自动裁决、批量处理、停止、回滚）都必须在同一处调用对应收口函数**——漏调就是「用户明明处理完了，铃铛还挂着」。为兜住这类遗漏，读 `pending` 视图时会跑 `reconcileActionableNotifications` 与 `permission_requests` / `question_requests`（`status IN ('pending','deciding')`）对账，把底层已消解的未读项收成 `expired`；判定分级为「能解析 requestId 就精确匹配，解析不出只在同会话已无同类 pending 时收口」，并留 30s 宽限期避免误清刚生成的通知；body 首行的 `requestId=` 兜底只对 `permission_asked` 生效（`question_asked` 的 body 是模型生成的提问标题，不可信）。**对账只覆盖 `permission_asked` / `question_asked` 两类**：它们的对照源是 `permission_requests` / `question_requests`。其余 actionable 事件类型（目前只有 `composer_queue_blocked`）没有对照实体，`reconcileActionableNotifications` 会**直接跳过、保持原状**，生命周期由各自模块维护（`expireQueueBlockedNotificationsForSession` + TTL）。改动前的实现把「未知 event_type」一律当成「已彻底消解」收成 `expired`，等于任何新增的 actionable 类型都会在 30s 宽限期后被静默清掉——新增 actionable 事件类型时必须同时提供自己的收口路径，否则就是给自己埋一条「红点自己灭掉」的静默缺陷。**对账必须挂在 `/notification-events` 的心跳上周期性跑一次（`RECONCILE_EVERY_N_HEARTBEATS`，60s）**：快照只在握手 / 重连 / 收到 `notification.changed` 后请求，一旦某条路径漏了收口就不会有事件、客户端也就永远不读快照——兜底会形同虚设，用户开着页面时铃铛会一直亮到手动点开面板。`question_asked` 通知必须带 `dedupe_key`（body 是提问标题，不含可解析 id），否则对账只能退化为会话级判定。
- **多端实时（同一会话被多个端同时打开）**：网关侧**本来就是多订阅者扇出**（`session/session-run-events.ts` 的 `Map<sessionId, Set<handler>>`），`/stream/attach`（聊天页，按 clientRequestId）与 `/stream/multi-attach`（团队页，跨 clientRequestId）都能被任意多个连接同时订阅——回归：`services/agent-gateway/src/verification/verify-stream-multi-client-fanout.ts`（两条真实 HTTP 连接挂同一条活跃流，断言两端收到完全相同的 seq 序列、一端断开不影响另一端）。**所以「多端总有一端丢实时数据」不是网关不支持，而是客户端从不发起订阅**：`sessionStateStatus` 是 attach 准入（`shouldAttemptAttachToSession` 要求 `running` 或存在 `recoveryActiveStream`）与忙态轮询（`shouldPollSessionRuntime` 在 idle + 无任务 + 无待审批时返回 false）的**共同输入**，而它原先只由 recovery 快照、本页发起的流、本页的审批/回答续跑写入。旁观端（另一个标签页 / 桌面端与 Web 端同时开着同一会话）于是两条通道同时为假：不 attach、也不轮询——界面表现就是「完全没有流式增量，刷新后才看到完整内容」（刷新走 recovery 一次性补齐，数据本身没丢，丢的是实时性）。**三条不变量**：① 聊天页必须消费 `session.state.changed`（网关 `setPersistedSessionStateStatus` 的唯一出口，覆盖用户发消息、待发队列 auto-run、定时任务、渠道入站、子代理唤醒、审批续跑全部起流路径），合并逻辑唯一收口在 `session-runtime.ts` 的 `mergeSessionRunStateIntoStatus`（本页 `streaming` 时原样返回，避免收尾瞬间的迟到 `running` 触发多余 attach；`idle` **只**收敛 running/paused，绝不把 `null`（快照未就绪）写成 `idle`，否则 attach 准入的 `sessionStateStatus !== 'idle'` 兜底分支失效）；② `use-session-recovery-polling` 必须有**空闲期低频探测**（`IDLE_RUNTIME_PROBE_MS`，15s）：`session.state.changed` 走的内存总线**不持久化、不重放**，WS 断线重连窗口内的事件会永久丢失，而两条忙时轮询在空闲时不跑——没有这条探测就又是一次静默丢失；③ **`paused` 不 attach**：它表示工具已跑完、正在等用户回复，此刻没有活跃流可订阅，attach 会反复落到 `no_active_stream`；旁观端拿到审批卡的通道是忙态轮询（`remoteSessionBusyState === 'paused'` → 1s 节拍拉含 `pendingPermissions` 的全量快照）；④ **`sync` 握手快照必须带 `sessionStates`**（该用户当前 `running` / `paused` 的会话清单，`session/session-active-states.ts` 的 `listActiveSessionStates`）：`session.state.changed` 不重放，WS 断线窗口内的起轮事件会永久丢失，而客户端过去唯一的对齐手段是 15s 级轮询。把它附在快照里，**任何一次重连都能立刻对齐**——跨机器访问时 WS 更容易断（代理 / NAT 空闲回收 / 网络抖动），这条决定了用户感知的是「秒级跟上」还是「等很久」。只发 `running` / `paused`（`idle` 是客户端初值，下发无意义），严格按 `user_id` 隔离，认不出的状态值一律跳过；客户端在 `stores/notification-events.ts` 的 `onSnapshot` 里**先**逐条 `publishSessionRunState` 再转发给订阅者，且**不得**把快照里没出现的会话写成 `idle`（会与本端正在跑的流打架）；⑤ **空闲探测的节拍必须跟随事件通道状态**（`use-session-recovery-polling.ts` 的 `IDLE_RUNT（⚠ 此处之后的原文在 2026-12 的工作区改动中被工具输出截断而丢失，git 历史中亦无对应内容；需要时请重新补充。）

- **会话运行态展示的口径唯一**（`apps/web/src/utils/session/session-state-label.ts`）：`formatSessionStateLabel` 是**状态名**语境（管理页徽标 / 顶栏 tooltip / 首页状态标签）：`running`=运行中、`paused`=**等待处理**、`error`=失败、`idle`=空闲；`formatSessionBusyLabel` 是**动作态**语境（侧栏行取代相对时间）：`paused`=等待处理、其余=**进行中**。**两套不可合并**——把它们统一成「运行中」会让侧栏行读起来像状态徽标，与首页「· 进行中」的 meta 文案脱节；历史上 `paused` 曾有「暂停 / 已暂停 / 等待处理」三种写法，其中前两种会被读成「用户主动暂停了」，而真实语义是「**在等审批 / 等回答**」。三条配套不变量：① **`paused` 必须算「忙」**（`isSessionBusyState`）——侧栏行据此把相对时间换成文案（`updated_at` 在等审批期间不推进，否则文案会走到「N分钟前」，让人以为已停），团队分组据此统计「N 个会话进行中」（只数 `running` 会让「有会话卡在等我处理」在这个计数上完全隐形）；② **`BaseSessionRow` 的 `running` prop 语义是「会话忙」而不是「`state_status === 'running'`」**，文案由新增的 `stateLabel` 决定（默认「进行中」）；③ **移动端两份列表实现必须同口径**：`app/sessions.tsx` 是 Expo Router 的**活路由**，`src/screens/SessionsScreen.tsx` 只被已废弃的 `AppNavigator` 引用（孤儿），收窄函数已下沉到 `db/session-store.ts` 的 `normalizeLocalSessionStateStatus` 供两边共用。**移动端状态徽标曾用 `isFirst ? 'running' : ...` 把「列表第一条」伪装成「运行中」**（列表按 `updated_at DESC` 排序，于是刚聊过但已停下的会话永远显示运行中），改为读 `LocalSession.state_status`（该列由 `ensureSchema` 的 `PRAGMA table_info` 自查补列、`ON CONFLICT` **不覆盖** `draft` / `messages_json`——否则每次下拉刷新都会清空本地草稿）。

- **子代理结果交付（单通道）**：子代理结算后由 `services/agent-gateway/src/task/task-job-delivery.ts` 的 `deliverTaskCompletion` 投递——先幂等准入（`injectSyntheticSessionMessage`，`notificationId` 同时作消息 id 与唤醒请求键），再由纯函数 `resolveTaskJobWakeDecision` 决策，最后 `continueSessionFromHistory` 唤醒。通知以 **`synthetic` 角色**落库（对模型可见、客户端不得按用户输入渲染；`description` + `metadata = { source:'subagent', childID, agent, state }` 是 notice 契约）。**通知正文由 `formatSubagentNoticeText` 渲染为参考库的 `<subagent sessionID state description>` 标签形态**（标签内 `state` 用上游 wire 词表 `completed|error|cancelled`；客户端 `parseSubagentNotice` 解析时剥离标签），并带 4k 字符上限（超出截断 + 指引去子会话读全文；**该截断标记写在正文里是给模型看的**，客户端 `parseSyntheticNotice` 在剥掉 `<subagent>` 外壳后再剥它，把事实汇成 `SubagentNotice.truncated`，由 `SubagentTruncationNotice` 渲染成「内容过长，已截断 · 查看完整内容」的结构化提示——**禁止**让方括号 + 裸 UUID 以正文形态出现在 chat 页面）；**同步 task 结果只取子代理最后一条 assistant 文本**（`extractLatestChildSessionSummary`，不再全量拼接子会话文本/工具输出），并同样以 `<subagent sessionID state>` 包裹（保留 `task_id` resume 提示行），正文另有 20k 字符上限（`delegated-task-display.ts`）。**通知已落库 ⇒ 延后永不丢**，故禁止恢复「定时重试 / 伪造用户请求」类补偿路径；自动唤醒受 `task/task-wake-budget.ts` 上限约束（用户真实交互才重置计数）。
- **待发队列（服务端落库）**：输入框在流式期间按 Enter 排队的消息，**以网关 SQLite `session_composer_queue` 表为唯一真相源**（`session/composer-queue-store.ts` + `routes/session-composer-queue.ts`，按 `user_id` + `session_id` 归属，未拥有会话一律 404）。客户端只在三处与后端交互——`use-composer-queue-backend.ts` 的 `hydrate`（进会话拉全量）/ `enqueue`（**入队即落库**，失败则回滚内存条目并把文本退回输入框）/ `remove`；**消费时机仍是「发送成功后」**才删服务端记录（`run-send-message.ts` 的 `cleanupConsumedQueuedMessage`），因为 flush 会先摘队首再发送、失败还要放回，出队即删会让重试凭空丢消息。localStorage 快照降级为**只读兜底**（仅网关没问成时顶上），不再写入。幂等键复用客户端生成的 `itemId`，天然抵抗入队重试与双标签页。**回流到队列必须存「原文」而不是改写后的发送文本**：`runSendMessage` 在 `prepareStandardChatSendInput` 之后会把非图片附件的摘要行追加进 `text`（`appendAttachmentSummary` **没有幂等保护**），若拿它入队，重发会再追加一次——队列是「待重放的用户意图」，`run-send-message.ts` 因此单独保留 `replayText` 供 `SESSION_ALREADY_RUNNING` 回流使用。同一分支同时覆盖**直接发送**（本地生成 `itemId`，等价于「此刻才入队」+ 一条 toast 回执）与队列来源（原 `itemId` 幂等重建），因为网关在落库用户消息之前就拒绝，报错会让用户以为消息丢了。
- **待发队列附件跨端（磁盘型产物副本）**：附件二进制**不入库**，而是入队落库后由客户端**后台补传**到 `/sessions/:id/artifacts`（磁盘型产物，经 `infra/artifact-manager.ts` 的**进程内单例**读写索引 `artifacts-index.json` + 磁盘文件；上传是顺序执行、总量上限 64MiB，任一文件失败即回滚已传副本），成功后用 `PATCH /sessions/:id/composer-queue/:itemId/attachments` 把 `artifactId` 回填条目并顺带清 `requiresAttachmentRebind`。换端水合按**两级**取回附件：本地 IndexedDB → 网关 `GET /sessions/:id/artifacts/:artifactId/content`（下载成功后 best-effort 写回 IndexedDB 缓存）；两级都不可得才标记 `requiresAttachmentRebind` 提示重新选文件。**条目离开队列即回收副本**：`session/composer-queue-artifact-purge.ts` 在 DELETE 单条 / 清空路由里联动删除磁盘产物（客户端有 5 条消费出口 + 移出 / 恢复 / 清空共 8 个调用点，逐点删除必漏，故下沉到服务端）；「上传完成但条目已消失」的孤儿窗口由客户端在 PATCH 404 时回收。上传路径走 `@openAwork/web-client` 的 `createArtifactsClient`（`uploadToSession` / `downloadFromSession` / `removeFromSession`），严禁在 apps 内直连。上传侧的硬约束：**单文件 24MiB**（服务端该路由 `bodyLimit` 40MiB，而 body 里是 base64，膨胀 4/3 后超限必然 413，故客户端提前跳过而非白传一次）、单条总量 64MiB；上传 / 下载**超时单独放宽到 120s**（`fetchWithTimeout` 默认 20s 是按读 JSON 接口定的，大附件必然超时并被归一成「网络异常」，排查方向会被带偏）；同一条目**按 `itemId` 串行化上传**——入队补传与水合补齐会撞车，双份副本互相覆盖后再也没人引用先完成的那份。服务端以**实际落盘字节**写 `sizeBytes`，不采信客户端上报值（跨端恢复要用它校验下载结果）。回收侧用 `ArtifactManager.removeMany` **一次落盘**（`remove` 逐条会把整个索引重写 N 遍，清空队列 / 删除会话时退化成 O(n²) 写放大），且回收**必须吞掉自己的失败**：它的调用点都在「条目已删」之后，此处抛错会让响应变 500，客户端据此把条目放回本地 → 与服务端状态分叉。
- **登录账号可变（自助改账号 + 改密）**：`users.email` 是历史列名，语义已放宽为「邮箱或用户名」——`POST /auth/change-account`（需当前密码，成功后作废旧 refresh token 并补发令牌对）与 `POST /auth/change-password` 写的是 `users` 表的同一行。三条随之而来的不变量：① 登录 / 注册 / 唯一性查询一律 `lower(email) = ?` 并统一 `trim + lowercase`（否则 `Admin` 与 `admin` 会变成两个账号，登录也会因大小写对不上而查不到）；② **主管理账号判定必须按 user id**（`isPrimaryAdminUser`），不得再写 `email === ADMIN_EMAIL` —— 改账号后按邮箱判定的入口会全部失效（配对二维码 403、`/pairing/login` 404、消息上限 403、SSH 主机凭据被拒、桌面端 admin「不存在」）；③ `seedDefaultAdmin` **只在 users 表为空时播种**，按 `ADMIN_EMAIL` 判存在性会在用户改账号后每次重启复活一个默认弱口令账号。`ADMIN_EMAIL` 现在只是「首次播种用的账号」与桌面端解析的首选匹配，真实身份一律按 id。
- **权限档位的「缺档兜底」必须继承候选，不能回退 fullCommand（「同一条指令反复申请」的根因）**：审批作用域被**提取两次**——网关 `tools/bash-arity.ts` 的 `buildBashApprovalPatterns` 产 `always` 候选，前端 `packages/shared-ui/src/permissions/PermissionPrompt.tsx` 的 `categorizeAlwaysPatterns` 归成「仅本次/同子命令/同类指令」三档。**两条硬约束**：① 缺档时 `base` 必须**继承最近的可用候选**（`uniqueAlways.at(-1) ?? partialPattern`），绝不能回退 `scope`——回退会让「同类指令」在候选不足 2 个时静默退化成「仅这一条字面串」，而 UI 默认选中的正是最宽档，于是用户点「永久允许」保存下来的是 `ls -la` / `cat package.json` / `src/a.ts` 这种精确串，下次换参数或换文件又问一遍（`ls`/`cat x`/`which x`/`pwd` 只产 1 个候选，edit/write/patch 的 `always` 只有 `*`，全部命中）。② 默认选中取「最宽**有效**档」（`pattern !== scope` 的最后一档，`resolveWidestEffectiveLevelIndex`），弹窗内初始高亮与 `resolveAlwaysScopeSelection` 共用同一函数，避免两处口径分叉。**前端 fallback 的适用范围必须与网关 `containsDynamicShellEvaluation` 一致**：含 `$()`/反引号或换行的命令**一律不自造候选**——`wildcardMatch` 带 `s` 标记，`cd *` 会跨行匹配 `cd x\nrm -rf ~`，前端自造并作为 `alwaysOverride` 提交等于绕开网关的严格策略把它持久化成永久规则。`tokenizeCommand` 必须把控制符（`|`/`&&`/`;`/`>`…）切成独立 token（与前端 `tokenizeShellCommand` 同口径）：只按空白切会产 `cd /a&&bun run *` 这种跨控制符的无效模式，还会让 `cat foo>out` 被 `parseReadOnlyGitBashCatCommand` 误判成只读 `cat` 而免审批。**授权对账按工作区归属**：`permission_grants.workspace_root` 记录产生授权的根，`reconcilePermissionGrants` 只删**同一工作区**的行、`workspace_root = ''` 的历史行一律跳过——拿一个工作区的 rules 去删 user 级 grant，等于「保存一次设置就把别的工作区的永久授权清空」。设置页 `/settings/permission-rules` 的 `workspaceRoot` 必须**精确命中** `WORKSPACE_ROOTS`，否则写入方与读取方各以为自己用的是同一个根——**但两侧的失败策略不对称**：`PUT` 不命中直接 400（写错代价大，绝不静默写到别处），`GET` 不命中则**回退默认根并在响应里带 `workspaceRootFallback: true`**（读错只是看到默认根的规则，而报 400 会让规则面板整页空掉，用户会以为规则丢了）。**三档结构恒定，缺档用 `unavailable` 表达而不是删档**：`categorizeAlwaysPatterns` **永远返回三档**，没有候选的档带 `unavailable: true` 且 `pattern` 按契约填 `scope`。完整弹窗（`PermissionPrompt`）把不可用档渲染成置灰卡片 + `describeScopeLevelsUnavailable` 的原因文案（命令替换 / 多行 / 无可放宽范围三种不可混用）——删档会变成「选项莫名消失了」，去重成三张相同卡片又会被判成「提取算法坏了」，这两种都已被用户当作缺陷报过。**不可用档不得进入任何紧凑列表**：通知中心、内联快捷条、右栏审批区一律消费 `resolveAlwaysScopeSelection` 的 `availableLevels`（或 `selectAvailableScopeLevels`），因为它们渲染的就是可点按钮，且选中判定普遍带 `selectedScopePattern === level.pattern` 这条兜底——不可用档的 pattern 等于 `scope`，会与「仅本次指令」同时高亮，点下去提交的 pattern 也与它一模一样（静默降级成单命令授权）。紧凑列表的隐藏阈值因此是**可用档数量 ≤ 1**（`renderCompactScopeSelector` / 右栏审批区），不是 `levels.length`。**多语句命令一律不产出 `always` 候选**（`bash-arity.ts` 的 `containsDynamicShellEvaluation` 用 `splitShellStatements` 判段数）：审批模式是**单条语句**的前缀（`cd *`），而 `wildcardMatch` 的 `*` 带 `s` 标记会跨语句命中——实测 `wildcardMatch('cd /tmp && rm -rf ~', 'cd *')` 为 `true`，旧实现只取「第一个控制符之前」推导前缀，于是批准一次 `cd *` 就等于批准任意 `cd x && <任意命令>`。`splitShellStatements` 的三个易错边界：`2>&1` / `<&`（`&` 前紧邻 `>`/`<`）与 `&>file`（`&` 后紧邻 `>`）是**重定向不是语句边界**，重定向本身（`>`/`>>`/`<`/`<<`）也不产生新语句。**命令替换的判据必须保持「引号无关」的粗判**（`containsCommandSubstitution` = `includes('$(')` / 反引号），**不要**为了放过 `awk '{print $(NF-1)}'` 而改成引号感知：外层单引号保护不了内层 shell，实测 `bash -c "echo $(id -u)"` 输出 `1000`（`sh -c` / `eval` / `xargs` / `find -exec` 变体无穷，静态挑出「会被二次求值」的字符串必然漏判），漏判的代价是权限层放过而执行层/内层真执行——多要一次人工审批不会放宽权限，反过来才会。`await bash-arity.ts` 的 `containsCommandSubstitution` 与 `shared-ui` 的 `containsCommandSubstitution` 是**两份必须同步的副本**（shared-ui 不依赖网关包）；前端 `deriveBashLikeAlwaysPatterns` 的自造候选判据（`containsShellStatementSeparator`）同样必须与网关 `splitShellStatements` 同口径，否则前端会凭 scope 自造 `cd *` 并作为 `alwaysOverride` 提交，等于绕开网关策略把它持久化。
- **`@` 文件提及索引是「后台建、过期先返回旧值」（`workspace/workspace-file-index.ts`）**：`GET /workspace/files/search` 只在**完全没有**缓存条目时才阻塞遍历，其余路径一律立刻返回。四条不变量：① 缓存过期（`WORKSPACE_FILE_INDEX_CACHE_TTL_MS`，15s）后返回**旧索引**并把重建排进后台（防抖 300ms、同根最小间隔 1s、按根单飞），**禁止**改回「过期就同步重建」——整树遍历要对「每条路径 × 每条规则」跑 ignore 判定（本仓库实测 2 万条目约 400ms，工作区越大越慢），放在请求路径上就是「空闲一会儿后的第一次 `@` 必然卡一下」；② **预热挂在「会话打开」**（`routes/sessions.ts` 的 `GET /sessions/:sessionId` → `warmWorkspaceFileIndexForSession`），不是用户敲 `@` 时——那时再建已经来不及；③ 后台重建只对「最近 5 分钟内被检索 / 预热过」的根目录生效（`WORKSPACE_FILE_INDEX_REBUILD_INTEREST_MS`），否则 agent 写盘风暴会让索引反复重扫白烧 CPU；④ 写盘失效仍是「删除条目 + 排队重建」而不是「留着旧值服务」：`@` 建议里出现已删除的文件，比慢几百毫秒更难解释。索引版本（`/workspace/files/index-version`，前端预览刷新依据）只在**文件清单真的变了**时前进，纯 TTL 重建不推进——否则预览会被无谓地刷。配套：`packages/agent-core/src/filesystem/ignore.ts` 的 `parseIgnorePattern` 带编译缓存（规则原文 → `RegExp`，上限 2048 条整体清空），漏掉它冷构建慢 3.3 倍（实测 1.34s → 0.41s），且 `grep` / `glob` / 文件树一并受益。另外两条容易漏的：⑤ **构建跨越写盘时不得把结果标成新鲜**（`invalidationEpoch`）——写盘 → 失效 → 后台重建已开始遍历 →又写盘时第二次失效会因「已有构建在跑」而早退，那轮可能漏文件的结果一旦被当成新鲜条目，`@` 会十几秒搜不到新文件**且不自愈**；序号变了就把 `builtAt` 归零，让下次检索走 SWR 再重建一次。⑥ **辅助状态表（兴趣 / 节流 / 失效序号）跟着缓存淘汰一起剪，并且有 LRU 上限**（`WORKSPACE_FILE_INDEX_AUX_STATE_MAX_ENTRIES`）：它们按 root 累积，而 `fileIndexCache` 只留 16 个根，长期在成百上千个临时工作区之间切换会一路涨上去。回归：`__tests__/workspace/workspace-file-index.test.ts`（SWR / 单飞 / 预热不写空索引 / 失效后台重建 / 版本去重）、`filesystem/ignore.test.ts`（编译缓存）。
- **.evidence/**：fastify、ioredis、postgres 的只读参考源码，禁止编辑。
- **待发队列的跨端互斥（消费租约）**：队列落在服务端，而「判断空闲 → 发送」发生在客户端，因此同一会话被多端（桌面端 ↔ Web）或同机多标签页打开时，各端会各自把同一条待发消息发一遍。互斥由**数据库层的原子 claim** 保证：`session_composer_queue` 的 `claimed_by` / `claimed_until` 两列 + `POST/DELETE .../:itemId/claim`，单条 UPDATE 的 WHERE 同时判定「未被他人持有」与「自己的持有可续期」，不依赖事务隔离级别。客户端身份是**每标签页一个**的 `clientId`（sessionStorage，`composer-queue-client-id.ts`）——共用 id 会让同机双标签页互认为「自己人」而双双放行。`claim` 是**三态**，调用方必须区分：`true` 拿到权可发；`false` 另一端正在处理，跳过并**丢弃本地副本**（切勿就此重新水合，那会拉回同一条仍在该会话队列里的条目 → 再次 claim 失败 → 再次水合，形成死循环）；抛错 = 没问成，必须**保留**本地条目并退避重试（`QUEUE_CLAIM_RETRY_MS`），移除会让消息静默消失、硬发则可能重复。flush 流程中**不得预先摘队首**，摘除必须在 claim 成功之后。发送失败要 `releaseClaim` 交还租约，否则该条目要等租约（默认 60s）过期才能被接手。**已知边界**：`SESSION_ALREADY_RUNNING` 的兜底回流会先删条目（此刻副本随删除被回收）再幂等重建，重建条目在**另一台设备**上会退化为「需重新选择附件」（本端不受影响，本地 Blob 仍在）——这是「宁可能力降级、不留磁盘泄漏」的取舍；发送路径目前仍是「把附件重新上传一份新副本」，复用队列副本而跳过重传是后续优化方向。
- **待发队列的网关侧自动续跑（无人值守消费）**：客户端的 flush effect 只在「该会话被打开且空闲」时消费队列，用户切走别处 / 关掉页面后原会话跑完没有任何驱动源。现在由网关补上：`routes/stream.ts` 的回合收尾（`finally` 里的 `clearReservation()` **之后**，顺序不可颠倒——drain 用同一张 in-flight 注册表自判「是否仍在跑」）调用 `session/composer-queue-auto-run.ts` 的 `scheduleComposerQueueAutoRun`，fire-and-forget、事件驱动（**不轮询队列表**：队列条目只由用户入队产生，服务端不自己造条目，因此没有无限自激的土壤；另有一条 60s 的空闲兜底扫描，见段末）。消费顺序：判 pending 交互 → 判 in-flight → 读队首 → 可消费性判定 → claim → 扣预算 → 出队 → `runSessionInBackground` 起轮（`clientRequestId = itemId`，网关未受理则用原 id + 原 `enqueuedAt` 幂等回填，FIFO 位置不变）。四条硬约束：① **只消费队首**，队首不可自动消费就整队停住，不越过它去发后面的（顺序不能乱）；② **先出队再起轮，不持租约跑完整轮**——租约上限只有 5 分钟而一整轮 agent 回合经常更久，持租约会让另一端的客户端在过期后抢到条目重发；③ **出队时不得回收附件副本**（走 `removeComposerQueueItem` 而不是路由层的 `purgeComposerQueueAttachments`）：客户端发送是「重新上传一份新副本再引用」，服务端自动轮没有这一步、直接引用队列里的 `artifactId`，回收会让模型读图 404——副本在此从「队列临时文件」转为「消息资产」；④ **带非图片附件（`file` / `audio` / `video`）或 `requiresAttachmentRebind` 的条目不自动发**：服务端没有把这些类型重建成模型输入的等价装配，硬发就是静默丢附件，保留给用户切回来手动发。会话处于等待审批 / 等待回答时同样停住并保留队列——这正好是「ask 档撞审批就停在 paused、用户批准后继续」的预期语义。连续自动轮上限 `MAX_CONSECUTIVE_QUEUE_AUTO_RUNS`（20），用户真实交互（`isGatewayInternalRequestKey === false` 的那条路径，与唤醒预算共用同一判定）即重置；总开关 `OPENAWORK_DISABLE_COMPOSER_QUEUE_AUTO_RUN=1`。队首**不可自动消费**（非图片附件 / `requiresAttachmentRebind` / 图片缺 `artifactId`）时不再静默停住：投递一条 `kind='actionable'`、`event_type='composer_queue_blocked'`、`dedupeKey=composer_queue_blocked:<sessionId>` 的铃铛提醒（每会话一条，重复触发只刷新同一条未读项），正文带「队列第 N 条（共 M 条）」与**按原因区分**的指引——`unsupported-attachment`（非图片类型）、`attachment-missing-copy`（是图片但跨端副本已失效）、`attachment-rebind`（需重新选择文件）三种文案不可混用，把「副本丢了」说成「不支持文件类型」会让用户去找一个不存在的问题。收口有三条路径：出队成功 / 队列转空时 drain 内自带一次 sync、用户在页面上移出或清空条目或回填附件时由 `session-composer-queue` 路由调 `syncComposerQueueBlockedNotification`、以及 24h TTL。**`pending` 交互 / in-flight / 预算耗尽这三种「没发但不阻塞」的情形不得投递该提醒**——等待审批本身已有 `permission_asked` 在亮红点，再叠一条只会让铃铛变得不可信。

  **触发器必须有三层，缺一层就是「切到别的会话后队列不自动发、要重新进入才发」**：① 回合收尾的 drain；② **入队即唤醒**（`POST /composer-queue` 落库后，若该会话无 in-flight 就调 `scheduleComposerQueueAutoRun`，与 PATCH delivery 的 steering 分支同范式）——客户端在流式末尾按 Enter 时，drain 已在 `finally` 里**同步**读过一次队列，这一遍 `POST` 若晚于它（收尾瞬间网关正忙于写 `part_v2` / 压缩 / 清理，往返被拉长到几百毫秒很常见），条目就落进「收尾已过、下一轮未起」的空档；③ **空闲兜底扫描**（`session/composer-queue-idle-sweep.ts`：60s 一轮、只 `SELECT DISTINCT session_id,user_id`、单轮上限 50 个会话、`unref`、按最早 `enqueued_at` 排序以免饿死、`OPENAWORK_DISABLE_COMPOSER_QUEUE_IDLE_SWEEP=1` 可关、`OPENAWORK_COMPOSER_QUEUE_SWEEP_INTERVAL_MS` 可调且 <1s 回落默认），覆盖「起轮撞 409/429/瞬时异常被幂等回填后**没有任何重试**」「进程重启丢了触发点」这类没有下一次事件的情形。扫描**只唤醒、不做判定**——判在跑 / 等审批 / 队首不可自动发全部沿用 drain 的那一套，复制第二份判据必然漂移。**不要把 ③ 当冗余删掉**：前两层都是「恰好会有一次事件」的语义，漏一次就永久停住，而客户端 flush 在 `sessionBusyState !== null` 时主动让位、切走后 scope 也换了会话，于是用户侧看不到任何报错，只看到「消息一直没发出去」。回归：`__tests__/session/composer-queue-idle-sweep.test.ts`、`composer-queue-routes.test.ts` 的「入队即唤醒」（该文件与 `composer-queue-events-publish.test.ts` 都把 `scheduleComposerQueueAutoRun` 换成替身，否则真实 drain 会把后续用例要操作的条目消费掉、表现为 PATCH/DELETE 忽然 404）。

- **待发队列的「立刻发送」（steering，工具调用边界插入）**：队列默认语义是 `queued`（本轮跑完才发）；用户点队列面板上的 ↑ 会把条目改成 `steering`（`session_composer_queue.delivery_mode`），由**网关**在当前回合的**下一个工具调用边界**把它写成一条 user 消息（`session/composer-queue-steering.ts` + `stream.ts` 的 `applyComposerQueueSteeringInsertion`）。插入点唯一且不可挪动：必须在 `executeToolCalls` **之后**（本轮 `tool_result` 已全部落库）、下一轮 `runModelRound` 读取历史**之前**——早了历史里会出现 `assistant(tool_use)` 后面直接跟 user 而没有 tool_result，上游（Anthropic / OpenAI）必然拒绝；晚了就退化成排队。`runModelRound` 每轮都从 `message_v2` 重读历史，因此只要落库就够了，不需要打断、也不需要额外起一轮。五条硬约束：① **一次边界只插一条**（`takeComposerQueueSteeringMessage` 只取最早一条）：连续多条会产生「连续 N 条 user 消息」，逐条插入才始终是合法交替；② **不可插入就降级为 `queued`**——网关只能把「图片 + 已有跨端副本」重建成模型输入，其余附件（file/audio/video、副本缺失、`requiresAttachmentRebind`）若留在 `steering` 上会永远发不出去（回合内插入点跳过它，auto-run 又轮不到非队首条目）；③ **暂停（等待审批 / 回答）时不插**（`hasPendingSessionInteraction`）：此刻历史里挂着未回填的 tool_result，条目保留 `steering` 等续跑后的边界；配套 UI 必须把面板上的 ↑ 置为 `aria-disabled` 并给出原因（`steerDisabledHint`）——「点了没反应」会被当成按钮坏了；④ **steering 优先于 FIFO 位置**：`takeComposerQueueAutoRun` 与 `syncComposerQueueBlockedNotification` 都先挑 `deliveryMode === 'steering'` 的条目（会话空闲时没有「下一个边界」，由 auto-run 直接起一轮）；⑤ **落库以 `itemId` 作 `clientRequestId`**（`persistStreamUserMessage` 幂等，重放不产生第二条），成功后广播 `user_message`（`StreamUserMessageChunk`）：客户端把它渲染成普通用户气泡（按 `messageId` 去重），并经 `composer-queue-events` 的 `onQueuedMessageSteeringApplied` 把本地条目摘掉——**不摘的话面板会一直显示一条「永远不会发出」的待发行，只有刷新（服务端已出队，水合后自然为空）才消失**。**这个事件必须由每一条流消费路径各自处理**：team 走 `conversation-runtime/stream/use-conversation-stream.ts` 的 `user_message` 分支；chat 端**不共用**那个 hook，而是 `run-send-message.ts` 与 `run-session-attach-effect.ts` 两处 `onEvent`，两者都调用 `conversation/render/apply-stream-user-message.ts` 的 `applyStreamUserMessage`（落库 + 摘队列 + 幂等）。漏掉 chat 任一处就是上面那条「刷新才消失」的现场缺陷；另外 `shouldShowRunEventInTranscript` 必须排除 `user_message`，否则它会作为**助手事件卡**再渲染一条。**入口必须由宿主显式开启**：`UnifiedComposerFeatures.queuedMessageSteering`（chat 端 `true`；team 端暂为 `false`——它虽然复用同一个 `useConversationStream.handleEvent`，但 team 的 snapshot / 分组渲染路径没有针对「运行中被插入一条 user 消息」验证过，开启即会多出按钮而未经覆盖），未开启时面板只保留排队语义。总开关 `OPENAWORK_DISABLE_COMPOSER_QUEUE_STEERING=1`。
- **输入历史（服务端落库）**：输入框上下键调出的历史原先只活在浏览器 Zustand 内存（无 persist，刷新即丢），现以网关 `session_composer_input_history` 表为唯一真相源（`session/composer-input-history-store.ts` + `routes/session-composer-input-history.ts`）。按 `session_id` + `user_id` 归属，**每会话固定只保留最新 50 条**（写入后在同一事务内裁剪，自增 id 兼作顺序与裁剪依据）；相邻重复不重复插入，非相邻重复保留。`GET/POST /sessions/:id/composer-input-history` 分别水合与追加，POST 支持批量（新会话建立后把 pending 期间的输入一次迁入）并返回落库后的全量，客户端直接覆盖本地缓存，避免两端各写一份裁剪逻辑。客户端 `use-composer-input-history` 保留内存缓存做即时上下键体验：进入会话时水合、发送成功 / 入队时乐观写入后台落库，晚到的水合响应按请求代号丢弃；网关不可达时降级为本地记录，**不阻塞发送**。草稿不入库；会话删除经 FK CASCADE + `session-delete-recovery-statements.ts` 清理。**客户端内存缓存必须按 scope 总数淘汰**：`MAX_COMPOSER_INPUT_HISTORY_ENTRIES`（50）只约束单个会话，管不住「访问过的会话越来越多」——每进一个新会话就多一个键，而唯一删键的路径是 pending 迁移，因此实测（合成数据）500 个会话能留下 500 个键 / 25000 条记录常驻。现在 `stores/chat/composer-input-history.ts` 用 `MAX_COMPOSER_INPUT_HISTORY_SCOPES`（20）按 LRU 淘汰：枚举顺序即 recency（对象的字符串键按插入顺序枚举，所以「先删再插」把该 scope 移到末尾，淘汰从头部取），`recordEntry` / `replaceEntries` / `moveEntries` 三条写路径共用 `withScopeRecency`。**`moveEntries` 必须先写 target 再删 source**——反过来时淘汰可能先把 target 剔掉，迁移白做。淘汰只损失「本次浏览期间的内存缓存」（下次进入重新水合，网关是唯一真相源），不丢数据；`replaceEntries` 在内容完全相同时仍整体早退（既有测试要求 `historyByScope` 引用稳定，避免历史浏览的 effect 空转），因此**内容不变时不会刷新 recency**，这是有意的取舍。
- **消息轮次身份与快照对账（「提交回答后正文错位 / 消失」的根因）**：网关按**轮**持久化助手消息——带 `tool_use` 的中间轮 `clientRequestId` 是 `<req>:assistant:<n>`（`stream-model-round.ts` 的 `createIntermediateAssistantRequestId`），终轮沿用 base `<req>`，工具结果另存 `role='tool'` 行（客户端 `normalizeChatMessages` 跳过该 role，结果已并入 assistant 的 parts）。三条必须同时成立的不变量：① **分片身份分两类**——`text` / `reasoning` 的 id 是 `${messageId}:text`（多段时 `${messageId}:text:<n>`）/ `${messageId}:reasoning:<n>`（`partsFromOrderedAssistantContent`、`appendStreamingTextDelta`），**天然绑定消息 id**，而本地消息 id 与快照消息 id 必然不同 → 这两类分片永远无法按 id 对齐；`tool` 的 id 两侧同源，都是上游 `toolCallId`（实时 `upsertStreamingToolSegment`、快照 `partsFromOrderedAssistantContent` / `partsFromAssistantTrace`），按 id 即可对齐——**web 侧没有任何代码产出或消费 `prt_*` 形态的 part id，不要为「快照可能是 `prt_*`」加防御层**。按 id 合并时前者会以两份分片并存，合并结果是 `[reasoning快照, text快照, reasoning本地, tool]`——思考被拆两段、正文被夹在中间，且**不会自愈**（下一拍快照的 part id 已全在本地集合中，走「同 id 集合」分支时仍原样保留无对应项的本地分片），只能等整个消息列表被重建（attach / 切会话）才恢复，表现为「错位几秒后自己好了」。收口在 `trace-codec.ts` 的 `dropSupersededLocalTextParts`：只丢 id 以 `${本地消息id}:` 开头、且快照**已带同类分片**的 `text` / `reasoning`，并且调用方只在快照已落定（`status !== 'streaming'`）时传 `localMessageId`——流式期间快照只是更早的一拍，丢弃会抹掉用户刚看到的内容。② **请求 id 判定方向不可对称**：`request-id.ts` 的 `canAdoptSnapshotRound` 只允许「本地 base → 快照中间轮派生」这一个方向；反方向（本地派生 vs 快照 base）是已落库中间轮 vs 终轮，绝不折叠。**它只用于两处**：`snapshot-reconciliation.ts` 里「这个候选能否参与配对」与「未匹配的本地消息该不该无条件追加到末尾」——直接比 `clientRequestId !==` 会把同一请求的中间轮误判成不同请求，前者导致本地副本永远对不上快照（错位 / 消失），后者把正文搬到别的轮次之后。**`message-equivalence.ts` 里的等价 / 去重判据（`areStronglyIdenticalMessages`、`compareSnapshotMessages`、`areLogicalMessageDuplicates`、`areSameAssistantMessageContent`、`areLikelySameNearbyUserMessage`、`SnapshotDuplicateIndex`）必须保持「两侧都有 id 且不等即判不同」的保守方向，不得改成 `canAdoptSnapshotRound`**：那些函数的作用是「折叠」，放宽等于允许把终轮吞进中间轮。③ **「提问暂停」是轮次边界，「审批暂停」不是**——两者不可对称处理。`onQuestionAsked` 必须当场把当前累积轮落成历史消息并推进 `currentRoundIndex`（`closeCurrentStreamingRoundIntoMessage` 返回实际提交的轮次号，无内容可提交时返回 `null` 且**不得**推进）。不提交则这一轮只活在实时气泡里（回答走 `questions/reply` → `resumeAnsweredQuestionRequest` → `continueFromApprovedToolResult`，是**网关侧**续跑、不经过客户端；而客户端这条流的 `done` 又在 `pausedForQuestion` 分支直接 return，两头都不会提交），气泡一消失正文与工具卡整段丢失，只能等下一拍快照带回来；不推进则续跑内容与刚提交的那条**同键**，在 `SnapshotDuplicateIndex` 里被 `areStronglyIdenticalMessages`（两侧 `clientRequestId` 相同即视为同一条）当成同一回合并顶掉。**审批暂停恰恰相反**：`onDone` 只在 `pausedForQuestion` 分支提前 return，`tool_permission` 走正常收尾路径（`finalizeStreamMessage`，带 base `clientRequestId`）提交，且审批后的续跑由网关在**同一 request** 内从 `nextRound` 起（`stream-runtime.ts` 的 `deriveResumeRound`）——若在 `onPermissionAsked` 里也提交，一轮会被拆成两条、轮次号还会多推进一次。仍然**不能**改调 `resetStreamState()`——它会抹掉 `recoveredStreamSnapshot` / 助手消息 id，回答后重启的输出接不回来（「提问一弹出就断流」）。④ **「按轮」的数据不能用「按请求」的容器兜底**：`use-chat-render-data.ts` 的实时气泡在有序 parts 为空时会退回 legacy 扁平 trace（`buildLegacyStreamingTracePayload`），而它的 `toolCallCards` 来自 `rightPanelState` —— 那是**整个请求**累积的工具（`startChatRightPanelRun` 只在请求开始时清空，轮次边界不清）。流式期间 `parts` 为空的窗口只有一处：轮次边界刚提交、下一轮首个 delta 未到（`commitStreamingRound` 已清空 segments 与 thinking buffer），此时把 `toolCallCards` 拼进 trace，`partsFromAssistantTrace` 会按 `reasoning → text → tool` 重建出「空正文 + 上一轮全部工具卡」，于是上一轮的待办 / 工具卡片在**新气泡的位置**重新渲染一遍（「整块卡片换到了别处」）。因此流式期间一律 `toolCallCards: []`，只有恢复快照路径（非流式，`streamingSegments` 尚未被 `ensureAttachStateInitialized` 填充）才用它兜底；`toolCallCount` 元信息同口径。同类陷阱：新增任何在实时气泡上渲染的「按轮」数据时，先确认它的容器作用域是轮还是请求。⑤ **`clientRequestId` 是「请求」级身份，不是「轮」级身份——空壳气泡不得顶掉已定稿消息**：终轮的 `clientRequestId` 就是 base 请求 id `<req>`，与实时气泡的 `activeStreamClientRequestId` **完全相同**。而 `done` 早于网关 `finalizeAssistant` 落库（见 `final-round-confirmation.ts`），收尾瞬间会话状态仍是 `running`，attach 准入因此通过并**重新附着**，`streaming` 又被置为 true——于是 `chat-render-merge.ts` 的 `matchesRequestId`（旧实现只比这一项）会把一个**内容为空**的实时气泡当作终轮的同一条消息替换上去：`[ '做一下', '先看一眼现状。', '' ]`。数据层完好，所以切换会话 / 刷新（重建列表、不再有 overlay）立刻恢复——现场就是「跑过工具的一轮结束后，最后一条回复不见了，**只有盯着看跑到完成**才出现」。两条不变量收口在 `mergeStreamingEntryIntoHistoricalEntries`：空壳气泡只在「历史那条本身仍未定稿（`status === 'streaming'`）」时才允许替换；且**本请求已有定稿消息（终轮 `req` 或任一中间轮 `req:assistant:<n>`）时，空壳气泡整体不渲染**（它的正当用途只有「首个 token 未到」的占位）。回归见 `components/chat/message/streaming-overlay-keeps-final-reply.test.ts` 与 `streaming-overlay-status-matrix.test.ts`。**`error` / `cancelled` 终态不得被 overlay 覆盖**：它们同样带 base 请求 id，但语义是「这次尝试失败了 / 被停止了」的历史事实，不是某一轮的未定稿副本。若按请求 id 认亲替换，用户就再也看不到那条错误（实测形态 `[ '做一下', '重试后的正文' ]`——错误消息整个消失），而失败原因恰恰最需要留痕。因此 `matchesRequestId` 显式排除这两种 status；只有 `streaming`（占位，替换幂等）与 `completed`（同一轮重放）可被认亲替换。**精确 id 命中（`matchesMessageId`）不受此限**——那是同一条消息的占位替换，与轮次身份无关。**跑 `apps/web` 的测试必须走包脚本**（`bun run --filter @openAwork/web test`，它带 `cross-env NODE_ENV=test`）：直接 `bunx vitest run` 会以 `NODE_ENV=production` 加载 `react.production.js`，而 **React 的生产构建不导出 `act`**，所有 jsdom hook / 组件测试都会以 `TypeError: React.act is not a function` 失败——那是调用方式问题，不是测试基建坏了，别据此下结论。
- **折叠执行过程（「消息展示」四档）**：设置项 `executionTraceMode`（`never-collapse` / `collapse-after-answer` / `collapse-always` / `minimal`）决定**过程段**的默认态；段内每张卡片的展开态由 `toolCallsExpandedByDefault` / `toolExpandedOverrides` / `reasoningExpandedByDefault` 控制 —— **唯一例外是 `never-collapse`**，它是过程级总策略，必须让「过程与卡片一并展开」，因此经 `useToolExpandDefault()`（工具卡，首行直接 `return true`）与 `AssistantReasoningBlock` 的 `expandByDefault`（思考块）**强制覆盖**上面那些细项；`collapse-always` / `minimal` / `collapse-after-answer` 不越权。「过程段」= 一条助手消息里相邻的 `reasoning` / `tool` / `event` 分片，聚合在 `components/chat/execution-trace/group-execution-segments.ts`（**在 `groupMessageParts` 之后**：工具分组是段内的事，先分组再聚段，摘要行的计数才与展开后一致），折叠容器是 `execution-trace-section.tsx`，状态机是 `use-execution-trace-collapse.ts`。六条不变量：① **必须可见项优先于任何档位**——段内有 `running` / `paused` / 待审批 / `isError` / **`status === 'failed'`** / **已结算的提问工具（`isQuestionToolName`）** / compaction 事件时强制展开且折叠头 `aria-disabled`（附 `title` 说明原因），「简洁」档靠同一判据做白名单，**不得整段 `return null`**（那会把等待批准的工具卡一起吞掉）。**提问是唯一「结算后仍强制可见」的普通工具**：它不是执行过程而是对话记录，历史会话重载时没有 pending 面板，那条只读问答摘要（`question-answer-preview`）是回看「当时问了什么、答了什么」的唯一依据；等待回答期间的那一条已在数据层被 `shouldSuppressQuestionToolCall` 剔除，所以本判据不需要再判结算状态。`status === 'failed'` 必须单独判：`isError` 来自工具结果的错误信封、`status` 来自调用生命周期，两者可以只有一个，只认 `isError` 会让一部分失败卡片在「简洁」档静默消失（与设置页文案「待审批 / 失败的工具仍会显示」直接矛盾）；② **手动操作优先于档位，但换档即失效**——过程段复位 `useExecutionTraceCollapse` 的 `setOverride(null)`，思考块复位 `AssistantReasoningBlock` 里跟 `executionTraceMode` 的 `setUserInteracted(false)`，**两处都要**（残留覆盖会让第一次切换看起来没生效；思考块那条尤其隐蔽：`userInteracted` 一旦为 true 就恒真，切到「完全不折叠」也仍然收起，且只有重新挂载组件才恢复）；③ **单项段不折叠**（`collapsible = items.length >= 2`）：单个工具卡本身已是一行折叠头，再套一层既无收益又多一次点击；④ **「回合结束」判定用请求 id，不能用 `message.status`**——网关按轮持久化，中间轮在下一轮开始时就已 `completed`，按状态折叠会让前几轮在执行途中逐个收缩；宿主（`use-chat-render-data.ts`）传 `turnActive = isMessageInActiveTurn(message.clientRequestId, activeStreamClientRequestId)`（`request-id.ts`，复用 `isDerivedAssistantRequestId` 的方向性），并把 `activeStreamClientRequestId` 同时加进 `closureDeps` **与 `useMemo` 依赖**（漏任一处都会卡在旧闭包上）；`renderS（⚠ 此处之后的原文在 2026-12 的工作区改动中被工具输出截断而丢失，git 历史中亦无对应内容；需要时请重新补充。）
- **扁平 trace 重建的分片顺序：正文必须排在工具之后（「收尾轮总结与工具卡上下颠倒」的根因）**：`partsFromAssistantTrace`（`packages/shared/src/assistant-trace.ts`）是**兜底**路径——它拿到的 `AssistantTracePayload` 只有拼接后的 `text` 单串与 `toolCalls` 数组，**没有逐分片位置信息**。旧实现固定按 `reasoning → text → toolCalls` 压平，于是一轮里「先跑工具、最后写总结」（`tool_use → tool_use → text`，即每一轮带工具的**收尾轮**）时，总结被排到工具卡**上面**，整块颠倒。现在改为：**`trace.text` 非空时把 text 分片放在工具之后**，为空时不产出 text 分片（`tool → text` 是「先执行、后总结」唯一可能的相对顺序）。**为什么其它消息不受影响**：只跑工具的中间轮 `text` 为空、只有正文的轮次没有工具，都不构成「正文 + 工具」共存；只有收尾轮会同时具备两者。**想拿到真实交错顺序（text → tool → text）必须走分片有序的路径**——快照侧 `partsFromOrderedAssistantContent`（按网关持久化的 wire 顺序）、实时侧 `streamingSegments`（`appendStreamingTextDelta` / `upsertStreamingToolSegment` 都只追加到末尾），本函数**不得**被当作顺序来源使用。回归：`packages/shared/src/assistant-trace.test.ts`。**同一个顺序还必须在 UI 渲染层成立，且只有两处**：`ChatPageSections.tsx` 的 `AssistantPartsContent`（parts 有序，按 wire 顺序渲染，无需重排）与 `AssistantTraceContent`（扁平 trace，**必须把正文块放在工具卡之后**）。后者曾把 `payload.text` 排在 `groupConsecutiveTools(payload.toolCalls)` 之前，于是同一条消息「运行中正确（走 parts）、刷新后颠倒（走 trace）」——两条路径的渲染顺序一旦分叉，用户看到的就是「刷新把总结挪到工具卡上面」。**改动其一时必须同步另一处**，并以「工具卡索引 < 正文索引」的 DOM 顺序断言锁住（回归：`ChatPageSections.test.tsx` 的「trace 路径把正文排在工具卡之后」）。
- **输入框统计栏的上下文占用必须叠加「本轮已生成」增量（「永远慢一组消息」的根因）**：上下文数值只有两个来源——网关的 `usage` 事件（精确）与本地估算（`* 估算`）。而 `usage` 是**轮级**的（`routes/stream.ts` / `stream-runtime.ts` 都在 `runModelRound` 返回后才 `buildStreamUsageChunk`），于是同一回合的多轮工具循环里，第 N 轮生成期间最近一次上报仍是第 N-1 轮的完整值；更要命的是 `streamingUsageDetails.totalTokens` 在 reported 存在时直接取上报值（不叠加正在流出的输出），reported 分支又会压过估算——仪表因此**冻结在上一轮，直到该轮结束才跳变**，而正文是 token 级实时渲染的，观感就是「慢一组」。收口有两处：① `stream-usage.ts` 的 `ChatBackendUsageSnapshot.receivedAt`（客户端收到该上报的 `Date.now()`，**三个**实时写入点必须传——`use-conversation-stream.ts`（team 与协议层）、`run-send-message.ts`（chat 主链路）、`run-session-attach-effect.ts`（attach / 断线重连；**漏掉它这一路的仪表会继续冻结**）。同一个处理块里 `run-session-attach-effect.ts` 的 `accumulatedUsage` 刻意**不带**（它只是恢复快照的重建材料，语义偏历史）。时刻一律在 `setState` 的 updater **外部**取：updater 由 React 在渲染阶段执行、可能被推迟，拿它当到达时刻会把 `receivedAt` 推后并跨过下一个轮边界，让后一轮也被判成「已上报」）；② `context-usage.ts` 的 `resolveContextInflightTokens` 用「当前轮开始时刻（`activeStreamRoundStartedAt`）晚于最近一次上报时刻」判定实时缓冲区里的内容是否**尚未**被上报覆盖，命中才把 `streamingOutputTokens` 作为 `inflightTokens` 叠加。**`receivedAt` 不得删**——它唯一的用途就是这条判定，看着"没用"但删掉即静默退化为冻结显示。三条判据不可放宽：① 任一侧时刻缺失一律不加（宁可慢一拍，也不能把已上报的输出重复计入——那会让数字先虚高再回跳）；② **`recovery`（`stream-recovery.ts`）刻意不传** `receivedAt`：重放的是历史事件，无法判断它与当前轮的先后，等实时流的下一条 `usage` 到达即恢复；③ 叠加后 `estimated` 置 `true` 且带 `inflightTokens`，`composer-stats-bar-entries.ts` 的 tooltip 据此拆成「上报值 + 本轮已生成 N（估算）」——**不能把它当纯精确值展示**，它是下界。**已知的真实回落（不是缺陷）**：`reportedTotalTokens` 取 `peakTotalTokens`（回合内各轮的 max），当后续轮总量小于历史峰值时（工具结果被截断 / 触发压缩 / 上下文被裁剪），上报值不前进而 `inflight` 归零，数字会从「峰值 + 本轮增量」掉回峰值——那是上下文确实变小了，不是重复计数；**增量只覆盖正文**（`visibleStreamBuffer`），只产出思考的轮次增量恒为 0，那是有意的（reasoning 通常不进后续轮上下文，算进去反而高估）。回归：`context-usage.test.ts`（增量叠加 / 轮边界不叠加 / 时刻缺失 / 非流式 / 估算分支不叠加）、`stream-usage.test.ts`（时刻透传 / 跨轮推进 / 迟到旧轮不推进）。
- **图片按「张数」计价，常量必须网关与客户端同源（`packages/shared/src/token-estimate.ts`）**：上游对每个 media part 收**近似固定的 token 数**（OpenAI `detail:high` ≈ 1100、Anthropic ≈ 1600），与 base64 编码长度毫无关系。`ESTIMATED_IMAGE_TOKENS`（1600，取各家上限的较大者）与 `TEXT_CHARS_PER_TOKEN`（4）是这一口径的唯一来源，两侧都从这里取——**禁止**在任一侧重新写字面量靠注释对齐。三条不变量：① **网关**（`compaction/media-payload-estimate.ts` 的 `stripMediaPayloadsForEstimate`）在估算前把所有内联媒体（`data:` URL 字符串 / `Uint8Array`）递归替换成固定长度占位符再序列化，否则一张 1.5 MiB PNG 会按 base64 长度算成 ~548K token 并**在第一轮就误触发自动压缩**（历史事故，该文件注释有记录）；`compaction/tool-context-policy.ts` 的 `estimatedImageTokens` 直接引用 shared 常量。② **客户端**（`conversation-runtime/messages/compaction.ts` 的 `estimateMediaTokens`）数**两种入口 × 三种媒体**并叠加到文本估算上：顶层 `input_image` / `input_audio` / `input_video` 各计一个（判 `item.type`，与 `parseInputImageContent` 同一口径），加上 **工具结果截图** `tool_result.attachments`（`parseInputImageAttachments`）。**四类缺一不可**——`computer_use` / `read` 读图的附件同样发给上游、按 part 计费，网关的递归 walker 本来就会数到；只数顶层就是单边低估，与「两处同口径」直接相抵（复查时补上的缺口）。**音视频这两支目前是防御性对齐**：网关侧只有类型定义、**从不写入** `input_audio` / `input_video`（前端同样只在 `media-renderer.tsx` 备了渲染、composer 无产出），所以现在不会改变任何实际数值；保留它们是为了让 switch 与网关 `estimateMessageTokens` 的三个 case 一一对应，等能力上线时口径已经对齐。**不要**因为「暂时没数据」删掉这两支——那正是本轮修掉的那个结构性不一致的成因。
  ③ **`message.tokenEstimate` 只含文本（`thinking + text`），不得让它开始包含图片**，否则会与 ② 双算。**已知残留**：工具输出正文里的 `data:` URL（`read` 读二进制等）在客户端仍按字符计价（会高估），网关侧已被 ① 覆盖；要收口需对 trace `content` 先 `JSON.parse` 再递归，成本明显高于收益，暂不处理。回归：`compaction.test.ts`（按张数 / 多图叠加 / 非图片分片不计）、`__tests__/compaction/media-payload-estimate.test.ts`、`__tests__/routes/stream-usage-estimation.test.ts`。
- **快照对账不得丢弃「本地已流出、快照还没有」的工具分片（「结论正文被并到上一条消息里」的根因）**：网关那几拍快照可能只落库了正文那一段（工具还在跑、结果尚未回填），它与本地实时分片**没有任何 part id 交集**。此时只要判定「以快照为准」，本地正在跑的工具分片就被整块抹掉 —— 历史消息只剩正文，而实时气泡（overlay）仍握着工具卡，两侧再也匹配不上（`chat-render-merge` 的强匹配依赖 `toolCallId` 交集），同一条消息被拆成「正文一条 + 思考/工具一条」。现场表现就是**结论正文被并到了上一条消息里、思考与工具卡留在后面**，而刷新（不再有 overlay、网关 orderedParts 完整）后恢复正常。两处收口，缺一不可：① `trace-codec.ts` 的 `reconcilePartsById` 在**本地有 `tool` 分片、快照一个 `tool` 都没有、且两侧正文可对齐**（相等 / 互为前缀 / 一侧为空）时，直接返回本地分片（本地顺序即 wire 到达顺序，这一拍它更完整）；两侧都带工具时属于正常合并，不在此列。② `snapshot-reconciliation.ts` 的候选匹配分支里，`mergedParts` **不能**再以 `matchedByParts` 为前置条件 —— 走到那里已经确认是「同一条消息」（part 重叠 / 同一用户请求 / 相邻用户消息 / 正文等价任一），只要两侧都带 parts 就必须交给 `reconcilePartsById`，否则早期快照会整条顶掉本地副本。回归：`trace-codec.test.ts` 的「早期快照不得抹掉工具卡」与 `snapshot-reconciliation.test.ts` 的「早期快照只带正文时不得丢本地工具分片」。**副作用已核对**：合并后 `content` 变为 parts 的 trace 序列化（`contentFromParts`），那是既有不变量（`content === contentFromParts(parts)`）；断言正文的测试必须用 `readAssistantTracePayload` 取文本，不要直接比 `content`。
- **构造上游历史的两条路径必须同口径：`assistant(tool_calls)` 之后才允许出现总结正文**：网关有两条把持久化消息投影成「模型输入」的路径——主路径 `message-to-model-messages.ts` 的 `toModelMessages`（正常回合）与旁路 `session/session-message-store.ts` 的 `buildNormalizedConversationFromHistory`（供 `session-compaction.ts` 生成压缩摘要）。两者原先都**先 push 一条 `assistant(content=全部 text, toolCalls)`、再 push 工具结果**，于是同一轮「先工具、后总结」（`parts` / `content` 顺序为 `text? → tool… → text?`）被压成「总结与 tool_calls 同级、排在 tool 结果之前」——模型据此会认为「总结时工具还没跑完」，进而重复调工具 / 重复总结。收口方式一致：按 wire 顺序找到**最后一个有效工具条目**（`toModelMessages` 用 `findLastToolPartIndex`，要求 `tool.length > 0`；V1 侧用最后一个 `tool_call` / `tool_result` 的 content 下标），把它**之前**的正文并进带 `toolCalls` 的那条 assistant（模型「边说边调工具」的合法形态），把它**之后**的正文单独落成一条 assistant，排在全部工具结果之后。三条不可动：① 尾部正文为空（含纯空白）时**不得**额外产出空 assistant；② 只有正文的轮次不切分；③ 只有工具的轮次不产出尾部空条。**改动其一时必须同步另一处**，回归：`__tests__/message/assistant-text-after-tool-order.test.ts` 与 `__tests__/session/assistant-text-after-tool-order.test.ts`（两组用例的期望序列逐字对应）。
- **文件 diff 全文只在传输预算内落库，且 `modified_files_summary` 不携带全文**：`fileDiffs[].before` / `after` 是**整个文件的全文**，一次 `workspace_reconcile` 能带 401 个文件、单条 part 到 15 MB（实测库里 `fileDiffs` 合计 **900 MiB**、`modified_files_summary` 合计 **232 MiB**，是 14 GB 库里除过程日志外最大的一块）。但全文**永远传不到客户端**——`/recovery` 出口的 `slimMessagesForRecovery`（`routes/session-route-helpers.ts`）把 `fileDiffs` 的 `before`/`after` 裁到 `SLIM_DIFF_TEXT_MAX_CHARS`（3000）、且只发前 5 条（`SLIM_DIFFS_MAX_ENTRIES`），而 `part_v2` 是它唯一数据源。超出部分是**只进不出**的死重量：它同时被 `rawContent`（对象）与 `content`（`JSON.stringify` 后的 UTF-16 字符串，含中文时每字符 2 字节）各背一份，而 `ModifiedFilesSummaryCard` 只渲染文件名 / 状态 / `+N / -N`（最多 6 条），一个字节都不读。因此**两处入口收口**：① `tools/modified-files-summary.ts` 的 `traceFileDiffs` 按 `SLIM_DIFF_TEXT_MAX_CHARS` 裁 `before`/`after` 后再落库（`tool_result.fileDiffs` 与 `turnFileDiffs` 共用这一批对象）；② `buildModifiedFilesSummaryContent` 的 `files` **只保留元数据**（`before`/`after` 置空字符串），因为它是变更清单不是 diff 数据源——消费方只有卡片（只读 `file`/`status`/`additions`/`deletions`）、`affected-changes.ts`（只读 `file`/`clientRequestId`）、模型侧（只读 `title`+`summary`）。**`buildModifiedFilesSummaryContent` 必须逐项浅拷贝**：`mergeFileDiffs` 把同一批对象同时放进 `turnFileDiffs` 与 `tool_result.fileDiffs`，就地置空会把工具卡的 diff 一起清掉。完整内容另有通道：`GET /sessions/:id/file-changes?includeText=true` 从 `session_file_diffs` + `file-backups/` 备份读取（备份在工具执行时的 `beforeWriteBackup` 就已创建，早于 `traceFileDiffs`，裁剪不丢数据）。两个预算常量都在 `packages/shared/src/tool-output-truncation.ts`，**改一个必须同时确认入口与出口两侧**，否则会出现「库里存了 15MB、出口只发 3KB」的错配。实测效果：单条 15.31 MiB → 2.69 MiB（5.7×），其中 summary 部分 15.31 MiB → 0.20 MiB（76×）。回归：`services/agent-gateway/src/__tests__/tools/modified-files-summary.test.ts`。
  **出口侧同样必须覆盖 `modified_files_summary`（这是历史数据的唯一兜底）**：`session-route-helpers.ts` 的 `slimContentItem` 原先只处理 `tool_result` / `tool_call`，其余类型 `return item` —— 于是库里 15.31 MiB 的 summary **完全不经过瘦身**直达客户端（解析成对象约 22 MiB、再序列化成 `content` 字符串约 25 MiB，客户端又同时持有 4 个会话 ⇒ 标签页被压到 1.5 GB，现场反馈）。现在 `slimModifiedFilesSummary` 把 `files[].before` / `after` 置空（**逐项浅拷贝**，库里同一批对象可能被其它路径共享），只保留 `file` / `status` / `additions` / `deletions` / `clientRequestId` 与 `title` / `summary`，实测 **77×**（15.31 MiB → 0.20 MiB），清单条数不变（卡片要显示「另外还有 N 个文件变更未展开」）。**这一刀与写入侧的裁剪不是重复**：写入侧只对**新数据**生效，历史 part 仍是旧形态，没有出口这一刀就必须清库才能见效。回归：`__tests__/routes/slim-messages-recovery.test.ts` 的「modified_files_summary 剥离全文」。
- **审查面板按文件聚合，块级回滚由前端合成内容**：`session_file_diffs` 的主键是 `(session_id, request_id, file_path)`——同一文件被改 N 次就落 N 行，而审查者面对的是「这个文件最后变成什么样」，逐行铺开只会让列表变成同一文件名的重复堆叠。列表因此在**数据入口**聚合（`apps/web/src/pages/chat-page/panels/review-panel-file-groups.ts` 的 `groupReviewPanelFiles`）：一个文件一行，`merged.before` 取最早一条、`merged.after` 取最新一条，增删行用 `summarizeSnapshotDiff` 重算（**不能**把各条 `additions` 相加——那会把同一行被改两次记成两次改动，数字比 diff 里看到的还大）。聚合必须放在 `FusionReviewTab` 的 `useMemo` 里而不是渲染层，否则分区徽标 / 批量按钮 / 状态栏各算一遍，会出现「显示 1 个文件，却提示有 3 个待审查」。四条口径不可动：① `merged.after` **必须**取最新一条（**含** `manual_revert` 行）——每行的 `after` 就是「这次写入后的磁盘内容」，所以最后一条恒等于当前磁盘内容，块级回滚后也自动反映；② `editCount` 与 `reviewableEntries` 都要排除 `source_kind='manual_revert'`（回滚不是待审查改动，再次审查会反向重放）；③ 整组审查状态**只在全组一致时**才给徽章（混合态返回 `undefined`），「还有没有待审查」由 `hasPendingReviewPanelFileGroup` 单独回答，两个问题不能合并成一个返回值；④ 拒绝必须按**时间倒序**逐条提交（`selectReviewPanelRejectEntries`）——每条回滚都要求「磁盘内容 === 该行的 `after`」，倒序回滚后磁盘恰好等于前一条的 `after`，才能一路回到会话开始前的内容；正序做则第二条起必然 409。**块级回滚**（diff 块头的「回滚此块」）走 `POST /sessions/:id/file-changes/revert-content`：目标内容由前端 `buildRevertedFileContent` 合成（块编号 `block:N` 是 `toUnifiedDisplayRows` 的展示层产物，只有渲染方知道用户点的是哪一块），网关只做两道门——归属 / 路径安全 + 「当前磁盘内容必须仍等于该 diff 行的 `after`」（不一致返回 409，绝不覆盖别人的改动）。它**不写审查决定**（用户只是手工改回某处，文件相对会话开始仍然有变更），落一条 `manual_revert` diff 行；确定性 id 按「会话 + 文件 + 目标内容」哈希，重复提交收敛到同一行，落库失败要回滚文件（否则磁盘已改而面板看不到，下一次整文件拒绝会因 `after` 对不上而永久 409）。两个已知边界：块级回滚只在 `unified` 布局提供（split 消费未编排的 `DiffRow[]`，没有 `blockId`）；`buildRevertedFileContent` 与 `UnifiedCodeDiff` 必须走同一条 `toUnifiedDisplayRows` 路径，换算法块编号就会错位、回滚到别处的改动。回归：`review-panel-file-groups.test.ts`、`review-panel-block-revert.test.ts`、`services/agent-gateway/src/__tests__/routes/sessions-file-content-revert.test.ts`。**另有六条易漏边界**（都是复查时补的，改动这块时必须一起看）：① **写盘互斥**——审查操作与块回滚都会写文件，`FusionReviewTab` 的 `reviewBusy = actions.busy || blockRevert.pendingTarget !== null` 必须同时传给列表的 `actionsDisabled` 与 diff 的 `revertDisabled`；两边各自只看自己的 pending 时，块回滚进行中仍能点「拒绝」，两个请求读到同一份磁盘内容、各自通过内容门，后写的一方把前者覆盖掉。② **pending 必须带文件名**——`blockId` 只是「这个文件里的第 N 处变（⚠ 此处之后的原文在 2026-12 的工作区改动中被工具输出截断而丢失，git 历史中亦无对应内容；需要时请重新补充。）
- **跨会话视图缓存必须按「字符体量」而不是「消息条数」限流**（`apps/web/src/pages/chat-page/conversation/snapshot/use-session-view-cache.ts`）：`ChatPage` 切会话时**不 unmount**（同一条路由只换 params），所以这份缓存会持续持有最近 N 个会话的完整消息数组（含工具输出全文）。原有的两条预算——`MAX_CACHE_SIZE`（4 个会话）与 `MAX_CACHED_MESSAGE_COUNT`（4000 条）——**条数相同、体量可以差两个数量级**：一条消息带上整文件快照就能占几十 MB（实测单条曾占 22 MiB 对象 + 25 MiB UTF-16 字符串），于是「3 条很重的会话」照样能撑爆内存而不触发任何淘汰。现在补第三条判据 `MAX_CACHED_CONTENT_CHARS`（8M 字符，UTF-16 下约 16 MiB），取 `message.content.length` 作代理——`content` 是这条消息的 trace 序列化（正文 + 每个工具 output 全在里面），是「这条消息有多重」最廉价且单调的信号；真去序列化整个对象来量字节会把切会话变成一次全量遍历。该值在 `save` 时算一次存进 `entry.contentChars`，**不要在 `exceedsCacheBudget` 里重算**——那个函数在淘汰循环里每轮都要跑。三条判据任一超限都淘汰最旧条目，且**保留至少 1 条**（刚存进来的当前会话不能被自己挤掉，即使它单独就超预算）。淘汰的代价只是「切回时重新拉一次 recovery」（缓存是纯优化，recovery 自己也有 10 轮窗口），所以宁可淘汰得早一点。**单会话体量超过总预算一半时不缓存（切走即释放）**：这是针对「大会话把标签页压到 GB 级」的取舍——实测一个刚跑过大量工具调用的活跃会话，`/recovery` 的 10 轮窗口**出口瘦身后仍有 17–24 MiB**（934 个 part、每个约 18 KB，全是真实 stdout / 工具结果，不是冗余），一份就吃掉整个 8M 字符预算，而 `MAX_CACHE_SIZE` / `MAX_CACHED_MESSAGE_COUNT` 都拦不住它（条数少、条目少，但每份极重）。这类会话缓存收益极低（切回本来就要重建整棵渲染树，省下的只是那次 HTTP 往返），因此 `save` 里 `contentChars > MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS` 时**先删掉同会话的旧条目再直接返回**——只 return 不删会让上一次（体量还小时）存进去的那份继续占着内存。「略超总预算但低于单条目上限」仍然**保留**（当前视图不能被自己挤掉），两个语义刻意不同。回归：`use-session-view-cache.test.tsx` 的「字符体量超预算时淘汰最旧条目」「单会话超过单条目上限时不缓存」「同一会话先小后大时旧条目要被清掉」「略超总预算但仍低于单条目上限时保留」。
- **会话切换的「身份」与「内容」必须显式对齐（「切了会话还显示上一个会话」的根因）**：切换把两件事分派到了**不同的更新通道** —— `setCurrentSessionId` 是紧急更新（立刻提交），`setMessages` / `setRecoveredStreamSnapshot` 在 `useTransition` 里（可延迟、可被高优先级更新反复打断）。两者之间的窗口里 URL 与 `currentSessionId` 已是新会话、`messages` 还是旧会话的，任何「直接渲染 `messages`」的写法都会把旧转录画到新会话下。四条不变量缺一即复发：① **`messages` 必须带内容归属**（`useChatSessionLifecycle` 的 `messagesOwnerSessionId` + `messagesOwnerSessionIdRef`），且归属必须与写入 `messages` 的那次提交放进**同一个 transition**（否则又是「身份先到、内容后到」的同款错配）。对外暴露的 `messages` 在归属 ≠ `currentSessionId` 时返回模块级常量 `EMPTY_MESSAGES`，而 `messagesRef` / `rawMessages` 保留真实内容（缓存保存与流式回调要读它）。**不要把 `messagesRef` 也改成 scoped 值** —— 那会让切走时保存的缓存变成空数组。② **`sessionViewCache.save` 前必须校验归属**（`session-reload-transition.ts` 的 `shouldSaveSessionViewCache`）：`previousSessionId` 来自紧急 lane、`messagesRef.current` 来自 transition lane，快速连切 A→B→C 时前者已推进到 B 而后者仍是 A —— 存下去就是 `save(B, A 的消息)`，之后**每次**切到 B 都显示 A，直到该条目被淘汰或整页刷新。不匹配时宁可丢一次缓存（代价是切回时重拉 recovery）。③ **「同一会话的本地流」判据必须钉死在 `loadedSessionId`**（同文件的 `isSameSessionLocalStream`），绝不用 `activeSessionRef` 兜底 —— 后者在路由刚变、`setCurrentSessionId` 还没提交的窗口里可能已指向**目标**会话，兜底因此恒成立，判据退化成「只要在流式中就保留」，`runChatSessionSwitchEffect` 会整段跳过重置（`setCurrentSessionId` / `setMessages` / `resetStreamState` / 缓存保存全不执行），页面停在旧会话且 **effect 依赖不变、不会重跑，只能刷新**。配套：`useChatSessionLifecycle` 的镜像 effect **只跟 `currentSessionId`，绝不跟 `routeSessionId`** —— `activeSessionRef` 的语义是「本端正在接收事件的会话」，只能跟随**已提交**的会话身份。④ **实时气泡与骨架屏同样按归属门控**：渲染链路本身没有会话 id 判定（`visibleStreaming = streaming || recoveredStreamSnapshot !== null`，`mergeStreamingEntryIntoHistoricalEntries` 的签名里没有 sessionId，匹配不上时会把气泡追加到列表末尾），所以 `ChatPage` 传给 `useChatRenderData` 的 `visibleStreaming` 必须 `&& isMessagesOwnerResolved`，`showSessionSwitchSkeleton` 必须把「归属未确认」也算作切换中。另注：`useChatPendingActions` 的权限回复路径**跨 `await` 后必须用 `activeSessionRef` 校验会话**（`replyPermissionRequest` 往返期间用户完全可能切走，直接 `setMessages` 会把上一个会话的权限事件卡插进新会话）。回归：`session-reload-transition.test.ts`（`isSameSessionLocalStream` / `shouldSaveSessionViewCache`）、`use-chat-session-lifecycle（⚠ 此处之后的原文在 2026-12 的工作区改动中被工具输出截断而丢失，git 历史中亦无对应内容；需要时请重新补充。）

## 约定

### TypeScript

- `strict: true`、`noUncheckedIndexedAccess: true`、`noImplicitOverride: true`
- 模块系统：`NodeNext`（所有导入使用 `.js` 扩展名，即使源文件为 `.ts`）
- 强制使用 `consistent-type-imports`：纯类型导入必须使用 `import type { ... }`
- **禁止** `as any`、`@ts-ignore`、`@ts-expect-error`、空 catch 块、空函数——均视为错误

### 提交规范（husky + commitlint 强制执行）

- 格式：`type(scope): <中文描述>` — **scope 必填，描述必须以中文字符开头**
- 类型：feat | fix | docs | style | refactor | perf | test | build | chore | ci | revert | release
- 标题最大长度：100 字符
- 示例：`feat(gateway): 新增GitHub路由支持`
- scope 统一使用**小写**，优先采用模块 / 包 / 应用名（如 `gateway`、`web`、`shared-ui`、`agentdocs`）
- 正文 / 尾注可选；**禁止**出现任何 Sisyphus 协作尾注或相关协作痕迹
- 详细说明与示例见：`docs/commit-convention.md`

### 自动构建触发规则

- **默认普通提交不触发自动构建**：`feat / fix / docs / style / refactor / perf / test / build / chore / ci / revert` 提交只跑 CI（lint + typecheck + test），不会自动 bump 版本、不会自动打 tag、不会触发桌面端发布。
- **只有 `release(<scope>):` 提交会触发自动构建**：自上次 `desktop-v*` tag 以来，存在至少一条形如 `release(<scope>): <中文描述>` 的提交时，`auto-release.yml` 才会执行版本提升、打 tag 与触发 `release-desktop.yml`。
- **scope 决定构建哪些平台**：触发提交的 scope 会路由自动构建目标，`desktop-v*` 锚点 tag 仍照常推送（用于终止触发检测循环），但桌面端构建只在 scope 命中时才触发：
  - `release(desktop):` → 只构建桌面端
  - `release(mobile):` → 只构建手机端（EAS preview 构建 + preview 通道 OTA）
  - `release(all):` → 桌面端 + 手机端都构建（需要两端同时发布时的推荐写法）
  - 其他 scope（如 `release(preview):`、`release(auto):`、`release(gateway):`）→ 维持现状，只构建桌面端
- **手机端自动构建不产生 tag**：手机端由 `auto-release.yml` 通过 `workflow_dispatch` 调用 `release-mobile.yml`（`profile=preview`），**不会打 `mobile-v*` tag**；`mobile-v*` tag 仍严格表示正式 mobile release。
- **`EXPO_TOKEN` 未配置时手机端自动跳过**：`auto-release.yml` 会跳过手机端 dispatch 并在 workflow summary 中说明原因，不会导致自动发布流程失败。
- **推荐写法**：
  - `release(all): 准备发布预览版`
  - `release(preview): 触发自动构建并发布桌面预览版`
  - `release(auto): 收口本轮迭代并触发自动发布`
- **优先级**：自动 release notes 摘要会优先取最近一条 `release(<scope>):` 提交的中文描述。
- **手动通道仍可用**：`prepare-release.yml`、`release-desktop.yml`、`release-mobile.yml` 的 `workflow_dispatch` 入口不受影响，可在 GitHub Actions 页面手动触发。
- **bot 自身的 `build(release): 自动提升版本到 vX` 不算触发提交**，不会引发递归构建。

### 构建记录与构建码

- **身份来源唯一**：`scripts/build/version.mjs` 的 `getVersionInfo()` 产出 `version`（面客 semver）、`buildVersion`、`buildCode`；`vite-plugin-version.mjs` 把它们注入成 `__APP_*__` 常量。新增身份字段必须同时改这两处 + `apps/web/src/build-info.d.ts`。
- **构建码格式**：`b<YYMMDD>-<短哈希>[-dirty]`（如 `b261124-6d9e263c-dirty`）。日期段取**本地时区**的构建日期；同一天同一提交多次构建会得到相同构建码 —— 这是格式决定的，精确到单次构建要看记录里的 `buildTime`。
- **构建记录**：每次 `vite build`（`command === 'build'`）由插件调用 `recordBuild()` 追加一行 JSON 到 `.builds/build-history.jsonl`。写入失败只 `console.warn`、返回 `null`，**任何情况都不得阻断构建**。dev server 不写记录（不产出可交付产物）。`.builds/` 已 gitignore，可随时删除。
- **构建码展示**：全局右下角角标（`components/common/feedback/build-code-badge.tsx`）显示 `v<version> · <buildCode> ⬡`，点击复制「版本 + 构建码 + 构建时间 + 提交」，完整信息在 tooltip。`<768px` 与 `version === 'dev'`（无注入）时不渲染。
- **右下角占位（必须遵守）**：该角标是 `position: fixed` 的悬浮层，贴在视口右下角，`bottom` 取 `--build-badge-bottom`（`apps/web/src/index.css`，默认 `8px`）。**贴底的状态条必须让角标上移，而不是让状态条横向收缩**——状态条可能只有 ~250px 宽（终端侧停靠面板），而角标完整形态约 210px，横向怎么留 padding 都塞不下，只会把状态文字挤成空白。做法：在状态条自己的样式表里 `body:has(<该条的稳定选择器>) { --build-badge-bottom: <条高 + 8px> }`（现有案例：`TerminalPanel.css` 的 `body:has(.terminal-panel-collapsed-rail)` → `calc(36px + 8px)`，对应右端 `Gateway ready · <host>`）。角标的 `bottom` **禁止写成内联样式**，否则该规则被压死。状态文字本身仍要加 `overflow: hidden; text-overflow: ellipsis`，防止 long host 撑破条。

### 代码风格（Prettier）

- 单引号（`singleQuote: true`）、分号（`semi: true`）、尾随逗号（`trailingComma: "all"`）
- 行宽 100（`printWidth: 100`）、2 空格缩进、空格括号（`bracketSpacing: true`）
- 箭头函数参数始终加括号（`arrowParens: "always"`）

### 包名规范

- 所有 workspace 包使用 `@openAwork/` scope
- 包内所有导出必须经过 `src/index.ts`——禁止消费者直接导入内部模块路径

### React 版本对齐（`bun run check:react-alignment`）

- **同一份运行时只有三个消费者**：`apps/web`、`apps/desktop`、`packages/shared-ui`。三者的 `react` / `react-dom` / `@types/react` / `@types/react-dom` 必须**逐字一致**，基准取 `apps/web`（当前**精确版本** `19.3.0`）。任何一处单独升级都会让 `bun install` 解析出两份 React（`Invalid hook call`、context 串台、`@testing-library/react` 报 `React.act is not a function`）。
- **库包只能声明 peerDependencies**：`packages/shared-ui` 的 `react` / `react-dom` 必须在 `peerDependencies`（自身测试/构建用 `devDependencies`），**禁止写进 `dependencies`**——写进去会为它自己强制链接一份副本，与消费方那份并存。这正是本仓库曾经分叉的机制。
- **`apps/mobile` 是唯一例外**：它的 `react` / `react-dom` 由 **Expo SDK 钉死**（SDK 55 对齐 React 19.2.x；`expo-router` 的 peer 把 `react-server-dom-webpack` 锁在 `~19.2.4`），必须写成**精确版本**（不带 `^` / `~`），升级只能跟着 Expo SDK 走。它不依赖 `shared-ui`，所以不参与对齐，也不会被 shared-ui 的 peer 影响。
- 该检查已接入 `preflight` 与 `lint-staged`；改 `package.json` / `bun.lock` 后提交前会自动跑。**升级 React 的正确顺序**：改 `apps/web` → 同步 `apps/desktop` 与 `packages/shared-ui`（peer + dev）→ `bun install` → `bun run check:react-alignment` → `bun run --filter @openAwork/web test`。
- **升级时注意 bun 的 optional-peer 复用**：`zustand` / `react-markdown` / `react-router` / `@testing-library/react` 的 `react` peer 在 `bun.lock` 里是**逐条解析记录**（`"zustand/react": ["react@x.y.z", …]`）。只改声明再 `bun install` 不会重解析这些记录，于是出现「web 是 19.3.1、zustand 仍链接 19.3.0」的双副本 → 全站 `Invalid hook call`。验证方式是 `readlink -f node_modules/.bun/zustand@*/node_modules/react`；要真正重解析必须删 `bun.lock` 后 `bun install`（会顺带把 lockfile 从 v1 升到 v2、并可能浮高其它传递依赖，例如 `@antv/g` 6.3.1→6.3.3 会因 `@antv/g-lite` 版本不同而与 `@antv/g-canvas` 的 `IRenderer` 类型冲突）。**因此除非确实需要，不要为拿一个 patch 版本重建整份 lock**；当前基线是**精确版本** `19.3.0`：`^19.3.0` 会被 bun 解析成最高可用 patch（19.3.1），而 `zustand` 等包的 optional peer 仍留在 19.3.0，于是又变成双副本 —— 只有写死精确版本才能保证全仓只有一份。

### ESLint 范围与规则

- 代码检查默认覆盖 `packages/`、`services/`、`apps/desktop`、`apps/mobile`；`apps/web` 当前按阶段性策略仍被根目录 ESLint 排除
- `@typescript-eslint/no-explicit-any`: error — 禁止 `any` 类型
- `@typescript-eslint/ban-ts-comment`: error — 禁止 `@ts-ignore`/`@ts-expect-error`
- `@typescript-eslint/consistent-type-imports`: error — 纯类型导入必须用 `import type`
- `@typescript-eslint/no-empty-function`: error — 禁止空函数体
- `no-empty`: error — 禁止空 catch 块
- 未使用变量以 `_` 前缀豁免（`_varName`，如 `_unused`）

### 命名约定

- 类/接口/类型：`PascalCase`（如 `AgentState`、`ToolRegistry`）
- 函数/变量：`camelCase`（如 `withRetry`、`computeDelay`）
- 常量：`UPPER_SNAKE_CASE`（如 `MAX_RETRIES`）
- 文件名：`kebab-case`（如 `state-machine.ts`、`sqlite-session-store.ts`）
- 前缀 `_` 表示有意忽略的变量（ESLint 豁免）

### 错误处理

- 禁止空 catch 块——必须记录日志或重新抛出
- 使用项目自定义错误类（`src/error/`）而非裸 `Error`
- 异步函数必须处理 rejection，禁止 unhandled promise rejection
- Zod 校验失败应在边界层（路由/网关入口）统一处理，返回结构化错误

### 浏览器端 id 生成

- 浏览器 / 移动端生成唯一 id 一律用 `@openAwork/web-client` 导出的 `createRandomUuid()`（内部按 `crypto.randomUUID` → `crypto.getRandomValues` → `Math.random` 依次降级）。
- **禁止**直接调用 `crypto.randomUUID()`：该方法只在**安全上下文**（HTTPS / localhost）下存在。通过 `http://<内网 IP 或内网域名>` 访问时它是 `undefined`，抛 `TypeError: crypto.randomUUID is not a function`；这类调用又多在 toast / 消息规范化 / 请求 id 等非关键路径上，一旦抛错会顺着 React 树把整页打崩（典型表现：团队页白屏 + unhandled rejection）。
- 兜底项 `Math.random` 仅允许用于瞬态 UI id，不得用于 token / 幂等键 / 签名等安全语义。
- 该工具由 `@openAwork/web-client` 导出，而 `apps/mobile` 的 Metro 按包入口（`dist/`）解析。**新增或修改 web-client 的导出后必须执行 `bun run --filter @openAwork/web-client build`**，否则 mobile 侧拿到滞后的 `dist`，源码里新加的导出会静默变成 `undefined`（表现为 `xxx is not a function`，且 web 侧因 alias 到源码而完全不复现）。各处 vitest 已 alias 到源码，测试不受构建顺序影响。

### 时间与时区（服务端时间必须按 UTC 解析后本地展示）

**现象与根因**：网关 SQLite 的时间列由 `datetime('now')` 写入 —— **UTC、秒级、空格分隔、不带时区后缀**（`2026-11-18 15:48:55`）。而 `new Date(str)` / `Date.parse(str)` 在 V8 中按**本地时区**解释这种字符串：东八区下会被当成「本地 15:48:55」（真实是 UTC 15:48:55 = 本地 23:48:55），于是会话列表的相对时间、按天分组、通知、审计日志、用量时间**整体少 8 小时**。

**三条硬约定**：

1. **存储语义不变**：时间仍以 UTC 落库，**禁止**改成写本地时间，也**禁止**在显示层做 `-8h` / `+8h` 补偿 —— 那只是把同一个 bug 换个方向再写一遍。
2. **解析入口唯一**：凡是解析服务端下发的时间，一律走 `@openAwork/shared` 的 `parseServerTimestamp` / `toServerDate` / `toServerIsoString` / `formatServerDateTime` / `formatServerTime` / `formatServerDate`（`packages/shared/src/server-timestamp.ts`）。它对四种入参都正确：无时区 SQLite 文本（按 UTC 补 `Z`）、带时区 ISO（原样）、epoch 毫秒（原样）、`Date` 实例。**禁止**在新代码里对可能来自 SQLite 的字符串直接 `new Date(...)`。
3. **网关出口优先给带时区的时间**：`routes/sessions.ts` 的 `buildSafeSessionSelectColumns` 已用 `strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at` 投影（SQLite 对无后缀文本一律按 UTC 解释，因此与本机时区无关）。新增对外返回时间列的接口应同样输出带 `Z` 的 ISO 或 epoch 毫秒，让**任何客户端**（Web / 桌面 / 移动端 / 第三方脚本）拿到即正确，而不是要求每个消费方各自补 `Z`。

**测试怎么写**：断言必须与运行环境时区无关 —— 用 `Date.UTC(...)` 或「同一个 `Date` 的 `toLocale*` 结果」作为期望值。硬编码 `+08:00` 字面量在 CI（UTC）上必挂。

### 上下文压缩后必须显式要求续跑（「压缩完只总结、不干活」的根因）

压缩不是「把历史换成摘要」这么简单——它是**一次任务连续性的断点**。四条不变量缺一即复发：

1. **压缩标记的 `tailStartMessageId` 必须是真实落库的消息 id**。`reactive-compact.ts` 的 `reactiveCompactByTokenGap` 会在投影结果头部插入一条只存在于内存的合成 user 消息（`reactive-compact-marker-<ts>`，**永不落库**）。把它写进标记后，`filterCompacted` 回放历史时找不到对应行，而标记是**追加在历史末尾**的，旧兜底 `slice(markerIndex)` 的「之后」为空 → 模型只拿到一份摘要，以为任务已收尾并开始总结，用户请求与进行中的工具链全丢。投影层必须用 `resolvePersistedTailStartMessageId` 跳过这类合成 id。
2. **`filterCompacted` 在锚点失效时要回放全历史，而不是只留 marker**。宁可重新撞一次溢出（溢出会被显式检测并再次压缩），也不要静默丢上下文——后者的现场表现是「跑着跑着莫名其妙开始汇报」，排查成本极高，还容易被误判成模型能力问题。
3. **零 LLM 的压缩产物不得覆盖 `lastCompactionLlmSummary`**。reactive 投影与 session memory 都是抽取式流水账（只有 `User goals / Assistant progress / Tool activity / Files referenced`，**没有「当前工作 / 下一步」**）。一旦写进该键，下一次 LLM 压缩就把它当锚点续写，多轮之后摘要彻底退化成历史罗列。它们改记 `lastCompactionDerivedSummary`，LLM 锚点只在 `executeSessionCompaction` 里更新。
4. **三条溢出恢复路径（reactive / tool_output / session memory）压缩成功后都必须带 `syntheticContinuationPrompt`**（`automatic-compaction-orchestrator.ts` 的 `CONTEXT_RECOVERY_CONTINUATION_PROMPT`），且措辞**不得**给「或者向用户请求澄清」这类软出口——那等于发一张「可以体面收尾」的许可，而这正是本缺陷的成因。`stream.ts` / `stream-runtime.ts` 只要 `recovered` 就 `continue` 到下一轮；没有强指令时，模型看到的最后一段是「一份已完成的摘要」，最自然的续写就是再总结一遍然后 end_turn。

验收：`__tests__/compaction/automatic-compaction-orchestrator.test.ts`（三条路径的续跑指令）与 `__tests__/message/message-v2-compat-regressions.test.ts`（锚点失效回放全历史）。

### 溢出恢复的最后一档：终局兜底（「每一级都差一点 → 整轮报错」的根因）

`runOverflow` 的前五级（reactive → 工具输出截断 → session memory → 熔断检查 → LLM 摘要）都按「刚好拉回窗口内」计算。一旦估算偏乐观、或中转渠道真实窗口远小于模型预设，就会出现「每一级都试过、每一级都差一点」的结局：`recovered: false`，本轮直接以 error 收尾，用户只能新开会话。`compaction/last-resort-compaction.ts` 是第六级（零 LLM，不再试一次刚失败的摘要调用），由编排层在**全部失败出口**接入：`retryable` / `llmErrorMessage` / `committed === false` / catch，以及**熔断分支**（熔断只挡 LLM 摘要，不挡这一档）。三条不变量：

1. **绝不丢弃最后一条 user 消息及其之后的内容**。那是本轮请求（stream 在起流前已落库）与模型正在执行的尾部；丢掉再重发等于凭空删掉用户提问，模型会收到一份「只有助手历史」的上下文。空历史会话因此**不触发兜底**，保留原有报错路径（回归：`task-5-recovery-http.test.ts` 的「无历史可压缩时在首次 413 后停止，不重复发送同一超限上下文」——这条用例曾因兜底丢了本轮 user 消息而变成 4 次重复 413）。
2. **同一请求只兜一次**（`lastResortCompactionClientRequestId`，随 `persistCompactionProjection` 的 `extraMetadata` 与投影同一次 UPDATE 落库）：兜底本身是「再吃掉一半历史」，不限次就会在一个回合里把上下文清空。
3. **兜底目标是窗口 50% 而不是「刚好进窗口」**（可用 `autoCompactTargetRatio` 覆盖）。到达「最后一条 user 所在组」即停；`droppedMessages` 必须排除 `reactive-compact-marker-*` 合成 id，否则压缩标记会拿库里不存在的历史生成摘要。

验收：`__tests__/compaction/last-resort-compaction.test.ts`（保留最后 user / 空历史返回 null / 上报值优先 / 比例回落）与 `automatic-compaction-orchestrator.test.ts`（失败后 recovered、每请求一次）。

### 压缩失败的两个被动处理（「上游整体不可用 → 冷却期干等到溢出」的根因）

压缩失败最常见的根因不是上下文太长，而是**上游整体挂了**（429 / 5xx / 连接失败 / 超时）。`compaction-llm.ts` 的瞬时重试（2 次、500ms 起、封顶 8s）多半也跟着失败，`executeSessionCompaction` 随后写 `nextAutoCompactionAt`。**退避按原因分两档**（`compaction/compaction-retry-policy.ts`）：`upstream_unavailable` 15s→30s→**60s 封顶**（上游恢复是秒级到分钟级，拉太长会让「上游已好、会话还在干等」）；`prompt_too_long` / `empty_summary` / `unknown` 30s→60s→120s→240s→**300s 封顶**（配置/输入问题，快重试只会重复失败）。分类结果另写 `lastCompactionFailureReason`，成功时与其余失败键一起清空。两条被动处理缺一不可：

1. **冷却期内不得空手停摆**：`runProactive` 命中熔断后必须先把零 LLM 的 `tryLocalDowngrade`（工具输出激进截断）跑一遍，而不是直接 `triggered: false`。它自带「真顶到窗口才动手」，截断结果也会持久化，因此不会每轮重复裁剪。漏掉这条，上游爆的那几分钟里上下文照涨，代价全堆到溢出那一刻（丢整轮对话）。
2. **失败必须可见且可操作**：`session/compaction-failure-notification.ts` 投一条 `actionable`、`event_type='compaction_failed'`、`dedupeKey=compaction_failed:<sessionId>` 的铃铛提醒（每会话一条，重复失败只刷新）。正文按原因分三档（`upstream_unavailable` → 换更稳定的压缩模型 / 等恢复；`prompt_too_long` → 调挡位 / 手动压缩 / 新开会话；`empty_summary` → 换非推理模型或提高输出上限），并带 `nextAutoCompactionAt` 换算出的「约 N 秒后自动重试」与原始错误摘录。分类规则在 `compaction/compaction-failure-reason.ts`（零依赖纯函数），与 `compaction-llm.ts` 的瞬时重试判定**共用同一份 patterns**；**顺序不可调换**（空摘要 → PTL → 上游不可用），否则中转把 413 包成 `internal server error` 时会被归成「上游不可用」，用户收到的指引就是无效的「换个模型」。

**收口只有一条**：LLM 摘要重新成功时（`publishCompleted` 默认行为）才 `expired`。**零 LLM 降级成功不收口**（`clearFailureNotice: false`）——那说明压缩仍在故障中，只是被本地裁剪缓解了；提前收起会让用户误以为问题已解决。会话终止由 `expireActionableNotificationsForSession` 兜底，另有 24h TTL。新增 actionable 事件类型时必须同时提供自己的收口路径（`reconcileActionableNotifications` 会跳过未知类型）。

**手动 `/compact` 失败同样投递**（`routes/compact-command.ts`）：标题用「手动压缩失败 · X」，正文改为「本次压缩已中止，可稍后重试」且**不提自动重试**。例外只有两条：用户点「停止」（`busy.signal.aborted`）与并发重入（`retryable`）。原因同时随 `StreamCompactionChunk.failureReason` 下发，客户端在状态条 / 概览里显示「压缩失败 · 上游不可用」——**不要在客户端重新对 `summary` 做正则分类**（两份规则必然漂移）。

**熔断冷却不是失败，必须显式判掉**（`COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE` + `isCompactionCircuitBreakerSkip`）：`executeSessionCompaction` 撞上自动压缩冷却时借用 `llmErrorMessage` 字段把原因带出来（调用方只认这一个出口），但语义上这次尝试**从未发生**——冷却本身就是上一次失败留下的结果。调用方若把它当普通失败，`classifyCompactionFailureMessage` 会归成 `unknown`，于是「自动压缩失败 · 上游不可用」那条未读提醒被刷成「自动压缩失败 / 本次压缩未能完成」，把用户唯一能据以行动的信息抹掉。**这个竞态是真实存在的**：编排层判熔断用的是手里的 `metadataJson`，判完还要 `await resolveCompactionRouteForUser`，期间并发路径完全可能已把会话推进到熔断并落库，而执行层读的是新鲜 metadata。两条口径：`runProactive` 命中 skip 直接返回（不发布 failed、不投提醒）；`runOverflow` 跳过发布与提醒，但**仍要跑终局兜底**（熔断期正是最需要最后一档的时刻）。

**文案的适用范围必须按 trigger 分叉**：`prompt_too_long` 的自动建议是「调低挡位，或先手动压缩 / 新开会话」，而这条文案也会出现在**手动压缩失败**的提醒里——让刚手动压过且失败的用户「先手动压缩」是个循环。`COMPACTION_FAILURE_COPY` 因此支持 `manualSuggestion` 覆盖（当前只有 `prompt_too_long` 需要）。同理，「约 N 秒后自动重试」只对自动压缩成立。

**失败原因的展示映射下沉在 `components/conversation-runtime/messages/compaction-failure.ts`**：状态条（`views/session-run-state-bar.tsx`）与概览（`pages/chat-page/panels/chat-overview-model.ts`）共用同一份中文标签。**不要**把它放回 pages 层的面板模块——components 不得反向依赖 pages，那会让状态条无法独立复用 / 测试，也会在 pages 目录调整时静默破坏组件。

验收：`__tests__/session/compaction-failure-notification.test.ts`（三档文案 / 去重 / 收口 / 用户隔离 / 手动 PTL 文案）、`__tests__/compaction/compaction-failure-classification.test.ts`（顺序 + 冷却哨兵判定）、`automatic-compaction-orchestrator.test.ts`（熔断期仍降级、失败投递、成功收口、熔断竞态不投提醒）。

### 压缩是会话级独占操作（「压缩中发消息直接起轮」的根因）

压缩（`/compact`）**不是流**：既不注册运行时线程，也不经过 `handleStreamRequest`。修复前它的整段执行期里 `state_status` 一直是 `idle`、in-flight 注册表也查不到占用，于是压缩在跑的那几十秒里用户按 Enter 会**直接起一轮**（前端 `remoteSessionBusyState === null`），网关单飞锁同样放行——两边都在写 `message_v2`，而压缩的 `tailStartMessageId` 基于开始时的旧快照。

修复口径是把压缩登记成**同一张 in-flight 注册表**里的占位（`session/compaction-session-busy.ts` 的 `acquireCompactionSessionBusy`）。一次登记同时让六件事成立：`/stream` 准入 409、队列 claim 返回 `session_running`、`scheduleComposerQueueAutoRun` 停住、`reconcileSessionStateStatus` 的 `hasLiveSignal` 保留 running、会话删除 / 回滚的忙判定、以及 `/stream/stop-active` 能 abort 压缩本身（`executeSessionCompaction` 的 `signal`）。同时把 `state_status` 推成 `running`：这是前端「Enter 降级为排队、队列 flush 停冲」的既有判据，**不要新增状态值**（`running` / `paused` / `idle` 被前端、侧栏、停止能力判定广泛消费）。四条硬约束：① `finish()` 必须**先释放占位、再广播 idle**——前端收到 idle 会立刻 claim，占位还在就会被判成 `session_running`，排队的消息白等一轮退避；② `finish()` 必须幂等且挂在 `finally` 上（成功 / 失败 / 被「停止」中断都要交还占用）；③ 结束时要 `scheduleComposerQueueAutoRun` 兜底——客户端只在「该会话被打开」时 flush，用户切走后没有第二个驱动源；④ 压缩开始时若会话已有 in-flight 或 pending 交互要**拒绝**而不是排队（压缩读的是消息快照，与回合并发必然互相覆盖）。接入范围是两条**脱离回合**的入口：手动 `/compact`（`routes/compact-command.ts`）与渠道 `/compact`（`channels/channel-sessions.ts`，不能只靠 IM 入站的按会话串行——串行只约束 IM 侧，Web / 桌面端可以同时打开同一条渠道会话）；自动压缩跑在回合内、已被单飞锁覆盖，不需要。新增任何脱离回合的压缩入口必须同样取租约。用户主动「停止」压缩时失败文案必须说「压缩已停止」而不是把 `compaction aborted` 原样摊出来；判据用 `error.name === 'AbortError'` 而不是 `instanceof Error`（`AbortSignal.reason` 允许是任意值，非 `Error` 形态的 abort 载荷同样带 `name`，只靠 `instanceof` 会漏）。**已知代价**：压缩期间前端会因 `running` 走一遍 attach 准入 → `/stream/attach` 返回 `no_active_stream` → 有界重试（1s 节拍、≤8 次，每次附带一次 `/recovery` 快照拉取），压缩结束自动停。这是「复用 `running` 而不新增状态值」换来的，代价有界且不需要额外信号；**不要**为此把压缩注册成运行时线程（那会让 attach 成功挂上一条永远收不到事件的连接，比重试更糟）。

验收：`__tests__/session/compaction-session-busy.test.ts`（占用 / 拒绝并发 / 释放后 drain / 幂等 / 停止可中断 / running 不被对账打回）。

### held 摘要预生成（阈值前后台准备，只读不落库）

`compaction/held-summary-cache.ts` + `held-session-compaction-cache.ts`（进程内单例）在**进入 lead 窗口**时提前跑一次摘要，达阈值后直接接管，省掉压缩那一刻的 LLM 往返。七条不变量缺一即静默出错：

1. **held 只活在内存里**：不写 `message_v2`、不写 marker、不写锚点 metadata、不占 `compaction-session-busy` 租约（那是 `executeSessionCompaction` 的正式提交路径才做的事）。提前落库等于「用一份还没到期的摘要改写历史」。
2. **签名四字段**：`history` / `tail` / `model` / `config`，任一变化即失效——切模型、历史增长、tail 预算变化都会被这一条自动挡掉，不需要额外判据。
3. **消费前必须严格比对**：`session-compaction.ts` 用 `stableJson(input.prepared.signature) === stableJson(preparedSignature)` 判，命中才把 `llmSummary` 拿来用；不命中就照常调 LLM。**不要**改成只比对象引用或只比部分字段。
4. **提交后立即 `invalidate`**（`session-compaction.ts` 的提交路径）：同一份 held 摘要被第二个并发压缩消费一次，就会把上一回合的边界套到当前历史上。
5. **pending 交互时不预生成也不接管**（`automatic-compaction-orchestrator.ts` 的 `hasPendingSessionInteraction` 判断）：等审批 / 等回答期间历史会被续跑改写，此刻准备的边界下一秒就失效。
6. **停止与删除必须显式 `invalidate`**：这两个动作都**不改**那四个签名字段——会话停了历史没变、会话删了缓存还在。漏调不会报错、不会让任何既有用例失败，只会在下一次压缩时静默接管一份来自上一个回合边界的摘要。因此 `routes/stream-routes-plugin.ts`（停止）与 `session/session-tree-delete.ts`（整树删除）各有一处调用，并由 `__tests__/compaction/held-cache-invalidation-wiring.test.ts` 的源码扫描守卫钉住。
7. **有界 + 失败冷却**：capacity（默认 64，LRU）/ TTL（60s）/ 失败冷却（5s）；`prepare` 按 `sessionId` 单飞，签名不同则先作废旧 flight（`generation` 递增 + `AbortController.abort()`），过期结果因 `isCurrent` 为假而**不入缓存**。

lead 窗口由 `isWithinCompactionLeadWindow(remainingTokens, leadWindowTokens)` 判定，边界值算在窗口内。回归：`__tests__/compaction/held-summary-cache.test.ts`（单飞 / TTL / 签名失效 / fence + abort / LRU / 冷却 / 窗口边界）与 `automatic-compaction-orchestrator.test.ts`（lead 启动不持久化、签名匹配才接管、pending 时两者都不做）。

### 会话过程日志的双写与体积治理（14GB 库的真因）

两条过程日志并存，**不是互为镜像**，清库前必须知道各自动谁：

| 表                   | 内容                                                                                                   | 谁在写                                                                                                                                                                 | 谁在读                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `session_run_events` | `RunEvent`（`terminal_output` / `tool_call_delta` / `thinking_delta` / `text_delta` / `tool_result`…） | `appendSessionRunEvent`                                                                                                                                                | 断线重连重放（`session-run-event-replay.ts`）、`listSessionRunEvents`（会话详情 / 共享会话 / `session_read --include-transcript`） |
| `session_entry`      | `SessionEvent`（`text.delta` / `reasoning.delta` / `tool.input.delta` / `tool.success`…）              | 两条通道：`appendSessionRunEvent` 里的 **dual-write**（`translateRunEventToSessionEvent`，**只翻 `tool_result` 与 `compaction`**）+ `stream-model-round.ts` 的流内直写 | `replaySessionEntries`                                                                                                             |

关键事实：**对话正文不在这些表里**（在 `part_v2` / `message_v2`），删过程日志只影响「断线重连能看到多少过程」与「旧轮次的事件时间线」。

两张表各自的保留策略是**按 scope 淘汰**（`scope-recency-index.ts` 的 `planScopeEviction`，默认每会话保留最近 50 个 `client_request_id`，`client_request_id IS NULL` 的行永不淘汰）。实测结论：策略**大体生效**（多数会话正好 50 个 scope），真正的体积来自**单个 scope 内部的超高行数**（实测最大一个 run 有 82,138 行 / 约 29KB 每行），且个别长会话因 `MAX_EVICTIONS_PER_PRUNE = 200` 的封顶追不平而超出配额（实测有 168 / 61 个 scope）。

一次性瘦身用 `scripts/db/shrink-session-logs.ts`（**可在网关运行时执行**）：

```bash
# 先看会删多少（只读）
bun scripts/db/shrink-session-logs.ts --dry-run --db <openAwork.db 路径>
# 真删（分批 BEGIN IMMEDIATE + sleep，单批持锁毫秒级；实测 600 万行 / 49 秒，网关全程 200）
bun scripts/db/shrink-session-logs.ts --apply --db <openAwork.db 路径>
```

四条约束：① 只删 `state_status` 非 `running`/`paused` 的已终结会话的历史 scope；② `client_request_id IS NULL` 一律不动；③ **`DELETE` 不缩小文件** —— 释放的页进 `freelist`（实测删完后有 5.7GB 可回收），要真正回收文件必须停网关跑 `VACUUM`（独占，需要约等于最终库大小的临时空间）；④ **脚本只按 scope 的「最后活跃时间」淘汰，管不到单个 scope 内部的超高行数** —— 这是两种不同的体积来源，别把 `--dry-run` 的小数字当成「库不大」。实测（2026-12-01，18.8GB 库）：`--dry-run` 只报 36.7 万行 / ≈143MB，因为最肥的 scope 都发生在最近 7 天内；而 `session_entry` 全表 1,545 万行里有 **1,383 万行**属于「单 scope 超过 2000 行」的部分，`session_run_events` 是 550 万 / 414 万。按 scope 保留最近 N 条（`--max-rows-per-scope <N>`）能回收约 11GB（`dbstat`：两张表连索引合计 ≈13.2GB），`KEEP_DAYS` 那套做不到。**已于同日按 N=2000 实测执行**：删 1,794 万行 / 198s，网关全程在线（`/sessions` 正常响应），`freelist` 增加 2,541,378 页 ≈9.9GB，WAL 收尾 `TRUNCATE` 后回到 ≈0；`VACUUM` 之前文件仍是 19GB（`DELETE` 不缩小文件），VACUUM 后约 8.6GB。动这一刀前必须先确认「旧轮次的过程回放允许被截断」这个取舍（正文在 `part_v2` / `message_v2`，不受影响）。

**启动期自动维护（`services/agent-gateway/src/infra/db-maintenance.ts`，随应用启动执行，不需要人工停服）**：上面这套现在由网关在 `app.listen` **之前**自动跑一遍 —— `VACUUM` 必须独占重建整库，运行期做会把所有写入卡在锁上（流式请求直接超时），而启动阶段是唯一不需要人工停机的独占窗口。顺序固定：① 按 scope 裁掉超限的旧行（分批事务，默认 5000 行/批 + 15ms 让出）；② **只有当 ① 没有剩余工作**、且 `freelist` 占比 ≥15% 且 ≥256MB 时才 `VACUUM`（否则每次启动都重建一遍库，白花几分钟）。积压很多时本次启动只裁一部分（默认上限 200 万行/次），下一次启动接着裁，裁完的那一次才真正缩小文件。四条不可动：① 只碰 `state_status NOT IN ('running','paused')` 的已终结会话与 `client_request_id IS NOT NULL` 的行；② 任何异常只告警、**不阻断启动**（维护失败远好过起不来）；③ VACUUM 前校验磁盘余量（最终体积 × 1.2），不够就跳过并告警 —— 写满盘比「这次没缩」严重得多；④ 崩溃残留的 `running` 会话会被跳过，等状态对账收敛成 idle 后的下一轮才裁（宁可少删，不可删到正在跑的回合）。环境变量：`OPENAWORK_DB_MAINTENANCE=off` 关闭整体；`OPENAWORK_DB_MAX_ROWS_PER_SCOPE`（默认 2000，`0`=不裁）、`OPENAWORK_DB_TRIM_MAX_ROWS_PER_RUN`（默认 2000000，`0`=不限）、`OPENAWORK_DB_VACUUM_MIN_FREELIST_RATIO`（默认 0.15）、`OPENAWORK_DB_VACUUM_MIN_FREELIST_MB`（默认 256）；非法值一律回落默认值（写错的 env 不该把维护变成「删空」或「永不执行」）。**部署侧必须配套**：`scripts/native-gateway/common.sh` 的 `native_health` 预算**按库大小动态算**：`min(3600, max(300, ceil(库 GiB) × 30))` —— 300s 只是下限，大库首次启动要跑分钟级 VACUUM（实测 18 GB 库耗时 **203.7s**，离 300s 只剩 96s 余量，25 GB 以上必然超时），而超时的表现是「部署判定启动失败 → 回滚产物」，服务其实还在正常瘦身。读不到库大小时回落 300（宁可等，不可误判）；「可能正在 VACUUM」的提示点同步改为预算的 1/5，否则长预算下用户会先干等两分钟才看到解释。**跳过 VACUUM 时必须说清后果**（`vacuumDatabase` 返回 `availableBytes` / `requiredBytes` / `shortfallBytes`，日志把「库停在峰值 → 更新前的整库备份要一整份峰值空间 → 下一次更新因空间不足失败」这段因果与「腾出 N MB 后重启即可回收」一起给出）：现场（2026-12-01）只打了一行「磁盘余量不足」，用户在两周后的更新失败里才反推出因果，中间那次重启本可以自愈。**空间探测走 `readAvailableBytes` 注入点**（`runStartupDatabaseMaintenance` 同名参数透传）：单测造不出「磁盘只剩 1GB」的环境，不注入就只能覆盖「空间充足」那一半；注入值要小到低于 `estimatedFinalBytes × 1.2`——小测试库的 required 只有几百 KB，注「1MB」会被判成充足而让用例静默失效。`statfsSync` 失败（权限 / 网络盘）返回 `null` 时**不拦截**（宁可试一次），这条分支同样有用例钉住。**VACUUM 之后必须截断 WAL，否则省下的空间被 WAL 原样吃掉**：VACUUM 会把整库重写进 WAL，而 `journal_size_limit` 默认 **-1（只复用、从不截断）**——实测 2026-12-01 那次维护把主库 17.7GB 缩到 7.9GB，WAL 却从 0.04GB 涨到 **7.96GB**，`df` 几乎没变（`wal_checkpoint(PASSIVE)` 返回 `log=2185, checkpointed=2185`，证明 8GB 里只有 8.9MB 是有效帧、其余全是空洞）。两处收口缺一不可：① `infra/db.ts` 设 `journal_size_limit=67108864`（64MB），日常 checkpoint 完成后超出部分自动截断，磁盘占用不再被「历史最大 WAL」永久抬高；② `runStartupDatabaseMaintenance` 在 VACUUM 成功后显式 `PRAGMA wal_checkpoint(TRUNCATE)`——启动期是唯一没有并发读者的窗口，TRUNCATE 不会阻塞任何人，而运行期做会卡住写入。`busy !== 0` 时只 warn（下次 checkpoint 会重试），失败绝不阻断启动。**注意 `wal_autocheckpoint` 是每连接 PRAGMA、不持久化**：用外部客户端读到的永远是 SQLite 默认 1000，别据此判断网关实际生效值。回归：`__tests__/infra/db-maintenance.test.ts`（保留最新 N 条 / 不碰活会话与 NULL scope / 预算耗尽跳过 VACUUM / 阈值门控 / 关闭开关 / 非法环境变量回落 / 空间不足跳过并给出差额与后果 / 读不到可用空间不拦截 / `vacuumDatabase` 边界值 / VACUUM 后截断 WAL 且顺序正确）。**过程日志归档（`infra/session-log-archive.ts`）排在上面这套之前**：按会话把「超期未活跃且已终结」的两张过程日志表整段导出成 `<archiveDir>/<sessionId>.jsonl`，**先 fsync + rename 落盘、成功之后才删库行**（写失败时库必须毫发无损；同名文件按库内容重新生成并覆盖，所以「归档成功但删除失败」可自愈）；它必须跑在裁剪之前 —— 裁剪按 scope 只保留最新 N 条，先裁就让归档文件只剩尾部，等于用归档的名义丢数据。环境变量：`OPENAWORK_DB_ARCHIVE_AFTER_DAYS`（默认 **0 = 关闭**，绝不兜底成 30 天）、`OPENAWORK_DB_ARCHIVE_MAX_SESSIONS`（默认 20/轮）、`OPENAWORK_DB_ARCHIVE_DIR`（默认 `<dataDir>/session-log-archive`）；归档不参与 `drained` 判定，单会话失败只 warn、下次启动重试同一个。回归：`__tests__/infra/session-log-archive.test.ts`（默认关闭 / 行数一致且删净 / 不碰 running+paused / 不碰未超期 / NULL scope 同样归档 / 写文件失败时行仍在 / 单会话失败不牵连其它）。

**Bun 1.4.2 的坑**：`new Database(path, { readonly: false })` 会抛 `SQLITE_MISUSE: bad parameter or other API misuse`。要读写就**不传选项**，只有只读才传 `{ readonly: true }`。

### 部署网关的存储 / 端口可改（引导配置层，`gateway-bootstrap-config.ts`）

设置页「数据根目录」在**浏览器 / 容器部署**下必须能真正修改，而不是只读展示或整块隐藏。难点在于这两项都是**进程启动期**读的环境变量（`OPENAWORK_DATA_DIR` / `GATEWAY_PORT`），运行中改了也不会生效。因此引入一层**引导配置**：`resolveBootstrapConfigPath()` 取 `OPENAWORK_BOOTSTRAP_PATH` → `createPlatformAdapter().getConfigDir()/gateway-bootstrap.json`（Linux: `~/.config/OpenAWork/gateway-bootstrap.json`）。**这个位置不能是数据目录自己**——数据目录正是要迁移的对象。优先级固定为 `bootstrap.dataDir` → `OPENAWORK_DATA_DIR` → 平台默认 `getDataDir()/agent-gateway`；数据库路径 `OPENAWORK_DATABASE_PATH` → 遗留 `DATABASE_URL` → `join(dataDir, 'openAwork.db')`，**数据库路径不参与迁移**（被显式指定时 `planStorageMigration` 直接拒绝，否则会出现「目录搬了、库没搬」而用户以为搬完了）。

七条硬约束：① **两步走，不自动重启**——`POST /sessions/system/storage/migrate` 只做「拷贝 + 逐文件字节校验 + 写 bootstrap」，**不删旧目录**（回滚点），切换发生在下次启动；响应里 `restartRequired: true`，界面必须明示。② **「待重启」只有一个判据**：`describeGatewayDataDir().path`（下次启动会用哪个）≠ `getBootedGatewayDataDir()`（本进程启动时固定下来的那个），后者在 `storage-paths.ts` 模块首次求值时固化，**不要**改成每次读 env。③ **数据库快照必须走 `VACUUM INTO`**，不能用 `cp`（网关仍在读写，主库会拷到半截事务；`-wal` / `-shm` 也不该单独带走）。项目 `db` 是自研 `GatewayDatabase` 封装，**没有** better-sqlite3 的 `backup()`，所以走 SQL。拷贝阶段要 `filter` 掉主库与 `-wal` / `-shm`（`VACUUM INTO` 要求目标文件不存在）。④ **bootstrap 的端口要在 `index.ts` 最早期回写 `process.env['GATEWAY_PORT']`**：`services/config-service.ts`、`routes/pairing.ts`（二维码 hostUrl）、`ports/listening-ports.ts` 各自直接读 env，只改 `gatewayEnv` 会得到「监听新端口、二维码旧端口」。⑤ **坏 JSON 不得抛错**（它决定启动路径），解析失败的字段单独丢弃、其余保留；写入必须 `.tmp` + `rename` 原子落盘。⑥ **容器边界要让 UI 说清**：`bootstrapPersistent: !containerized`，为 false 时提示「容器重建后引导配置会消失，仍需同步改 compose 的 env 与卷」；容器内填的是**容器内路径**，目标目录必须已由 volumes 映射到宿主。⑦ **路由必须挂在 `/sessions/` 前缀下**：`apps/web/nginx.conf` 只把 `/api/`、`/auth/`、`/sessions/` 转发给网关，裸 `/system/...` 会被 SPA 的 `try_files` 回退吃掉（与 `routes/ports.ts` 同一取舍）。错误码语义：`invalid-target` / `same-path` → 400（参数写错），其余（`nested-path` / `target-not-empty` / `explicit-database-path` / `copy-failed` / `verify-failed`）→ 409（当前状态不允许）。

**迁移 / 回滚的 HTTP 超时必须单独放宽（`STORAGE_MIGRATION_TIMEOUT_MS`，30 分钟）**：这两个接口**同步**拷完整个数据目录再逐文件校验字节数（实测真实目录 19GB / 84728 个文件，分钟级），而 `fetchWithTimeout` 默认只有 `DEFAULT_FETCH_TIMEOUT_MS = 20_000`。用默认值会得到一个非常坏的失败形态：浏览器先 abort 报「网络异常」，**而网关侧仍在继续拷**；用户重试时目标目录已非空，撞上 409「目标目录必须为空」——数据其实已经拷好了，用户看到的是连续两次失败，且无法判断该不该再试。`requestJson` 因此多一个 `timeoutMs` 参数（只给 migrate / rollback 传），界面另需提示「数据多时要几分钟，请求期间请勿关闭页面」。回归断言的是**行为**而不是参数：`system.test.ts` 用 fake timers 推进 `DEFAULT_FETCH_TIMEOUT_MS + 1000` 后请求必须仍挂着——只断言「传了 timeoutMs」挡不住「参数传错位置」这类改坏方式。

**桌面端专属项（关闭行为 / 更新渠道 / 灵动岛 / 开机自启 / 解锁 PIN）在浏览器里必须仍然可见**，只是控件操作会走既有 `if (!isTauri)` 分支给出「仅在桌面端应用内生效」——**不要**用 `{isTauri ? ... : null}` 整块隐藏（那样用户看不到当前配置，也不知道这些项存在）。

**回滚不是「删掉引导配置」**（`executeStorageRollback` + `POST /sessions/system/storage/rollback`）。迁移之后到回滚之间用户可能又聊了很多轮，那些增量只在新目录里；只删配置会回到**迁移那一刻的旧快照**，看起来就像「迁移后做的事全丢了」。因此回滚是「把当前数据反向同步回旧目录，再把配置指回去」，靠 `bootstrap.previousDataDir` 记住来路（迁移成功时写入）。四条不可动：① **目标由服务端决定，不接受 body**——回滚的语义是「撤销上一次迁移」，让调用方指定目录就变成「再迁移一次」；没有来路时 409 并指引用「删除引导配置」。② **先把数据同步回去，再改配置**：顺序反了，一旦同步失败，进程下次启动会直接切到一个内容陈旧的目录。③ **目标库已存在时先改名保留**（`openAwork.db.pre-rollback-<ts>`）再 `VACUUM INTO`——那是旧目录里的历史库，出问题时唯一能对照的东西；`VACUUM INTO` 本身也不接受已存在的文件。④ **`dataDir` 写 `to` 而不是删键**：删键会回落到 env，而 env 很可能已被部署方改成新目录，于是「回滚成功」之后进程启动仍然在新目录。迁移与回滚共用 `transferDataDirectory`（差异只有 `allowExistingTarget`：迁移必须空目录，回滚必须能覆盖），**不要**各写一份拷贝逻辑——两份必然漂移，而这里的漂移等于丢数据。界面只在 `bootstrap.previousDataDir` 存在时渲染入口（否则是一个必然 409 的按钮），文案必须写清「反向同步」而不是「回到旧快照」。**回滚是单级的**（`previousDataDir` 是一个值而不是栈）：A→B→C 连续迁移两次后只能回到 B，`previousDataDir` 在每次迁移时被**覆盖**（旧目录不删，只是不再被引用）。这是刻意选的——多级回滚要求用户回答「退回哪一级」，而界面上只有一个按钮，猜错就等于把数据写进一个更旧的目录；单级语义下按钮含义永远唯一。代价必须让用户看得见，因此文案必须说「**最近一次**」而不是「最初的目录」（回归断言 `toContain('最近一次')`）。回归：`services/agent-gateway/src/__tests__/system/storage-migration-roundtrip.test.ts`（真磁盘 + 真 SQLite 的迁移→回滚往返、增量带回、旧库改名保留、四条拒绝路径）、`apps/web/src/pages/settings/desktop/gateway-deployment-section.test.tsx`（入口可见性 / 文案 / 结果与失败展示）。

**迁移后清理旧目录：必须「登记在迁移、执行在重启」**（`bootstrap.pendingCleanupDataDir` + `cleanupPendingDataDir()`，由 `index.ts` 在 `app.listen` 成功之后调用）。**不要在迁移那一刻 `rm -rf` 旧目录**——迁移是「两步走」的第一步，写完配置后当前进程**仍在旧目录上跑**（SQLite 已按旧路径打开、产物索引与文件备份都缓存了旧路径），当场删会立刻弄坏运行中的网关：`infra/db.ts` 的 `createDatabase` 带 `mkdirSync(dbDir, { recursive: true })`，任何按路径重新打开都会**重建一个空库**（数据「看起来全丢了」），产物 / 备份目录被删则是直接 404。所以语义是「迁移时登记，重启时删除」，用户不需要额外操作。**执行点必须是 listen 之后**：`db` 是模块级同步打开，打不开就走不到 listen，因此 listen 成功 = 新目录已被真实使用验证过；放在启动早期会在新目录其实不可用时把唯一的退路抹掉。**五道准入缺一不可**（`cleanupPendingDataDir`）：① 目标 ≠ 当前生效目录（也查一次 `getBootedGatewayDataDir()`）——bootstrap 写坏时它完全可能指回当前目录，而这条路径的后果是删库；② 目标不得是当前目录的祖先（`/data` vs `/data/new` 会让 `rm -rf` 把当前目录一起带走）；③ 目标必须含 `openAwork.db`——挡住 `/` / `/home/user` 这类误写路径（能走到迁移的一定是默认数据库路径，`explicit-database-path` 已在 plan 阶段拒绝）；④ 目录已不存在算成功（幂等，不报错）；⑤ **删除失败保留登记**，下次启动重试，期间旧目录仍在、仍可回滚。**删除成功才清 `previousDataDir`**（旧目录没了，回滚入口指向不存在的目录只会让人以为功能坏了）；失败时保留两者。**回滚必须一并清 `pendingCleanupDataDir`**：它指向 `to`，而回滚后 `to` 就是当前生效目录，留着虽会被准入 ① 拦住，但那是一次无意义的启动告警，且判据将来被改宽就是删库。界面文案必须写清「重启时自动清理」「重启前仍可回滚」「重启后不能再回滚」——这三句合起来才是用户据以决定「要不要先备份」的完整信息。**清理调用必须 fire-and-forget**：真实数据目录是几十 GB / 数万文件的量级（实测 19GB / 84728 个），`rm -rf` 要几十秒；`await` 会把 `startEventLoopLagMonitor`、`dispatchScheduler.start()`、cron / task-job 恢复全部推迟，而那时服务已经能响应请求了——清理是纯收尾动作，没有理由占着启动窗口（同 `pruneStaleSpilledToolOutputs` 的既有做法）。**「正在清理」与「清理失败」必须由服务端区分，UI 不得自己推断**：`rm` 失败会保留登记等下次启动重试，所以「`pendingCleanupDataDir` 有值」同时覆盖「还没删完」与「删失败」两种状态。若按「登记还在 + `pendingRestart === false`」推断，每次重启后的那几十秒（19GB / 84728 文件）都会误报一次「本该删除但还没删掉」，而它给出的建议是「手动删除」——用户照做后刷新发现告警消失，会以为是手动删的功劳，进而认为自动清理从未生效。因此 `storage-migration.ts` 把「跑完没有 + 结果」放进进程内存（`cleanupCompleted` / `lastCleanupResult` + `getStorageCleanupState()`；`finally` 里置位，抛错也置位，否则 UI 会永远停在「进行中」，比误报更难查），`buildGatewayStorageInfo()` 把它与登记合成 `pendingCleanupState: 'none' | 'in-progress' | 'failed' | 'done'` 下发，UI **只认 `failed`**（`in-progress` 是正常状态，不许告警）。只有 `failed` 才需要「手动删掉再重启」的出路。该内存状态是模块级的，测试必须用 `resetStorageCleanupStateForTesting()` 复位（同 `resetBootstrapConfigCac（⚠ 此处之后的原文在 2026-12 的工作区改动中被工具输出截断而丢失，git 历史中亦无对应内容；需要时请重新补充。）

回归：`services/agent-gateway/src/__tests__/infra/gateway-bootstrap-config.test.ts`（优先级 / 坏文件 / 待重启判据 / 越界丢弃）、`__tests__/system/storage-migration.test.ts`（八种拒绝理由）、`packages/web-client/src/infra/system.test.ts`（读写两套错误文案 + `null` 删除语义 + 回滚不带 body）、`apps/web/src/pages/settings/desktop/desktop-tab-content.web-mode.test.tsx`（可见性 + 可操作面板）。

### 会话自动清理（`session-auto-delete.ts`，默认关闭）

上面的 retention-janitor 只**收缩过程日志**、会话本体一个字都不动；`session-auto-delete.ts`
删的是**整个会话**（消息 / 日志 / 附件 / 任务图）。两者职责不重叠，可同时开。设计细节见
`docs/architecture/session-auto-delete.md`。

- **默认关闭**：未配 `OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS`（≥1 的整数）时不注册任何
  定时器。`0` / 负数 / 非法值一律视为未启用，**不兜底默认天数** —— 手滑写错一个值就开始
  删数据是不可接受的失败形态。先用 `OPENAWORK_SESSION_AUTO_DELETE_DRY_RUN=1` 看名单。
- **不触碰工作区**：只调 `deleteSessionTree`（不执行任何文件回滚），工作区里的代码改动、
  未提交文件、`.git` 全部保持原样。唯一会写工作区的是 `workspace_review_revert`。
- **五条护栏不可动**：① 只删 `state_status='idle'` 且无新鲜运行线程（45s）、无
  `pending/deciding` 审批或提问的会话；② **整树判定** —— 树内任一节点活跃或未到期即整树
  跳过（否则留下悬空的 `parentSessionId`，前端点开子会话 404）；③ 只从「父已不存在」的
  会话开始（`NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = <parent>)`，不是
  `parent IS NULL` —— 外键不覆盖 `metadata.parentSessionId` 这条软引用，否则孤儿永远留着）；
  ④ 三道上限（单轮 N 棵树 / M 个节点 / **扫描 K 个候选根**）+ 批间 `await setImmediate()`
  让出，`exhausted` 表示还有剩余。**扫描上限不可省**：真实库上的候选根大多会被树级判定
  跳过（根很旧、子会话昨天还动过），只限「删」不限「扫」时一轮会在删不动的情况下把整个
  候选集翻完 —— `setImmediate` 只降低单次阻塞时长，拦不住总时长；⑤ 默认关闭。
- **绝不半棵树地删**：剩余预算装不下整棵树时停手留到下一轮。代价是「单棵树节点数 >
  `MAX_SESSIONS`」时那棵树永远删不掉（护栏选择「不删」而不是「删一半」）。
- **`DELETE` 不缩小文件**：释放的页进 `freelist`，真回收磁盘要停网关跑 `VACUUM`。
- **与他人共用的是「可删性语义」，不是同一个函数**：`session-delete-preparation.ts` 的
  `resolveTaskGraphProjectRootForDelete` / `isCrossHostWorkspaceError` 两条入口都调，但
  `findSessionDeletionBlocker` **只服务手动删除**（`routes/sessions.ts`）—— 自动清理要按整棵树
  一次判完，走的是批量 SQL 版（`findTreeRuntimeThread` / `findTreePendingInteraction` + 树内
  `state_status` / `updated_at` 循环）。**改任一侧的判据必须同步另一侧**，两边对「可删」的
  定义必须逐条对应；别把 `findSessionDeletionBlocker` 写成「两条入口的公共判据」——它没有
  被自动清理调用过，那样写只会让下一个人漏改自动清理的判据。磁盘清理队列是**单例 + 引用
  计数**，两条入口共用 `acquireSessionDeletionCleanupWorker()`（拿到的句柄负责 `release()`），
  别各自 `createSessionDeletionCleanupWorker()`。**别把它改回「谁先 close 谁负责」**：路由把
  `release()` 挂在 Fastify `onClose` 上，而一个进程里可能有多个宿主（测试里每条用例一个
  app，真实场景是 sidecar 重启路径），早期直接关单例的后果是第一个 app 关闭后 worker
  永久 `closed`，后续 `schedule()` 全成空操作 —— 会话行删了、磁盘产物永远留着。没有 owner
  的调用方（例如只跑 sweep 的脚本 / 测试）用 `scheduleSessionDeletionCleanup()`，它没有
  owner 时是空操作，队列行保持原样等下一个 owner 消费（队列是持久化的，不会丢）。

## 常用命令

```bash
# 开发（所有包并行）
bun run dev

# 构建所有包
bun run build

# 代码检查（lint:eslint 覆盖 packages/services/mobile/desktop/scripts，
# lint:web 覆盖 apps/web 的 React Compiler 规则）
bun run lint
bun run lint:fix

# 仅 apps/web 的 React Compiler 反模式检查
bun run --filter @openAwork/web lint

# 格式化
bun run format
bun run format:check

# React Compiler 脱靶监控（判断手写 memo 能否清理的唯一依据）
bun run check:react-compiler
bun run check:react-compiler -- --json=compiler-report.json
bun run check:react-compiler -- --baseline=compiler-report.json

# 提交 / 推送前门禁（本地已在 husky 里自动接好，等价于 CI quality job）
bun run preflight

# 全量类型检查
bun run typecheck

# 全量测试
bun run test

# E2E（Web）
bun run test:e2e

# 仅网关
bun run --filter @openAwork/agent-gateway dev
bun run --filter @openAwork/agent-gateway build:binary

# 清理所有
bun run clean

# 单个包测试（以 agent-core 为例，替换包名即可）
bun run --filter @openAwork/agent-core test

# 单个测试文件
bun run --filter @openAwork/agent-core test src/__tests__/state-machine.test.ts
# 网关的 test 会运行完整套件，单跑指定文件需用 test:unit
bun run --filter @openAwork/agent-gateway test:unit src/__tests__/session/composer-queue-auto-run.test.ts

# 匹配测试名称关键字
bun run --filter @openAwork/agent-core test -t "测试名称关键字"

# 带覆盖率
bun run --filter @openAwork/agent-core test --coverage

# 监听模式（开发时）
cd packages/agent-core && bunx vitest
```

## 环境变量

必需变量（参见 `.env.example`）：

- `JWT_SECRET` — 最少 32 字符，生成：`openssl rand -base64 32`
- `OPENAWORK_DATA_DIR` — Gateway 持久化数据根目录；默认走平台数据目录（Linux: `~/.local/share/OpenAWork/agent-gateway`）
- `OPENAWORK_DATABASE_PATH` — 可选，显式 SQLite 文件路径；优先级高于 `OPENAWORK_DATA_DIR`
- `DATABASE_URL` — 兼容保留的 SQLite 路径覆盖项，**不是** Postgres 连接串
- `REDIS_URL` — **可选，未接入**：网关不连接真实 Redis（`services/agent-gateway/src/infra/db.ts` 的 `redis` 是进程内 Map 桩，TTL 被忽略），该变量仅用于终端面板「监听端口」列表的端口过滤（默认 6379）；多实例部署前需先实现真正的 Redis 适配
- `AI_API_KEY`、`AI_API_BASE_URL`、`AI_DEFAULT_MODEL`
- `GATEWAY_PORT`（默认 3000）、`GATEWAY_HOST`
- `OPENAWORK_CRON_MAX_CONCURRENT` — 定时任务全局并发上限（默认 3，硬上限 50）。每个并发都是一条完整 agent 会话；超过上限的**到点**触发会跳过并每任务每分钟最多落一条 `skipped` 执行记录（手动「立即运行」改为直接返回 409 并带原因）
- `OPENAWORK_CRON_JOB_TIMEOUT_MS` — 单次定时任务的墙钟上限（默认 1800000 = 30 分钟，`0` 关闭）。**它只影响执行记录的状态判定，不取消底层执行**：超时那一刻先落 `failed`，但 handler 仍在跑，真正结算时会按实际结果**改判同一条记录**（成功则 `completed` 并清空 `error`），见下方「定时任务的墙钟超时」

Docker：`docker-compose up` 启动网关 + Web，并把 Gateway durable 数据挂到 `gateway_data` 卷（不含 Redis，理由见上）。

## 代码组织规则

### 文件体积限制

- **单文件行数上限：1500 行**。1300–2000 行为预警区间，应主动评估拆分；超过 2000 行必须立即拆分，不得以任何理由豁免。
- 拆分时优先按**职责边界**切分，而非随机截断：
  - UI 渲染逻辑 → 独立子组件
  - 数据获取 / 副作用 → 独立 hook（`use*.ts`）
  - 纯计算 / 格式化 → `utils/` 工具函数
  - 常量 / 枚举 → `constants/` 或同级 `*.constants.ts`
- **体积例外登记（不是豁免）**：文件若已按职责完成域抽取、且剩余部分经**量化验证**确认属于「装配层」（逐块实测「拆文件净减」均低于 10%），须在 `docs/architecture/<name>-split-plan.md` 登记：当前行数、已拆域清单、每块的净减实测、后续**数据流重构**方案与前置条件。登记不改变「1500 行是目标」这一结论，仅用于标明当前阻塞点已不在文件拆分；每季度复核一次，且不得新增同类登记（新文件一律先按规则拆分）。
  - 当前登记项：`apps/web/src/pages/chat-page/ChatPage.tsx`（见 `docs/architecture/chat-page-split-plan.md` 第十节）。

### 组件提取原则

- **复杂 UI 优先组件化**：单个渲染块超过 80 行、或包含 3 层以上嵌套 JSX，必须提取为独立组件。
- **通用功能必须组件化**：在 2 个及以上页面/组件中重复出现的 UI 片段，提取到 `@openAwork/shared-ui` 或本地 `src/components/`。
- 提取规则：
  - 页面级子区域 → `src/components/<PageName>/` 子目录
  - 跨页面通用组件 → `src/components/` 或上报至 `packages/shared-ui/src/`
  - 与业务无关的纯展示组件 → 优先放 `shared-ui`

### 拆分检查清单（提交前自查）

在提交涉及页面/组件的改动前，确认以下各项：

- [ ] 当前文件是否超过 1500 行？→ 超过则必须拆分后再提交（1300–1500 行应主动评估）
- [ ] 是否有可提取为独立组件的渲染块（>80 行 或 >3 层嵌套）？
- [ ] 是否有在其他页面已存在的相似 UI 逻辑？→ 合并为共享组件
- [ ] 拆出的 hook/util 是否有对应单元测试？

### 反模式（禁止）

- 禁止在单个页面文件中堆砌多个独立功能的完整实现——每个功能域独立文件。
- 禁止用注释分隔替代文件拆分（`// ====== Section A ======`）——这是拆分信号，不是解决方案。
- 禁止因"暂时"而跳过拆分——技术债从第一次妥协开始累积。

## UI 设计规范

### 核心原则

- **设计质量优先**：UI 实现必须以用户体验和视觉美感为首要目标，功能完成不是降低设计标准的理由。
- **E · Nebula 色彩体系**：所有 UI 必须使用正式定稿的 token（靛青主强调 + 琥珀对比 + 珊瑚互补 + 靛蓝辅助）。详见 `packages/shared-ui/DESIGN-TOKENS.md`。
- **专业工具强制使用**：所有涉及 UI 的任务必须加载专业 skill，禁止在不参考设计规范的情况下徒手堆砌样式。

### 色彩强制规则

- 主强调色（靛青）：仅用于 CTA / active / 选中态
- 对比色（琥珀）：仅用于 warning / 次级强调 / 数据高亮
- 互补色（珊瑚）：仅用于 danger / destructive
- 辅助色（靛蓝）：仅用于 info / 链接 / 代码高亮
- 线条分 5 级：invisible → subtle → default → emphasis → strong
- 文字分 4 级：strong → default → muted → subtle
- 禁止硬编码色值，必须通过 CSS 变量引用

### 用户体验要求

- **操作流畅性**：交互元素必须有明确的 hover / active / focus 状态，禁止裸样式按钮。
- **视觉层次**：页面必须具备清晰的信息层级（主操作 > 次操作 > 辅助信息），禁止所有元素等权重平铺。
- **空间节奏**：间距必须遵循 4/8/12/16/20/24/32/48 的 token 阶梯，禁止魔法数字。
- **反馈完整性**：loading、empty、error 三态必须设计，禁止只实现 happy path。
- **Focus 可访问性**：所有可交互元素必须有 focus ring（accent 色 2px outline + 4px subtle shadow）。

### 执行约束

- 禁止以"先实现功能再优化样式"为由跳过设计——样式与功能同步交付。
- 禁止复制粘贴通用 AI 生成的平庸布局——每个页面需结合实际场景做针对性设计。
- 禁止忽略移动端适配——所有 Web 页面默认需响应式支持（最低 375px 宽度）。
- UI 改动提交前必须经过视觉自查：对齐、间距、色彩对比度（WCAG AA 标准）。
- **新增/修改组件前必须阅读** `packages/shared-ui/DESIGN-TOKENS.md`。
- **模态框必须走 `ModalShell`，不许再手搓 `position: fixed` 遮罩**（`packages/shared-ui/src/feedback/modal-shell.tsx`）：内容一多就把卡片撑到超屏、关闭按钮被挤出视口，而很多弹窗又只支持「点按钮关闭」——这类**关不掉**的缺陷已经在重试弹窗、`confirmAction/promptAction`、`AppDialog` 上重复出现过，移动端（没有 Esc）只能刷新页面。三条不变量缺一即复发：① **卡片有高度上限**（`max-height: calc(100dvh - 2 * padding)`，`vh` 兜底 + 480px 以下换成更小的 padding）；② **只有 `ModalBody` 滚动**（`min-height: 0` + `overflow-y: auto`，`ModalHeader` / `ModalFooter` 恒为 `flex: 0 0 auto`）——把长内容放进头/脚等于把问题原样搬回来；③ **三条关闭通道恒在**（Esc、点击遮罩、显式关闭按钮），且 Esc 由模块级栈**只让最上层**响应（否则确认框叠在业务弹窗上时一次 Esc 关掉两层，而调用方的 `await` 还在等结果）。存量弹窗若暂未迁移，**至少**补齐 `maxHeight` + `overflow-y: auto` + Esc/遮罩关闭三件套（已补齐：`PermissionConfirmDialog`、`ConfirmDeleteWorkspaceModal`、`WorkspaceRenameDialog`、`WorkspacePathEditDialog`、`WorkspaceDeleteConfirmDialog`、`workspace-warp-dialog`、`TelemetryConsentDialog`、`TelemetryConsentModal`（`UnlockOverlay` 是**刻意例外**：锁屏本来就不该被随手关掉，只给它尺寸/滚动约束，不加 Esc/遮罩关闭；对应地它也不该传 `onDismiss`）；已迁到 `ModalShell`：`retry-mode-dialog`、`AppDialog`、`app-dialogs` 的 confirm/prompt）。两条配套细节：① **Esc 必须挂在 `window` 或外壳上，不能挂在 `role="dialog"` 的 div 上**——那个 div 没有 `tabIndex`，焦点不在内部按钮时按键根本传不进来（`PermissionConfirmDialog` / `WorkspaceDeleteConfirmDialog` 都踩过，表现为「按 Esc 毫无反应」）；② **内联 `maxHeight` 只能写一个长度单位，请用 `vh`**：内联样式没法像 `ModalShell` 那样靠两条 CSS 规则做 `dvh → vh` 回落，写 `dvh` 会在不支持的浏览器上让整条声明失效，等于没有高度上限。web 单测里 `@openAwork/shared-ui` 是手写 mock，**`ModalShell` 家族必须转发真实实现**（`apps/web/src/test/mocks/shared-ui.tsx`）——替身给不出高度上限与滚动区，「长内容撑破弹窗」在 web 侧就完全测不出来。回归：`packages/shared-ui/src/feedback/modal-shell.test.tsx`、`packages/shared-ui/src/feedback/app-dialogs.test.tsx`、`apps/web/src/pages/chat-page/conversation/views/retry-mode-dialog.test.tsx`。

## 禁止事项

- 禁止从 monorepo 内的 `dist/` 导入——使用 TypeScript 项目引用解析的 `workspace:*` 依赖
- 禁止编辑 `.evidence/` 下的文件——仅作参考
- 禁止抑制 TS 错误（`as any`、`@ts-ignore`）——lint 视为错误
- 禁止使用纯英文提交描述——commitlint 会拒绝
- 禁止将包加入 `apps/` 的根 ESLint——设计上排除
- 禁止使用 CommonJS（`require`、`module.exports`）——项目为纯 ESM（`"type": "module"`）
- **严禁执行任何 git 回滚指令**，包括但不限于：`git reset --hard`、`git reset --soft`、`git reset --mixed`、`git revert`、`git checkout -- .`、`git restore`、`git clean -fd`——除非用户明确以书面形式授权，否则一律禁止
- **禁止在 `apps/` 或 `packages/`（web-client 除外）中直接调用 `fetch()` 访问网关端点**——所有对 `agent-gateway` 的 HTTP 请求必须通过 `@openAwork/web-client` 的封装客户端发起。新增网关路由时，必须先在 `packages/web-client/src/` 中新建或扩展对应客户端模块，再在消费端调用。唯一例外：第三方外部 API（LLM 厂商、GitHub releases 等）和 `packages/` 内各自子领域客户端（`pairing`、`lsp-client`、`telemetry`）可保留直连。
- **禁止在 web / desktop / shared-ui 使用原生 `confirm` / `alert` / `prompt`**——统一走 `@openAwork/shared-ui` 的两个命令式 API（`packages/shared-ui/src/feedback/app-dialogs.tsx`，宿主 `<AppDialogHost />` 已挂在 web 与 desktop 的 App 根）：
  - `confirmAction({ title, description, detail?, confirmLabel?, tone? })` → `Promise<boolean>`：二次确认。语义是「X / Esc / 遮罩 / 取消 = 什么都不做，只有确认按钮 resolve(true)」，初始焦点给**取消**（危险操作不该让回车直接落地）。破坏性操作传 `tone: 'danger'`，`title` 写动作（「删除文件夹」）、`description` 写后果、`detail` 放目标名。
  - `promptAction({ title, label, defaultValue?, description?, validate?, allowEmpty? })` → `Promise<string | null>`（null = 取消）：单行输入。打开时**全选初始值**（直接打字即覆盖）、Enter 提交、Esc 取消；`validate` 返回错误文案时**内联显示且不关闭弹窗**（原生 prompt 只能「先收值、再校验、再重问」）；返回值已 `trim`，空值默认不允许（`allowEmpty` 放开）。
  - 三条配套：① 调用方必须 `await`（或 `void` + 内部 async 包装），**不要**塞进同步 `if`（返回 Promise 恒为真值）；② 两类请求**共用一条 FIFO 队列**，同一时刻只有一个模态，不会叠在一起；③ 宿主卸载会把未决请求收成「取消」（confirm→false / prompt→null），宿主未挂载时降级为原生对话框并 `console.warn`——那是接线缺失的信号，不要当成正常路径。
  - 为什么必须这样：原生对话框会**阻塞主线程**（流式输出与终端心跳一起停住）、脱离应用主题、无法承载校验与危险态；**Tauri WebView 里 `window.prompt` 恒返回 null、`window.alert` 被静默忽略**，桌面端会表现成「点了没反应」。
  - 守卫：`apps/web/src/components/common/modal/app-dialogs-wiring.test.ts` 扫描三个源码根，出现 `window.confirm(` / `window.alert(` / `window.prompt(` 即失败（唯一白名单是 app-dialogs.tsx 自身的降级兜底）。web 单测里 `@openAwork/shared-ui` 是手写 mock，用 `setConfirmActionResult` / `setPromptActionResult` / `getConfirmActionCallCount` / `getPromptActionCallCount`（`apps/web/src/test/mocks/shared-ui-dialogs.ts`）控制返回值。

## 注意事项

- **本机网关更新必须「脱离 cgroup + 暂存构建 + 原子切换」（`scripts/native-gateway/update.sh`）**：从网关内部（Agent 会话）执行 `systemctl --user stop` 会把脚本自己一起杀掉——脚本落在 `openawork-gateway.service` 的 cgroup 里，systemd 停服先 SIGTERM 主进程、超时后对整个 cgroup SIGKILL，于是备份 / 发布 / 启动全都不执行（现场：脚本停在 stop 那一行，trap 也跑不了）。因此：① 入口用 `/proc/self/cgroup` 自检，命中就 `exec systemd-run --user --unit=...` 投递成 **transient service**（日志 `~/.local/state/OpenAWork/native-update.log`）；该检测**必须在 `native_lock` 之前**，否则父子两个进程互相拒绝抢锁。**必须 `--unit` 而不是 `--scope`**：实测两者 cgroup 落点相同（都在 `app.slice` 下、与网关 unit 是兄弟而非父子），差异在**生命周期归属**——scope 由 `systemd-run` 客户端通过 D-Bus 持有，客户端随网关停服被 SIGKILL 时 scope 会被一起 teardown，「转投了却仍在停服那一刻消失」正是它；transient service 交给 user manager 托管，客户端返回后与它再无关系。**更新已拆成两个入口**：`scripts/native-gateway/build.sh`（阶段一只构建到暂存目录 + 写构建清单 `~/.local/state/OpenAWork/native-builds/latest.env`，**不停服**，可在网关内部安全跑、被打断只留一个可清理目录）与 `scripts/native-gateway/deploy.sh`（阶段二读清单完成备份/停服/切换/启动/回滚，自动投递到独立 unit 后立即返回，进度写 `native-deploy-status.env`，用 `--status` / `--wait` / `--dry-run` 查询）。`update.sh` 不带参数时仍是「构建→部署」一次跑完，兼容既有调用方；`--build-only` / `--deploy-only[=清单]` 是两个阶段的实际实现，两者互斥且不能与 `--skip-build` 叠加。**构建与部署必须分离**：构建要数分钟完整磁盘 IO，塞进停服窗口等于「服务离线等编译」；而部署必须极短且可脱离调用方生命周期。② 构建只发生在仓库同分区的 `.native-build-*` 暂存目录，**不得改回原地构建**：`tsc -b --force` 逐文件覆写 192MB 的 dist、`bun install` 还会重排 node_modules，运行中的网关一旦触发动态 import 就读到半截模块而崩溃，而 `Restart=on-failure` 会拿构建中的产物反复重启，失败也没有回滚点。③ 依赖链接必须**逐个 `node_modules` 建**（bun 不 hoist：实测 23 处，根目录里没有 `zod` / `@types/node`，只建根目录会直接编译失败），`@openAwork/*` 要指回暂存目录里的包（否则 tsc 解析到线上旧 `dist` 的声明）；rsync 必须排除 `/deploy/`（实测 1.8G 本地数据，白复制会让 96% 满的磁盘直接写失败）。④ 停服窗口内只做 `mv` 原子切换（旧产物留 `.previous-<stamp>`、失败产物留 `.failed-<stamp>`，各保留 1 份），健康检查失败按发布清单**逆序**回滚再启动，前端不回滚（提示手工恢复）。⑤ 停服前必须 `systemctl --user reset-failed`：unit 停在 failed 时 systemd 会拒绝 `start`，表现为「停服成功、启动没反应」。配套的「关闭流程每步有界 + 收掉持久终端」见 `services/agent-gateway/AGENTS.md`。**回滚链路的四条不变量**（都实测踩过）：① **发布清单必须在两次 `mv` 之前落盘**——先备份再写清单，两条命令之间被杀会让 target 消失、旧产物躺在 `.previous`、清单里却没有这一条，回滚看不见它；② **回滚必须可重入**：只有「`backup` 仍在」时才把当前 target 判成失败产物，否则 `native_die` 之后 trap 再跑一遍会把已还原的好产物挪走并留空；③ **回滚失败必须可见**：该函数常在 `||` 列表里被调用，bash 会关闭函数体内的 `set -e`，因此每个 `mv` 都要显式检查并累计 `restore_failed`，且**只有全部成功才清空清单**（清单是唯一恢复依据）；④ **prune 必须按 `.previous-*` / `.failed-*` 分类计数**——`sort -r` 让 previous 恒排在 failed 之前，共用一个计数器时「上次成功的 previous + 本次失败的 failed」会先删掉刚生成的失败现场。**前端发布目标不得兜底成 source**：`native_prepare_frontend` 的 target 固定指向仓库内 `apps/web/dist`（或 `OPENAWORK_WEB_DIST`），跟着 source 走会命中 `frontend.mjs prepare` 的「同源」分支返回空串，于是网关换新版、前端还是旧版。**停服标志先置位、回滚后必须 `restart`**：`service_stopped=true` 要在 `systemctl stop` 之前（stop 失败时 trap 才会重启），健康检查失败回滚后用 `restart` 而不是 `start`（`start` 对已激活 unit 是 no-op，会留下「磁盘已回滚、内存仍跑失败构建」）。**数据库整库备份默认关闭，开启时空间预检必须在停服之前、且失败要给出可执行的出路**：`cp` 是逐文件真实拷贝（ext4 不支持 reflink，`--reflink=auto` 会静默退化成全量复制），所以备份需求按「主库 + `-wal` + `-shm` 的字节数」算——而库文件里可能有**一半是 freelist 空洞**（已删未回收的页），这部分会被原样拷走，于是「备份需求 = 文件峰值大小」。实测一次失败：库 18111 MiB（其中 9844 MiB 空洞）+ 512 MiB 余量 = 需要 18623 MiB，可用 18024 MiB，差 599 MiB 直接放弃更新。三条不变量：① **预检放在 `systemctl stop` 之前**——空间不足最没有意义的失败方式就是让服务白停一次（trap 会立刻重启，用户只看到「更新失败」），停服后再按新的大小复核一次（`-wal` 会 checkpoint 进主库，分布变了但总量基本不变）；② **失败提示必须可操作**：打印差额、库文件里可回收的空洞量（`PRAGMA freelist_count × page_size`，读不到就少打一行、绝不因此让更新失败）、以及三条按代价排序的出路（重启回收空洞 / 清理历史备份与 `.native-build-*` / 不备份数据库）；③ **整库备份只在 `NATIVE_GATEWAY_BACKUP_DB=1` 时执行**——默认只备份 `gateway.env`，默认路径不跑预检也不拷库，日志必须写明「数据库未备份，没有回滚点」，不能让人误以为存在整库回滚点。**空洞本身要靠启动期 VACUUM 回收**（`infra/db-maintenance.ts`），但它要求可用空间 ≥ 回收后体积 × 1.2；备份占满磁盘时这一步会被跳过，于是「库停在峰值 → 备份永远要峰值空间」形成死循环——这正是预检与提示必须一起做的原因。**转投能力探测失败要 `native_die` 而不是警告后继续**：继续下去必然在 stop 那一步被 SIGKILL，而 SIGKILL 不执行 EXIT tra（⚠ 此处之后的原文在 2026-12 的工作区改动中被工具输出截断而丢失，git 历史中亦无对应内容；需要时请重新补充。）

- **定时任务的墙钟超时是「观测」不是「取消」（`services/agent-gateway/src/cron/scheduler.ts`）**：`DEFAULT_CRON_JOB_TIMEOUT_MS`（默认 30 分钟，`OPENAWORK_CRON_JOB_TIMEOUT_MS` 可覆盖、`0` 关闭）到点时**只把执行记录标成 `failed`，不取消底层 handler**——handler 仍持有并发位与同任务隔离占位，直到它自己结算。因此超时后**必须继续盯着 `trackedHandler` 的真实结算并改判同一条记录**（`watchLateSettlement`）：成功 → `completed` 且**清空 `error`**（前端执行历史无条件渲染 `entry.error`，留着超时文案会让「已完成」下面挂一段红字）；失败 → `failed` 且把真实错误拼在超时说明之后。三条不可动：① 迟到监听**不得 await**（`executeJob` 必须如期返回，否则一个卡死任务会把 `cron` 分支的续臂 `fireJob().then(scheduleNext)` 永久挂住）；② 监听里**不得再动并发占位**（`releaseSlot` 已挂在 `trackedHandler` 自己的 `.then` 上，重复释放会让 `runningCount` 变负、并发上限失效）；③ 改判后**必须重新 publish `run_finished`**（客户端靠它重拉历史，不发就停在超时那一刻的 `failed`）。**历史成因（别改回只报错不修正）**：旧实现超时即 `failed` 并从此不管，实测三个启用任务里两个必然撞 10 分钟上限——`Team 页面持续优化` 四次执行全部停在 600025–600122ms、`开发日志自治修复与部署` 两次同理，而它们每次都产出了完整简报（产出已落进执行会话，`outputHistory` 里能看到），用户看到的是「连续四天失败」。超时文案还必须带**任务名 + 人类可读时长 + 「仍在后台继续运行」**（`formatCronDuration`）：旧文案是 `Cron job "<uuid>" timed out after 600000ms`，8 条记录一个字的差异都没有，用户也无法判断「600000ms 到底有多紧」。回归：`__tests__/cron/scheduler-timeout.test.ts`（迟到 resolve → `completed` 且 `error` 清空；迟到 reject → `failed` 且带真实错误）。

  **复查补的两条（同一条改动引入的，缺任一条就是新的静默缺陷）**：① **`job.running` 必须问 `scheduler.isJobInFlight(id)`，禁止再扫执行历史里有没有 `status === 'running'`**——超时那一刻记录被改成 `failed` 而 handler 仍在跑，扫记录会得出「空闲」，前端据此把「立即运行」重新变成可点，用户点下去必然撞 `inFlightJobs` 拿到 409「上一次执行尚未结束」；上限提到 30 分钟后这个假空闲窗口对长任务来说是常态而非边缘（顺带也修掉「ring 被裁剪后误判为空闲」）。`cronScheduler.getExecutionHistory(...).some(...)` 这个写法在 `router.ts` 的 `toView` 里只剩历史教训，别改回去。② **迟到结算落库前必须确认任务仍存在**（`this.jobs.get(job.id)` 为空则只改内存、不 upsert、不 publish）：`delete_after_run` 的 `finally` 分支、以及用户在超时窗口里手动 DELETE，都会让 `deleteCronJob` 把 `cron_jobs` 与 `cron_job_executions` 一起清掉，而 `cron_job_executions` **只有 `user_id` 外键、没有 `job_id` 外键**，此时 upsert 会成功写出一条查不到、也不会被裁剪的孤儿行。同一组回归里锁住了这两条（`isJobInFlight` 在超时后仍为 true；`delete_after_run` 后 `recordExecution` 调用次数不再增长）。

- **会话列表分页（`GET /sessions`）**：新增 `cursor` 参数（`(updated_at, id)` 复合游标，见 `services/agent-gateway/src/session/session-list-cursor.ts`），响应为 `{ sessions, nextCursor }`；排序固定 `updated_at DESC, id DESC`（`datetime('now')` 只有秒级精度，同秒内必须有稳定 tiebreaker）。**禁止用 offset 翻页**——列表按活跃度排序，翻页途中任何会话被推高都会让窗口漂移。游标解码失败返回 400（`INVALID_SESSION_LIST_CURSOR`），**不得**静默退回第一页。`nextCursor` 只在满页时给出，客户端拿到空页即视为到底。与 ETag/304 共存的两个前提：客户端按**完整 URL（含 cursor）**分桶缓存，且必须一并缓存 `nextCursor`（否则 304 会丢掉续页位置）；游标 SQL 比较必须 `datetime(?)` 归一化——列表投影出来的 `updated_at` 是带 `Z` 的 ISO，而列原值是空格分隔的 SQLite 文本，直接字符串比较会把同秒内的记录判错。

- **会话「上一轮失败」必须能在列表里看出来（`sessions.last_turn_status`）**：`state_status` 只表达「此刻在不在跑」，一轮失败后它照样回落到 `idle`，列表上就成了「安静地停着」——用户看不出刚才炸了。因此新增一列 `last_turn_status`（`completed` / `cancelled` / `error`，`NULL` = 无终态结果），与运行态**正交**。写点只有四处（`markSessionTurnOutcome`）：起流时清空、成功收尾 `completed`（模型层返回 `stopReason === 'error'` 时记 `error`）、`cancelled` 收尾记 `cancelled`、异常 catch 记 `error`。三条约束：① **不得更新 `updated_at`**——失败不是活动，收尾路径的 `setPersistedSessionStateStatus` 已经推进过时间；② 起流必须清空，否则用户重试成功后旧的红点还挂着；③ 客户端只在 `state_status !== 'running'` 时展示失败标识（运行中表示新一轮在跑，旧结果已被清空，即使残留也不该盖住「进行中」）。UI 落点：侧栏行 icon 右下角红色角标（`aria-label="上次运行失败"`，优先级 绿点 > 黄点 > 红点）、会话管理页状态徽章旁的「失败」红标、首页会话列表与仪表盘的「失败」文案。投影走 `buildSafeSessionSelectColumns` 的 optional 列（旧库缺列自动跳过）。回归：`__tests__/session/session-turn-outcome.test.ts`、`session-card.test.tsx`。**清除语义：只有真的重跑一轮才消失，看过不算**。标识的语义是「有一轮跑挂了、用户还没处理」，因此**打开 / 查看会话不得清掉它**。前端原先在 `ChatPage` 挂 `useAckSessionTurnFailure` 自动 ack（「打开即已处理」），该链路已整体移除（hook、`publishSessionTurnFailureCleared` / `subscribeSessionTurnFailureCleared` 广播、`useSessions` 的 `CLEARED_TURN_FAILURE_SUPPRESSION_MS` 抑制窗口全部删除）；`POST /sessions/:id/turn-outcome/ack`（`clearSessionTurnFailure`，只清 `error`，命中 0 行不 bump revision）作为**显式确认**能力保留，当前无前端调用方。清除只有一条路径：网关起流时的 `markSessionTurnOutcome({ outcome: null })`——用户发消息、重试、待发队列 auto-run、定时任务、渠道入站都走这条。**`session.state.changed` 帧必须携带 `lastTurnStatus`**：`setPersistedSessionStateStatus` 的 SELECT 同时读 `state_status` 与 `last_turn_status`，四处写入点（起流 / 正常收尾 / 用户停止 / 异常）的顺序都是「先写 outcome、再广播」。漏掉它就会得到一个很坏的现场——网关侧起流已清空、客户端本地仍是旧 `error`，收尾回落 `idle` 的那一刻判据重新成立，**红点闪回来**，直到下一拍 `GET /sessions`（≤15s）才纠正。客户端 `publishSessionRunState(sessionId, state, lastTurnStatus?)` 的 `undefined` 与 `null` **语义不同**：`undefined` = 这一拍没带这一列（快照 / 旧网关），消费端必须**保留**本地值；`null` = 明确「没有终态结果」，消费端清空。`useSessions` 的订阅据此同时更新 `sessions` 与 `extraSessions`（历史页也渲染失败标识），值未变时保留原对象引用。**两个细节（曾列为遗留，已处理）**：① 侧栏行在「已停下 + 上一轮失败」时 `data-session-state='error'`，行级样式是**左侧 2px 红条**（`BaseSessionRow.css`）——只做细边不做整行红底，否则失败比「正在跑」还抢眼；② `'error'` 的文案统一为「失败」（`statusLabel` 原先是「错误」，与管理页徽章、首页不一致）。回归：`useSessions.test.tsx` 的「上一轮失败标识的生命周期」（反复刷新不清、事件带 `null` 才清、未携带时保留、只同步事件指向的那一条）。

- **运行中会话的「活跃时间」由 60s 阈值心跳兜底（`touchRunningSessionActivity`）**：`sessions.updated_at` 只在「状态写入 / 元数据写入 / 标题生成」时推进，而一轮里可能长时间没有这些写入（单轮长时间流式输出、等上游首 token、长命令执行），于是**正在运行**的会话时间会停在起流时刻，排序与「最近活跃窗口」跟着失真。修法是在既有的 runtime-thread 心跳（15s，`routes/stream.ts` 的 `setInterval`）里顺带调 `touchRunningSessionActivity`：一条 `UPDATE sessions ... WHERE state_status='running' AND updated_at < datetime('now','-60 seconds')`，**未落后时命中 0 行**。三条约束不可动：① 阈值必须 ≥60s——`sessions` 上的触发器会给 `gateway_revisions.sessions` 无条件 +1，推进太频繁会让侧栏的 `GET /sessions` 拿不到 304（该端点要对每条会话做 runtime reconcile，是全站最贵的读接口），60s 把「运行中每拍 200」压到约 1/4；② 只推进 `running`（`paused` / `idle` 不是活动）；③ 客户端仍必须让运行中的行显示「进行中」而不是相对时间（`BaseSessionRow` 的 `running`）——心跳只保证陈旧上限 60s，不能保证文案永远「刚刚」。回归：`__tests__/session/session-activity-heartbeat.test.ts`（含「未落后时不得 bump revision」）。

- `apps/desktop` 使用 `useHasHydrated()` 模式（Zustand persist 水合守卫）——`apps/web` 中也有相同模式，两者均为有意保留，并非重复。
- 移动端使用手动屏幕状态机（非 React Navigation 栈）——`apps/mobile/src/navigation/AppNavigator.tsx`
- 若 `agent-gateway` 或 Fastify 插件类型突然出现 `app.jwt`、`request.user`、`request.jwtVerify`、`injectWS`、`websocket`、`hide` 等属性缺失，优先排查 **Fastify 依赖是否分叉**，先运行 `bun run check:fastify-alignment`；这类问题常由 `bun.lock` 中同时解析出多份 `fastify` / `fastify-plugin` 版本引起，表现会像“类型增强失效”而非业务代码直接报错。
- `bun run check:fastify-alignment` 已接入根 `package.json` 的 `lint-staged`，凡是改动 `package.json` / `bun.lock` / workspace 子包清单后，提交前都应以它为首要排查入口；如果它失败，先修依赖对齐，再看后续 lint / typecheck。
- **`.husky/` 已纳入版本控制**（只入库 `pre-commit` / `commit-msg` / `pre-push` 三个脚本，`.husky/_/` 仍被忽略）。新克隆后 `bun install` 会通过 `prepare` 脚本自动装好钩子，无需手工 `husky`。
  - `pre-commit` → `bunx lint-staged`，只校验**已暂存**文件，覆盖 ESLint + `prettier --check` + Fastify/Docker 版本对齐。
  - `commit-msg` → `bunx --bun commitlint --edit`，提交信息不合规在 commit 阶段即被拦下。
  - `pre-push` → `bun run preflight`，等价于 CI `quality` job 的全量门禁：`format:check` → `lint` → `typecheck` → `check:fastify-alignment` → `check:docker-versions`。
  - **踩坑记录**：`.husky/` 早期被 `.gitignore` 忽略，导致 `lint-staged` 形同虚设，未格式化代码一路流进 main，直到 CI 红灯才暴露（2026-10-11，commit `1e28048c` 一次性带进 29 个未格式化文件）。同时 CI 的 `Lint` 与 `Format check` 是**串行**步骤，Lint 一挂后续全部 skip，一次推送只能暴露一个问题，得反复推送才能收敛——因此 `Format check` 已调到 `Lint` 之前（prettier 比 ESLint 快得多，格式问题十几秒就能暴露）。**提交前跑 `bun run preflight` 是硬要求**，不要用 `--no-verify` 绕过（CI 仍会拦）。
  - **CI 里必须设 `HUSKY=0`**（已加在 `auto-release` / `prepare-release` / `release-desktop` / `release-mobile` / `sync-anthropic-skills` 的顶层 `env`）：`bun install` 的 `prepare` 脚本会在 runner 上装出真实 hooks，而上述流程需要机器人自己 `git commit` / `git push`。hooks 一旦在 CI 生效，本地门禁（尤其 `pre-push` 的全量 `preflight`）会直接拦下机器人提交——2026-10-12 v1.2.9 发布就是这么挂的：`pre-push` 的 `format:check` 检到了 workflow 生成的 `release-notes.md`（该文件已加入 `.prettierignore`）。新增任何会 `git push` / `git tag` 的 workflow 时，记得一并加 `HUSKY: '0'`。
- **`bun run preflight` 不含测试**：它只覆盖格式 / lint / 类型 / 依赖对齐 / 二进制命名。CI 的 `Unit Tests` 步骤**已经**把 `@openAwork/web` 列进 `--filter`，所以流水线会跑；但本地改动 `apps/web` 的组件 / hook / store 后，提交前应自己跑一次 `bun run --filter @openAwork/web test`，否则测试失败在本地完全无感知、要等 CI 红灯。同理，改动任何包后按 `AGENTS.md` 的「常用命令」跑对应包的 `test`。
- **提交信息行宽**：`@commitlint/config-conventional` 带 `body-max-line-length`（100 字符），**正文每行都要换行**，不要写成一段长文本；标题同样受 100 字符上限约束。注意 CI 的 `Commit Message` 步骤用 `FROM_SHA=TO_SHA~1` **只校验最新那一个提交**，历史提交的正文不合规不会被复查，但本地新提交必须一次写对。
- **已知竞态（非阻断，但排查 typecheck 诡异报错时要看）**：各包 `typecheck` 脚本是 `tsc -b tsconfig.typecheck.json --emitDeclarationOnly --force`，而 `bun run --workspaces` / `bun run --filter A --filter B` 都是**并行**执行。下游包（如 `shared-ui`）经 project reference 构建 `shared` 时读 `packages/shared/dist/index.d.ts`，而 `shared` 自己的 typecheck 同时在覆写同一文件，偶发读到半截产物报 `TS1005: '}' expected`。CI 用同样的并行 filter 写法，理论上同样会偶发。**碰到这类 `dist/*.d.ts` 语法错误，先 `bun run --filter @openAwork/shared build` 重建产物再重跑**，不要去改源码。
- 手机端云端自动构建依赖 GitHub Secret `EXPO_TOKEN`（EAS 云构建凭证）。未配置时 `auto-release.yml` 会**自动跳过**手机端 dispatch，并在 workflow summary 中说明原因，自动发布流程仍会成功结束；需要启用手机端自动构建时，先在仓库 Secrets 中配置 `EXPO_TOKEN` 即可，无需改动任何 workflow。
- `packages/agent-core/src/catwalk/` — 模型评测/对比模块
- `packages/agent-core/src/crush-ignore/` — 文件排除规则（Agent 上下文的 .gitignore）
- `.agentdocs/` — AI 工作流规划文档，非运行时代码
- `.assistant/` — Agent 会话状态，非运行时代码
- 所有单元测试使用 Vitest（非 Jest），测试文件位于 `src/**/*.test.ts`
- E2E 使用 Playwright（Web + 桌面端）

## agent-core 子包说明

核心包结构（`packages/agent-core/src/`）：

| 模块                      | 说明                                                                                                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state-machine.ts`        | Agent FSM：idle→running→tool-calling→retry→interrupted→error（纯函数，无副作用）                                                                                                                                                                      |
| `tool-contract.ts`        | `ToolDefinition`、`ToolRegistry`——所有工具必须通过此注册                                                                                                                                                                                              |
| `routing.ts`              | R0–R3 路由分级（只读/单文件/多文件/架构级），5 维度计算                                                                                                                                                                                               |
| `sqlite-session-store.ts` | 生产级 SQLite 会话存储                                                                                                                                                                                                                                |
| `retry.ts`                | `withRetry`、`computeDelay`、`RetryAbortedError`                                                                                                                                                                                                      |
| `provider/`               | LLM Provider 管理：anthropic \| openai \| deepseek \| gemini \| ollama \| openrouter \| qwen \| moonshot \| mimo \| custom。平台「单一事实来源」在 `provider/catalog.ts`（`PROVIDER_CATALOG`），新增平台只需在 catalog 加一条 + `ProviderType` 加一员 |
| `tools/hash-edit.ts`      | SHA-256 行哈希锚定编辑，防止行号漂移                                                                                                                                                                                                                  |
| `error/`                  | 自定义错误类型基类                                                                                                                                                                                                                                    |
