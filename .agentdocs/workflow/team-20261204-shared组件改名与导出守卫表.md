# team-20261204 · `runtime/shared` 组件改名与导出收敛登记表

> 台账条目：**TB-013**（P3）。上一轮（2026-12-03）因 `team-runtime-settings-panel.test.tsx`
> 带他人未提交改动而无法同步 `vi.mock` 路径，本轮该文件已回到干净状态（`git status` 实测），
> 阻塞解除，开始执行。

## 一、问题与证据

### 1. 文件名与内容不符（本轮主修）

`apps/web/src/pages/team/runtime/shared/WorkflowEditor.tsx` 只剩**一个导出**
`AdapterConfigPanel`（`:32`），另外两个导出（`WorkflowSelector` / `WorkflowEditor`）
已在 TB-012 删除。文件名却仍叫 `WorkflowEditor`，而这个名字：

- 会让按名字找实现的人读到**不存在**的组件；
- 与 `team-runtime-settings-panel.tsx:3` 的 `import { AdapterConfigPanel } from '../../shared/WorkflowEditor.js'`
  形成「导入名 ≠ 文件名」的错配，读代码时要多跳一次；
- 与 TB-009 的历史坑直接相关 —— 当时 `shared/AdapterConfigPanel.tsx` 与本文件里的同名导出是
  **两份重复实现**，靠名字 grep 数出「3 处引用」，实际真正被渲染的只有本文件这份。
  文件名收敛成 `AdapterConfigPanel.tsx` 后，「同名文件 + 同名导出」的混淆点彻底消失。

证据（全仓 `grep -rn "shared/WorkflowEditor\|WorkflowEditor.js"` 只有 2 处真实 import）：
`team-runtime-settings-panel.tsx:3`、`team-runtime-settings-panel.test.tsx:127`。

### 2. 导出收敛守卫只盯一个硬编码文件

`team-runtime-shared-dead-modules.test.ts:250-255` 的断言写死了 `join(SHARED_DIR, 'WorkflowEditor.tsx')`。
改名必然让它失配，所以本轮必须动它；顺带把「单文件白名单」升级成**登记表**，
下一个收敛目标只需加一行。

### 3. 全目录推广（②）本轮仍不做，但有实测数据

用「解析 import 说明符 + 具名绑定 + barrel 再导出传递」的口径扫 `runtime/shared/**`
（排除 `*Props` 类型导出），实测**零引用导出 52 个**：

| 文件 | 死导出数 | 性质 |
| --- | --- | --- |
| `TeamIcons.tsx` | 38（共 60） | 图标库，22 个在用、38 个未接线 |
| `content-kit/content-kit-tokens.ts` | 11（共 20） | 设计 token 全集，9 个在用 |
| `content-kit/MetricGrid.tsx` | 1（`MetricGrid`） | 组件级真死：barrel 有再导出，无任何消费者 |
| `team-runtime-shared.tsx` | 2（`SURFACE_STYLE` / `CONV_TYPE_META`） | `SURFACE_STYLE` 仅被同文件 `PANEL_STYLE` 内部展开，`CONV_TYPE_META` 全死 |

`content-kit/{MiniBar,Sparkline,StatCard}` 属「只有自己的单测在跑」。
→ 这条要落地必须先回答「图标 / token 是否保留待接线」，且 `content-kit/index.ts` 是显式 barrel，
**任何跳过 barrel 传递的朴素实现都会把 `MetricGrid` 之外的三个误判成死代码**（本轮实测踩到）。
拆成新条目 TB-016，判据与数据一并登记。

## 二、方案

1. `git mv` 改名：`runtime/shared/WorkflowEditor.tsx` → `runtime/shared/AdapterConfigPanel.tsx`，
   并重写文件头注释（原注释整段在解释「文件名为何还是 WorkflowEditor」，已失效）。
2. 同步两处 import 说明符：`team-runtime-settings-panel.tsx:3`、`team-runtime-settings-panel.test.tsx:127`。
3. 守卫：`EXPORT_CONVERGENCE` 由「单文件 + 硬编码数组」改为
   `Record<相对路径, { allowed: string[]; reason: string }>` 登记表，本轮只登记改名后的
   `runtime/shared/AdapterConfigPanel.tsx → ['AdapterConfigPanel']`；
   新增两条断言：登记项文件必须存在、`reason` 非空（与 `KNOWN_ORPHANS` 同口径）。
   注释里补上「为什么不推广到全目录」的实测数据（见上表），避免下一个人重复踩 barrel 坑。

## 三、可验证判据

| 判据 | 验证方式 |
| --- | --- |
| `runtime/shared/WorkflowEditor.tsx` 不存在、`AdapterConfigPanel.tsx` 存在 | `git status --porcelain` 显示 `R`；`ls` |
| 全仓无 `shared/WorkflowEditor` / `WorkflowEditor.js` 说明符残留 | `grep -rn` 为 0 |
| `team-runtime-settings-panel.test.tsx` 仍能 mock 掉面板（说明路径解析正确） | 该测试文件 1 例全绿 |
| 导出收敛登记表生效 | 守卫 4 例全绿；**反证**：给 `AdapterConfigPanel.tsx` 加一个 `export const Foo` 必须报红 |
| 登记表双向 | **反证**：把登记路径改成不存在的文件名必须报红（存在性断言） |
| 类型与全量用例 | `typecheck` 0 错误；`bun run --filter @openAwork/web test` 全绿 |

**不需要浏览器验收**：本轮只改文件名 / 注释 / 测试断言，**零像素变化**（组件内 JSX 与样式一行未动）。

## 四、影响面与回归点

- 唯一生产消费者：`tabs/governance/team-runtime-settings-panel.tsx`（治理 tab 的 Adapter 面板）。
  回归点 = 该面板仍渲染 `data-testid="adapter-config-panel"` 的 mock 分支，以及真实组件导出名不变。
- `apps/web/harness/**`、`pages/chat-page/**`、`components/**` 一律不动。
- 守卫文件里的 `SHARED_DIR` 仍指向 `runtime/shared/`，扫描根集合不变（5 个目录），
  不会因改名冒出新的孤儿登记。

## 五、明确不做

- **不做 TB-013 ② 的全目录推广**：52 个死导出 + barrel 传递 + 「图标是否待接线」的产品判断，
  一天内做完必然只能靠大面积白名单凑绿，反而降低守卫可信度 → 拆 TB-016。
- **不改 `team-runtime-shared-dead-modules.test.ts` 的文件名**（文件名里的 `shared` 是历史包袱）：
  它被 4 篇历史方案文档按路径引用，改名会让这些记录全部指向不存在的文件，收益低于噪音。
  这条继续留在 TB-013 的余量里。
- 不动 `TeamIcons.tsx` / `content-kit-tokens.ts` 的任何导出（待 TB-016 定性）。
- 不动工作区里他人未提交的 `use-team-conversation-state*.ts` 两个文件。
