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
| TB-004 | P3 | 同会话双实例草稿一致性（抽屉与主对话区同时可编辑同一 session 时） | 若出现该入口，两处输入需实时一致，或明确只允许一处编辑并把另一处置灰；当前入口分布不构成触发条件，仅登记 | blocked（无触发条件，非待办） | 本轮巡检（261127） |
| TB-005 | P2 | **`conversation/AGENTS.md` 契约已与代码矛盾**：「依赖约束 → 历史例外」段写 `historyEditPrompt={null}` / `retryPrompt={null}`「team 端永远传 null，运行时无影响」，但 team 侧早已自行持有并透传这两个状态 —— 结论「无影响」不成立，两个 chat-only 对话框在 team 端**会真实渲染**；且例外清单本身已漂移（登记 3 条、实际 5 条） | 文档与 `grep -n "historyEditPrompt" conversation/team-conversation-view-composer-actions.ts` 一致：不再出现「team 端永远传 null」这类被 `useState` 直接推翻的断言；改为记录真实功能依赖（team 重试 / 原位编辑走这两个对话框）+ 跨引仍违反「禁止 import pages/chat-page」的现状与后续剥离方向 | done (2026-11-28 · `5ee8094c`) | `.agentdocs/workflow/team-20261128-团队端对话框跨引契约修正.md`（原登记：本轮巡检 261127，证据 `team-conversation-view-composer-actions.ts:171`、`TeamConversationView.tsx:798` / `:802`、`TeamConversationLayout.tsx:59` / `:60`） |
| TB-006 | P3 | `TeamConversationLayout.tsx` 残留魔法数字间距：「加载更早消息」按钮 `LOAD_EARLIER_BTN_STYLE`（`:398` `gap: 6`、`:400` `padding: '0 14px'`、`:401` `borderRadius: 999`、`:405` `fontSize: 11`）与只读态提示条 `:836` `padding: '10px 16px'`，均不在 4/8/12/16/20/24/32/48 标尺上 | 抽成同目录尺寸常量并改用标尺值（`6→8`、`14→12/16`、`10→12`）；改后 `TeamConversationLayout.test.tsx` 全绿、typecheck 0；改动的 px 差值需在同一条 commit 说明里列明（属于可见视觉微调，需人眼过一遍） | blocked (2026-11-29) | 本轮巡检（261127），违反 `UI 规范：间距走 4/8/12/16/20/24/32/48`；**阻塞原因（2026-11-29 实测）**：本机无 Chromium / Playwright（`which chromium chromium-browser google-chrome` 全无命中，`node_modules` 无 `@playwright/*`），且 `apps/web/harness/**` 在工作区已被整体删除（407 条 `D`），尺寸变更无法通过强制浏览器验收，见「四」新增条 |
| TB-007 | P2 | **团队端「编辑重发 / 重试」的跨引归属未收口**：这两个弹窗（`HistoryEditInlineEditor` / `RetryModeDialog`）是 team 该功能的唯一 UI 入口，但仍直接 import `pages/chat-page/conversation/views/*`，违反「禁止 import `pages/chat-page/**`」。本轮只把事实写进契约 + 加守卫，未动实现 | 若做剥离：先把两个对话框下沉到 `components/conversation-runtime/views/`（chat / team 共用），再删 Layout 的 2 处 import，且 `team-chat-page-cross-imports.test.ts` 的登记表同步减为 3 条、`TeamConversationLayout.test.tsx` 全绿 | blocked（剥离落点在可写边界外，待人工决策） | 本轮巡检（2026-11-28）：剥离落点在 `components/**` 与 `pages/chat-page/**`，**超出可写边界**，需人工决策（见「四」） |
| TB-008 | P2 | **「上滑继续加载更早消息」点了没反应**：`conversation/use-team-conversation-state-snapshot.ts:500-551` 先 `requestedTurnLimitRef += 50` 再 `await reload()`，而 `reload` 顶部按 sessionId 去重（`:290-292`）会直接复用「在飞」那次 —— 在飞那次的 `messageLimit` 在同步段就读走了（`:337-338`），扩容不会反映到任何请求里。team 活跃期每 2.5s 轮询一次（`:1041-1056`），命中率高 | 存在在飞 reload 时点「加载更早」，必须另发一次 `messageLimit=100` 的请求；`hiddenMessageCount` 40→20；成功路径 `isLoadingEarlier` 在 rAF 后复位。**新增单测在还原基线后必红**（已实测 `expected false to be true`） | done (2026-11-29 · `07c8b73e`) | `.agentdocs/workflow/team-20261129-加载更早消息被在飞reload吞掉.md`（本轮巡检新增） |
| TB-009 | P3 | `runtime/shared/WorkflowPackageSelector.tsx` 是**死代码**（全仓 grep 只有自身定义、无任何 import，116 行）；其卡片 `role="button"` + `tabIndex={0}` 的 `onKeyDown`（`:78-80`）**没有 `preventDefault()`** —— 同目录另外 3 处同类实现都做了（`ErrorDiagnosticsPanel.tsx:382-387`、`TemplateListSidebar.tsx:420-425` / `:478-483`、`TeamPageV2.tsx:1311-1316`），按空格会连带滚动页面 | 二选一：① 删除该文件（grep 无引用 + typecheck 0 + 全量测试绿）；② 若确认保留，补 `preventDefault()` 与 `aria-pressed={isSelected}`，配 2 例单测（Enter 选中 / 空格不滚动） | done (2026-11-30 · `6b4b19e3`) | `.agentdocs/workflow/team-20261130-shared死代码清理与守卫.md`（2026-11-29 巡检登记；**判据从「按名 grep」升级为「按 import 说明符」后，同目录另查出 3 个零引用模块 `AdapterConfigPanel.tsx` / `BuddyCard.tsx` / `WorkflowTemplateEditor.tsx`，一并删除：共 -422 行 + 新增存活守卫 2 例**） |
| TB-010 | P3 | `runtime/shell/controls/ConversationArea.tsx:38`/`:39`/`:43` 的间距 token `--team-space-2: 6px`、`--team-space-3: 10px`、`--team-space-8: 28px` 不在 4/8/12/16/20/24/32/48 标尺上（同组 `--team-space-1/4/5/6` 合规） | 三个 token 落到标尺值（`6→8`、`10→12`、`28→32`），并用 grep 断言 `CONTAINER_STYLE` 内无标尺外 px；属尺寸变更 ⇒ **需要真实浏览器验收**，当前环境不可行（见「四」） | blocked (2026-11-29) | 本轮巡检（2026-11-29），违反 `UI 规范：间距走 4/8/12/16/20/24/32/48` |
| TB-011 | P3 | **`pages/team/**` 其余目录还有 12 个零引用模块**（用与 TB-009 相同的 import 说明符判定，扫 `apps/web/src` 全量引用者后实测：364 个非测试文件里 12 个零引用）：`runtime/data/team-leader-flow.ts`、`runtime/shell/controls/{SubTabBar,TeamBottomStatusBar,TaskQuickOverview,SuggestionBar}.tsx`、`runtime/shell/sidebar/{DeleteSessionImpactDialog,SessionCard,TeamWorkspaceSidebarShell}.tsx`、`runtime/shell/header/TeamTopBar.tsx`、`runtime/tabs/tasks/ArtifactMarkers.tsx`、`runtime/tabs/overview/artifact-phase-icons.tsx`、`conversation/ops/index.ts` | 逐个定性「重构遗留」还是「待接线」：遗留 → 删除（每个文件附 `grep -rn "<文件名>" apps/web/src` 为 0 的证据）；待接线 → 在本台账登记并说明原因。收敛后把 `team-runtime-shared-dead-modules.test.ts` 的扫描根从 `runtime/shared/` 扩到 `pages/team/**` | in_progress（2026-12-01 第一刀已落：删 2 个、-883 行、守卫扫描根扩到 `controls/`；剩 10 个零引用模块见 TB-014、13 个死子树见 TB-015） | 本轮巡检（2026-11-30），扫描逻辑同本轮守卫；2026-12-01 执行记录见 `.agentdocs/workflow/team-20261201-controls死控件清理与守卫扩根.md` |
| TB-012 | P2 | **`runtime/shared/WorkflowEditor.tsx` 里 `WorkflowSelector`（`:68`）/ `WorkflowEditor`（`:174`）是零引用死导出**：实测全仓（含 desktop / mobile / packages / services）无任何具名引用，唯一活口是 `AdapterConfigPanel`（被 `tabs/governance/team-runtime-settings-panel.tsx:3` 导入）。原登记的「加载失败用户完全不可见」（`:187-192` 只 `console.warn`、`:200` 首帧空 textarea）真实存在，但落在**永不渲染**的组件上 | 处置从「补三态」改为**删除**（同 TB-009）：`WorkflowEditor.tsx` 307 → 74 行，导出集合收敛为 `['AdapterConfigPanel']`，`AdapterConfigPanel` 的 import 路径与渲染内容不变；新增「`WorkflowEditor.tsx` 导出收敛守卫」1 例，**反证已实测**：加回 `WorkflowSelector` 即红（`expected [ 'AdapterConfigPanel', …(1) ] to deeply equal [ 'AdapterConfigPanel' ]`）；`team-runtime-settings-panel.test.tsx` 全绿 | done (2026-12-01 · `32c03acd`) | `.agentdocs/workflow/team-20261201-删除shared死导出.md`（本轮巡检 261201） |
| TB-013 | P3 | **`runtime/shared/WorkflowEditor.tsx` 名不副实**（只剩 `AdapterConfigPanel`，P3 命名债）+ **导出级死代码守卫尚未推广**：文件级守卫只要求「模块被 import 至少一次」，单文件内的零引用导出它看不见 —— TB-012 正是这样被漏掉并被误登记成「补三态」的 | ① 改名为 `AdapterConfigPanel.tsx`，同步 `team-runtime-settings-panel.tsx:3` 与 `.test.tsx:127` 的 `vi.mock` 路径（本轮被该测试文件的他人未提交改动阻塞，见「四」）；② 把导出收敛守卫推广到全目录：需先设计白名单（`TeamIcons.tsx` 的 40 个图标属「待接线」、`*Props` 类型导出属正常）并**精确解析具名绑定** —— 纯词匹配会被 import **路径字符串**骗过（`'…/WorkflowEditor.js'` 让 `WorkflowEditor` 看起来有引用），实测误报 40+ 条 | pending | 本轮巡检（2026-12-01），实测数据见方案文档「五、明确不做」 |
| TB-014 | P3 | **TB-011 余量：`pages/team/**` 零引用模块清理**（2026-12-01 复核 10 个；2026-12-02 第 1 刀删 2 个；**2026-12-03 第 2 刀再删 2 个，剩 6 个**）：已删 `runtime/data/team-leader-flow.ts`(187) / `runtime/shell/controls/SubTabBar.tsx`(120) / `runtime/tabs/tasks/ArtifactMarkers.tsx`(180) / `runtime/tabs/overview/artifact-phase-icons.tsx`(177)；剩 `runtime/shell/controls/SuggestionBar.tsx`(48) / `runtime/shell/sidebar/{DeleteSessionImpactDialog,SessionCard,TeamWorkspaceSidebarShell}.tsx`(322+600+220) / `runtime/shell/header/TeamTopBar.tsx`(215) / `conversation/ops/index.ts`(22) | 每轮 ≤3 个代码文件（含台账+方案共 ≤5）：每轮删完跑 typecheck + 全量测试；`team-runtime-shared-dead-modules.test.ts` 的 `KNOWN_ORPHANS` / `TEST_ONLY_MODULES` 必须同步（少登一条即红，两个方向都比对）。删 `SuggestionBar.tsx` 时须同步修 `ConversationArea.tsx:19` 的过期注释 | in_progress（第 1 刀 2026-12-02：删 `team-leader-flow.ts` + `SubTabBar.tsx`，-307 行；守卫 `SCANNED_DIRS` 2→3 扩到 `runtime/data/`、`KNOWN_ORPHANS` 2→1，两条反证均实测报红。**第 2 刀 2026-12-03：删 `ArtifactMarkers.tsx` + `artifact-phase-icons.tsx`，-357 行；`SCANNED_DIRS` 3→5 扩到 `runtime/tabs/{tasks,overview}`（递归覆盖 `graph/`，新增守护 72 个模块），`TEST_ONLY_MODULES` 由空表改为登记 2 个只被自己单测引用的 graph 纯函数；三条反证均实测报红**） | `.agentdocs/workflow/team-20261203-死模块清理与守卫扩根二.md`（第 2 刀）；`.agentdocs/workflow/team-20261202-死模块清理与守卫扩根.md`（第 1 刀）；原登记：本轮（2026-12-01）可达性复核，见 `.agentdocs/workflow/team-20261201-controls死控件清理与守卫扩根.md` |
| TB-015 | P3 | **`pages/team/**` 有 13 个「死子树」模块**：自己零生产引用者，但被**别的死模块或测试**引用 —— 现有守卫判据只看直接引用数，抓不到这一类（2026-12-01 从 `main.tsx` 做可达性遍历才查出）：`runtime/shell/sidebar/{TeamSidebarWithFileTree(971),TeamFilePreviewPanel,use-team-file-preview,use-team-sidebar-file-tree-state}`、`runtime/shell/controls/ResizableDivider.tsx`、`runtime/shell/header/WorkspaceSwitcher.tsx`、`runtime/tabs/overview/graph/{knowledge-graph-capacity,knowledge-graph-relax}.ts`、`views/TeamFusionSidePanel.tsx`、`conversation/ops/TeamChatOpsBar.tsx`、`conversation/extras/{TeamMessageRoleHeader,TeamAssistantReplyCard,TeamAssistantProcessOutline}.tsx` | 逐棵连根拔（父+子+对应 `*.test.*` 一起删，否则子模块永远停留在「有引用」态）。**前置**：`TeamSidebarWithFileTree` 被 `demo/sidebar-file-preview-demo.html` 引用、`use-team-file-preview` / `ArtifactMarkers` 被 `apps/web/eslint.config.mjs` 注释提到 —— 前者在可写边界外，需人工决策（见「四」）；后者只是注释，删除不影响 lint。守卫不建模可达性，故本条不靠守卫兜底，靠人按清单执行 | pending | 本轮（2026-12-01）可达性复核（`/tmp/tb-dead.mjs` 一次性脚本，未入库） |

> 状态取值：`pending` / `in_progress` / `done` / `blocked`。
> 新增条目必须带「可验证判据」，写不出判据的不许进表。
> **已知边界（TB-002 遗留）**：草稿缓存是模块级 Map，不是订阅式 store，同一会话若被两处同时渲染，一端输入不会实时同步到另一端；再次挂载以最后一次落盘为准（见 TB-004）。
> **已知边界（TB-003 遗留）**：`ChatComposer` 用 `{composerFooterSlot && …}` 以**元素真值**做条件，JSX 元素恒为真 —— 抽出的组件若被无条件传入，组件内部 `return null` 不会阻止外层 `.chat-composer__footer-slot` wrapper 渲染（它带 `padding-bottom: var(--spacing-2)`）。Layout 侧已保留 `composerRecipient ? … : undefined` 分支并有单测守卫；后续任何「条件渲染的 slot」抽组件都必须回看宿主是真值还是渲染结果判定。
> **已知边界（TB-005 遗留）**：跨引清单从「3 条、都说运行时无影响」改为「如实 5 条、全在运行路径上」后，`pages/team/**` 对 `pages/chat-page/**` 的实际依赖比文档原先声称的**更重** —— 其中 `prepare-standard-chat-send-input`（`TeamConversationView.tsx:34`）位于**提交主路径**，`resolve-chat-thinking-request` 位于起流路径。这意味着 chat 侧改这两个函数会直接影响 team 发送；跨团队改动必须先跑 `@openAwork/web` 的 team 用例。
> **已知边界（TB-008 遗留）**：`reload` 的「在飞去重」**只按 sessionId 匹配**，不区分窗口大小与调用意图（`use-team-conversation-state-snapshot.ts:290-292`）。任何「先改状态、再 `await reload()`」的写法都会踩同一个坑：在飞那次的入参在同步段就定死了。已修的一处（加载更早）用「先扩容 → 等在飞落地 → 再发自己的请求」绕开；后续新增类似路径请照抄这个顺序，**不要**给 `reload` 加 `force` 参数去绕（会波及 chat 侧同源调用）。
> **已知边界（TB-009 遗留）**：`team-runtime-shared-dead-modules.test.ts` 只守 `runtime/shared/` 一个目录（扩到 `pages/team/**` 会立即冒出 TB-011 的 12 条，要先逐条定性）。往守卫里加目录时**不要**把判据放宽成「被测试引用即算活」—— 那会漏掉 `AdapterConfigPanel.tsx` 这种「另有同名实现、自己零 import」的情况；唯一活口是 `TEST_ONLY_MODULES` 显式登记。
> **已知边界（TB-012 遗留）**：文件级存活守卫（同文件前两条用例）只判「模块被 import 至少一次」，**单文件内的零引用导出它完全看不见**。新增的「导出收敛守卫」目前只锁 `WorkflowEditor.tsx` 一个文件；在推广到全目录之前（TB-013），判断某个导出是不是死代码仍必须走 **import 说明符 + 具名绑定**，不要用按名 grep —— `'…/WorkflowEditor.js'` 这类路径字符串会让同名导出看起来有引用。另外「给死组件补三态」是伪工作：先查引用，再决定修还是删。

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

- **全量测试有 1 例与任务无关的失败（2026-12-01 实测）**：`src/components/common/modal/app-dialogs-wiring.test.ts` 的「web / desktop / shared-ui 源码里不再使用原生 confirm / alert / prompt」报红，命中 `apps/web/src/pages/settings/storage/session-auto-delete-section.tsx:119` 的 `window.confirm(`。该文件在工作区是 `??`（**untracked 新文件**，他人正在做的 confirm→ConfirmDialog 迁移），不在本任务可写边界内。本任务只删 team 目录里的死导出，不可能让「扫描原生 confirm」的用例从绿变红（只会减少匹配）。**判断口径**：看失败清单里是否出现本任务改过的文件 —— 本轮为 `["apps/web/src/pages/settings/storage/session-auto-delete-section.tsx"]`，不含任何 team 文件。**建议**：那笔迁移落盘前，每日门禁会一直挂这 1 例。

- **本机没有可用的浏览器验收环境（2026-11-29 实测，直接挡住 TB-001 / TB-006 / TB-010）**：`which chromium chromium-browser google-chrome google-chrome-stable` 全部无命中、仓库 `node_modules` 内也没有 `@playwright/*` 或 `playwright` / `puppeteer` 可执行文件；同时 `apps/web/harness/**` 在工作区已被**整体删除**（`git status --porcelain` 里 407 条 `D`，不是本任务所为）。因此「尺寸 / 布局 / 省略号 / 主题变量解析 / 三视口」类改动的强制门禁在当前环境**无法执行**，这类条目只能停在 `blocked`。请决策其一：① 在任务机器上装 Chromium + Playwright（`bunx playwright install chromium`），并确认 harness 目录是有意删除还是待恢复；② 明确「尺寸类改动允许只做静态断言 + 人工人眼复核」，并改掉任务说明里「必须真实浏览器验收」这条；③ 指定由人来做这些条目的验收。

- **`packages/web-client/src/team/team-runtime.ts:12` 的注释与事实相反（2026-12-01 查实）**：那里写着「`team-leader-flow.ts` 调用本 client。删除会引发大面积级联破坏。」——而 `apps/web/src/pages/team/runtime/data/team-leader-flow.ts` 在 `apps/web/src` + `apps/desktop/src` 全量 2434 个源文件里**零引用**（它才是消费者，删它只会少一个调用方，不会破坏任何东西）。这句注释会直接劝退后来清理死代码的人，属于「文档负债」。落点在 `packages/**`（本任务可写边界外），请人工改为「历史上 team-leader-flow 曾消费本 client，**该文件已于 2026-12-02 由 TB-014 第 1 刀删除，本 client 现无 team-leader 调用方**」。对应清理见 TB-014。
- **`demo/sidebar-file-preview-demo.html` 引用了一个死模块（2026-12-01 查实）**：该 demo 里 `TeamSidebarWithFileTree.tsx` / `TeamFilePreviewPanel.tsx` 的源码快照与路径硬编码（`:1663`、`:2038-2047`、`:2186`、`:2296`），而这两个源文件在 `apps/web/src` 内**不可从入口到达**（`TeamWorkspaceSidebarShell` 死 → `TeamSidebarWithFileTree` 死 → `TeamFilePreviewPanel` 死）。`demo/**` 在可写边界外，因此 TB-015 连根拔侧边栏死子树前需要决策：① demo 还有保留价值 → 授权任务同步更新 demo 里的快照/路径；② demo 已过期 → 人工删除该 demo，之后任务可直接删源码；③ 先删源码、demo 留作历史文档（会指向不存在的文件）。授权前 TB-015 的侧边栏那一棵保持不动。

- **知识图谱的两块纯函数「只有单测在跑」（2026-12-03 查实，需产品侧定性）**：`runtime/tabs/overview/graph/knowledge-graph-capacity.ts`（334 行，环带容量判定）与 `knowledge-graph-relax.ts`（182 行，力导向松弛）在 `apps/web/src` 内**唯一引用者是各自的 `*.test.ts`** —— 活的视图 `WorkspaceKnowledgeGraphView.tsx` 并不 import 它们（它自己另有布局实现）。本轮扩守卫扫描根时把它们登记进了 `TEST_ONLY_MODULES`（让事实显性化），但**没删**：连根拔要先回答「这两块逻辑是计划接线、还是重构遗留」。请决策其一：① 计划接线 → 指定接线任务，届时把两条登记从 `TEST_ONLY_MODULES` 移除；② 重构遗留 → 授权任务连同 `*.test.ts` 一起删（-516 行 + 2 个测试文件，需改 `TEST_ONLY_MODULES` 为空）；③ 保留观察，维持现状登记。

---

## 五、每日记录

> 每次执行后由任务追加一行，勿手工删除历史。

| 日期 | 条目 | 结论 | commit |
| --- | --- | --- | --- |
| — | — | 台账建立，待首次执行 | — |
| 2026-11-27 | TB-002（原 TB-001 拆出） | done：composer 草稿改为按会话缓存（`team-composer-drafts.ts` + `use-team-composer-draft.ts`），导航往返不再丢输入、会话之间不串草稿；typecheck 0 / `@openAwork/web` 全量 779 文件 7992 例全绿 / 新增 14 例。原 TB-001 的布局半部分因需 harness 写权限置 blocked | `c5c222be` |
| 2026-11-27 | TB-003 | done：「发送目标」栏抽成 `extras/TeamComposerRecipientBar.tsx`（类型 + 纯派生 `resolveTeamComposerRecipientView` + 哑组件），`TeamConversationLayout.tsx` 1003 → 953 行；**顺带修掉一个真实回归** —— 无条件传 JSX 会让 `ChatComposer` 的 `.chat-composer__footer-slot` 空壳 wrapper 渲染（多出 `--spacing-2` 死空白），已保留 `undefined` 分支并加单测守卫。typecheck 0 / 全量 781 文件 8024 例全绿（前两次各挂在 2 个无关 chat 用例上，见「四」的 flake 说明）/ 新增 25 例 + 1 例回归守卫 | `480809ae` |
| 2026-11-28 | TB-005 | done：把「历史例外」段从「3 条、team 端永远传 null、运行时无影响」改写为**如实 5 条、全在运行路径上**；补 `§1` 表格记录 team「编辑重发 / 重试」的真实数据流（`useState` → `setXxx` → 透传 → 渲染 → `truncateAndResend`）；删除已失效的 `image-edit-reference-artifacts` 类型跨引条目；修 `TeamConversationLayout.tsx:91` 过期注释。**顺带发现并登记**：实际跨引 5 条（原登记 3 条，其中 1 条已不存在、3 条真实被漏登记），其中 `prepare-standard-chat-send-input` 位于**提交主路径** —— 被当成「chat 遗留物」清理会直接打断 team 发送。新增机器守卫 `team-chat-page-cross-imports.test.ts`（3 例）双向锁「代码集合 == 文档登记」，并实测两种漂移都会报红（改文档登记 / 注入未登记 import）。typecheck 仅剩 1 条**与本任务无关**的既有错误（`src/stores/ui/use-pinned-sessions.test.ts` 是工作区未提交的新文件，暂移后 typecheck 0 错误）；全量 808 文件 8279 例全绿 | `5ee8094c` |
| 2026-11-29 | TB-008 | done：「加载更早消息」不再被在飞 reload 吞掉（先扩容 → 等在飞落地 → 再发自己的请求），并给 `await reload()` 补兜底 try/catch（回滚窗口 + 复位加载态 + 写 `snapshotError`），删掉未被调用的重复 `loadEarlierMessages`。**回归测试在还原基线后必红**（已实测）。本轮巡检新增 TB-009（`WorkflowPackageSelector` 死代码 + 空格键未 `preventDefault`）、TB-010（`ConversationArea` 的 `--team-space-*` 三个值不在标尺上）；TB-006 因本机无浏览器 + harness 被删改判 `blocked`。typecheck 0 / 全量 816 文件 8405 例全绿 | `07c8b73e` |
| 2026-11-30 | TB-009 | done：删掉 `runtime/shared/` 四个零引用模块（`WorkflowPackageSelector` / `AdapterConfigPanel` / `BuddyCard` / `WorkflowTemplateEditor`，共 -422 行），新增 `team-runtime-shared-dead-modules.test.ts`（2 例）守卫「shared 目录不准攒死代码」+「只被测试引用必须显式登记」。**判据升级**：原判据「按名 grep 无引用」实测会两边出错 —— `AdapterConfigPanel` 与 `WorkflowEditor.tsx:263` 的同名导出是两份重复实现（按名 grep 数出 3 处「引用」，实际该文件零 import），`RolePromptPreviewPanel` 反而被误判成死代码（实际 3 处真实引用）→ 改为解析 import 说明符。反证：还原 `WorkflowPackageSelector.tsx` 后守卫必红（`expected [ Array(1) ] to deeply equal []`），删回即绿。typecheck 0 / 全量 824 文件 8528 例全绿。巡检新增 TB-011（team 全目录另有 12 个零引用模块）、TB-012（`WorkflowEditor` 加载失败用户不可见） | `6b4b19e3` |
| 2026-12-01 | TB-012 | done：**判据前提被推翻** —— `WorkflowEditor.tsx` 里 `WorkflowSelector` / `WorkflowEditor` 实测全仓零具名引用（`AdapterConfigPanel` 才是唯一活口），原登记要「补 loading/empty/error 三态」的组件从未被渲染过。按 TB-009 同一套处置**删除**而非补三态，文件 307 → 74 行，`AdapterConfigPanel` 的 import 路径与渲染内容零变化。新增「导出收敛守卫」1 例，反证：加回 `WorkflowSelector` → `expected [ 'AdapterConfigPanel', …(1) ] to deeply equal [ 'AdapterConfigPanel' ]`，删回即绿。typecheck 0 / 全量 862 文件 9007 例：**1 例失败与本轮无关**（`app-dialogs-wiring.test.ts` 扫出他人 untracked 新文件 `pages/settings/storage/session-auto-delete-section.tsx:119` 仍在用 `window.confirm`），其余 9006 例全绿。巡检新增 TB-013（文件改名 + 导出级守卫推广） | `32c03acd` |
| 2026-12-01 | TB-011（第一刀） | in_progress：删 `runtime/shell/controls/{TeamBottomStatusBar,TaskQuickOverview}.tsx`（-883 行，两者零引用且被活组件取代），守卫 `team-runtime-shared-dead-modules.test.ts` 扫描根从 `runtime/shared/` 扩到 `runtime/shell/controls/`，判据改为「零引用集合恰等于 `KNOWN_ORPHANS` 登记」+ 登记项必须存在且写明原因。**写方案时把 `ResizableDivider` 误登进 `KNOWN_ORPHANS`，被守卫当场判红**（它有 1 个直接引用者 = 死模块 `TeamWorkspaceSidebarShell`，属死子树），已撤回并写进守卫注释的「已知盲区」。反证：还原 `TaskQuickOverview.tsx` → `+ "runtime/shell/controls/TaskQuickOverview.tsx"`（1 failed / 3 passed），删回即绿。typecheck 0 / 全量 **868 文件 9139 例全绿**（exit 0，此前那条例外失败已被他人修掉）。巡检新增 TB-014（剩 10 个零引用模块）、TB-015（13 个死子树）；TB-004 / TB-007 从 `pending` 改为 `blocked`（无触发条件 / 落点在可写边界外），避免每日任务反复空转 | 本行所在 commit（`git log -1 --format=%h`） |
| 2026-12-02 | TB-014（第 1 刀） | in_progress：删 `runtime/data/team-leader-flow.ts`(187) + `runtime/shell/controls/SubTabBar.tsx`(120)，共 **-307 行**；两者按 import 说明符扫全仓 10438 个源文件**零引用**，且 `team-leader-flow.ts` 的 8 个导出全仓零具名引用（导出级也全死）。守卫 `SCANNED_DIRS` 2→3 扩到 `runtime/data/`（该目录 36 个非测试模块实测零孤儿，是扩根的最低成本时机），`KNOWN_ORPHANS` 2→1。**两条反证均实测报红**：① 还原 `SubTabBar.tsx` → `+ "runtime/shell/controls/SubTabBar.tsx"`；② 在 `runtime/data/` 放临时零引用文件 → `+ "runtime/data/tb-guard-probe.ts"`（证明新扫描根真生效），两次删回即绿。typecheck 0 / 全量 **868 文件 9145 例全绿**（exit 0）。TB-013 仍 `blocked`（`team-runtime-settings-panel.test.tsx:127` 的 `vi.mock` 路径必须同步改，而该文件带他人未提交改动） | 本行所在 commit（`git log -1 --format=%h`） |
| 2026-12-03 | TB-014（第 2 刀） | in_progress：删 `runtime/tabs/tasks/ArtifactMarkers.tsx`(180) + `runtime/tabs/overview/artifact-phase-icons.tsx`(177)，共 **-357 行**；两者按 import 说明符扫全仓 8036 个源文件**零引用**（按名全文 grep 也只剩自身定义）。守卫 `SCANNED_DIRS` 3→5 扩到 `runtime/tabs/tasks` + `runtime/tabs/overview`（递归覆盖 `graph/`，**新增守护 72 个模块**，两目录删完即零孤儿），`TEST_ONLY_MODULES` 由空表改为登记 2 个「只被自己单测引用」的 graph 纯函数（`knowledge-graph-capacity.ts` 334 行 / `knowledge-graph-relax.ts` 182 行，属 TB-015 死子树，活的视图不 import 它们）。**三条反证均实测报红**：① 还原 `ArtifactMarkers.tsx` → `+ "runtime/tabs/tasks/ArtifactMarkers.tsx"`；② 在 `overview/` 放零引用探针 → `+ "runtime/tabs/overview/tb-guard-probe.ts"`（证明新扫描根真生效）；③ 移走 `knowledge-graph-relax.test.ts` → 该模块同时出现在孤儿列表、并从「仅测试引用」清单消失（双向比对两个方向都生效），还原即绿。typecheck 0 / 全量 **887 文件 9393 例全绿 + 1 例 expected fail**（exit 0，无 flake） | 本行所在 commit（`git log -1 --format=%h`） |
