# team 2026-11-29 · 「加载更早消息」被在飞 reload 吞掉（点了没反应）

- **条目**：TB-008（P2，本轮巡检新增）
- **可写边界**：`apps/web/src/pages/team/**` + `.agentdocs/workflow/team-*.md`（本次只动前者 2 个文件）
- **基线**：`56fab08f2c5f07cc272b70b2d23b14b9c74ef32d`

---

## 一、问题与证据

### 1.1 主缺陷：扩容窗口的请求根本没发出去

`conversation/use-team-conversation-state-snapshot.ts:500-551`（`loadEarlierMessagesWithAnchor`）：

```ts
requestedTurnLimitRef.current += TEAM_CONVERSATION_LOAD_MORE_TURN_INCREMENT;  // 50 → 100
await reload();                                                              // ← 可能一次请求都不发
```

而 `reload` 顶部按 `sessionId` 去重（同文件 `:290-292`）：

```ts
if (reloadPromiseRef.current?.sessionId === sessionId) {
  return reloadPromiseRef.current.promise;     // ← 直接复用「在飞」的那一次
}
```

关键在**在飞那次的 `messageLimit` 是在同步段就读走的**（同文件 `:337-338` 的
`getRecoveryResult(..., { messageLimit: requestedTurnLimitRef.current })`，前面没有 `await`）。
所以任何在它之后才发生的扩容都不会反映到那次请求里。

结果：**点一次「上滑继续加载更早消息」= 加载态走一遍、一条更早的消息都没多**。

撞上在飞 reload 的概率不低，三个来源同时存在：

| 触发源 | 位置 | 节奏 |
| --- | --- | --- |
| 会话活跃期轮询 | `:1041-1056`（`setInterval` → `void reload()`） | `running` / `paused` 时 **2.5s** 一次（`TEAM_CONVERSATION_POLL_INTERVAL_MS = 2_500`） |
| team 事件 | `:1013-1035`（`shouldReloadForTeamEvents` → `void reload()`） | 每条相关事件一次 |
| 在线恢复 / 重试 | `:960-975`、`scheduleRetry` 的 `onRetry` | 不定 |

而 team 会话在协作期间几乎全程 `running`，轮询一直在跑；`/recovery` 在活跃 scope 上本来
就慢（同文件 `:341-350` 的注释：「会话活跃时 /recovery 容易超时」），在飞窗口更宽。
用户从底部上滑到顶时还会持续命中 `onNearTop`（`use-team-conversation-state.ts:335-340`，
阈值 120px、去抖 800ms），每一次都可能白跑。

### 1.2 顺带确认（不改结论，只记事实）

- `await reload()` 外面没有 `try` / `finally`：一旦抛出，`isLoadingEarlierRef` 这个**一次性守卫**
  （`:501`）会永久留在 `true`，按钮与 `onNearTop` 双双失效、按钮一直显示「加载中…」。
  **但这不是常见路径**：`getRecoveryResult`（`packages/web-client/src/session/sessions.ts:1327-1335`）
  把网络 / HTTP 错误全收成 `{ ok: false }`，`reload` 只在快照数据异常等意外情况下才会抛。
  因此本轮把它当**兜底**修，不宣称「线上必现」。
- `:765-768` 有个同名近义的 `loadEarlierMessages`（只 `+= INCREMENT` + `await reload()`），
  **没有任何调用点、也没被 hook 返回**；真正接给 UI 的是 `use-team-conversation-state.ts:471`
  的 `loadEarlierMessagesWithAnchor`。留着它是陷阱：谁把它接出去就绕过了加载态与滚动锚定。

---

## 二、方案

只改 `use-team-conversation-state-snapshot.ts` + 追加 1 例回归测试：

1. **先扩容、再等在飞 reload 落地、最后才发自己的请求**（顺序不可颠倒）：
   ```ts
   const previousTurnLimit = requestedTurnLimitRef.current;
   requestedTurnLimitRef.current = previousTurnLimit + INCREMENT;
   const inFlight = reloadPromiseRef.current;
   if (inFlight && inFlight.sessionId === sessionId) {
     await inFlight.promise.catch(() => undefined);   // 它带的是扩容前窗口，join 它等于白点
   }
   await reload();                                    // 这次一定是新请求，且带新窗口
   ```
   顺序理由：先扩容，才不会出现「等完在飞之后又被另一个刚起的轮询 reload 去重」；
   那时新起的那次本身已带新窗口，join 它是正确的。
2. **兜底复位**：`await reload()` 包 `try/catch`；抛出时回滚 `requestedTurnLimitRef`、
   复位 `isLoadingEarlierRef` / `isLoadingEarlier`，并把
   `setSnapshotError('加载更早消息失败，请重试：…')` 写进用户可见错误条
   （经 `TeamConversationView.tsx:771` 汇入 `streamError` → `TeamConversationLayout.tsx:802`
   的 `ChatStreamErrorBar`）。
3. 删除 `:765-768` 的死代码 `loadEarlierMessages`。
4. 成功路径的 `requestAnimationFrame` 滚动锚定恢复**逐字不动**。

---

## 三、可验证判据

| # | 判据 | 验证方式 | 结论 |
| --- | --- | --- | --- |
| 1 | 存在在飞 reload 时点「加载更早」，必须**另发**一次 `messageLimit=100` 的请求 | 新增单测（挂住第 2 个 fetch 模拟在飞） | 通过；**把源文件还原到基线后该用例必红**（已实测：`expected false to be true`） |
| 2 | 同场景 `hiddenMessageCount` 从 40 降到 20 | 同上 | 通过 |
| 3 | 成功路径 `isLoadingEarlier` 在 rAF 后复位为 `false` | 同上（等一帧 rAF） | 通过 |
| 4 | 既有「成功扩窗」用例（`:782`）零回归 | 既有单测 | 通过 |
| 5 | `bun run --filter @openAwork/web typecheck` 退出码 0 | 门禁 | 见简报 |
| 6 | `bun run --filter @openAwork/web test` 全绿 | 门禁 | 见简报 |

**不需要浏览器验收**：本次不改任何渲染值 / 样式 / 间距 / 尺寸 / 文案 / DOM 结构；
唯一的用户可见差异是「一次 HTTP 请求发不发」，属状态存在性，jsdom 直接断言即可。
（对照：TB-006 的间距标尺化是尺寸变更，而本机 `which chromium` 无命中、
`node_modules` 无 Playwright，且 `apps/web/harness/**` 在工作区已被整体删除 407 个文件，
无法执行强制浏览器验收 —— 故本轮不碰 TB-006，见台账「需要人工决策」。）

---

## 四、影响面与回归点

- **影响面**：只有「加载更早消息」这一条路径；成功路径的滚动补偿、`onNearTop` 阈值与去抖、
  `reload` 的去重语义、轮询节奏全部不变。
- **新增成本**：在最坏情况下，点一次「加载更早」会串行发两次 `/recovery`（先等完在飞那次）。
  这是有意的取舍——串行保证不会出现「小窗口响应后到、把大窗口结果覆盖掉」的乱序。
- **回归点**：
  - `loadEarlierMessages 会扩大 messageLimit 并降低 hiddenMessageCount`（`:782`）；
  - `use-team-conversation-state.scroll.test.tsx` 的贴底 / 锚定用例；
  - 删死代码后 typecheck 不得报未使用变量。

## 五、明确不做

- 不改 `reload` 的异常策略（要不要把网络异常也塞进 `result` 是跨端决策，chat 侧同源）。
- 不改 `requestAnimationFrame` 的锚定恢复（属滚动行为，改它要浏览器验收）。
- 不碰 TB-001 / TB-006（尺寸与三视口，需浏览器）与 TB-007（跨引，超出可写边界）。
- 不抽 hook / util：就地修复，多一层抽象只会让「先等在飞再发」这条不变量更难被发现。
