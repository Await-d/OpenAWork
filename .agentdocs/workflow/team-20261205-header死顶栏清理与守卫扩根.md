# team-20261205 · header 死顶栏清理 + 守卫扩根

> 台账条目：**TB-014（第 3 刀）**
> 性质：纯删除 + 守卫扩根。**零视觉改动**（删的两个模块均无任何渲染入口）。
> 门禁：`typecheck` + `test` 即可，**不需要浏览器验收**（不涉布局 / 尺寸 / 省略号 / 主题变量 / 三视口）。

---

## 一、问题与证据

### 1. `runtime/shell/header/TeamTopBar.tsx`（215 行）零引用

- 按 **import 说明符**口径扫 `apps/web/src` + `apps/desktop/src` + `apps/mobile` + `packages` + `services`
  共 **10698 个源文件**：引用者 **0**。
- 按名 grep 全仓也只命中自身定义（`:2` 注释 / `:141` `TeamTopBarProps` / `:153` `TeamTopBar`），
  无任何外部具名引用。
- **它是「未落地的重构遗留」，不是待接线**：文件头 `:1-9` 自述「取代原 `TeamTabBar variant="single"`
  的三行超级栏，压缩为一行」。但事实相反 —— `TeamTabBar.tsx`（36622 字节）仍是 V2 唯一入口
  （`views/TeamPageV2.tsx` 引用它），而 `apps/web/src/pages/team/AGENTS.md` 的 `header/` 段落也写着
  「`TeamTabBar`，`variant="single"` 为 V2 默认单条超级栏」。即**它想取代的那个东西活得好好的，
  它自己从未被挂载**。
- 无 CSS 文件引用 `TeamTopBar`（全仓 `.css` 零命中），删除不产生孤儿样式。

### 2. `runtime/shell/sidebar/DeleteSessionImpactDialog.tsx`（322 行）零引用

- 同一口径核查：引用者 **0**。
- 依赖面干净：只 import `react` 的 type、`data/team-runtime-types.js`、`data/role-layer-identity.js`
  （三者均为活模块，删本文件不影响它们）。
- 无同名测试文件（`sidebar/` 下无 `DeleteSessionImpactDialog.test.*`），删除不留下跑空测试。
- **它不是 TB-015 死子树的根也不是成员**：零引用者 ⇒ 删它不会让任何其它模块从「有引用」掉成「零引用」。

### 3. 守卫覆盖缺口：`runtime/shell/header/` 从未被扫过

`team-runtime-shared-dead-modules.test.ts` 的 `SCANNED_DIRS` 当前是
`shared/ + shell/controls/ + data/ + tabs/{tasks,overview}` 五处，**`header/` 完全在守护范围外** ——
这正是 `TeamTopBar.tsx` 能躺到今天的原因（与 `runtime/tabs/**` 之前的情况同型，见 TB-014 第 2 刀）。

`header/` 现况实测（6 个非测试模块）：

| 模块 | 引用者 | 定性 |
| --- | --- | --- |
| `TeamTabBar.tsx` | `views/TeamPageV2.tsx` | 活 |
| `TeamStatusBar.tsx` | `views/TeamPageV2.tsx` | 活 |
| `team-status-bar-helpers.ts` | `TeamStatusBar.tsx` | 活 |
| `team-tab-bar-layout.ts` | `TeamTabBar.tsx` | 活 |
| `TeamTopBar.tsx` | **0** | 本轮删除 |
| `WorkspaceSwitcher.tsx` | **只有 `WorkspaceSwitcher.test.tsx`** | TB-015 死子树成员 → 本轮登记 |

删掉 `TeamTopBar.tsx` 后该目录**零孤儿**，是扩根的最低成本时机。

### 4. 为什么本轮**不**动 `conversation/ops/index.ts`（台账原列在第 3 刀清单里）

实测它是 `conversation/ops/TeamChatOpsBar.tsx` 的**唯一引用者**。删掉这个 barrel 会让
`TeamChatOpsBar.tsx`（5800 字节）从「有 1 个引用者」直接掉成零引用孤儿 —— 而 `TeamChatOpsBar`
是 **TB-015 已登记的死子树成员**，连根拔属另一条条目。本轮名额（≤5 文件）不允许同时处理，
硬删只会把一条隐性债变成另一条隐性债。故**推迟到 TB-015 一起做**，并在台账写明。

---

## 二、方案

| 动作 | 文件 |
| --- | --- |
| 删除 | `runtime/shell/header/TeamTopBar.tsx`（-215 行） |
| 删除 | `runtime/shell/sidebar/DeleteSessionImpactDialog.tsx`（-322 行） |
| 改守卫 | `runtime/shared/team-runtime-shared-dead-modules.test.ts`：`SCANNED_DIRS` 加 `HEADER_DIR`；`TEST_ONLY_MODULES` 加 `WorkspaceSwitcher.tsx`（附原因） |
| 回写 | `.agentdocs/workflow/team-backlog.md` |
| 本文件 | `.agentdocs/workflow/team-20261205-header死顶栏清理与守卫扩根.md` |

合计 **5 个文件**（含台账与方案），符合「单次改动 ≤5 文件」硬约束。

**不扩根 `sidebar/`**：该目录还有 2 个孤儿（`SessionCard.tsx` / `TeamWorkspaceSidebarShell.tsx`）
+ 一整棵未决死子树（TB-015，卡在 `demo/sidebar-file-preview-demo.html` 的人工决策上）。
现在扩根会逼着 `KNOWN_ORPHANS` 一次性登记一大堆，把它从「施工队列表」变成「大杂烩」——
守卫注释里已明确警告过这一点。故本轮只在 `sidebar/` 内**删一个叶子**，不扩根。

---

## 三、可验证判据

1. **零引用**：`/tmp/tb-refcheck.mjs`（一次性脚本，不入库）按 import 说明符扫 10698 个源文件，
   两个被删模块引用者均为 `0`。删后再跑一次，确认无新增孤儿。
2. **导出无外部消费者**：`TeamTopBar` / `TeamTopBarProps` / `DeleteSessionImpactDialog` 全仓具名引用为 0
   （按名 grep 亦零命中）。
3. **守卫生效（反证必红）**：
   - 反证 A：还原 `TeamTopBar.tsx` → 期望 `orphans` 出现
     `runtime/shell/header/TeamTopBar.tsx`（证明新扫描根真生效）。
   - 反证 B：把 `WorkspaceSwitcher.tsx` 从 `TEST_ONLY_MODULES` 删掉一条 →
     期望 `testOnly` 比对报红（证明「只被测试引用」判据双向生效）。
   - 两次均删回即绿。
4. **门禁**：`bun run --filter @openAwork/web typecheck` 0 错误；
   `bun run --filter @openAwork/web test` 全绿（除台账「四」已登记的环境性 flake）。
5. **无视觉改动**：两文件均无渲染入口、无 CSS 引用 ⇒ 无需浏览器验收。

---

## 四、影响面与回归点

- **运行时影响：零**。两个模块从未被 import，删除不改变任何渲染树、不改变任何 bundle 入口可达性。
- **测试影响**：`sidebar/` / `header/` 下无被删文件的对应测试；`WorkspaceSwitcher.test.tsx` 继续跑
  （它引用的 `WorkspaceSwitcher.tsx` 本轮不动）。
- **守卫影响**：`header/` 6 个模块进入日常守护，`WorkspaceSwitcher` 的「只有单测在跑」事实变为显性登记。
- **回归点**：`views/TeamPageV2.tsx` 的顶栏渲染（用 `TeamTabBar`，不涉及被删文件）；
  `TeamStatusBar` / `team-tab-bar-layout` 的既有单测。

---

## 五、明确不做

- **不**删 `conversation/ops/index.ts`（会连带 `TeamChatOpsBar` 变孤儿，归 TB-015）。
- **不**删 `sidebar/{SessionCard,TeamWorkspaceSidebarShell}.tsx`（属 TB-015 死子树）。
- **不**扩根 `sidebar/` / `conversation/ops/`。
- **不**动 `WorkspaceSwitcher.tsx` 本体（只登记，不删、不修）。
- **不**动任何布局 / 样式 / 间距 token（TB-001 / TB-006 / TB-010 仍 blocked 于浏览器环境）。
- **不** push、**不**部署。
