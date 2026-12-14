# Grok Build 借鉴盘点（2026-12-02 重新核对）

> 参考库：`temp/grok-build`（xAI 终端 AI 编程 Agent，Rust，89 个 crate，`SOURCE_REV 559751fdcec02d413e4c57c8832ab275e4f44980`）——**只读**，禁止编辑。
> 状态：**A 档前三条已落地**（journal 模式 / 文件锁 / hooks），B/C 档未开工。
> 2026-12-02 更新：两个并行代理被网关重启中断，剩余工作由主会话接手完成（详见 §6）。
> 前情：本任务最初的一版 A/B/C/D 四档评估**只在对话里给过、未落盘**，本文是 2026-12-02 基于当前代码库的重新核对结果。

---

## 1. 已完成（Grok → OpenAWork 真正落地的）

| Grok 能力 | Grok 落点 | OpenAWork 落点 | 状态 |
| --- | --- | --- | --- |
| `direct global write protection`（内核写拒策略文件） | 内核层（Landlock / Seatbelt / bwrap） | `packages/agent-core/src/filesystem/policy-files.ts` + L1 工具/路由守卫 + L2 加载期指纹 | ✅ 已完成（59 例） |
| `xai-sqlite-journal`（按文件系统选 journal 模式） | `crates/codegen/xai-sqlite-journal/src/lib.rs` | `packages/platform-adapter/src/sqlite-journal.ts` + `services/agent-gateway/src/infra/sqlite-journal.ts`（接线三处硬编码 WAL） | ✅ 已完成（45 例） |
| `xai-grok-file-lock`（有界 advisory 跨进程锁） | `crates/codegen/xai-grok-file-lock` | `services/agent-gateway/src/infra/file-lock.ts`（数据目录锁，启动第一步骤） | ✅ 已完成（含在 45 例内） |
| `xai-grok-hooks`（用户可配 hook） | `crates/codegen/xai-grok-hooks/`（13 模块） | `services/agent-gateway/src/hooks/`（10 模块，六个事件全部已接线）+ `routes/hooks.ts` + 设置页信任面板 | ✅ 已完成（82 例网关 + 8 例 web） |

设计文档：`docs/security/policy-file-write-protection.md`。实施记录：`.agentdocs/workflow/done/261202-策略文件写保护.md`。

### hooks 的实际交付边界

| 事件 | 状态 | 接入点 |
| --- | --- | --- |
| `PreToolUse` | ✅ 已接线 | `tool-sandbox.ts` 的权限阶梯 allow 之后，`exit 2` = 拒绝 |
| `PostToolUse` | ✅ 已接线 | `ToolSandbox.execute` 返回值上，失败原因追加进 `result.output` |
| `UserPromptSubmit` | ✅ 已接线 | `stream.ts` 的 `!continueFromHistory` 块内（唤醒不算用户提交） |
| `SessionStart` | ✅ 已接线 | `sessions.ts` 的 `POST /sessions`，INSERT 之后 |
| `Stop` | ✅ 已接线 | `stream.ts` 回合收尾，`clearReservation()` 之后 |
| `SubagentStop` | ✅ 已接线 | `task-job-delivery.ts`，受 `injected.created` 保护（重复投递不算新结算） |

**工具事件与会话事件的分工**：`PreToolUse` 能**阻断**（策略门），`PostToolUse` 把失败**写回结果**（验证门）；四个会话事件**一律只记录**、全部 fire-and-forget——它们挂在用户请求的关键路径上（起轮前 / 建会话返回前 / 回合收尾 / 子代理投递），await 一条卡住的脚本会让用户按了 Enter 没反应。需要阻断的验证只能用 `PostToolUse`。

**接线时的硬约束**（已由两个源码扫描守卫钉住）：

`__tests__/hooks/tool-hook-wiring.test.ts`：

- `PreToolUse` **必须**在权限阶梯判 allow 之后——hooks 只能追加拒绝，永远不能变成授权（hooks 文件是仓库内容，随 clone 而来）。
- `PostToolUse` **不得**改写 `result.isError`——文件确实写成功了，标成错误会让模型重试写入。
- `run_code` 的 `scriptConsumedOutput` 必须跳过 `PostToolUse`——往子结果里追加文字会让脚本的 `JSON.parse` 失败。

`__tests__/hooks/lifecycle-hook-wiring.test.ts`：

- `Stop` **必须**在 `clearReservation()` 之后——in-flight 注册表还在时派发，hooks 里的脚本会与待发队列的 drain 打架（现场是「回合结束后队列不自动续跑」）。终态必须由 `catch` 记录（`finally` 读不到 catch 的局部变量）。
- `UserPromptSubmit` **必须**与插件事件同一判据（`!continueFromHistory`）——唤醒不是用户提交。
- `SessionStart` **必须**在 `INSERT INTO sessions` 之后——派发出去的一定对应真实存在的会话。
- `SubagentStop` **必须**受 `injected.created` 保护——重复投递是恢复路径，不是新的结算，拿它触发用户的外部同步脚本会让同一次完成被上报两次。终态用 `effectiveState`（降级后的），不是 `input.state`。

**与 Grok 的差异**：Grok 支持 TOML；本项目**只支持 JSON**（禁止新增依赖，手写半吊子 TOML 解析器更危险）。`${VAR}` 展开、Cursor 兼容层、项目级默认不信任三条已对齐。

### 信任工作区：从「只有全开/全关」到逐工作区可控

`hooks/trust.ts` 的「项目级默认不信任」如果只有服务端判定、没有 UI 入口，实机上就只有两个状态：全不生效，或者打开 `OPENAWORK_TRUST_PROJECT_HOOKS=1` 全开——**而后者恰好是最危险的那一档**。安全开关没有关闭方式时，用户只会绕过它。

补齐的四段：

| 层 | 落点 | 关键约束 |
| --- | --- | --- |
| 服务端能力 | `hooks/trust.ts` 的 `untrustWorkspaceForHooks` | 幂等；本来没信任时**不重写文件**（不能因为「撤销」凭空创建信任文件）；trust/untrust 都调 `notifyHooksTrustChanged` |
| HTTP | `routes/hooks.ts`：`GET /hooks`（发现结果）、`GET/POST/DELETE /hooks/trust` | 信任时 `statSync` 校验**存在且是目录**（打错字必须 400，不能静默成功）；撤销**不校验存在性**（目录已删也要能撤销）；写盘失败用 409 区分「服务器存不下」与「你填错了」 |
| 客户端 | `packages/web-client/src/infra/hooks.ts` 的 `createHooksClient` | 与 `/plugins/*` 同一 baseUrl 约定（Docker 下 nginx 剥 `/api` 前缀） |
| UI | `apps/web/src/pages/settings/security/hooks-trust-section.tsx`（挂在「设置 → 安全与权限」） | 已信任 / 可信任两个列表**互斥**（同一路径不能两边都出现）；撤销走 `confirmAction` 二次确认；**逃生门打开时必须显式告警**——否则「撤销了还在跑」无法解释 |

候选工作区来自 `GET /workspace/root` 而不是让用户手输绝对路径：手输打错一个字就信任了一个不存在的目录，而用户大概率根本不知道工作区根的真实绝对路径。

**三个 `GET /hooks` 响应字段的语义不可混用**：`warnings` = 配置写错了（要改 JSON）、`untrustedFiles` = 配置没错但没授权（要点信任）、`bypassed` = 逃生门已打开（信任列表不生效）。前两者合成一条文案会让用户去翻一个完全正确的 JSON。

验收：`__tests__/hooks/trust.test.ts`（29 例，含 fail-closed / 幂等 / 逃生门真值判定 / 变更通知）、`__tests__/routes/hooks-routes.test.ts`（12 例，含 400 边界 / 目录已删仍可撤销 / warnings 与 untrustedFiles 分离 / 信任后立刻生效）、`hooks-trust-section.test.tsx`（8 例，含列表互斥 / 撤销需确认 / 取消不发请求 / 逃生门告警 / 候选加载失败不影响撤销）。

> 注：插件界面挂件（`openawork.ui.overlays`）来自 **DSH / dsh-pet**，不是 Grok Build，不计入本盘点。

---

## 2. A 档：真实缺陷 / 该补

### 2.1 `xai-sqlite-journal` —— 网络盘上 WAL 会损坏 ✅ 已修复

**Grok 的做法**（`crates/codegen/xai-sqlite-journal/src/lib.rs`，单文件）：

- `JournalMode::for_db_path(db_path)` → 按 `is_network_fs(parent_dir)`（`statfs`）选模式。
- 两档：`Wal`（本地盘）/ `Truncate`（网络盘——rollback journal **truncate 而非 unlink**，省掉每次提交的 create/unlink 命名空间往返与 NFS `.nfsXXXX` silly-rename 垃圾）。
- `effective_db_path()`：网络盘上**每主机各开一个 DB 文件**，避免两台主机共享一个 WAL。
- `apply_with_retry`，并对「Truncate 模式下读 legacy WAL 库」做特殊处理。

**OpenAWork 修复前**：三处**硬编码 WAL**，无文件系统检测。

```
packages/agent-core/src/session/sqlite-session-store.ts:12   this.db.pragma('journal_mode = WAL')
services/agent-gateway/src/infra/db.ts:101                   database.exec('PRAGMA journal_mode=WAL')
services/agent-gateway/src/codegraph/store.ts:157            this.database.exec('PRAGMA journal_mode=WAL')
```

**修复落点**（2026-12-02）：判定下沉到 `packages/platform-adapter/src/sqlite-journal.ts`（双方已依赖的零运行时依赖包，零 lockfile 变动）；网关侧 `infra/sqlite-journal.ts` 只做「把模式落到句柄 + 打一行决策日志 + 旧库不会被自动接管的告警」。三处接入点：`infra/db.ts` 的 `createDatabase`、`codegraph/store.ts` 的构造、`agent-core` 的 session store。

**四条不变量**：① **本地盘的库文件名必须保持 `openAwork.db`**（加后缀等于「升级后数据全没了」）；② 只有网络盘才加 `.<host>` 后缀，且幂等；③ `statfs` 探不到（非 Linux / 抛错 / 目录不存在）一律回落 `wal`（不能给 macOS/Windows 全体用户降级）；④ 读取器异常必须**在唯一一处**兜住（`readStatfsTypeSafely`）——`describeJournalDecision` 跑在 `db.ts` 的**模块求值**路径上，异常冒出去就是网关 import 阶段直接起不来。

**为什么是缺陷**：`OPENAWORK_DATA_DIR` 支持任意路径（含 NFS / SMB 挂载）。WAL 的 wal-index 在 mmap 的 `-shm` 文件里，依赖**一致的共享内存 + 可靠的 POSIX 锁**——网络文件系统两条都不保证，坏库。

**注意**：`packages/agent-core` 不得反向依赖 `services/agent-gateway`，共享判据需要选一个两边都能用的落点，或接受一份带注释的副本（两份必须同步）。

### 2.2 `xai-grok-file-lock` —— 无跨进程文件锁 ✅ 已修复

**Grok 的做法**：有界 advisory 锁；每次尝试都走一个「机器本地 acquire slot」，所以网络盘卡死时**最多卡一个进程**（而不是每个进程都卡）。

**OpenAWork 修复前**：`services/agent-gateway/src/tools/repo-clone-tools.ts:8` 自己写着：

> `**No cross-process flock**. OpenAWork's agent-gateway is a single ... `proper-lockfile` without changing the public API.`

**为什么是缺陷**：桌面端 sidecar 与远端网关、或用户手动起第二个实例，指向同一数据目录时没有任何互斥，两个 SQLite 连接会互相踩。

**修复落点**（2026-12-02）：`services/agent-gateway/src/infra/file-lock.ts`，由 `index.ts` 在**第一条启动步骤**取得（`gateway.data-dir-lock`），`onClose` 的**最后一步**释放。两条关键顺序：① 取锁必须是第一条启动步骤——库句柄在 `infra/db.ts` 模块求值时就已经打开，这道锁实际守住的是「跑迁移 / 写库 / 起服务」这一段；② 释放必须在 `closeDb()` **之后**——先放锁会让另一个实例立刻拿到锁并打开同一个库，而我们手里还有未关闭的句柄（WAL 收尾没做完）。

### 2.3 `xai-grok-hooks` —— 用户可配 hook 系统零实现 ✅ 已落地（六个事件全部接线）

**Grok 的做法**（`crates/codegen/xai-grok-hooks/`，13 个模块）：

- 事件：`PreToolUse` / `PostToolUse` / `UserPromptSubmit` / `SessionStart` / `Stop` / `SubagentStop`。
- 配置：TOML（`[[hooks.PreToolUse]]`）与 JSON（`{"PreToolUse": [...]}`）双格式；发现路径含**用户级目录**（`~/.grok/hooks/*.json`）与**项目级 `.cursor/hooks.json`（Cursor 兼容）**。
- 规格字段：`name` / `event` / `handler_type` / `matcher`（工具名模式）/ `enabled` / `command` / `timeout`。
- 超时按 gate 类型分档：`Stop` / `PostToolUse` 是「验证类」（build/test/lint），给 ~600s 且**超时 fail open**；`PreToolUse` 是策略类，**exit 2 = deny**（stderr 作原因）。
- `trust.rs`：项目级 hook **默认不信任**，用户级默认信任。
- `env_expand.rs`：`${VAR}` 展开。

**OpenAWork 修复前**：grep `hooks.json|preToolUse|PostToolUse|userHook|hookCommand` 在 `packages/ services/ apps/web/src` **零命中**。

`services/agent-gateway/src/plugin/events.ts` 是**插件代码**订阅进程内总线，不是「用户写个 JSON 让某条命令在工具调用前后跑」——后者是 Cursor / Claude Code 用户的既有习惯，生态兼容性明确。

**修复落点**（2026-12-02）：`services/agent-gateway/src/hooks/`，10 个模块 —— `types`（事件词表 + 载荷契约）/ `config`（三种写法的 zod 归一）/ `env-expand`（`${VAR}`）/ `matcher`（工具名模式）/ `payload`（脱敏 + 裁剪）/ `runner`（进程组超时 + 输出上限）/ `trust`（项目级信任文件）/ `discovery`（三层发现 + mtime 缓存）/ `dispatcher`（退出码语义 + 串行执行）/ `tool-hooks`（工具事件薄封装）/ `lifecycle-hooks`（会话事件薄封装）。

**三层发现与信任**：用户级 `<configDir>/hooks.json`（默认可信）→ 项目级 `<workspaceRoot>/.openawork/hooks.json`（**必须显式信任**）→ Cursor 兼容 `<workspaceRoot>/.cursor/hooks.json`（同级，同样需信任）。`untrustedFiles` 与 `warnings` **必须分开**：前者要用户点「信任」，后者要用户改 JSON，混成一条文案会让用户去翻一个完全正确的文件。

### 2.4 `xai-grok-sandbox` —— 无 OS 级沙箱

Grok 用 [`nono`](https://crates.io/crates/nono) 在**进程启动时一次性施加**，覆盖进程内 `tokio::fs` 与子进程。

OpenAWork 只有应用层 `tool-sandbox`。策略文件方案已把它登记为**长期项**（需要 sidecar 或容器层）；L2 指纹只能**检测**，挡不住 `bash` 里的 `sed -i` / `perl -i` / `python -c`。

---

## 3. B 档：体验提升，中等成本

| Grok crate | Grok 能力 | OpenAWork 现状 | 差什么 |
| --- | --- | --- | --- |
| `xai-prompt-queue` | 排队消息**合并发送**（`CombineGate` 按 `is_plain_prompt` / `is_synthetic` 判可合并性，`\n\n` 分隔，`COMBINED_DISPLAY_TEXTS_META` 保留原文展示） | ⛔ **已回退**（曾落地 `composer-queue-auto-run.ts` 的 `collectCombinableFollowers`） | 产品要求**不合并**：队列消息一条一条发出（见下） |
| `xai-hunk-tracker` | 文件 hunk 级**归因**（agent 改的 vs 外部改的），`HunkTrackerActor` 独占 tokio 任务 | 有块级回滚（`buildRevertedFileContent`），无归因 | 审查面板现在把「agent 改的」和「你在编辑器里改的」混在一起 |
| `xai-grok-mermaid` | Mermaid 源码 → PNG，**无 Node / 无 headless browser / 无网络**，`MermaidEngine` trait 可换引擎 | `packages/artifacts/src/artifact-content.ts` 只**识别** `.mmd` / `.mermaid` 类型，不渲染 | 真正的渲染 |
| `xai-grok-image` | 图片字节校验：嗅探格式 + MIME 白名单 + **可选全像素解码**（抓只查文件头会漏的 CRC/IDAT 损坏） | 有 MIME 白名单 | 全像素解码校验 |
| `xai-compaction-transcript` | 压缩段渲染成**自包含 markdown**（`render_segment_to_markdown` / `compute_turn_stats` / 增量 INDEX） | ✅ 已落地（`compaction/compaction-transcript.ts` + `GET /sessions/:id/compaction-transcript`） | 逐条轮次正文（本项目只给预览行，见下） |

### 落地细节：压缩记录审计视图

落点：`compaction/compaction-transcript.ts`（纯函数，零依赖）+ `routes/session-compaction-transcript.ts`。

**为什么值得做**：压缩此前是黑盒——界面只显示「已压缩上下文」，而「压掉了哪些轮次、摘要说了什么、为什么触发」全在一条 JSON marker 里。排障时（「为什么模型忘了我刚说的话」）唯一的办法是去库里翻 `message_v2`。

**为什么不需要新表**：压缩**不删数据**，marker 只是投影时的过滤锚点。所以「某次压缩覆盖了哪些消息」可以从历史重算，落审计表只会多一份会漂移的真相。

**四条不可动的口径**：

1. **段边界靠 `tailStartMessageId` 串，不能靠「marker 前一条」**——压缩后的历史是 `[..., marker, ...tail]`，marker 与 tail 之间没有消息。用「前一条」当段尾会把上一次保留的 tail 误算进本次，第 2 次压缩重复统计第 1 次。
2. **缺 `tailStartMessageId` 时退到 marker 位置**（宁可少报，不要重复计算）。
3. **必须滤掉 marker 消息自己**——它是压缩的**结果**，不是被压缩的内容；不滤会让每次统计多 1 条，并在「被压缩的轮次」里渲染出一段 JSON。
4. **`synthetic` 单独计**，不并进 `assistant`——它是网关注入的通知，并进去会让「助手回了 N 条」虚高。

**路由侧三条**：读**未过滤**的原始历史（走任何投影都会得到「没有压缩」）；markdown 出口必须 `Content-Disposition: attachment`（摘要是模型生成的任意文本）；归属不符返回 404 而非 403（避免会话 id 可探测）。

**与参考库的差异**：Grok 渲染完整的轮次正文；本项目每条消息只给 120 字符预览行——审计视图的用途是「定位到哪一轮」，正文可回会话里看，把整段历史铺进导出文件会让它变成另一份转录。

验收：`__tests__/compaction/compaction-transcript.test.ts`（16 例：两次压缩不重复统计 / 缺字段退化 / 空段 / 截断 / 索引表顺序）、`__tests__/routes/compaction-transcript-routes.test.ts`（6 例：401 / 404 / 无压缩 / 读到被压缩消息 / attachment / 非法 format 400）。

### 已回退：队列合并发送（按产品要求移除）

> **2026-11 回退**：待发队列的消息必须**一条一条**追加发送，多条排队不得被合并成一条消息。
> `collectCombinableFollowers` / `combineQueueItemTexts` 与 `MAX_COMBINED_QUEUE_ITEMS` /
> `COMBINED_QUEUE_ITEM_SEPARATOR` 已从 `composer-queue-auto-run.ts` 删除，
> `takeComposerQueueAutoRun` 恒为「一次只出队一条」。下面保留当时的落地记录作为历史，
> **不要再照它实现**——排队顺序调整（`PATCH /sessions/:id/composer-queue/order`）
> 只有在一对一发送时才有意义，合并会把界面上的先后边界在发送那一刻抹平。
>
> 回归护栏：`__tests__/session/composer-queue-auto-run.test.ts` 的「严格逐条消费（不合并发送）」
> ——队首出队后其余条目必须留在队列里，且每条各扣一次预算。

落点在 `session/composer-queue-auto-run.ts` 的 `collectCombinableFollowers` / `combineQueueItemTexts`，接在 `takeComposerQueueAutoRun` 的「claim 队首之后、扣预算之前」。

**五条硬约束**：

1. **只合并纯文本**——带附件的条目不参与。图片要装配成 `inputParts`，合并后「哪张图配哪句话」会丢失，收益（省一次往返）不值得。
2. **必须连续**——遇到第一条不可合并的就停，不跨过它去合并后面的。顺序是用户表达的语义。
3. **逐条 claim**——另一端（另一个标签页 / 桌面端）可能正持有其中某条的租约。claim 到失败点为止，已拿到的照常合并（**不回滚**，否则一条被抢就让整次合并白做）。
4. **预算只扣一次**——合并后确实只起了一轮，`MAX_CONSECUTIVE_QUEUE_AUTO_RUNS` 不再被「连发五条」白吃五格。
5. **删除失败的条目不得并入本轮**——它还在队列里，并入就会在下一轮被再发一遍；此时交还租约并从合并集合剔除。

`restore` 必须**逐条回填**所有被消费的条目（按 `enqueuedAt` 升序）——只回填队首会让被合并的那几条永久丢失，这是合并引入的新失败模式。

**与参考库的差异**：Grok 用 `COMBINED_DISPLAY_TEXTS_META` 保留原文分条展示；本项目只合并**发送**，界面上是一条消息（正文空行分隔，内容完整可读）。拆成多个气泡需要改消息渲染链路，收益与风险不成比例。

验收（回退前）：`__tests__/session/composer-queue-auto-run.test.ts` 的「合并连续纯文本条目」（当时 12 例：合并正文 / 只扣一次预算 / 遇附件即停 / steering 作为 head 不被合并 / 队首带图不合并 / 条数上限 / restore 全量回填 / 他端持租约时只合并到它之前 / **预算耗尽时一条都不能少** / 后续条目 rebind 时停）。

> 后两条是复查时补的：代码本来是对的，但「预算检查必须排在删除之前」这条不变量没有用例钉住——将来谁把检查挪到删除之后，被合并的那几条会静默消失。
> 「后续条目是 steering」刻意**不写**用例：选 head 时 `items.find(steering) ?? items[0]` 保证只要有 steering 它就是 head，不可能落进 followers。判据保留是防御，不是可达路径。

---

## 4. C 档：能力面扩张，场景未到

| Grok crate | 能力 | OpenAWork 现状 |
| --- | --- | --- |
| `xai-acp-lib` | **ACP（Agent Client Protocol）** 编辑器集成 | 只有 MCP + LSP，ACP 零命中 |
| `xai-fast-worktree` | CoW 克隆快速 git worktree（`--no-checkout` + 并行 CoW + hash 校验） | 只有 `worktreePath` 字段与 `mode: 'worktree'` 枚举，**实现待核实** |
| `xai-grok-egress-proxy` | 隐藏的本地 HTTP/CONNECT 代理 + 按 website-origin 的精确策略 | 零实现（grep `egress` 全是 `regression` 误匹配） |
| `xai-grok-voice` | 语音输入（xAI 流式 STT） | 只有 `generate_audio`（TTS 输出），无输入 |
| `xai-grok-memory` 的 Dream 管道 | 记忆离线整理（与 legacy markdown 管道完全隔离） | 有 `memory_manage`，无整理 |
| `xai-grok-otel` | OpenTelemetry（OTLP exporter） | 用 Sentry，OTel 零命中 |
| `xai-grok-diag-server` | 沙箱内诊断 HTTP（`/ready` `/statusz` `/logs`，仅 loopback / 0600 unix socket） | 零命中 |
| `xai-grok-external-agent-migration` | 从其他 agent 迁配置（`config_values` / `hooks_cla` / `mcp` / `rewrite` / `scope`） | 零实现 |
| `xai-grok-foreign-sessions` | 只读列其他 coding agent 的会话（仅 local WAL 时打开） | 零实现 |

---

## 5. 明确「已有，不必借鉴」

这些 OpenAWork 本来就有对应实现，Grok 的做法不带来额外价值：

- `xai-token-estimation` ↔ `packages/shared/src/token-estimate.ts`
- `xai-grok-session-search`（FTS5）↔ `session_search` 工具 + FTS5
- `xai-grok-plugin-marketplace` ↔ `plugin/marketplace.ts` + `/plugins` 路由
- `xai-grok-update` ↔ `UpdateBanner` + Tauri updater
- `xai-codebase-graph`（tree-sitter）↔ `codegraph_*` 工具（发现缓存）
- `xai-grok-secrets`（redact）↔ `infra/audit-redaction.ts`
- `xai-grok-active-sessions`（PID 剪枝）↔ `session/session-active-states.ts`

---

## 6. 派工记录（2026-12-02）

| 代理 | 范围 | 状态 |
| --- | --- | --- |
| 代理 1 | A 档 2.1（journal 模式）+ 2.2（文件锁） | 已派工 |
| 代理 2 | A 档 2.3（hooks 系统） | 已派工 |

A 档 2.4（OS 沙箱）**不派工**：成本高（需 sidecar / 容器层），已在策略文件方案里登记为长期项。

B 档 / C 档待 A 档收口后再评估优先级。
