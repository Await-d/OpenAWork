# 远程 Host 选择器（HOST）

- **日期**: 2026-12-15
- **状态**: 已实现（HOST-01…05）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)

---

## 1. 目标与边界

把「整台网关指向一个远端 URL」扩展为统一的 host 视图：**本机 + SSH 连接 + 可选远端网关配置**，
并允许空闲会话在本地与 SSH host 之间切换。**不做 per-task VM / 云 worker**，也不新建 host 表。

- SSH 复用现有 `ssh_connections` / `ssh_session_bindings` 与 `metadata.sshConnectionId` 模型；
  工具远程执行仍走 `ssh-remote-execution.ts` 的既有策略与白名单。
- 本地 host 是隐含的当前网关进程（`id = 'local'`）。
- `remote-gateway` 只是客户端网关配置的**只读投影**（桌面端整台网关指向远端 URL），
  不允许按会话绑定——切换它等同于在登录页 / 设置页切换网关地址。
- 移动端只做只读展示（聊天页标题旁显示 `本机` / `SSH`），不做切换。

---

## 2. HOST-01：HostSummary DTO 与 `GET /hosts`

```ts
interface HostSummary {
  id: 'local' | `ssh:${connectionId}` | `remote-gateway:${url}`;
  kind: 'local' | 'ssh' | 'remote-gateway';
  label: string;
  status: 'online' | 'offline' | 'connecting' | 'error' | 'configured';
  workspaceRoots: string[];
  lastSeenAt: number | null;
  capabilities: string[];
  sshConnectionId?: string; // 仅 ssh
  gatewayUrl?: string; // 仅 remote-gateway
}
```

`GET /hosts?remoteGatewayUrl=<url>`（均需登录）聚合：

| kind             | 来源                                                                                       | status 映射                                                                   | workspaceRoots                                 |
| ---------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------- |
| `local`          | 当前网关进程                                                                               | 恒 `online`                                                                   | 当前用户所有本地会话的 `workingDirectory` 去重 |
| `ssh`            | 当前用户的 `ssh_connections`                                                               | `connected→online` / `connecting→connecting` / `error→error` / 其余 `offline` | 绑定该连接的会话 `workingDirectory` 去重       |
| `remote-gateway` | query `remoteGatewayUrl` 或环境变量 `OPENAWORK_REMOTE_GATEWAY_URL`（http/https，去尾斜杠） | `configured`（不主动探活，避免 SSRF）                                         | `[]`                                           |

**能力列表（`capabilities[]`）**：

- 本地 / remote-gateway：`files.read` / `files.write` / `files.edit` / `files.patch` /
  `files.ast_grep` / `files.create_directory` / `terminal.pty` / `git` / `review` /
  `worktree` / `run_code` / `lsp` / `codegraph` / `look_at` / `browser`。
- SSH：仅 `files.read` / `files.write` / `files.edit` / `terminal.pty`——与
  `SSH_REMOTE_EXECUTABLE_TOOLS` 对齐；不在列表里的工具在工具层由
  `SSH_REMOTE_BLOCKED_TOOLS` 明确拒绝，**不会静默落到本地执行**。

---

## 3. HOST-02：会话绑定 / 切换 API

`POST /sessions/:sessionId/host`

```json
{ "hostId": "ssh:<connectionId>", "workingDirectory": "/srv/app" }
```

规则：

1. 会话必须归属当前用户（否则 404）；
2. 必须 `state_status = 'idle'`、无 in-flight 流、无活跃 runtime thread、无 pending
   权限 / 提问，否则 409 `session_busy` 并说明「请先停止或处理待办」；
3. `hostId = 'local'`：`workingDirectory` 可选（省略时本地会话保持原目录、SSH 会话清空；
   传 `null` / 空串清空；传路径走 `validateWorkspacePath` 白名单）；离开 SSH 时解绑旧连接；
4. `hostId = ssh:<connectionId>`（也兼容裸连接 id）：连接必须属于当前用户（否则 404
   `host_not_found`）；必须提供远端绝对路径（未提供时仅允许沿用同一连接已有目录），
   否则 400 `working_directory_required` / `working_directory_invalid`；写入
   `sshConnectionId` 并调用 `SshService.bindSession` 落绑定 / 内存 registry；
5. `hostId = remote-gateway:*`：409 `remote_gateway_not_bindable`，提示在设置 / 登录页切换网关；
6. 目标与当前 host / 路径完全一致 → `changed: false`，不写库；
7. 实际切换写入 `metadata.hostBindingHistory`（最近 50 条）与 `metadata.workspaceWarpHistory`
   （路径变化时），并清除旧 `metadata.workspace`（worktree 绑定失效）；
8. 切换后失效用户工作区 allowlist、旧本地 / SSH 文件索引，并预热目标本地目录索引。

---

## 4. HOST-03：前端 host picker + 能力置灰

- `packages/web-client` 新增 `createHostsClient`：`list(token, { remoteGatewayUrl? })` 与
  `bindSession(token, sessionId, { hostId, workingDirectory? })`。
- 会话详情页新增「切换 Host」按钮与 `SessionHostDialog`：
  - 列出本机 / SSH / remote-gateway 卡片，显示状态点、当前标识、工作区路径；
  - 能力 chips 按 15 项统一能力集渲染：当前 host 不支持的项**置灰 + 删除线 + title 说明**
    「调用时会被明确拒绝，不会回退到本机」；
  - SSH 未在线时给出提示（切换后需先连接 SSH 才能执行远端工具）；
  - `remote-gateway` 卡片可见但禁用并说明「整客户端配置」；
  - SSH 目标要求输入远端工作目录，本地目标留空表示解绑；
  - 失败展示服务端文案（busy / host 不存在 / 路径非法等）。
- 会话顶栏 `WorkspaceBindingChip` 增加 `hostLabel`（`本机` 或 `SSH · 连接名`），
  tooltip 同时写 Host 与工作区路径，明示当前执行位置。
- 会话创建阶段沿用既有工作区选择器（本地目录 / SSH 远端目录 / 新建 SSH 连接），
  其选择结果即写入会话 host 绑定；会话设置阶段使用新的 `SessionHostDialog`。

---

## 5. HOST-04：桌面端 / 移动端复用

- 桌面端 remote 配置通过 `GET /hosts?remoteGatewayUrl=` 投影为 `remote-gateway` 条目
  （同一 DTO）；桌面端复用 Web 的会话详情面板与 `SessionHostDialog`。
- 移动端聊天页只读展示当前 host：解析 `metadata_json.sshConnectionId`，
  在 `ChatHeader` 标题旁显示 `本机` / `SSH` 徽标（`utils/session-host.ts`），不提供切换入口。

---

## 6. HOST-05：测试

- `services/agent-gateway/src/__tests__/routes/hosts.test.ts`（5 例）：
  - `GET /hosts` 聚合本机 / SSH / remote-gateway，workspaceRoots 与 capabilities 差异正确；
  - 未认证 401；
  - 空闲会话本地 ↔ SSH 切换，写入绑定与审计历史，SSH target 解析正确；
  - 运行中 / 待审批会话 409 `session_busy`；
  - remote-gateway 不可绑定、未知 host、缺 / 非法远端目录、非归属会话拒绝。
- `packages/web-client/src/infra/hosts.test.ts`（6 例）：列表查询 / 归一化 / 错误归一 /
  绑定请求体 / 409 文案 / 网络异常折叠。
- `apps/web/src/pages/sessions-page/views/session-host-dialog.test.tsx`（1 例）：列出 host、
  能力置灰、切换到 SSH 并提交正确请求。
- `apps/web/src/components/chat/session/ChatTopBar.test.tsx`：顶栏 host 标识与 tooltip。
- `apps/mobile/src/utils/session-host.test.ts`（2 例）：只读 host 徽标解析与脏数据回退。
- 既有 SSH 策略回归：`__tests__/tools/ssh-remote-tool-policy.test.ts`（blocked 工具明确拒绝）。
