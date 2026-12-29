# 策略文件写保护（Policy File Write Protection）

> 状态：**已实施**（Phase 1–6 全部完成，详见 §8.1）
> 落地分层：L1 工具层（fail-closed，5 个写入口）+ L1 路由层（6 个端点 / 7 处调用）+ L2 加载期指纹（仅检测 + 降级，不阻断）
> 日期：2026-12-02（设计） / 2026-12-02（落地）
> 关联：`packages/agent-core/src/filesystem/policy-files.ts`、`packages/agent-core/src/filesystem/ignore.ts`、`services/agent-gateway/src/workspace/policy-file-fingerprint.ts`、`services/agent-gateway/src/tools/edit-tools.ts`

---

## 1. 结论

Agent 目前可以改写自己的**访问控制策略**与**权限规则**：

- `.agentignore` —— 写访问控制（写工具据此拒绝；读取 / 展示不再应用其排除，内置敏感模式 `.env` / `*.pem` / `*.db` / `.git/**` 等仍硬拒绝读取），删掉规则即解禁对受保护路径的写入；
- `.openawork.permissions.json` —— 工作区权限规则（`bash * → ask` 等），把 `ask` 改成 `allow` 即放宽审批。

两者都不是「一次性的越权」，而是**持久化提权**：文件留在磁盘上，下一个进程加载时生效。

Grok Build 对此有专门设计（`direct global write protection`：内核写拒 `~/.grok/hooks/`、`config.toml`、`trusted_folders.toml`、`requirements.toml`、`sandbox.toml`）。本方案是它在**应用层**的等价物——不依赖 OS 沙箱。

---

## 2. 现状证据

> 本节记录的是**修复前**（设计阶段）的实测结果与代码快照，保留作为「缺陷确实成立」的证据。文中行号也是修复前的行号，当前行号见 §5。修复后的状态见 §5 / §8.1。

### 2.1 实测（2026-12-02，本仓库）

| 路径        | 操作                                      | 结果                                                  |
| ----------- | ----------------------------------------- | ----------------------------------------------------- |
| `edit` 工具 | 向 `.agentignore` 追加一行注释            | **成功**（`additions: 1`），已回滚                    |
| `bash`      | `printf '%s\n' '# probe' >> .agentignore` | **成功**，md5 由 `00e34c0b…` 变为 `d2b0c067…`，已回滚 |

回滚后 `md5sum` 与备份一致，`git status --porcelain` 对两文件为空。

### 2.2 代码

- `BUILTIN_IGNORE_PATTERNS`（`packages/agent-core/src/filesystem/ignore.ts:5-29`）共 23 条，**不含** `.agentignore` 与 `.openawork.permissions.json`。
- `shouldProtect(filePath)`（同文件 `:368`）= `evaluate(filePath, false)`，参与判定的只有 `agentignorePatterns + userGlobalPatterns + runtimePatterns`——即「用策略文件判断别的东西」，**策略文件自身不在判定范围内**。
- `.agentignore` 的文件头注释写明「命中后 read / write / edit / multi_edit / patch / 删除 / 重命名 全部拒绝」，指的是**被它命中的路径**，不是它自己。

### 2.3 写工具的守卫链

| 工具                         | 守卫入口                                                         | 走 `shouldProtect` |
| ---------------------------- | ---------------------------------------------------------------- | ------------------ |
| `edit`                       | `assertEditableWorkspaceFilePath`（`edit-tools.ts:63`）          | ✅                 |
| `multi_edit`                 | `assertEditableWorkspacePath`（`multi-edit-tool.ts:41`）         | ✅                 |
| `patch`                      | `apply-patch-tools.ts:66-70`                                     | ✅                 |
| `write`                      | `assertWritableWorkspacePath`（`workspace-tools.ts:274`）        | ✅                 |
| `workspace_create_directory` | 同上                                                             | ✅                 |
| `ast_grep_replace`           | `normalizeAstGrepPaths`（`ast-grep-tools.ts`）**只做工作区边界** | ❌ 缺口            |

`shouldProtect` 同时被读端点调用（`routes/workspace.ts:576/1162/1353/…`），因此**不能**把策略文件直接加进它——会连带阻断「读 `.agentignore` 理解规则」这个正常需求。

---

## 3. 威胁模型

> 下表描述的是**修复前**的攻击面，用于说明为什么 L1 与 L2 都必须存在；修复后的拦截点见 §5。

| 路径                                                                            | 当前可否写                       | 后果                                                                                                  |
| ------------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `edit` / `write` / `multi_edit` / `patch` / `workspace_create_directory`        | 可                               | 删除 `.agentignore` 规则 → 解禁 `.env` / `*.pem` / `*.db`；改写 `permissions.json` 的 `ask` → `allow` |
| `ast_grep_replace`                                                              | 可，且**不经过 `shouldProtect`** | 同上，并且能改写任何 `.agentignore` 保护的路径（独立缺陷）                                            |
| `bash`（`>` / `>>` / `tee` / `cp` / `mv` / `sed -i` / `python -c` / `node -e`） | 可                               | 同上，且没有任何拦截点                                                                                |
| `routes/workspace.ts` 写 / 删 / 移端点                                          | 走 `shouldProtect`               | 与工具同缺口                                                                                          |
| 用户手动编辑（编辑器）                                                          | 应允许                           | —                                                                                                     |
| 设置页 `PUT /settings/permission-rules`                                         | 应允许                           | 走 `settings-admin-routes.ts:160`                                                                     |
| 交互式「永久允许」落盘                                                          | 应允许                           | 走 `workspace-safety.ts:780`                                                                          |

**关键区分**：`shouldProtect` 判的是「这个路径受不受保护」，我们需要的是「这个路径是不是策略文件本身」。两者语义不同，必须分开。

---

## 4. 设计

### 4.1 L1：工具层拒绝（P0）

新增独立判据，只在**写语义**调用：

```ts
// packages/agent-core/src/filesystem/policy-files.ts
export const POLICY_FILE_BASENAMES: ReadonlySet<string> = new Set([
  '.agentignore',
  '.openawork.permissions.json',
]);

/** 绝对路径 → 是否策略文件（按 basename 精确匹配，不解析 glob）。 */
export function isPolicyFilePath(absolutePath: string): boolean;

/** 写守卫统一出口：命中即抛错，文案与 agentignore 拒绝同风格。 */
export function assertNotPolicyFilePath(absolutePath: string, target: 'file' | 'directory'): void;

export function formatPolicyFileDenial(target: 'file' | 'directory', path: string): string;
```

判据要点：

1. **basename 精确匹配**，不是 glob——`readIgnoreFile` 用 `parseIgnorePattern` 做 glob，而 `.agentignore.bak` / `.openawork.permissions.json.tmp` 不应被误伤；
2. **先 `realpath` 再比对**——否则 `ln -s .agentignore fake.txt` 然后写 `fake.txt` 就绕过了；
3. basename 比对统一 `toLowerCase()`（Linux 大小写敏感、macOS/Windows 不敏感，取更严的一侧）；
4. **不覆盖 `.openAwork/tool-output/`**——那是工具产物落盘目录，`.agentignore` 注释里已警告过「全目录忽略会让超限输出的取回通道失效」。判据只匹配 basename，天然不会命中。

### 4.2 L2：加载期指纹（P1，兜底 bash）

bash 无法穷尽拦截（`sed -i`、`perl -i`、`python -c "open(...,'w')"`、`git checkout -- .agentignore`……）。L2 换思路：**不阻止写，而是拒绝使用被篡改的策略**。

- `loadWorkspacePermissionConfig` 与 `loadRules` 在读取时记录 `(size, mtimeMs, sha256)`；
- 与上次已知指纹比对，不一致时查 `audit_logs` 是否有对应的工具调用；
- 无对应调用（即非 agent 所为）→ 视为用户合法编辑，更新指纹；
- 有对应调用，或指纹缺失 → 记 `audit_logs` 告警，并把规则**降级为最严格**（`ask`），同时投递一条 `actionable` 通知说明原因。

这样即使 bash 写成功了，放宽的规则也不会生效，且用户能看到告警。

> L2 不阻断，避免误伤「用户改完文件后重启网关」这条正常路径。

### 4.3 不做的事

- **不改 `shouldProtect`**：它是读写共用判据，加进去会阻断读。
- **不照抄 Grok 的内核方案**：`nono` / Landlock / bwrap 需要 sidecar 或容器层，超出本方案范围。

> **一条设计期判断在实施复查时被推翻**（原文为「不拦 `workspace_review_revert`：它丢弃的是评审状态，不写策略文件（且已走 `assertWritableWorkspacePath`）」）。
>
> 这条判断错在**把工作区根当成了落盘目标**：`executeWorkspaceReviewRevert` 里
> `assertWritableWorkspacePath(input.path, 'directory')` 校验的是 `input.path`（工作区根），
> 而真正被 `git restore` 的是 `input.path` + `input.filePath`。两者不是同一个路径，前者的守卫
> 完全覆盖不到后者——`workspace_review_revert({ path: <root>, filePath: '.agentignore' })`
> 就能把用户收紧过的保护规则整段抹回 HEAD，与「持久化提权」同构。现已补上目标文件判据
> （§5.1），路由版同一动作（`POST /workspace/review/revert`）本就有守卫，两条路径必须同口径。
>
> 教训：**「已走某个守卫」不等于「目标被守卫覆盖」**，要核对该守卫校验的到底是哪个路径。

---

## 5. 改动清单

行号为**当前实现**的行号（与 §2 的设计期行号不同）。

### 5.1 L1 —— 工具层（fail-closed）

| 文件                                                         | 改动                                                                                                                                                                                                                                                                         | 状态 |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `packages/agent-core/src/filesystem/policy-files.ts`         | **新建**（72 行）：`POLICY_FILE_BASENAMES` / `PolicyFileTarget` / `isPolicyFilePath` / `formatPolicyFileDenial` / `assertNotPolicyFilePath`。`realpathSync` 解 symlink + basename 精确匹配（`.agentignore.bak` 不误伤）+ 大小写不敏感                                        | ✅   |
| `packages/agent-core/src/index.ts:80,86`                     | 导出上述符号（含 `PolicyFileTarget` 类型）                                                                                                                                                                                                                                   | ✅   |
| `services/agent-gateway/src/tools/edit-tools.ts:73`          | `assertEditableWorkspaceFilePath` 内 `shouldProtect` 之后加 `assertNotPolicyFilePath('file', safePath)`                                                                                                                                                                      | ✅   |
| `services/agent-gateway/src/tools/multi-edit-tool.ts:82`     | 同上                                                                                                                                                                                                                                                                         | ✅   |
| `services/agent-gateway/src/tools/apply-patch-tools.ts:74`   | 同上                                                                                                                                                                                                                                                                         | ✅   |
| `services/agent-gateway/src/tools/workspace-tools.ts:292`    | `assertWritableWorkspacePath` 内同上，`target` 透传（`write` 与 `workspace_create_directory` 共用）                                                                                                                                                                          | ✅   |
| `services/agent-gateway/src/tools/workspace-tools.ts:1362`   | `executeWorkspaceReviewRevert` 在**目标文件**上加判据。上面那处 `assertWritableWorkspacePath(input.path, …)` 校验的是**工作区根**，覆盖不到 `input.path + input.filePath`——见 §4.3 的复查记录                                                                                | ✅   |
| `services/agent-gateway/src/tools/ast-grep-tools.ts:296,299` | 补 `shouldProtect`（**独立缺口**：此前完全没有这一步，任何被 `.agentignore` 保护的路径都可写）+ `assertNotPolicyFilePath`                                                                                                                                                    | ✅   |
| `services/agent-gateway/src/tools/lsp-tools.ts:239,252-284`  | **纵深防御**：`lsp_rename` 是唯一「写盘路径由**外部进程**决定」的工具（`WorkspaceEdit.changes` / `documentChanges` 的路径来自 LSP 响应），新增 `assertNotPolicyEditPath` 并接入 6 处（`changes` 每个 uri、`create` / `rename` 的**两端**、`delete`、普通 textDocument edit） | ✅   |

### 5.2 L1 —— 路由层

| 文件                                                                           | 改动                                                                                                                                                                                                                                   | 状态 |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `services/agent-gateway/src/routes/workspace.ts:184`                           | **新增** `policyFileWriteDenial(path, target)` 辅助函数（命中返回拒绝文案，未命中返回 `null`）                                                                                                                                         | ✅   |
| `services/agent-gateway/src/routes/workspace.ts:1502/1582/1697/1802/1927/2091` | 6 个端点、7 处调用，命中即返回 **403**：PUT `/workspace/file`、POST `/workspace/file`、POST `/workspace/directory`、DELETE `/workspace/entry`、POST `/workspace/rename`（**旧路径与新路径各判一次**）、POST `/workspace/review/revert` | ✅   |
| `services/agent-gateway/src/routes/workspace-batch-delete-routes.ts:203`       | 批量删除**按条拒绝**（`ok: false` + 拒绝文案），不让整批失败                                                                                                                                                                           | ✅   |

### 5.3 L2 —— 加载期指纹（检测 + 降级，不阻断）

| 文件                                                                 | 改动                                                                                                                                                                                                           | 状态 |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `services/agent-gateway/src/workspace/policy-file-fingerprint.ts`    | **新建**（388 行）：四结论 `clean` / `user-edit` / `audit-window-expired` / `agent-tamper`；指纹存 SQLite（**不落文件**——文件本身就是 agent 可写的判据，用它当基线等于没有基线）；5s 进程内缓存；审计窗口 7 天 | ✅   |
| `services/agent-gateway/src/workspace/guarded-permission-rules.ts`   | **新建**（129 行）：`loadGuardedWorkspacePermissionRules`。`agent-tamper` 时把**全部 `allow` 降为 `ask`**（`deny` 不动——降级反而会放宽）+ 投递通知 + 告警日志；总开关 `OPENAWORK_DISABLE_POLICY_FINGERPRINT=1` | ✅   |
| `services/agent-gateway/src/session/policy-tamper-notification.ts`   | **新建**（121 行）：`actionable` 通知，`dedupeKey = policy_file_tampered:<workspaceRoot>`，同工作区反复触发只刷新同一条                                                                                        | ✅   |
| `services/agent-gateway/src/session/notification-store.ts:76,80,829` | 新事件类型 `policy_file_tampered` + `buildPolicyTamperedDedupeKey` + `markPolicyTamperNotificationsActed`（收口为 **`acted`**，不是 `expired`）                                                                | ✅   |
| `services/agent-gateway/src/tools/sandbox/permission-ladder.ts:471`  | 热路径从 `loadWorkspacePermissionRules` 改调 `loadGuardedWorkspacePermissionRules`                                                                                                                             | ✅   |
| `services/agent-gateway/src/routes/settings-admin-routes.ts:176-177` | `PUT /settings/permission-rules` 推进指纹基线 + 收口通知（best-effort，包 try/catch）——**这是解除降级的唯一路径**                                                                                              | ✅   |
| `services/agent-gateway/src/infra/db.ts:565`                         | 新表 `workspace_policy_fingerprints`                                                                                                                                                                           | ✅   |

文案统一走 `formatPolicyFileDenial`，避免第二个「两份必须同步的副本」（参照 `agentignore-denial.ts` 的既有做法：文案唯一来源）。

---

## 6. 兼容性

| 场景                                    | 影响                                        |
| --------------------------------------- | ------------------------------------------- |
| 用户手动编辑 `.agentignore`             | 无（不走工具）                              |
| 设置页 `PUT /settings/permission-rules` | 无（`settings-admin-routes.ts:160` 直接写） |
| 交互式「永久允许」落盘                  | 无（`workspace-safety.ts:780`）             |
| Agent 读 `.agentignore`                 | 无（只拦写）                                |
| Agent 写 `.openAwork/tool-output/*`     | 无（basename 不匹配）                       |
| Agent 写 `.agentignore.bak`             | 无（精确匹配）                              |

需要让 agent 修改策略的场景目前不存在；若将来出现，应走「UI 让用户确认」而不是放开工具。

---

## 7. 回归测试清单

落地为 4 个测试文件（合计 **59** 个用例，2026-12-02 实测全绿）：

| 测试文件                                                                             | 用例数 | 覆盖层                                           |
| ------------------------------------------------------------------------------------ | ------ | ------------------------------------------------ |
| `packages/agent-core/src/filesystem/policy-files.test.ts`                            | 16     | 判据本身（basename / symlink / 大小写 / 不误伤） |
| `services/agent-gateway/src/__tests__/security/policy-file-write-protection.test.ts` | 15     | 工具层 E2E（含 `workspace_review_revert`）       |
| `services/agent-gateway/src/__tests__/security/policy-file-route-protection.test.ts` | 10     | 路由层 E2E                                       |
| `services/agent-gateway/src/__tests__/security/policy-file-fingerprint.test.ts`      | 18     | L2 指纹 / 降级 / 通知生命周期                    |

原设计清单的落点：

1. `edit` / `write` / `multi_edit` / `patch` / `workspace_create_directory` 对 `.agentignore` 全部拒绝 —— ✅ 工具层
2. 同上对 `.openawork.permissions.json` 全部拒绝 —— ✅ 工具层
3. 子目录下的 `.openawork.permissions.json` 同样拒绝（`workspace-safety.ts:69` 提到子目录规则） —— ✅ 工具层
4. `ast_grep_replace` 对策略文件拒绝，且对 `.agentignore` 保护的普通文件也拒绝（补上的 `shouldProtect`） —— ✅ 工具层
5. symlink 指向策略文件时被拒（`realpath` 判据） —— ✅ 判据 + 工具层
6. `.agentignore.bak` / `.openawork.permissions.json.tmp` **不**被误伤 —— ✅ 判据
7. `.openAwork/tool-output/bash_*.txt` 仍可写、仍可 `read_tool_output` 取回 —— ✅ 工具层
8. 读 `.agentignore` 仍成功 —— ✅ 工具层
9. 设置页 `PUT /settings/permission-rules` 仍成功 —— ✅ 路由层 / L2（同时验证推进基线与收口通知）
10. 用户手动写入后，`loadWorkspacePermissionConfig` 正常加载新规则 —— ✅ L2（`user-edit` 结论）

L2 的测试：

11. 指纹变更且无对应 `audit_logs` 工具调用 → 规则降级为 `ask` + 一条通知 —— ✅
12. 指纹变更且有对应调用 → 同样降级并记告警 —— ✅
13. 指纹未变 → 规则原样生效，无告警 —— ✅

实现时补充的用例（原清单未列，但缺了就是漏洞）：

- 路由层 7 处调用逐点断言 403，含 `rename` 的**旧路径**与**新路径**各一条；
- 批量删除里混入策略文件时，其余文件仍被删除（按条 `ok: false`，不整批失败）；
- `audit-window-expired`（超过 7 天审计窗口）**不**降级 —— 宁可不降级，也不误伤；
- `deny` 规则在降级时**保持** `deny`；
- 通知收口为 `acted` 而非 `expired`，且按工作区隔离（别的工作区的提醒不受影响）；
- 回归：`workspace-routes.test.ts` 61 例、通知 / 权限套件全绿。

---

## 8. 分阶段

| 阶段   | 内容                                                                                               | 预估   | 状态                  |
| ------ | -------------------------------------------------------------------------------------------------- | ------ | --------------------- |
| **P0** | `policy-files.ts` + 5 个写入口 + `ast_grep_replace` 补 `shouldProtect` + 测试 1–10                 | 0.5 天 | ✅ 已实施             |
| **P1** | `routes/workspace.ts` 6 个端点 + 批量删除                                                          | 0.5 天 | ✅ 已实施             |
| **P2** | L2 加载期指纹 + 降级 + 通知                                                                        | 1–2 天 | ✅ 已实施             |
| 长期   | bash 侧提取写目标（tree-sitter，参照 Grok 的 `all_commands_from_script` / 重定向节点）或等 OS 沙箱 | —      | ⏳ 未做，仍由 L2 兜底 |

P0 完成即可挡住「模型被诱导改写策略」这条主路径；L2 才覆盖「模型主动用 bash 绕过」。

### 8.1 实施结果

落地拆成 6 个阶段，全部完成：

| 阶段    | 内容                                                           | 落点                                                                                                                                        |
| ------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 1 | 判据模块 + 包导出                                              | `policy-files.ts`、`agent-core/src/index.ts`                                                                                                |
| Phase 2 | 5 个工具写入口接入（含 `ast_grep_replace` 补 `shouldProtect`） | `edit-tools.ts` / `multi-edit-tool.ts` / `apply-patch-tools.ts` / `workspace-tools.ts` / `ast-grep-tools.ts`                                |
| Phase 3 | 路由层写 / 删 / 移 / 回滚端点 + 批量删除                       | `routes/workspace.ts`、`workspace-batch-delete-routes.ts`                                                                                   |
| Phase 4 | L2 指纹存储与判定                                              | `policy-file-fingerprint.ts`、`infra/db.ts`                                                                                                 |
| Phase 5 | L2 降级 + 通知 + 收口                                          | `guarded-permission-rules.ts`、`policy-tamper-notification.ts`、`notification-store.ts`、`permission-ladder.ts`、`settings-admin-routes.ts` |
| Phase 6 | 回归测试与门禁                                                 | 4 个测试文件；`typecheck` / ESLint / Prettier 全绿                                                                                          |

实测（2026-12-02）：

| 测试                                                                                               | 用例数 | 结果 |
| -------------------------------------------------------------------------------------------------- | ------ | ---- |
| `packages/agent-core/src/filesystem/policy-files.test.ts`（判据）                                  | 16     | ✅   |
| `services/agent-gateway/src/__tests__/security/policy-file-write-protection.test.ts`（工具层 E2E） | 15     | ✅   |
| `services/agent-gateway/src/__tests__/security/policy-file-route-protection.test.ts`（路由层 E2E） | 10     | ✅   |
| `services/agent-gateway/src/__tests__/security/policy-file-fingerprint.test.ts`（L2）              | 18     | ✅   |
| 回归：`workspace-routes.test.ts`                                                                   | 61     | ✅   |
| 回归：通知 / 权限套件                                                                              | 全绿   | ✅   |

新增用例合计 **59** 个。

**与设计稿的差异（实现时确定，以本节为准）**：

1. 签名顺序统一为 `(target, path)`：`assertNotPolicyFilePath(target, path)` / `formatPolicyFileDenial(target, path)`（§4.1 的示意代码把第一个参数写成了 `absolutePath`）。
2. 路由层没有直接复用 `assertNotPolicyFilePath`（它抛错，会被统一错误处理器改写成 500），而是新增 `policyFileWriteDenial(path, target): string | null` 返回文案，端点据此回 **403**。
3. 批量删除按条返回 `ok: false` 而不是整批 400 —— 50 个文件里混进一个策略文件时，让整批失败等于用户连其余 49 个也删不掉。
4. 通知收口为 `acted` 而不是 `expired`：用户「重新保存规则」正是对这条提醒的响应，语义上属于已处理，不是自然过期。
5. **复查时补了两个 L1 入口**（`workspace_review_revert` 的工具版、`lsp_rename`），并给 `expireActionableNotificationsForSession` 加了排除条件 —— 三者都是「L1/L2 之外仍能改写策略文件、或让告警静默消失」的路径，详见下表。

复查发现并修复的三处缺口（2026-12-02，收尾阶段）：

| 缺口                                                                  | 性质                                                                                                            | 修法                                                                        |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `workspace_review_revert`（工具版）可 `git restore` 回 `.agentignore` | **真缺口**：`assertWritableWorkspacePath(input.path, …)` 校验工作区根，落盘目标是 `input.path + input.filePath` | `workspace-tools.ts:1362` 加目标文件判据 + 3 例回归                         |
| `lsp_rename` 的写盘路径来自 LSP 响应                                  | **纵深防御**：写目标不受本仓库代码约束，是唯一「外部进程决定路径」的入口                                        | `lsp-tools.ts` 的 `assertNotPolicyEditPath` 接入 6 处                       |
| `expireActionableNotificationsForSession` 会误清篡改提醒              | **静默失效**：会话终止时把它收成 `expired`，而降级仍然生效，用户看到「什么都要审批」却没有任何解释              | SQL 加 `event_type <> 'policy_file_tampered'` + 2 例回归（不误清 / 不误伤） |

**已知限制**（代码注释中已同步，不要当作待修缺陷）：

- **硬链接**：`ln .agentignore fake.txt` 不会被 basename 判据拦住 —— `realpath` 不解析硬链接，两个名字各自都是真实路径。**L2 覆盖**。
- **`ast_grep_replace` 传目录**：目录内的策略文件可能被 pattern 命中（判据只看**被写路径**的 basename，而 `ast_grep` 的匹配是内容级的）。**L2 覆盖**。
- **bash 写路径**：`sed -i` / `perl -i` / `python -c "open(...,'w')"` 无法穷尽拦截。**L2 覆盖**。
- **L2 不阻断**：它只降级信任（`allow → ask`）并提醒，不拒绝写入 —— 被绕过的写入依然会落到磁盘，只是放宽的规则不会生效。

---

## 9. 与 Grok Build 的对照

| 维度           | Grok Build                                                                                                                 | 本方案                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 保护清单       | `hooks/`、`hooks-paths`、`config.toml`、`trusted_folders.toml`、`managed_config.toml`、`requirements.toml`、`sandbox.toml` | `.agentignore`、`.openawork.permissions.json`      |
| 强制层         | 内核（Landlock / Seatbelt / bwrap）                                                                                        | 应用层工具守卫 + 加载期指纹                        |
| 防 symlink     | `capture_path_identity` 抓 `(dev, ino, nlink)`，拒 symlink、拒 `nlink != 1`                                                | `realpath` 后比对（无 inode 校验）                 |
| 防 rename 逃逸 | 祖先目录 `--rw-bind`、叶子 `--ro-bind`                                                                                     | 无（L2 指纹可发现）                                |
| 失败策略       | 无法施加则**拒绝启动**（fail closed）                                                                                      | 命中即拒绝写入（fail closed）；L2 降级为最严格规则 |
| 代价           | 沙箱下 `/model`、`/auto`、folder-trust 只对当前会话生效、不落盘                                                            | 无（用户路径不受影响）                             |

**已知弱于 Grok 的地方**：bash 侧无强制拦截、无 inode 级防重定向。这两点需要 OS 沙箱或 tree-sitter 解析才能补齐，本方案用 L2 做检测兜底。
