# 行级审查评论（Review Comments）

- **日期**: 2026-12-15
- **状态**: 已实现（REV-01…REV-08）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)
- **参考**: Orca「Annotate AI Diff」（行级批注 + 批量发回 agent）

---

## 1. 解决什么问题

现有审查面板只有「文件级接受 / 拒绝 + 块级回滚」：用户看出一行有问题时，只能自己改，或者退出面板重新描述一遍。本能力补上「在 diff 行上留评论 → 合成一条消息发回会话」的闭环，让审查意见成为一次有上下文的 agent 修订请求。

范围刻意收窄：

- 只支持 **unified** diff 布局；split 布局一行同时承载旧侧/新侧，没有唯一的「这一行是哪一侧」。
- 评论是**会话内**的协作数据，不进入模型上下文，直到用户点「发送到会话」。
- 发送走 **composer queue**（`POST /sessions/:id/composer-queue`），不直接调流式接口：会话忙时排队、空闲时网关自动起一轮，跨端行为一致。

---

## 2. 数据模型

表 `session_review_comments`（`services/agent-gateway/src/infra/db.ts`）：

| 列                            | 说明                                                      |
| ----------------------------- | --------------------------------------------------------- |
| `id`                          | UUID 主键                                                 |
| `session_id` / `user_id`      | 会话与所有者；`ON DELETE CASCADE`                         |
| `request_id`                  | 该评论锚定的 diff 记录（`session_file_diffs.request_id`） |
| `file_path`                   | 工作区相对路径                                            |
| `side`                        | `old` / `new`；删除行记旧侧，新增与上下文行记新侧         |
| `line_start` / `line_end`     | 最近一次匹配到的行号（**不是**唯一依据）                  |
| `anchor_hash`                 | 行内容指纹：`side + 行文本`（FNV-1a 64 位，16 hex）       |
| `anchor_text`                 | 原始行文本（用于重锚定与发送时给 agent 看）               |
| `body`                        | 评论正文（≤4000 字符）                                    |
| `status`                      | `open` / `resolved`                                       |
| `anchor_status`               | `ok` / `stale`                                            |
| `author_user_id`              | 作者；`ON DELETE CASCADE`                                 |
| `created_at` / `updated_at`   | SQLite UTC 文本                                           |
| `resolved_at` / `resolved_by` | 解决时间与操作者                                          |
| `sent_at`                     | 最近一次批量发送时间                                      |

索引：

- `(session_id, user_id, file_path, status)`
- `(session_id, user_id, created_at DESC)`

**删除路径**：`session-delete-recovery-statements.ts` 必须包含该表；漏掉就是「会话删了、评论还挂在库里」。

---

## 3. 锚定与漂移

`anchor_hash` **只包含 side + 行文本，不包含行号**。行号会随 diff 漂移；把行号算进指纹会让「同一行内容上移两行」被误判成 stale。

重新锚定的顺序（前端纯函数 `reanchorReviewComments`）：

1. 原行号位置的内容仍匹配 → 保持（仅限原行号仍在当前文本范围内；行号越界时**不得**把行号夹到末行后比对）；
2. 在 ±80 行内找同一内容 → 更新 `line_start/line_end`；
3. 整文件查找 → 更新；
4. 找不到 → `anchor_status = 'stale'`。

命中后区间长度（至少 1 行）保持不变：原行号在范围内时整体按 `delta` 平移并夹到 `[1, lines.length]`；原行号越界时 `delta` 是相对被夹紧的末行算出的、平移会落错位置，因此直接以命中行为新起点；夹紧后若起点/终点倒挂（例如区间评论位于文件尾被截断）则保持 `line_start ≤ line_end`，弹窗与发送文案的区间展示不会失效。批量发送前通过 `reanchorReviewCommentsAcrossFiles` 按每条评论所属文件的当前 diff 内容统一重算（缺该文件内容时保守 `stale`）。

`stale` 不是删除：列表与发送消息里仍保留，并标注「原行已变化」，让 agent 按当前内容判断。**禁止**把找不到的评论硬挂在原行号上——用户会以为这一行被评论过，而实际内容已经换成了别的代码。

---

## 4. API

网关路由：`services/agent-gateway/src/routes/session-review-comments.ts`（挂在 `sessionsRoutes` 内）。

| 方法   | 路径                                                            | 说明                               |
| ------ | --------------------------------------------------------------- | ---------------------------------- |
| GET    | `/sessions/:sessionId/review-comments?filePath=&status=&limit=` | 列表；按文件/行号排序              |
| POST   | `/sessions/:sessionId/review-comments`                          | 创建；201                          |
| PATCH  | `/sessions/:sessionId/review-comments/:commentId`               | 改正文 / resolve / reopen / 重锚定 |
| DELETE | `/sessions/:sessionId/review-comments/:commentId`               | 删除                               |
| POST   | `/sessions/:sessionId/review-comments/mark-sent`                | 批量标记已发送，返回实际更新数     |

硬约束：

- 未拥有会话一律 **404**（不是 403），避免会话 id 可探测；
- 评论按 `(session_id, user_id)` 隔离，跨用户不可见、不可改、不可删；
- 行范围 `line_start ≥ 1` 且 `line_end ≥ line_start`；正文、路径、锚点文本都有长度上限；
- `mark-sent` 只标记指定 id，不隐式 resolve。

---

## 5. 前端

| 模块                                      | 职责                                                |
| ----------------------------------------- | --------------------------------------------------- |
| `web-client/session/review-comments.ts`   | 请求、错误归一、响应逐字段校验（不做无校验强转）    |
| `panels/use-review-comments.ts`           | 列表拉取、增删改本地回写、markSent                  |
| `panels/review-comment-anchor.ts`         | 指纹、计数、目标行筛选、漂移重锚定                  |
| `panels/review-comment-message.ts`        | 未解决评论合成一条消息                              |
| `panels/review-comment-send.ts`           | 先 enqueue、后 markSent                             |
| `panels/ReviewPanelCommentDialog.tsx`     | 某一行/区间的评论弹窗（`ModalShell`）               |
| `panels/ReviewPanelCommentList.tsx`       | 当前文件的评论列表 + 「发送到会话」                 |
| `shared-ui/tools/diff/diff-row-cells.tsx` | 行尾评论按钮（`UnifiedCodeDiff` 的 `lineComments`） |

行为：

- 行尾按钮默认隐形，行 hover / 聚焦 / 已有评论时出现；已有评论显示数量。
- 点击按钮打开弹窗，可新增评论、解决/重新打开、删除同一行上的评论。
- 「发送到会话」只发送 `status = 'open'` 的评论；`stale` 也发送但标注「原行已变化」。
- 发送成功后标记 `sent_at`，**不自动 resolve**：发送是「agent 收到了」，resolve 是「问题解决了」，两者不能合并。

---

## 6. 发送顺序（不可交换）

`sendReviewComments` 固定：

1. 合成消息（`buildReviewCommentMessage`）；
2. `composerQueue.enqueue`；
3. `markSent`。

反过来的话，enqueue 失败会让评论被标成已发送，用户以为意见已送达而 agent 什么也没收到。任一步失败，评论保持 `sentAt = null`，可重试。

`itemId` 用 `createRandomUuid()`（浏览器安全上下文无关），兼作入队幂等键；附件为空、`requiresAttachmentRebind = false`。

---

## 7. 已知边界

- split 布局不提供行评论（解析结果没有「唯一侧」）；需要时先切回 unified。
- 重锚定在前端按当前 `merged.before/after` 计算，**不回写**服务端行号；每次打开/刷新都会重新算，结果确定。
- 评论只在当前文件的列表里展示；跨文件总览是后续项。
- 没有评论的 TTL：按会话删除；暂不做全局清理。
- 指纹是 FNV-1a，不是密码学哈希；它只做内容匹配，不承担安全职责。

---

## 8. 验收

- 网关：`__tests__/session/session-review-comment-store.test.ts`（10 例）、`session-review-comments-routes.test.ts`（10 例）
- web-client：`session/review-comments.test.ts`（10 例）
- hook：`use-review-comments.test.tsx`（8 例）
- 前端纯函数/组件：`review-comment-anchor.test.ts`、`review-comment-message.test.ts`、`review-comment-send.test.ts`、`ReviewPanelCommentDialog.test.tsx`、`ReviewPanelCommentList.test.tsx`
- shared-ui：`tools/unified-code-diff-line-comments.test.tsx`（6 例）
- 回归：`apps/web/src/pages/chat-page/panels` 50 文件 / 575 例、shared-ui diff 4 文件 / 40 例、gateway 定向 20 例
