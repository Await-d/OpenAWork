# team 页面优化 · controls/ 死控件清理与守卫扩根（TB-011 第一刀）

- 日期：2026-12-01
- 条目：TB-011（P3，「`pages/team/**` 其余目录的零引用模块」）
- 基线：`42a2d389`（本轮 commit 前 HEAD）
- 结论口径：本轮只做「证据最硬的两个大块 + 守卫扩根」，不做全量收敛（原因见「五」）

---

## 一、问题与证据

台账 TB-011 登记了 12 个零引用模块（判定口径：import 说明符）。本轮用**可达性**复核了
`apps/web/src` + `apps/desktop/src` 全量 2434 个源文件、从两个真实入口
（`apps/web/src/main.tsx`、`apps/desktop/src/main.tsx`）出发做图遍历，结果比原登记**更多**：

| 类别 | 数量 | 含义 |
| --- | --- | --- |
| `refs` 为空（连测试都没有） | 12 | 与台账 TB-011 原登记的 12 条**完全一致**，可复核 |
| 仅被**测试**引用 | 5 | `WorkspaceSwitcher.tsx` / `knowledge-graph-capacity.ts` / `knowledge-graph-relax.ts` / `TeamFusionSidePanel.tsx` / `TeamMessageRoleHeader.tsx` / `TeamAssistantReplyCard.tsx` 一类 |
| 只被**别的死模块**引用 | 8 | 死子树，删父才轮到子 |

team 目录共 521 个源文件，其中 **25 个不可从入口到达**。

本轮取其中「完全零引用 + 已被活组件取代」的两个大块：

| 文件 | 行数 | 证据 |
| --- | --- | --- |
| `runtime/shell/controls/TeamBottomStatusBar.tsx` | 372 | 整个文件只做一件事：给 `header/TeamStatusBar` 套一层底部壳（`:19` `import { TeamStatusBar } from '../header/TeamStatusBar.js'`、`:307` 渲染它）。而活代码 `views/TeamPageV2.tsx:60` **直接** import 同一个 `TeamStatusBar`，从不经过这层壳 |
| `runtime/shell/controls/TaskQuickOverview.tsx` | 511 | 「对话区任务清单」，数据源是活的 `header/team-status-bar-helpers.js`，但自身零引用；任务清单的活实现在 `runtime/tabs/tasks/TasksTab.tsx`（有测试） |

两条的 `refs` 均为空集，即 `apps/web/src` 与 `apps/desktop/src` 内**没有任何** import 说明符解析到它们；
全仓 `git grep -F`（含 docs / demo / 配置）除台账自身外无命中，文档里也没有任何接线规划。

顺带查实的一条（本轮**不删**，进守卫登记）：

- `runtime/shell/controls/SuggestionBar.tsx`（48 行）零引用，而 `ConversationArea.tsx:19` 的注释仍写着
  「SuggestionBar 仅在没有任何会话时显示（idle empty state）」——实际空态渲染的是
  `TeamWelcomeScreen`（`ConversationArea.tsx:30` import、`:202` 渲染）。**注释与实现已脱节**。
- `runtime/shell/controls/ResizableDivider.tsx`（162 行）唯一引用者是
  `runtime/shell/sidebar/TeamWorkspaceSidebarShell.tsx`，后者自身也零引用 —— 属死子树，需连根拔。
  **注意它不属于「零引用」类**（有 1 个直接引用者），因此不进 `KNOWN_ORPHANS`（本轮写方案时
  曾误登进去，被守卫当场判红：`- "runtime/shell/controls/ResizableDivider.tsx"`，已撤回）。

## 二、方案

1. 删除 `runtime/shell/controls/TeamBottomStatusBar.tsx`、`runtime/shell/controls/TaskQuickOverview.tsx`（共 -883 行）。
2. 把守卫 `runtime/shared/team-runtime-shared-dead-modules.test.ts` 的扫描根从
   `runtime/shared/`（`:34` `SHARED_DIR`）扩成 `SCANNED_DIRS = [runtime/shared, runtime/shell/controls]`，
   并新增 `KNOWN_ORPHANS`（路径 → 待处置原因）显式登记尚未处置的零引用模块：
   `SubTabBar.tsx` / `SuggestionBar.tsx`。
3. 判据从「不许有零引用」改为「零引用集合 **恰等于** 登记集合」，双向比对：
   新增一个零引用模块 → 红；登记项被删掉却没同步清单 → 红；登记项文件不存在 → 红。

## 三、可验证判据

| # | 判据 | 验证方式 |
| --- | --- | --- |
| 1 | `runtime/shell/controls/` 与 `runtime/shared/` 下零引用模块集合 == `KNOWN_ORPHANS` 键集合 | 新增守卫用例 |
| 2 | 每个 `KNOWN_ORPHANS` 登记项文件仍存在、且原因非空 | 同一用例内断言 |
| 3 | `WorkflowEditor.tsx` 导出集合仍恰为 `['AdapterConfigPanel']` | 既有用例不变 |
| 4 | typecheck 0 错误 | `bun run --filter @openAwork/web typecheck` |
| 5 | 全量测试绿 | `bun run --filter @openAwork/web test` |
| 6 | 反证：把 `TaskQuickOverview.tsx` 还原回磁盘，守卫必红 | 手动还原 → 跑该测试文件 → 删回 |

**已实测结论**：typecheck `Exited with code 0`；守卫文件 4 例全绿；反证命中
`+ "runtime/shell/controls/TaskQuickOverview.tsx"`（`1 failed | 3 passed`），删回即绿。

**不需要浏览器验收**：本轮是纯删除 + 测试改动，不涉及布局 / 尺寸 / 省略号 / 主题变量解析 / 三视口。

## 四、影响面与回归点

- 被删两个文件零引用 ⇒ 运行时行为**不可能**变化（没有任何模块能加载到它们）。
- 唯一实质风险：**删除漏掉某个引用**。已用两条独立口径互证（import 说明符可达性 + 全仓 `git grep -F`），
  且 typecheck 会兜住任何残留 import（TS 报「找不到模块」）。
- 守卫扩根的风险：`controls/` 下若有「只被测试引用」的模块，会被 `TEST_ONLY_MODULES`（当前为空）判红。
  实测 `controls/` 的 5 个测试文件的目标模块全部可达 ⇒ test-only 集合仍为空。
- 回归点：`ConversationArea.test.tsx`、`TeamDynamicStrip.test.tsx`、`team-status-bar-helpers.test.ts`
  等 `controls/`、`header/` 内既有用例（本轮不动其被测文件）。

## 五、明确不做范围（以及为什么）

1. **不做 TB-011 全量收敛**：任务硬约束「单次改动文件 ≤ 5 个」，而 5 个名额里台账 + 当日方案已占 2 个，
   代码侧只剩 3 个。12 个零引用模块分两轮以上，本轮只清最大的两个 + 立守卫。
2. **不删 `SubTabBar.tsx` / `SuggestionBar.tsx`**：两者同样零引用且证据成立，但名额已用完；
   已进 `KNOWN_ORPHANS` 登记，下一轮直接删。
3. **不删侧边栏死子树**（`TeamWorkspaceSidebarShell` → `TeamSidebarWithFileTree` → `TeamFilePreviewPanel`
   → `use-team-file-preview` → `use-team-sidebar-file-tree-state`，含 2 个测试文件，共 7 个文件）：
   超名额，且 `TeamSidebarWithFileTree.tsx`（971 行）被 `demo/sidebar-file-preview-demo.html` 引用，
   删前要先确认那份 demo 是否还要留（demo 目录在可写边界外，需人工决策）。
4. **不改 `conversation/ops/index.ts`**：它导出的 `TeamChatOpsBar` 只被它自己引用，属「目录级死代码」，
   删它要连带删 2 个文件，下一轮处理。
5. **不修 `ConversationArea.tsx:19` 的过期注释**：它属于 `controls/` 但不在本轮 3 个代码名额内；
   且注释与 `SuggestionBar` 的处置绑定（删 SuggestionBar 时才该一起改），否则注释会变成「指向已删组件的说明」。
6. **不修 `packages/web-client/src/team/team-runtime.ts:12` 的错误注释**：那里写着
   「`team-leader-flow.ts` 调用本 client。删除会引发大面积级联破坏」——而 `team-leader-flow.ts`
   零引用，删除只会减少一个消费者。该文件在 `packages/**`（可写边界外），已进台账「需要人工决策」。
