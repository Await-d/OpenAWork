# TB-014 第 5 刀（收尾）：controls 零孤儿 + 守卫登记表清零

> 日期：2026-12-07 ｜ 条目：TB-014（in_progress → 本轮收尾）｜ 基线：`ea2af805`
> 可写边界：仅 `apps/web/src/pages/team/**` + `.agentdocs/workflow/team-*.md`。

---

## 一、问题与证据（文件:行）

### 1. `runtime/shell/controls/SuggestionBar.tsx` 是 `controls/` 最后一个零引用模块

| 项 | 值 |
| --- | --- |
| 文件 | `runtime/shell/controls/SuggestionBar.tsx`（48 行） |
| 导出 | `:27` `interface SuggestionBarProps`、`:31` `export function SuggestionBar` |
| 判定口径 | import 说明符（与 `team-runtime-shared-dead-modules.test.ts` 一致，不用按名 grep） |
| 实测引用 | `grep -rn "SuggestionBar" apps packages services demo`（排除 `node_modules`）只命中 **3 处自身/文档**：本文件 `:27`/`:31`、守卫登记表 `:98`、`ConversationArea.tsx:19` 的注释 —— **零 import 说明符** |

它渲染 3 个建议按钮（`查看当前任务状态` / `帮我写 README` / `查看 plan 草稿`），
自 2026-12-01 起就是 `KNOWN_ORPHANS` 的唯一登记项。它**从未被任何组件挂载**：
`ConversationArea.tsx:202` 的空态渲染的是 `TeamWelcomeScreen`（后者自带
`onSelectSuggestion` 入参，`ConversationArea.tsx:151` 把 `handleSuggestion` 传下去）。

### 2. `ConversationArea.tsx:19` 的注释与代码相反

```
 *   - SuggestionBar 仅在没有任何会话时显示（idle empty state）
```

该文件全仓 import 列表（`:25-31`）里**没有** `SuggestionBar`；空态实际由
`TeamWelcomeScreen` 承担（`:202`，且只在 `!loading && !error` 时渲染，`:198-210`）。
这句注释是「读代码的人会以为它在渲染」的典型误导 —— 与 TB-009 / TB-012 两次误判同源。

### 3. 守卫登记表 `KNOWN_ORPHANS` 只剩这一条

`team-runtime-shared-dead-modules.test.ts:97-101` 的 `KNOWN_ORPHANS` 唯一登记项就是它。
删文件不同步清登记 → 判据 1 的双向比对必红（本轮会实测反证）。

### 4. 顺带查实的「不属本轮」的债（登记进台账，不动手）

- `apps/web/src/pages/team/AGENTS.md:32` / `:81` 的 `controls/` 描述仍列着
  **4 个已删模块**：`建议条`(SuggestionBar) / `子 tab 栏`(SubTabBar，2026-12-02 删) /
  `快捷概览`(TaskQuickOverview，2026-12-01 删) / `可resize分隔条`(ResizableDivider，2026-12-06 删)。
- 守卫扫描根仍只覆盖 6 个目录。本轮按目录实测（口径同守卫，只统计 `pages/team/**` 内引用者）：

  | 目录 | 模块数 | 零引用 | 仅测试引用 |
  | --- | --- | --- | --- |
  | `conversation/` | 22 | 0 | 0 |
  | `conversation/extras/` | 31 | 0 | 2（TB-015 死子树） |
  | `conversation/ops/` | 7 | **1**（`index.ts`，TB-015 卡点） | 0 |
  | `hooks/` | 13 | 0 | 0 |
  | `runtime/data/` | 35 | 0 | 0 |
  | `runtime/hooks/` | 13 | 0 | 0 |
  | `runtime/shared/`(+`content-kit/`) | 14 | 0 | 0 |
  | `runtime/shell/controls/` | 12 | **1**（本轮删） | 0 |
  | `runtime/shell/header/` | 5 | 0 | 1（`WorkspaceSwitcher`） |
  | `runtime/shell/modals/` | 11 | 0 | 0 |
  | `runtime/shell/sidebar/` | 5 | **1**（TB-015 / demo 决策） | 0 |
  | `runtime/tabs/conversation/` | 39 | 0 | 0 |
  | `runtime/tabs/governance/` | 19 | 0 | 0 |
  | `runtime/tabs/metrics/` / `office/` | 12 | 0 | 0 |
  | `runtime/tabs/tasks/` | 16 | 0 | 0 |
  | `views/` | 12 | **2**（`TeamPageV2` / `TeamTemplatesPage`，被 `pages/team/**` **外**的路由引用） | 1 |

  `views/` 那 2 条暴露了守卫的一个**未写入文档的盲区**：引用图只扫 `pages/team/**`，
  被路由 / 其它页面引用的模块会被误判成孤儿 —— 所以扩根不能无脑加目录，需逐目录确认
  「引用者全部在 team 内」。故扩根拆为 TB-017，不在本轮。

---

## 二、方案

1. 删除 `runtime/shell/controls/SuggestionBar.tsx`（`git rm`）。
2. 改 `runtime/shell/controls/ConversationArea.tsx:19` 那句注释为事实：
   空态由 `TeamWelcomeScreen` 承担（Path 3，`!loading && !error` 才渲染），
   并注明 `SuggestionBar` 从未挂载、已按 TB-014 删除。
3. 守卫 `team-runtime-shared-dead-modules.test.ts`：
   - `KNOWN_ORPHANS` 置空（`{}`），保留「施工队列表」的语义说明与「置空 = 该目录已零孤儿」的口径；
   - 文件头补一段「扫描根再收敛（2026-12-07）」记录：`controls/` 自此零孤儿，
     判据 1 对该目录从「允许 1 条登记」变成「一条都不许攒」。
   - **不改** `TEST_ONLY_MODULES`（3 条属 TB-015，与本轮无关）。
4. 回写台账：TB-014 → `done`；TB-011 → `done`（12 个零引用模块已全部由 TB-014 收口，
   其「扩根到 `pages/team/**`」子目标拆为 TB-017）；新增 TB-017 记录 AGENTS.md 过期描述
   + 扩根（附上「一、4」的目录实测表与 `views/` 盲区）。

不改任何**活**模块 ⇒ **零像素变化**（无布局 / 尺寸 / 省略号 / 主题变量改动），
不触发「必须真实浏览器验收」那一条。

---

## 三、可验证判据

1. **零引用可复核**：`grep -rn "SuggestionBar" apps packages services demo`（排除 `node_modules`）
   改动前命中 5 行（3 处自身/注释 + 2 行守卫登记），改动后**零命中**。
2. **守卫反证（先红后绿，本轮实测）**：只删文件、**故意不清** `KNOWN_ORPHANS` 跑守卫 →
   判据 1 报红（`orphans = []` vs `登记 = ['runtime/shell/controls/SuggestionBar.tsx']`），
   同时判据 3 报 `登记项已不存在`；清空登记后 4 例全绿。这证明登记表不是橡皮章。
3. **门禁（实测结论）**：
   - `bun run --filter @openAwork/web typecheck` → **exit 0**，0 错误。
   - `bun run --filter @openAwork/web test src/pages/team` → **157 文件 / 1323 例全绿**（含本轮守卫 4 例）。
   - `bun run --filter @openAwork/web test`（全量）→ 907 文件 / 9625 例：**9622 通过 + 1 例 expected fail + 2 例失败**，
     失败全在 `src/components/conversation-runtime/messages/support.test.ts`
     （`expected [ 'local', 'server' ] to deeply equal [ 'server', 'local' ]`）。
     **与本轮无关，判据如下**（沿用台账「四」既有口径）：
     ① 失败文件不在本轮改动清单内；
     ② 该用例的实现 `components/conversation-runtime/messages/snapshot-reconciliation.ts`
        在工作区带**他人未提交改动**（`git diff` 显示其重写了 trailing-local-message 的排序分支，
        正是这 2 例断言的语义），作者只同步了自己的 `snapshot-reconciliation.test.ts`，没同步 `support.test.ts`；
     ③ 单跑该文件稳定复现 2 例失败（非 flake）；
     ④ 本轮删掉的 `SuggestionBar.tsx` 全仓零 import 说明符，不可能进入这条依赖链。
     结论：**提交**，并在简报与台账里如实记录这 2 例的归属。
4. **无新孤儿**：`SuggestionBar.tsx` 只 import `react` 的类型，无本地依赖 ⇒ 删它不会让任何
   模块失去最后一个引用者（`controls/` 在扫描根内，判断错会直接报红）。

---

## 四、影响面与回归点

| 项 | 影响 |
| --- | --- |
| 运行时行为 | 无。该组件全仓零 import，任何入口都到不了 |
| 视觉 | 无（不含布局 / 尺寸 / 配色改动） |
| 类型面 | 无。`SuggestionBarProps` 仅文件内使用，无外部引用 |
| 测试 | 该文件无同名 `*.test.*`；守卫 4 例应保持绿 |
| 回归点 | ① `controls/` 是否真的零孤儿（判据 1 兜底）；② `ConversationArea.test.tsx` 是否仍绿（本轮只改注释，不应影响）；③ `KNOWN_ORPHANS` 置空后判据 2 变成空循环 —— 将来新增登记项时它仍生效 |

---

## 五、明确不做范围

- **不改** `apps/web/src/pages/team/AGENTS.md`（`:32`/`:81` 的 4 个已删模块名）：与本轮
  3 个代码文件合计会到 6 个文件，超「≤5 文件」；已登记为 TB-017，与扩根同批做。
- **不扩**守卫扫描根（TB-017）：需逐目录确认「引用者是否全在 team 内」，`views/` 已实测反例。
- **不删** `runtime/shell/sidebar/TeamSidebarWithFileTree.tsx` 等文件树子树：卡在
  `demo/sidebar-file-preview-demo.html` 的人工决策（TB-015 + 台账「四」）。
- **不动** `conversation/ops/index.ts`：它是 `TeamChatOpsBar.tsx` 的唯一引用者（TB-015 卡点）。
- **不动** `pages/chat-page/**`、`components/**`、`packages/**`（TB-007 跨引剥离待人工决策）。
- **不改** `demo/**`、不改依赖 / 锁文件、**不部署**、不 push。
