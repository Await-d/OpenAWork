# TB-019 · `content-kit/Sparkline.tsx` 连根拔

> 台账条目：TB-019（P3，死代码 / 导出级守卫盲区）
> 执行日：2026-12-12 · 基线 `70d49e45`

---

## 一、问题与证据

### 1.1 事实：唯一引用者是 barrel + 自己单测

全仓搜索（`apps` / `packages` / `services`，含 `.ts/.tsx/.js/.jsx/.css/.html`）：

```
apps/web/src/pages/team/runtime/shared/content-kit/Sparkline.tsx:2,11,23,32   ← 自身定义
apps/web/src/pages/team/runtime/shared/content-kit/index.ts:37                ← barrel 再导出
apps/web/src/pages/team/runtime/shared/content-kit/content-kit.test.tsx:9,17,113,115,120 ← 自己单测
apps/web/src/pages/team/runtime/shared/team-dead-modules.test.ts:350          ← 仅注释
```

其余命中全部落在 `node_modules/.vite/deps/@antv_g6.js`、`apps/web/dist*`、`apps/desktop/node_modules` —— 均是**构建产物 / 第三方库**里的同名类（G6 图表库自带 `Sparkline` 形状），与 `content-kit` 无关，不构成引用。

结论：`pages/team/**` 内**零生产消费者**。`Sparkline` 是「活文件里的死导出」典型样本 ——
文件级守卫判 `content-kit/` 整体存活（`StatCard` / `MetricGrid` / `MiniBar` 等确有消费者），
单文件内的零引用导出它完全看不见，这正是 TB-016 记录的那类盲区。

### 1.2 同批复核已排除的误判（不得连带删除）

2026-12-09 复核结论仍然成立，本轮不重复验证，但执行时**只动 `Sparkline` 一件**：

| 模块 | 真实消费者 | 处置 |
| --- | --- | --- |
| `MetricGrid.tsx` | 12 个（metrics / overview 两个 tab） | **保留**，删它会打断两个 tab |
| `StatCard.tsx` / `MiniBar.tsx` | 11 个 / 1 个 | 保留 |

---

## 二、方案

三件一起删，缺一件都不成立（单删其一即留下悬空引用）：

1. **删文件** `runtime/shared/content-kit/Sparkline.tsx`（94 行）
2. **去再导出** `runtime/shared/content-kit/index.ts:37`
   `export { Sparkline, type SparklineProps } from './Sparkline.js';`
3. **清测试** `runtime/shared/content-kit/content-kit.test.tsx` 三处：`:17` 的 import、
   `:113-124` 的 `describe('content-kit · Sparkline', …)` 整块（2 例）、`:9` 文件头那行覆盖说明

附带同步一处**文档性**内容（同目录、同一 commit）：

4. `runtime/shared/team-dead-modules.test.ts:350` 的注释把 `Sparkline` 列为「复核后仍成立的死导出」。
   删掉后这句会指向不存在的文件，改为记录「已于 TB-019 删除」，避免留下下一个悬空指针
   （TB-018 刚处理过同类问题：文件头一句「归入台账 TB-013」在 TB-013 done 后悬空）。

**不新建任何替代实现**：`Sparkline` 无消费者，不存在「抽 hook / 复用 helper」的迁移面。

---

## 三、可验证判据

| # | 判据 | 手段 |
| --- | --- | --- |
| 1 | `grep -rn "Sparkline" apps/web/src` **零命中** | 命令，逐字看输出 |
| 2 | `content-kit.test.tsx` 全绿（原 **10** 例 → **8** 例，减的正是 Sparkline 那 2 例） | `bun run --filter @openAwork/web test` |
| 3 | `team-dead-modules.test.ts` 5 例全绿 | 同上 |
| 4 | typecheck 0 错误 | `bun run --filter @openAwork/web typecheck` |
| 5 | **反证**：先只删 `Sparkline.tsx`、保留 barrel 再导出 → typecheck 必报「找不到模块 `./Sparkline.js` 或其类型声明」 | 实测，见「五」 |

判据 5 是这次执行的**关键**：它证明「barrel 再导出行确实是唯一把文件吊住的引用」，
也即证明判据 1 的零命中不是 grep 口径的假阴性。若反证不报错，说明还有我没找到的引用者，
本轮必须中止、回写 blocked。

---

## 四、影响面与回归点

- **运行时影响：无**。零消费者 ⇒ 不进入任何打包路径的渲染分支。
- **包体影响**：`Sparkline` 本来就会被 tree-shake（无人 import），删除不改变产物大小；
  收益是**源码可读性与守卫口径的真实性**，不是性能。
- **回归点**：
  1. `content-kit/index.ts` 是 barrel，删错行会波及同 barrel 的其它 6 个组件导出
     ⇒ 只删 `:37` 一行，其余逐行不动。
  2. `content-kit.test.tsx` 的 `import` 与 `describe` 成对删除，删漏一半会得到「未使用导入」或「未定义标识符」。
  3. `team-dead-modules.test.ts` 只改注释，**不动任何断言 / 登记表**（`EXPORT_CONVERGENCE` 无此文件登记）。
- **不需要浏览器验收**：本项不涉布局 / 尺寸 / 省略号 / 主题变量解析 / 三视口，
  纯删除 + 单测 + typecheck 即可闭合（与 TB-006 的判据差异正在此处）。

---

## 五、明确不做

1. **不动** `TeamIcons.tsx` 的 38 个未接线图标、`content-kit-tokens.ts` 的 3 个死 token
   —— 属产品 / 设计侧决定，见台账「四」。
2. **不动** `MetricGrid` / `StatCard` / `MiniBar` —— 三者均有真实消费者。
3. **不推广** `EXPORT_CONVERGENCE` 到全 `content-kit/`：`CK_ACCENT_SOFT` / `CK_ACCENT_BORDER` /
   `ckToneSoftBg` 三个 token 仍等产品定性，硬套断言只会逼出白名单橡皮章。
4. **不改** `packages/**` 里任何注释（`packages/web-client/src/team/team-runtime.ts:12` 的
   失真注释仍挂「四、需要人工决策」）。
5. **不碰** TB-015 卡在 demo 决策上的侧边栏死子树。

---

## 六、执行记录（2026-12-12 实测）

| 判据 | 结论与证据 |
| --- | --- |
| 5 反证 | ✅ 只删文件、留 barrel → **恰好两条** `TS2307: Cannot find module './Sparkline.js'`，落在 `index.ts(37,48)` 与 `content-kit.test.tsx(17,27)` |
| 4 typecheck | ✅ 0 错误（基线与改后各跑一次，均 0） |
| 1 grep 零命中 | ✅ 首次还剩 1 条（守卫注释字面量），按 TB-018 惯例改成不带名字 → `GREP_EXIT=1` |
| 2 content-kit 单测 | ✅ 8 例全绿（原 10 例，减的正是那 2 例） |
| 3 守卫单测 | ✅ 5 例全绿（`team-dead-modules.test.ts`） |
| 全量测试 | ⚠️ 915/916 文件、9821 passed / 2 failed；2 条全在 `components/conversation-runtime/messages/support.test.ts`，属**他人进行中**的 `snapshot-reconciliation.ts`（`M`，+105/-13），该测试与实现本身零改动、`grep pages/team` 零命中 ⇒ 与本轮无关，与台账「四」既有失败逐字一致 |

**计划外发现**：判据表原写「8 例 → 6 例」是笔误，基线实为 **10 例**（StatCard 4 + MiniBar 2 +
EmptyState 2 + Sparkline 2），删后 8 例，已更正。**浏览器验收不做**：纯删除、零像素变化，
不属「布局 / 尺寸 / 省略号 / 主题变量解析 / 三视口」五类。

**巡检结论（未新增条目）**：同口径复核 `content-kit/` 余下 6 个组件 —— `EmptyState`（29 处引用）/
`StatCard`（11）/ `MetricGrid`（12）/ `SectionPanel`（4）/ `SegmentedToggle`（7）/ `MiniBar`（1）
**全部有真实生产消费者**，无第二个同类死角，这条线到此为止。
