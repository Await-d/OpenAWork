# PTC 子调用全文留档方案（`run_code` sub-call transcript）

**状态：** 待评审（本文只给方案，未改动任何代码）
**调查基准：** `main` @ `07c8b73e`，2026-11-29
**问题域：** `run_code`（PTC / Programmatic Tool Calling）的每个子调用只留 ~300 字符预览，导致
（1）审批中断后的重放拿不回全文、（2）UI 永远只能显示预览。
**目标：** 把子调用**完整输出**落在某处，**且不进模型上下文**，并让 UI 能按需取回。

**姊妹文档：** `docs/architecture/ptc-no-replay-plan.md`（D1「重放导致副作用做两遍」）。
本文**不**解决 D1，只解决「重放时数据降级」与「UI 看不到全文」。两者正交：D1 修好（不重放）之后，本文的价值变成「UI 能看全文」+「跨进程恢复（网关重启）仍能拿回全文」。

---

## 结论

**推荐：一期直接把子调用全文接进已有的 `tool-output-spill` 机制（`<dataDir>/tool-outputs/<sessionId>/` 落盘），二期加一条只读 HTTP 端点供 UI 取回，暂不新建表、不新增 RunEvent 类型。**

理由三条：

1. **这套「全文落盘 + 只在需要时取回」的机制已经存在并已在生产跑了**（`services/agent-gateway/src/tools/tool-output-spill.ts:50`），清理链（会话删除 + 7 天过期）也已接好
   （`session/session-deletion-cleanup.ts:45`、`index.ts:517`）。子调用只是缺一个「按子调用粒度寻址」的文件名规则，不需要新的生命周期。
2. **落盘天然不进模型上下文**：模型视图不是白名单投影，而是**存储数据 + 50 KiB 头部截断**
   （`message/tool-output-model-view.ts:13` 明确「不施加 per-result 文本上限」；
   `tools/tool-output-truncator.ts:35,49` 才施加 50 KiB）。所以只要**不往 `tool_result.output` 里加东西**，
   模型就看不到——这正好是 PTC 省上下文的原始设计意图（`tools/code-tools.ts:86-91` 的注释写得很直白）。
3. **一期不需要动执行模型**：写入点在已有的 `settle()`（`tools/sandbox/handlers/code.ts:272`），读取点在已有的续跑池构建
   （`routes/blocked-tool-call-resume.ts:104`）。两处都是现有函数的局部改动，`ParkedCodeRun`（保活不重放）仍可独立推进。

---

## 现状（带行号的全部证据）

### 1. 子调用输出在哪里被压成 300 字符

`run_code` 的 handler 在**子调用结束的那一刻**就把输出压掉了，与落库无关：

| 位置                                     | 行为                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `tools/code-tools.ts:92`                 | `CODE_RUN_CALL_PREVIEW_CHARS = 300` —— 回传给模型的单条预览长度                            |
| `tools/sandbox/handlers/code.ts:78-83`   | `buildPreview()`：超 300 就 `slice` 并追加 `…（预览已截断，共 N 字符）`（约 +22 字符）     |
| `tools/sandbox/handlers/code.ts:373-379` | 成功分支 `settle({ preview: buildPreview(result.output), ... })` —— **全文在此之后不可达** |
| `tools/sandbox/handlers/code.ts:383`     | 错误分支 `throw new Error(... buildPreview(result.output))`，同理                          |

关键点：`result.output`（完整值）在 `invokeTool` 里**只用了一次**——`return result.output` 交给脚本内存里的代码
（`code.ts:386`）。一旦 `settle()` 返回，handler 里就再没有任何地方持有它。

### 2. 子调用的上下文预算是分层的（解释为什么当初只留 300）

| 常量                                        | 值      | 位置                   | 含义                                           |
| ------------------------------------------- | ------- | ---------------------- | ---------------------------------------------- |
| `CODE_RUN_MAX_TOOL_CALLS`                   | 50      | `code-tools.ts:27`     | 单次脚本的**有副作用**调用额度                 |
| `CODE_RUN_MAX_READ_TOOL_CALLS`              | 400     | `code-tools.ts:35`     | 只读调用额度（read/glob/grep…），分开计        |
| `CODE_RUN_MAX_CALL_RECORDS`                 | 200     | `code-tools.ts:44`     | `calls[]` 明细条数上限（会原样进 tool_result） |
| `CODE_RUN_LOG_MAX_ENTRIES` / `..._LINE_MAX` | 200/500 | `code-tools.ts:98,101` | 日志条数与单条长度                             |
| `CODE_RUN_RESULT_MAX_CHARS`                 | 20 000  | `code-tools.ts:95`     | `return` 结论上限                              |

`code-tools.ts:38-43` 的注释直接点出：这些明细「会原样进 tool_result（模型可见）」，只读额度放宽到 400 后
「按每条 300 字符预览算就是 ~120KB —— 足以打爆一轮上下文」，所以明细封顶 200 条。

> **对照 `batch`**：`batch` 走的是相反取舍——`BATCH_SUB_OUTPUT_MAX_CHARS = 6_000`
> （`tools/batch-tools.ts:65`），子结果**全文**（≤6k）留在 `results[].output` 里，因此
> `readResumeCompletedSubCalls` 直接把 `record['output']` 原样交给重放（`routes/blocked-tool-call-resume.ts:101-104`），
> **重放无损**。`run_code` 是唯一「重放必降级」的工具，原因不是实现的疏漏，而是它刻意不把内容放进上下文。

### 3. 一条 tool_result 的真实落库链路

```
handleCodeRunTool (code.ts:432-457 返回 ToolCallResult.output)
  → routes/stream.ts:1643 appendSessionMessageV2({ role:'tool', content:[ buildToolResultContent({...}) ] })
  → tools/tool-result-contract.ts:121 buildToolResultContent
      → :76 normalizeToolResultOutputForStorage  ← 存储闸门（见下）
      → :122 rawOutput = stringifyToolResultOutput(output)   ← 同一条内容第二份字符串副本
      → emitEvent(MessageEvents.PartCreated/PartUpdated)      ← message-v2-adapter.ts:824-905
  → message/message-v2-projectors.ts:155 partUpsertProjector → 写 part_v2.data (JSON)
```

顺带还有**第二份**落库：`routes/stream.ts:1687` 的 `buildToolResultRunEvent(...)` 把同一个 output 写进
`session_run_events.payload_json`（`session/session-run-events.ts:537` 的 `JSON.stringify(event)`）。
注意 `buildToolResultRunEvent`（`tool-result-contract.ts:151-158`）调用 `normalizeToolResultOutputForStorage(input.output)` 时
**没有传 `spill` 参数**，所以 run-event 那一份是「截断到 200k、不落盘」。

**结果：同一条 `run_code` 输出在库里存两份，各上限 200k 字符**（`part_v2.data` 与 `session_run_events.payload_json`）。

### 4. 三道闸门：存储 / 模型 / 恢复出口

这是本文最关键的现状事实——**三个数字不是同一个数字，而且只有中间那道是「模型视图」**：

| 闸门                 | 函数                                                                               | 上限                                                                                                                                                                                                                                                                      | 作用于谁                                                           |
| -------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **落库（存储）**     | `tools/tool-result-contract.ts:49` `MAX_STORED_TOOL_OUTPUT_CHARS`                  | **200 000 字符**；超限且给了 `sessionId` 时把**全文落盘**（`:86`），库里只留 200k 前缀 + 提示                                                                                                                                                                             | 只作用于写入 `part_v2` 的那一份                                    |
| **模型视图**         | `message/message-to-model-messages.ts:1018` → `tools/tool-output-truncator.ts:226` | **2000 行 / 50 KiB 头部保留**（`MAX_LINES=2000` at `:27`，`UNIVERSAL_MAX_BYTES=50*1024` at `:49`）；`run_code` 不在 `TRUNCATABLE_TOOLS` 里，走 `UNIVERSAL_MAX_BYTES`                                                                                                      | 只作用于「把历史喂给模型」这一步                                   |
| **`/recovery` 出口** | `routes/session-route-helpers.ts:382` `slimMessagesForRecovery`                    | 每个字符串叶子 `SLIM_STRING_MAX_CHARS = 8000`（`packages/shared/src/tool-output-truncation.ts:33`）；对象总字节硬顶 `OUTPUT_HARD_CAP_BYTES = 64 KiB`（`session-route-helpers.ts:49`）；非 batch/bash 形状超 `SLIM_OUTPUT_TOTAL_MAX = 4000` 字符（`:209`）会**塌成字符串** | 只作用于 `/recovery`；`GET /sessions/:id` 可传 `slim:false` 取全量 |
| **run event 回放**   | `session/session-run-event-replay.ts:44` `parseRow`                                | 单行 `RUN_EVENT_MAX_BYTES = 1 MiB`（`session/run-event-size-budget.ts:1`）；**超限的行被跳过**，不报错                                                                                                                                                                    | 只作用于断线重连的实时重放                                         |

**因此「模型视图」并不是一份白名单投影**：`tool-output-model-view.ts:9-14` 的 `projectToolOutput` 只做一件事——
把内联 base64 data URI 替换成占位文本，注释明确写「Build the normal model view **without imposing a per-result text ceiling**」。
换句话说：**`part_v2` 里存的什么，模型就看什么**（只被 50 KiB 头部截断和 microcompact 影响）。
这条事实决定了后面所有「往 output 里加字段」的方案都会同时抬高模型上下文。

### 5. 已有的「全文落盘」机制（本方案要复用的东西）

`services/agent-gateway/src/tools/tool-output-spill.ts`：

| 能力         | 位置                                                          | 说明                                                                                      |
| ------------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 路径推导     | `:37` `resolveToolOutputSpillPath`                            | `<dataDir>/tool-outputs/<sessionId>/<toolCallId>.txt`（`infra/storage-paths.ts:108-110`） |
| 写入         | `:50` `spillToolOutput`                                       | 失败只 `warn` 返回 `null`，**绝不影响工具执行**                                           |
| 读回         | `:72` `readSpilledToolOutput`                                 | 文件不存在返回 `null`，调用方回退库里的截断输出                                           |
| 会话删除清理 | `:96` `removeSessionSpillDirectory`                           | 由 `session/session-deletion-cleanup.ts:45` 调用（在清理链里）                            |
| 过期清理     | `:107` `pruneStaleSpilledToolOutputs`                         | 启动时跑一次（`index.ts:517`），`STALE_SPILL_MAX_AGE_MS = 7 天`（`:24`）                  |
| id 安全约束  | `:23` `SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/`            | **`:` 与 `#` 都不合法** —— 这是复用时的第一道硬约束（见「推荐方案」）                     |
| 现有唯一读者 | `tools/sandbox/handlers/session.ts:469`（`read_tool_output`） | 模型侧按 `toolCallId` 分页取回                                                            |

**没有 HTTP 出口**：我 grep 了 `services/agent-gateway/src/routes/` 与 `src/session/` 下的 `tool-outputs` / `toolOutputs`，
零命中。也就是说**今天连顶层工具的 spill 全文都传不到 UI**，spill 是纯模型通道。这是二期要补的那块。

### 6. 三个候选存储的实测约束

**（a）`session_run_events`**

- 事件类型是**封闭联合** `RunEvent`（`packages/shared/src/index.ts:1816-1832`，24 个成员）。
- 写入：`session/session-run-events.ts:511` `persistRunEventRow` → `JSON.stringify(event)`（`:537`）落 `payload_json`，**写入侧不做体积校验**；
  校验只在读侧（`session-run-event-replay.ts:44-58`：`> 1 MiB` 的行返回 `undefined` 被**跳过**）。
- 保留：每会话保留最近 `DEFAULT_SESSION_RUN_EVENT_MAX_SCOPES_PER_SESSION = 50` 个 scope（`:73`），
  按 `(session_id, client_request_id)` 整段淘汰，单次封顶 `MAX_EVICTIONS_PER_PRUNE = 200` 段（`session/scope-recency-index.ts:68`）。
- 体积现状（`docs/architecture/session-run-events-retention-plan.md` §0，参照库 1.62 GB）：`session_run_events` 表本体
  **717.5 MB**，`payload_json` 合计 365 MB（平均 **304 B/行**）。
- 读者：断线重连重放（`session-run-event-replay.ts`）、`listSessionRunEvents`、前端 `apply*` 分支。

**（b）artifacts（磁盘型产物）**

- `infra/artifact-manager.ts:23` 是**进程内单例**；底层 `packages/artifacts/src/manager.ts`。
- **致命成本**：`add()` 每次都调 `persistArtifacts()`（`packages/artifacts/src/manager.ts:35-40`），而 `persistArtifacts` 把
  **整份内存索引全量重写回 `artifacts-index.json`**（`:110-127`）。一次脚本 30~400 个子调用 = 30~400 次全量重写。
  这个 O(n²) 写放大在仓库里已被明确立法（`AGENTS.md` 关于 `removeMany` 的条目就是为它改的）。
- 语义污染：artifacts 是「用户可见产物」，会出现在产物中心（`/artifacts`）；把 400 个子调用塞进去会让产物列表不可用。
- 上传路由 `POST /sessions/:sessionId/artifacts` 带 `bodyLimit: 40 * 1024 * 1024`（`routes/artifacts.ts:314`），走 base64 → 膨胀 4/3。

**（c）新表**

- 现有 90+ 张表（`infra/db.ts` 的 `CREATE TABLE` 列表），**没有任何一张**承载「子调用输出」。
- 同域最近的先例是 `session_paste_contents`（`infra/db.ts:785-794`）：「大文本（>1KB）哈希存储，减少 session_messages 体积」，
  `ON DELETE CASCADE` + `content_hash UNIQUE` 去重（`session/paste-content-store.ts:1-30`）。这说明「大文本单独存表」在本仓库是**被接受**的模式，
  但它同时说明：该模式需要配套的 store、去重、清理、读取路径，成本远高于复用 spill。

**（d）只扩大 preview**

- 见「不可做的事」第 1 条的算术：200 条 × 2000 字符 = 420k 字符 > `MAX_STORED_TOOL_OUTPUT_CHARS`（200k）→ 整个 output 塌成**字符串**
  → 前端 `parseRunCodeOutput` 的 `JSON.parse` 失败（`apps/web/src/components/chat/tool-call/cards/run-code-tool-call-card.tsx:52-60`）
  → `calls` 全空，卡片退化成「只显示原始文本」。**放大 preview 不是「变贵」，是「变坏」。**

### 7. 保留与淘汰：现状盘点

| 数据                      | 有无淘汰                                                                                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session_run_events`      | 有：50 scope/会话 + janitor（14 天静默会话、6h 一轮，`session/session-retention-janitor.ts:38,46`）                                                                                        |
| `session_entry`           | 有：同上                                                                                                                                                                                   |
| `tool-outputs` spill 目录 | 有：会话删除（`session-deletion-cleanup.ts:45`）+ 7 天过期（`tool-output-spill.ts:24`）                                                                                                    |
| `part_v2` / `message_v2`  | **未发现通用淘汰路径**。唯一在写侧做预算的是内联图片（`session/inline-image-retention.ts`：64 MiB 触发、32 MiB 目标、最旧优先，`:29-31`）。这是本仓库「写入侧兜底 + 会话级预算」的既有范式 |
| artifacts 索引文件        | 有：会话删除批量清理（`packages/artifacts/src/manager.ts:88` 附近 `removeForDeletedSessions`）                                                                                             |

**结论**：往 `part_v2` 加全文会撞上「没有淘汰」这条天花板；往 spill 目录加全文能白拿两条清理路径。
前者正是 `AGENTS.md` 反复记录的 900 MiB `fileDiffs` / 232 MiB `modified_files_summary` 事故的成因。

---

## 候选方案对比表

| #     | 方案                                                          | 数据落在哪                                      | 进模型上下文？                                                                  | 保留 / 膨胀影响                                                           | 清理故事                       | 实现成本                                                                 |
| ----- | ------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------ |
| **A** | 全文塞进 `tool_result`（放大 preview 或加 `full` 字段）       | `part_v2.data`（+ `session_run_events` 第二份） | **是**。模型视图无白名单（`tool-output-model-view.ts:9-14`），存多少看多少      | 极坏：200 条 × 20 KB = 4 MB，是存储上限 200k 的 20 倍，`part_v2` 又无淘汰 | 无                             | 最低（改一个常量）——但会**打坏现有卡片**（见不可做 #1）                  |
| **B** | 新增 RunEvent 类型承载子调用全文                              | `session_run_events.payload_json`               | 否（run events 不参与 `toModelMessages`）                                       | 坏：单行 >1 MiB 会被 replay **静默跳过**；表已 717 MB / 486 万行          | 有（50 scope + janitor）       | 高：改 `RunEvent` 封闭联合 + 前端全部 `apply*` 分支 + 担心双通道重复应用 |
| **C** | 每个子调用存成 artifact                                       | `artifacts-index.json` + 磁盘                   | 否                                                                              | 索引膨胀 + **每次 `add()` 全量重写索引**（O(n²)）                         | 有（会话删除）                 | 中高：污染产物中心；30~400 次索引重写                                    |
| **D** | 新建专用表（仿 `session_paste_contents`）                     | 新表                                            | 否                                                                              | 可控，但需自己定保留策略并接进 janitor                                    | 需自建（FK CASCADE + janitor） | 高：DDL + store + 读取路径 + 退役策略                                    |
| **E** | **复用 `tool-output-spill`（按子调用粒度）** + 只读 HTTP 端点 | `<dataDir>/tool-outputs/<sessionId>/*.txt`      | **否**（spill 只经 `read_tool_output` 取回，而子调用没有独立 tool_result 可查） | 最小：已有 7 天 + 会话删除两条清理；不写 DB、不动索引                     | **免费**（两条既有路径）       | **最低**（一期两个函数的局部改动）                                       |
| **F** | 只扩大 preview，不做任何新存储                                | 同 A                                            | 是                                                                              | 同 A                                                                      | 无                             | 最低——但会让 `calls` 结构塌陷，**不可行**                                |

---

## 推荐方案：E，分三期

### 一期：子调用全文落盘 + 重放无损（不改执行模型、不改 schema、不改前端）

**新增** `services/agent-gateway/src/tools/sandbox/sub-call-output-spill.ts`（薄封装，不改 `tool-output-spill.ts` 一行）：

```ts
// 文件名规则：<safeToolCallId>__c<index>.txt
// safeToolCallId = 命中 SAFE_ID_PATTERN 就用原文，否则用 sha256(toolCallId).slice(0,32)
// （`:23` 的正则不允许 ':' 与 '#'，而 ${toolCallId}:code:${index} 一定不合法）
export function subCallSpillKey(toolCallId: string, index: number): string;
export function spillSubCallOutput(input: { sessionId; toolCallId; index; output: unknown }): void;
export function readSubCallOutput(input: {
  sessionId;
  toolCallId;
  index;
}): SubCallSpillRecord | null;
```

**文件内容必须带类型标记**（这是本方案唯一容易做错的地方）：

```jsonc
{ "v": 1, "kind": "string" | "json", "text": "<stringifyUnknown(output)>" }
```

为什么：`tools.read` 返回**对象**（正文在 `.content`），`tools.glob`/`grep` 返回**裸字符串**
（`code-tools.ts:186-190` 的工具描述把这点写成了契约）。若只存序列化文本、读回时一律给字符串，
脚本里的 `(await tools.read(p)).content` 会变成 `undefined`——正是 `AGENTS.md` 反复警告的
「字段猜错不报错，只静默拿到 undefined」。所以 `kind==='string'` 时原样回字符串，否则 `JSON.parse` 回原对象。

**写入点**：`tools/sandbox/handlers/code.ts:272` 的 `settle()` 里。
`settle` 是**每个 index 恰好调用一次、且按 index 递增**的唯一收口（成功 / 错误 / 跳过 / 待审批四条分支都走它，
见 `:296,311,342,359,373`），因此「`calls[]` 数组下标 == 子调用 index」在一期内恒成立。在 `settle` 前加一行落盘即可：

```ts
spillSubCallOutput({
  sessionId: ctx.sessionId,
  toolCallId: request.toolCallId,
  index,
  output: rawOutput,
});
```

`ctx.sessionId` 已在同文件被使用（`:392` 的影子探针日志），无需新参数。

**读取点**：`routes/blocked-tool-call-resume.ts:104`。
把 `{ preview: record['preview'], isError }` 换成「先试 spill 全文，没有就回退 preview」：

```ts
const spilled = readSubCallOutput({ sessionId, toolCallId: part.toolCallId, index });
output: spilled ? { full: spilled, isError } : { preview: record['preview'], isError };
```

`sessionId` 在该函数作用域已有（`replayBlockedToolCalls` 的 `input.sessionId`，`:129` 的调用点就在其中），
只需给 `readResumeCompletedSubCalls(part)` 加一个参数。

**`code.ts` 的 resumed 分支要跟着改**（`code.ts:301-324`）：
现在它读 `cached.preview` 并在 `calls[]` 里写 `preview`。一期改成
「脚本拿到 `cached.full` 的真值（按 kind 还原类型），`calls[].preview` 仍写预览」。
**`calls[]` 的形状一个字都不能变**——它是模型可见的，也是卡片读的（`run-code-tool-call-card.tsx:167`）。

**预算**（必须有，否则一条 `while(true) await tools.read(bigFile)` 能写出 80 MB）：

| 常量                              | 建议值 | 说明                                                                                    |
| --------------------------------- | ------ | --------------------------------------------------------------------------------------- |
| `SUB_CALL_SPILL_MAX_CHARS`        | 1 MiB  | 单条子调用上限，超出只存头部 + 标注                                                     |
| `SUB_CALL_SPILL_RUN_BUDGET_CHARS` | 32 MiB | 单次 `run_code` 总量；用尽后**停止落盘**，重放回落 `degradedCalls`                      |
| 触发阈值                          | 不设   | 低于阈值也落盘（300 字符的预览本来就够用，但一致性更重要；不做「小于 N 不落盘」的分支） |

预算用尽时**不得报错**——沿用 `spillToolOutput` 的失败语义（`tool-output-spill.ts:50-68`：只 `warn`、返回 `null`），
重放走既有回退路径，`degradedCalls > 0` 继续如实回报。这是「能力降级不改变执行结果」的原则。

**一期明确不做**：不给 `read_tool_output` 加「读子调用」的能力。否则模型可以主动把全文拉回上下文，
PTC 省上下文的意义就消失了（`code-tools.ts:86-91`）。

### 二期：UI 取回（仍不改 schema）

**新增只读路由**（`services/agent-gateway/src/routes/`，与 `sessions.ts` 同族）：

```
GET /sessions/:sessionId/tool-outputs/:toolCallId/sub-calls/:index
  → 200 { kind: 'string'|'json', text, truncated?: number }
  → 404 文件不存在（前端据此回退到 calls[].preview，不是错误）
```

硬约束：

1. 归属校验复用 `ensureSessionOwned(sessionId, user.sub)`（与 `routes/artifacts.ts:322` 同口径），
   命中但会话不符一律 404（不要把「无权限」与「不存在」区分开）。
2. `index` 与 `toolCallId` 都必须过 `isSafePathSegment` / `SAFE_ID_PATTERN` 校验，路径必须落在 spill root 之下
   （复用 `tool-output-spill.ts:37-46` 的纵深防御，不要自己拼路径）。
3. **客户端必须经 `@openAwork/web-client`**：在 `packages/web-client/src/` 新增 `createToolOutputsClient`
   （仓库硬规则：`apps/` 与 `packages/` 禁止直连 `fetch`）。移动端消费需先
   `bun run --filter @openAwork/web-client build`，否则 `dist` 滞后会静默 `undefined`。
4. 前端 `RunCodeToolCallCard` 的子调用行（`run-code-tool-call-card.tsx:225-246`）加一个「查看全文」按钮：
   点击才请求，未命中就保持预览。**不要在一次渲染里对所有子调用并发拉取**——一个脚本 200 条子调用，
   200 个请求会把同一 origin 的 6 条 HTTP/1.1 连接占满（`AGENTS.md` 有这条容量约束的完整记录）。

**顺带可解的历史欠账**：同一条端点加一个不带 `sub-calls` 的变体
`GET /sessions/:sessionId/tool-outputs/:toolCallId`，把**顶层**工具的 spill 全文也开给 UI。
今天这部分数据在磁盘上但零出口（见现状 §5），是纯增益。

### 三期（可选，未验证必要性）：需要「检索 / 统计 / 分页」时再考虑专用表

只有当出现「按工具名聚合子调用耗时」「跨会话搜索子调用输出」这类需求，才值得上新表。
届时可直接照 `session_paste_contents` 的形态（`infra/db.ts:785-794`），并把 spill 的 7 天语义换成
「表 + janitor」，避免两套保留策略并存。

---

## 不可做的事

### 1. 不要把全文放进 `tool_result`（含算术）

- 模型视图没有白名单：`tool-output-model-view.ts:9-14` 明确「without imposing a per-result text ceiling」。
  所以 `output` 里多写一个字节，就是模型上下文里多一个字节。
- 算术：只读额度 400 次（`code-tools.ts:35`）。一次 `read` 常见产出 20–200 KB。
  即便只按 `calls[]` 封顶的 200 条算，200 × 20 KB = **4 MB**；
  按最坏 400 × 200 KB = **80 MB**。
- 存储闸门 `MAX_STORED_TOOL_OUTPUT_CHARS = 200_000`（`tool-result-contract.ts:49`）会立刻把整条 output
  `slice` 成**字符串**（`:92`），于是前端 `parseRunCodeOutput` 解析失败（`run-code-tool-call-card.tsx:52-60`），
  `calls` / `logs` / `degradedCalls` 全部消失。
- 模型侧还会被 50 KiB 头部保留再砍一刀（`tool-output-truncator.ts:49`），200 条记录里后面的**整块丢掉**。
- 一句话：**「放大 preview」不是变贵，是让卡片直接坏掉。**

### 2. 不要复用 `session_run_events` 承载子调用全文

- 单行预算 1 MiB（`run-event-size-budget.ts:1`），**超限的行在重放时被静默跳过**
  （`session-run-event-replay.ts:44-58`）。这会造成最坏的失败形态：网关重启后重连，子调用输出「有时有、有时没有」，
  而且没有任何错误提示。
- 该表已经是 1.62 GB 参照库里最大的一块（717.5 MB，`session-run-events-retention-plan.md` §0），
  平均 304 B/行。往里塞大 payload 是在给已经被治理过的表重新制造体积问题。
- 它是「重放加速器」不是「归档」。把归档塞进来，等于让每个客户端重连时多下载一遍全文。

### 3. 不要用 `identity` 做 spill 文件名

`identity` = `<toolName>#<sha256 前 16 位>`（`tools/sandbox/sub-call-identity.ts:44-58`）。
同一脚本里**完全可以有两条参数完全相同的调用**，`ResumedSubCallPool` 专门用「多重集」语义处理这一点
（`sub-call-identity.ts:47-52` 的注释）。按 identity 命名会让后一条覆盖前一条。
必须用 `index`。

### 4. 不要新建 RunEvent 类型并在客户端 replay 里还原一遍

实时 replay（`session-run-events`）与 `message_v2` 快照是两条独立通道，二者会在前端被不同分支消费。
同一条子调用输出在两处还原，就会出现「刷新后多一份 / 重放时少一份」的双写问题——
这正是 `AGENTS.md` 里「同一轮已在跑时的接管」与「多端实时」两条不变量反复处理的那类缺陷。

### 5. 不要在**一期**把 spill 全文接进 `read_tool_output`

`read_tool_output` 在 `CODE_RUN_READ_ONLY_TOOLS` 白名单里（`code-tools.ts:59-89`），
意味着脚本内可以调用它。若它同时能读子调用 spill，模型就能写两行代码把所有全文拉回上下文，
PTC 的核心收益（省往返 + 省上下文）当场归零，而且**比逐个调用更贵**（多一层代码）。

### 6. 不要为这个功能新增 HTTP `bodyLimit` 依赖的上传路径

一期是**网关自己写盘**，没有上传。若误用 artifacts 的上传路由（`routes/artifacts.ts:314`，40 MiB / base64），
会引入 4/3 膨胀与客户端参与的写入路径——而子调用输出本来就已在网关内存里。

---

## 验收标准

### 一期（必须全部通过）

1. **落盘保真**（`services/agent-gateway/src/__tests__/tools/code-run.test.ts` 新增用例）
   - 假工具返回 5 000 字符字符串 + 一个对象 `{ content: 'x'.repeat(5000) }`；
   - 断言 spill 文件内容按 `{ v, kind, text }` 可解析，且 `kind` 分别为 `'string'` / `'json'`；
   - 断言 `output.calls[n].preview.length <= 300 + 22`（预览没被放大）；
   - 断言 `JSON.stringify(output).length` 不因落盘而变长（上下文体积零变化）。
2. **重放无损**（同上文件，扩展现有 `:202` 的「续跑命中时不再执行子调用，并标记为降级」）
   - 造一条带 `pendingPermissionRequestId` 的 `tool_result`，`calls[]` 里有 1 条 completed；
   - 断言重放后**脚本拿到的返回值类型与首次一致**（字符串仍是字符串、对象仍有 `.content`）；
   - 断言 `executeNestedTool` 调用次数不增加（副作用不重复）；
   - 断言 `degradedCalls === 0`；**同时**保留一条「spill 缺失时回退」的反向用例，`degradedCalls === 1`。
3. **预算护栏**（同上）
   - 单条超 `SUB_CALL_SPILL_MAX_CHARS` → 只存头部并标注，脚本仍拿到完整值（内存不受影响）；
   - 累计超 `SUB_CALL_SPILL_RUN_BUDGET_CHARS` → 停止落盘、不抛错、后续重放回落 preview。
4. **清理**（扩展现有 `__tests__/tools/tool-output-spill.test.ts`）
   - `removeSessionSpillDirectory(sessionId)` 后 `readSubCallOutput` 返回 `null`；
   - `pruneStaleSpilledToolOutputs({ maxAgeMs: 0 })` 后同样返回 `null`；
   - 新增的 `__c<index>.txt` 命名能被这两条既有路径覆盖（即不需要额外清理代码）。
5. **路径安全**
   - `toolCallId` 含 `:` / `#` / 超 128 字符时，`subCallSpillKey` 给出 hashed 键且读写一致；
   - 构造 `../` 注入必须落到 `null`（复用 `tool-output-spill.ts:37-46` 的断言风格）。

### 二期（必须全部通过）

6. **端点契约**（新增 `__tests__/routes/session-tool-output.test.ts`）
   - 他人会话 → 404；不存在的 index → 404；命中 → 200 且 `text` 与 spill 文件逐字节一致；
   - `index` 传 `-1` / `abc` / `1e999` → 400 或 404（不得落到文件系统）。
7. **前端降级**（`apps/web`，用包脚本跑：`bun run --filter @openAwork/web test`）
   - 端点 404 时卡片仍渲染 `calls[].preview`，不出现空行、不 console.error；
   - 只有点击「查看全文」才发请求（断言首次渲染的请求数为 0）。

### 全局回归（不可豁免）

8. `bun run --filter @openAwork/agent-gateway test:unit src/__tests__/tools/code-run.test.ts`
9. `bun run --filter @openAwork/agent-gateway test:unit src/__tests__/tools/tool-output-spill.test.ts`
10. `bun run preflight`（格式 / lint / 类型 / 依赖对齐）

---

## 未验证 / 已知边界

- **未实测**：现状 §4 推导出的「最坏情况下 `run_code` 输出达 ~208k 字符、超过 200k 存储上限后整条塌成字符串」
  是按常量算出来的（200 条记录 × ~440 字符 + 200 条日志 × 500 + 20k 结论），**我没有构造该输入去跑**。
  它影响的是「一期是否顺带修这个塌陷」，不影响方案选型——但若二期要让卡片可靠渲染，需要确认这条是否真的可达。
- **未验证**：`request.toolCallId` 在实际 Provider 下的字符分布。上游 Anthropic 是 `toolu_*`、OpenAI 是 `call_*`，
  都落在 `SAFE_ID_PATTERN` 内；但仓库里没有任何地方对 toolCallId 做过格式校验，所以 hashed 回退是必须的（不是可选优化）。
- **未验证**：`part_v2` 是否真的完全没有淘汰路径。我 grep 了 `prune` / `scope-recency-index` / `retention`，
  只找到内联图片预算（`inline-image-retention.ts`）与 run-event / session-entry 两条；
  但 `infra/db.ts` 里还有一些 `_order_repair` / 幽灵行清理逻辑，我没有逐条读完，不能断言「绝对没有」。
- **已知边界**：一期之后，重放的**数据**不再降级，但 D1（`docs/architecture/ptc-no-replay-plan.md`）**仍然存在**——
  参数漂移的副作用调用依旧会被当成新调用再执行一遍。本文不改变那件事，也不应被当成它的替代品。
- **已知边界**：spill 的 7 天过期按**目录 mtime** 判（`tool-output-spill.ts:107-125`），活跃会话的文件会随写入刷新；
  若某会话 7 天不产生任何 spill 但用户 30 天后才回来看历史卡片，全文已不可读——UI 必须把 404 当常态处理。
