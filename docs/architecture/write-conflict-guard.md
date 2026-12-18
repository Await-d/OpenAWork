# 跨会话写冲突防护（Write Conflict Guard）

- **日期**: 2026-12-15
- **状态**: 已实现（LOCK-01…06）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)
- **参考**: Orca worktree 隔离的替代方案（共享工作区下的乐观并发）

---

## 1. 解决的问题

多个会话可以同时在同一工作区改文件。此前没有跨会话写锁或内容门：会话 A 读文件 → 会话 B 写入 → 会话 A 用旧上下文 `write`，会静默覆盖 B 的改动。

本方案不做全局互斥锁（会死锁、会卡长任务），而是 **乐观并发 + 内容门**：

1. `read` 成功时记录该会话对文件的基线快照；
2. 写入前比较磁盘当前内容与基线；
3. 不一致 → 拒绝写入（工具报错 / HTTP 409），提示重新读取或显式强制覆盖；
4. 写入成功后刷新基线，同一会话连续编辑不受影响。

---

## 2. 存储

扩展 `session_file_reads`（原本只记 read 证据）：

```sql
ALTER TABLE session_file_reads ADD COLUMN mtime_ms INTEGER;
ALTER TABLE session_file_reads ADD COLUMN size_bytes INTEGER;
ALTER TABLE session_file_reads ADD COLUMN sha256 TEXT;
```

由 `db.ts` 的 `ensureColumn` 自动补列。

- 基线在 `recordFileRead` 时同步捕获（`statSync` + ≤2MB 时 `readFileSync` 算 SHA-256）。
- 超过 2MB 只记 `mtime + size`（不算 SHA-256）。
- SSH 绑定会话跳过基线（远端文件不在本地；`isSshSession` 检查 `metadata.sshConnectionId`）。
- 文件不存在 / 捕获失败 → 三列为 NULL，按「无基线」处理。
- `clearFileBaseline` 只清三列、保留 read 证据（文件删除 / 移走后避免重建被误判）。

模块：`services/agent-gateway/src/session/session-file-conflict-guard.ts`。

---

## 3. 比较规则

`assertFileWriteBaseline({ sessionId, filePath, force? })`：

1. 无 `sessionId` / `force=true` / 环境开关关闭 / SSH 会话 → 放行；
2. 无基线行或三列全 NULL → 放行（读前编辑强校验默认关闭，不制造新门槛）；
3. 当前文件不存在 → `FileWriteConflictError`（文件已删除或移走）；
4. 基线有 `sha256` 且当前也能算 `sha256` → **只比内容**（touch / format 无内容变化不误报）；
5. 否则比较 `mtimeMs` / `sizeBytes` / `sha256`。

错误：

- 类：`FileWriteConflictError`，`code = 'file_changed_since_read'`；
- 文案包含文件路径、差异摘要、「先重新读取；确认覆盖请带 force」以及环境开关提示；
- 工具层由 sandbox catch 转成 `isError: true` 的 tool result；
- HTTP 路由返回 **409** `{ code: 'file_changed_since_read', error: message }`。

逃生门：`OPENAWORK_DISABLE_WRITE_CONFLICT_GUARD=1`（仅检测本身出问题时使用）。

---

## 4. 接入点

| 入口                   | 行为                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| `write` 工具           | `executeWorkspaceWriteFile` 写前检查；`force_overwrite` 可强制覆盖；写后（含 format）刷新基线    |
| `edit` / `multi_edit`  | 读文件前检查；写后刷新基线；冲突时模型需重新 `read`（无 force 字段）                             |
| `patch`                | 按 operation：update/delete/move 源文件写前检查；add 不检查；写后刷新基线、delete/move 清源基线  |
| `ast_grep_replace`     | 仅对**显式传入的文件路径**检查/刷新基线；目录内的文件不逐个检查（已知边界）                      |
| `PUT /workspace/file`  | 写前检查，冲突 409；支持 body `force: true`；写后刷新基线                                        |
| `POST /workspace/file` | `wx` 独占创建，天然不会覆盖，无需冲突门                                                          |
| 前端文件编辑器         | 409 时 `useFileEditor` 记录 `saveConflictPath`，工具栏出现「强制覆盖」按钮，调用 `forceSaveFile` |

工具参数：`write` 的 JSON schema 与 zod 输入新增可选 `force_overwrite`；`tool-parameters/filesystem.ts` 同步描述。

---

## 5. 前端

- `WorkspaceClient.writeFile` 的第四个参数类型扩展为 `WorkspaceFileWriteOptions`（`force?: boolean`）；
- `useFileEditor.saveFile(path, { force? })`：409 时记录 `saveConflictPath`，`forceSaveFile(path)` 带 `force: true` 重试；成功清空；
- `FileEditorPanel` 在 `saveError` 旁显示「强制覆盖」按钮（仅 `saveConflictPath === activeFile.path` 时）；
- 错误文案由服务端提供，前端不重新分类。

---

## 6. 已知边界

- **SSH 远端文件**不参与（本地守卫无法可靠读远端 stat/hash）。
- **>2MB 文件**只记 `mtime + size`，同尺寸快速改写可能漏检。
- **`ast_grep_replace` 传目录**时只检查目录路径本身（不是文件，跳过）；目录内文件逐个改写不受此门约束。
- **删除 / 重命名单条或批量 workspace 路由**暂未加冲突门（`DELETE /workspace/entry`、`POST /workspace/entries/delete`、`POST /workspace/rename`）；删除前仍有权限 / 策略文件校验。
- **编辑工具（edit/multi_edit/patch）不提供 force 字段**：冲突后重新读取即可；`write` 与 `PUT /workspace/file` 有显式 force。
- 基线是每会话独立的；同一会话读后外部修改同样会触发冲突。

---

## 7. 验收

- `__tests__/session/session-file-conflict-guard.test.ts`（7 例：放行 / 跨会话拒绝 / force / 环境开关 / 无基线 / 内容相同 mtime 变化 / 删除 / 大文件 stat）
- `__tests__/tools/session-write-conflict-integration.test.ts`（3 例：write 跨会话冲突 + force / edit 冲突后重读 / 新建文件）
- `__tests__/routes/workspace-routes.test.ts` 的「PUT /workspace/file 自上次读取后被改动返回 409，force 可覆盖」
- 回归：`session-file-reads.test.ts`、`workspace-tools-write-create-parent.test.ts`、`tool-definitions*`、`useFileEditor.test.tsx`、`FileEditorPanel.test.tsx`
