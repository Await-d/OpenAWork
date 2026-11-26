# 派工的产品定位：决策依据

> 这份文档回答一个问题：**派工应该做成「对话里的一种回复」还是「独立的管理页面」？**
>
> 写它的原因：实现已完成、功能可用，但呈现方式我按后台面板做了一版，与用户预期不符。与其反复猜测，不如把已核实的市场事实、我们自己的代码现状、以及每种选择的真实代价摆出来，让决策有据可依。

---

## 一、市场事实（核实过，不是印象）

### 1.1 Claude（claude.com/product/overview，2026 年抓取）

**产物形态**：对话流，任务在对话里推进，每一步都有可见的执行条目。

**核实到的具体证据**——示例任务被拆解成这样带勾选的步骤清单：

```
拆解决策与行动项
  ✓ 检查本周会议，下次团队同步是周四      [Google Calendar]
  ✓ 把清单发到 #product-team              [Slack]
  持续生效：本周每场会议之后
```

```
读取 #feedback 的 128 条消息             [Slack]
读取 46 个支持工单与问卷回复             [Gmail]
写摘要，先说要注意什么                   [Word]
```

关键观察：

- **步骤不是「任务管理」，是「执行过程的可视化」**。每条前面是动词（读/写/检查/发），后面挂一个来源图标，说明「我在哪个工具里做了什么」。
- **没有看板、没有状态列、没有优先级字段**。任务本身就是对话的一次回复。
- **「持续生效」是一个状态**（`Now standing: after every meeting this week`）——周期性任务也表达为对话里的一句话，不是单独的调度界面。

### 1.2 Manus（manus.im，2026 年抓取）

**产物形态**：对话入口。

**核实到的证据**：

- 首页主文案：`What can I do for you?` + 输入框 + 快捷意图胶囊（Create slides / Build website / Create games / Video / Design / More）。
- 品牌主张：`Less structure, more intelligence.` —— 明确把「少一点结构」当卖点。
- 对比表里，它把传统建站工具的 `Drag-and-drop templates` 列为劣势，把自己定位成 `Conversational full-stack development`。
- 三步流程：`1. Prompt → 2. Build → 3. Launch & Grow` —— 全在对话里完成。

### 1.3 我们能引用的结论

市场上这两家（一个通用助手、一个通用 Agent）**都没有把多任务做成独立的管理后台**。它们把「一次任务」压成对话里的一次回复，用步骤清单表达执行进度。

**但必须说清这个证据的边界**：

- 这只是**两个产品**，不是「整个市场」。企划类工具（Linear、Asana、Notion）确实是列表/看板，但它们解决的是「人与人协作的任务管理」，不是「Agent 替我干活」。
- 我**没有**核实到 Devin、Operator 等产品的内部界面细节（搜索引擎返回的结果质量太差，只有百科词条），所以不引用。
- 结论的强度是「主流 AI Agent 产品的默认入口是对话」，不是「对话是唯一正确答案」。

---

## 二、为什么我第一版做错了

我一开始把派工做成了**三栏工作台**（左列表 / 中详情 / 右状态），这个形态**本身没错**——它确实是一种有效的信息组织方式。错的是**默认入口**：

|          | 我做的                    | 市场做法               | 差异的实质                                                         |
| -------- | ------------------------- | ---------------------- | ------------------------------------------------------------------ |
| 入口     | 侧边栏一个独立页面        | 就在对话里说一句       | 用户要先**想到**「去派工页」，而不是「顺口提一句」                 |
| 心智     | 「这是个待办管理工具」    | 「这是 AI 在替我干活」 | 前者是**我管理任务**，后者是**任务自己跑**                         |
| 首次使用 | 看到一个空列表 + 创建表单 | 看到一个输入框         | 前者的空态是「你还没建过任何派工」，后者的空态是「你想让我做什么」 |

**最根本的一条**：派工的价值是「把一件事拆给多个 Agent 并行跑」。用户感知到的应该是**结果在陆续回来**，而不是**我在维护一张任务表**。我把「过程可视化」做成了「记录管理」。

---

## 三、我们自己的代码现状（影响改造代价）

核实过的实际情况：

| 项           | 现状                                                            | 对改造的影响                               |
| ------------ | --------------------------------------------------------------- | ------------------------------------------ |
| 派工路由     | `/dispatches/:dispatchId?`（`App.tsx:1019`）独立路由            | 改成对话内呈现，此路由可保留为「进阶视图」 |
| 侧边栏入口   | `RailIcon.tsx:72` 有「个人派工」独立导航项                      | 若改对话为主，此项需降级或移除             |
| 页面代码量   | 9 个文件、1111 行                                               | 规模不大，**重做代价可控**                 |
| 后端接口     | 完全独立于会话体系（`/dispatch-assistant`，自己的 SQLite 三表） | **这是最大的不确定点**，见下               |
| 与聊天的关系 | 派工**不产生也不依附会话**；追问走自己的 `threadId`             | 「在对话里发起」需要新增一层桥接           |

**关键发现**：后端目前是**完全独立的一条链**——派工不创建会话，聊天也不知道派工的存在。这不是改样式能解决的：真要做成「对话里顺口提一句」，需要新增「会话消息 → 触发派工 → 结果回写为会话消息」的桥接层。这是**后端改动**，不是前端改动。

我不知道这个桥接的复杂度，需要读会话与消息的写入路径才能判断。**我没有读过，所以不猜。**

---

## 四、三种选择的真实代价

### 方案 A：对话为主入口

- **前端**：在 `ChatPage` 的 composer 里加「派工」意图；消息流里渲染计划卡（`dispatch-chat.html` 变体 ①）
- **后端**：新增「会话 ↔ 派工」桥接——派工结果需要以 `synthetic` 或 `assistant` 消息写回会话（项目里已有 `synthetic-message-injection`，可能可复用，**未核实**）
- **代价**：前端中等，**后端不确定**；`/dispatches` 页面保留为「所有派工总览」的进阶入口
- **收益**：符合市场主流心智，首次使用零学习成本

### 方案 B：保持独立页面，只重做视觉

- **前端**：把现有三栏改成有辨识度的工具界面（`dispatch-layouts.html` 方案 A 为底，修掉已发现的边界/留白/层级问题）
- **后端**：零改动
- **代价**：低，纯前端
- **收益**：立刻可用、可控；但「要想到去用它」的门槛仍在

### 方案 C：先做 A 的前端部分，桥接后置

- 在聊天里能发起派工、能看到结果回流（前端 mock 或复用现有轮询接口），但桥接先用**最薄的一层**：派工完成后往会话里塞一条结构化消息，不做双向绑定
- **代价**：前端中等，后端小
- **风险**：薄桥接可能重做——如果后面发现需要真正的会话-派工绑定

---

## 五、我的建议

**方案 A。原「两步走、前端先行」的排法已被推翻**，理由见第六节——前端先行会拿伪造的时间戳做虚拟化高度，真实数据一到就白做，且白做的正是最难的那部分。

> 后续章节（第六、七节）是在实现 `DispatchPlanCard` 之后补的核实结论。方案 A 的方向不变，**执行顺序与渲染形态被修正**。

---

## 六、桥接可行性核实结论（实现后补证）

### 6.1 三个原「未核实」项，现在的答案

| 原判断                                               | 核实结果                                                                                                                                                                                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 「`synthetic-message-injection` 可能可复用，未核实」 | **可复用且是唯一正解**。`injectSyntheticSessionMessage({sessionId,userId,notificationId,text,metadata})` 按 `notificationId` 幂等（同时作消息 id），落 `role:'synthetic'`，**不唤醒执行体**。见 `message/synthetic-message-injection.ts` |
| 「后端桥接是最大不确定点」                           | **不是架构风险，是工作量风险**。注入 / 通知 / 归属校验全有现成件，缺口只有「派工表没有会话列」这一条硬约束                                                                                                                               |
| 「派工与聊天无关」                                   | 确认：`dispatchDraftInput` 只有 `request` + `excerpt`，**没有 sessionId**；`dispatches` 三表**无任何 session 列**；composer 零集成                                                                                                       |

### 6.2 原方案的执行顺序是错的

原计划「先做前端、可独立验证」不成立。前端加完渲染器后，**没有任何数据会进到会话时间线**——派工不写消息、草稿不带 sessionId。前端会变成一个永远收不到输入的组件。

更糟的是隐藏成本：新增 group kind 的代价几乎全在 `estimateGroupHeight` / `getGroupLayoutSignature` 的虚拟化正确性上。前端先行等于用**伪造的 `createdAt`** 去调高度估算，真实数据到达后要重调——而这是整个改动里最难的部分。

**修正：后端锚点先行。** 判据是「锚点身份」：卡片在时间线里的位置由 `createdAt` 决定，而 `createdAt` 只能来自那条被写进消息历史的消息。

### 6.3 渲染形态：新增 kind，**不扩** `SyntheticNoticeSource`

核实到 `isNoticeSource` 是白名单（`'subagent' || 'cron'`），`parseSyntheticNotice` 依赖它分流。若把 `'dispatch'` 加进这个枚举，dispatch 锚点会被 notice 收集器抓走，**同一条消息渲染两次**（notice 行 + 卡片）。

但直接不扩也过不了编译：`injectSyntheticSessionMessage` 的 `metadata` 是硬类型 `SubagentNoticeMetadata`（`source: SyntheticNoticeSource`）。两边的说法都不完整。

**最终做法**：

- `SyntheticNoticeSource` 保持 `'subagent' | 'cron'` 不变 → notice 收集器天然忽略 dispatch 锚点
- 在 `shared` 新增独立类型 `DispatchAnchorMetadata = { source: 'dispatch'; dispatchId: string; itemCount: number }`
- `injectSyntheticSessionMessage` 的 `metadata` 放宽为 `SubagentNoticeMetadata | DispatchAnchorMetadata`
- 前端新增 `ChatRenderGroup` 第三成员 `kind: 'dispatch-card'`，走专用渲染器（复用已实现的 `DispatchPlanCard`）
- 补一条测试锁死「dispatch 锚点永不产出 notice 行」，不依赖「未知 source 恰好被白名单拒绝」这个偶然

### 6.4 写一次 + 前端轮询，**绝不**每次状态迁移写消息

`role: 'synthetic'` 经 `native-message-bridge` 会**降级为上游 `user`**。按状态迁移写消息等于每轮历史里塞一串「用户说：第 2 项完成了」，模型可能把它当指令去执行——这不是 token 账的问题，是行为问题（与子代理唤醒预算 `task-wake-budget.ts` 是同一个理由）。

一条派工最少的写入次数是 `1 + 5 项 × 3 状态 = 16` 条，带 retry 无上界。

**不变量：同一 dispatch 的 synthetic 消息数量恒为 1。** 锚点只承担「位置 + 身份」，状态一律由前端 `GET /dispatch-assistant/:id` 拉取。

### 6.5 时间戳口径（曾担心错位，实际安全）

`readGroupTimestamp` → `readEntryTimestamp` → `toTimestamp(message.createdAt)`，而 `toTimestamp` 接受 `number | string`，数字直通、字符串走 `parseServerTimestamp`（按 UTC）。

只要锚点组用**同一条 message 的 `createdAt`**，与 notice 的 `createdAt` 天然同源同口径。**但新 kind 必须复用 `toTimestamp` 归一，不得直接取字符串字段**——否则字符串与数字比较会静默错序。

### 6.6 接入点清单（已核实，非推测）

> 下表在实现过程中被修正过两次，记录的都是**实际落地**的位置。
> 其中「team 侧」与「回滚裁剪」两行是原方案漏掉、实施中补上的。

| 位置                                                         | 要做的事                                                                                                                                                                           |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/dispatch-migration.ts`                                | 加 `origin_session_id TEXT`（nullable，**不 unique**——一会话多次派工是正常用法），照 `created_at` 那段的 PRAGMA 探测 + SAVEPOINT 模式                                              |
| `dispatch-contract.ts`                                       | `dispatchDraftInput` 加 `originSessionId?: string`（`.strict()` 下新增可选字段向后兼容）                                                                                           |
| `dispatch-store.ts` `createDispatch`                         | 写列 + 复用既有会话归属校验，非本人会话 404                                                                                                                                        |
| 建单成功之后                                                 | `injectSyntheticSessionMessage`，`notificationId = \`dispatch:${id}\``，**失败只 warn 不回滚建单**                                                                                 |
| `chat-message-group-list.tsx`                                | 5 处分支（`readGroupTimestamp` / `ChatGroupBlock` / `readGroupContentMetrics` / `getGroupLayoutSignature` / `estimateGroupHeight`）——加第 3 成员会**编译报错**逐处收敛，不会静默漏 |
| `subagent-notice-groups.ts`                                  | `noticeGroups` 参数泛化为 `ChatOverlayGroup`（通知 + 派工锚点共用一套插入算法）                                                                                                    |
| `use-chat-render-data.ts` ×2、`use-team-render-groups.ts` ×1 | 3 处 merge 调用接新组                                                                                                                                                              |
| `ChatConversationView.tsx` / `TeamConversationLayout.tsx`    | **空态门禁判据是 `messages.length` 而非 `groups.length`** —— 本方案里锚点就是一条 message，闸门无需改（这是锚点方案顺带消掉的问题）                                                |

**实施中补上的接入点（原方案缺失）：**

| 位置                                                                                                                                                                            | 做的事                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `use-session-snapshot-loader.ts`                                                                                                                                                | **首屏**从 `recovery.session.messages` 收集锚点。原方案只想到翻页路径，但 `prepareSessionRecoveryState` 产出的 `normalizedMessages` 已把 synthetic 行丢弃，只在翻页收集会让卡片必须滚到历史页才出现 |
| `use-session-history-loader.ts`                                                                                                                                                 | 翻页时向前合并锚点（按 `key` 去重），与通知同源同批                                                                                                                                                 |
| `rollback-derived-state.ts` + `use-rollback-derived-cleanup.ts`                                                                                                                 | 回合回退时按**通知的作废窗口** `[cutoffTimeMs, tombstoneAtMs)` 裁剪锚点。不新造判据——锚点和通知都是「本回合产生的 synthetic 消息」，维护两套语义迟早分叉                                            |
| `use-team-conversation-state-snapshot.ts` / `team-conversation-state-contract.ts` / `use-team-conversation-state.ts` / `use-team-render-groups.ts` / `TeamConversationView.tsx` | team 侧同一条链路的 5 个文件。注意 `UseTeamConversationSnapshotResult` 是**独立声明的返回类型接口**（不在 contract 文件里），只改实现不补接口会类型报错                                             |
| `dispatch-anchor-groups.ts`、`dispatch-anchor-card.tsx`                                                                                                                         | 收集函数与轮询容器（新文件）                                                                                                                                                                        |

**客户端身份的坑（实施中踩到）**：前端 `ChatMessage.role` 只有 `'user' \| 'assistant'`、且**没有 `metadata` 字段**——synthetic 消息在归一化阶段就被分流了。因此锚点必须像 `collectSubagentNotices` 一样**从原始 unknown 行提取**，不能遍历 `ChatMessage[]`。

### 6.7 折叠态是关键的成本技巧

虚拟化用 Fenwick 前缀和 + ResizeObserver 实测纠偏。**卡片默认折叠 + 折叠态固定高度**（如 64px），`estimateGroupHeight` 精确、零跳动；只有展开时才用「每项估算 + RO 覆盖」。

**实施时的修正**：`getGroupLayoutSignature` **刻意不含运行状态**，只取 `dispatch:${id}:${itemCount}`。签名一变就会触发虚拟化重算与重排，而状态每 2s 随轮询变化——写进签名等于让整个时间线每 2s 重排一次。状态只影响卡片内部高度，交给 ResizeObserver 实测纠偏。

没有这条技巧，展开态就需要真实的逐项高度模型，成本从「中」抬到「大」。

### 6.8 顺带该做的正确性 hook

会话删除时，把该会话下未终态的 dispatch 置 `cancelled`。否则「卡片已随消息删除、上游 API 仍在计价」是纯浪费。

### 6.9 明确延后（不是遗漏）

模型侧工具触发（只用 composer 入口）、WS/SSE 推送派工状态（2s 轮询与调度器节奏一致）、逐项 follow-up 的 UI（路由已存在）、单条 cancel/retry 按钮、批量 `?ids=` 拉取、让模型对派工完成「说点什么」（**故意不做**，理由见 6.4）。

---

## 七、待定事项

方向已拍定（对话为主入口），实现顺序与渲染形态已按第六节修正。还需确认的只剩：

1. **「所有派工总览」页面还要不要保留？** 我建议保留为「想看全部历史」的进阶入口，默认路径是对话。
2. **是否同批做「会话删除时取消未终态派工」？** 十几行代码，避免「卡片已消失、API 仍在计价」（见 6.8）。
3. **是否接受首版不做逐项 follow-up 的 UI？** 承接路由已存在，纯前端工作量，可放到下一增量。

---

## 附：已完成的、不受定位影响的部分

- 后端真实链路：成功 / 失败重试 / 取消三条链路，13 条断言全过（不 mock 派工代码，只拦最底层 `fetch`）
- 派工功能可用：开关默认开启，已重启生效
- 两个设计 demo 可直接打开对比：
  - `apps/web/harness/design-proposals/dispatch-chat.html`（对话式三变体）
  - `apps/web/harness/design-proposals/dispatch-layouts.html`（面板式三方案）
- 渲染验收：两个 demo 各 12 张截图，断言无横向溢出 / 关键区域可见 / 无控制台报错，全部通过
