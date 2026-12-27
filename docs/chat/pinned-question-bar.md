# 顶部固定提问条（pinned question bar）

**位置**：`apps/web/src/components/conversation-runtime/views/`
**接入点**：`ChatConversationView` 的 `CONVERSATION_STREAM_STYLE` 容器内（滚动区之外）

## 它解决什么

读长回复时，用户提问会被顶出视口，读者失去「我在回答哪一问」的锚点。条只有 34px、单行、
不占布局高度，出现 / 收起只动 `transform + opacity` —— 一旦改成占布局，出现瞬间消息区整体
下移一次，正在读的那行会跳走。

## 数据来源：轮次台账（不是 `messages`）

固定条与右侧「历史输入」跳转列表共用**一份服务端台账**：

```
GET /sessions/:sessionId/turns?limit=60&before=<cursor>
→ { turns: [{ messageId, ordinal, preview, createdAt }], total, more, cursor? }
```

- `turns` 按**旧 → 新**返回，`ordinal` 是真实轮次号（按会话内全部 user 消息计），
  所以条上的 `#N` 不会因为「只加载了最近几十轮」而漂。
- 取值是**从新到旧分页**，`more` 为真时用 `cursor` 作为 `before` 向更早翻页；
  固定条的「↑」在首条且 `hasOlder` 时就是这个动作（标签随之变成「载入更早提问」）。
- 为什么不用 `session_composer_input_history`（输入框上下键那份）：它没有 `messageId`
  （无法做滚动锚点）、每会话只留 50 条、且记录的是提交文本而不是消息实体。

客户端状态在 `pages/chat-page/hooks/use-session-turn-index.ts`：会话切换 / token 变化重建，
**本地 user 消息数增加（发出新提问）时重拉最新页**并与已翻过的更早页按 `messageId` 合并，
拉取失败一律降级（条退回本地 `messages` 派生，序号退化为窗口内序号）。

## 判据：视口顶部所在的那一轮

- 锚点用 `[data-role="user"][data-message-id]`，缓存**内容坐标系**里的 `top/bottom`
  （`scrollTop + (元素视口位置 - 容器顶边)`），再与实时 `scrollTop` 比较。
- 命中条件是「**整条提问**都已越过容器顶边」（`bottom < scrollTop - 4`）：只露半截的提问
  不算遮住，避免条上引用一条用户还看得见的提问。
- 只按缓存判据会漏掉「从未挂载」的轮次（虚拟化卸载 / 分页裁掉），所以
  `resolvePinnedQuestionIndexWithMountedBoundary` 用「首个已挂载锚点的下标 - 1」做下界：
  它之前的轮次必然在视口上方，不需要任何坐标。
- **一条提问锚点都没挂载时**（视口停在超长回复中段 / 提问被「加载更早」裁掉），前两条
  判据都无从下手。此时用仅有的可靠信息补一层：宿主传入 `resolveMessageOrder`
  （消息 id → `messages` 索引），判据取「已越过顶边的已挂载行（任意 role）中最大的文档顺序」，
  它之前最近的一轮提问必然也被遮住（`resolvePinnedQuestionIndexByDocumentOrder`）。
  **必须要求该行整行越过顶边**：否则它之前的提问可能还露着半截。
  三条判据取 `Math.max`，坐标判据始终最精确、不被下界往回拉。
  漏了这一层，固定条会在最该出现的时候整条消失 —— 长回复超过「视口 + overscan」时，
  提问行从未进过渲染窗口，坐标缓存为空。

  已知盲区：若提问连 `messages` 都没有（被分页裁掉），它的文档顺序不可解析，不参与兜底；
  此时不显示比显示错误的轮次更好。

## 缓存的三条不变量

1. **滚动只补测未缓存锚点**：滚动不改变内容坐标，已有缓存依然有效。
2. **内容尺寸变化（`ResizeObserver`）必须全量重测**：流式增长、图片加载、折叠展开都会改变
   锚点**上方**的高度。全量测量顺带用「首个仍有缓存的锚点」的 `top` 位移量，把**未挂载**
   条目整体平移（`shiftPinnedQuestionMetrics`）—— 它们不会因为不在 DOM 里就逃过上方增高。
3. **切换会话清空整表**：不同会话的消息 id 可能复用，旧坐标会把条指到错误的轮次。

## 跳转

- 优先用缓存坐标算目标 `scrollTop`，**不用 `scrollIntoView`**：目标节点可能已被虚拟化卸载，
  而 `scrollIntoView` 会连带滚动所有可滚动祖先（把整页带走）。
- 目标没有坐标时走 `ensureMessageVisible`（与搜索浮层、历史跳转列表**同一入口**），等节点
  挂载后重新测量再落位；有界等待（1500ms），失败静默不动。
- **留白 44px 必须大于条高 34px**：否则跳转落点会被固定在顶部的条盖住，用户点了「回到这条
  提问」却看到条压着它的前两行。
- 落点复用搜索 / 历史跳转的 `data-search-flash` 高亮（`chat-message.css`）。

## 层叠：与左栏子代理运行列表的让位

固定条是 `left: 0; right: 0` 的**全宽**浮层（`z-index: 19`），而子代理运行列表
（`apps/web/src/pages/chat-page/panels/sub-agent-run-list.tsx`）同样贴在消息区左上角
（`z-index: 10`）。两者在顶部 34px 必然重叠，表现是列表表头
（`sub-agent-run-list__toggle`，含折叠按钮）被整块压住 —— 用户既看不到「子代理」标题，
也点不到那颗按钮。

收口方式：高度提升为 `:root` 上的 `--chat-pinned-question-height`（定义在
`pinned-question-bar.css`），列表的 `top` 从它取值（`var(--chat-pinned-question-height, 34px)`）。

- **必须定义在 `:root`**：CSS 自定义属性只向下继承，写在 `.chat-pinned-question` 自身
  传不到兄弟节点，而这两个浮层不是祖先 / 后代关系。
- **让位是常驻的**，不与「条此刻是否出现」联动：条随滚动反复激活 / 收起，跟着下移上移
  会让正在看列表的用户丢掉位置。
- **禁止在别处再写 `34px`**：数值只有一处定义；`sub-agent-run-list.test.tsx` 有一条断言
  盯着 `top`，回退成 `0` 会立刻红灯。

### 高度：内容驱动，禁止铺满整列

让位只管 `top`，**高度是另一件事**：`bottom` 恒为 `auto`，展开态高度由内容决定，
`maxHeight` 取 `min(70%, calc(100% - var(--chat-pinned-question-height, 34px) - 24px))`，
超出部分在浮层内部滚（`overflowY: auto`）。

展开态曾经是 `bottom: 0` —— 浮层以 200px 宽占满左栏**整列高度**，且 `pointerEvents: auto`。
指针落在这条竖带上时滚轮先被浮层吃掉；条目不满一屏时它自己也滚不动，而浏览器的滚动
衔接只沿**祖先链**上溯 —— 消息滚动区是它的**兄弟**节点，永远收不到这次滚轮。表现就是
「子代理列表一展开，消息就读不动，收起才能滚」。

封顶取「可用高度的 70%」是为了始终留出一段可滚的消息区：列表再长也只占七成，
不会重新把左栏整列盖住。回归：`sub-agent-run-list.test.tsx` 的
「SubAgentRunList 展开态不占满左栏（消息区始终可滚）」。

## 形态：居中单行 + 行尾省略

摘要文字在条内**水平居中**，但居中不能靠 `text-align: center`：

```css
/* ✅ 居中的实现 */
.chat-pinned-question__text {
  flex: 0 1 auto; /* 按内容收窄，长文本再收缩 */
  min-width: 0;
  margin: 0 auto; /* 剩余空间平分到两侧 → 居中 */
  text-align: left; /* 必须保持 left */
}
```

`flex: 0 1 auto` + `margin: 0 auto` 覆盖两种宽度：

| 情况             | 表现                                                      |
| ---------------- | --------------------------------------------------------- |
| 摘要比可用宽度窄 | 按内容收窄，两侧 auto margin 平分剩余空间 → 落在条中间    |
| 摘要超过可用宽度 | 先被 `min-width: 0` 压到可用宽度，auto margin 归零 → 撑满 |

**禁止改成 `flex: 1 1 auto` + `text-align: center`**：撑满后居中只对行内内容生效，
文本溢出时**两端**都会被裁掉，且 `text-overflow: ellipsis` 可能根本不出现（居中后行内
内容的起点已经落在容器外）。行尾省略依赖 `text-align: left`。

真实浏览器回归：`apps/web/harness/verify-pinned-question.ts`（短摘要居中、窄视口溢出
仍是行尾省略、条高不变）。

## 已知取舍

- **固定条未出现时，左栏列表上方仍是空的 34px**：这是让位常驻的代价，换来的是列表不随
  滚动抖动。列表本身是浮层（`padding-top: 12px`），这块留白读起来只是「低一档」。
- **跳转后条仍显示上一轮**：这是「视口顶部所在轮次」的如实结果（落点留白 44px 里仍是上一轮
  的尾部），不是错轮。若产品希望跳转后直接显示目标轮，需要把判据从 `bottom` 改成
  「`top` 越过 + 容差 ≥ 落点留白」，属于语义变更，需重新验收。
- **34px 盲区**：条自身覆盖顶部 34px，但判据没有把条高计入，因此提问被条挡住 34px 的窗口里
  条上仍是上一轮。当前视为可接受（条出现时本就是在替代被遮住的提问）。
- **文案 `#N` 现在来自台账**：台账不可用（旧网关 / 拉取失败）时退回本地 `messages`
  派生，此时 `#N` 只是「已加载窗口内序号」，加载更早会前移。
- 台账的 `ordinal` 是**真实轮次号**，与输入框下方统计栏的「服务端完整轮数」同源；
  但台账摘要来自服务端 text part（压平 + 截断 280 字符），消息被就地编辑后条上文案
  要等下次台账刷新才更新。
- chat 与 team 均已接入（team 的轮次列表由本地 `messages` 中的 user 消息派生，暂无服务端轮次台账的分页能力）。

## 回归

- 纯函数：`pinned-question-geometry.test.ts`（判据 / 挂载边界 / 平移 / 跳转换算）
- 摘要：`pinned-question-preview.test.ts`（Markdown 剥离、未闭合围栏、截断、缓存）
- 展示：`pinned-question-bar.test.tsx`
- 状态机：`use-pinned-question-turn.test.tsx`（jsdom + 自建内容坐标系）；
  含「零锚点挂载时用已遮住的回复行反查轮次」的回归用例。
- 真实浏览器：harness 已不在当前树中（`apps/web/harness/pinned-question.html` 与
  `verify-pinned-question.ts` 均已移除）。重建时注意：验收脚本必须让**整条**提问越过顶边，
  否则会停在第 2 轮。
