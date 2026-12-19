# Orca Agent 间对话机制深度调研

- **日期**: 2026-12-19
- **状态**: 已调研并验证（静态核查 + 定向运行时测试）
- **调研对象**: [stablyai/orca](https://github.com/stablyai/orca)（本地浅克隆于 `temp/orca`，HEAD `58bcefd3`，2026-12-19）
- **配套文档**: [`orca-benchmark.md`](./orca-benchmark.md)（Orca 与 OpenAWork 的对比与借鉴结论）
- **证据范围**: 源码、CLI guide、SQLite schema、29 个定向测试文件（261 个测试实际运行通过）

---

## 0. 一句话结论

Orca 的「Agent 间对话」不是进程内直接调用，而是**持久化邮箱 + CLI 工具面 + 本地 RPC + SQLite 状态机**的消息系统：
每个 Agent（协调者 chat、PTY 终端 worker、结构化 chat worker、Bot、跨机 paired server 上的 Agent）通过 `orca orchestration …` / `orca bot …` CLI，经本机 Unix socket 向 Orca 主进程发 `orchestration.*` RPC；消息落入 SQLite `messages` 表，由 mailbox 路由层决定归属邮箱（`run:<id>` / `dispatch:<id>` / `bot:<name>` / 终端 handle / 组地址），再由通知协调器**唤醒**接收方（终端往 PTY 敲一行 `check` 指针，chat 投一张合并卡片，`check --wait` 直接 resolve 等待者）。所有改变状态的操作都是 **durable mutation**，带调用方指纹 + request id + payload hash 的幂等回执，支持 `--retry-request` 重放。

---

## 1. 架构概览

### 1.1 分层

| 层                 | 目录                                                                                 | 说明                                                                         |
| ------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| 工具面（CLI spec） | `src/cli/specs/orchestration*.ts`                                                    | Agent 可见的命令/flag/help（`notes` 直接进入 `--help`）                      |
| CLI 处理器         | `src/cli/orchestration/**`（44 文件）                                                | 解析 flags、预检、发 RPC、格式化 receipt/next                                |
| 传输               | `src/cli/runtime/connection/transport.ts`                                            | Unix socket / named pipe，逐行 JSON RPC，auth token + 请求 id + keepalive    |
| RPC 方法层         | `src/main/runtime/rpc/methods/orchestration/**`（218 文件）                          | 50 个 `orchestration.*` 方法 + 声明式访问控制                                |
| 领域运行时         | `src/main/runtime/orchestration/**`（838 文件 / 约 94,713 行非测试代码）             | addressing / mailbox / workers / coordinator / crew / dock / federation / db |
| 共享契约           | `src/shared/orchestration/**`（58 文件）、`src/shared/rpc-contract/orchestration/**` | Zod 参数 schema、消息/地址/能力位/线协议                                     |
| Bot 层             | `src/main/bots/**`（含 59 个 `bot-group-*` 文件）                                    | Bot 间请求、Bot Group 群聊室、Bot item                                       |
| 存储               | `src/main/runtime/orchestration/db/**`（285 文件）                                   | SQLite，`SCHEMA_VERSION = 58`                                                |

### 1.2 关键数据流

```text
Agent A (CLI)
  └─ orca orchestration send --to ... --type ... --subject ... --body ...
       │  cli/specs/orchestration*.ts              (命令面)
       │  cli/orchestration/messages/message-send-handler.ts
       │  cli/runtime/connection/transport.ts      (Unix socket / named pipe)
       ▼
Orca main runtime
  rpc/dispatcher.ts  invokeUnary
    → orchestrationRouting.routeRemoteOwned   (远程 worker 转交)
    → runWithMutationReceipt → OrchestrationMutationExecutor.run
        (mutation_receipts: callerFingerprint + requestId + payloadHash)
    → defineOrchestrationMethod: checkOrchestrationAccess (声明式权限)
    → handler: orchestration.send (send-methods.ts)
         ├─ resolveMessageRun / 地址解析 / recipient routing
         ├─ routeBotMail → sendToBot        (bot 间请求 + bot_requests 记录)
         ├─ withPeerMailSend → sendPeerMail (跨机 peer mail)
         ├─ sendGroupMessage                (@all/@idle/@codex/@worktree 扇出)
         └─ sendPointToPointMessage
              ├─ db.insertMessage → SQLite messages 表
              ├─ reconcileLifecycleMessage  (worker_done / heartbeat 结算)
              └─ runtime.notifyMessageArrived(handle, type)
                    ├─ 有匹配 check --wait waiter → resolve waiter
                    ├─ 结构化 chat → structured-mailbox-pointer-delivery (一张卡片, FYI 2s 合并)
                    └─ PTY 终端 → mailbox-pointer-delivery (敲一行 "You have N ... run check")
                                    ▼
Agent B 执行 orca orchestration check
  → orchestration.check → checkRunMailbox / checkWorkerMailbox / checkDirectMailbox
  → takeMailboxDelivery (deliveries 表, FIFO 批 ≤50, consumer_generation 栅栏, 标已读)
  → 返回消息；回复用 orchestration reply --id <msg_id> → answerQuestion → deliverQuestionAnswer
```

---

## 2. 核心组件清单

> 路径均相对于 `temp/orca/`。

| 组件名                 | 文件路径                                                                                                                                                                                             | 职责                                                            | 关键符号                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| CLI 命令规格（工具面） | `src/cli/specs/orchestration.ts`、`orchestration-send-spec.ts`、`orchestration-send-flags.ts`、`orchestration-worker-specs.ts`、`orchestration-gate-specs.ts`                                        | 定义 Agent 可用命令、flag、帮助说明                             | `ORCHESTRATION_COMMAND_SPECS`、`ORCHESTRATION_SEND_COMMAND_SPEC`、`ORCHESTRATION_WORKER_COMMAND_SPECS` |
| CLI 命令处理器         | `src/cli/orchestration/orchestration-handlers.ts`、`messages/message-send-handler.ts`、`messages/message-check-handler.ts`                                                                           | flag 解析、身份/参数预检、调 RPC、输出 receipt/next             | `ORCHESTRATION_HANDLERS`、`ORCHESTRATION_SEND_HANDLER`                                                 |
| CLI 传输层             | `src/cli/runtime/connection/transport.ts`                                                                                                                                                            | 通过 Unix socket / named pipe 发送逐行 JSON RPC                 | `sendRequest`、`findTransport`                                                                         |
| RPC 调度器             | `src/main/runtime/rpc/dispatcher.ts`                                                                                                                                                                 | 接 RPC、兼容路由、远程 owned 路由、mutation receipt 包装        | `invokeUnary`、`runWithMutationReceipt`                                                                |
| 方法访问控制           | `src/main/runtime/rpc/methods/orchestration/access/orchestration-method-access.ts`                                                                                                                   | 每个 `orchestration.*` 方法强制声明 caller/target/rule 并检查   | `defineOrchestrationMethod`、`checkOrchestrationAccess`、`OrchestrationMethodAccess`                   |
| 消息发送主 handler     | `src/main/runtime/rpc/methods/orchestration/messaging/send-methods.ts`                                                                                                                               | `orchestration.send`：身份、路由、bot/peer/group/点对点分支     | `ORCHESTRATION_SEND_METHODS`                                                                           |
| 发送参数 Schema        | `src/main/runtime/rpc/methods/orchestration/messaging/send-params.ts`                                                                                                                                | Zod 校验 + `superRefine` 组合规则 + 规范化                      | `SendParams`                                                                                           |
| 共享参数/类型          | `src/shared/rpc-contract/orchestration/orchestration-params.ts`、`orchestration-peer-mail-params.ts`                                                                                                 | Check/Reply/Inbox/Ask/Dispatch 参数、peer mail wire schema      | `CheckParams`、`ReplyParams`、`AskParams`、`PeerMailDeliverParams`                                     |
| 数据模型记录           | `src/main/runtime/orchestration/db/orchestration-records.ts`                                                                                                                                         | 消息/任务/Dispatch/Run/Delivery/Question 等行类型与枚举         | `MESSAGE_TYPES`、`MessageRow`、`TaskRow`、`DispatchContextRow`、`DeliveryRow`、`QuestionRow`           |
| 核心 SQL Schema        | `src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts`                                                                                                                                 | `runs`/`messages`/`deliveries`/`mutation_receipts` 等建表与索引 | `messages`、`deliveries`、`mutation_receipts`、`run_coordinator_handles`                               |
| 点对点发送 + 生命周期  | `src/main/runtime/rpc/methods/orchestration/messaging/send-point-to-point.ts`                                                                                                                        | 写 `messages`、生命周期对账/拒绝、通知                          | `sendPointToPointMessage`、`lifecycleRefusal`                                                          |
| 群发                   | `src/main/runtime/rpc/methods/orchestration/messaging/send-group.ts`                                                                                                                                 | `@all/@idle/@<agent>/@worktree:<id>` 在 Run 内扇出              | `sendGroupMessage`、`listRunGroupCandidates`                                                           |
| 地址解析               | `src/main/runtime/orchestration/addressing/orchestration-party.ts`、`addressing/groups/group-addressing.ts`、`src/shared/bot-roster.ts`                                                              | handle / session / bot / group 地址 → party                     | `resolveOrchestrationParty`、`resolveGroupAddress`、`parseBotAddress`、`botOfAddress`                  |
| Mailbox 所有权路由     | `src/main/runtime/orchestration/mailbox/routing/mailbox-owner.ts`                                                                                                                                    | 终端/会话当前拥有哪个 mailbox（Run/Dispatch/直接）              | `OrchestrationMailboxOwner.resolve`、`resolveAll`                                                      |
| 通知协调器             | `src/main/runtime/orchestration/mailbox/notifications/mailbox-notification-coordinator.ts`                                                                                                           | 消息到达后唤醒 waiter 或触发投递                                | `OrchestrationMailboxNotificationCoordinator.notifyMessageArrived`                                     |
| 终端指针投递           | `src/main/runtime/orchestration/mailbox/terminal-pointer/mailbox-pointer-delivery.ts`                                                                                                                | 向 PTY 输入「有 N 条消息，运行 check」指针                      | `OrchestrationMailboxPointerDelivery.deliver`                                                          |
| 结构化会话投递         | `src/main/runtime/orchestration/mailbox/structured-pointer/structured-mailbox-pointer-delivery.ts`、`structured-mail/structured-mail-coalesce.ts`                                                    | chat 收一张合并卡片；FYI 合并 2s                                | `StructuredMailBurstWait`、`STRUCTURED_MAIL_COALESCE_MS`                                               |
| 消息格式化             | `src/main/runtime/orchestration/mailbox/formatting/message-formatting.ts`                                                                                                                            | 构造注入文本/pointer 文本                                       | `formatMessageBanner`、`formatMessagesForInjection`、`formatMessagePointer`                            |
| 等待者（长轮询）       | `src/main/runtime/orchestration/mailbox/runtime-message-waiters.ts`                                                                                                                                  | `check --wait` 的 waiter 注册/唤醒                              | `RuntimeMessageWaiters.wait`、`MessageWake`                                                            |
| 消费读取               | `src/main/runtime/rpc/methods/orchestration/messaging/check-methods.ts`、`check-worker.ts`、`check-run.ts`、`db/messages/role-mailbox-delivery.ts`、`db/messages/mailbox-consumer.ts`                | check 批读取、ack、consumer 代际栅栏                            | `takeMailboxDelivery`、`requireMailboxConsumer`                                                        |
| 问答线程               | `src/main/runtime/rpc/methods/orchestration/messaging/ask-methods.ts`、`reply-method.ts`、`mailbox/questions/question-answer-delivery.ts`、`db/questions/question-threads.ts`                        | question 创建/回答/唤醒                                         | `createQuestion`、`answerQuestion`、`deliverQuestionAnswer`、`ORCHESTRATION_REPLY_METHOD`              |
| Worker 启动 + 协议注入 | `src/main/runtime/orchestration/workers/launch/worker-dispatch-preamble.ts`、`rpc/methods/orchestration/worker/worker-start-method.ts`、`worker/start/readiness/deliver-worker-dispatch-preamble.ts` | 派发 worker 并在 prompt 中注入通信协议                          | `buildDispatchPreamble`、`startWorker`、`deliverWorkerDispatchPreamble`                                |
| 生命周期对账           | `src/main/runtime/orchestration/workers/lifecycle/lifecycle-reconciliation.ts`                                                                                                                       | `worker_done`/`heartbeat` 权限校验与结算                        | `reconcileLifecycleMessage`、`hasLifecycleAuthority`                                                   |
| Bot 间请求             | `src/main/runtime/rpc/methods/orchestration/messaging/bot-request-send.ts`、`bot-request-chain.ts`、`bot-request-answer.ts`、`bot-chat-address.ts`                                                   | `--to bot:<name>` 的 handoff/question/status 与链深/去重        | `sendToBot`、`botRequestChain`、`botAnswerOf`、`routeBotMail`                                          |
| 跨机 Peer Mail         | `src/main/runtime/orchestration/federation/peer-mail/peer-mail-relay.ts`、`messaging/peer-mail-send.ts`、`peer-mail-reply.ts`                                                                        | 配对服务器间的拉取/确认循环与回复                               | `PeerMailRelay`、`sendPeerMail`、`replyOverPeerMail`                                                   |
| 幂等与恢复             | `src/main/runtime/rpc/orchestration/mutations/orchestration-mutation-executor.ts`、`db/mutation-receipts/mutation-receipt-store.ts`、`src/shared/orchestration/orchestration-mutation-request.ts`    | `--retry-request`、`request-show`、pending/completed/absent     | `OrchestrationMutationExecutor.run`、`beginMutationReceipt`、`describeMutationRequestState`            |
| Decision Gates         | `src/main/runtime/rpc/methods/orchestration/gates/gates.ts`、`db/decision-gates/decision-gate-store.ts`                                                                                              | 决策门创建/解决/列表                                            | `gateCreate`、`gateResolve`、`gateList`                                                                |
| Bot Groups             | `src/main/bots/bot-group-runtime.ts`（同目录 59 个 `bot-group-*` 文件）                                                                                                                              | 多 bot 群聊室与成员消息                                         | `runtimeBotGroups`、`BotGroupRuntime`                                                                  |
| Crew 读模型            | `src/main/runtime/orchestration/crew/**`（53 文件）                                                                                                                                                  | UI「crew」快照的增量投影/失效/唤醒                              | `CrewReadModel`、`CrewRelevance`、`admitCrewWake`、`CREW_HOST_GRACE_MS = 30_000`                       |
| Fleet 投影             | `src/shared/orchestration/fleet/**`（7 文件）                                                                                                                                                        | fleet 状态/注意力/下一步/结果解析                               | `orchestration-fleet-projection.ts` 等                                                                 |
| Worker Dock            | `src/main/runtime/orchestration/dock/**`（25 文件）                                                                                                                                                  | worker 面板读模型/流/确认                                       | `worker-dock-read.ts`、`worker-dock-session`                                                           |
| Contract fence         | `src/main/runtime/rpc/orchestration/compatibility/orchestration-contract-fence.ts`                                                                                                                   | 版本栅栏与 `command_retired` 拒绝                               | `orchestrationMigrationFence`                                                                          |

**规模事实（`find`/`wc` 统计）**：`src/main/runtime/orchestration` 838 个 `.ts`（其中 171 个测试）；`rpc/methods/orchestration` 218 个文件；`cli/orchestration` 44 个文件；`shared/orchestration` 58 个文件；全仓 6,521 个测试文件；RPC 方法名共 50 个 `orchestration.*`。

---

## 3. Agent 对话机制分步说明

### 步骤 1：消息构造（已确认）

- **消息类型**：`MESSAGE_TYPES = ['status','dispatch','worker_done','merge_ready','escalation','handoff','decision_gate','question','heartbeat']`，优先级 `normal|high|urgent`（`orchestration-records.ts`）。SQL 侧有同名 `CHECK(type IN (...))` 约束（`create-core-tables-sql.ts`）。
- **参数校验**：`SendParams`（`send-params.ts`）Zod 定义：`subject` 必填，`type` 枚举，`priority` 枚举；`superRefine` 组合规则：
  - 生命周期类型（`worker_done|heartbeat|escalation|decision_gate`，见 `isDispatchMutationMessageType`）不能发到组地址；
  - `--interrupt` / `--delivery immediate` / `--for <message_id>` 只能配合 `--to dispatch:<id>`，且不能与 `--on/--on-client`、`--item`、生命周期类型混用；
  - `worker_done` body 为空直接拒绝（`WORKER_DONE_BLANK_BODY_ERROR`）；
  - `transform` 把 `from` 规范化为「Orca 存储发送者名」，空 body 归一为 `undefined`。
- **CLI 侧预检**：`message-send-handler.ts` 用 `getPresentStringFlag` 拒绝空 `--type/--to/--chat/--item/--run/--thread-id/--on/--on-client`；`--outcome` 只允许 `worker_done`；`--payload` JSON 在调用 runtime 前解析失败即报错；`--body-file`/`-` 支持长文本。
- **行模型**：`MessageRow`（`orchestration-records.ts`）字段包括 `id, run_id, from_handle, to_handle, subject, body, type, priority, thread_id, payload, read, sequence, created_at, delivered_at, sender_pane_key, reply_to, answer_sender_snapshot…`；`sequence` 为自增主键用于 FIFO。
- **注入文本格式**：`formatMessageBanner`（`message-formatting.ts`）生成 `──── From: <NAME> (<handle>) [URGENT] (type) ────` + `Subject:` + `body` + `[Payload: ...]` + 可选 `[Reply: orca orchestration reply --id ... --body '...']`；`formatMessagesForInjection` 包一层 `--- Orchestration Messages (N) ---`。
- **Agent 协议教学**：worker 启动时 `buildDispatchPreamble`（`worker-dispatch-preamble.ts`）把完整命令示例写进 prompt（`check --terminal <handle>`、`ask`、`send --type escalation`、`send --type worker_done --outcome succeeded`、`task-update --note`），并嵌入 `AGENT_MAIL_ANSWER_RULE`（`agent-status-rule.ts`：只回答所问、不发送感谢/确认）。Bot 通过 `bot-preamble.ts` 获得 `orca orchestration send --to bot:<name> --type question|handoff`、`reply --id <msg>` 等跨 bot 指引。

### 步骤 2：传输（已确认）

- **CLI → 本机 runtime**：`transport.ts` 的 `sendRequest` 通过 `findTransport(metadata, 'unix', 'named-pipe')` 取 socket 端点，`createConnection(transport.endpoint)`，发送 `RuntimeRpcEnvelopeSchema` 逐行 JSON，带随机 `requestId`、超时、keepalive 帧（`isKeepaliveFrame`）；对共享 `/tmp` 中的 socket 做 `daemonSocketDirIsTrusted` 校验，防止向被植入的监听器发送 auth token。
- **Runtime 分发**：`dispatcher.ts` 的 `invokeUnary` 顺序：client-hosted/desktop browser 路由 → `orchestrationRouting.resolveLegacy`（旧协议兼容）→ `routeRemoteOwned`（远程 worker 所属服务器的路由）→ `runWithMutationReceipt`（`OrchestrationMutationExecutor.run`，给 handler 注入 `orchestrationMutation`/`recordMutationReceipt` 等）→ `method.handler`。每个 `orchestration.*` 方法都由 `defineOrchestrationMethod` 包了一层访问检查。
- **跨机/配对**：`--on <server>` 走 `sendPeerMail`（`peer-mail-send.ts`）→ `deliverPeerMail`（`peer-mail-delivery.ts`）写入 peer conversation；发送方 Orca 的 `PeerMailRelay`（`peer-mail-relay.ts`）为每个配对服务器维持一个 pull 循环（`PULL_WAIT_MS = 20_000`，`PULL_TIMEOUT_MS = +15_000`），服务器**从不回拨**，靠「拉取 → 导入 → ack」传递，每 conversation 有递增 `sequence`。同步失败由 `FederationRelayScheduler` 指数退避（`1s → 30s` 上限）。
- **Worker 进程**：worker 是独立的 Agent 进程（PTY 终端或结构化 session），它自己作为子进程运行 `orca orchestration …` CLI，因此消息传输本质上仍是「CLI → 本机 socket → runtime」。

### 步骤 3：路由/分发（已确认）

- **地址种类**：`run:<run_id>`（协调者邮箱）、`dispatch:<dispatch_id>`（worker 邮箱）、`bot:<name|id>`、`orca_session_id:<id>`、裸终端 handle、组地址 `@all` / `@idle` / `@worktree:<id>` / `@<agent名>`（`group-addressing.ts`，仅基于 host 解析出的 `agentIdentity`，未知组返回空而非抛错）。
- **Run 绑定**：`resolveMessageRun`（`routing.ts`）结合发送者、`--to`、`--run`、`payload`、`type` 确定消息所属 Run；`run-create`/`run-use` 把协调者 chat/终端绑定到 Run（`runs.consumer_generation` 递增）。
- **邮箱归属**：`OrchestrationMailboxOwner.resolve`（`mailbox-owner.ts`）按「Run 绑定 → 活跃 Dispatch → 远程 attachment → 直接 handle」顺序确定该终端拥有的 mailbox；`resolveAll` 还会把同一 pane 上其它有邮件的 Run 邮箱纳入。
- **特殊路由**（`send-methods.ts` 依次判定）：
  1. 远程 attachment → `sendRemoteMessage`；
  2. 已结束 worker → `finishedWorkerSend`（续作 follow-up，或拒绝）；
  3. `--to bot:<name>` → `routeBotMail` → `sendToBot`（`bot-request-send.ts`）：写 `bot_requests` 记录，含 `botRequestChain` 链深（`depth = max(parents)+1`）、`botRequestSendKey`（sha256 去重键）、`fromWorker`/`group` 等；
  4. `--on/--on-client` → `withPeerMailSend`；
  5. 组地址 → `sendGroupMessage`：枚举该 Run 的活跃 Dispatch，`federated` 远程 worker 只对 `@all` 给 warning、不扇出；
  6. 点对点 → `sendPointToPointMessage`。
- **生命周期消息**：`worker_done`/`heartbeat` 写入后立即 `reconcileLifecycleMessage`（`lifecycle-reconciliation.ts`）：校验发送者是否持有 Dispatch 的 pane（`hasLifecycleAuthority`：pane key 相同或 leafId 相同，旧行为 handle 精确匹配）、payload 的 `taskId/dispatchId/outcome`，通过则 `recordHeartbeat` 或结算 task/dispatch；不通过则 `convertLifecycleMessageToRejection` 把消息转为拒绝并保留审计。
- **Worker 创建**：`orchestration.workerStart`（`worker-start-method.ts` `startWorker`）→ `startLocalWorker`/`startFederatedWorker`，随后 `deliverWorkerDispatchPreamble` 通过 `sendAgentTurn`（`turn-delivery/send-agent-turn.ts`）投递 preamble：结构化 session 走 host `send`，终端走 `runtime.sendTerminalAgentPrompt`。
- **Decision gate**：`gateCreate`/`gateResolve`/`gateList`（`gates/gates.ts`）；旧的 `orchestration.run`/`orchestration.runStop` 已列入 `RETIRED_ORCHESTRATION_METHODS`（`orchestration-rpc-contract.ts`），由 `orchestration-contract-fence.ts` 以 `command_retired` 拒绝。

### 步骤 4：消费执行（已确认）

- **check 入口**：`orchestration.check`（`check-methods.ts`）先做调用者身份恢复（`resolveWorkerReporterIdentity`，处理重启后 handle 重新分配），再按场景分派：`checkRunMailbox`（协调者）、`checkWorkerMailbox`（worker）、`checkDirectMailbox`（直接邮箱）；越权/被替换时抛 `consumer_fenced`/`dispatch_inactive`/`stable_pane_required`。
- **批语义**：`getOrCreateMailboxDelivery` / `takeMailboxDelivery`（`role-mailbox-delivery.ts`）在事务内：`requireMailboxConsumer`（校验 `consumer_generation`，旧消费者被 `consumer_fenced` 拦截）→ 按 `sequence` 取 FIFO 未读，批量上限 `ORCHESTRATION_DELIVERY_BATCH_LIMIT = 50` → 写 `deliveries` 行（`status=outstanding`）→ 消费型 check 会 `markDeliveryAcknowledged` 并标 `messages.read=1`；`--peek`/`--all` 不标已读。`--ack <delivery_id>` 兼容旧版不自动标记的批次。
- **等待**：`check --wait` 调 `runtime.waitForMessage(address, { typeFilter, timeoutMs, signal, questionDispatchId })` → `RuntimeMessageWaiters.wait`（默认超时 `ORCHESTRATION_MESSAGE_WAIT_DEFAULT_TIMEOUT_MS = 2*60*1000`；`AbortSignal` → `cancelled`）；同一通知唤醒的多个 waiter 通过 `MessageWake` 共享同一批消息。
- **唤醒投递**：`notifyMessageArrived(handle, type)` → 若有匹配 `typeFilter` 的 waiter 则 `resolveMessageWaiters`；否则 `queueMicrotask` 调 `deliverForHandle`：
  - **结构化 chat**：`structured-mailbox-pointer-delivery` 把「每一 pass 的邮件」作为**一张卡片**投递；仅 FYI（`status` + `normal` + 无 thread/reply）且 chat 空闲时等 `STRUCTURED_MAIL_COALESCE_MS = 2_000` 合并突发；工作中的 chat 会把后续邮件折叠到正在等待的那张卡片。
  - **PTY 终端**：`OrchestrationMailboxPointerDelivery.deliver` 先检查 `isMailboxTerminalTakingInput`（agent 状态 idle/working）、`isAgentSettledForDelivery`、flight/deferred-enter 状态、前台 shell 探测，然后通过 `stageOrchestrationMailboxPointer` 把 `formatMessagePointer` 生成的指针文本敲进 PTY：`You have N orchestration messages. Run 'orca orchestration check ...'`（不含正文）。
- **问答**：`ask`（`ask-methods.ts`）创建 `question_threads` 行 + `question` 消息（`thread_id` 自引用），立即返回 `{ pending: true, next: 'End your turn; Orca wakes you with the answer.' }`；回复 `reply --id <msg>`（`reply-method.ts`）→ `db.answerQuestion`（检查 `answer_conflict`/`closed`，写回答消息 `reply_to` + `thread_id`）→ `deliverQuestionAnswer`：若有人 wait 在 `question:<dispatchId>:<msgId>` handle 上则直接唤醒，否则 `notifyMessageArrived(dispatch:<id>, 'status')` 唤醒 worker。`--wait/--resume` 时 `waitForQuestionAnswer` 循环等待（超时上限 30 分钟，默认 10 分钟）。

### 步骤 5：状态与上下文更新（已确认）

- **持久状态表**：`messages`（`read`/`delivered_at`/`sequence`）、`deliveries`（`outstanding|acknowledged|fenced`）、`runs`（`coordinator_handle`/`consumer_generation`）、`dispatch_contexts`（`status`/`consumer_generation`/`depth`/`follow_up_of_dispatch_id`/`for_message_id`/`acts_for`/`starter_person`）、`tasks`（`pending|ready|dispatched|completed|failed|blocked`）、`question_threads`（`pending|answered|closed` + `taken_by`）、`decision_gates`、`bot_requests`/`bot_groups`、`mutation_receipts`、`worker_dispatches`。
- **上下文传递**：`thread_id`/`reply_to` 维持线程；payload 中 `taskId`/`dispatchId` 由 `bindCoordinatorMutationPayload` 绑定；`sender_pane_key`/`sender_dispatch_id` 记录发送者；`answer_sender_snapshot` 保留回答者快照；`workerReportSettings` 快照 worker 设置。
- **Worker 续作**：给已结束 `dispatch:<id>` 发 `send` 时，`finishedWorkerSend`/`planFollowUp` 会续用保存的对话/线程作为 follow-up Task（receipt 报 `follow_up`/`reopened`/`started_fresh`），或 `--item` 绑定 bot item。
- **问题归属**：`stampQuestionTakes`（`mail-taker.ts`）在首次已读/投递时记录 `taken_by`（`MailTaker` 类型：session/terminal/shell/reply/orca/dropped），之后不再移动，保证「谁真正接手了这个问题」可审计。
- **Bot 请求结果**：`botAnswerOf`（`bot-request-answer.ts`）记录 `botAnswer`（payload 里带 `requestId` + view），`recordBotRequestOutcome` 标记 `posted`；非 `question/handoff` 的 `status` 请求没有「回答」语义，直接拒绝。
- **Run 绑定与代际**：`run-use` 将调用者绑定到 Run 并解除其它 Run；`consumer_generation` 在 re-attach 时递增，旧消费者被 `requireMailboxConsumer` 拒绝。

### 步骤 6：异常与重试（已确认）

- **错误模型**：统一 `OrchestrationError(code, message, data)`（`orchestration-error.ts`）；常见 code：`invalid_argument`、`dispatch_inactive`、`dispatch_not_found`、`run_not_found`、`consumer_fenced`、`request_mismatch`、`operation_unknown`、`question_not_found`、`answer_conflict`、`already_answered`、`forbidden`、`stable_pane_required`、`nested_worker_depth_exceeded`。拒绝时带 `{ effectsApplied: false }` 或 `markEffectFreeRefusal`。
- **幂等/重放**：`OrchestrationMutationExecutor.run`（`orchestration-mutation-executor.ts`）：
  - 对 `isDurableMutation`（`orchestration.send/reply/ask/workerStart/workerStop/...`、`terminal.send` prompt、`agent.send`）以 `callerFingerprint + requestId + method + payloadHash` 为键，`beginMutationReceipt` 返回 `started|pending|completed`；
  - `completed` → 直接重放记录的回执（带 `replayed: true`）；`pending` → 同进程 `inFlight` 去重合并，重启后不可恢复的 pending 返回 `operation_unknown`（提示不要重发、用 `--retry-request`/`request-show`）；可恢复集合 `RESUMABLE_PENDING_METHODS = { workerRelease, workerStop, peerRunCancel }` + `worker_done` checkpoint + 带 checkpoint 的 send；
  - `payloadHash` 不一致 → `request_mismatch`；`--retry-request` 传入的 id 若不存在且是 replay-only 请求 → `retryNotReplayable`；
  - `orchestration.requestShow` 只读返回 `completed|pending|absent` 及解释文案（`describeMutationRequestState`）。
- **投递重试**：通知失败走 `retryFailedNotification` → `MailPointerRepointScheduler`；`restored-mail-redrive`、`run-coordinator-bind-redrive`、`structured-mail-overdue`、`structured-mail-start-retry`、`structured-mail-card-resend`、`structured-mail-escalation-retry`；pointer 暂存状态落库（`structured_pointer_operations`、`pointer_enter_pending`）。
- **Escalation/失败处理**：`applyEscalationToDispatch`（`coordinator-escalation-triage.ts`）可把 Dispatch 置为 circuit-broken；`worker-failure-escalation.ts`、`worker-done-resend.ts`（`workerDoneRejectionReason` 给出重发指引）、`unread-worker-mail-bounce.ts`。
- **超时预算**：`ORCHESTRATION_READINESS_TIMEOUT_MS = 60_000`（worker 就绪）、check wait 默认 2 分钟、ask 默认 10 分钟/上限 30 分钟、嵌套深度默认 4（`NESTED_WORKER_MAX_DEPTH_DEFAULT = 4`，桌面端可改，worker 不能改）。

### 关键设计取舍

1. **「指针」而非「正文」注入终端**：PTY 只敲一行 `check` 提示，正文留在 DB 由 `check` 拉取（`formatMessagePointer` vs `formatMessageBanner`）。避免向终端注入大段文本/转义问题，且读操作可幂等重放；代价是 agent 必须执行 `check` 才能看到内容。
2. **持久化 + 长轮询 + 推送指针三轨**：`messages` 表是唯一真相源；`--wait` 是长轮询；空闲/工作态由 pointer 推送触发。不依赖 agent 轮询，但引入复杂的状态机（flight、deferred enter、coalesce）。
3. **协调者不内建调度器**：CLI guide 明确 "A Run is a namespace and home inbox. It never schedules or places workers."；当前模型是**协调者 Agent 自己**在 `check` 被唤醒后决策，旧的 `Coordinator` 类只被已退役的 `orchestration.run` 引用（`gates.ts`）。
4. **生命周期消息独立通道**：`worker_done`/`heartbeat` 等既是消息也是状态变更，必须在写入时对账（`reconcileLifecycleMessage`）并拒绝伪造（`hasLifecycleAuthority` 基于 pane key/incarnation 而非 `--from` 文本）。
5. **幂等回执绑定调用方指纹**：同一 `requestId` 不同调用方/不同参数会被 `request_mismatch` 拒绝，避免跨会话重放。
6. **Chat 与终端两条投递 lane**：chat 卡片合并（`structured-mail-coalesce`）以减少 turn 数；终端保留 PTY pointer lane。

---

## 4. 旁路通道与特殊形态（已确认）

### 4.1 Bot 间对话（`--to bot:<name>`）

- `routeBotMail`（`bot-chat-address.ts`）→ `sendToBot`（`bot-request-send.ts`）：写 `bot_requests` 记录。
- 链深：`botRequestChain`（`bot-request-chain.ts`）`depth = max(parents)+1`，从 `turn.requestIds` 读取父请求。
- 去重：`botRequestSendKey` 对 `[turnKey, bot.id, purpose, sha256(subject+body), landsIn]` 计算；`botRequestBlocked(key)` 命中则返回 `duplicate: true`。
- 语义：`status` 不唤醒（记录在 item 上）；`question`/`handoff` 唤醒并要求 `reply`；`botAnswerOf` 记录答案（`botAnswer` payload）；同一请求只记录首次 outcome（后续 reply 仍可显示但不再改 outcome）。
- 地址：`--chat <id|new>`、`--item <n>`、`--file`、`--on-client`（配对电脑，需 owner 批准或 always-allow）。

### 4.2 Bot Group（多 bot 群聊室）

- 投递：`bot-group-delivery.ts` `sendBotGroupMessage` —— 按 group 串行队列（`runKeyedSerializedOperation(groups.queues, groupId, …)`）、`messageId` 幂等（冲突抛 `groupMessageIdReused`）、`revision` 乐观并发（`groupChangedBeforeSend`）、`botGroupAudience` mention 受众、turn 预留。
- 群内 peer request：`bot-group-peer-requests.ts` `groupPeerScope` —— 仅当前群成员，且必须回溯到活跃 root human request（`journalReads.acceptedSendOfRow`、`botGroupOrcaContinue`、`botGroupRoomTakesOver`、`activeAt`）。
- 远端成员：`bot-group-remote.ts` `deliverRemoteAsks` —— 每个 remote member 一条 peer mail（`type: 'question'`、`to: bot:<id>`、`chat: chatSessionId`、`homeOnceClosed: true`）；状态 `sending → sent | failed | unknown`（只有 `effectsApplied === false` 或 `bot_not_found/bot_chat_not_found/invalid_argument/request_mismatch` 才 `failed`），**不重试不重发**。
- 提问文本：`bot-group-remote-question.ts` `remoteQuestionBody` —— 固定于存储时，含 `<quoted_room_history>`、防注入声明、本地路径脱敏。
- 答案回收：`bot-group-remote-answers.ts` `presentPageAnswers` —— 仅 relay 带回该 room conversation 且带 `botAnswer` 标记的 mail 算答案；页面显示截断（`PAGE_ANSWER_MAX=16_000`、`PAGE_ANSWER_BUDGET=1_000_000`）。
- follow-up：`bot-group-follow-up-delivery.ts` `sendGroupTurnInMode` —— 满足 steering 条件时用 `steerIntoTurnItemId` 注入运行中 turn，否则 queue；`operationIdReused` 冲突以相反模式重发。

### 4.3 跨机：Peer Mail / client-asks / paired-server-asks

- **peer mail wire**：`PeerMailMessageType = ['status','handoff','question','dispatch','merge_ready']`；`PeerMailDeliverParams`、`PeerMailPullParams`、`PeerMailAckParams`、`PeerMailRelayPayload` 等（`orchestration-peer-mail-params.ts`）。
- **relay**：`PeerMailRelay`（`peer-mail-relay.ts`）每配对服务器一个 pull 循环，`PULL_WAIT_MS = 20_000`、`PULL_TIMEOUT_MS = +15_000`；服务器从不回拨；`FederationRelayScheduler` 退避 `1_000 → 30_000`。
- **client-asks**（本机 agent → 配对电脑）：`client-ask-listeners.ts` 记录监听者（`CLIENT_ROSTER_LIVE_MS = 60_000`、`CLIENT_INSTALLATIONS_PER_DEVICE = 8`、`performance.now()` + `systemPowerGeneration` 防休眠/改时钟误判）；`client-ask-queue.ts` 入 `federation_relay_items`（`kind: client_ask | client_reply | client_ask_withdraw`，`direction: 'to_worker'`）。
- **paired-server-asks**（配对服务器 → 本机 bot）：`paired-server-asks-pull.ts` 读 `status.get` capabilities 并按 pairing 缓存；`paired-server-ask-import.ts` `importPairedServerItem` 一次性决策：`withdraw` 仅同 server+conversation 可撤 `card`；`reply` 仅 `knownConversation` 且 `tookPart` 才收；`ask` → `decideAsk`：bot 不可用 → `decline('no_active_bot')`；`access === 'allowed'` → `state: 'admit'`；否则 `state: 'card'`（等用户批准）。`paired-server-ask-admission.ts` `admit` → `deliverPeerMailToBot` + 原子 `dropPairedServerAsk(..., 'admit')`。
- **remote-owned wire**：`REMOTE_OWNED_WIRE_VERSION = 1`；`RemoteOwnedWorkerMail` / `RemoteOwnedWorkerState` / `REMOTE_OWNED_ITEM_KINDS = { worker_mail, worker_state }`。

### 4.4 Unsupervised Dispatch（`orchestration.dispatch`）

- `runs/dispatch-methods.ts` `orchestration.dispatch` 只写 `dispatch_contexts`，**不写 `worker_dispatches` 行**；`--inject` 投递 preamble（chat: `sendChatTask`，terminal: `sendAgentTurn`）。
- 下游统一降级：
  - `worker-show` → `showContextOnlyWorker`：`state: 'unsupervised'`、`stage: 'context_only'`、`terminalResource: null`；
  - `worker-read` → `worker?.state ?? 'unsupervised'`；
  - `worker-stop` → `beginWorkerStop` 返回 `disposition: 'context_only'` → `releaseContextOnlyDispatch`（dispatch→failed、`last_failure='stopped'`、task→blocked；`processAction: 'none'`）；
  - `worker-abandon` → 同路径（`last_failure='abandoned'`，保留终端进程）；
  - `worker-list` / crew 投影 → `COALESCE(w.state, 'unsupervised')`；fleet liveness → `unverifiable / unsupervised_settled`。

---

## 5. 功能强度评估（六维度）

### 5.1 可扩展性 — 结论：强（但横切规则分散）

- **证据**：`MESSAGE_TYPES`（`orchestration-records.ts`）+ SQL `CHECK`（`create-core-tables-sql.ts`）+ `SendParams`（`send-params.ts`）+ `formatMessageBannerWithContent` 的 header 正则（`message-formatting.ts`）+ `reconcileLifecycleMessage` 的穷举 `switch`（`lifecycle-reconciliation.ts`）；`ORCHESTRATION_TARGET_PARAM`（`orchestration-party.ts`）要求每个新 target 参数在此登记并有测试；`OrchestrationMethodAccess` 的声明式 `targets`/`rule`；新增能力以独立模块接入（`federation/` 68 文件、`bot-request-*`、`bot-group-*` 59 文件）而非改核心。
- **理由**：新增 RPC 方法有固定模板（spec → params schema → access → handler → CLI spec）；跨机、跨 bot、群组都是旁路扩展。局限：新增一种消息类型需同步 5 处（SQL CHECK、枚举、Zod、格式化正则、reconcile switch），漏一处即出现运行期拒绝或显示异常（已确认的耦合点）。

### 5.2 可维护性 — 结论：中上（分层清晰但体量巨大）

- **证据**：目录分层严格：`cli/specs` → `cli/orchestration` → `rpc/methods` → `runtime/orchestration/{addressing,mailbox,workers,coordinator,crew,dock,db,federation}` → `shared/rpc-contract`/`shared/orchestration`；同一职责命名一致（`*-methods.ts`、`*-store.ts`、`*-delivery.ts`）；大量「Why:」注释；`runtime/orchestration` 目录内 171 个测试文件；`create-core-tables-sql.ts` + 30+ `migrate-vNN.ts` 演进脚本。
- **理由**：每个不变量几乎都有注释 + 测试对应（`consumer_fenced`、`effectsApplied:false`、`request_mismatch`）。局限：读一条消息的完整生命周期要跨 5+ 目录；`send-methods.ts` 的 handler 单函数约 200 行串行串起十余个分支；`runtime/orchestration` 近 9.5 万行非测试代码，新人学习曲线陡峭。

### 5.3 可观测性 — 结论：中上（审计强，指标缺失）

- **证据**：`messages` 表是全量消息审计（`sequence`、`read`、`delivered_at`）；`deliveries` 表记录批次与状态；`mutation_receipts` 记录每次变更回执；`worker-read`/`workers/transcripts/*` 读取 worker 输出；`worker-show` 的 `observation.agentWait` 给出等待证据；`inbox --full`、`request-show`；`noteQuestionEdge`（`question-edges.ts`）记录问题生命周期边；失败路径多为 `console.warn`。
- **缺口（已确认）**：`runtime/orchestration` 目录内 `grep telemetry` 0 命中；`docs/telemetry/` 仅有 `bun-aot-rollout-dashboard.md`；唯一的「记录」是 `rpc/dispatch/runtime-feature-interaction.ts` 把 `orchestration.*` 调用记为 feature-education id `'agent-orchestration'`（本地教育状态，非遥测）。没有 mailbox 延迟/唤醒失败/relay 重试的集中指标。

### 5.4 安全性 — 结论：强（本机同用户信任模型下的严密设计）

- **证据**：
  - `checkOrchestrationAccess`（`orchestration-method-access.ts`）要求每个方法声明 `kind`/`caller`/`targets`/`rule`，peer 调用额外走 `checkPeerAccess`，并 `refusePeerAddressClaim` 拒绝伪造 `from`；
  - `hasLifecycleAuthority`（`lifecycle-reconciliation.ts`）用 `assignee_pane_key` 与 `sender_pane_key` 的 leaf 比对（或旧行为精确 handle）判定 `worker_done`/`heartbeat` 权限；
  - 真正的调用者权威是 `orchestrationCompatibilityEvidence`（terminalHandle + paneKey + launchToken + host stamp + agentSessionId）经 `verifyOrchestrationCompatibilityCaller`（`verify-orchestration-compatibility-caller.ts`）校验：`sha256(launchToken)` 与 `launchTokenHash` 比对、restored authority 按 ptyId 全字段匹配、hostScope（local/wsl/ssh + SSH bridge lease）、agent hook attestation 的 paneKey 一致；
  - `dispatch-capability` / `capability_hash` 是 **legacy 字段**：CLI 放进 envelope（`orchestrationCapability`），本 build 服务端无消费点；`orchestration-records.ts` 注释明说 "never read for authority"；
  - `resolveWorkerReporterIdentity` + `processIncarnation` + `isDispatchProcessCurrent` 防止旧进程/旧 pane 冒充；`requireMailboxConsumer` 的 `consumer_generation` 栅栏；
  - `daemonSocketDirIsTrusted` + auth token（`transport.ts`）；
  - `botRequestRefusal` 校验 `fromWorker`/`toOtherChat`/`inGroup`；跨电脑 bot 默认需 owner 批准；
  - `assertLifecycleCallerIsNotAnotherParty`、`permission: 'workspace'`、`share: 'not-shared'`；`--payload` 数组上限（`files` ≤ 30）等。
- **理由**：从「声明式访问规则 + 运行时身份证据 + 代际栅栏 + 冲突检测（`answer_conflict`/`already_answered`）」四层防伪。
- **边界（合理推测）**：普通 `status` 消息的 `--from` 仍是调用方提供，非生命周期消息未见 pane key 强制校验——同机同用户的其他进程理论上可伪造发件人；这是本地 CLI 信任模型的固有边界。

### 5.5 性能 — 结论：中上（本地索引 + 批处理 + 事件驱动；测试为护栏非基准）

- **证据**：索引 `idx_inbox(to_handle, read)`、`idx_thread(thread_id)`、`idx_messages_id`（`create-core-tables-sql.ts`）；批量上限 50（`ORCHESTRATION_DELIVERY_BATCH_LIMIT`）；FYI 合并窗口 2s（`STRUCTURED_MAIL_COALESCE_MS`）；`scanUnread` 用 `MAX(sequence)` seek；`MAX_STATUS_READS = 3`；`queueMicrotask` 延后通知避免重入；relay 退避 1s→30s；存在多份 `*.performance.test.ts`。
- **修正**：`.performance.test.ts` 主要是**复杂度/查询计划回归护栏**（如 `helper-mailbox-hand-back.performance.test.ts` 断言 `EXPLAIN QUERY PLAN` 走 `to_handle=?` 索引、无 `run_id=?` 全表扫；`crew-read-model-oneshot-reuse.performance.test.ts` 断言依赖读次数与 30s grace），不是延迟基准。
- **未验证**：未做负载测试；SQLite 单写者 + `BEGIN IMMEDIATE` 在高并发多 worker 下可能成为瓶颈（推测）。

### 5.6 开发者体验（DX） — 结论：对 Agent 使用者极佳，对代码贡献者门槛高

- **证据**：`skills/orchestration/SKILL.md`（引导加载版本匹配 guide）、`src/cli/skills/guides/orchestration.md`（220 行）+ 7 篇 `references/*.md`；CLI spec 的 `notes` 直接进入 `--help`；每个 receipt 带 `next`；错误消息明确 "Nothing was sent." / "No effects were applied."；`--retry-request` + `request-show` 恢复闭环；preamble 把精确命令写进 worker prompt；`--body-file` 与 `AGENT_MAIL_QUOTING_RULE` 解决各 shell 引号问题；`AGENT_STATUS_RULE` 统一「status 不唤醒」语义。
- **理由**：明显按「LLM Agent 可自恢复」设计（错误提示即下一步命令）。贡献者侧：需要理解 5 层架构 + mutation receipt + generation fence + mailbox 状态机，才能安全改动；`orchestration-send-spec.ts` 单条 note 就有数百字，规则密度很高。

---

## 6. 风险与改进建议（按优先级）

| 优先级 | 风险                                                                                                   | 证据                                                                                                                                                                                                  | 建议                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **P0** | `orchestration.send` 单 handler 分支过多、隐式依赖 `context` 可选回调，修改易回归                      | `send-methods.ts` 一个 handler 串行处理 remote attachment / finished worker / bot / peer / group / point-to-point / item / question-link；`sendPointToPointMessage` 参数 14+ 个                       | 拆成显式 pipeline 阶段（resolveSender → resolveRoute → resolveTarget → admit → persist → notify），每阶段可单测；补一张决策树文档 |
| **P1** | 普通 `status` 消息的发送者身份依赖 `--from`（非生命周期消息未强制 pane key 校验）                      | `send-methods.ts` 取 `params.from ?? 'unknown'`；`hasLifecycleAuthority` 只用于 `worker_done/heartbeat`                                                                                               | 对非生命周期 `send` 增加「若调用方有活跃 pane/session 则校验与 `--from` 一致」的告警或强校验                                      |
| **P1** | 新增消息类型需同步 5 处（SQL CHECK / `MESSAGE_TYPES` / Zod / formatter 正则 / reconcile switch），易漏 | `create-core-tables-sql.ts` CHECK、`orchestration-records.ts`、`send-params.ts`、`message-formatting.ts`、`lifecycle-reconciliation.ts`                                                               | 建立单一 source of truth（或加一致性测试断言 5 处枚举相同）                                                                       |
| **P1** | 可观测性缺少集中指标                                                                                   | `runtime/orchestration` 无 telemetry 埋点；失败回退主要是 `console.warn`；无 mailbox lag/唤醒失败计数                                                                                                 | 为 mailbox lag、wake 失败、pointer 超时、relay 重试加计数器/结构化日志                                                            |
| **P2** | 终端 PTY pointer 状态机脆弱（flight / deferred enter / 前台 shell 探测 / 键入竞态）                    | `mailbox-pointer-delivery.ts`、`mailbox-pointer-state.ts`、`mailbox-pointer-stage.ts` 等 10+ 测试文件（`deferred-mail-enter-composer-check.test.ts`、`mailbox-pointer-enter-typing-race.test.ts` 等） | 长期把 agent 通信收敛到结构化会话通道；终端 lane 仅作兼容                                                                         |
| **P2** | 遗留路径与退役代码仍在仓库                                                                             | `legacy_direct`/`audit_only` delivery contract、`legacy-remote*`、`legacy-remote-home`、`orchestration.run` 已退役但 `Coordinator` 类仍在 `gates.ts` 被 `new`                                         | 明确移除时间表，或把退役方法彻底移出 `gates.ts`                                                                                   |
| **P2** | 缺少架构级文档（知识散落在 CLI guide 与代码注释）                                                      | `docs/` 下无 orchestration 架构文档                                                                                                                                                                   | 本文档可作为起点；后续可把关键不变量迁入仓库文档                                                                                  |
| **P2** | 体量与学习曲线                                                                                         | `runtime/orchestration` 838 文件 / 约 94,713 行（非测试）                                                                                                                                             | 增加「子系统地图」与常见改动 checklist                                                                                            |

---

## 7. 验证记录

### 7.1 静态核查

- 消息构造 / 传输 / 路由 / 消费 / 状态 / 异常六步：见第 3 节（逐项附符号与文件）。
- 待验证项核查（第二轮）：`dispatch-capability`（legacy，无服务端消费）、`orchestrationCompatibilityEvidence` 身份证明链、`orchestration.dispatch` 与 `command_retired`、federation client-asks / paired-server-asks、Bot Group 投递与 peer requests、structured mail settlement、delivery-hold（18 种）、`/clear` lineage、schema v58 迁移、telemetry 与性能测试性质——均已核对。
- 第三轮补充：`orchestration.dispatch` 下游（unsupervised/context_only）、`paired-server-asks` 状态机、`bot-group-remote*` / `bot-group-follow-up-delivery`、crew 失效传播与 renderer perf、`orchestration-runtime-capabilities.ts`、`remote-owned-wire.ts`——均已核对。

### 7.2 运行时测试（实际执行）

**环境与准备**：

```bash
cd temp/orca
pnpm install --frozen-lockfile --ignore-scripts        # 46.3s, pnpm 12.18.0
node config/scripts/workspace-package-build/build-workspace-packages.mjs   # 构建 @orca/process-host
```

- Node v22.23.5（`node:sqlite` 可用，带 ExperimentalWarning）；vitest 5.1.2。
- 注：仓库 `engines.node = 24`，本机为 22.23.5——测试均通过，但属版本偏差。
- `node_modules` 已被 `.gitignore:17` 忽略，工作树保持干净。

**结果（全部 `exit 0`）**：

| 批次                                        | 测试文件                                                                                                                                                                                                                           | 文件数 | 测试数  | 结果         |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------- | ------------ |
| 单点                                        | `db/messages/helper-mailbox-hand-back.performance.test.ts`                                                                                                                                                                         | 1      | 3       | ✅ 通过      |
| 批次 1（messaging 核心）                    | `send-params`、`bot-request-chain`、`check-run-audience`、`send-session-card`、`bot-handoff-reply`、`recipient-owner-selection`、`message-batch-atomicity`                                                                         | 7      | 37      | ✅ 通过      |
| 批次 2（mailbox/worker/crew/renderer）      | `message-formatting`、`runtime-message-waiters`、`structured-worker-question-take`、`structured-mail-one-turn`、`lifecycle-reconciliation`、`crew-read-model-oneshot-reuse.performance`、`visible-agent-orchestration.performance` | 7      | 79      | ✅ 通过      |
| 批次 3（mutation/federation/gates/migrate） | `orchestration-mutation-executor`、`peer-mail`、`paired-server-asks`、`teammate-peer-mail`、`bot-group-request-chat`、`worker-report-missing-dispatch`、`coordinator-decision-gates`、`decision-gate-resolution`、`migrate-v58`    | 9      | 110     | ✅ 通过      |
| 批次 4（dispatch/worker）                   | `terminal-less-worker-release`、`dispatch-antigravity-sandbox-preamble`、`dispatch-brief-method`、`task-update-note-method`、`worker-list-method-offload`                                                                          | 5      | 32      | ✅ 通过      |
| **合计**                                    |                                                                                                                                                                                                                                    | **29** | **261** | **全部通过** |

复现示例（单文件）：

```bash
cd temp/orca
ORCA_BACKGROUND_LAUNCH=1 node node_modules/vitest/vitest.mjs run \
  --config config/vitest.config.ts \
  src/main/runtime/rpc/methods/orchestration/messaging/send-params.test.ts \
  --maxWorkers=2
```

### 7.3 注意事项（透明记录）

- 未运行全量测试套件（全仓 6,521 个测试文件），只运行了与本调研主题直接相关的 29 个文件 / 261 个测试；
- 安装使用 `--ignore-scripts`（未下载 Electron、未跑 native postinstall），对本批单元/集成测试足够；
- 测试运行中的 stderr 输出（如 `[orchestration] mailbox owner resolved to an unknown terminal`、`Journal temporarily unavailable`）是测试刻意注入的失败路径日志，对应测试均通过。

---

## 8. 待验证 / 后续可查

1. **未验证**：负载/并发性能（SQLite `BEGIN IMMEDIATE` 在高并发多 worker 下的实际争用）；未做基准测量。
2. **未验证**：Node 24 下的完整测试套件复跑（本机为 Node 22.23.5）。
3. **未验证**：`bot-group-remote*.ts` 之外的 Bot Group 复杂场景（如 `bot-group-follow-up-mail.test.ts`、`bot-group-repeated-turn` 等未逐一阅读）。
4. **未验证**：`crew-changes` 之外 renderer 侧的 orchestration 状态同步（`src/renderer/src/store/slices/agent-status/orchestration/` 未细读）。
5. **建议补查**：`src/main/runtime/orchestration/db/schema/migrate.ts` 完整迁移链（v2→v58）；`docs/telemetry/` 是否有新的 orchestration 指标文档；`src/shared/orchestration/remote-owned-wire.ts` 之外的 federation 线协议（`federation/relay/*`）。
6. **运行时验证建议**：如需验证完整行为，可在 `temp/orca` 安装依赖后运行 `pnpm test <file> --maxWorkers=2`（仓库约定），注意 `engines.node = 24`。

---

## 9. 快速索引（关键文件）

- CLI 命令面：`src/cli/specs/orchestration.ts`、`orchestration-send-spec.ts`、`orchestration-worker-specs.ts`、`orchestration-gate-specs.ts`
- Agent 指南：`skills/orchestration/SKILL.md`、`src/cli/skills/guides/orchestration.md`、`src/cli/skills/guides/orchestration/references/*.md`
- 消息发送：`src/main/runtime/rpc/methods/orchestration/messaging/send-methods.ts`、`send-point-to-point.ts`、`send-group.ts`、`send-params.ts`
- 消息读取：`src/main/runtime/rpc/methods/orchestration/messaging/check-methods.ts`、`check-worker.ts`、`check-run.ts`、`check-direct.ts`
- 回复/问答：`reply-method.ts`、`ask-methods.ts`、`db/questions/question-threads.ts`、`mailbox/questions/question-answer-delivery.ts`
- 投递：`mailbox/notifications/mailbox-notification-coordinator.ts`、`mailbox/terminal-pointer/mailbox-pointer-delivery.ts`、`mailbox/structured-pointer/structured-mailbox-pointer-delivery.ts`
- 格式化：`mailbox/formatting/message-formatting.ts`、`shared/orchestration/mailbox/agent-status-rule.ts`
- 路由/地址：`addressing/orchestration-party.ts`、`addressing/groups/group-addressing.ts`、`mailbox/routing/mailbox-owner.ts`
- 生命周期：`workers/lifecycle/lifecycle-reconciliation.ts`、`workers/launch/worker-dispatch-preamble.ts`、`workers/reports/*`
- Bot：`messaging/bot-request-send.ts`、`bot-request-chain.ts`、`bot-request-answer.ts`、`src/main/bots/bot-group-runtime.ts`
- 跨机：`federation/peer-mail/peer-mail-relay.ts`、`federation/paired-server-asks/*`、`federation/client-asks/*`、`messaging/peer-mail-send.ts`
- 幂等：`src/main/runtime/rpc/orchestration/mutations/orchestration-mutation-executor.ts`、`db/mutation-receipts/mutation-receipt-store.ts`
- 数据模型：`db/orchestration-records.ts`、`db/schema/create-core-tables-sql.ts`、`db/contract-constants.ts`（`SCHEMA_VERSION = 58`）
- 读模型/投影：`crew/crew-read-model.ts`、`crew/crew-changes.ts`、`crew/crew-mutation-scopes.ts`、`crew/crew-wake-admission.ts`、`shared/orchestration/fleet/*`、`dock/*`
