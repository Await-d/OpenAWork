# team 20261130 · shared 死代码清理 + 模块存活守卫

> 条目：**TB-009**（台账 `status=pending`，P3）
> 边界自检：本轮只改 `apps/web/src/pages/team/**` 与 `.agentdocs/workflow/team-*.md`。

---

## 一、问题与证据

`runtime/shared/` 是「跨 tab 共享组件」目录，删掉最后一个使用者时没有任何机制提醒，
已经攒了四个**零引用**模块：

| 文件 | 行数 | 证据 |
| --- | --- | --- |
| `runtime/shared/WorkflowPackageSelector.tsx` | 116 | 无任何文件 import 它。台账 TB-009 登记的「`role="button"` + `onKeyDown` 没 `preventDefault()`、空格键会连带滚页」（`:61` / `:78-80`）**从未被触发过** —— 组件从未被渲染。给死代码补 a11y 是错误处置，正解是删除 |
| `runtime/shared/AdapterConfigPanel.tsx` | 78 | **同名重复实现的陷阱**：`WorkflowEditor.tsx:263` 另有一份 `export function AdapterConfigPanel()`，`tabs/governance/team-runtime-settings-panel.tsx:3` 真正 import 的是 `WorkflowEditor.js` 那份。按组件名 grep 会数出「3 处引用、看着挺活」，实际这个文件一行都没被加载过 —— 改设置面板的人极可能改到这一份 |
| `runtime/shared/BuddyCard.tsx` | 81 | 无引用。buddy 的真实实现在别处：3D 小人 `tabs/office/OfficeThreeCanvas.tsx:269`（`create buddy (3D human figure)`），数据 `hooks/use-team-runtime-projection.ts:260` 的 `buddyProjection` |
| `runtime/shared/WorkflowTemplateEditor.tsx` | 148 | 无引用。workflow 的真实入口是上面那个 `AdapterConfigPanel`（来自 `WorkflowEditor.tsx`）；`WorkflowTemplateEditor` 从未被任何 tab 接进去 |

**为什么不能靠「按名字 grep 数命中」判死**（本轮实测踩了两个坑，都是它造成的）：

1. `AdapterConfigPanel` 的 3 处命中里有 2 处指向**另一个文件里的同名组件**；
2. `RolePromptPreviewPanel.tsx` 一开始被误判成「只有自己的 test 在用」（grep 输出被 `head -8` 截断），
   实测有 3 处真实引用：`tabs/conversation/CrossLayerConversationView.tsx:23`、
   `tabs/conversation/LayeredConversationView.tsx:22`、`views/TeamTemplatesPage.tsx:43`。

所以判据改为**解析 import 说明符**（`from '…'` / `import('…')`，按 NodeNext 口径把 `.js`
映射到 `.ts` / `.tsx`，含 `index.ts(x)` 兜底），同名不同文件天然分开。

## 二、方案

1. **删除四个零引用模块**（-423 行，零运行时代码路径受影响）。
2. **新增机器守卫** `runtime/shared/team-runtime-shared-dead-modules.test.ts`，两条用例：
   - 用例 1「不准攒死代码」：`runtime/shared/**` 下每个非测试模块必须被 `pages/team/**` 内
     **至少一个其它文件** import（测试文件也算引用者）；`orphans` 必须为空数组，红了会打印
     相对路径，直接告诉你该删哪个。
   - 用例 2「仅测试引用必须登记」：只被 `*.test.*` 引用的模块集合 === 登记表
     `TEST_ONLY_MODULES`（**当前为空**），双向比对 + 断言登记项仍存在。空表是结论不是偷懒：
     候选 `RolePromptPreviewPanel` 已证实是活代码，所以「只在测试里用」目前是不允许的状态。

## 三、可验证判据

1. `grep -rn "AdapterConfigPanel.js\|BuddyCard\|WorkflowPackageSelector\|WorkflowTemplateEditor" apps/web/src` → **0 行**（说明符级别）。
2. `bun run --filter @openAwork/web typecheck` → **0 错误**（实测 `Exited with code 0`）。
3. `bun run --filter @openAwork/web test` → 全绿（含新增 2 例）。
4. **反证（已实测）**：
   - `git checkout <BASELINE> -- …/WorkflowPackageSelector.tsx` 还原后守卫**必红**：
     `AssertionError: expected [ Array(1) ] to deeply equal []` / `+ "runtime/shared/WorkflowPackageSelector.tsx"`；删掉后复绿。
   - 用例 2 的双向断言也在本轮真实红过一次：登记表里多写了 `RolePromptPreviewPanel`
     而实测集合为空 → `expected [] to deeply equal [ Array(1) ]`，据此才查出误判。

## 四、影响面与回归点

- 删除的四个文件零 import ⇒ 不改构建产物路径、不改运行时不变量；**不涉及** CSS / 尺寸 /
  省略号 / 主题变量解析 / 三视口 ⇒ 不属于任务规范里「必须真实浏览器验收」的类别
  （本机也确实没有 Chromium，见台账「四」）。
- 回归点 1：`runtime/shared/` 新增模块若只写不接，`typecheck` 与全量测试都可能过，守卫会红 —— 设计意图。
- 回归点 2：守卫只扫 `pages/team/**` 的 import 语句；跨出该目录去引用 shared 组件
  （理论上不会发生）不在覆盖范围，注释里已写明口径。
- 回归点 3：`vi.mock('../../shared/WorkflowEditor.js')`（`team-runtime-settings-panel.test.tsx:123`）
  不受影响 —— 它 mock 的正是活的那份实现。

## 五、明确不做

- **不动** `WorkflowEditor.tsx` 的 `WorkflowEditor` 组件（疑似零引用，但同文件的
  `AdapterConfigPanel` 是活的）：它另有一个「加载失败只 `console.warn`、用户完全不可见」的三态缺陷
  （`:187-192`），登记为 **TB-012** 单独做。
- **不删** `RolePromptPreviewPanel.tsx`（981 行）：实测 3 处真实引用，是活代码。
- **不动** `runtime/shared/content-kit/**`（有 barrel 与自身测试，无死代码证据）。
- 不做任何视觉 / 间距 / 尺寸调整（TB-006 / TB-010 仍 blocked 于浏览器缺失）。
- 不 push、不部署、不动依赖与锁文件。
