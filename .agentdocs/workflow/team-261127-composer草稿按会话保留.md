# team composer 草稿按会话保留（2026-11-27）

> 台账条目：TB-002（由 TB-001 拆出，见文末「台账联动」）
> 可写边界：`apps/web/src/pages/team/**` + `.agentdocs/workflow/team-*.md`

## 一、问题与证据

**现象**：在成员会话里打了半截需求，点「回到接待」（或抽屉里切 tab），再点回该成员，
输入框已空 —— 草稿静默消失。

**根因（三处叠加，缺一不可）**：

| 证据 | 说明 |
| --- | --- |
| `apps/web/src/pages/team/conversation/use-team-conversation-state.ts:144` | `const [input, setInput] = useState('')` —— 草稿只活在本 hook 实例的 React state 里 |
| `apps/web/src/pages/team/runtime/shell/controls/ConversationArea.tsx:172` | `<TeamConversationView key={receptionSessionId} …>` —— 接待会话切换即整树重挂 |
| `apps/web/src/pages/team/runtime/shell/session-view/LayerConversationDrawer.tsx:182,223` | 抽屉里的 `key={node.sessionId}` / `key={selectedSessionId}` —— 层内切 tab 同样重挂 |
| `apps/web/src/pages/team/conversation/TeamConversationLayout.tsx:985` | 「回到接待」只调 `recipient.onOpenSession(receptionSessionId)`，本身不清草稿 |

`key` 变化 ⇒ 组件卸载 ⇒ `useState('')` 重新初始化 ⇒ 草稿丢失。
既有的 jsdom 断言（`TeamConversationLayout.test.tsx:172-179`）只覆盖「点按钮当次不清空」，
**不覆盖重挂**，所以一直显示为通过。

**为什么不是「随便改」**：这是 TB-001 判据的第二半（「切换会话再回到接待后输入框草稿仍在」），
第一条 pend 里登记的功能缺口，不是本轮临时想出来的。

## 二、方案

分三层，全部落在 `team/conversation/`，不引入新依赖、不动 composer 组件：

1. **`team-composer-drafts.ts`（纯逻辑，进程内缓存）**
   - `Map<sessionId, text>`，key 用 `trim()` 后的会话 id；空 id 一律不缓存
     （否则「未指定会话」会变成所有会话共用的桶）。
   - `writeTeamComposerDraft`：内容 `trim()` 为空 ⇒ 删除条目（提交成功后 `setInput('')`
     自然回收，不需要在每个提交路径上补调用）；写入时先删后插，让 Map 的迭代顺序充当 LRU。
   - 上限 `TEAM_COMPOSER_DRAFT_MAX_SESSIONS = 24`，超出淘汰最久未写的会话。
   - **刻意不做长度截断**：截断会静默吞掉用户输入，比省那点内存糟得多。
   - **刻意不用 localStorage**：草稿可能含密钥 / 内网地址，且 team 会话是短生命周期；
     本项要求的是「页面内导航往返不丢」，进程内缓存已满足。刷新即丢是有意选择，
     写进注释与判据里，避免后人当成缺陷「修」成持久化。

2. **`use-team-composer-draft.ts`（hook，唯一接线点）**
   - 首次挂载用 `useState(() => readTeamComposerDraft(sessionId))` 读回草稿。
   - 一个 effect 同时负责「落盘」与「切会话换桶」，顺序不能拆成两个 effect
     （分开写会先拿新 sessionId 覆盖旧会话的最后一次输入）：
     ① 会话 id 变了 ⇒ 先用**旧 id** 落盘最后一帧输入，再 `setInput(新会话草稿)`；
     ② 没变 ⇒ 正常写回当前会话。

3. **`use-team-conversation-state.ts`**：`useState('')` 换成 `useTeamComposerDraft(sessionId)`，
   `input` / `setInput` 的出参形状不变（`TeamConversationState` 契约零改动）。

## 三、可验证判据

| 判据 | 验证方式 |
| --- | --- |
| 同一会话重挂（模拟导航往返）后草稿仍在 | hook 单测：`unmount()` 后重新 `render`，`input` 等于离开前的文本 |
| 会话 A 的草稿不会出现在会话 B | hook 单测：`rerender({ sessionId: 'B' })` 后 `input` 为 B 自己的值（默认空串） |
| 切会话时 A 的最后一帧输入不丢 | hook 单测：A 下 `setInput` 后立即 `rerender` 到 B，再回 A ⇒ 读到该文本 |
| 提交后自动回收，不会复活旧草稿 | store 单测：写入 `''` / 全空白 ⇒ 读取为空；hook 单测：`setInput('')` 后重挂为空 |
| 缓存不无界增长 | store 单测：写满 `MAX + 1` 个会话后，最早那个被淘汰；重写过的会话不被误淘汰 |
| 空 / 空白 sessionId 不共用桶 | store 单测：`write(null, 'x')` 后 `read(null)` / `read('a')` 均为空 |
| 既有行为不回归 | `bun run --filter @openAwork/web test`（含 `use-team-conversation-state.test.tsx:871` 的 `setInput` 断言） |

**不涉及布局 / 尺寸 / 省略号 / 主题变量**，故按门禁规则不需真实浏览器验收。

## 四、影响面与回归点

- `useTeamConversationState` 的 `input` / `setInput` 是 composer 的唯一数据源，
  受影响的消费方全部在 team 内（`TeamConversationView.tsx` 的接稿 / 菜单插入、
  `use-team-conversation-state-snapshot.ts:564` 的提交后清空、
  `team-conversation-view-host-interactions.ts` 的三处回填）。
  它们都通过 `setInput` 写入 ⇒ 一律经 hook 的 effect 落盘，无需各自补调用。
- 已知边界（**不做**，写进台账）：同一会话被两处同时渲染时，两个实例各自持有
  React state，缓存不是订阅式的，一端输入不会实时同步到另一端；
  再次挂载时以最后一次落盘为准。目前 team 只有「主对话区」与「抽屉」两个入口，
  且抽屉聚焦子会话、主区聚焦接待，实际不会同时编辑同一会话。

## 五、明确不做

- 不做 localStorage / IndexedDB 持久化（理由见方案 1）。
- 不做跨标签页 / 跨端同步。
- 不申请 `apps/web/harness/**` 写权限，因此 **TB-001 的三视口浏览器验收本轮不做**
  （见台账「需要人工决策」）。

## 六、台账联动

- `TB-001`（原条目）一分为二：
  - `TB-001` = 目标栏三视口不溢出 / 长名省略 —— 判据必须真实浏览器，验收入口在
    `apps/web/harness/**`（可写边界之外）⇒ 置 `blocked`，登记人工决策。
  - `TB-002` = 草稿按会话保留 —— 本轮执行（本文档）。
- 拆分理由：两项判据彼此独立（一项纯布局、一项纯状态），合并成一条会让
  「可写边界内能做完的部分」被「必须越界验证的部分」长期卡住。
