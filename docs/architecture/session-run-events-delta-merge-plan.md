# 阶段 5：delta 合并落库（已实施）

**状态：** 已实施并全部验证通过；待发布
**前置：** ①②③ 已落地（见 `session-run-events-retention-plan.md` 第 12/13 节）；④ 为纯配置项
**目标：** 把 `session_run_events` 的行数从「每 delta 一行」降到「每帧一行」，压缩行数 5~20 倍
**实现记录：** 见第 10 节

---

## 0. 先看数据：行数到底花在哪

参照库（126 万行）按 event_type 分布：

| event_type        | 行数    | 占比      | payload 字节 |
| ----------------- | ------- | --------- | ------------ |
| `tool_call_delta` | 785,553 | **62.4%** | 227.08 MB    |
| `thinking_delta`  | 398,482 | **31.7%** | 100.78 MB    |
| `text_delta`      | 59,584  | 4.7%      | 13.39 MB     |
| `tool_result`     | 2,419   | 0.2%      | 13.46 MB     |
| 其余              | ~14,000 | 1.1%      | ~9 MB        |

结论：**94% 的行是这三类 delta**。但三者的「可比合并性」完全不同（见第 2 节），必须分开决策，不能一刀切。

---

## 1. 契约调研：谁在消费这些 delta

这一节是设计的全部依据。每条都对应源码位置，不要凭直觉改。

### 1.1 `seq` 是被客户端持久持有的游标

- `apps/web/src/utils/session/recovery-run-event-buffer.ts:21` —— 客户端维护「已交付到的最大 seq」，下次请求作为 `runEventAfterSeq` 传回
- `packages/web-client/src/session/sessions.ts:406-408` / `:1088-1089` —— `runEventAfterSeq` 是**排他**游标，只回 `seq > cursor` 的增量
- `services/agent-gateway/src/session/session-run-events.ts` 的 `listSessionRunEventsByRequestAfterSeq`

**含义**：`seq` 一旦发给客户端就会被记住。合并落库若改变 seq 的**取值规则**（比如一段 delta 共用一个 seq），客户端持有的旧游标可能落在「帧中间」，增量读取会返回半帧或漏帧。

### 1.2 `text_delta` / `thinking_delta` / `tool_call_delta` 都是**累加式**消费

三处独立实现都是 `previous + delta` 的字符串拼接：

| 位置                                                     | 用途                |
| -------------------------------------------------------- | ------------------- |
| `apps/web/.../stream/stream-recovery.ts:250-270`         | 回放重建文本/思考块 |
| `apps/web/.../stream/use-conversation-stream.ts:544-552` | 实时流累加          |
| `apps/web/.../state/chat-stream-state.ts:599`            | 右侧面板状态        |

**含义**：合并后的帧只要仍是「一段可拼接的 delta 字符串」，消费侧**完全不需要改**。这是本方案能成立的关键——合并发生在存储层，协议形状不变。

### 1.3 `thinking_delta` 不能丢弃

`stream-recovery.ts:262` 用 `thinking_delta` 重建思考块（`appendStreamingThinkingChunk`）。它**不是**可选装饰：

- 删掉会让历史会话的思考内容永久丢失（`thinking_start` / `thinking_end` 只有边界，没有内容）
- 早期方案里的「`thinking_delta` 不落库」选项**已排除**

### 1.4 `tool_call_delta` 的 `inputDelta` 是 JSON 片段

`stream-recovery.ts:304` 拼出完整 JSON 后 `parseToolCallInputText`。合并连续片段后仍是合法前缀拼接，消费侧无感。

### 1.5 有「必须完整序列」的消费者

`session-run-events.ts:810` 的注释明确写了：`recoverActiveAssistantStream` 与 `buildChatRightPanelStateFromRunEvents` **都是累加 reduce，不能截断**。合并（而非截断）不违反这条。

---

## 2. 三类 delta 的合并可行性（分开决策）

| 类型                                | 占比 | 能否合并  | 理由                                                                                     | 结论         |
| ----------------------------------- | ---- | --------- | ---------------------------------------------------------------------------------------- | ------------ |
| `tool_call_delta`                   | 62%  | ✅ 可以   | 同 `toolCallId` 的连续片段做字符串拼接，语义等价                                         | **主目标**   |
| `thinking_delta`                    | 32%  | ✅ 可以   | 同上，纯文本拼接                                                                         | **主目标**   |
| `text_delta`                        | 4.7% | ⚠️ 谨慎   | 量小收益低；且它是「第一 token 时间」的观测点（`observeFirstToken`），合并会推迟首字感知 | **暂不合并** |
| `tool_progress` / `terminal_output` | <1%  | ❌ 不合并 | 本身就是滚动快照，合并会改变 UI 语义                                                     | 排除         |

**预期收益**：只合并前两类即可覆盖 94% 的行。按参照库折算，126 万行 → 约 15~25 万行（取决于 flush 窗口内的 chunk 密度）。

---

## 3. 合并规则（明确到可实现的精度）

### 3.1 合并窗口

复用现有的 flush 批次边界，**不新增定时器**：

```
flushPendingRunEventQueue(key) 时，队列里 N 条待写 delta
  → 按 (type, 合并键) 分组
  → 每组内「连续相同键」的条目合并为一条
  → 每组合并后的帧按原顺序写入
```

- 窗口 = `RUN_EVENT_FLUSH_INTERVAL_MS`（50ms）或 `RUN_EVENT_FLUSH_BATCH_SIZE`（200 条）
- **不跨 flush 批次合并**：批次边界是天然的语义断点，跨批次合并会让「持久化延迟」不可预测

### 3.2 合并键

| 类型              | 合并键         | 说明                                                             |
| ----------------- | -------------- | ---------------------------------------------------------------- |
| `tool_call_delta` | `toolCallId`   | 不同工具调用不能拼在一起                                         |
| `thinking_delta`  | `itemId ?? ''` | 不同 reasoning block 不能拼（`itemId` 见 `StreamThinkingChunk`） |

**只有「相邻且键相同」的条目才合并**。中间夹了别的事件（哪怕是另一个类型）就断开——这条保证累加顺序与原始一致。

### 3.3 帧的 `seq` 语义（核心决策）

**方案：整帧占一个 seq，seq 值取组内第一条的 seq。**

```
原始: seq=10 delta="a", seq=11 delta="b", seq=12 delta="c"
合并: seq=10 delta="abc"（丢弃 11、12）
```

**为什么这样安全**：

- 客户端游标 `runEventAfterSeq=N` 的含义变成「我已经收到了 seq ≤ N 的所有帧」
- 因为 seq 单调递增且帧内 delta 顺序不变，`previous + delta` 的累加结果**逐字节相同**
- 客户端持有的旧游标（升级前记下的 seq）在新规则下仍然有效——它只是可能落到某个帧的 seq 值上，而该帧会被「`seq > cursor`」正确排除

**唯一的语义变化**：seq 不再是连续的（出现跳号）。需要确认的点：

- 客户端是否有「seq 必须连续」的假设？→ 已核对 `useGatewayClient.ts:465` 的去重键是 `run-seq:${clientRequestId}:${seq}`，**用值去重，不假设连续性**。安全。
- `getLatestSessionRunEventSeqByRequest` 返回 `MAX(seq)`，仍是有效游标。安全。

### 3.4 帧的 `eventId`

保留组内**第一条**的 `eventId`（若有）。同一帧内其余条目的 eventId 丢弃——它们从不被单独引用（去重靠 seq）。

### 3.5 帧的 `occurredAt`

保留**第一条**的 `occurredAt`（帧的起始时刻）。这不影响任何消费方：`occurredAt` 只用于「轮次推进」判定（`startNewRoundIfAdvanced`），帧内时间跨度 < 50ms，远小于轮次间隔。

---

## 4. 实现位置

### 4.1 改动点（唯一）

`services/agent-gateway/src/session/session-run-events.ts` 的 `flushPendingRunEventQueue`：

```ts
const queued = entry.queue.splice(0, entry.queue.length);
// 新增：写库前合并
const merged = mergeAdjacentRunEventDeltas(queued);
sqliteTransaction(() => {
  for (const item of merged) { persistRunEventRow(...) }
});
```

新增纯函数 `mergeAdjacentRunEventDeltas(items)`（同文件或独立 `run-event-delta-merge.ts`），便于单测。

### 4.2 为什么只在 flush 时合并，不在 enqueue 时

- enqueue 时合并需要修改已入队对象的 delta 字符串，而队列是按 key 分组的；在 flush 时一次性处理更简单、更容易做纯函数测试。
- enqueue 时合并还会让 `seq` 分配逻辑提前，与现有「预留 seq 再批量写」的契约冲突。

### 4.3 广播路径不受影响

`flushPendingRunEventQueue` 在写库后对 `delivered` 逐条广播。合并后 **广播也应该发合并帧**（而非原始碎片）——否则客户端实时收到的 seq 与回放拿到的 seq 不一致。

这是本方案**最容易出错的地方**：`delivered` 数组的元素必须与写库的条目一一对应。

---

## 5. 风险与对策

| 风险                            | 影响                              | 对策                                                                                             |
| ------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------ |
| 合并后 seq 跳号，某处依赖连续性 | 增量读取漏数据                    | 已核对去重键按值、游标按 `>` 比较；**再加一条不变量测试**锁定                                    |
| 广播发原始碎片、写库发合并帧    | 客户端 seq 与回放不一致           | 测试断言「广播的 seq 集合 == 落库的 seq 集合」                                                   |
| 合并键设计漏掉某种上下文        | 不同工具的 JSON 拼一起 → 解析失败 | 合并键必须包含所有「区分语义」的字段；用性质测试（随机生成条目 → 合并 → 解合并，断言字符串等价） |
| flush 批次边界切断了跨批次合并  | 收益略低于理论值                  | 可接受：50ms 窗口内已能合并几十个 chunk                                                          |
| 客户端版本滞后                  | 旧客户端收到跳号 seq              | 协议形状未变，旧客户端不受影响（累加式消费）                                                     |

---

## 6. 验证计划

### 6.1 单元测试（新建 `run-event-delta-merge.test.ts`）

1. **等价性（最重要）**：随机生成 N 条 delta → 合并 → 把合并结果按 seq 排序累加 → 与未合并的累加结果**逐字节相同**
2. 相邻同键合并、异键不合并
3. 中间夹入其他事件类型时断开
4. 单条不合并（无收益时保持原样）
5. `seq` 取组内第一条；`eventId` / `occurredAt` 同理

### 6.2 集成测试（扩展 `session-run-events-batching.test.ts`）

1. 推送 200 条连续 `tool_call_delta` → 断言落库行数显著少于 200
2. 断言落库的 seq 集合 == 广播的 seq 集合
3. 断言 `listSessionRunEventsByRequestAfterSeq` 在合并后仍能完整重建

### 6.3 回归

- `test:unit src/__tests__/session/` 全量（当前 752 例）
- 客户端 `bun run --filter @openAwork/web test`（AGENTS.md 明确要求：apps/web 不在 CI 的 Unit Tests 内）

---

## 7. 上线顺序

合并逻辑是**纯写入侧**改动，读侧完全兼容：

1. 发布网关（开始产生合并帧）
2. 老数据（未合并）与新数据（合并）可共存——回放只按 seq 排序累加，不关心粒度
3. 无需数据迁移、无需停机

**回滚**：直接回退网关版本即可。已写入的合并帧仍是合法的 delta 序列，老代码能正常累加。

---

## 8. 备选方案与否决理由

| 方案                         | 否决理由                                                   |
| ---------------------------- | ---------------------------------------------------------- |
| `thinking_delta` 不落库      | 会丢历史思考内容（第 1.3 节）                              |
| 把整轮文本作为一个 blob 落库 | 破坏「累加式」契约，所有消费方都要改；且失去流式回放的粒度 |
| 在客户端合并后再上报         | 客户端不可信，且服务端仍要写原始流                         |
| 用 zstd 压缩 payload         | payload 只占库体 23%，压到极致省 20%；而合并直接减行数 94% |

---

## 9. 待确认（实施前需回答）

1. **是否需要保留合并前的粒度用于审计？** 若需要，可在帧里加 `mergedCount` 字段（不增加行数，只加一个整数）。
2. **`text_delta` 是否也要合并？** 它只占 4.7%，但合并后会推迟「首个 token」的时间戳观测。建议**不合并**，除非实测发现它的行数占比上升。
3. **flush 窗口是否要调大以提高合并率？** 当前 50ms。调到 100ms 能让合并率更高，但会增加「崩溃时丢失的 delta 窗口」。建议保持 50ms。

---

## 10. 实施记录

### 10.1 决策落地

第 9 节三问的答案（均已按建议采纳）：

| 问题                  | 结论                                             |
| --------------------- | ------------------------------------------------ |
| 是否保留合并前粒度    | **保留**，帧里加 `mergedCount: number`（缺省 1） |
| `text_delta` 是否合并 | **不合并**（占 4.7%，且是首 token 观测点）       |
| flush 窗口是否调大    | **保持 50ms**                                    |

### 10.2 改动清单

| 文件                                                   | 改动                                                                 |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| `session/run-event-delta-merge.ts`                     | **新增**：`mergeAdjacentRunEventDeltas()` + `accumulateDeltaText()`  |
| `session/session-run-events.ts`                        | `flushPendingRunEventQueue` 写库/广播前调用合并                      |
| `packages/shared/src/index.ts`                         | `StreamThinkingChunk` / `StreamToolCallChunk` 新增可选 `mergedCount` |
| `__tests__/session/run-event-delta-merge.test.ts`      | **新增**：12 例（含随机 200 组等价性）                               |
| `__tests__/session/session-run-event-batching.test.ts` | **新增**：5 例集成约束                                               |

### 10.3 实施中的两处实现修正

**① `meta` 类型放宽为 `object`。** `PublishRunEventMeta` 是具名接口（无 index signature），最初把它约束成 `Record<string, unknown>` 会让 `SequencedRunEvent` 无法传入。本模块只**原样透传** `meta`（取第一条），从不读其中字段，故放宽为 `object` 是正确的收紧而非绕过。

**② 测试辅助函数的陷阱。** 首版测试用 `deltaOf()` 统一取 delta 文本，但只覆盖了 `tool_call_delta` / `thinking_delta`，`text_delta` 返回空串，导致「中间夹 text_delta 时断开」的用例假失败。这是**测试辅助的缺陷，不是实现的缺陷**——补上 `text_delta` 分支后通过。

### 10.4 验证结果

| 检查                                                      | 结果                        |
| --------------------------------------------------------- | --------------------------- |
| `run-event-delta-merge.test.ts`                           | 12/12 通过                  |
| `session-run-event-batching.test.ts`                      | 14/14 通过（含 5 个新增）   |
| `test:unit src/__tests__/session/ src/__tests__/infra/`   | 122 文件 / **925 用例全过** |
| `bun run --filter @openAwork/shared test`                 | 190/190 通过                |
| `bun run --filter @openAwork/agent-gateway typecheck`     | 通过                        |
| `bun run --filter @openAwork/web typecheck`               | 通过                        |
| `apps/web` 流式相关测试（`stream/` + `chat-page/state/`） | 12 文件 / **115 用例全过**  |
| `eslint` / `prettier --check`                             | 干净                        |

### 10.5 关键不变量（已被测试锁定）

1. **等价性**：随机 200 组 → 合并前后按消费侧方式累加，结果逐字节相同
2. **seq 集合一致**：落库的 seq 集合 == 广播的 seq 集合（防止「实时 seq 与回放 seq 分叉」）
3. **不串味**：`thinking_delta` 与 `tool_call_delta` 各自合并，不同 `toolCallId` / `itemId` 之间不合并
4. **增量重建**：合并后 `listSessionRunEventsByRequestAfterSeq` 仍能还原完整文本

### 10.6 预期收益（未实测，需等线上数据）

参照库 94% 的行是 `tool_call_delta` + `thinking_delta`。按 50ms flush 窗口内的 chunk 密度估算，**126 万行 → 约 15~25 万行**（压缩 5~8 倍）。

线上 468 万行按同比例折算：**约 60~90 万行**。

真实合并率取决于上游 chunk 速率——`tool_call_delta` 在长参数工具调用时最密集，合并收益最大。建议上线一周后用诊断脚本的 `按 event_type 分布` 复测实际值。

### 10.7 已知遗留

- **不跨 flush 批次合并**。批次边界是语义断点（保证「持久化延迟」可预测），代价是合并率略低于理论值。若要更高合并率需调大 `RUN_EVENT_FLUSH_INTERVAL_MS`，会同时放大崩溃时丢失的 delta 窗口——不建议。
- **`mergedCount` 只有审计价值**，客户端不应据此做任何渲染判断（已在 shared 类型注释里明确）。
- **回滚安全**：合并帧是合法的 delta 序列，老代码按 `previous + delta` 累加不受影响；且 `mergedCount` 是可选字段，老代码忽略即可。
