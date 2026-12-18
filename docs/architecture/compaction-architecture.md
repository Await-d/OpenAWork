# 会话压缩体系架构

**状态：** 四层体系 + 溢出恢复 + 落库回放 + 前端消费全链路已实施在线。
**适用范围：** `services/agent-gateway/src/compaction/` + `session/session-compaction.ts` + `apps/web/src/components/conversation-runtime/messages/`。
**补充关系：** `docs/compaction-refactor-plan.md` 是当年的改造**计划书**（含实施状态表）；本文是落地后的**事实说明**，覆盖计划书没有的三块：实际落库形态、前端消费口径、并发与路由。

---

## 0. 一句话结论

压缩不是「一段摘要替换一段历史」，而是**一条四层级联 + 一组零 LLM 降级路径 + 一套按轮次滑动的阈值体系**。其中「摘要文本」只是 Layer 2 的产物；真正决定用户体感的是**尾部原文保留预算**、**溢出恢复的降级顺序**，以及**压缩后模型看到的历史如何回放**。

排障前请先记住三件事：

1. **实际在跑的主路径只有 Layer 2（LLM 摘要）+ Layer 3（反应式丢弃）+ 工具输出截断**。Layer 0 与 Layer 1 的生产默认都是关闭的（见第 2 节）。
2. **手动 `/compact` 与自动压缩用的不是同一套边界算法，也不是同一套模型路由**（见第 8 节）。
3. **同一张图在两条链路上被估成不同 token 数**（1600 / 1000），做容量推算时不能混用（见第 11 节）。

---

## 1. 参考库溯源

代码里可以逐条读到对齐声明。**不是单一参考库**，后人不必重复考证：

| 参考库                         | 承担的部分                                               | 证据位置                                                                                                    |
| ------------------------------ | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **OpenCode**（`sst/opencode`） | 触发阈值公式、尾部保留选择、工具结果剪枝语义             | `compaction-parity-contract.ts` 注释 `OpenCode parity`；`compaction-tail-budget.ts` 的 `select + splitTurn` |
| **Claude Code**                | 四层体系、微压缩、会话记忆压缩、九段摘要提示词、PTL 恢复 | `microcompact.ts` / `session-memory-compact.ts` / `compaction-prompt.ts` / `reactive-compact.ts` 头注释     |
| **oh-my-opencode**             | 上下文窗口探底（relay 只给 200K 而预设写 1M）            | `context-window-resolver.ts` 头注释                                                                         |

`context-window-resolver.ts` 要解决的问题值得单独记一句：模型预设的 `contextWindow`（如 Claude 的 1M）是**标称值**，很多中转渠道实际只支持 200K / 400K。若系统按 1M 判断，压缩触发太晚，上游直接返回 context-length 错误。因此需要「运行时探底 + 向下收紧」。

---

## 2. 四层体系与生产默认状态

| Layer | 模块                        | 调 LLM | 触发时机                             | **生产默认** | 总开关                                         |
| ----- | --------------------------- | ------ | ------------------------------------ | ------------ | ---------------------------------------------- |
| 0     | `microcompact.ts`           | 否     | 每轮 upstream 调用前                 | **关闭**     | `OPENAWORK_ENABLE_MICROCOMPACT=1`              |
| 1     | `session-memory-compact.ts` | 否     | 溢出恢复第 3 级                      | 依赖提取开关 | `OPENAWORK_ENABLE_SESSION_MEMORY_EXTRACTION=1` |
| 2     | `session-compaction.ts`     | **是** | 达阈值（预防性）/ 溢出兜底（最终级） | **开启**     | `compaction_policy_v1.auto`（默认 true）       |
| 3     | `reactive-compact.ts`       | 否     | 溢出恢复第 1 级                      | **开启**     | 随溢出路径                                     |

### Layer 0 为何默认关闭

`microcompact.ts` 的 `isMicrocompactEnabled()` 注释写得很直接：

> 参考库 opencode v2.0.15 **没有**每轮剪枝：工具结果在**写时**截断（2000 行 / 50 KiB，全文落盘），历史保持**只追加**，只在接近上下文上限时整体压缩一次。本仓此前的 microcompact 会在每轮滑窗改写**历史靠前**的工具结果字节，导致每次剪枝都打断 prompt-cache 前缀（子代理等工具密集场景实测连续多轮 0 命中），且剪枝边界随轮次滑动 → 缓存命中率在 10%~90% 之间来回跳。

机制细节见 5.1。**不要**因为「省 token」把它打开而不接受缓存代价。

### Layer 1 为何默认关闭

> 参考库 opencode v2.0.15 **没有**会话记忆提取这一层（其辅助 LLM 调用只有 title / compaction / generate）；该机制源自 Claude Code 的分层压缩设计。

---

## 3. 阈值：唯一公式

`compaction-parity-contract.ts` 的 `resolveCompactionThreshold` 是全部阈值判定的唯一入口：

```
contextWindow           = min(用户挡位 ?? 模型预设 ?? 128_000, 运行时探底值)
outputReserve           = min(modelMaxOutputTokens, 8_000)          ← 必须留给回复的空间
effectiveContextWindow  = contextWindow − outputReserve             ← 可用请求预算（窗口上限）
buffer                  = max(用户配置 buffer ?? max(8%, 8K), outputReserve)
referenceThreshold      = contextWindow − buffer                    ← 默认触发点（≈92%）
autoCompactThreshold    = min(referenceThreshold, percentageThreshold, ratioThreshold)
```

四个可调项，最终取 `min`：

| 项                    | 来源                                       | 取值                   | 方向                           |
| --------------------- | ------------------------------------------ | ---------------------- | ------------------------------ |
| `autoCompactBuffer`   | `compaction_policy_v1.buffer`              | `"20%"` 或正整数 token | **可前可后**（受输出预留约束） |
| `percentageThreshold` | 环境变量 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | 1–100（百分比）        | 只能提前                       |
| `ratioThreshold`      | 模型级 `autoCompactThresholdRatio`         | 0 < x < 1              | 只能提前                       |
| `referenceThreshold`  | 公式默认                                   | —                      | 基准                           |

`buffer` 是唯一能把触发点**推后**的项：`percentage` / `ratio` 与默认值取 `min`，设得再大也压不过默认的 92%。

窗口来源优先级：**会话级挡位 > 模型级挡位 > 模型预设 > 128K 兜底**，再与运行时探底值 `Math.min`。

> **触发点与窗口上限是两个概念，不可混用。** `effectiveContextWindow` 是「窗口减去必须留给回复的空间」，是请求预算的上限；触发点由**预留余量 `buffer`** 决定，默认 `max(8%, 8K)`，200K 窗口落在 **184K（92%）**。
>
> 此前把 `effectiveContextWindow` 直接当触发点，等于把「输出预留」误当成「提前压缩的余量」——`maxOutputTokens` 越小时触发越晚（200K / 8K 输出时落在 96%），现场表现就是「快爆满才压缩」。
>
> 余量不得小于输出预留，否则「提前压缩」会把回复空间吃掉。**这也意味着 92% 必须与 `MAX_SUMMARY_OUTPUT_TOKENS = 8K` 同时成立**：沿用旧的 20K 输出预留会在 200K 窗口上把支点压回 90%（`max(16K, 20K) = 20K`）。

计数口径（`normalizeCompactionUsage`）：

```
inputTokens  = input + cacheRead + cacheWrite      // cacheTokensAreSeparate === false 时不重复计 cache
outputTokens = output + reasoning
totalTokens  = inputTokens + outputTokens
```

---

## 4. 比例与常量总表

### 4.1 尾部原文保留（`compaction-tail-budget.ts`）

| 常量                                       | 值        | 备注                                   |
| ------------------------------------------ | --------- | -------------------------------------- |
| `MIN_PRESERVE_RECENT_TOKENS`               | 10_000    | 夹取下限                               |
| `MAX_PRESERVE_RECENT_TOKENS`               | 40_000    | 夹取上限                               |
| `DEFAULT_AUTOMATIC_PRESERVE_RECENT_TOKENS` | 13_000    | 未配 `autoCompactTargetRatio` 时的默认 |
| `DEFAULT_AUTOMATIC_TAIL_TURNS`             | 4         | opencode 原值 2，自动路径显式放大到 4  |
| `autoCompactTargetRatio`                   | 0 < x < 1 | 乘 `contextWindow` 后夹到 10K–40K      |

### 4.2 摘要调用预算（`compaction-llm.ts`）

压缩请求本身是链路上最大的一次请求（它读的正是接近窗口上限的历史），因此有**独立预算**：

| 参数           | 公式                                                               |
| -------------- | ------------------------------------------------------------------ |
| 输出上限       | `min(route.maxTokens, 8_000, max(1_024, 窗口 × 0.15))`             |
| 输入单批上限   | `max(min(4_000, 窗口×0.5), 窗口 × 0.6 − 输出 − 2_000)`             |
| 超预算处理     | map-reduce 贪心分批（`splitConversationForCompaction`）            |
| 超时（单批）   | 120s（`OPENAWORK_COMPACTION_TIMEOUT_MS` 可覆盖，夹取到 600s 上限） |
| 超时（总截止） | 单批 × 批次数，被 `MAX_COMPACTION_LLM_TIMEOUT_MS = 600s` 夹住      |
| 帧间隔超时     | 单批 × 75%，夹在 `[30s, 180s]`（默认 120s 单批 → 90s）             |
| 瞬时重试       | 2 次，500ms 指数退避封顶 8s                                        |
| 图片折算       | 1_000 tokens / 张                                                  |

### 4.3 各层次级阈值

| 机制                 | 阈值                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| 自动压缩预留余量     | `max(窗口 × 8%, 8K)`，且不小于输出预留（`COMPACTION_BUFFER_SHARE` / `COMPACTION_BUFFER_MIN_TOKENS`）       |
| Microcompact 剪枝    | 保护最近 **40K** 工具 token；可回收量 **> 20K** 才真剪；count 模式 20 / 保留 8；time 模式 60 分钟 / 保留 5 |
| Session Memory 提取  | 首次 **30K** tokens；后续 **≥15K tokens 且 ≥5 次工具调用**（AND）；单次 delta 预算 **20K**；输出上限 4_096 |
| Session Memory 压缩  | 保留下限 10K、至少 5 条含文本消息、上限 40K                                                                |
| Reactive（gap 已知） | 按 API 轮分组从头部丢，直到累计 ≥ token gap                                                                |
| Reactive（gap 未知） | 丢 **20%** 组数，至少留 1 组                                                                               |
| 工具输出激进截断     | 目标降到窗口 **50%**；单条 ≥ **500 字符**才截；最多 **20** 次                                              |
| 熔断                 | 连续失败 **3** 次即停自动压缩                                                                              |
| 请求级图片预算       | 触发 **25 MiB** → 淘汰到 **15 MiB**（`image-request-budget.ts`）                                           |

### 4.4 压缩设置（`compaction_policy_v1`，`compaction-policy.ts`）

```ts
{ auto: true, prune: true, recentMessagesKept: 6, buffer?: '20%' | number, reserved?: number }
```

`buffer` 是**自动压缩前预留的余量**：百分比字符串（`"20%"`，上限 99）或**正整数** token 数。`"100%"` 与 `0` 都被显式拒绝——前者等于「永不触发」（应改用 `auto: false`），后者会被 resolver 当「未配置」回落默认值，静默改配置比报错更难排查。`reserved` 已废弃，仅在 `buffer` 缺省且为正数时回退读取（历史行兼容）。

**`buffer` 与 `autoCompactThresholdRatio` 的分工**：`ratio` 只能把触发点**提前**（它与默认值取 `min`，设 0.9 在 200K 窗口下仍被默认的 184K 压住），想**推后**必须用 `buffer`（可大可小）。两者都不设时按默认 8% / 8K。

`prune` 生效时保留最近 **2** 个工具结果（`pruneMessagesForCompaction` 的 `keepRecentToolResults` 默认值）。

设置 API 已由 `routes/settings-model-routes.ts` 提供：`GET /settings/compaction` 返回
`{ settings }`，`PUT` 接受同一策略对象并返回 `{ settings }`。PUT 使用严格对象校验，
未知字段与无效余量返回 400；两端都要求认证，并以 JWT `sub` 隔离 `user_settings` 行。
旧记录中的 `reserved` 仅用于读取兼容：当 `buffer` 缺省且 `reserved > 0` 时映射为
`buffer`，新客户端保存时不再写 `reserved`。Web 端必须通过
`@openAwork/web-client` 的 SettingsClient 访问该 API。

---

## 5. 各层算法

### 5.1 Layer 0 — Microcompact

插入点在 `routes/stream-model-round.ts`：`filterCompacted` → `toModelMessages` → **microcompact** → `boundInlineImages`。即**每轮 upstream 调用前都会重算**。

实际生效的只有 **prune 模式**（从末尾往前扫）：

```
跳过当前用户轮（userTurnsSeen < 2）
  → 累计工具 token，前 40K 受保护
  → 超出后收集可回收项（引用形态更短才收）
  → 可回收总量 > 20K 才真正清空
```

`resolveToolContextPolicy()` 当前**恒返回 DEFAULT**，其中 `maxTotalToolCostChars = Infinity`，所以 `config.maxOutputChars` 实际是 `Infinity` —— **「budget 触发模式」等于不可用**。

#### 为什么它会打断 prompt-cache（这也是它默认关闭的根本原因）

「最近 40K」是**相对当前位置**的窗口。第 N 轮覆盖的集合 A，在第 N+1 轮对话变长后变成 A′，A 里最老的那几条落到窗口外被清成引用形态。而 prompt-cache 的命中条件是「从序列开头逐 token 相同」——被改写的消息在历史**靠前**位置，一旦改写，从该点起的整个前缀全部失效。

命中率因此是**跳跃式**的而非渐变：

- 某轮新增内容少、窗口没跨过任何工具结果 → 前缀不变 → 高命中
- 一旦跨过一条 → 整段失效 → 接近 0 命中

两端来回跳，就是观测到的「10%~90% 抖动」。

代码为此设了一条显式不变量（`message/tool-output-reference.ts`）：

> 渲染期剪枝（microcompact）与持久化标记（`time.compacted`）必须产出**逐字节相同**的字符串，否则同一批消息会在「剪枝轮」和「标记生效的下一轮」被改写两次，每次都打断一次缓存前缀。因此该形态只能依赖 `toolCallId`（不能带 preview / 图片数量等剪枝期上下文）。

注意 microcompact **会写库**：`prunedToolCallIds` → `markToolPartsCompactedV2` 写入 `part.state.time.compacted`。它不是「渲染期只读」的。

### 5.2 Layer 1 — Session Memory

#### 提取器（`session-memory-extractor.ts`）

三重阈值：首次 30K tokens 触发；后续需**同时**满足「新增 ≥15K tokens」与「≥5 次工具调用」。

水位键 `lastSessionMemoryMessageId`，与内容分开存。增量选择的三种情形：

| 情形                                       | 行为                               |
| ------------------------------------------ | ---------------------------------- |
| 无水位（首次）                             | 从会话开头取，受 20K 预算约束      |
| 有水位但**在当前列表里找不到**（被压缩掉） | 回退到**有界尾部窗口**，不重发全量 |
| delta 超 20K 预算                          | 取 delta 的**最老一段**            |

「取最老一段」这个方向是唯一正确的：

| 策略                              | 结果                             |
| --------------------------------- | -------------------------------- |
| 取最新一段 + 推进到最新           | 中间段**永久丢失**               |
| 取最老一段 + 推进到最新           | 中间段仍丢（推进越过未发送部分） |
| **取最老一段 + 只推进到该段末尾** | 剩余部分下次按顺序续上 ✅        |

模板是 7 段 markdown：用户目标 / 关键决策 / 已完成 / 进行中 / 重要文件 / 错误与修复 / 用户偏好与约束。

**它没有「下一步」章节**——这正是它只能记进 `lastCompactionDerivedSummary`、**绝不能**覆盖 `lastCompactionLlmSummary` 的原因（否则下一次 LLM 压缩会拿它当锚点续写，多轮后退化成纯历史罗列）。

提取是 fire-and-forget、调用方不传 `signal`，所以必须自带 120s wall-clock 超时；否则「连上但不响应」的上游 socket 会连同 in-flight buffer 泄漏到进程结束。

#### 压缩器（`session-memory-compact.ts`）

用已提取的记忆充当压缩产物，零 LLM。保留段从末尾往前扩，直到同时满足「≥10K tokens」与「≥5 条含文本消息」，并以 40K 硬顶封住。

### 5.3 Layer 2 — Full Compact（LLM 摘要）

#### 提示词（`compaction-prompt.ts`）

采用 Claude Code 的**九段结构**：主要请求 / 技术概念 / 文件与代码 / 错误与修复 / 问题解决 / 全部用户消息 / 待办 / 当前工作 / 下一步。

但**主动砍掉了 `<analysis>` 草稿段**：那段在落库前会被 `stripAnalysisBlock` 整段丢弃，写它等于把输出 token 与延迟翻倍，而压缩调用有 120s 硬时限（`stripAnalysisBlock` 保留用于兼容历史输出）。

额外加了一个参考库没有的机制：**锚点更新模式**。已有 `previousSummary` 时把任务框成「更新锚点摘要」，旧摘要包在 `<previous-summary>` 里，让模型增量合并而不是从头重写（`executeSessionCompaction` 注释标注 `Mirrors opencode #23870`）。

#### 边界选择（两套并存，见第 8 节）

```
preserveRecentTokens > 0  →  selectTailByTokenBudget（opencode 的 select + splitTurn）
否则                       →  calculateKeepBoundary（按条数）
```

`selectTailByTokenBudget`：按「以 user 消息开头」切轮，从最新往前整轮纳入；超预算则在最后一轮内部找「仍能放下的最新切点」；单轮放不下且无法切分 → 整轮丢弃；边界先按 tool 配对对齐，再重新套一次预算。

`calculateKeepBoundary`：`messages.length - recentMessagesKept`，然后 `adjustBoundaryForToolPairing`（拆散的 tool_call/result 配对要往**后**挪边界，即多压一点）+ 保证保留段首条是 `user` / `system`。

#### 抽取式摘要（`buildDurableCompactionSummary`）

两重身份：**LLM 失败时的兜底产出**，以及 `durableSummary.structuredSummary`（写进压缩标记的正文）。全部字段靠启发式抽取，不调 LLM：

| 字段                | 取法                                 | 上限 |
| ------------------- | ------------------------------------ | ---- |
| `userGoals`         | 最后 N 条 user 消息                  | 3    |
| `assistantProgress` | 最后 N 条 assistant 消息             | 4    |
| `toolActivity`      | 按工具名聚合 `(ok)` / `(error)` 计数 | 全部 |
| `filesReferenced`   | 从 `modified_files_summary` 收集     | 8    |
| `latestUserRequest` | 最后 1 条 user                       | 1    |

单条文本截断到 220 字符。`collectCompactSummaryLines` 的做法是「倒着遍历 + `unshift` 正着插入」= **保留最新的 N 条不重复项，按时间正序输出**；方向反了会保留最旧的 N 条，摘要整体偏向会话开头。

增量靠 `coveredUntilMessageId`：找不到锚点时置 `effectiveExistingMemory = null` → 退化为全量重抽（**重置**记忆，不是丢弃）。`coveredUntilMessageId` 三级回退：`delta 末条 → 既有记忆锚点 → 全量末条`。

记忆合并语义（`mergeUniqueStrings`）：`userGoals` / `filesReferenced` 是**累积去重**（旧目标仍在），`latestUserRequest` 是**新值优先**。这符合语义——目标可以累积，而「最新请求」只有一个。

`signature` 决定 reservation 幂等，且它是**字符串拼接而非哈希**：

```
[previousCoveredUntilMessageId ?? 'none', coveredUntilMessageId, representedMessages, recentMessagesKept].join(':')
```

四段全部参与 → 任一段变化即视为新请求。`previousCoveredUntilMessageId` 参与的意义是让「同一覆盖位置的两轮不同前缀」能区分开。

最终落库文本（`renderPersistedCompactionMemory`）= 5 行元信息 + 5 个 section：

```
Durable session compaction memory (automatic compaction).
- Current omitted messages represented: N
- Recent verbatim messages kept: 6
- Total compaction passes: 3
- Cumulative summarized messages: 128
- Covered until message id: msg_xxx

User goals:
- ...
```

**这是给模型看的摘要，不是给用户的卡片**。用户看到的文案来自 `StreamCompactionChunk.summary`（如「已预防性压缩 N 条较早消息，保留 6 条近期消息。」）。

### 5.4 Layer 3 — Reactive Compact

按 API 轮分组（`groupMessagesByApiRound`），从头部丢组直到覆盖 token gap。gap 可解析时按实际差值丢；不可解析时丢 20%。至少保留 1 组。

剩余消息若首条是 `assistant`，会插入一条合成 user 消息（`reactive-compact-marker-*`）满足「首条必须是 user」的上游约束。这条消息**只存在于投影内存、永不落库**——任何把它当消息 id 持久化的地方都会得到悬空引用。

### 5.5 工具输出激进截断（零 LLM 降级）

`aggressiveTruncateToolOutputs`：把最大的工具输出换成占位符，把上下文拉回可用区间。配置 `{ targetTokenRatio: 0.5, charsPerToken: 4, minOutputSizeToTruncate: 500, maxTruncateAttempts: 20 }`。溢出恢复与「预防性压缩失败后的降级」走同一条路。

---

## 6. 溢出恢复的真实顺序

`automatic-compaction-orchestrator.ts` 的 `runOverflow`（注意与 `session-memory-compact.ts` 头注释里那份旧顺序不同）：

入口先分两类，**这是两条不同的路径**：

```
providerOverflow（上游真的拒绝了这个上下文：有 contextLimitError，或能解析出限制值）
  1. reactive 投影（按 gap 精确丢最老轮次）
  2. 工具输出激进截断
  3. session memory compact
  4. 熔断检查（连续失败 3 次）
  5. Full LLM compact
  兜底：lastResort 强投影（压到窗口 50%，每请求一次）

usage_overflow（只是用量达到 autoCompactThreshold，上游没报错）
  跳过 1、2 —— 直接
  3. session memory compact
  4. 熔断检查
  5. Full LLM compact
  兜底：lastResort 强投影
```

**为什么达阈值不能走 reactive**：`resolveModelRoundOverflow` 把「用量达到阈值」也返回 `overflow: true`，此时 `overflowTokenGap === 0`，`reactiveCompactByTokenGap` 会走「丢 20% 组」的兜底分支并**返回成功**——用户既看不到摘要，也真的丢了一段历史。参考库 opencode 的 `auto` 与 `overflow` 走的是同一条 LLM 摘要路径，没有这条 reactive 捷径。

无数字证据的路径（`providerOverflow && !discoveredLimit`）：用「本轮 usage → 本地估算」的 gap 重跑 1、2，再落 3、5。

关键取舍：**本地兜底不依赖上游报错能被解析出数字**。否则中转/非 OpenAI 渠道会整体跳面前两级、直接落到最重的 LLM 摘要——而它读的正是刚溢出过的全量历史，最不可能成功。代码注释直接点名这是「压缩很容易失败」的主路径。

token gap 的三级兜底：`解析值 → 本轮 usage → 本地估算`。

### 6.1 最后一档：终局兜底（`last-resort-compaction.ts`）

第 1~5 级都按「刚好拉回窗口内」计算。一旦某级估算偏乐观、或上游真实窗口远小于模型预设，就会出现「每一级都试过、每一级都差一点」的结局：`runOverflow` 返回 `recovered: false`，本轮直接以 error 收尾，用户只能新开会话或手动 `/compact`。

第 6 级刻意更狠，且**不调 LLM**（第 5 级刚刚失败过，重试只会再超时一次）：

- 目标不是「回到窗口内」，而是压到窗口的 **50%**（可用模型级 `autoCompactTargetRatio` 覆盖，非法值回落 0.5）；
- 按 API 轮分组从头部丢，直到累计释放 ≥ `tokensBefore − target`，或到达「最后一条 user 消息所在组」为止；
- 落库走 `persistCompactionProjection(kind: 'reactive')`，写压缩标记并从摘要里回放；
- 成功后带 `CONTEXT_RECOVERY_CONTINUATION_PROMPT` 让本轮继续。

三条边界（缺一条都会变成新缺陷）：

1. **绝不丢弃最后一条 user 消息及其之后的内容**。那是本轮用户请求（stream 在起流前就已落库）与模型正在执行的尾部；丢掉它再重发，模型会收到一份「只有助手历史、没有用户提问」的上下文。空历史会话（只剩本轮请求）因此**不触发兜底**，保留原有报错路径——回归：`task-5-recovery-http.test.ts` 的「无历史可压缩时在首次 413 后停止」。
2. **同一请求只做一次**（会话 metadata 键 `lastResortCompactionClientRequestId`，随投影同一次 UPDATE 落库）。不限次的话，每轮再溢出就再吃掉一半历史，一个回合能把上下文清空。
3. **熔断只挡 LLM 摘要，不挡这一档**。熔断通常正是连续几次 LLM 摘要失败的结果，此刻「少丢一点历史的普通投影」已试过且不够狠，正是最需要强投影的时刻。

`droppedMessages` 只含真实落库消息（合成占位 `reactive-compact-marker-*` 被排除），否则压缩标记会用一段库里不存在的历史生成摘要。

### 6.2 上游整体不可用时的被动处理

「压缩失败」最常见的根因不是上下文太长，而是**上游整体挂了**（429 / 5xx / 连接失败 / 超时）。此时 `compaction-llm.ts` 的瞬时重试（2 次、500ms 起、封顶 8s）基本必然也失败，随后 `executeSessionCompaction` 写下 `nextAutoCompactionAt`，`isAutoCompactCircuitBreakerTripped` 据此进入冷却。

**退避按失败原因分两档**（`compaction/compaction-retry-policy.ts`，与 `compaction-failure-reason.ts` 共用分类）：

| 失败原因                                              | 曲线                           | 封顶     | 为什么                                                                    |
| ----------------------------------------------------- | ------------------------------ | -------- | ------------------------------------------------------------------------- |
| `upstream_unavailable`（429 / 5xx / 连接失败 / 超时） | 15s → 30s → 60s                | **60s**  | 上游恢复通常在秒级到分钟级；拉到 5 分钟会让「上游已经好了、会话还在干等」 |
| `prompt_too_long` / `empty_summary` / `unknown`       | 30s → 60s → 120s → 240s → 300s | **300s** | 配置或输入问题，等 15 秒不会变好，快速重试只会重复失败并烧配额            |

两档都按连续失败次数指数增长（2 的幂，指数封顶 4 次即最多翻 16 倍），失败次数夹在 1..100。分类结果另写入 `lastCompactionFailureReason`（成功时与其余失败键一起清空），排障时不用再从 `lastCompactionLlmError` 反推。

两条被动处理（缺任一条就退化成「冷却期干等 → 溢出时硬丢历史」）：

1. **冷却期内不空手停摆**：`runProactive` 命中熔断后不再直接 `triggered: false`，而是先跑一次零 LLM 的 `tryLocalDowngrade`（工具输出激进截断）。它自带「真顶到窗口才动手」，因此不会每轮做无谓裁剪，截断结果也会持久化、不会反复执行。效果：上游爆的那几分钟里上下文仍能被温和降压，而不是把全部代价堆到溢出那一刻。
2. **失败必须可见、可操作**：`session/compaction-failure-notification.ts` 投一条 `kind='actionable'`、`event_type='compaction_failed'`、`dedupeKey=compaction_failed:<sessionId>` 的铃铛提醒（每会话一条，重复失败只刷新），正文按原因分三档指引 + 「约 N 秒后自动重试」+ 原始错误摘录：
   - `upstream_unavailable`（429 / 5xx / 连接失败）→ 等上游恢复 / 换更稳定的压缩模型；
   - `prompt_too_long`（413 / PTL 家族）→ 调低上下文挡位 / 手动压缩 / 新开会话；
   - `empty_summary` → 换非推理模型或提高输出上限。
     分类规则在 `compaction/compaction-failure-reason.ts`（零依赖纯函数），与 `compaction-llm.ts` 的瞬时重试判定**共用同一份 patterns**，避免「重试了但通知说不用重试」的自相矛盾。**顺序不可调换**（空摘要 → PTL → 上游不可用）：中转常把 413 包成 `internal server error`，先判瞬时失败会给用户「换模型」的错误指引。

**手动 `/compact` 失败同样投递**（`routes/compact-command.ts`）：标题用「手动压缩失败 · X」，正文改为「本次压缩已中止，可稍后重试」且**不提自动重试**（它不会自己重试）。两条不投的例外：用户点「停止」（`busy.signal.aborted`）与并发重入（`retryable`，另有路径已在压）。

**熔断冷却不是失败，必须显式判掉**：`executeSessionCompaction` 撞上自动压缩冷却时，会借 `llmErrorMessage` 字段返回 `COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE`（调用方只认这一个出口），但语义上这次尝试**从未发生**——冷却本身就是上一次失败留下的结果。调用方若把它当普通失败，`classifyCompactionFailureMessage` 会归成 `unknown`，于是「自动压缩失败 · 上游不可用」那条未读提醒被刷成「自动压缩失败 / 本次压缩未能完成」，把用户唯一能据以行动的信息抹掉。

这个竞态是**真实存在**的，不是理论防御：编排层判熔断用的是手里的 `metadataJson`，判完还要 `await resolveCompactionRouteForUser`，期间并发路径（另一条流 / 另一轮）完全可能已把会话推进到熔断并落库，而执行层读的是新鲜 metadata。两条口径：`runProactive` 命中 skip 直接返回（不发布 failed、不投提醒）；`runOverflow` 跳过发布与提醒，但**仍要跑终局兜底**——熔断期正是最需要最后一档的时刻。

**文案的适用范围必须按 trigger 分叉**：`prompt_too_long` 的自动建议是「调低挡位，或先手动压缩 / 新开会话」，而这条文案也会出现在**手动压缩失败**的提醒里——让刚手动压过且失败的用户「先手动压缩」是个循环。`COMPACTION_FAILURE_COPY` 因此支持 `manualSuggestion` 覆盖（当前只有 `prompt_too_long` 需要）。同理，「约 N 秒后自动重试」只对自动压缩成立。

**失败原因的展示映射下沉在 `apps/web/src/components/conversation-runtime/messages/compaction-failure.ts`**：状态条（`views/session-run-state-bar.tsx`）与概览（`pages/chat-page/panels/chat-overview-model.ts`）共用同一份中文标签。**不要**把它放回 pages 层的面板模块——components 不得反向依赖 pages，那会让状态条无法独立复用 / 测试，也会在 pages 目录调整时静默破坏组件。

**失败原因随事件下发**：`StreamCompactionChunk.failureReason` 由网关在自动 `publishFailed` 与手动 failed 事件里写入，客户端在会话状态条与概览里显示「压缩失败 · 上游不可用」。**不要**在客户端对 `summary` 重新做正则分类（两份规则必然漂移；shared 里的字面量联合要与网关 `CompactionFailureReason` 同步改）。

**收口只有一条**：LLM 摘要重新成功时（`publishCompleted` 的默认行为）才 `expired`。**零 LLM 降级成功不收口**——那说明压缩仍在故障中，只是被本地裁剪缓解了；提前收起会让用户误以为问题已解决。会话终止由通用 `expireActionableNotificationsForSession` 兜底，另有 24h TTL。

### 续跑指令

三条恢复路径（reactive / session memory / LLM 摘要）成功后都必须带 `CONTEXT_RECOVERY_CONTINUATION_PROMPT`，且措辞**刻意不给**「或向用户请求澄清」这类软出口——否则模型看到「一份已完成的摘要」会再总结一遍然后 `end_turn`，表现为「压缩完只总结、不干活」。

---

## 7. 落库与回放

### 7.1 两套标记形态

| 形态       | 生产者          | 结构                                                                                              |
| ---------- | --------------- | ------------------------------------------------------------------------------------------------- |
| **V2**     | 自动压缩        | user 消息挂 `type: 'compaction'` 的 part；父 assistant 带 `summary: true` + `finish` 且无 `error` |
| **legacy** | 手动 `/compact` | assistant 的 text 内容为 `compaction_marker` JSON                                                 |

### 7.2 `filterCompacted` 的回放规则

从最新往回扫，遇到第一个**完成态**边界就停，丢弃它之前的一切；若带 `tailStartMessageId` / `tailStartID`，继续往前收到该 id 为止（对齐 opencode `message-v2.ts:1058-1083`）。

两个易错点：

1. **legacy 形态必须重排**——marker 是**追加在历史末尾**的，得移到它保留的尾部之前，`toModelMessages` 才会先输出摘要、再输出原文尾部。
2. **锚点失效时必须回放全历史**，不能退回 `slice(markerIndex)`。marker 在末尾，「之后」本来就是空的，结果只剩一份摘要 → 模型读到「有人问我们做了什么 / 我已答完」的完成式上下文，于是开始总结。这是静默失败，比溢出更糟。

### 7.3 投影落库（`persistCompactionProjection`，`runtime_replace` 策略）

| kind          | 做法                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `reactive`    | 丢弃头部轮次分组，写压缩标记（`tailStartMessageId` 取第一条**真实落库**消息）                                         |
| `tool_output` | 逐条 `findToolPartByCallID` + `updatePart`，把 `part.state.output` / `error` 改成占位符（`pending` / `running` 跳过） |

`resolvePersistedTailStartMessageId` 专门跳过 `reactive-compact-marker-*` 这类合成 id。

### 7.4 元数据四个不同用途的键

| 键                             | 用途                                                      | 谁能写                          |
| ------------------------------ | --------------------------------------------------------- | ------------------------------- |
| `compactionMemory`             | `PersistedCompactionMemory`（schemaVersion 1）            | 抽取式压缩                      |
| `lastCompactionLlmSummary`     | LLM 压缩**锚点**，下一轮压缩的续写基准                    | 只有 `executeSessionCompaction` |
| `lastCompactionDerivedSummary` | 抽取式流水账（**无**「当前工作 / 下一步」章节）           | reactive 投影 / session memory  |
| `lastCompactionSummary`        | 最近一次压缩的展示用摘要（与 trigger / signature 同批写） | `mergeCompactionMetadata`       |

**前两个不可混用**：零 LLM 的产物只能记进 `lastCompactionDerivedSummary`；一旦写进 `lastCompactionLlmSummary`，下一次 LLM 压缩会把它当锚点续写，多轮后摘要彻底退化成历史罗列。

---

## 8. 并发、路由与重入

### 8.1 独占租约（`session/compaction-session-busy.ts`）

压缩**不是流**：既不注册运行时线程，也不经过 `handleStreamRequest`。修复前 `state_status` 一直是 `idle`，导致三条并发缺陷同时成立：

1. 前端把会话当空闲，用户按 Enter **直接起一轮**
2. 网关单飞锁查不到占用，`/stream` 照常放行
3. 两边消息快照互相覆盖：压缩的 `tailStartMessageId` 基于**开始时的旧快照**，而新一轮已在写消息 → 压缩完成后落下的标记把**新消息圈进摘要区间**

修法是把压缩登记进**同一张** in-flight 注册表（不另造占用概念）。这张表已是六个判据的唯一真相源，登记一次全部自动成立：

| 消费方                                           | 生效结果               |
| ------------------------------------------------ | ---------------------- |
| `/stream` 准入                                   | 409                    |
| `composer-queue/:itemId/claim`                   | `session_running`      |
| `scheduleComposerQueueAutoRun`                   | 停住                   |
| `reconcileSessionStateStatus` 的 `hasLiveSignal` | 保住 running           |
| 会话删除 / 回滚的忙判定                          | 拒绝                   |
| `/stream/stop-active` 的 abort 目标              | **停止能真的中断压缩** |

同时把 `state_status` 推成 `running`（前端「Enter 降级为排队」的既有判据）。代价明确：压缩期间前端会走一遍 attach 准入 → `no_active_stream` → 有界重试（1s 节拍、≤8 次）。**不要**为此把压缩注册成运行时线程——那会挂上一条永远收不到事件的连接，比重试更糟。

`finish()` 四步顺序**不可颠倒**：

```
① settle + clearInFlightStreamRequest   ← 先释放占位
② setPersistedSessionStateStatus('idle') ← 再广播 idle
③ reconcileSessionStateStatus()          ← 兜底对账
④ scheduleComposerQueueAutoRun()         ← 待发队列续跑
```

颠倒的具体后果：前端收到 `idle` 会立刻 flush 队列并 `claim`，而 claim 与 `/stream` 准入读同一张表——占位还在就判成 `session_running`，排队的消息白等一轮退避。

接入范围是**脱离回合**的两个入口：手动 `/compact`、渠道 `/compact`。自动压缩不需要（跑在回合内部，回合的 in-flight 占位已覆盖）。新增任何脱离回合的压缩入口都必须同样取租约。

另一层保险：`hasPendingSessionInteraction` 命中时**直接 409 拒绝**，不排队。

### 8.2 摘要模型路由：两条路径档位不同

| 路径            | 解析顺序                                              |
| --------------- | ----------------------------------------------------- |
| 自动压缩        | `active.compaction` → **`active.fast`** → 主对话模型  |
| 手动 `/compact` | `active.compaction` → **主对话模型**（**跳过 fast**） |

自动路径用 fast 的理由：压缩读的正是接近窗口上限的历史，120s 总时限 + 大 prompt 最容易被主模型/主渠道撞穿。

**手动路径跳过 fast** 意味着：用户的 fast 配置对 `/compact` 不生效。排障时「为什么自动成功、手动失败（或反之）」要对准这个差异。

`maxTokens` 是「未显式指定就不下发」，不是忘了设：

> 旧的 4096 兜底会被推理模型的思考吃满 → 上游返回空摘要 → `Compaction LLM returned empty summary` → 自动压缩静默失败。

### 8.3 边界算法：只有自动路径走 token 预算

```
preserveRecentTokens > 0  →  selectTailByTokenBudget
                              （maxTurns = input.tailTurns ?? 2）
否则                       →  calculateKeepBoundary(recentMessagesKept)
```

| 维度                   | 自动压缩                         | 手动 `/compact`                 |
| ---------------------- | -------------------------------- | ------------------------------- |
| `preserveRecentTokens` | **必传**（13K 或 窗口×ratio）    | **不传**                        |
| 实际算法               | `selectTailByTokenBudget`        | `calculateKeepBoundary`（条数） |
| `tailTurns`            | 显式 4                           | 不传 → **默认 2**               |
| `recentMessagesKept`   | `compaction_policy_v1`（默认 6） | 同左                            |

推论：

1. 手动 `/compact` **完全不走 token 预算**，只按「保留最近 6 条消息」切。同样历史下，手动压完的「近期原文预算」与自动压完的可能差一个数量级。
2. `tailTurns` 的内联默认是 **2**，不是 `DEFAULT_AUTOMATIC_TAIL_TURNS = 4`；后者只由自动路径显式传入。
3. `void MIN_PRESERVE_RECENT_TOKENS;` 是显式 lint 抑制（注释写「kept for telemetry surface」）——**该常量目前不参与边界计算**，真正生效的夹取在 `boundPreserveTokens`。

### 8.4 重入保护：`compaction_requests` 三态 reservation

| `reservation.kind`                    | 行为                                                                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `existing` + `status !== 'completed'` | 返回 `committed: false` / `retryable: true`（HTTP 层 409）                                                                                                                 |
| `existing` + `status === 'completed'` | 校验 `compactionBoundary`（`lastCompactionSignature` + `lastCompactionAt` + `lastCompactionLlmSummary` + `compactionMemory`）是否与完成时一致；不一致 → `committed: false` |
| 无                                    | 新建 `status = 'reserved'`                                                                                                                                                 |

`COMPACTION_RESERVATION_LEASE_MINUTES = 5` 是租约的**基础时长**，但已被 `COMPACTION_RESERVATION_HEARTBEAT_MS = 60_000` 的心跳续期改写成「活性信号」：只要执行还在跑就续期，进程死了才自然过期。因此 `MAX_COMPACTION_LLM_TIMEOUT_MS = 600_000`（10 分钟）**不再受 5 分钟租约限制**——租约的职责是回收崩溃进程的僵尸 reservation，不是给压缩时长设上限（推理模型在长上下文压缩上思考几分钟是正常行为）。

历史值 `240_000`（4 分钟）来自租约还是固定墙钟的年代，当时必须留 60s 余量压在 5 分钟内；心跳落地后该约束已解除。

---

## 9. 前端消费口径

### 9.1 三种来源归一

`apps/web/src/components/conversation-runtime/messages/compaction.ts`：

| `source`          | 载荷形态                                                                 | 备注                                   |
| ----------------- | ------------------------------------------------------------------------ | -------------------------------------- |
| `marker`          | `source ∈ {openAwork, openawork_internal}` + `type: 'compaction_marker'` | 持久化、模型面向的那份；**不参与去重** |
| `card`            | `type: 'compaction'` + `payload.summary` + `payload.phase`               | 服务端下发的卡片                       |
| `assistant_event` | `kind === 'compaction'`                                                  | 实时事件投影                           |

`phase` 归一：`assistantEvent.status` 的 `running / error / 其它` → `started / failed / completed`。

### 9.2 去重靠 phaseRank，且是 `>=` 而非 `>`

```ts
rank = completed ? 3 : failed ? 2 : 1;
if (rank(next) >= rank(existing)) replace; // 同 rank 时后者胜
```

后果：`completed(3)` 永远不会被迟到的 `started(1)` 顶掉；同 rank 时最新事件覆盖旧事件。这是实时流乱序到达时的核心保护。

### 9.3 `filterChatMessagesForContext` 多剥一层

对应后端 `filterCompacted`，但**额外剥离 marker 之后的展示副本**：

```ts
// marker 之后的 assistant_event / card 是 display-only，不得重复计数
return state?.source !== 'assistant_event' && state?.source !== 'card';
```

漏掉这一条 → 同一份摘要被 `marker` + `card` + `assistant_event` 各算一次 token，占用条虚高（且每个新事件都再涨一次）。

### 9.4 token 估算的三条「算 0」规则

```ts
if (compaction && phase !== 'completed') return 0;                    // 未完成的压缩不占上下文
if (compaction) return estimateTokenCount(`What did we do so far?\n\n${summary}`);
if (assistant && 是 status/tool_call/form/table/chart/approval/code_diff) return 0;  // 纯 UI 卡片
```

`What did we do so far?` 这个前缀是**刻意复刻参考库的压缩提问形态**——让「摘要」按「一次问答」的成本计入上下文，而不是按裸文本长度。所以压缩后的占用条**不等于** `summary.length / 4`。

### 9.5 WeakMap 按消息对象引用缓存

```ts
const compactionStateCache = new WeakMap<object, CompactionTranscriptState | null>();
const contextTokenCache = new WeakMap<object, number>();
```

理由（注释原文）：这些解析会被「`messages` 每变化一次」的全表路径反复调用，而 `parseAssistantTraceContent` / `JSON.parse` 作用在**整段 content**（含全部工具输出）上；工具每执行完一条 `messages` 就换引用 —— 长会话 + bash 长输出时，**每次命令结束都是一次可感知的长任务**。消息对象不可变，按引用缓存安全。

### 9.6 占用条的两路取值与三态阈值

`buildChatContextUsageSnapshot`：

```
优先用 reportedTotalTokens（上游真实 usage），条件：
  !preferHistoricalEstimate
  && reported >= max(historical, streaming)
  && (reported > 0 || estimated === 0)
否则 estimated: true，用 max(historicalTokens, streamingTotalTokens)
```

`UsageHero` 对阈值做**三态**区分：

| 值          | 含义                | 展示                                             |
| ----------- | ------------------- | ------------------------------------------------ |
| `number`    | 阈值已知            | `自动压缩触发阈值 102,400 token（80%）` + 刻度线 |
| `null`      | 明确关闭            | `自动压缩已关闭`                                 |
| `undefined` | 还没拿到 usage 事件 | **什么都不显示**（不把「未知」说成「关闭」）     |

`thresholdPercent = thresholdTokens / maxTokens`，分母是**窗口**；而网关的 `autoCompactThreshold` 相对 `effectiveContextWindow`（窗口 − 8K）。同一阈值 UI 显示 80%，网关侧实际约 `0.8 × (窗口−8K) / 窗口 ≈ 79.2%`。两者不冲突，但对照日志时别当成同一个分母。

### 9.7 实测锚点与 held 摘要预生成

- Provider usage provenance 持久化在 assistant message tokens，并经 `providerUsage` / stream usage event 透出；旧行无来源字段时保持 unknown，不能当实测锚点。
- 轮前 estimated request tokens 可使用同 provider/model/variant/agent、同 system/tools 请求形状、同历史前缀的 `provider + final` usage 锚点；只估算锚点之后新增的消息。轮末 provider 有正向 input usage 时仍优先用 provider 数值；缺失时锚点增量仅作为 `estimated`，不得伪装成实测或重复加 cache tokens。
- CJK 字符按约 1 token、其余字符沿用约 4 字符/token 的保守权重；媒体 payload 先按既有估算策略剥离/折算。
- 自动压缩在 lead window 内可以异步调用 `prepareSessionCompaction`，它只构造摘要与 `PreparedSessionCompaction`，不写 `message_v2`、marker、metadata 或 reservation。Held 结果留在进程内有界 `HeldSummaryCache`，按 session single-flight，带 TTL、失败冷却与 generation fencing。
- 预生成覆盖当前待压区间，不再按消息数二次切分；缓存只保留摘要、覆盖长度与签名，不持有原文或媒体。`executeSessionCompaction` 按当前快照重算边界和持久化状态，核对用户、会话、已覆盖内容、切点、路由、策略和上次压缩锚点。完全匹配直接复用；前缀不变且待压区间增长时仅合并增量；前缀被改写或覆盖范围超出当前边界时重新生成。动态保留预算只有改变实际覆盖范围时才影响复用。
- pending permission/question 期间不预生成、不接管；正式路径独占 reservation、边界复核与持久化提交。回放只过滤保留区间中已被替代的旧摘要，显式作为保留起点的摘要仍保留。
- 手动压缩先取得租约，再读历史；任务图更新使用短互斥区间，不跨模型请求保存旧图。手动、渠道、自动及溢出恢复共用进程内按用户和会话隔离的写入保护。子任务仍可结算并广播，任务卡镜像、父工具结果、合成通知按身份延迟到最外层释放后同步补投。同批只唤醒一次，普通运行中的父会话不额外唤醒。自动压缩前已组装的请求在压缩成功或补投改变模型输入时重建一次，单独的展示卡不触发重载。
- `routes/conversation-request.ts` 统一构建主请求与压缩回放。按当前活跃历史的持久化消息 ID 选区间，再转换成原生消息；一个摘要标记可能产生两条消息，不能按原生条数反推切点。回放沿用主请求的合成上下文、思考语言提示、内联图片淘汰数、工具引用与通知预算决策。
- `session_compaction_prefixes` 每个会话仅保留最近一次成功请求的配置、投影和连续指纹（上限 2 MiB，随会话删除）。不另存历史消息正文、内联媒体或路由密钥。优先复用同用户、同会话、同路由和相同历史起点的 system、tools 和 thinking；无可用连续前缀时才尝试当前预检配置。快照可跨 SQLite 重连使用，与进程内的 held 摘要分开管理。
- 只有正式自动预检可以把已发送的保留区作为参考：待压区间从首条开始，最新用户未变化，原始请求的每条消息均能逐条重现，且追加指令、预留输出和余量后仍能放入窗口。摘要指令在末尾限定范围，保留区仍原样回放。未发送的新轮次、无法重建的动态尾部、预生成、手动压缩及溢出恢复不扩展区间。完整请求超窗先移除参考区，不能为了参考区缩短待压区间。
- 连续指纹只说明本地请求一致，不证明供应商实际命中。按会话查看「压缩 LLM 用量汇总」：`modes` 按发送顺序列出完整历史（`full`）、待压前缀（`prefix`）、切批首段（`split`）及专用请求等；`cacheReadRatio` 是实报读取量除以总输入量。`retryUsage` 是总量中同一批次重试的子集，不能重复相加。任一请求缺报时对应汇总值为 `null`，不等同于零；缺少必要用量或单价时不推算 `costUsd`。
- 原生整段超窗时，首批保留可容纳的最长完整消息组，摘要指令追加在尾部；后续只处理剩余消息并合并首批摘要。原生前缀与分批请求共用瞬时错误退避。前缀请求诱发工具调用或无效摘要时转为专用摘要请求；分批溢出先转无图片的文本转录，仍超长且能减少至少四分之一时才再缩减一次。缩减保留超长字段首尾与上一份摘要，不改数据库原文。

---

## 10. 配置项与总开关

| 开关 / 配置                                  | 默认   | 作用                    |
| -------------------------------------------- | ------ | ----------------------- |
| `OPENAWORK_ENABLE_MICROCOMPACT`              | 关闭   | Layer 0 每轮剪枝        |
| `OPENAWORK_ENABLE_SESSION_MEMORY_EXTRACTION` | 关闭   | Layer 1 会话记忆提取    |
| `OPENAWORK_IMAGE_BUDGET_TRIGGER_BYTES`       | 25 MiB | 请求级内联图片淘汰触发  |
| `OPENAWORK_IMAGE_BUDGET_TARGET_BYTES`        | 15 MiB | 淘汰目标                |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`            | 无     | 阈值百分比覆盖（1–100） |
| `compaction_policy_v1.auto`                  | true   | 自动压缩总开关          |
| `compaction_policy_v1.prune`                 | true   | 压缩时裁旧工具结果      |
| `compaction_policy_v1.recentMessagesKept`    | 6      | 保留条数                |

阈值相关的模型级字段（设置页「模型管理」）：`contextWindowOverride`（窗口挡位）、`autoCompactThresholdRatio`（阈值倍率）、`autoCompactTargetRatio`（近期原文保留比例）。

---

## 11. 排障口径差异表（最容易搞混的）

| 项               | 值 A                                                   | 值 B                                               | 谁在用                                                                                       |
| ---------------- | ------------------------------------------------------ | -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 图片 token 折算  | **1_600**                                              | **1_000**                                          | A = microcompact 剪枝预算（`tool-context-policy`）；B = 压缩调用输入预算（`compaction-llm`） |
| 近期保留         | 13K tokens（自动）                                     | 6 条消息（手动）                                   | 两套**互斥**的边界算法，不是叠加                                                             |
| `tailTurns` 默认 | 4（`DEFAULT_AUTOMATIC_TAIL_TURNS`）                    | 2（`executeSessionCompaction` 内联默认）           | 只有自动路径显式传 4                                                                         |
| 摘要模型         | compaction 配置 → **fast** → 主模型（自动）            | compaction 配置 → **主模型**（手动）               | 手动路径跳过 fast                                                                            |
| 阈值百分比分母   | `maxTokens`（窗口，前端）                              | `effectiveContextWindow`（网关）                   | 前端展示 vs 网关判定                                                                         |
| 达阈值 vs 真溢出 | `usage_overflow` → 直接摘要                            | `provider_overflow` → reactive 优先                | 按 `contextLimitError` / 解析出的限制值区分                                                  |
| abort 失败文案   | `压缩已停止。`（手动，经 `describeCompactionFailure`） | 原样 `compaction aborted`（自动，`publishFailed`） | 唯一未统一的一处口径                                                                         |

---

## 12. 已知边界与不做的事

| 项                                     | 现状 / 决策                                                                                                                                                                                                                                                           |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Microcompact「budget 触发模式」        | 不可用（`maxTotalToolCostChars = Infinity`），实际只有 prune 模式生效                                                                                                                                                                                                 |
| `compaction_policy_v1.reserved`        | 已废弃并接线：`buffer` 缺省且为正数时回退读取（此前声明出来却从未消费）                                                                                                                                                                                               |
| `MIN_PRESERVE_RECENT_TOKENS`           | 不参与边界计算，仅 telemetry 保留                                                                                                                                                                                                                                     |
| Session Memory 的模板                  | 无「下一步」章节，故不得覆盖 LLM 锚点摘要                                                                                                                                                                                                                             |
| `filterCompacted` 锚点失效             | 回放全历史（宁可再撞一次溢出，也不静默丢上下文）                                                                                                                                                                                                                      |
| 自动压缩的 abort 文案                  | 未做 `AbortError` 转译（影响有限：通常伴随整轮停止，用户看到的是流错误条而非压缩卡）                                                                                                                                                                                  |
| `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES` | 该常量**未被任何代码消费**；熔断实际是「失败一次即进入退避窗口」（长度按原因分两档），不要按「连续 3 次才熔断」理解                                                                                                                                                   |
| `no_active_stream` 重试                | 压缩期间复用 `running` 换来的有界代价，不接受为它改注册成运行时线程                                                                                                                                                                                                   |
| 提前触发后失败不降级                   | 触发点前移到 85% 后，`tryLocalDowngrade` 仍要求「真顶到窗口」（`estimatedTokens >= effectiveContextWindow`）才截断工具输出，因此 85% 处压缩失败时不会立刻降级，要等上下文继续涨。这是刻意保留的：还有 15% 余量时丢信息得不偿失，熔断（连续 3 次失败）与失败提醒会兜住 |

---

## 13. 改动这类代码前的检查清单

1. 改阈值相关常量 → 同步检查 `compaction-parity-contract.ts` 与 `ModelManager.tsx` 的估算展示（两处对 `effectiveContextWindow` 的口径不同）。
2. 改 `microcompact` 的剪枝形态 → 必须同时改 `buildMicrocompactedToolOutputReference` 与持久化标记，两者要**逐字节一致**。
3. 新增**脱离回合**的压缩入口 → 必须取 `acquireCompactionSessionBusy` 租约（自动压缩除外，它跑在回合内）。
4. 改压缩标记结构 → 同步 `filterCompacted`（网关）与 `filterChatMessagesForContext`（前端）两份回放逻辑。
5. 改抽取式摘要字段 → 同步 `buildCompactionSignature` 的输入（否则 reservation 幂等失效）。
6. 改摘要提示词 → 确认 `stripAnalysisBlock` 仍能处理输出形态，且不要求模型调用工具。
7. 改 `buffer` 默认份额或下限 → 同步 `ModelManager.tsx` 的 `buildAutoCompactEstimate`（shared-ui 不依赖网关包，那几个常量是手写副本）。
