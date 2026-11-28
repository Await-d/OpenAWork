# Team 页面优化台账

> **本文件是「Team 页面持续优化」定时任务的唯一进度真相源。**
> 任务每天从下方「条目」表取**第一个未完成项**执行，完成后勾掉并回写。
> 没有 ledger 条目支撑时，禁止凭感觉改代码——那会让优化变成随机漫步。

---

## 一、可写边界（硬约束，违反即本次执行失败）

**允许写：**

| 区域 | 说明 |
| --- | --- |
| `apps/web/src/pages/team/**` | 唯一功能改动区 |
| `.agentdocs/workflow/team-*.md` | 本台账 + 当日方案文档 |

**禁止写（一律只读）：**

- 其它前端模块：`apps/web/src/pages/chat/**`、`apps/web/src/components/**`、`apps/web/src/stores/**`
- 共享与后端：`packages/**`、`services/**`
- 其它端：`apps/desktop/**`、`apps/mobile/**`
- 工程配置：`package.json`、`bun.lock`、`tsconfig*.json`、`vite.config.ts`、ESLint 配置
- 任何数据库迁移

**自检方式**：`git status --porcelain` 逐行确认改动全部落在允许区；越界改动立即 `git checkout <BASELINE_SHA> -- <越界文件>` 还原。

---

## 二、优先级定义

| 级别 | 含义 | 例 |
| --- | --- | --- |
| P0 | 功能不可用 / 数据错误 | 点了没反应、状态错乱、请求参数错 |
| P1 | 违背既有契约 | 违反 `team/AGENTS.md` / `conversation/AGENTS.md` 的分层与不变量 |
| P2 | 体验缺陷 | 缺 loading/empty/error 三态、超长文本溢出、无 focus ring、布局塌陷 |
| P3 | 打磨 | 文案、动效、信息密度、视觉层次 |

---

## 三、条目

| ID | P | 条目 | 可验证判据 | 状态 | 来源 |
| --- | --- | --- | --- | --- | --- |
| TB-001 | P2 | Team composer 顶部「发送目标」栏：三视口不换行溢出 + 长名省略 | 375 / 768 / 1440 三视口下目标栏 `scrollWidth ≤ clientWidth + 1`、长名走 `text-overflow: ellipsis` 且「回到接待」按钮完整可见 | blocked | 原 TB-001 拆分（261127）；**阻塞原因**：判据必须真实浏览器，验收入口在 `apps/web/harness/**`，超出可写边界，见「四、需要人工决策」 |
| TB-002 | P2 | composer 草稿按会话保留：导航往返不丢、不串会话 | 同一会话重挂后 `input` 等于离开前的文本；切到 B 再回 A 各自草稿独立（单测 14 例，见 `team-composer-drafts.test.ts` / `use-team-composer-draft.test.tsx`） | done (2026-11-27 · `c5c222be`) | `.agentdocs/workflow/team-261127-composer草稿按会话保留.md`（原 TB-001 第二半拆出） |
| TB-003 | P3 | 「发送目标」栏抽成 `conversation/extras/TeamComposerRecipientBar.tsx`（原为 `TeamConversationLayout.tsx` 内联块：`:586–601` 派生 + `:955–992` 4 层嵌套 JSX） | 抽出后 `TeamConversationLayout.test.tsx` 既有断言全绿（文案 / 顺序 / 点击 / 只读态不渲染）；布局文件行数下降 ≥ 40（1003 → 953）；Layout 内 `getRoleLayerIdentity` / `readRoleInstanceDisplayName` 引用归零；新组件 25 例单测 | done (2026-11-27 · `480809ae`) | `.agentdocs/workflow/team-20261127-发送目标栏抽离.md`（本轮巡检 261127） |
| TB-004 | P3 | 同会话双实例草稿一致性（抽屉与主对话区同时可编辑同一 session 时） | 若出现该入口，两处输入需实时一致，或明确只允许一处编辑并把另一处置灰；当前入口分布不构成触发条件，仅登记 | pending | 本轮巡检（261127） |
| TB-005 | P2 | **`conversation/AGENTS.md` 契约已与代码矛盾**：「依赖约束 → 历史例外」段写 `historyEditPrompt={null}` / `retryPrompt={null}`「team 端永远传 null，运行时无影响」，但 team 侧早已自行持有并透传这两个状态 —— 结论「无影响」不成立，两个 chat-only 对话框在 team 端**会真实渲染**；且例外清单本身已漂移（登记 3 条、实际 5 条） | 文档与 `grep -n "historyEditPrompt" conversation/team-conversation-view-composer-actions.ts` 一致：不再出现「team 端永远传 null」这类被 `useState` 直接推翻的断言；改为记录真实功能依赖（team 重试 / 原位编辑走这两个对话框）+ 跨引仍违反「禁止 import pages/chat-page」的现状与后续剥离方向 | done (2026-11-28 · `5ee8094c`) | `.agentdocs/workflow/team-20261128-团队端对话框跨引契约修正.md`（原登记：本轮巡检 261127，证据 `team-conversation-view-composer-actions.ts:171`、`TeamConversationView.tsx:798` / `:802`、`TeamConversationLayout.tsx:59` / `:60`） |
| TB-006 | P3 | `TeamConversationLayout.tsx` 残留魔法数字间距：「加载更早消息」按钮 `LOAD_EARLIER_BTN_STYLE`（`:398` `gap: 6`、`:400` `padding: '0 14px'`、`:401` `borderRadius: 999`、`:405` `fontSize: 11`）与只读态提示条 `:836` `padding: '10px 16px'`，均不在 4/8/12/16/20/24/32/48 标尺上 | 抽成同目录尺寸常量并改用标尺值（`6→8`、`14→12/16`、`10→12`）；改后 `TeamConversationLayout.test.tsx` 全绿、typecheck 0；改动的 px 差值需在同一条 commit 说明里列明（属于可见视觉微调，需人眼过一遍） | pending | 本轮巡检（261127），违反 `UI 规范：间距走 4/8/12/16/20/24/32/48` |
| TB-007 | P2 | **团队端「编辑重发 / 重试」的跨引归属未收口**：这两个弹窗（`HistoryEditInlineEditor` / `RetryModeDialog`）是 team 该功能的唯一 UI 入口，但仍直接 import `pages/chat-page/conversation/views/*`，违反「禁止 import `pages/chat-page/**`」。本轮只把事实写进契约 + 加守卫，未动实现 | 若做剥离：先把两个对话框下沉到 `components/conversation-runtime/views/`（chat / team 共用），再删 Layout 的 2 处 import，且 `team-chat-page-cross-imports.test.ts` 的登记表同步减为 3 条、`TeamConversationLayout.test.tsx` 全绿 | pending | 本轮巡检（2026-11-28）：剥离落点在 `components/**` 与 `pages/chat-page/**`，**超出可写边界**，需人工决策（见「四」末条） |

> 状态取值：`pending` / `in_progress` / `done` / `blocked`。
> 新增条目必须带「可验证判据」，写不出判据的不许进表。
> **已知边界（TB-002 遗留）**：草稿缓存是模块级 Map，不是订阅式 store，同一会话若被两处同时渲染，一端输入不会实时同步到另一端；再次挂载以最后一次落盘为准（见 TB-004）。
> **已知边界（TB-003 遗留）**：`ChatComposer` 用 `{composerFooterSlot && …}` 以**元素真值**做条件，JSX 元素恒为真 —— 抽出的组件若被无条件传入，组件内部 `return null` 不会阻止外层 `.chat-composer__footer-slot` wrapper 渲染（它带 `padding-bottom: var(--spacing-2)`）。Layout 侧已保留 `composerRecipient ? … : undefined` 分支并有单测守卫；后续任何「条件渲染的 slot」抽组件都必须回看宿主是真值还是渲染结果判定。
> **已知边界（TB-005 遗留）**：跨引清单从「3 条、都说运行时无影响」改为「如实 5 条、全在运行路径上」后，`pages/team/**` 对 `pages/chat-page/**` 的实际依赖比文档原先声称的**更重** —— 其中 `prepare-standard-chat-send-input`（`TeamConversationView.tsx:34`）位于**提交主路径**，`resolve-chat-thinking-request` 位于起流路径。这意味着 chat 侧改这两个函数会直接影响 team 发送；跨团队改动必须先跑 `@openAwork/web` 的 team 用例。

---

## 四、需要人工决策（超出 team 目录）

以下事项属于 team 能力但落点在网关 / 共享包，**本任务不得动手**，仅登记：

- **T-19 跨进程崩溃恢复覆盖**：`services/agent-gateway/src/verification/verify-team-inbound-*`，场景②仍为人工写入状态，真实 gateway 崩溃未覆盖。
- **T-20 全链路真实会话**：`verify:full-chain` 未通过——PM1/PM2 能推进，但未产生 `pm2→executor` handoff，「双评审通过」未验证；慢模型下 `recoveryTick` 节奏会把同一份工作重派成多条 `reception→pm1`，是驱动节奏失真还是产品行为尚未定论。
- **G4 整体验收未过**：第 1、3 条（任务不静默消失、并发上限）只有单测级证据，缺真实链路佐证。
- **openai-compatible 流式解码失败**：`packages/opencode-llm/src/route/client.ts`，端点发出的空串占位帧 / `choices:[]` 纯 usage 帧被 schema 拒绝，间歇性复现。该包由 `dist/` 提供，改动需 `bun run build` 才对网关生效。
- **浏览器验收入口需要写权限（拦住 TB-001）**：TB-001 的判据（375/768/1440 三视口不溢出 + 长名省略）只能靠真实 Chromium 判定，而项目约定此类验收必须放 `apps/web/harness/{*.html,*-entry.tsx,verify-*.ts}`（参考 `verify-team-card-wall.ts`）——该目录不在本任务可写边界内。请决策其中一条：① 临时授权任务写 `apps/web/harness/**`（仅新增 team 相关用例，用完可留作回归）；② 允许在 `apps/web/src/pages/team/**` 下放 `__harness__/`（不参与构建，但会进源码目录）；③ 指定由人来做这一项验收。授权前 TB-001 保持 `blocked`。
- **全量测试在高负载下会出无关 flake（本轮实测）**：`bun run --filter @openAwork/web test` 三次连跑，前两次各挂 1–2 条**与本任务无关**的用例 —— `components/chat/tool-call/previews/tree-nodes-preview.test.tsx`（渲染 801 个子节点，5s 超时）与 `pages/chat-page/ChatPage.session-switch.test.tsx:469`（`findByText` 1s 等待超时）。两文件在工作区均未修改、单独跑全绿（12/12、16/16），第三次全量 781 文件 / 8024 例全绿。机器 `load average` 12–23（22 个 vitest worker）。**建议**：给这两条重用例提升 `testTimeout` / 降低 worker 并发，否则每日门禁会被随机 flake 拦住。

- **team 对 `pages/chat-page/**` 的 5 条跨引需要归属决策（TB-007，2026-11-28）**：本轮把清单查实后（原登记 3 条 → 实际 5 条），合法跨引里 2 条是对话框、3 条是提交 / 起流路径的纯函数（`prepare-standard-chat-send-input`、`resolve-chat-thinking-request`）与 type（`dialogue-mode`）。契约仍写着「禁止 import `pages/chat-page/**`」，因此这 5 条**长期处于违规状态**。要收口必须改 `components/conversation-runtime/**`（下沉共用实现）与 `pages/chat-page/**`（chat 侧改引用），**两侧都在本任务可写边界外**。请决策其一：① 把 `components/conversation-runtime/` 纳入可写边界（推荐：那里本就是 chat / team 共享协议层，是这 5 条的正确落点）；② 明确「这 5 条为永久白名单」，把契约从「禁止 + 例外」改为「允许清单」，消除假违规；③ 指定人工做剥离。授权前 TB-007 保持 `pending`，而 `team-chat-page-cross-imports.test.ts` 会持续锁住现状、防止再漂移。

- **本任务每天可改的 `pages/team/**` 有大量既有未提交改动（2026-11-28 实测）**：工作区共 423 个未提交条目，其中 team 目录内 6 个文件（`team-conversation-view-composer-actions.ts` / `.test.tsx`、`team-conversation-view-inline-interactions.ts`、`team-runtime-reference-actions.ts`、`use-team-session-list-runtime-state.ts` / `.test.tsx`）是**他人进行中的改动**，不属于本任务。本任务只按文件名逐个 `git add` 自己的改动，**绝不 `git add -A`**。风险提示：这些改动的提交者会与本任务的台账条目产生交叉（例如他们可能正在改本轮登记的 `composer-actions.ts`），建议在收口前先落一次盘，否则门禁会被半成品状态干扰。

---

## 五、每日记录

> 每次执行后由任务追加一行，勿手工删除历史。

| 日期 | 条目 | 结论 | commit |
| --- | --- | --- | --- |
| — | — | 台账建立，待首次执行 | — |
| 2026-11-27 | TB-002（原 TB-001 拆出） | done：composer 草稿改为按会话缓存（`team-composer-drafts.ts` + `use-team-composer-draft.ts`），导航往返不再丢输入、会话之间不串草稿；typecheck 0 / `@openAwork/web` 全量 779 文件 7992 例全绿 / 新增 14 例。原 TB-001 的布局半部分因需 harness 写权限置 blocked | `c5c222be` |
| 2026-11-27 | TB-003 | done：「发送目标」栏抽成 `extras/TeamComposerRecipientBar.tsx`（类型 + 纯派生 `resolveTeamComposerRecipientView` + 哑组件），`TeamConversationLayout.tsx` 1003 → 953 行；**顺带修掉一个真实回归** —— 无条件传 JSX 会让 `ChatComposer` 的 `.chat-composer__footer-slot` 空壳 wrapper 渲染（多出 `--spacing-2` 死空白），已保留 `undefined` 分支并加单测守卫。typecheck 0 / 全量 781 文件 8024 例全绿（前两次各挂在 2 个无关 chat 用例上，见「四」的 flake 说明）/ 新增 25 例 + 1 例回归守卫 | `480809ae` |
| 2026-11-28 | TB-005 | done：把「历史例外」段从「3 条、team 端永远传 null、运行时无影响」改写为**如实 5 条、全在运行路径上**；补 `§1` 表格记录 team「编辑重发 / 重试」的真实数据流（`useState` → `setXxx` → 透传 → 渲染 → `truncateAndResend`）；删除已失效的 `image-edit-reference-artifacts` 类型跨引条目；修 `TeamConversationLayout.tsx:91` 过期注释。**顺带发现并登记**：实际跨引 5 条（原登记 3 条，其中 1 条已不存在、3 条真实被漏登记），其中 `prepare-standard-chat-send-input` 位于**提交主路径** —— 被当成「chat 遗留物」清理会直接打断 team 发送。新增机器守卫 `team-chat-page-cross-imports.test.ts`（3 例）双向锁「代码集合 == 文档登记」，并实测两种漂移都会报红（改文档登记 / 注入未登记 import）。typecheck 仅剩 1 条**与本任务无关**的既有错误（`src/stores/ui/use-pinned-sessions.test.ts` 是工作区未提交的新文件，暂移后 typecheck 0 错误）；全量 808 文件 8279 例全绿 | `5ee8094c` |
