# Orca 对比与借鉴结论（速查）

- **日期**: 2026-12-14（2026-12-15 更新现状校准与收尾状态）
- **状态**: 已定稿；P0 / P1 / P2 已全部落地并归档
- **详细计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)
- **执行记录**: [`.agentdocs/runtime/261214-Orca借鉴实施计划/master_plan.md`](../../.agentdocs/runtime/261214-Orca借鉴实施计划/master_plan.md)
- **参考对象**: [Orca](https://orca.dev)（stablyai/orca，桌面 ADE）

---

## 1. 一句话结论

Orca 是「桌面 IDE + 工作树调度器」，把 Claude Code / Codex 等外部 agent 当进程管；OpenAWork 是「自有 Agent runtime + 多端工作台」，管模型、上下文、权限、会话。**两者不是同一层产品**，差异不是功能多少，而是复杂度放在不同位置。

因此借鉴原则是：**只借 Orca 的流程外壳，不换我们的 runtime 内核。**

---

## 2. 定位对比

| 维度       | Orca                                            | OpenAWork                                                        |
| ---------- | ----------------------------------------------- | ---------------------------------------------------------------- |
| 执行单元   | 每任务一个 git worktree + 分支 + 终端/浏览器    | 会话 + 共享工作区（默认）；可选 worktree 导入/自动创建（WT）     |
| Agent 来源 | 外部 CLI，用户自备订阅                          | 自有 agent-core + provider 抽象                                  |
| 并行模型   | 同一任务多 agent 竞赛，人工选优                 | 多会话 / 子代理 / handoff；多模型只读对比 + worktree 隔离竞赛    |
| 编排模型   | Run → Task → Dispatch → worker → message → gate | handoff 分层流水线 + `dispatch_package` + 任务池只读聚合（POOL） |
| 产品形态   | 桌面优先，SSH / remote server / cloud VM        | 服务端网关优先，Web / 桌面 sidecar / 移动端                      |
| 审查       | 行级批注 + 批量发回 + commit/PR                 | 行级评论 + 批量发回 + 文件级 accept/reject + 块回滚              |
| 入口       | 桌面 / Slack / GitHub / Linear / CLI / 移动     | Web / 桌面 / 移动 / GitHub App / 9 个聊天渠道 / Bot MVP          |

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

## 4. 借鉴项（按优先级，已全部落地）

### P0：现在做（2–4 周，不改架构）

| 项  | 补什么                                                        | 状态                                                                |
| --- | ------------------------------------------------------------- | ------------------------------------------------------------------- |
| REV | 行级评论 + 批量发回会话 + 漂移重锚定                          | ✅ 已落地：行级评论 / 批量发回 / 漂移重锚定（`review-comments.md`） |
| CHK | `session_checkpoint` 工具 + phase/note/nextStep/blockedReason | ✅ 已落地：工具 + metadata + 侧栏/卡片/顶栏 + 通知收口              |
| MOB | 移动端权限审批 + 提问回复                                     | ✅ 已落地：审批/提问卡片 + 状态同步；**真机验收待做**               |
| DOC | 校准 multi-agent / worktree 表述                              | ✅ 已落地：AGENTS / README / 编排深度文档 / 本速查表                |

### P1：立项后（1–2 月）

| 项   | 做法                                                                                  | 状态 |
| ---- | ------------------------------------------------------------------------------------- | ---- |
| POOL | handoff / `dispatch_package` / 子代理 / `/dispatches` 的**只读聚合视图**，不迁移底层  | ✅   |
| LOCK | 乐观并发 + 内容门，跨会话写冲突返回 409，不引入全局互斥锁                             | ✅   |
| WT   | worktree 导入 + 自动创建（后台任务/进度/取消/回滚）+ `.worktreeinclude`；不改默认模型 | ✅   |
| HOST | 多 host 注册 + 会话绑定/切换；不做 per-task VM                                        | ✅   |

### P2：战略项（2–3 月+）

| 项      | 做法                                                             | 状态   |
| ------- | ---------------------------------------------------------------- | ------ |
| COMPARE | 同 prompt 多模型只读对比 + worktree 隔离竞赛 / 选优合并 / 清理   | ✅     |
| BOT     | 团队共享数字同事（人格/记忆/Who can ask/Home），不做单机个人 bot | ✅ MVP |
| SKILL   | 把已有 `oaw` CLI 包装成 skill，让外部 agent 接入，不重做 CLI     | ✅     |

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

| 事实                          | 说明                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| worktree 能力：CLI + 网关/Web | `oaw worktree` / `--worktree` / 子代理 `isolation: worktree` 保留；网关/Web 已实现 WT-01…09（导入、自动创建、`.worktreeinclude`、列表/清理/GC、前端对话框与徽标）。默认会话仍是普通目录。自动创建在未填 `baseRef` 时默认复制源工作树未提交改动、显式 `baseRef` 干净检出（已对齐 CLI）；默认目录为仓库旁 `.openawork-worktrees`；`POST /workspace/worktrees/gc` 提供过期自动 worktree 回收（保留分支、多重保护） |
| 生产编排是 `handoff`          | reception→pm1→pm2→executor/reviewer；`dispatch_package` 支持 `dependsOn` / `ownedPaths` / `[P]`；完成走 `submit_execution_result` / `submit_review` 硬契约；POOL 只读聚合任务池已落地                                                                                                                                                                                                                           |
| `packages/multi-agent` 未接线 | DAG/Orchestrator 是内存态，全仓无 `@openAwork/multi-agent` 生产 import（保持不做）                                                                                                                                                                                                                                                                                                                              |
| `catwalk` 不是评测            | 只是模型元数据注册表（contextWindow/价格）；多模型对比与隔离竞赛由 COMPARE 独立提供，不是 catwalk 的评测能力                                                                                                                                                                                                                                                                                                    |
| 移动端审批已完成，真机待验收  | 移动端权限审批与提问回复卡片、`/status` 双列表同步已落地；`always allow` 后置；`MOB-05` 真机验收仍待做                                                                                                                                                                                                                                                                                                          |
| 渠道 + Bot 产品层             | GitHub App webhook + 9 个聊天渠道；BOT 能力已落地 P0–P4（Bot CRUD / 记忆与历史版本 / Who can ask / Home / channel·schedule·github·webhook 触发器分发 / 自治调度（记忆整理、Look around、assign）/ 群聊室 / Bot 间请求 / 审计）。Linear / 通用事件连接器、Bot 模板与导入导出、跨机配对、团队会话接入 Bot 仍未做（P5 后续）                                                                                       |
| 远程 host：local/SSH 已可选择 | SSH 仍绑定在会话上；已新增 `GET /hosts` 聚合与 `POST /sessions/:id/host`（空闲会话本地↔SSH 切换、能力置灰、移动端只读）；桌面端 remote 仍是「整台网关指向远程 URL」，不可按会话绑定；无 per-task VM                                                                                                                                                                                                             |
| 写冲突防护（LOCK）与已知边界  | 会话级内容门已落地；SSH 不参与、>2MB 只用 stat、删除/重命名/批量删除路由未加门、`ast_grep_replace` 传目录不逐文件检查仍为已知边界                                                                                                                                                                                                                                                                               |

---

## 7. 决策默认值（已按此实现落地，待产品正式签收）

| ID   | 问题          | 默认                                                            | 状态                                                 |
| ---- | ------------- | --------------------------------------------------------------- | ---------------------------------------------------- |
| D-01 | 目标用户      | 代码团队 + 通用知识工作者并存；WT / COMPARE 优先级中等，P0 不变 | ✅ 按默认实施，未正式拍板                            |
| D-02 | worktree 路线 | 先导入，验证需求后再自动创建                                    | ✅ 先导入后自动创建，两者均已落地                    |
| D-03 | Bot 形态      | 团队共享版                                                      | ✅ 团队共享版 MVP 已落地                             |
| D-04 | 任务池        | 先只读聚合，不合并 dispatch 与 handoff                          | ✅ 只读聚合已落地                                    |
| D-05 | 移动端审批    | MVP 只做允许/拒绝，后置「总是允许」                             | ✅ MVP 仅允许/拒绝已落地；总是允许后置，仍需真机验收 |

---

## 8. 后续

- **计划内**：全部代码任务已完成并归档；仅剩 `MOB-05` 真机/模拟器验收。
- **可选深化（参考库对齐，不在原计划任务内）**：
  1. ✅ `oaw worktree` 语义补齐：WT-05 已支持 `copyUncommitted`（无 `baseRef` 默认复制源工作树未提交改动，显式 `baseRef` 干净检出）与 `POST /workspace/worktrees/gc`（过期/无工作丢失回收、保留分支）；
  2. ✅ BOT：`github` / `webhook` 触发器分发运行时与前端配置已落地；剩余 P5（Bot 模板 / 导入导出 / 跨机配对 / 团队会话接入 / Linear 等通用事件连接器）；
  3. ✅ COMPARE 隔离竞赛：记录持久化（`compare_competitions`，重启后可列/选优/清理，running 收敛为 failed）；实时成本预算熔断（`maxCostUsd`，按流 usage 事件累计、超限 abort 全部候选）；取消后自动清理（`cleanupOnCancel` 默认 true，false 保留）；
  4. 已知边界收口：LOCK 的 SSH/删除重命名路由/大文件、HOST 的 remote-gateway 按会话绑定、MOB 的「总是允许」。
- 每次交付同步更新本文件的「现状校准」与执行记录。
