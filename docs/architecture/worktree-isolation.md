# 会话级 Worktree 隔离（导入优先）

- **日期**: 2026-12-15
- **状态**: WT-01…09 全部已实现（导入 / 列表 / 清理 / 自动创建 / `.worktreeinclude` / 前端）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)
- **参考实现**: `cli/`（`oaw worktree` / `--worktree` / 子代理 `isolation: worktree`）

---

## 1. 目标与边界

让一个会话**绑定到独立的 git worktree 根目录**：既支持导入用户用 `oaw worktree` /
`git worktree add` 建好的已有工作树，也支持由网关**显式自动创建**（WT-05）；不改变
默认 `workspace_root` 模型，默认会话仍是普通目录。

- 默认会话仍是普通目录（`metadata.workingDirectory`），行为完全不变。
- 只有显式导入或显式启动自动创建的会话在 metadata 中带 `workspace.kind = 'worktree'`。
- 自动创建默认落在仓库旁的 `.openawork-worktrees/<repo>/<label>`（必须位于工作区白名单内
  且不嵌套进源仓库），分支默认 `openawork/worktree-<短 id>`。
- SSH 远端会话不支持 worktree（远端 git 状态与本地不同）。

---

## 2. WT-01：与 `oaw worktree` 的语义对齐表

| 能力       | `oaw` CLI                                                                                                                                                                                       | OpenAWork 网关（本次实现）                                                                                                                                                                                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 创建       | `oaw worktree create [name] [--ref]`，目录在 `<oaw home>/worktrees/<repo slug>/<label>`；无 `--ref` 时复制源工作树未提交改动，有 `--ref` 时干净检出；标准输出打印会话 cwd（通常为 worktree 根） | `POST /sessions/:id/workspace/worktree/create` 后台执行 `git worktree add -b <branch> <path> <baseRef>` + 可选未提交改动复制（无 `baseRef` 默认开启，对齐 CLI；显式 `baseRef` 默认干净检出）+ `.worktreeinclude`；返回任务 id 可轮询进度 / 取消，失败自动回滚目录与分支          |
| 会话打开   | `oaw --worktree=name` 启动时创建 / 恢复并进入 worktree；`-W / --worktree` 可由 ACP 客户端驱动                                                                                                   | `POST /sessions/:sessionId/workspace/import-worktree` 把已有 worktree 绑定到现有会话                                                                                                                                                                                             |
| 列表       | `oaw worktree list [--repo] [--type] [--json] [--all]` 读 CLI 自己的 worktree DB                                                                                                                | `GET /workspace/worktrees?repoRoot=` 直接读 `git worktree list --porcelain`，并标出当前用户已绑定的会话 id；不依赖 CLI 的 DB                                                                                                                                                     |
| 详情       | `oaw worktree show <id-or-path>`                                                                                                                                                                | 列表条目已带 `path / head / branch / detached / isMain / locked / prunable / boundSessionIds`                                                                                                                                                                                    |
| 删除       | `oaw worktree rm <id…> [-f] [--dry-run]`；另有 `gc` / `prune` 按过期时间清理                                                                                                                    | `POST /sessions/:sessionId/workspace/worktree/cleanup` 或 `POST /workspace/worktrees/remove`：拒绝脏树 / detached HEAD，执行 `git worktree remove`，**保留分支**并返回 `unmergedCommitCount`；`POST /workspace/worktrees/gc` 回收过期且无工作丢失的自动创建 worktree（保留分支） |
| 未合并保护 | CLI `gc` 保留工作不会丢失的 worktree；`rm -f` 可强制                                                                                                                                            | 不提供丢失代码的强制清理：有未提交改动或 detached HEAD 一律 409；GC 同样保留脏 / detached / 未合并 / 被会话绑定 / locked / 未过期的自动创建 worktree                                                                                                                             |
| 共享依赖   | `oaw` 创建时按配置复制 / 链接                                                                                                                                                                   | `.worktreeinclude` 解析与复制 / 共享目录链接工具（`workspace/worktree-include.ts`）已就绪，接入未来的自动创建                                                                                                                                                                    |

**结论**：网关是 **语义对齐而非复用代码**（CLI 是 Rust，网关是 TS，且 CLI 的 worktree
DB 在网关之外）；先完成低风险的「导入已有 worktree」闭环。

---

## 3. WT-02：会话工作区 metadata

`metadata` 新增可选字段（`sessionWorkspaceBindingSchema`）：

```ts
{
  workingDirectory: '/abs/path/to/worktree', // 兼容旧读取方，始终与 workspace.root 同步
  workspace: {
    root: '/abs/path/to/worktree',
    kind: 'worktree', // 'directory' | 'worktree'
    repoRoot: '/abs/path/to/main-repo',
    branch?: 'feat-x',
    baseRef?: 'origin/main',
    importedAt?: '2026-12-15T...',
  },
}
```

- 旧会话没有 `workspace` 字段：按普通目录读取，不回填写库；`workingDirectory` 语义不变。
- 读取路径会校验 `workspace.root` 与 `workingDirectory` 一致；不一致 / SSH 会话上的
  脏 `workspace` 键会被丢弃而不是信任。
- 通用 `PATCH /sessions/:id` 修改 `workingDirectory` 或 `PATCH /sessions/:id/workspace`
  时会清除 `workspace`；worktree 绑定只能由导入接口写入。

---

## 4. WT-03 / WT-04：导入 API 与生命周期

### 4.1 导入

`POST /sessions/:sessionId/workspace/import-worktree`

```json
{ "path": "/abs/path/to/worktree", "force": false, "baseRef": "origin/main" }
```

校验顺序：

1. 会话归属（非本人一律 404）；SSH 会话 409 `ssh_unsupported`；
2. 会话必须 `idle`、无 in-flight 流、无活跃 runtime thread、无 pending 权限 / 提问，
   否则 409 `session_busy`；
3. 路径必须是绝对路径、落在 `WORKSPACE_ROOT(S)` 白名单内、`realpath` 后仍是目录且
   不逃出白名单；
4. 该目录必须是 git 工作树**根**（不是子目录）；主仓库工作树（`gitDir === commonDir`）
   会被 400 `not_a_worktree` 拒绝——除非带 `oaw standalone` 标记
   （`.git/grok-worktree-source` / `.git/openawork-worktree-source`）；
5. 已有不同工作区且未传 `force: true` → 409 `workspace_immutable`；成功 warp 写入
   `workspaceWarpHistory`。

成功返回 `{ ok, workspace, workingDirectory, inspection, warped }`，其中 `inspection`
包含 `branch / head / detached / dirty / dirtyCount / standalone`。不要求 worktree 干净
（导入只绑定，不写盘）。

### 4.2 列表

`GET /workspace/worktrees?repoRoot=/abs/repo`

返回 `{ ok, repoRoot, worktrees[], truncated }`；`worktrees[]` 是
`git worktree list --porcelain` 的解析结果并附带 `boundSessionIds`。访问要求路径在
白名单内，且路径属于当前用户的工作区 allowlist，或用户已有会话绑定在该仓库 /
worktree（缓解 allowlist 只记录 worktree 路径、不记录主仓库根的问题）。

### 4.3 清理

`POST /sessions/:sessionId/workspace/worktree/cleanup`

1. 会话必须已绑定 `kind = 'worktree'` 且处于可切换状态（同导入的空闲校验）；
2. **脏工作树**（含未跟踪文件）→ 409 `worktree_dirty`，不删任何东西；
3. **detached HEAD** → 409 `worktree_detached`（没有分支可保留，拒绝丢提交）；
4. 还有别的会话绑定同一 worktree → 409 `worktree_in_use`；
5. 计算当前分支相对主仓库当前分支的未合并提交数：`branchMerged = count === 0`；
6. 执行 `git worktree remove <path>`（**不带 `--force`、不删分支**）；
7. 清空当前会话的 `workingDirectory` 与 `workspace`，写 warp 历史、失效旧根文件索引与
   允许列表缓存；
8. 返回 `{ ok, removedPath, preservedBranch, branchMerged, unmergedCommitCount }`。

`POST /workspace/worktrees/remove { path }` 提供同样的清理语义但不改会话 metadata，
且若仍有会话绑定该 worktree 会拒绝。

**删除会话**不会自动删除任何外部 worktree：外部 worktree 是用户资产，会话删除只清库
行；分支与目录原样保留。需要清理时走上述显式接口。

---

## 5. WT-05：自动创建（后台任务）

实现：`services/agent-gateway/src/session/session-worktree-create.ts` + 路由
`services/agent-gateway/src/routes/workspace-worktrees.ts`。

| 方法 | 路径                                                                | 说明                                                                                                                                                                                                                                                                                                                                                                           |
| ---- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST | `/sessions/:sessionId/workspace/worktree/create`                    | 启动后台创建任务，返回 **202** `{ ok, job }`。body：`{ repoRoot?, targetPath?, branchName?, baseRef?, force?, copyUncommitted? }`；`repoRoot` 缺省取会话 `workingDirectory`；SSH / 非 idle / 有待审批 / 已有任务进行中一律拒绝；已有工作区且未传 `force: true` 返回 409 `workspace_immutable`；`copyUncommitted` 缺省在未填 `baseRef` 时为 `true`、显式 `baseRef` 时为 `false` |
| GET  | `/sessions/:sessionId/workspace/worktree/create-jobs?limit=`        | 当前会话的创建任务列表（按创建时间倒序）                                                                                                                                                                                                                                                                                                                                       |
| GET  | `/sessions/:sessionId/workspace/worktree/create-jobs/:jobId`        | 任务详情与进度（仅供所有者）                                                                                                                                                                                                                                                                                                                                                   |
| POST | `/sessions/:sessionId/workspace/worktree/create-jobs/:jobId/cancel` | 请求取消；任务会在下一个检查点回滚并收敛为 `cancelled`                                                                                                                                                                                                                                                                                                                         |

任务状态机：`queued → creating(validating/creating/copying) → including → binding → completed`，
失败为 `failed`，取消为 `cancelled`。`job` 含 `progress 0–100`、`message`、`steps[]`、
`path`、`branch`、`baseRef`、`copyUncommitted`、`include`（`.worktreeinclude` 结果）、
`uncommittedCopy`（`trackedPatchApplied / untrackedFilesCopied / untrackedBytesCopied / skipped`）、
`workspace`（绑定后的 metadata）、`rollback`（`attempted / removedWorktree / deletedBranch / errors`）。

**未提交改动复制（对齐 `oaw worktree create` 无 `--ref` 语义）**：

- 只允许与源仓库当前 HEAD 一起使用；`copyUncommitted` 与指向其它 commit 的 `baseRef`
  同时出现会失败 `400 copy_uncommitted_requires_head`；
- 已跟踪改动：`git diff HEAD --binary` 生成补丁并在新 worktree `git apply --binary`；
- 未跟踪文件：`git ls-files --others --exclude-standard -z` 列出非 ignored 文件并逐个复制
  （保留权限位；符号链接跳过记入 `skipped`；ignored 文件交给 `.worktreeinclude` 策略）；
- 安全上限：tracked patch 32MB、未跟踪文件 1000 个 / 100MB，超限返回 413
  `copy_uncommitted_too_large`；任何复制/应用失败都回滚整个 worktree 与新建分支。

四条硬约束：

1. **路径安全**：`repoRoot` 与目标路径都过 `validateWorkspacePath` + `realpath`；对尚不
   存在的目标路径会沿父目录找到最近存在的目录做 `realpath` 再拼回剩余段（阻止「白名单
   内符号链接指向白名单外」的逃逸）；默认目标在仓库旁
   `.openawork-worktrees/<repo>/<label>`，必须位于允许的工作区根内、不能在源仓库内部、
   且原本不存在（已存在 → 409 `target_path_exists`）；
2. **分支安全**：分支名经 `git check-ref-format --branch` 校验，已存在分支 409
   `branch_exists`（不覆盖）；自动分支名 `openawork/worktree-<短随机 id>`；
3. **失败 / 取消回滚干净**：`git worktree remove --force`（失败时回退 `rm` + `prune`），
   仅删除**仍指向本次 baseCommit** 的分支（不会误删并发复用/推进的分支），并清理本次
   创建的空父目录；取消检查点在 provision 各阶段与 `.worktreeinclude` 物化条目间生效；
4. **绑定复用导入语义**：provision 成功后调用 `importSessionWorktree` 写 metadata /
   校验空闲 / 记录 warp 历史，绑定失败也会回滚已创建工作树与分支；若取消恰好发生在
   绑定写入期间，会先把会话 metadata 恢复为绑定前快照（并失效/预热文件索引与允许列表），
   再回滚目录与分支，不留下指向已删除路径的悬空绑定。

### 5.1 GC 回收（对齐 `oaw worktree gc`）

`POST /workspace/worktrees/gc`（JWT + 工作区访问校验）

```json
{ "repoRoot": "/abs/path/to/repo", "maxAgeMs": 604800000, "dryRun": false }
```

仅回收同时满足以下条件的 **自动创建** worktree：

1. 路径位于仓库旁 `.openawork-worktrees/<repo>/` 下且分支以 `openawork/worktree-` 开头
   （用户自定义目录/分支、导入 worktree、隔离竞赛 worktree 不参与）；
2. 没有被任何会话（跨用户）元数据中的 `workspace` 绑定；
3. 非 `locked` / 非 detached / 干净（含未跟踪文件视为脏）；
4. 无未合并提交（`git rev-list --count HEAD..refs/heads/<branch>` 为 0）；
5. 按 worktree 根目录与其 git 管理目录的最新 mtime 算 idle，超过 `maxAgeMs`
   （默认 7 天，服务端夹在 1 小时–90 天）才回收。

`dryRun: true` 只报告 `would_remove` 不删除。回收执行 `git worktree remove`（**保留分支**），
失败或受保护条目在 `entries[]` 返回稳定原因码（`bound_session` / `dirty` / `detached` /
`locked` / `not_expired` / `unmerged_commits:N` / `inspect_failed` / `unmerged_check_failed` /
`remove_failed`），不中断其它候选。响应含 `scanned / autoCreated / removed / kept / entries`。

前端：`WorkspaceWarpDialog` 增加「自动创建 Worktree」模式：填写 repoRoot、可选 baseRef /
分支名 / 强制切换 /「复制源工作树未提交改动」；提交后展示进度条、当前步骤与「取消创建」
按钮，完成自动刷新会话。
客户端方法在 `packages/web-client/src/session/sessions.ts`（`createWorktreeJob` /
`listWorktreeCreateJobs` / `getWorktreeCreateJob` / `cancelWorktreeCreateJob`）。

---

## 6. WT-06：`.worktreeinclude`

`services/agent-gateway/src/workspace/worktree-include.ts`（只读仓库根配置）：

- `.worktreeinclude` 普通行：要复制到新 worktree 的相对路径或简单 glob（`*` / `**` / `?`）；
- `shared:<相对路径>`：在 worktree 中创建指向源仓库目录的符号链接（Windows 为 junction）；
- 拒绝绝对路径、`..` 逃逸、`.git` 与符号链接条目；不覆盖 worktree 已存在路径；
- 上限：500 条配置、2000 个复制文件、200MiB、20000 个遍历条目。

当前由 WT-05 自动创建调用（`provisionWorktree` → `materializeWorktreeIncludes`），
支持 `AbortSignal` 在复制/链接条目之间响应取消；导入流程仍不主动改外部目录。
解析与复制 / 链接行为已有单测覆盖。

---

## 7. WT-07：安全与路径一致性

- **路径白名单**：导入 / 列表 / 清理都先过 `validateWorkspacePath`（restricted 模式走
  `WORKSPACE_ROOTS`），再 `realpath` 二次校验，符号链接逃逸被拒。
- **SSH 拒绝**：`metadata.sshConnectionId` 存在即 409 `ssh_unsupported`；不落到本地路径。
- **策略文件保护**：工作区根跟随 worktree 后，现有 `.agentignore` /
  `.openawork.permissions.json` 写保护与指纹检测照旧生效；`resolveWorkspaceRootForPath`
  对白名单外的 worktree 会向上找最近 `.git` / 策略文件作为根，而不是回退主仓库根。
- **工具 / 终端 / 索引 / 审阅跟随会话根**：
  - 文件工具一直通过 `assertSessionWorkingDirectory` 解析会话根，worktree 绑定后
    相对路径落在 worktree；
  - 本地持久终端未显式传 `cwd` 时回退到会话工作目录（此前落到网关进程 cwd）；
  - `@` 文件索引预热 / 失效按 `getSessionWorkspaceRoot` 解析，白名单外 worktree
    现在解析到 worktree 根；
  - 审阅 / Git 面板由前端传 `workspaceRoot`，即会话工作目录。
- **配额**：列表最多返回 500 条 worktree（`truncated` 标记）；`.worktreeinclude`
  有文件数 / 体积 / 遍历上限；清理只操作已注册的 linked worktree 根。

---

## 8. 验收与测试（WT-08）

- `services/agent-gateway/src/__tests__/routes/workspace-worktrees.test.ts`：
  - 主仓库工作树拒绝导入；linked worktree 导入成功并出现在列表中（含 `boundSessionIds`）；
  - SSH / 运行中会话拒绝；已有工作区未 `force` 拒绝，`force` 成功并记 `warped`；
  - 脏 worktree 拒绝清理；干净清理后目录消失、分支仍在、会话解绑；
  - 未合并分支保留并返回 `branchMerged: false / unmergedCommitCount: 1`；detached 拒绝；
  - 绑定后工具相对路径写到 worktree 而非主仓库；旧会话只有 `workingDirectory` 仍兼容；
  - 其它会话绑定同一 worktree 时清理被拒（`worktree_in_use`）；越界 / 不存在路径拒绝。
- `services/agent-gateway/src/__tests__/workspace/worktree-include.test.ts`：
  配置解析 / 逃逸拒绝 / 字面量与 glob 复制 / 共享目录链接 / 不覆盖已有文件。
- 自动创建（WT-05，8 例）+ GC（3 例），同一测试文件总计 18 例：后台创建 +
  `.worktreeinclude` 应用 + 进度步骤；分支已存在失败且保留原分支；物化失败回滚目录与分支；
  取消后回滚；已有任务进行中 / 未 `force` 拒绝；符号链接父目录逃逸拒绝且不落盘；绑定阶段
  取消还原会话 metadata 并回滚目录与分支；`copyUncommitted` 默认复制未提交改动/未跟踪文件
  且显式 `baseRef` 干净检出；GC dryRun/回收保留分支；GC 保护非自动/脏/未合并/绑定/未过期；
  GC 未认证/路径拒绝。
- web-client `workspace.test.ts` 覆盖 `gcWorktrees` 请求与响应；`session-worktree-create.test.ts`
  覆盖创建/列表/查询/取消端点。
- 前端：`WorkspaceWarpDialog` 增加「普通目录 / 导入 Worktree / 自动创建 Worktree」模式、
  进度条与取消创建、当前绑定展示、`force` 提示；会话详情页显示
  `Worktree · 分支 · 路径` 徽标；`session-metadata.test.ts` 覆盖 `workspace` 解析；
  web-client `session-worktree-create.test.ts` 覆盖创建/列表/查询/取消端点；
  `workspace-warp-dialog.test.tsx` 覆盖自动创建模式的请求体与进度完成后回调。
