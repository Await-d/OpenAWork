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
| 认证状态（Zustand） | `apps/web/src/stores/auth.ts`                                                                     |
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
- **`run_code`（PTC / Programmatic Tool Calling）**：定义在 `tools/code-tools.ts`，执行在 `tools/sandbox/handlers/code.ts`。与 `batch` 互补而非重复——batch 是「并发跑一组**预先声明**的调用，全部子结果回到上下文」，run_code 是「顺序跑一段**模型生成**的代码，代码自己消费子结果，只把 `return` 的结论回到上下文」，省的是往返次数与上下文体积。四条硬约束：① 子调用一律经 `ctx.executeNestedTool`（完整权限阶梯），不得直连 handler；② **回传模型的只有 `calls[].preview`（300 字符头部）**，全文只在代码内存里——把全文塞进 tool_result 就退化成 batch，PTC 的存在理由消失；③ 撞审批必须冒泡 `pendingPermissionRequestId`（落成 `error` 会让刷新后的 UI 把「等批准」显示成「失败」）；④ 续跑用 `buildSubCallIdentity` + `ResumedSubCallPool`，重放时已完成的子调用**不得再执行**（`write` / `bash` 做第二遍是 P0）。配套：`routes/blocked-tool-call-resume.ts` 的 `readResumeCompletedSubCalls` 必须**同时读 `output.results`（batch）与 `output.calls`（run_code）**——漏读后者就是重放重复副作用；run_code 只留 preview，取回时包成 `{ preview, isError }`，产出里另标 `resumed: true` 与 `degradedCalls` 计数，让模型知道该条数据不完整。**隔离不是安全边界**：代码跑在 `node:vm` 独立 realm（`process` / `require` 不可见），但 Bun 不认 `codeGeneration: { strings: false }`，实测 `this.constructor.constructor('return process')()` 仍能拿到宿主对象——因此权限按 `custom`（默认 ask）显式登记，与 `bash` 同级；**不要**映射到 `bash` 类别（bash 的审批规则是命令前缀匹配，对 JS 源码无意义）。前端是**专属卡片** `RunCodeToolCallCard`（`cards/run-code-tool-call-card.tsx` + `css/run-code.css`，经 `tool-call-display.tsx` 的 `run_code` 分支路由）：**结论常驻可见**，代码 / 日志 / 子调用收在「详情」里。不复用 `BatchToolCallCard` 的理由是两者的主体信息不同——batch 的主体是「N 个子调用各自跑成什么样」，run_code 的主体是「代码跑完模型拿到了什么结论」；共用一张卡会让结论只能从原始 JSON 里翻出来。子调用行因此只占一行（`calls[]` 没有 input，参数本就没落库），`resumed` 的调用额外标「未重跑」。回归：`__tests__/tools/code-run.test.ts`（网关）与 `cards/run-code-tool-call-card.test.tsx`（前端）。
- **顶部固定提问条只能读缓存的内容坐标，禁止实时 `getBoundingClientRect`**：判据与测量在 `apps/web/src/components/conversation-runtime/views/pinned-question-geometry.ts`（纯函数，零 DOM）与 `use-pinned-question-turn.ts`；判据是「锚点底部的内容坐标 `< scrollTop`」。**不要改成测实时 rect**——消息列表按 role 分组、`OVERSCAN_PX = 720` 切片，而 `canJoinEntry` 要求同 role 才能并组，所以提问与它的回复必然分属两个 group；长回复读到中段时提问节点已被卸载，`getBoundingClientRect()` 返回**全 0 矩形**，直接拿它判定会把「没有锚点」读成「已越过顶部」——固定条会在最该收起时亮着且永不消失（方向相反的错）。同一份缓存也是「跳回该提问」的唯一依据（`scrollIntoView` 对已卸载节点静默失效，且会连带滚动所有可滚动祖先）。收起态必须 `visibility: hidden`：`aria-hidden` 不阻止键盘聚焦，只加 `pointer-events: none` 仍能 Tab 到看不见的按钮。**一条提问锚点都没挂载时不得直接返回 -1**：视口停在超长回复中段（回复高于「视口 + overscan」）或提问被「加载更早」分页裁掉时，坐标与挂载边界都无从推断，`resolvePinnedQuestionIndexWithMountedBoundary` 必须靠宿主传入的 `resolveMessageOrder`（`messages` 索引）走「已整行越过顶边的已挂载行 → 它之前最近的一轮」这条兜底（`resolvePinnedQuestionIndexByDocumentOrder`），三条判据取 `Math.max`。漏掉它，固定条会在最该出现的时候整条消失；但**不能**放宽成「只要有已挂载行就推断」——该行必须整行越过顶边，否则它之前的提问可能还露着半截。验收用例：`apps/web/harness/pinned-question.html`（真实 Chromium，覆盖 34px 高度 / 跨轮跟随 / 收起态不可聚焦 / 375 无溢出）。
- **路由分级**：`packages/agent-core/src/routing.ts` 定义 R0–R3 路由分级（复杂度层级），用于 Agent 任务调度。
- **通知中心生命周期（收口 + 对账）**：`notifications` 表的状态五态 `unread / read / acted / archived / expired`，语义分类 `actionable`（权限、提问，进红点）/ `informational`（任务结果，不进铃铛）。**铃铛「待处理」= `kind='actionable' AND status='unread'`**，`pendingActionableCount` 与列表行必须同口径（统一由 `session/notification-store.ts` 的 `buildPendingNotificationSnapshot` 产出，HTTP `view=pending` 与 `/notification-events` 的 `sync` 快照共用）。终结路径只有三类：①用户真的响应 → `acted`（`markPermissionNotificationsActedByRequestIds` / `markQuestionNotificationsActedByRequestIds`，同时认 `dedupe_key=<eventType>:<requestId>` 与 body 首行 `requestId=` 前缀，兼容存量行）；②会话终止 / 停止运行 → `expired`（`expireActionableNotificationsForSession`）；③超过 TTL 惰性过期。**关键不变量：新增任何「消解 pending 交互」的路径（自动裁决、批量处理、停止、回滚）都必须在同一处调用对应收口函数**——漏调就是「用户明明处理完了，铃铛还挂着」。为兜住这类遗漏，读 `pending` 视图时会跑 `reconcileActionableNotifications` 与 `permission_requests` / `question_requests`（`status IN ('pending','deciding')`）对账，把底层已消解的未读项收成 `expired`；判定分级为「能解析 requestId 就精确匹配，解析不出只在同会话已无同类 pending 时收口」，并留 30s 宽限期避免误清刚生成的通知；body 首行的 `requestId=` 兜底只对 `permission_asked` 生效（`question_asked` 的 body 是模型生成的提问标题，不可信）。**对账只覆盖 `permission_asked` / `question_asked` 两类**：它们的对照源是 `permission_requests` / `question_requests`。其余 actionable 事件类型（目前只有 `composer_queue_blocked`）没有对照实体，`reconcileActionableNotifications` 会**直接跳过、保持原状**，生命周期由各自模块维护（`expireQueueBlockedNotificationsForSession` + TTL）。改动前的实现把「未知 event_type」一律当成「已彻底消解」收成 `expired`，等于任何新增的 actionable 类型都会在 30s 宽限期后被静默清掉——新增 actionable 事件类型时必须同时提供自己的收口路径，否则就是给自己埋一条「红点自己灭掉」的静默缺陷。**对账必须挂在 `/notification-events` 的心跳上周期性跑一次（`RECONCILE_EVERY_N_HEARTBEATS`，60s）**：快照只在握手 / 重连 / 收到 `notification.changed` 后请求，一旦某条路径漏了收口就不会有事件、客户端也就永远不读快照——兜底会形同虚设，用户开着页面时铃铛会一直亮到手动点开面板。`question_asked` 通知必须带 `dedupe_key`（body 是提问标题，不含可解析 id），否则对账只能退化为会话级判定。
- **子代理结果交付（单通道）**：子代理结算后由 `services/agent-gateway/src/task/task-job-delivery.ts` 的 `deliverTaskCompletion` 投递——先幂等准入（`injectSyntheticSessionMessage`，`notificationId` 同时作消息 id 与唤醒请求键），再由纯函数 `resolveTaskJobWakeDecision` 决策，最后 `continueSessionFromHistory` 唤醒。通知以 **`synthetic` 角色**落库（对模型可见、客户端不得按用户输入渲染；`description` + `metadata = { source:'subagent', childID, agent, state }` 是 notice 契约）。**通知正文由 `formatSubagentNoticeText` 渲染为参考库的 `<subagent sessionID state description>` 标签形态**（标签内 `state` 用上游 wire 词表 `completed|error|cancelled`；客户端 `parseSubagentNotice` 解析时剥离标签），并带 4k 字符上限（超出截断 + 指引去子会话读全文；**该截断标记写在正文里是给模型看的**，客户端 `parseSyntheticNotice` 在剥掉 `<subagent>` 外壳后再剥它，把事实汇成 `SubagentNotice.truncated`，由 `SubagentTruncationNotice` 渲染成「内容过长，已截断 · 查看完整内容」的结构化提示——**禁止**让方括号 + 裸 UUID 以正文形态出现在 chat 页面）；**同步 task 结果只取子代理最后一条 assistant 文本**（`extractLatestChildSessionSummary`，不再全量拼接子会话文本/工具输出），并同样以 `<subagent sessionID state>` 包裹（保留 `task_id` resume 提示行），正文另有 20k 字符上限（`delegated-task-display.ts`）。**通知已落库 ⇒ 延后永不丢**，故禁止恢复「定时重试 / 伪造用户请求」类补偿路径；自动唤醒受 `task/task-wake-budget.ts` 上限约束（用户真实交互才重置计数）。
- **待发队列（服务端落库）**：输入框在流式期间按 Enter 排队的消息，**以网关 SQLite `session_composer_queue` 表为唯一真相源**（`session/composer-queue-store.ts` + `routes/session-composer-queue.ts`，按 `user_id` + `session_id` 归属，未拥有会话一律 404）。客户端只在三处与后端交互——`use-composer-queue-backend.ts` 的 `hydrate`（进会话拉全量）/ `enqueue`（**入队即落库**，失败则回滚内存条目并把文本退回输入框）/ `remove`；**消费时机仍是「发送成功后」**才删服务端记录（`run-send-message.ts` 的 `cleanupConsumedQueuedMessage`），因为 flush 会先摘队首再发送、失败还要放回，出队即删会让重试凭空丢消息。localStorage 快照降级为**只读兜底**（仅网关没问成时顶上），不再写入。幂等键复用客户端生成的 `itemId`，天然抵抗入队重试与双标签页。
- **待发队列附件跨端（磁盘型产物副本）**：附件二进制**不入库**，而是入队落库后由客户端**后台补传**到 `/sessions/:id/artifacts`（磁盘型产物，经 `infra/artifact-manager.ts` 的**进程内单例**读写索引 `artifacts-index.json` + 磁盘文件；上传是顺序执行、总量上限 64MiB，任一文件失败即回滚已传副本），成功后用 `PATCH /sessions/:id/composer-queue/:itemId/attachments` 把 `artifactId` 回填条目并顺带清 `requiresAttachmentRebind`。换端水合按**两级**取回附件：本地 IndexedDB → 网关 `GET /sessions/:id/artifacts/:artifactId/content`（下载成功后 best-effort 写回 IndexedDB 缓存）；两级都不可得才标记 `requiresAttachmentRebind` 提示重新选文件。**条目离开队列即回收副本**：`session/composer-queue-artifact-purge.ts` 在 DELETE 单条 / 清空路由里联动删除磁盘产物（客户端有 5 条消费出口 + 移出 / 恢复 / 清空共 8 个调用点，逐点删除必漏，故下沉到服务端）；「上传完成但条目已消失」的孤儿窗口由客户端在 PATCH 404 时回收。上传路径走 `@openAwork/web-client` 的 `createArtifactsClient`（`uploadToSession` / `downloadFromSession` / `removeFromSession`），严禁在 apps 内直连。上传侧的硬约束：**单文件 24MiB**（服务端该路由 `bodyLimit` 40MiB，而 body 里是 base64，膨胀 4/3 后超限必然 413，故客户端提前跳过而非白传一次）、单条总量 64MiB；上传 / 下载**超时单独放宽到 120s**（`fetchWithTimeout` 默认 20s 是按读 JSON 接口定的，大附件必然超时并被归一成「网络异常」，排查方向会被带偏）；同一条目**按 `itemId` 串行化上传**——入队补传与水合补齐会撞车，双份副本互相覆盖后再也没人引用先完成的那份。服务端以**实际落盘字节**写 `sizeBytes`，不采信客户端上报值（跨端恢复要用它校验下载结果）。回收侧用 `ArtifactManager.removeMany` **一次落盘**（`remove` 逐条会把整个索引重写 N 遍，清空队列 / 删除会话时退化成 O(n²) 写放大），且回收**必须吞掉自己的失败**：它的调用点都在「条目已删」之后，此处抛错会让响应变 500，客户端据此把条目放回本地 → 与服务端状态分叉。
- **登录账号可变（自助改账号 + 改密）**：`users.email` 是历史列名，语义已放宽为「邮箱或用户名」——`POST /auth/change-account`（需当前密码，成功后作废旧 refresh token 并补发令牌对）与 `POST /auth/change-password` 写的是 `users` 表的同一行。三条随之而来的不变量：① 登录 / 注册 / 唯一性查询一律 `lower(email) = ?` 并统一 `trim + lowercase`（否则 `Admin` 与 `admin` 会变成两个账号，登录也会因大小写对不上而查不到）；② **主管理账号判定必须按 user id**（`isPrimaryAdminUser`），不得再写 `email === ADMIN_EMAIL` —— 改账号后按邮箱判定的入口会全部失效（配对二维码 403、`/pairing/login` 404、消息上限 403、SSH 主机凭据被拒、桌面端 admin「不存在」）；③ `seedDefaultAdmin` **只在 users 表为空时播种**，按 `ADMIN_EMAIL` 判存在性会在用户改账号后每次重启复活一个默认弱口令账号。`ADMIN_EMAIL` 现在只是「首次播种用的账号」与桌面端解析的首选匹配，真实身份一律按 id。
- **权限档位的「缺档兜底」必须继承候选，不能回退 fullCommand（「同一条指令反复申请」的根因）**：审批作用域被**提取两次**——网关 `tools/bash-arity.ts` 的 `buildBashApprovalPatterns` 产 `always` 候选，前端 `packages/shared-ui/src/permissions/PermissionPrompt.tsx` 的 `categorizeAlwaysPatterns` 归成「仅本次/同子命令/同类指令」三档。**两条硬约束**：① 缺档时 `base` 必须**继承最近的可用候选**（`uniqueAlways.at(-1) ?? partialPattern`），绝不能回退 `scope`——回退会让「同类指令」在候选不足 2 个时静默退化成「仅这一条字面串」，而 UI 默认选中的正是最宽档，于是用户点「永久允许」保存下来的是 `ls -la` / `cat package.json` / `src/a.ts` 这种精确串，下次换参数或换文件又问一遍（`ls`/`cat x`/`which x`/`pwd` 只产 1 个候选，edit/write/patch 的 `always` 只有 `*`，全部命中）。② 默认选中取「最宽**有效**档」（`pattern !== scope` 的最后一档，`resolveWidestEffectiveLevelIndex`），弹窗内初始高亮与 `resolveAlwaysScopeSelection` 共用同一函数，避免两处口径分叉。**前端 fallback 的适用范围必须与网关 `containsDynamicShellEvaluation` 一致**：含 `$()`/反引号或换行的命令**一律不自造候选**——`wildcardMatch` 带 `s` 标记，`cd *` 会跨行匹配 `cd x\nrm -rf ~`，前端自造并作为 `alwaysOverride` 提交等于绕开网关的严格策略把它持久化成永久规则。`tokenizeCommand` 必须把控制符（`|`/`&&`/`;`/`>`…）切成独立 token（与前端 `tokenizeShellCommand` 同口径）：只按空白切会产 `cd /a&&bun run *` 这种跨控制符的无效模式，还会让 `cat foo>out` 被 `parseReadOnlyGitBashCatCommand` 误判成只读 `cat` 而免审批。**授权对账按工作区归属**：`permission_grants.workspace_root` 记录产生授权的根，`reconcilePermissionGrants` 只删**同一工作区**的行、`workspace_root = ''` 的历史行一律跳过——拿一个工作区的 rules 去删 user 级 grant，等于「保存一次设置就把别的工作区的永久授权清空」。设置页 `/settings/permission-rules` 的 `workspaceRoot` 必须**精确命中** `WORKSPACE_ROOTS`，否则写入方与读取方各以为自己用的是同一个根——**但两侧的失败策略不对称**：`PUT` 不命中直接 400（写错代价大，绝不静默写到别处），`GET` 不命中则**回退默认根并在响应里带 `workspaceRootFallback: true`**（读错只是看到默认根的规则，而报 400 会让规则面板整页空掉，用户会以为规则丢了）。**三档结构恒定，缺档用 `unavailable` 表达而不是删档**：`categorizeAlwaysPatterns` **永远返回三档**，没有候选的档带 `unavailable: true` 且 `pattern` 按契约填 `scope`。完整弹窗（`PermissionPrompt`）把不可用档渲染成置灰卡片 + `describeScopeLevelsUnavailable` 的原因文案（命令替换 / 多行 / 无可放宽范围三种不可混用）——删档会变成「选项莫名消失了」，去重成三张相同卡片又会被判成「提取算法坏了」，这两种都已被用户当作缺陷报过。**不可用档不得进入任何紧凑列表**：通知中心、内联快捷条、右栏审批区一律消费 `resolveAlwaysScopeSelection` 的 `availableLevels`（或 `selectAvailableScopeLevels`），因为它们渲染的就是可点按钮，且选中判定普遍带 `selectedScopePattern === level.pattern` 这条兜底——不可用档的 pattern 等于 `scope`，会与「仅本次指令」同时高亮，点下去提交的 pattern 也与它一模一样（静默降级成单命令授权）。紧凑列表的隐藏阈值因此是**可用档数量 ≤ 1**（`renderCompactScopeSelector` / 右栏审批区），不是 `levels.length`。**多语句命令一律不产出 `always` 候选**（`bash-arity.ts` 的 `containsDynamicShellEvaluation` 用 `splitShellStatements` 判段数）：审批模式是**单条语句**的前缀（`cd *`），而 `wildcardMatch` 的 `*` 带 `s` 标记会跨语句命中——实测 `wildcardMatch('cd /tmp && rm -rf ~', 'cd *')` 为 `true`，旧实现只取「第一个控制符之前」推导前缀，于是批准一次 `cd *` 就等于批准任意 `cd x && <任意命令>`。`splitShellStatements` 的三个易错边界：`2>&1` / `<&`（`&` 前紧邻 `>`/`<`）与 `&>file`（`&` 后紧邻 `>`）是**重定向不是语句边界**，重定向本身（`>`/`>>`/`<`/`<<`）也不产生新语句。**命令替换的判据必须保持「引号无关」的粗判**（`containsCommandSubstitution` = `includes('$(')` / 反引号），**不要**为了放过 `awk '{print $(NF-1)}'` 而改成引号感知：外层单引号保护不了内层 shell，实测 `bash -c "echo $(id -u)"` 输出 `1000`（`sh -c` / `eval` / `xargs` / `find -exec` 变体无穷，静态挑出「会被二次求值」的字符串必然漏判），漏判的代价是权限层放过而执行层/内层真执行——多要一次人工审批不会放宽权限，反过来才会。`await bash-arity.ts` 的 `containsCommandSubstitution` 与 `shared-ui` 的 `containsCommandSubstitution` 是**两份必须同步的副本**（shared-ui 不依赖网关包）；前端 `deriveBashLikeAlwaysPatterns` 的自造候选判据（`containsShellStatementSeparator`）同样必须与网关 `splitShellStatements` 同口径，否则前端会凭 scope 自造 `cd *` 并作为 `alwaysOverride` 提交，等于绕开网关策略把它持久化。
- **.evidence/**：fastify、ioredis、postgres 的只读参考源码，禁止编辑。
- **待发队列的跨端互斥（消费租约）**：队列落在服务端，而「判断空闲 → 发送」发生在客户端，因此同一会话被多端（桌面端 ↔ Web）或同机多标签页打开时，各端会各自把同一条待发消息发一遍。互斥由**数据库层的原子 claim** 保证：`session_composer_queue` 的 `claimed_by` / `claimed_until` 两列 + `POST/DELETE .../:itemId/claim`，单条 UPDATE 的 WHERE 同时判定「未被他人持有」与「自己的持有可续期」，不依赖事务隔离级别。客户端身份是**每标签页一个**的 `clientId`（sessionStorage，`composer-queue-client-id.ts`）——共用 id 会让同机双标签页互认为「自己人」而双双放行。`claim` 是**三态**，调用方必须区分：`true` 拿到权可发；`false` 另一端正在处理，跳过并**丢弃本地副本**（切勿就此重新水合，那会拉回同一条仍在该会话队列里的条目 → 再次 claim 失败 → 再次水合，形成死循环）；抛错 = 没问成，必须**保留**本地条目并退避重试（`QUEUE_CLAIM_RETRY_MS`），移除会让消息静默消失、硬发则可能重复。flush 流程中**不得预先摘队首**，摘除必须在 claim 成功之后。发送失败要 `releaseClaim` 交还租约，否则该条目要等租约（默认 60s）过期才能被接手。**已知边界**：`SESSION_ALREADY_RUNNING` 的兜底回流会先删条目（此刻副本随删除被回收）再幂等重建，重建条目在**另一台设备**上会退化为「需重新选择附件」（本端不受影响，本地 Blob 仍在）——这是「宁可能力降级、不留磁盘泄漏」的取舍；发送路径目前仍是「把附件重新上传一份新副本」，复用队列副本而跳过重传是后续优化方向。
- **待发队列的网关侧自动续跑（无人值守消费）**：客户端的 flush effect 只在「该会话被打开且空闲」时消费队列，用户切走别处 / 关掉页面后原会话跑完没有任何驱动源。现在由网关补上：`routes/stream.ts` 的回合收尾（`finally` 里的 `clearReservation()` **之后**，顺序不可颠倒——drain 用同一张 in-flight 注册表自判「是否仍在跑」）调用 `session/composer-queue-auto-run.ts` 的 `scheduleComposerQueueAutoRun`，fire-and-forget、事件驱动，**不建定时器也不轮询**（队列条目只由用户入队产生，服务端不自己造条目，因此没有无限自激的土壤）。消费顺序：判 pending 交互 → 判 in-flight → 读队首 → 可消费性判定 → claim → 扣预算 → 出队 → `runSessionInBackground` 起轮（`clientRequestId = itemId`，网关未受理则用原 id + 原 `enqueuedAt` 幂等回填，FIFO 位置不变）。四条硬约束：① **只消费队首**，队首不可自动消费就整队停住，不越过它去发后面的（顺序不能乱）；② **先出队再起轮，不持租约跑完整轮**——租约上限只有 5 分钟而一整轮 agent 回合经常更久，持租约会让另一端的客户端在过期后抢到条目重发；③ **出队时不得回收附件副本**（走 `removeComposerQueueItem` 而不是路由层的 `purgeComposerQueueAttachments`）：客户端发送是「重新上传一份新副本再引用」，服务端自动轮没有这一步、直接引用队列里的 `artifactId`，回收会让模型读图 404——副本在此从「队列临时文件」转为「消息资产」；④ **带非图片附件（`file` / `audio` / `video`）或 `requiresAttachmentRebind` 的条目不自动发**：服务端没有把这些类型重建成模型输入的等价装配，硬发就是静默丢附件，保留给用户切回来手动发。会话处于等待审批 / 等待回答时同样停住并保留队列——这正好是「ask 档撞审批就停在 paused、用户批准后继续」的预期语义。连续自动轮上限 `MAX_CONSECUTIVE_QUEUE_AUTO_RUNS`（20），用户真实交互（`isGatewayInternalRequestKey === false` 的那条路径，与唤醒预算共用同一判定）即重置；总开关 `OPENAWORK_DISABLE_COMPOSER_QUEUE_AUTO_RUN=1`。队首**不可自动消费**（非图片附件 / `requiresAttachmentRebind` / 图片缺 `artifactId`）时不再静默停住：投递一条 `kind='actionable'`、`event_type='composer_queue_blocked'`、`dedupeKey=composer_queue_blocked:<sessionId>` 的铃铛提醒（每会话一条，重复触发只刷新同一条未读项），正文带「队列第 N 条（共 M 条）」与**按原因区分**的指引——`unsupported-attachment`（非图片类型）、`attachment-missing-copy`（是图片但跨端副本已失效）、`attachment-rebind`（需重新选择文件）三种文案不可混用，把「副本丢了」说成「不支持文件类型」会让用户去找一个不存在的问题。收口有三条路径：出队成功 / 队列转空时 drain 内自带一次 sync、用户在页面上移出或清空条目或回填附件时由 `session-composer-queue` 路由调 `syncComposerQueueBlockedNotification`、以及 24h TTL。**`pending` 交互 / in-flight / 预算耗尽这三种「没发但不阻塞」的情形不得投递该提醒**——等待审批本身已有 `permission_asked` 在亮红点，再叠一条只会让铃铛变得不可信。

- **待发队列的「立刻发送」（steering，工具调用边界插入）**：队列默认语义是 `queued`（本轮跑完才发）；用户点队列面板上的 ↑ 会把条目改成 `steering`（`session_composer_queue.delivery_mode`），由**网关**在当前回合的**下一个工具调用边界**把它写成一条 user 消息（`session/composer-queue-steering.ts` + `stream.ts` 的 `applyComposerQueueSteeringInsertion`）。插入点唯一且不可挪动：必须在 `executeToolCalls` **之后**（本轮 `tool_result` 已全部落库）、下一轮 `runModelRound` 读取历史**之前**——早了历史里会出现 `assistant(tool_use)` 后面直接跟 user 而没有 tool_result，上游（Anthropic / OpenAI）必然拒绝；晚了就退化成排队。`runModelRound` 每轮都从 `message_v2` 重读历史，因此只要落库就够了，不需要打断、也不需要额外起一轮。五条硬约束：① **一次边界只插一条**（`takeComposerQueueSteeringMessage` 只取最早一条）：连续多条会产生「连续 N 条 user 消息」，逐条插入才始终是合法交替；② **不可插入就降级为 `queued`**——网关只能把「图片 + 已有跨端副本」重建成模型输入，其余附件（file/audio/video、副本缺失、`requiresAttachmentRebind`）若留在 `steering` 上会永远发不出去（回合内插入点跳过它，auto-run 又轮不到非队首条目）；③ **暂停（等待审批 / 回答）时不插**（`hasPendingSessionInteraction`）：此刻历史里挂着未回填的 tool_result，条目保留 `steering` 等续跑后的边界；配套 UI 必须把面板上的 ↑ 置为 `aria-disabled` 并给出原因（`steerDisabledHint`）——「点了没反应」会被当成按钮坏了；④ **steering 优先于 FIFO 位置**：`takeComposerQueueAutoRun` 与 `syncComposerQueueBlockedNotification` 都先挑 `deliveryMode === 'steering'` 的条目（会话空闲时没有「下一个边界」，由 auto-run 直接起一轮）；⑤ **落库以 `itemId` 作 `clientRequestId`**（`persistStreamUserMessage` 幂等，重放不产生第二条），成功后广播 `user_message`（`StreamUserMessageChunk`）：客户端把它渲染成普通用户气泡（按 `messageId` 去重），并经 `composer-queue-events` 的 `onQueuedMessageSteeringApplied` 把本地条目摘掉——**不摘的话面板会一直显示一条「永远不会发出」的待发行，只有刷新（服务端已出队，水合后自然为空）才消失**。**这个事件必须由每一条流消费路径各自处理**：team 走 `conversation-runtime/stream/use-conversation-stream.ts` 的 `user_message` 分支；chat 端**不共用**那个 hook，而是 `run-send-message.ts` 与 `run-session-attach-effect.ts` 两处 `onEvent`，两者都调用 `conversation/render/apply-stream-user-message.ts` 的 `applyStreamUserMessage`（落库 + 摘队列 + 幂等）。漏掉 chat 任一处就是上面那条「刷新才消失」的现场缺陷；另外 `shouldShowRunEventInTranscript` 必须排除 `user_message`，否则它会作为**助手事件卡**再渲染一条。**入口必须由宿主显式开启**：`UnifiedComposerFeatures.queuedMessageSteering`（chat 端 `true`；team 端暂为 `false`——它虽然复用同一个 `useConversationStream.handleEvent`，但 team 的 snapshot / 分组渲染路径没有针对「运行中被插入一条 user 消息」验证过，开启即会多出按钮而未经覆盖），未开启时面板只保留排队语义。总开关 `OPENAWORK_DISABLE_COMPOSER_QUEUE_STEERING=1`。
- **输入历史（服务端落库）**：输入框上下键调出的历史原先只活在浏览器 Zustand 内存（无 persist，刷新即丢），现以网关 `session_composer_input_history` 表为唯一真相源（`session/composer-input-history-store.ts` + `routes/session-composer-input-history.ts`）。按 `session_id` + `user_id` 归属，**每会话固定只保留最新 50 条**（写入后在同一事务内裁剪，自增 id 兼作顺序与裁剪依据）；相邻重复不重复插入，非相邻重复保留。`GET/POST /sessions/:id/composer-input-history` 分别水合与追加，POST 支持批量（新会话建立后把 pending 期间的输入一次迁入）并返回落库后的全量，客户端直接覆盖本地缓存，避免两端各写一份裁剪逻辑。客户端 `use-composer-input-history` 保留内存缓存做即时上下键体验：进入会话时水合、发送成功 / 入队时乐观写入后台落库，晚到的水合响应按请求代号丢弃；网关不可达时降级为本地记录，**不阻塞发送**。草稿不入库；会话删除经 FK CASCADE + `session-delete-recovery-statements.ts` 清理。**客户端内存缓存必须按 scope 总数淘汰**：`MAX_COMPOSER_INPUT_HISTORY_ENTRIES`（50）只约束单个会话，管不住「访问过的会话越来越多」——每进一个新会话就多一个键，而唯一删键的路径是 pending 迁移，因此实测（合成数据）500 个会话能留下 500 个键 / 25000 条记录常驻。现在 `stores/chat/composer-input-history.ts` 用 `MAX_COMPOSER_INPUT_HISTORY_SCOPES`（20）按 LRU 淘汰：枚举顺序即 recency（对象的字符串键按插入顺序枚举，所以「先删再插」把该 scope 移到末尾，淘汰从头部取），`recordEntry` / `replaceEntries` / `moveEntries` 三条写路径共用 `withScopeRecency`。**`moveEntries` 必须先写 target 再删 source**——反过来时淘汰可能先把 target 剔掉，迁移白做。淘汰只损失「本次浏览期间的内存缓存」（下次进入重新水合，网关是唯一真相源），不丢数据；`replaceEntries` 在内容完全相同时仍整体早退（既有测试要求 `historyByScope` 引用稳定，避免历史浏览的 effect 空转），因此**内容不变时不会刷新 recency**，这是有意的取舍。
- **消息轮次身份与快照对账（「提交回答后正文错位 / 消失」的根因）**：网关按**轮**持久化助手消息——带 `tool_use` 的中间轮 `clientRequestId` 是 `<req>:assistant:<n>`（`stream-model-round.ts` 的 `createIntermediateAssistantRequestId`），终轮沿用 base `<req>`，工具结果另存 `role='tool'` 行（客户端 `normalizeChatMessages` 跳过该 role，结果已并入 assistant 的 parts）。三条必须同时成立的不变量：① **分片身份分两类**——`text` / `reasoning` 的 id 是 `${messageId}:text`（多段时 `${messageId}:text:<n>`）/ `${messageId}:reasoning:<n>`（`partsFromOrderedAssistantContent`、`appendStreamingTextDelta`），**天然绑定消息 id**，而本地消息 id 与快照消息 id 必然不同 → 这两类分片永远无法按 id 对齐；`tool` 的 id 两侧同源，都是上游 `toolCallId`（实时 `upsertStreamingToolSegment`、快照 `partsFromOrderedAssistantContent` / `partsFromAssistantTrace`），按 id 即可对齐——**web 侧没有任何代码产出或消费 `prt_*` 形态的 part id，不要为「快照可能是 `prt_*`」加防御层**。按 id 合并时前者会以两份分片并存，合并结果是 `[reasoning快照, text快照, reasoning本地, tool]`——思考被拆两段、正文被夹在中间，且**不会自愈**（下一拍快照的 part id 已全在本地集合中，走「同 id 集合」分支时仍原样保留无对应项的本地分片），只能等整个消息列表被重建（attach / 切会话）才恢复，表现为「错位几秒后自己好了」。收口在 `trace-codec.ts` 的 `dropSupersededLocalTextParts`：只丢 id 以 `${本地消息id}:` 开头、且快照**已带同类分片**的 `text` / `reasoning`，并且调用方只在快照已落定（`status !== 'streaming'`）时传 `localMessageId`——流式期间快照只是更早的一拍，丢弃会抹掉用户刚看到的内容。② **请求 id 判定方向不可对称**：`request-id.ts` 的 `canAdoptSnapshotRound` 只允许「本地 base → 快照中间轮派生」这一个方向；反方向（本地派生 vs 快照 base）是已落库中间轮 vs 终轮，绝不折叠。**它只用于两处**：`snapshot-reconciliation.ts` 里「这个候选能否参与配对」与「未匹配的本地消息该不该无条件追加到末尾」——直接比 `clientRequestId !==` 会把同一请求的中间轮误判成不同请求，前者导致本地副本永远对不上快照（错位 / 消失），后者把正文搬到别的轮次之后。**`message-equivalence.ts` 里的等价 / 去重判据（`areStronglyIdenticalMessages`、`compareSnapshotMessages`、`areLogicalMessageDuplicates`、`areSameAssistantMessageContent`、`areLikelySameNearbyUserMessage`、`SnapshotDuplicateIndex`）必须保持「两侧都有 id 且不等即判不同」的保守方向，不得改成 `canAdoptSnapshotRound`**：那些函数的作用是「折叠」，放宽等于允许把终轮吞进中间轮。③ **「提问暂停」是轮次边界，「审批暂停」不是**——两者不可对称处理。`onQuestionAsked` 必须当场把当前累积轮落成历史消息并推进 `currentRoundIndex`（`closeCurrentStreamingRoundIntoMessage` 返回实际提交的轮次号，无内容可提交时返回 `null` 且**不得**推进）。不提交则这一轮只活在实时气泡里（回答走 `questions/reply` → `resumeAnsweredQuestionRequest` → `continueFromApprovedToolResult`，是**网关侧**续跑、不经过客户端；而客户端这条流的 `done` 又在 `pausedForQuestion` 分支直接 return，两头都不会提交），气泡一消失正文与工具卡整段丢失，只能等下一拍快照带回来；不推进则续跑内容与刚提交的那条**同键**，在 `SnapshotDuplicateIndex` 里被 `areStronglyIdenticalMessages`（两侧 `clientRequestId` 相同即视为同一条）当成同一回合并顶掉。**审批暂停恰恰相反**：`onDone` 只在 `pausedForQuestion` 分支提前 return，`tool_permission` 走正常收尾路径（`finalizeStreamMessage`，带 base `clientRequestId`）提交，且审批后的续跑由网关在**同一 request** 内从 `nextRound` 起（`stream-runtime.ts` 的 `deriveResumeRound`）——若在 `onPermissionAsked` 里也提交，一轮会被拆成两条、轮次号还会多推进一次。仍然**不能**改调 `resetStreamState()`——它会抹掉 `recoveredStreamSnapshot` / 助手消息 id，回答后重启的输出接不回来（「提问一弹出就断流」）。④ **「按轮」的数据不能用「按请求」的容器兜底**：`use-chat-render-data.ts` 的实时气泡在有序 parts 为空时会退回 legacy 扁平 trace（`buildLegacyStreamingTracePayload`），而它的 `toolCallCards` 来自 `rightPanelState` —— 那是**整个请求**累积的工具（`startChatRightPanelRun` 只在请求开始时清空，轮次边界不清）。流式期间 `parts` 为空的窗口只有一处：轮次边界刚提交、下一轮首个 delta 未到（`commitStreamingRound` 已清空 segments 与 thinking buffer），此时把 `toolCallCards` 拼进 trace，`partsFromAssistantTrace` 会按 `reasoning → text → tool` 重建出「空正文 + 上一轮全部工具卡」，于是上一轮的待办 / 工具卡片在**新气泡的位置**重新渲染一遍（「整块卡片换到了别处」）。因此流式期间一律 `toolCallCards: []`，只有恢复快照路径（非流式，`streamingSegments` 尚未被 `ensureAttachStateInitialized` 填充）才用它兜底；`toolCallCount` 元信息同口径。同类陷阱：新增任何在实时气泡上渲染的「按轮」数据时，先确认它的容器作用域是轮还是请求。⑤ **`clientRequestId` 是「请求」级身份，不是「轮」级身份——空壳气泡不得顶掉已定稿消息**：终轮的 `clientRequestId` 就是 base 请求 id `<req>`，与实时气泡的 `activeStreamClientRequestId` **完全相同**。而 `done` 早于网关 `finalizeAssistant` 落库（见 `final-round-confirmation.ts`），收尾瞬间会话状态仍是 `running`，attach 准入因此通过并**重新附着**，`streaming` 又被置为 true——于是 `chat-render-merge.ts` 的 `matchesRequestId`（旧实现只比这一项）会把一个**内容为空**的实时气泡当作终轮的同一条消息替换上去：`[ '做一下', '先看一眼现状。', '' ]`。数据层完好，所以切换会话 / 刷新（重建列表、不再有 overlay）立刻恢复——现场就是「跑过工具的一轮结束后，最后一条回复不见了，**只有盯着看跑到完成**才出现」。两条不变量收口在 `mergeStreamingEntryIntoHistoricalEntries`：空壳气泡只在「历史那条本身仍未定稿（`status === 'streaming'`）」时才允许替换；且**本请求已有定稿消息（终轮 `req` 或任一中间轮 `req:assistant:<n>`）时，空壳气泡整体不渲染**（它的正当用途只有「首个 token 未到」的占位）。回归见 `components/chat/message/streaming-overlay-keeps-final-reply.test.ts` 与 `streaming-overlay-status-matrix.test.ts`。**`error` / `cancelled` 终态不得被 overlay 覆盖**：它们同样带 base 请求 id，但语义是「这次尝试失败了 / 被停止了」的历史事实，不是某一轮的未定稿副本。若按请求 id 认亲替换，用户就再也看不到那条错误（实测形态 `[ '做一下', '重试后的正文' ]`——错误消息整个消失），而失败原因恰恰最需要留痕。因此 `matchesRequestId` 显式排除这两种 status；只有 `streaming`（占位，替换幂等）与 `completed`（同一轮重放）可被认亲替换。**精确 id 命中（`matchesMessageId`）不受此限**——那是同一条消息的占位替换，与轮次身份无关。**跑 `apps/web` 的测试必须走包脚本**（`bun run --filter @openAwork/web test`，它带 `cross-env NODE_ENV=test`）：直接 `bunx vitest run` 会以 `NODE_ENV=production` 加载 `react.production.js`，而 **React 的生产构建不导出 `act`**，所有 jsdom hook / 组件测试都会以 `TypeError: React.act is not a function` 失败——那是调用方式问题，不是测试基建坏了，别据此下结论。
- **扁平 trace 重建的分片顺序：正文必须排在工具之后（「收尾轮总结与工具卡上下颠倒」的根因）**：`partsFromAssistantTrace`（`packages/shared/src/assistant-trace.ts`）是**兜底**路径——它拿到的 `AssistantTracePayload` 只有拼接后的 `text` 单串与 `toolCalls` 数组，**没有逐分片位置信息**。旧实现固定按 `reasoning → text → toolCalls` 压平，于是一轮里「先跑工具、最后写总结」（`tool_use → tool_use → text`，即每一轮带工具的**收尾轮**）时，总结被排到工具卡**上面**，整块颠倒。现在改为：**`trace.text` 非空时把 text 分片放在工具之后**，为空时不产出 text 分片（`tool → text` 是「先执行、后总结」唯一可能的相对顺序）。**为什么其它消息不受影响**：只跑工具的中间轮 `text` 为空、只有正文的轮次没有工具，都不构成「正文 + 工具」共存；只有收尾轮会同时具备两者。**想拿到真实交错顺序（text → tool → text）必须走分片有序的路径**——快照侧 `partsFromOrderedAssistantContent`（按网关持久化的 wire 顺序）、实时侧 `streamingSegments`（`appendStreamingTextDelta` / `upsertStreamingToolSegment` 都只追加到末尾），本函数**不得**被当作顺序来源使用。回归：`packages/shared/src/assistant-trace.test.ts`。**同一个顺序还必须在 UI 渲染层成立，且只有两处**：`ChatPageSections.tsx` 的 `AssistantPartsContent`（parts 有序，按 wire 顺序渲染，无需重排）与 `AssistantTraceContent`（扁平 trace，**必须把正文块放在工具卡之后**）。后者曾把 `payload.text` 排在 `groupConsecutiveTools(payload.toolCalls)` 之前，于是同一条消息「运行中正确（走 parts）、刷新后颠倒（走 trace）」——两条路径的渲染顺序一旦分叉，用户看到的就是「刷新把总结挪到工具卡上面」。**改动其一时必须同步另一处**，并以「工具卡索引 < 正文索引」的 DOM 顺序断言锁住（回归：`ChatPageSections.test.tsx` 的「trace 路径把正文排在工具卡之后」）。
- **快照对账不得丢弃「本地已流出、快照还没有」的工具分片（「结论正文被并到上一条消息里」的根因）**：网关那几拍快照可能只落库了正文那一段（工具还在跑、结果尚未回填），它与本地实时分片**没有任何 part id 交集**。此时只要判定「以快照为准」，本地正在跑的工具分片就被整块抹掉 —— 历史消息只剩正文，而实时气泡（overlay）仍握着工具卡，两侧再也匹配不上（`chat-render-merge` 的强匹配依赖 `toolCallId` 交集），同一条消息被拆成「正文一条 + 思考/工具一条」。现场表现就是**结论正文被并到了上一条消息里、思考与工具卡留在后面**，而刷新（不再有 overlay、网关 orderedParts 完整）后恢复正常。两处收口，缺一不可：① `trace-codec.ts` 的 `reconcilePartsById` 在**本地有 `tool` 分片、快照一个 `tool` 都没有、且两侧正文可对齐**（相等 / 互为前缀 / 一侧为空）时，直接返回本地分片（本地顺序即 wire 到达顺序，这一拍它更完整）；两侧都带工具时属于正常合并，不在此列。② `snapshot-reconciliation.ts` 的候选匹配分支里，`mergedParts` **不能**再以 `matchedByParts` 为前置条件 —— 走到那里已经确认是「同一条消息」（part 重叠 / 同一用户请求 / 相邻用户消息 / 正文等价任一），只要两侧都带 parts 就必须交给 `reconcilePartsById`，否则早期快照会整条顶掉本地副本。回归：`trace-codec.test.ts` 的「早期快照不得抹掉工具卡」与 `snapshot-reconciliation.test.ts` 的「早期快照只带正文时不得丢本地工具分片」。**副作用已核对**：合并后 `content` 变为 parts 的 trace 序列化（`contentFromParts`），那是既有不变量（`content === contentFromParts(parts)`）；断言正文的测试必须用 `readAssistantTracePayload` 取文本，不要直接比 `content`。
- **构造上游历史的两条路径必须同口径：`assistant(tool_calls)` 之后才允许出现总结正文**：网关有两条把持久化消息投影成「模型输入」的路径——主路径 `message-to-model-messages.ts` 的 `toModelMessages`（正常回合）与旁路 `session/session-message-store.ts` 的 `buildNormalizedConversationFromHistory`（供 `session-compaction.ts` 生成压缩摘要）。两者原先都**先 push 一条 `assistant(content=全部 text, toolCalls)`、再 push 工具结果**，于是同一轮「先工具、后总结」（`parts` / `content` 顺序为 `text? → tool… → text?`）被压成「总结与 tool_calls 同级、排在 tool 结果之前」——模型据此会认为「总结时工具还没跑完」，进而重复调工具 / 重复总结。收口方式一致：按 wire 顺序找到**最后一个有效工具条目**（`toModelMessages` 用 `findLastToolPartIndex`，要求 `tool.length > 0`；V1 侧用最后一个 `tool_call` / `tool_result` 的 content 下标），把它**之前**的正文并进带 `toolCalls` 的那条 assistant（模型「边说边调工具」的合法形态），把它**之后**的正文单独落成一条 assistant，排在全部工具结果之后。三条不可动：① 尾部正文为空（含纯空白）时**不得**额外产出空 assistant；② 只有正文的轮次不切分；③ 只有工具的轮次不产出尾部空条。**改动其一时必须同步另一处**，回归：`__tests__/message/assistant-text-after-tool-order.test.ts` 与 `__tests__/session/assistant-text-after-tool-order.test.ts`（两组用例的期望序列逐字对应）。
- **文件 diff 全文只在传输预算内落库，且 `modified_files_summary` 不携带全文**：`fileDiffs[].before` / `after` 是**整个文件的全文**，一次 `workspace_reconcile` 能带 401 个文件、单条 part 到 15 MB（实测库里 `fileDiffs` 合计 **900 MiB**、`modified_files_summary` 合计 **232 MiB**，是 14 GB 库里除过程日志外最大的一块）。但全文**永远传不到客户端**——`/recovery` 出口的 `slimMessagesForRecovery`（`routes/session-route-helpers.ts`）把 `fileDiffs` 的 `before`/`after` 裁到 `SLIM_DIFF_TEXT_MAX_CHARS`（3000）、且只发前 5 条（`SLIM_DIFFS_MAX_ENTRIES`），而 `part_v2` 是它唯一数据源。超出部分是**只进不出**的死重量：它同时被 `rawContent`（对象）与 `content`（`JSON.stringify` 后的 UTF-16 字符串，含中文时每字符 2 字节）各背一份，而 `ModifiedFilesSummaryCard` 只渲染文件名 / 状态 / `+N / -N`（最多 6 条），一个字节都不读。因此**两处入口收口**：① `tools/modified-files-summary.ts` 的 `traceFileDiffs` 按 `SLIM_DIFF_TEXT_MAX_CHARS` 裁 `before`/`after` 后再落库（`tool_result.fileDiffs` 与 `turnFileDiffs` 共用这一批对象）；② `buildModifiedFilesSummaryContent` 的 `files` **只保留元数据**（`before`/`after` 置空字符串），因为它是变更清单不是 diff 数据源——消费方只有卡片（只读 `file`/`status`/`additions`/`deletions`）、`affected-changes.ts`（只读 `file`/`clientRequestId`）、模型侧（只读 `title`+`summary`）。**`buildModifiedFilesSummaryContent` 必须逐项浅拷贝**：`mergeFileDiffs` 把同一批对象同时放进 `turnFileDiffs` 与 `tool_result.fileDiffs`，就地置空会把工具卡的 diff 一起清掉。完整内容另有通道：`GET /sessions/:id/file-changes?includeText=true` 从 `session_file_diffs` + `file-backups/` 备份读取（备份在工具执行时的 `beforeWriteBackup` 就已创建，早于 `traceFileDiffs`，裁剪不丢数据）。两个预算常量都在 `packages/shared/src/tool-output-truncation.ts`，**改一个必须同时确认入口与出口两侧**，否则会出现「库里存了 15MB、出口只发 3KB」的错配。实测效果：单条 15.31 MiB → 2.69 MiB（5.7×），其中 summary 部分 15.31 MiB → 0.20 MiB（76×）。回归：`services/agent-gateway/src/__tests__/tools/modified-files-summary.test.ts`。
- **跨会话视图缓存必须按「字符体量」而不是「消息条数」限流**（`apps/web/src/pages/chat-page/conversation/snapshot/use-session-view-cache.ts`）：`ChatPage` 切会话时**不 unmount**（同一条路由只换 params），所以这份缓存会持续持有最近 N 个会话的完整消息数组（含工具输出全文）。原有的两条预算——`MAX_CACHE_SIZE`（4 个会话）与 `MAX_CACHED_MESSAGE_COUNT`（4000 条）——**条数相同、体量可以差两个数量级**：一条消息带上整文件快照就能占几十 MB（实测单条曾占 22 MiB 对象 + 25 MiB UTF-16 字符串），于是「3 条很重的会话」照样能撑爆内存而不触发任何淘汰。现在补第三条判据 `MAX_CACHED_CONTENT_CHARS`（8M 字符，UTF-16 下约 16 MiB），取 `message.content.length` 作代理——`content` 是这条消息的 trace 序列化（正文 + 每个工具 output 全在里面），是「这条消息有多重」最廉价且单调的信号；真去序列化整个对象来量字节会把切会话变成一次全量遍历。该值在 `save` 时算一次存进 `entry.contentChars`，**不要在 `exceedsCacheBudget` 里重算**——那个函数在淘汰循环里每轮都要跑。三条判据任一超限都淘汰最旧条目，且**保留至少 1 条**（刚存进来的当前会话不能被自己挤掉，即使它单独就超预算）。淘汰的代价只是「切回时重新拉一次 recovery」（缓存是纯优化，recovery 自己也有 10 轮窗口），所以宁可淘汰得早一点。回归：`use-session-view-cache.test.tsx` 的「字符体量超预算时淘汰最旧条目」「单个会话自身超预算时仍保留」。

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

三条约束：① 只删 `state_status` 非 `running`/`paused` 的已终结会话的历史 scope；② `client_request_id IS NULL` 一律不动；③ **`DELETE` 不缩小文件** —— 释放的页进 `freelist`（实测删完后有 5.7GB 可回收），要真正回收文件必须停网关跑 `VACUUM`（独占，需要约等于最终库大小的临时空间）。

**Bun 1.4.2 的坑**：`new Database(path, { readonly: false })` 会抛 `SQLITE_MISUSE: bad parameter or other API misuse`。要读写就**不传选项**，只有只读才传 `{ readonly: true }`。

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

## 禁止事项

- 禁止从 monorepo 内的 `dist/` 导入——使用 TypeScript 项目引用解析的 `workspace:*` 依赖
- 禁止编辑 `.evidence/` 下的文件——仅作参考
- 禁止抑制 TS 错误（`as any`、`@ts-ignore`）——lint 视为错误
- 禁止使用纯英文提交描述——commitlint 会拒绝
- 禁止将包加入 `apps/` 的根 ESLint——设计上排除
- 禁止使用 CommonJS（`require`、`module.exports`）——项目为纯 ESM（`"type": "module"`）
- **严禁执行任何 git 回滚指令**，包括但不限于：`git reset --hard`、`git reset --soft`、`git reset --mixed`、`git revert`、`git checkout -- .`、`git restore`、`git clean -fd`——除非用户明确以书面形式授权，否则一律禁止
- **禁止在 `apps/` 或 `packages/`（web-client 除外）中直接调用 `fetch()` 访问网关端点**——所有对 `agent-gateway` 的 HTTP 请求必须通过 `@openAwork/web-client` 的封装客户端发起。新增网关路由时，必须先在 `packages/web-client/src/` 中新建或扩展对应客户端模块，再在消费端调用。唯一例外：第三方外部 API（LLM 厂商、GitHub releases 等）和 `packages/` 内各自子领域客户端（`pairing`、`lsp-client`、`telemetry`）可保留直连。

## 注意事项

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
