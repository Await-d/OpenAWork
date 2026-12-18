# 移动端待处理交互（权限 / 提问）

- **日期**: 2026-12-15
- **状态**: 已实现（MOB-01…04；真机验收待做）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)
- **能力缺口**: 之前移动端只有 `pendingPermissions` 计数，不能批准 / 拒绝，也不能回答问题

---

## 1. 数据来源

`ChatScreen` 的 `/status` 轮询同时读取：

- `status.pendingPermissions`：完整权限请求（`requestId` / `toolName` / `reason` / `scope` / `riskLevel` / `previewAction`）
- `status.pendingQuestions`：完整提问（`requestId` / `title` / `questions[]` / 选项 / `multiple`）

两者都进入本地 state；`pendingPermissionCount` 只用于挂件 / 忙态，不再作为唯一UI 数据源。

---

## 2. 权限审批

卡片动作：

| 按钮       | 请求                                 |
| ---------- | ------------------------------------ |
| 拒绝       | `{ decision: 'reject', requestId }`  |
| 允许一次   | `{ decision: 'once', requestId }`    |
| 本会话允许 | `{ decision: 'session', requestId }` |

**移动端刻意不提供「永久允许」**：它需要权限作用域提取（`always` 候选 → 三档规则）与跨端规则同步；移动端先做会在手机上造出一条与桌面端分叉的持久规则。需要永久授权时回桌面端。

提交走 `createPermissionsClient(gatewayUrl).reply(...)`；成功后从本地列表移除，网关 `/status` 轮询再对齐。失败保留卡片并 `Alert` 展示服务端文案（409 = 已被另一端正处理 / 会话状态不允许，404 = 会话或请求已不存在）。

---

## 3. 提问回答

- 每个请求渲染 `questions[]`，每题各自选择 / 输入。
- 多选（`multiple`）可切换多个选项；单选只能一个。
- 没有选项的题目渲染 `TextInput`（自由文本）。
- 提交 payload：`{ requestId, status: 'answered', answers: string[][] }`，**每题一个数组**，顺序与 `questions[]` 一致。
- `跳过` → `{ requestId, status: 'dismissed' }`。
- 服务端返回 `dialogueMode` 时同步更新本地模式（澄清确认后自动切编程模式）。
- 所有题都有非空答案才允许提交；提交中按钮显示「提交中…」并禁用。

---

## 4. 忙态与队列

审批 / 提问都属于 `paused`：

- `resolveMobileSessionBusyState({ isStreaming, pendingPermissionCount, pendingQuestionCount })`
- `isMobileSessionRuntimeActive` 同样计入 `pendingQuestionCount`，保证等回答期间 `/status` 仍按 1.8s 活跃档轮询。
- `useComposerQueue` 的 `pendingQuestionCount` 参与 flush 门槛：等回答时不会硬发排队消息（硬发必被网关 `SESSION_PENDING_INTERACTION` 拒绝）。

---

## 5. 组件

`apps/mobile/src/components/MobilePendingInteractions.tsx`：

- 权限卡：风险徽标（高 / 中 / 低）、原因、作用域、三个动作按钮。
- 提问卡：标题、跳过、每题选项 / 自由文本、提交。
- `busyRequestId` 只禁用**当前**请求的按钮；不同请求仍可独立操作。
- 无待处理项时返回 `null`，不占空间。

位置：输入框上方、`ChatPromptTemplateBar` 之后。

---

## 6. 已知边界

- 没有 `/notification-events` 长连接：审批 / 提问靠 1.8s 活跃档 `/status` 轮询发现；对端处理后最多滞后一拍。
- 不做权限作用域三档选择（仅 once / session / reject）。
- 不做附件类回答（提问是文本选项）。
- 真机验收（iOS / Android 键盘遮挡、超长 scope 换行、提交后滚动位置）尚未执行。

---

## 7. 验收

- `apps/mobile/src/screens/chat-screen/composer-queue.test.ts`：`pendingQuestionCount` 判 `paused`
- `apps/mobile/src/screens/chat-screen/mobile-status-activity.test.ts`：待回答时保持活跃轮询
- `apps/mobile` 全量：24 文件 / 434 例
- `apps/mobile` typecheck、ESLint、Prettier 通过
