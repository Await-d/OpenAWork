# Orca 对比与借鉴结论（速查）

- **日期**: 2026-12-14
- **状态**: 已定稿，作为后续讨论的唯一速查入口
- **详细计划**: [`.agentdocs/workflow/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/261214-Orca借鉴实施计划.md)
- **参考对象**: [Orca](https://orca.dev)（stablyai/orca，桌面 ADE）

---

## 1. 一句话结论

Orca 是「桌面 IDE + 工作树调度器」，把 Claude Code / Codex 等外部 agent 当进程管；OpenAWork 是「自有 Agent runtime + 多端工作台」，管模型、上下文、权限、会话。**两者不是同一层产品**，差异不是功能多少，而是复杂度放在不同位置。

因此借鉴原则是：**只借 Orca 的流程外壳，不换我们的 runtime 内核。**

---

## 2. 定位对比

| 维度       | Orca                                            | OpenAWork                                        |
| ---------- | ----------------------------------------------- | ------------------------------------------------ |
| 执行单元   | 每任务一个 git worktree + 分支 + 终端/浏览器    | 会话 + 共享工作区（`workspace_root`）            |
| Agent 来源 | 外部 CLI，用户自备订阅                          | 自有 agent-core + provider 抽象                  |
| 并行模型   | 同一任务多 agent 竞赛，人工选优                 | 多会话 / 子代理 / handoff 分层协作               |
| 编排模型   | Run → Task → Dispatch → worker → message → gate | handoff 分层流水线 + `dispatch_package` + 任务图 |
| 产品形态   | 桌面优先，SSH / remote server / cloud VM        | 服务端网关优先，Web / 桌面 sidecar / 移动端      |
| 审查       | 行级批注 + 批量发回 + commit/PR                 | 文件级 accept/reject + 块回滚；**无行级评论**    |
| 入口       | 桌面 / Slack / GitHub / Linear / CLI / 移动     | Web / 桌面 / 移动 / GitHub App / 9 个聊天渠道    |

---

## 3. 我们的优势（不要为了像 Orca 而丢掉）

- **上下文工程**：六级压缩、溢出恢复、held summary、token 估算、PTC / `run_code`、hash-edit。
- **权限与安全**：审批档位、策略文件指纹、SSH 阻断、沙箱、审计。
- **多用户 / 团队 / 渠道**：JWT、团队空间、共享会话、飞书/钉钉/Slack。
- **多端 / 部署**：Web、桌面 sidecar、移动端、服务端网关。
- **任务基础设施**：handoff 的 claim token、checkpoint recovery、重试、完成硬契约。
- **终端**：xterm 多 pane（硬顶 6）、持久 shell、SSH PTY，不弱于 Orca。
- **运维**：启动期 DB 维护、归档、自动清理、原生网关原子更新。

---

## 4. 借鉴项（按优先级）

### P0：现在做（2–4 周，不改架构）

| 项  | 补什么                                                        | 现状                              |
| --- | ------------------------------------------------------------- | --------------------------------- |
| REV | 行级评论 + 批量发回会话 + 漂移重锚定                          | 只有文件级 accept/reject + 块回滚 |
| CHK | `session_checkpoint` 工具 + phase/note/nextStep/blockedReason | 只有运行态与终态                  |
| MOB | 移动端权限审批 + 提问回复                                     | 只有 `pendingPermissions` 计数    |
| DOC | 校准 multi-agent / worktree 表述                              | 文档把实验能力当核心              |

### P1：立项后（1–2 月）

| 项   | 做法                                                                                 |
| ---- | ------------------------------------------------------------------------------------ |
| POOL | handoff / `dispatch_package` / 子代理 / `/dispatches` 的**只读聚合视图**，不迁移底层 |
| LOCK | 乐观并发 + 内容门，跨会话写冲突返回 409，不引入全局互斥锁                            |
| WT   | worktree **先导入外部 worktree**，自动创建独立评审；不改默认 `workspace_root`        |
| HOST | 多 host 注册 + 会话绑定/切换；不做 per-task VM                                       |

### P2：战略项（2–3 月+）

| 项      | 做法                                                             |
| ------- | ---------------------------------------------------------------- |
| COMPARE | 先做「同 prompt 多模型只读对比」，再做「worktree 隔离竞赛」      |
| BOT     | 团队共享数字同事（人格/记忆/Who can ask/Home），不做单机个人 bot |
| SKILL   | 把已有 `oaw` CLI 包装成 skill，让外部 agent 接入，不重做 CLI     |

---

## 5. 明确不做

- 不把外部 CLI（Claude Code / Codex）当主运行时；`oaw` CLI 已接入，外部 CLI 只做适配器。
- 不把 `packages/multi-agent` 接成第二套编排；先决定「收编到 handoff」或「退役」。
- 不把 `dispatch`（文档分析批处理，最多 5 项）扩成通用编排层。
- 不把 worktree-per-task 设为默认；只做可选模式。
- 不追 per-task VM / 云 worker；`worker/` 仍是未接线骨架。
- 不学 Orca 的每日多次破坏性发版。

---

## 6. 现状校准（避免后续重复误判）

| 事实                          | 说明                                                                                                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| worktree 能力在 `oaw` CLI     | `oaw worktree` / `--worktree` / 子代理 `isolation: worktree`；网关/Web 只有 `sessions.worktree_session` 列与路径校验，**无创建/管理**                             |
| 生产编排是 `handoff`          | reception→pm1→pm2→executor/reviewer；`dispatch_package` 支持 `dependsOn` / `ownedPaths` / `[P]`；完成走 `submit_execution_result` / `submit_review_report` 硬契约 |
| `packages/multi-agent` 未接线 | DAG/Orchestrator 是内存态，全仓无 `@openAwork/multi-agent` 生产 import                                                                                            |
| `catwalk` 不是评测            | 只是模型元数据注册表（contextWindow/价格）；多模型对比完全缺失                                                                                                    |
| 移动端缺审批 UI               | 有聊天/审查/队列，但权限与提问只能看到计数，不能处理                                                                                                              |
| 渠道入口已有大半              | GitHub App webhook + 9 个聊天渠道；缺 Linear / 通用 webhook / Bot 产品层                                                                                          |
| 远程是整会话绑定              | SSH 绑在会话上；桌面端是「整台网关指向远程 URL」；无按任务/工作区 runtime                                                                                         |

---

## 7. 决策默认值（未正式拍板前按此执行）

| ID   | 问题          | 默认                                                            |
| ---- | ------------- | --------------------------------------------------------------- |
| D-01 | 目标用户      | 代码团队 + 通用知识工作者并存；WT / COMPARE 优先级中等，P0 不变 |
| D-02 | worktree 路线 | 先导入，验证需求后再自动创建                                    |
| D-03 | Bot 形态      | 团队共享版                                                      |
| D-04 | 任务池        | 先只读聚合，不合并 dispatch 与 handoff                          |
| D-05 | 移动端审批    | MVP 只做允许/拒绝，后置「总是允许」                             |

---

## 8. 后续

- 启动 P0：见详细计划 §5，按 REV → CHK → MOB 顺序或并行。
- 每次交付同步更新本文件的「现状校准」与详细计划的状态表。
