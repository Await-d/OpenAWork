# 2026-12-01 · TB-012：`runtime/shared/WorkflowEditor.tsx` 死导出清理

> 台账条目：TB-012（P2）
> 可写边界：`apps/web/src/pages/team/**` + `.agentdocs/workflow/team-*.md`

---

## 一、问题与证据

TB-012 原判据是「给 `WorkflowEditor` 补 loading / empty / error 三态 + 2 例单测」。
**该判据的前提在实测中不成立**：这个组件从来没有被任何地方渲染过。

用 import 说明符口径（TB-009 已确立的判定方式，不用「按名 grep」）扫全仓：

| 文件 | 导出 | 真实引用者 |
| --- | --- | --- |
| `runtime/shared/WorkflowEditor.tsx:68` | `WorkflowSelector` | **0** |
| `runtime/shared/WorkflowEditor.tsx:174` | `WorkflowEditor` | **0** |
| `runtime/shared/WorkflowEditor.tsx:263` | `AdapterConfigPanel` | `tabs/governance/team-runtime-settings-panel.tsx:3` |

验证命令与结果：

- `grep -rn "WorkflowEditor\|WorkflowSelector" apps/desktop apps/mobile packages services` → 无输出
- `grep -rn "shared/WorkflowEditor" apps/web/src` → 仅 2 处，**具名导入都只有 `AdapterConfigPanel`**
  （`team-runtime-settings-panel.tsx:3` 与 `team-runtime-settings-panel.test.tsx:127` 的 `vi.mock`）
- 一次性扫描脚本 `/tmp/tb-export-scan.ts`（未入库）复核：`WorkflowSelector` / `WorkflowSelectorProps` /
  `WorkflowEditorProps` 均为零引用导出

**注意一个陷阱**：`WorkflowEditor` 这个名字「看起来」有引用，实际全部来自 import **路径字符串**
`'../../shared/WorkflowEditor.js'`。这正是 TB-009 记录的「按名 grep 会两边出错」的同一坑，
所以本次判定一律走 import 说明符 + 具名绑定。

**结论**：给一个永不渲染的组件补三态，等于给死代码修 UI —— 用户看不到任何改善。
正确处置与 TB-009 的 `WorkflowPackageSelector` 一致：**删除**。删掉之后，
「加载失败只 `console.warn`、用户完全不可见」这个缺陷随代码一起消失，而不是被修好。

### 顺带查实的两件事

1. `WorkflowEditor.tsx:187-192` 的 `catch` 确实只 `console.warn`，且 `:200` 首帧就是空 textarea ——
   TB-012 描述的缺陷是真的，只是落在一个零引用组件上。
2. `WorkflowSelector.tsx` 一侧 `:79-86` 有同样的「加载失败只 `console.warn`」写法。

---

## 二、方案

单文件收敛，**不动任何 import 路径**：

1. 删除 `runtime/shared/WorkflowEditor.tsx` 中的 `WorkflowSelector` / `WorkflowSelectorProps` /
   `WorkflowEditor` / `WorkflowEditorProps`，以及只被它们使用的 `BUTTON_PRIMARY` 与
   `runWorkflowsLoadOnce`。
2. 保留 `AdapterConfigPanel`（活代码）与它依赖的 `PANEL_STYLE` / `ROLE_LAYERS`。
3. 清掉随之失效的 import：`useCallback` / `useEffect` / `useMemo` / `useState` /
   `createTeamWorkflowsClient` / `TeamWorkflow` / `TeamWorkflowWithDbId` / `useAuthStore`；
   只留 `CSSProperties`。
4. 在 `team-runtime-shared-dead-modules.test.ts` 追加一条**具名守卫**：
   `WorkflowEditor.tsx` 的导出集合必须恰为 `['AdapterConfigPanel']`。

### 为什么本轮不改文件名

文件名 `WorkflowEditor.tsx` 现在只剩 `AdapterConfigPanel`，名不副实（P3 命名债）。
改名需要同步 `team-runtime-settings-panel.test.tsx:127` 的 `vi.mock` 路径，而该文件
**当前有他人未提交改动**（`git diff --stat` = 12+/6-，是 `window.confirm` → mock helper 的
测试稳定性修复）。本任务的纪律是「只 `git add` 自己的改动」，无法部分提交同一文件，
因此改名留给 TB-013，等那笔改动落地后再做。

---

## 三、可验证判据

| 判据 | 验证方式 |
| --- | --- |
| `WorkflowEditor.tsx` 导出集合恰为 `['AdapterConfigPanel']` | 新增守卫用例（解析 `export` 语句） |
| `WorkflowSelector` / `WorkflowEditor` 在全仓零具名引用 | `grep -rn "shared/WorkflowEditor" apps/web/src` 仍只有 2 处、具名导入只有 `AdapterConfigPanel` |
| 文件净减 ≥ 200 行（307 → 约 70） | `wc -l` |
| 治理设置页仍渲染「角色适配器」面板 | `team-runtime-settings-panel.test.tsx` 既有断言全绿 |
| 无新增 `any` / `@ts-ignore` / 硬编码色值 / 标尺外间距 | 人工复核 + typecheck |
| 反证：把 `WorkflowSelector` 加回去，守卫必红 | 临时注入后跑守卫用例 |

> 本轮**不涉及**布局 / 尺寸 / 省略号 / 主题变量解析 / 三视口，
> 因此按任务说明不需要真实浏览器验收（本机也无 Chromium，见台账「四」）。

---

## 四、影响面与回归点

**影响面**：零运行时影响。删除的导出没有任何渲染入口，保留的 `AdapterConfigPanel`
其 import 路径、组件名、渲染内容全部不变。

**回归点**：

1. `runtime/tabs/governance/team-runtime-settings-panel.test.tsx` —— 它 `vi.mock` 了
   `../../shared/WorkflowEditor.js` 并断言 `adapter-config-panel` 出现；路径未变，应继续绿。
2. `runtime/shared/team-runtime-shared-dead-modules.test.ts` —— 守卫按文件级判定，
   `WorkflowEditor.tsx` 仍被 `team-runtime-settings-panel.tsx` import，仍算存活。
3. 新增守卫用例必须与「文件级」用例共存，不改变后者语义。

---

## 五、明确不做

- **不改文件名**（见二，阻塞于他人未提交改动）。
- **不做「导出级」全目录守卫**：实测 `/tmp/tb-export-scan.ts` 在 `runtime/shared/` 上
  会报 40+ 条，其中 `TeamIcons.tsx` 的 40 个图标是「待接线」而非死代码，
  `*Props` 类型导出也属正常（组件内部内联推导）。要做必须先设计白名单 + 精确解析
  具名绑定（词匹配会被 import 路径字符串骗过，见一），单独登记 TB-013。
- **不给 `AdapterConfigPanel` 补三态**：它是 `ROLE_LAYERS` 常量渲染的纯静态面板，
  没有异步数据，不存在 pending / reject 状态。
- **不动 `team-runtime-settings-panel.test.tsx`**（他人未提交改动）。
