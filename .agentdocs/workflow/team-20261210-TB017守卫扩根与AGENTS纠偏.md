# TB-017 · 死模块守卫扩根到 team 全域（除两处待决策）+ `team/AGENTS.md` controls 描述纠偏

> 日期：2026-12-10 ｜ 条目：TB-017（P3）｜ 基线：`67c43bd6`
> 可写边界内改动：`runtime/shared/team-runtime-shared-dead-modules.test.ts`、`team/AGENTS.md`、本方案 + 台账。

---

## 一、问题与证据

### 1. `team/AGENTS.md` 仍在描述 4 个已删除的模块

| 位置 | 现文案 | 事实 |
| --- | --- | --- |
| `team/AGENTS.md:32` | `controls/ # 交互控件（对话区 / 暂停 / 建议条 / 动态条）` | `SuggestionBar.tsx` 已于 2026-12-07 删除（TB-014 第 5 刀） |
| `team/AGENTS.md:81` | 「…失败流指示器、**建议条**、**子 tab 栏**、动态条、欢迎屏、**快捷概览**、**可resize分隔条**…」 | `SubTabBar`（12-02）/ `TaskQuickOverview`（12-01）/ `ResizableDivider`（12-06）均已删除 |

`ls apps/web/src/pages/team/runtime/shell/controls/` 实测现存 11 个非测试模块：
`ConversationArea` / `ConversationAreaStates` / `PauseResumeControls` / `FailureFlowIndicator` /
`TeamDynamicStrip` / `TeamWelcomeScreen` / `SmartInputGuide` / `ErrorDiagnosticsPanel` + 3 个 `.ts`（事件与 hook）。
上面 4 个名字在目录里**一个都不存在**。

### 2. 守卫只守 7 个目录，`pages/team/**` 其余 17 个目录无覆盖

`team-runtime-shared-dead-modules.test.ts:113-121` 的 `SCANNED_DIRS` 现有 7 项
（`runtime/shared`、`runtime/shell/{controls,header}`、`runtime/data`、`runtime/tabs/{tasks,overview}`、`conversation/ops`）。
guard 文件头 `:87-93` 自己写着「下一步扩根（台账 TB-017）不能无脑加目录」，但**从未逐目录跑过实测**。

### 3. 本轮实测（口径同守卫：import 说明符 + 解析候选 `.ts`/`.tsx`/`index`，只扫 `pages/team/**`）

| 目录 | 非测试模块 | 零引用 | 仅测试引用 | 结论 |
| --- | --- | --- | --- | --- |
| `conversation/`（递归含 `extras` `ops` `submit`） | 59 | 0 | 2 | 可扩根，2 条须登记 |
| `hooks/` | 13 | 0 | 0 | 可扩根 |
| `runtime/hooks/` | 13 | 0 | 0 | 可扩根 |
| `runtime/shell/modals/` | 11 | 0 | 0 | 可扩根 |
| `runtime/shell/session-view/` | 1 | 0 | 0 | 可扩根 |
| `runtime/tabs/`（递归含 6 个子目录） | 146 | 0 | 2（已在册） | 可扩根（替代 tasks/overview 两项） |
| `views/templates/` | 16 | 0 | 0 | 可扩根 |
| `views/workbench/` | 8 | 0 | 0 | 可扩根 |
| `runtime/shell/sidebar/` | 5 | **1** | 0 | ❌ 孤儿 `TeamSidebarWithFileTree.tsx`（TB-015，卡 demo 决策） |
| `views/`（顶层） | 12 | **2** | 1 | ❌ `TeamPageV2` / `TeamTemplatesPage` 由 `routes/preloadable-route-modules.ts` 引用（团队外），`TeamFusionSidePanel` 仅测试引用（TB-015） |
| `runtime/shell/`（顶层） | 1 | 0 | 0 | ❌ 守卫的 `collectSourceFiles` 是递归的，加它会把 `sidebar/` 一并带进来 |

`conversation/extras` 的 2 条仅测试引用模块：`TeamAssistantReplyCard.tsx`、`TeamMessageRoleHeader.tsx`。
同子树的 `TeamAssistantProcessOutline.tsx` **不在**此列 —— 它的引用者是 `TeamAssistantReplyCard.tsx`，
属「被死模块引用」的二级形态（守卫判据 1 的已知盲区），连根拔时必须三件一起删。

---

## 二、方案

1. **`team/AGENTS.md` 两处改为职责式描述**（该文件自我约定「不枚举文件清单」，故不写文件名）：
   - `:32` → `交互控件（对话区及其状态视图 / 暂停恢复 / 失败流指示器 / 动态条 / 欢迎屏）`
   - `:81` → 去掉 4 个已删名字，改为现存职责 + 点出 `SmartInputGuide` / `ErrorDiagnosticsPanel` 两个成品控件。
2. **`SCANNED_DIRS` 重组为 12 项、彼此不重叠**（把递归目录提到父级，避免同一模块被统计两次）：
   `conversation/`、`hooks/`、`runtime/data/`、`runtime/hooks/`、`runtime/shared/`、
   `runtime/shell/{controls,header,modals,session-view}/`、`runtime/tabs/`、`views/{templates,workbench}/`。
   覆盖 332 个非测试模块（现为约 142 个，**+190**）。删除被父级吸收的 `TASKS_DIR` / `OVERVIEW_DIR` / `CONVERSATION_OPS_DIR` 常量。
3. **`TEST_ONLY_MODULES` 补登 2 条**（`conversation/extras` 的两件），每条写明「属 TB-015 死子树、连根拔要三件一起删」。
4. **文件头补一段 2026-12-10 的扩根记录**，并把 `:87-93` 那段「下一步扩根不能无脑加目录」改成**实测结论**：
   哪些目录能加、哪两个不能加及原因（防止下一个人再猜一遍）。
5. `KNOWN_ORPHANS` 保持空表 —— 本轮不加任何孤儿目录。

---

## 三、可验证判据

| # | 判据 | 命令 / 方式 |
| --- | --- | --- |
| 1 | 4 个已删名字在 `team/AGENTS.md` 零命中 | `grep -n "建议条\|子 tab 栏\|快捷概览\|可resize分隔条" apps/web/src/pages/team/AGENTS.md` → 无输出 |
| 2 | 守卫 5 例全绿、`KNOWN_ORPHANS` 仍为空 | `NODE_ENV=test bunx vitest run src/pages/team/runtime/shared/team-runtime-shared-dead-modules.test.ts` |
| 3 | **反证 A（扩根真生效）**：在 `hooks/` 放一个零引用探针 → 判据 1 必红 | 临时建 `hooks/tb-guard-probe.ts`，期望 `+ "hooks/tb-guard-probe.ts"`；删回即绿 |
| 4 | **反证 B（仅测试引用双向比对）**：删掉一条 `TEST_ONLY_MODULES` 登记 → 判据 3 必红 | 期望 `- "conversation/extras/TeamMessageRoleHeader.tsx"`；补回即绿 |
| 5 | typecheck 0 | `bun run --filter @openAwork/web typecheck` |
| 6 | 全量测试绿 | `bun run --filter @openAwork/web test` |

> 本项**不改任何生产代码、不改样式 / 尺寸 / 布局**，因此不触发「真实浏览器验收」条件。

---

## 四、影响面与回归点

- 生产代码零改动：只动 1 个测试文件 + 1 个目录文档。
- 新增守护范围：`conversation/**`（59）、`hooks/`（13）、`runtime/hooks/`（13）、`runtime/tabs/**`（146）、
  `runtime/shell/{modals,session-view}`（12）、`views/{templates,workbench}`（24）。
- 回归风险：扩根后若他人新增零引用模块，测试会红 —— 这是**期望行为**（本守卫存在的意义）。
- 守卫运行时开销：332 个模块的文件读取，单文件测试耗时仍为毫秒级（基线 5ms）。

---

## 五、明确不做

- 不改守卫文件名（`shared` 名不副实）→ 归 TB-018。
- 不删 `content-kit/Sparkline.tsx` → 归 TB-019。
- 不动 `runtime/shell/sidebar/` 死子树、`views/TeamFusionSidePanel`、`conversation/extras` 死子树 → 卡 TB-015 的人工决策。
- 不把 `runtime/shell/` 根目录加入扫描根（递归会带进 `sidebar/`），除非先给守卫加「非递归」模式 —— 另立条目。
- 不部署、不 push、不 `git add -A`。
