# PTC 重放缺陷（D1）：为什么修不好、以及唯一正确的修法

**状态：** ✅ **已实现（`node-vm` 基底）/ `bwrap` 降级重放**（2026-12-08）。开关 `OPENAWORK_PTC_PARKED_RUN=1`，默认关。落地记录与对本文草案的两处修正见 §8。
**影响面：** `run_code` 的副作用重复执行 —— 会**重复写文件**，属正确性缺陷
**相关代码：** `services/agent-gateway/src/tools/sandbox/handlers/code.ts`、`tools/sandbox/sub-call-identity.ts`

## 结论

当前实现里 **D1 无法靠调参或收紧判据修好**。唯一正确的修法是「审批暂停后**不重放**代码」，
而这需要在两次 HTTP 请求之间保活一次执行。本文给出该机制的设计与风险，供后续实现。

已落地的缓解只有一条：把「副作用调用的参数必须确定」写进工具描述与暂停消息
（模型读得到），并有用例钉住（`__tests__/tools/code-run.test.ts` 的
「副作用参数确定性约束」）。它降低发生率，**不消除缺陷**。

## 问题：精确的触发时序

会话循环活在**单次 HTTP 请求栈**里，所以子调用撞审批时只能返回：

1. 模型发起 `run_code`，脚本执行到 `await tools.write({ path: 'out.md', ... })`
2. `write` 需要批准 → `pendingPermissionRequestId` 冒泡 → **整个 `run_code` 返回**，
   `calls[]` 里留下 `{ tool: 'write', status: 'pending' }`
3. 用户批准。网关重新派发这条 `run_code`（`blocked-tool-call-resume`），
   `executionContext.resumeCompletedSubCalls` 带上「上一轮**已完成**的子调用」
4. `run_code` **从头重跑**整段代码：
   - 已完成的子调用按「工具名 + `sha256(stableStringify(params))`」命中 `ResumedSubCallPool` → 跳过
   - 未命中的（待批准的 `write`）→ 真正执行

问题出在第 4 步的「命中」条件上：**指纹由参数推导，参数不稳定就必然不命中**。

```js
// 重跑时 `Date.now()` 变了 → 指纹变了 → 被当成「一次新调用」→ 副作用做第二遍
await tools.write({ path: `out-${Date.now()}.md`, content });

// 或：先读后写，读到的内容重跑时已变
const before = await tools.read({ path });
await tools.write({ path, content: patch(before) });
```

## 为什么「收紧指纹判据」修不好

想把「参数不同」识别成「同一个调用」，必须能区分两种情形：

| 情形                       | 表现                   | 应做的事             |
| -------------------------- | ---------------------- | -------------------- |
| A. 参数漂移（时间戳/随机） | 同一次意图，指纹不同   | **跳过**（不能重做） |
| B. 两个不同的调用          | 两次独立意图，指纹不同 | **执行**（必须做）   |

```js
await tools.write({ path: 'a.md', content: 'A' }); // 第 1 个，可能撞审批
await tools.write({ path: 'b.md', content: 'B' }); // 第 2 个，合法的新调用
```

池子里只有 `write#<hash(a.md)>`，当前调用是 `write#<hash(b.md)>`。从「不命中」这一个
信号看，A 与 B **完全不可区分** —— 跳过 B 会丢一次用户要求的写入，执行 A 会重复副作用。
任何基于参数比对的启发式（同名工具、路径前缀、相似度）都只是在两者之间挪动阈值，
必然在某一侧出错。

## 为什么「有副作用就拒绝继续」也修不好

看似更安全：重放时只要上一轮有过已完成的副作用，就直接报错让模型重新规划。
但它会**破坏上表情形 B**：`write(a.md)` 完成后 `write(b.md)` 撞审批 → 重放时
`b.md` 被拒绝执行。这是合法的、用户明确要求过的写入，被拒绝就是功能退化。

而这正是当前实现覆盖得最好的路径（同一脚本内多次写入），不能拿它换安全性。

## 唯一正确的方向：保活，不重放

把执行**移出请求栈**，让程序在审批期间保持挂起而不是被丢弃：

```
请求 1 ──→ 启动执行 ──→ 撞审批 ──→ 把执行「停」在注册表里，返回 pending
                                      │
用户批准 ─────────────────────────────┘
请求 2 ──→ 查到同一次执行 ──→ 投递「批准结果」──→ 程序从挂起点继续
```

关键点：**程序没有被重跑**，所以「参数是否漂移」这个问题**不再存在** ——
不需要指纹，不需要 `ResumedSubCallPool`，D1 从源头消失。

### 设计草案

**注册表**（`services/agent-gateway/src/tools/sandbox/parked-code-run.ts`）

```ts
interface ParkedCodeRun {
  toolCallId: string; // 键：与顶层 run_code 的 toolCallId 一致
  sessionId: string; // 清理用
  createdAt: number; // TTL
  /** 挂起时正在等待的子调用（供恢复时校验「批准的是同一次调用」）。 */
  pending: { tool: string; identity: string };
  /** 恢复入口：投递批准结果，拿回最终结论。 */
  resume(outcome: 'approved' | 'denied'): Promise<CodeRuntimeRunResult>;
  /** 丢弃：拒绝、超时、会话结束。 */
  dispose(): void;
}
```

**生命周期**

| 事件                    | 动作                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| 首次 `run_code`         | 无注册表条目 → 正常启动；撞审批时登记 `parked` 再返回                                      |
| 恢复（同 `toolCallId`） | 查表 → **命中**：投递结果继续；**未命中**：回退到当前重放逻辑，并在输出标 `replayed: true` |
| 用户拒绝                | `dispose()`，程序收到 rejected 调用                                                        |
| TTL 到期（建议 10min）  | `dispose()`，下一次恢复走重放回退                                                          |
| 会话结束 / 停止运行     | 按 `sessionId` 批量 `dispose()`                                                            |
| 网关重启                | 注册表为空 → 全部走重放回退（**必须保留**这条路径，否则恢复直接失败）                      |

**两条必须成立的不变量**

1. **双重恢复保护**：一次 `resume` 只能被调用一次（首次调用后立刻从表里摘除），
   否则同一程序会被投递两次批准结果。
2. **恢复前校验 `pending`**：请求里的 `pending` 指纹必须与注册表里的一致，
   防止「另一个待批准调用」误唤醒这次执行。

### 需要改动的文件

| 文件                               | 改动                                                  |
| ---------------------------------- | ----------------------------------------------------- |
| `tools/sandbox/parked-code-run.ts` | 新增：注册表 + TTL + 按会话清理                       |
| `tools/sandbox/handlers/code.ts`   | 入口先查表；撞审批时登记而不是丢弃                    |
| `tools/sandbox/code-runtime/*`     | 「可挂起」的 provider 语义（`run` 支持 yield/resume） |
| `session/*`（停止运行 / 删除会话） | 调用按会话清理                                        |
| 测试                               | 命中 / 未命中回退 / 双重恢复 / TTL / 拒绝 / 会话清理  |

### 风险与分期

- **默认关闭**：`OPENAWORK_PTC_PARKED_RUN=1` 才启用。挂起执行会占内存与执行资源，
  共享网关要先观察。
- **影子模式**：先只「登记 + 记录命中率」，不改变实际执行路径，用真实流量验证
  「恢复请求能否稳定命中」——命中率低说明 `toolCallId` 在恢复路径上不稳定，
  整个设计的前提就不成立，此时应当停手而不是强推。
- **验收标准**：① 上面「情形 B」的两次 `write` 在批准后都**恰好执行一次**；
  ② 带 `Date.now()` 路径的 `write` 在批准后**只执行一次**；③ 未命中回退路径
  仍与今日行为一致（含 `degradedCalls` 标记）。

## 明确不要做的事

- **不要提高副作用调用额度**来「绕过」审批 —— 那会让更多调用落在同一次尝试里，
  反而扩大需要重放的窗口。
- **不要用启发式指纹**（同名工具、路径相似度）：本文第三节已证明必然在某一侧出错。
- **不要在 handler 里读 DB 拿会话 metadata** 来判断「是否重放」—— 判定依据必须是
  `executionContext.resumeCompletedSubCalls` 与注册表，前者是唯一权威信号。
- **不要删除重放回退**：它是网关重启 / TTL 过期后的唯一兜底，删了会让恢复直接失败。

---

## 8. 落地记录（2026-12-08）

实现落在 `code-runtime/parked-run.ts`（注册表）与 `handlers/code.ts`（编排层拆分）。
开关 `OPENAWORK_PTC_PARKED_RUN=1`，**默认关闭**；仅 `node-vm` 基底生效。

### 8.1 对本文草案的两处修正

**修正 1：执行体独立于请求，而不是保活 handler。**

草案写 `resume(outcome): Promise<CodeRuntimeRunResult>`，隐含「handler 的 Promise 跨请求存活」。
实际 handler 必须返回 `ToolCallResult`，不能跨请求。落地形态是：

- `handleCodeRunTool` 只做编排（查表 / 新建停放 / 走旧路径）；
- 真正的执行在 `executeCodeRun(ctx, controls)` 里，作为**独立 async 任务**由注册表持有；
- 撞审批时 `controls.awaitApproval()` 把 pending 结果交给请求 1 后挂起；
- 恢复请求 `take` 到条目 → 投递 → `await body` 拿最终结论。

**修正 2：按基底分叉，`bwrap` 不在本期范围。**

`OPENAWORK_PTC_RUNTIME` 有两个基底，保活成本差一个量级：

| 基底              | 现状                            | 结论                                                                       |
| ----------------- | ------------------------------- | -------------------------------------------------------------------------- |
| `node-vm`（默认） | 同进程，`createContext` per run | 本期覆盖                                                                   |
| `bwrap`           | `spawn` 一次跑完即 `SIGKILL`    | 需改成常驻进程 + 帧协议 resume，独立立项；当前降级重放并标 `replayed:true` |

### 8.2 新增的第三条不变量（INV-3）

草案只有「双重恢复保护」与「恢复前校验 pending」两条。落地时补了第三条：

> **`dispose()` 必须能打断 body** —— reject 挂起点，让执行体在下一次子调用处快速失败。

只从表里删掉而不打断，程序会继续跑完并继续产生副作用。这比 D1 本身更隐蔽：
D1 至少留下 `calls[]` 痕迹，而「表里没有、程序还在跑」没有任何信号。

另外，草案的 INV-2（「校验 pending 指纹防止误唤醒」）在当前协议下**做不到**：
恢复请求只带 `toolCallId`，不带 `permissionRequestId`，无法比对「批准的是不是同一次子调用」。
落地口径收窄为**存在性校验**：`take` 要求 `pending` 存在，执行体已越过审批点时返回
`undefined` 并回退重放。这是当前协议能给到的最强保证。

### 8.2.1 实施中又修正的两处（草案完全没覆盖）

**① 多审批点：条目不能在 `take` 时摘表。**

草案的 INV-1 是「命中即摘表」，隐含假设「一次执行只撞一次审批」。但脚本里两个
`write` 各撞一次是常见形态。摘表会让第二个恢复请求找不到条目，而第一个恢复请求
挂在 `await body` 上**直到 HTTP 超时**；同时另一条恢复请求走重放路径 —— 两个执行体
并存。这是一个会让请求挂死的缺陷，不是理论风险。

落地形态：

- 条目保留到 body 真正结束（`tracked` 的 `then` 才 `entries.delete`）；
- `awaitApproval` 的 `finally` 清空 `resolveGate`，因此「**投递**只生效一次」——
  INV-1 的口径从「摘表」收窄为「投递」；
- 新增 `nextSignal()`：恢复请求也等信号，body 又撞下一个审批时能拿到新的 `pending`
  并返回，而不是傻等 body。

回归：`__tests__/tools/parked-run.test.ts` 的「两次 write 各撞一次审批，两个恢复请求
都能返回，代码仍只跑一遍」。

**② 拒绝：必须按 `permissionRequestId` 主动丢弃。**

`replayBlockedToolCalls` 的 `replayCalls` 只在**批准**路径填充，所以用户拒绝后不会
有任何请求回来唤醒挂起的执行。不主动丢弃就只能等 TTL（10 分钟），期间占住一个
vm context 与一个并发名额（上限 8）—— 连续拒绝几次就会把后续执行全部挤到重放路径，
那是功能退化而不是等价降级。

`ParkedRunPending` 因此带 `permissionRequestId`；`routes/permissions.ts` 的 reject
分支（**含级联 reject**）调用 `disposeParkedRunsByPermissionRequests`。只按
`pending.permissionRequestId` 匹配 —— 执行体已越过审批点时 `pending` 为 `undefined`，
此时它正在跑或已跑完，不该被拒绝事件误杀。

回归：同文件的「命中挂起条目并打断执行体」与「执行体已越过审批点时不被误杀」两例。

### 8.3 技术前提验证（T-02 spike）

`src/verification/verify-parked-code-run.ts` 验证三件事，全部通过：

| 编号 | 断言                                                  | 结论 |
| ---- | ----------------------------------------------------- | ---- |
| a    | 独立 async 任务跨两次 HTTP 请求存活                   | ✅   |
| b    | `node:vm` 内 async 函数跨请求恢复（且仍是独立 realm） | ✅   |
| c    | `dispose()` reject 后 body 内后续步骤不再执行         | ✅   |

跑法：`bun run verify -- src/verification/verify-parked-code-run.ts`。

### 8.4 T-01 裁决操作指引（开关从 0 到 1 的唯一门禁）

影子探针（`parked-run-shadow.ts`）已随本次改动内置，**只在旧路径撞审批时记录**。
parked 路径不记 —— 它的恢复不经过 `executeCodeRun` 收尾（`consumePendingCodeRun`
在那里），标记永远不会被消费，只会留下一条 10 分钟才过期的残留，把
`readShadowMarkerCount` 的诊断值虚高并让命中率统计失真。该行为有用例钉住：
`__tests__/tools/parked-run.test.ts` 的「parked 路径撞审批不记录探针标记」。

**第 1 步：确认有流量。** 网关日志走 stdout（`index.ts` 的 `logger: { level }`，
未配 transport），所以要看你部署侧怎么收集：

```bash
# 容器
docker logs <gateway-container> 2>&1 | grep -c "parked-run 影子命中"
# systemd
journalctl -u <gateway-unit> --since "-7 days" | grep -c "parked-run 影子命中"
# 重定向到文件
grep -c "parked-run 影子命中" /path/to/gateway.log
```

**第 2 步：裁决。**

| 结果                       | 动作                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| ≥ 1 条命中                 | 前提成立 → 可设 `OPENAWORK_PTC_PARKED_RUN=1`，先单实例观察 `parked:true` 与 `replayed:true` 的比例 |
| 0 条命中                   | **停手**。把本文状态改回「已知限制 + 缓解措施已落地」，T-02…T-07 标 `cancelled`；开关保持关闭      |
| 有 `run_code` 但从未撞审批 | 说明 D1 的真实影响面极小 → 同样停手，且不必再排期                                                  |

**第 3 步（附带判据）：统计撞审批次数。** 日志里 `pending-approval` 的出现次数就是
D1 的暴露面。若这个数本身极低（例如一周 < 5 次），**即使有命中，D1 也应从 P0 降为 P2** ——
修它换不来可感知的收益，而 parked-run 带来的内存与并发复杂度是实打实的。

### 8.5 仍未做

- **`bwrap` 保活**：见 §8.1 修正 2。

---

## 9. 附：REPL 重评判据（唯一口径）

`run_code` 维持**请求级一次性执行**，不做 REPL / kernel / 状态保留。重开这个决策需要
三条**同时**成立：

| 编号 | 判据                                                         | 数据来源                                           |
| ---- | ------------------------------------------------------------ | -------------------------------------------------- |
| R-01 | 跨轮 preamble 指纹重合比例 ≥ 30%                             | `preamble-repeat.ts` 的 `ptc-preamble-repeat` 日志 |
| R-02 | 有可复现的失败案例，证明「一次性执行」导致任务失败或显著劣化 | 用户侧反馈 + 复盘                                  |
| R-03 | parked-run 已落地并稳定运行 ≥ 1 个发布周期                   | 发布记录                                           |

R-01 的口径：`extractReadOnlyPreamble` 取**开头连续的只读调用**序列（遇到第一个
非只读工具即停），与同会话上一轮比对取最长公共前缀 `L`；`L ≥ 1` 时打一条日志并带
`prefixLen` / `previousLen` / `currentLen`。同一 `toolCallId` 的重放不算新的一轮。

阈值 30% 允许在首次统计后校准**一次**并留下依据；定档后不再动。

理由（为什么不直接做 REPL）见 `.agentdocs/workflow/261208-PTC执行模型演进方案.md` §2.3：
额度账本与审批语义都绑定「一次批准 = 一次有限能力」，kernel 常驻必然破坏其一；
且 kernel 状态不可重建，网关重启即丢且无兜底。
