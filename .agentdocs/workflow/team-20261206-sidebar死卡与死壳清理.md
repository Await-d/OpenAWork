# TB-014 第 4 刀：sidebar 死卡片 + 死壳 + 其唯一子件清理

> 日期：2026-12-06 ｜ 条目：TB-014（in_progress，第 4 刀）｜ 基线：`adc9be1e`
> 可写边界：仅 `apps/web/src/pages/team/**` + `.agentdocs/workflow/team-*.md`。

---

## 一、问题与证据（文件:行）

本轮清理对象全部是**零引用模块**（判定口径 = import 说明符，与
`team-runtime-shared-dead-modules.test.ts` 一致，不用按名 grep）：

| # | 文件 | 行数 | 证据 |
| --- | --- | --- | --- |
| 1 | `runtime/shell/sidebar/SessionCard.tsx` | 600 | `:1` 自述「260517-team-page-v2 · 左侧会话栏卡片（富信息版）」；`:40` `interface SessionCardProps`、`:234` `export function SessionCard`；全仓 `apps/web/src` + `apps/desktop/src` + `apps/mobile` + `packages` + `services` 的 import 说明符**零命中**（唯一同名者 `pages/sessions-page/views/session-card.tsx` 是**另一个模块**，与本文件无引用关系） |
| 2 | `runtime/shell/sidebar/TeamWorkspaceSidebarShell.tsx` | 220 | `:11` `interface TeamWorkspaceSidebarShellProps`、`:113` `export function TeamWorkspaceSidebarShell`；全仓零 import 说明符 |
| 3 | `runtime/shell/controls/ResizableDivider.tsx` | 162 | `:44` / `:59` 两个导出；唯一引用者是 #2（`TeamWorkspaceSidebarShell.tsx:2`）—— 属守卫文档里写明的「已知盲区：唯一引用者是另一个死模块」形态 |

### 为什么 #1 是死代码而不是「待接线」

`apps/web/src/pages/team/AGENTS.md` 的 `sidebar/` 段已明确：

> **会话列表不在团队页侧边栏渲染**，由全局侧栏 `AppSidebar` / `FusionSidebar` 承载。

`SessionCard` 正是「团队页侧边栏会话列表」那一版的卡片，会话列表迁到全局侧栏后它失去了
唯一挂载点。文件头注释里那句「左侧会话栏卡片」现在是**误导性文档**：读代码的人会以为
团队页侧栏仍在渲染会话卡片，从而去改一个永不渲染的组件（TB-009 / TB-012 都栽在这个坑里）。

### 为什么 #2 / #3 一起删

`TeamWorkspaceSidebarShell` 是 TB-015 登记的那棵「侧边栏文件树死子树」的**外壳**：它只做
「`TeamSidebarWithFileTree` + `ResizableDivider` + 折叠态」的包装，自己零引用。
删掉外壳后：

- `ResizableDivider` 从「被 1 个死模块引用」掉成**零引用**，而它所在的 `controls/`
  是守卫扫描根之一 → 不同轮处置就会让守卫报红（本轮已实测，见「三、2」）；
- `TeamSidebarWithFileTree` 掉成零引用（所在 `sidebar/` **不在**扫描根，守卫不报），
  属 TB-015 登记项，卡在 `demo/sidebar-file-preview-demo.html` 的人工决策上，本轮**不动**。

即：外壳与分隔条是这棵子树里**唯二不受 demo 决策阻塞**的部分，先摘掉不改变任何仍在
讨论中的东西，只让「文件树那棵子树彻底无入口」这一事实变明确。

---

## 二、方案

1. 删除 `runtime/shell/sidebar/SessionCard.tsx`
2. 删除 `runtime/shell/sidebar/TeamWorkspaceSidebarShell.tsx`
3. 删除 `runtime/shell/controls/ResizableDivider.tsx`
4. **不改守卫代码**：`controls/` 的零引用集合仍是 `{SuggestionBar.tsx}`，
   与 `KNOWN_ORPHANS` 登记恰好相等，无需增删登记项；`sidebar/` 仍不扩扫描根
   （该目录还躺着 demo 决策中的文件树子树，现在扩根只会把 `KNOWN_ORPHANS` 变成大杂烩）。
5. 回写台账：TB-014 记录第 4 刀；TB-015 侧边栏那一棵补一句「外壳与分隔条已删，
   剩余成员零入口、仅剩 demo 快照引用」。

不改任何**活**模块，因此**零像素变化**（无布局 / 尺寸 / 省略号 / 主题变量改动），
不触发「必须真实浏览器验收」那一条。

---

## 三、可验证判据

1. **零引用可复核**：`grep -rn --include=*.ts --include=*.tsx -E "(from|import)[[:space:]]*\(?[[:space:]]*['\"][^'\"]*(SessionCard|TeamWorkspaceSidebarShell|ResizableDivider)" apps packages services`
   在改动前只命中 `TeamWorkspaceSidebarShell.tsx:2`（自身对 #3 的 import），改动后**零命中**。
2. **守卫反证（本轮实测，先红后绿）**：只删 #1 + #2、**故意留着** `ResizableDivider.tsx`
   跑 `team-runtime-shared-dead-modules.test.ts`，必须报红并给出
   `+ "runtime/shell/controls/ResizableDivider.tsx"` —— 证明①守卫确实把「被死模块引用」
   的模块在失去最后一个引用者时抓住，②`ResizableDivider` 的「活」本来就是假的。
   补删 #3 后必须回绿。
3. **门禁**：`bun run --filter @openAwork/web typecheck` 0 错误；
   `bun run --filter @openAwork/web test` 全绿（含上述守卫 4 例 + 导出收敛表）。
4. **无新孤儿**：`SessionCard.tsx` 依赖的 `runtime/data/team-runtime-status.ts` /
   `team-runtime-types.ts` 各有 19 / 20 个其它引用者，删掉一个消费者不会让它们进孤儿列表
   （`runtime/data/` 在扫描根内，若判断错误门禁会直接报红）。
5. `TeamPageV2.tsx:66` 引用的 `use-team-session-list-runtime-state` 是**另一个模块**，
   不受影响（改动前已 grep 确认）。

---

## 四、影响面与回归点

| 项 | 影响 |
| --- | --- |
| 运行时行为 | 无。三个文件在全仓零 import，任何入口都到不了它们 |
| 视觉 | 无（不含布局 / 尺寸 / 配色改动） |
| 类型面 | 无。`SessionCardProps` / `ResizableDividerProps` 均为文件内私有 interface，无外部引用 |
| 测试 | 三个文件均无同名 `*.test.*`；守卫 4 例应保持绿 |
| 回归点 | ① `controls/` 孤儿集合与 `KNOWN_ORPHANS` 是否仍相等；② `sidebar/` 内 `TeamSidebarWithFileTree` 掉成零引用后是否被误当成「本轮该删」（不该删，见 TB-015） |

---

## 五、明确不做范围

- **不删** `runtime/shell/sidebar/TeamSidebarWithFileTree.tsx`（971 行）/
  `TeamFilePreviewPanel.tsx` / `use-team-file-preview.ts` /
  `use-team-sidebar-file-tree-state.ts`：整棵子树卡在
  `demo/sidebar-file-preview-demo.html` 的人工决策上（台账「四」），`demo/**` 在可写边界外。
- **不删** `runtime/shell/controls/SuggestionBar.tsx`（47 行）：它是 `KNOWN_ORPHANS` 的
  唯一登记项，删除须同步修 `ConversationArea.tsx:19` 的过期注释 + 清空登记表，
  共 3 个代码文件，与本轮名额（≤3 代码文件 / 含台账+方案 ≤5 文件）冲突，留下一刀。
- **不扩** `sidebar/` 到守卫扫描根：理由见「二、4」。
- **不动** `pages/chat-page/**`、`components/**`、`packages/**`（TB-007 的跨引剥离仍在人工决策）。
- **不改** `demo/**`、不部署。
