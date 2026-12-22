# 只读多模型对比（COMPARE）

- **日期**: 2026-12-15
- **状态**: CMP-01…06 全部已实现（只读对比 + 隔离竞赛 / 选优合并 / 清理）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)

---

## 1. 目标与边界

同一 prompt 并发发给多个用户已配置的模型，支持两种模式：

- **只读对比（CMP-01…04）**：不写工作区、不创建会话、不调用任何工具；响应带
  `readonly: true` 与说明 `note`。复用既有 Provider 层（`getCatalog` /
  `getProviderForSelection` / `resolveModelRouteFromProvider` / `runUpstreamGenerate`）。
  不同模型的 system prompt / 工具面未对齐，结果仅作参考，UI 明示。
- **隔离竞赛（CMP-05）**：同一任务在各自独立的 git worktree / 独立会话中执行，产出
  各自 diff；人工选优后提交候选分支并合并回主仓库，未选中的 worktree 可一键清理。

---

## 2. API（`routes/compare.ts`）

| 方法 | 路径                          | 说明                                                                                                                                                                                                                    |
| ---- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET  | `/compare/models`             | 可选模型列表（只列 `enabled` provider 与未禁用模型）：`providerId / modelId / modelLabel / providerName / providerType / inputPricePerMillion / outputPricePerMillion / contextWindow / maxOutputTokens`，以及 `limits` |
| POST | `/compare/run`                | 同一 prompt 并发调用 1–4 个候选；返回 `run`                                                                                                                                                                             |
| POST | `/compare/runs/:runId/cancel` | 取消进行中的 run（按当前用户隔离）                                                                                                                                                                                      |

`POST /compare/run` body：

```json
{
  "runId": "client-generated-id",
  "prompt": "解释一下闭包",
  "system": "可选 system prompt",
  "candidates": [{ "providerId": "p1", "modelId": "m1" }],
  "temperature": 1,
  "maxOutputTokens": 1024,
  "timeoutMs": 30000,
  "maxCostUsd": 2
}
```

限制：prompt ≤ 20,000 字符、system ≤ 32,000、候选 1–4 个、`timeoutMs` 1,000–120,000、
`maxOutputTokens` ≤ 4,096。响应 `run.candidates[]` 每项包含：

`status: ok | error | timeout | cancelled`、`text`、`error`、`durationMs`、`inputTokens` /
`outputTokens` / `totalTokens`、`tokensEstimated`、`costUsd`（实际按价格计算，未知为 null）、
`estimatedCostUsd`（预检估算）。

---

## 3. 并发 / 超时 / 取消（CMP-01、CMP-03）

- `executeCompareRun` 使用 `Promise.all` 并发调用每个候选，**每个候选独立 try/catch**：
  一个模型抛错 / 超时 / 取消不会影响其它候选结果。
- 每个候选有独立 `AbortController` + 计时器（`timeoutMs`），到点 abort 并落为 `timeout`；
  即使注入的 runner 忽略 signal，`awaitWithAbort` 也保证候选按时收口（底层 promise 挂
  rejection handler 防未处理拒绝）。
- 整个 run 的 `AbortController` 存入进程内 `activeCompareRuns`（key `userId + runId`），
  `cancelCompareRun` 触发后所有未完成候选落为 `cancelled`（文案「已取消」）；外部 `signal`
  也可中止。run 结束（含异常）在 `finally` 移除登记，同 `runId` 重入返回 409
  `compare_run_conflict`。进程重启不保留取消状态（对比是无状态同步请求）。

---

## 4. 成本预估与上限（CMP-04）

- 估算 token：`ceil((system + prompt).length / TEXT_CHARS_PER_TOKEN)`（共享常量 4）；
  预估输出按 `maxOutputTokens`（默认 1024，上限 4096）。
- 单候选有完整输入/输出价格时用 `calculateTokenUsageCost` 算出 `estimatedCostUsd`；
  缺价格则为 null，`run.costEstimateComplete` 标出预估是否完整。
- 运行前汇总已知预估与 `maxCostUsd`（默认取环境变量 `OPENAWORK_COMPARE_MAX_COST_USD`，
  未配置为 2 USD）；**已知预估和超过上限时抛 `CompareCostLimitError` → HTTP 400
  `compare_cost_exceeds_limit`，不发起任何模型调用**。缺价格候选不阻断但会标记不完整。
- 实际成本按用量事件返回的 token（若上游不回 usage 则用字符/4 估算并标 `tokensEstimated`）
  与同价格计算；`actualTotalCostUsd` 为已知成本之和。

---

## 5. 前端（CMP-02）

- 页面：`apps/web/src/pages/compare/ComparePage.tsx`（路由 `/compare`，导航 rail / 顶部导航「模型对比」）。
- 交互：Prompt / 可选 system；模型多选（最多 `limits.maxCandidates`、显示 provider 与单价）；
  成本上限 / 单模型超时 / 最大输出 token / temperature 可调；运行中显示「取消运行」调用取消接口。
- 结果：按卡片并排展示模型、状态、耗时、token、实际/预估成本；以第一个成功输出为基准，
  使用 `compare-diff.ts` 的 LCS 行级 diff 高亮新增（+ 绿）/ 删除（- 红）行；超过 400 行
  退回纯文本。只读对比**不产生 worktree diff**。

---

## 6. CMP-05 隔离竞赛

实现：`services/agent-gateway/src/compare/isolated-competition.ts` +
`routes/compare.ts`（`/compare/competitions*`）。

### 6.1 接口

| 方法 | 路径                                | 说明                                                                                                                                                                                          |
| ---- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST | `/compare/competitions`             | 启动隔离竞赛（**202** `{ ok, competition }`）。body：`{ repoRoot, prompt, system?, candidates:[{providerId,modelId}], baseRef?, timeoutMs?, permissionMode?, maxCostUsd?, cleanupOnCancel? }` |
| GET  | `/compare/competitions?limit=`      | 当前用户最近竞赛列表（持久化 + 进程内合并，按创建时间倒序，最多 50 条）                                                                                                                       |
| GET  | `/compare/competitions/:id`         | 竞赛详情与候选状态 / diff / 合并结果（非归属 404）                                                                                                                                            |
| POST | `/compare/competitions/:id/cancel`  | 取消进行中的竞赛（abort 全部候选信号），`{ cancelled, competition }`；默认收敛后自动清理候选 worktree（`cleanupOnCancel=false` 可关闭）                                                       |
| POST | `/compare/competitions/:id/choose`  | 选优并合并：`{ candidateId, cleanupUnselected?, commitMessage? }` → `{ merged, competition, removedCandidateIds, keptCandidateIds, errors }`                                                  |
| POST | `/compare/competitions/:id/cleanup` | 清理 worktree：`{ keepCandidateId?, includeChosen? }`；默认保留已选中的候选（未选优则清理全部），其余强制移除 worktree 并删除候选分支                                                         |

`/compare/models` 的 `limits` 额外返回 `competitionMaxCandidates`（4）、
`competitionDefaultTimeoutMs`（10 分钟）、`competitionMaxTimeoutMs`（60 分钟）、
`competitionMaxActivePerUser`（默认 2，`OPENAWORK_COMPETITION_MAX_ACTIVE_PER_USER` 可覆盖，
1–10）。

### 6.2 执行流程

1. 启动前校验：候选 1–4 个去重、`repoRoot` 在允许工作区且是 git 仓库（收敛到 main worktree /
   common dir）、`baseRef` 可解析为 commit、当前用户进行中竞赛数未达配额（超限 409
   `competition_active_limit`）；
2. 每个候选并发执行：`provisionWorktree`（WT-05：`git worktree add -b
openawork/competition-<id>-cand-N` + `.worktreeinclude`）→ 创建独立会话（metadata
   `source:'compare_competition'` / `competitionId` / `candidateId` / `workspace` /
   `workingDirectory` / `permissionMode`）→ 调用 `runSessionInBackground`（请求带
   `providerId` / `model` / `systemPrompt`）。启动时把 `baseRef` 解析成固定 `baseCommit`
   供全部候选取用，避免启动窗口内主仓库 HEAD 变化导致候选基线不一致；
3. 每候选独立 AbortController + 超时计时器；单候选失败 / 超时映射为 `failed` / `timeout`，
   不影响其它候选；取消竞赛 abort 全部候选并收敛为 `cancelled`；
4. 每候选结束后在该 worktree 里 `git add -A`（排除 `.worktreeinclude` 的 `shared:`
   共享目录链接，避免把依赖软链接收进候选改动）后，相对 `baseCommit` 收集 `git diff --cached`
   的 numstat / name-status / patch（文件数上限 200、patch 上限 300k 字符，超限标记截断），
   因此候选自己执行过 `git commit` 的改动也会完整出现在 diff 中；并读取最终 assistant 文本
   作为 `resultText`；
5. 全部候选结束后，只要至少一个 `completed` 则竞赛 `completed`，否则 `failed`；
6. **实时成本预算熔断**（`maxCostUsd`，可选）：默认 runner 监听会话流 `usage` 事件，按候选
   模型单价（`inputPricePerMillion` / `outputPricePerMillion`）累计每候选 `costUsd` 与
   竞赛级 `totalCostUsd`；累计超过 `maxCostUsd` 时立即 abort 全部运行中候选，候选标记
   `failed`（error「竞赛成本预算已耗尽」），竞赛收敛为 `failed`。模型缺价格时该候选成本
   记为 `null`（不参与熔断）；`maxCostUsd` 非法（≤0）时启动前 400。
7. **取消后自动清理**：`cleanupOnCancel` 默认 `true`，竞赛收敛为 `cancelled` 且在
   `runCompetition` 内（`entry.done` 之前）直接清理全部候选 worktree / 分支并记录
   `worktreeCleanedAt`；传 `false` 时保留供用户手动 `cleanup`。

候选权限档位默认 `yolo`（无人工在场，避免工具审批停滞）；可显式传 `auto-edit` / `ask`。
**注意**：隔离仅限文件修改（独立 worktree）；会话仍拥有该用户权限，bash 等工具不受
worktree 边界限制，文档与 UI 应提示成本与风险。已知边界：网关自身的 diff 收集与合并
暂存会排除 `.worktreeinclude` 的 `shared:` 共享目录链接，但若候选在运行中自行
`git add -A` 并 commit 了这些链接，该提交仍会保留在候选分支上（需人工审查时留意）。

### 6.3 选优合并与清理

- `choose` 前置条件：竞赛非运行中、候选 `completed` 且 worktree 未被清理、未选择过其它候选；
- **主仓库无未提交改动**（`git status --porcelain --untracked-files=no` 为空），否则 409
  `competition_workspace_dirty`；
- 在候选 worktree 提交改动（`git add -A` 同样排除共享目录链接；仅在相对 `HEAD` 有
  暂存改动时 `git -c user.name/email commit --no-verify`；候选自行 commit 或重试时
  通过 `git diff --name-only <baseCommit> HEAD` 识别已有提交而不误判为无改动；真正无
  改动时 `mergeStatus:'no_changes'`），再在主仓库
  `git merge --no-gpg-sign --no-edit <branch>`；失败时先查询未合并文件
  （`git diff --name-only --diff-filter=U`）判定冲突，再执行 `git merge --abort` 回滚
  主仓库，返回 409 `competition_merge_conflict` / `competition_merge_failed`，**绝不
  留下半合并状态**；已生成的候选分支提交会保留，解决阻碍（如未跟踪文件冲突）后可重试
  合并；
- 成功后记录 `chosenCandidateId / mergedAt / mergeCommit / mergeStatus / mergeNote`；重复选择
  其它候选 409 `competition_already_chosen`；
- `cleanup` 对非保留候选执行 `git worktree remove --force`（失败回退 `rm` + `prune`）并
  `git branch -D <branch>`，记录 `worktreeCleanedAt` / `cleanupError`；已清理的候选不可再合并；
- **操作为两层互斥**：进程内 `activeCompetitionOperations` + 仓库 git common dir 下
  `openawork-compare-locks/<sha256(key)>.lock` 的跨进程锁文件（多个 gateway 共享同一仓库
  时也互斥）。锁 key 为 `competition:<id>` 与 `repo:<repoRoot>`，冲突立即 409
  `competition_operation_in_progress`（不排队）；锁文件记录 pid/host，同机 pid 已死或
  跨机 mtime 超 10 分钟视为陈旧可接管，释放只删自己的锁；仓库无法定位 `.git` 时降级为
  仅进程内互斥；
- **记录持久化**：`compare_competitions`（`id / user_id / status / created_at / updated_at /
record_json`，按 `user_id, created_at DESC` 索引）。每次状态变化（start、候选状态
  迁移、完成、cancel、choose、cleanup）upsert 快照 JSON；进程内 Map 仍作热路径缓存。
  重启后 `GET` / `choose` / `cleanup` 自动从库中恢复记录（worktree / 分支 / 候选会话本就
  在磁盘与 `sessions` 表里），可继续选优合并与清理。重启前仍为 `running` 的记录已无执行
  循环，读到时收敛为 `failed`（候选同样收敛）并写回库，**不自动重跑**。
  终态记录超过 50 条时同步删库（与内存裁剪同一时机）。

### 6.4 前端

`apps/web/src/pages/compare/ComparePage.tsx` 增加「只读对比 / 隔离竞赛」模式切换：
竞赛模式填写 repoRoot、baseRef、超时、权限档位并复用候选模型选择；启动后每 1.2s 轮询
进度，可取消、切换最近竞赛；`CompetitionPanel.tsx` 展示候选卡片（状态、耗时、分支 /
worktree 路径、候选会话入口、结果文本、文件 diff 与可折叠 patch），支持勾选「合并后自动
清理未选中 worktree」、选优合并（确认弹窗）、一键清理未选中 worktree。标签与可选判定在
`competition-page-model.ts`。

---

## 7. 测试（CMP-06）

- `services/agent-gateway/src/__tests__/compare/model-compare-routes.test.ts`（8 例）：
  模型清单过滤 disabled；并发结果/单候选失败/估算 token；单候选超时不影响其它；
  `cancelCompareRun` 取消；成本超限拒绝且不调模型；缺失模型候选返回 error；
  路由转发与 400/401 契约。
- `services/agent-gateway/src/__tests__/compare/isolated-competition.test.ts`（18 例）：
  独立 worktree/会话/diff 收集与选优合并 + 清理未选中；单候选失败隔离；单候选超时；
  取消与清理；主仓库脏 / 合并冲突拒绝且 `merge --abort` 保持原状；进行中配额上限；
  候选自行 commit 的 diff 与合并；`.worktreeinclude` 共享链接不计入 diff/合入；合并
  失败后解决阻碍可重试合并；另一进程持有该仓库操作锁时 choose/cleanup 返回 409；
  重启后持久化记录可列/查/选优/清理（含选优结果落库）；重启后仍 running 的记录收敛
  为 failed（候选同收敛）且写回库；运行中累计成本超 `maxCostUsd` 实时熔断全部候选；
  取消后默认自动清理 worktree（`cleanupOnCancel=false` 保留）；非法 `maxCostUsd` 400。
- `services/agent-gateway/src/__tests__/compare/competition-operation-lock.test.ts`（7 例）：
  git common dir 解析（主仓库 / linked worktree / 非 git）；同 key 冲突与释放后重用；
  多 key 中途冲突回滚；陈旧锁接管；不删他人接管的锁；非 git 降级。
- `packages/web-client/src/infra/compare.test.ts`（5 例）：列表 / 运行 / 取消路径编码 /
  错误归一 / 隔离竞赛启动/查询/取消/选优/清理端点。
- `apps/web/src/pages/compare/compare-diff.test.ts`（3 例）：行级 diff 与超限回落、候选 key；
  `competition-page-model.test.ts`（3 例）：状态标签、可合并判定、状态计数。
