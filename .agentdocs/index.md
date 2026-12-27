# OpenAWork Agent Docs 索引

## 进行中的任务

- 聊天主链路可靠性与自托管恢复：[实施方案](workflow/261225-聊天主链路可靠性与自托管恢复优化方案.md)（**首轮 E1/E2/E4 已完成并本地验证；E3 独立 CI 作业已接线，待 CI 实跑与稳定性观察，未启用必过门禁**）。保持原网关快检；Web 恢复协调、网关入口拆分与自托管恢复演练尚未启动。

- Bot 能力加强（P0–P4）：[实施方案](workflow/261221-Bot能力加强实施方案.md)（**✅ P0–P4 已实现并集成验证（2026-12-21）；P5 未启动**。P0 Home Chat / @bot 进会话；P1 Bot 间对话（`bot_requests` + `bot_ask`/`bot_reply`/`bot_inbox`）；P2 Bot Group 群聊室；P3 GitHub / 通用 webhook 触发器分发；P4 记忆历史 / 恢复、memory upkeep、look around、assign、自治配置与后台调度、`bot_memory_replace` 工具；新增 4 个前端面板。验证：四包 typecheck exit 0、gateway Bot 相关 141 例 + 工具守卫 132 例 + stream/权限回归 136 例、web 30 例、web-client 8 例全通过；`docs/architecture/bots.md` 已同步。剩余 P5：模板 / 导入导出、跨机配对 Bot、团队会话接入 Bot、Linear 等事件连接器、Home Suggestions 独立面板）
- PTC 执行模型演进（REPL 不集成决策 / D1 重放修复）：[方案](workflow/261208-PTC执行模型演进方案.md)（**🚧 全部交付（2026-12-08）：T-02…T-09 已实现，T-01 本地部分已交付、数据裁决待线上日志；开关 `OPENAWORK_PTC_PARKED_RUN` 仍默认关**。本轮「写方案」score 0 / Lightweight，无 runtime 目录；实施 score +5 / Full）。**决策 D-01：不把 `run_code` 改成 REPL**。依据：当前 PTC 是**请求级一次性执行**（`code-runtime/node-vm-provider.ts:260` 每次 `createContext` 即丢弃；`types.ts` 明示「不含状态保留」；`handleCodeRunTool` 的 `calls` / `usedLedger` / `adminCallCount` / `fileDiffs` 全是闭包局部变量），而 REPL 的成本不在工程量而在**安全模型** —— 额度账本（`handlers/code.ts:794-821`，文案即「**单次** `run_code` 最多 N 次」）与审批语义（`custom` → 默认 ask，vm 非安全边界可逃逸）都绑定「一次批准 = 一次有限能力」，kernel 常驻必然破坏其一；且 kernel 状态不可重建，网关重启即丢且无兜底。**收益侧**只有「跨轮 preamble」一项，其余场景已被 `sub-call-output-spill` / `tool_output_reference` / `run_bash_in_background` 覆盖。**重开 D-01 需三条同时成立**：R-01 埋点给出跨轮 preamble 重合 ≥30% ／ R-02 有可复现失败案例 ／ R-03 parked-run 已稳定一个发布周期。**P0 转为修 D1**（审批重放重复副作用），相对 `docs/architecture/ptc-no-replay-plan.md` 草案两处修正：① **执行体独立于请求**（只有 `body` 跨请求存活，handler 立即返回 `pending + parked:true`），不保活 handler；② **按基底分叉**，P0 只覆盖 `node-vm`，`bwrap`（`spawn` 一次跑完即 `SIGKILL`）明确降级重放并标 `replayed:true`。新增 **INV-3**：`dispose()` 必须能打断 body，否则 TTL 清理后副作用继续发生（比 D1 更隐蔽）。**门禁 T-01 先取数据**：`code-runtime/parked-run-shadow.ts` 影子探针零命中即停手，D1 降级为已知限制并把 T-02…T-07 标 `cancelled`（不是 `pending`）。P1 埋点 T-08 复用 `scanCodeSubCalls` 取前导指纹序列，零行为改动、不落库。**已交付（2026-12-08）**：`code-runtime/parked-run.ts`（注册表：INV-1 **投递**只生效一次、条目保留到 body 结束（多审批点需要）/ INV-2 只在挂起时可恢复 / INV-3 `dispose` 必须打断 body + TTL 10min + 并发上限 8 + 按会话清理；**拒绝时按 `permissionRequestId` 主动丢弃**，`routes/permissions.ts` 的 reject 分支含级联）、`code-runtime/preamble-repeat.ts`（前导只读调用序列埋点）、`handlers/code.ts` 拆为编排层 `handleCodeRunTool` + 执行层 `executeCodeRun`（撞审批改为**挂起 + 批准后重试那一个子调用**，代码不重跑）、会话清理接 `session-tree-delete.ts` 与 `stream-cancellation.ts`、spike `verify-parked-code-run.ts`（a 跨请求存活 / b vm 内 async 恢复 / c dispose 打断，三项全过）。**对原草案两处修正**：① 执行体独立于请求（只有 `body` 跨请求存活，handler 立即返回 `pending + parked:true`），不保活 handler；② 按基底分叉，`bwrap` 降级重放并标 `replayed:true`。**INV-2 口径收窄**：恢复请求只带 `toolCallId` 不带 `permissionRequestId`，故只能是「存在性校验」而非指纹比对。门禁：gateway `tsc -b` exit 0、定向 6 文件 **134 例全绿**（新增 parked-run 15 + preamble 12）、权限域 **14 文件 171 例**无回归、ESLint 0 error、Prettier clean。**T-01 本地部分已交付**：探针链路有测试覆盖、修正「parked 路径不记标记」（否则残留污染命中率）、裁决指引写入 `ptc-no-replay-plan.md` §8.4（grep 命令 + 三档裁决 + 撞审批次数极低则 D1 降 P2）；**数据裁决待线上日志**，零命中即停手并把 D1 降级为已知限制。
- 源代码管理（Git）能力对齐：[实施方案](workflow/261206-源代码管理Git能力对齐实施方案.md)（**实施 score +6 / Full orchestration；本轮「写方案」score 0 / Lightweight，故无 runtime 目录**）。结论：**当前没有 VS Code 意义上的 SCM**，只有三条正交轴 —— 仓库真相（弱，`workspace-review.ts` 的裸 `execFile`）／会话归属（强，`/sessions/:id/file-changes`）／逐轮快照（强，`shadow-git-store`）。产品早已选定 Shadow Git 路线（`docs/design/ultra-file-change-tracking.md`），本次是**补上仓库真相轴**而非推翻。**6 个已实测缺陷**：D-1 中文/非 ASCII 路径全线不可用（未传 `-c core.quotepath=false`，影子仓库 `shadow-git-store.ts:82` 反倒传了）／D-2 工作区为仓库子目录时路径按工作区拼接（应为 `rev-parse --show-prefix` 映射）／D-3 `UU` 被 `deriveStatus` 判成 modified／D-4 已暂存文件 diff 变空白（只用 `git diff`）／D-5 已暂存新增文件回退残留 `AD`／D-6 空仓库 `restore --source=HEAD` exit 128。**结构性风险三条**：hooks 是未设闸的代码执行路径（本仓库自带 husky + lint-staged）／SSH 会话会 fallthrough 到本机同名仓库／无 watcher 导致陈旧列表 + discard = 数据损失。方案：统一执行器（quotepath + worktree 级锁 + 超时 + `porcelain=v2 -z`）→ 双轴状态与五态 diff → stage/unstage/discard(可撤销)/commit → 治理（权限类别 `git_write`／10 态错误／SSH 显式拒绝／大仓库上限）。**34 项任务 / 6 阶段**。**Wave 1（2026-12-06）已落地 P0 后端**：`workspace/git/{executor,repo,status,diff,write,patch,service,errors,types,locks}.ts` + `/workspace/git/*` 10 个端点（已挂 `index.ts`）+ `web-client/infra/git.ts`；`workspace-review.ts` 已收敛为薄包装，D-1…D-6 在**所有**入口同时修好（8 例真实 git 回归）。门禁：gateway `tsc -b` exit 0、workspace 域 **46 文件 / 564 例**、git+routes **10 文件 / 258 例**、web-client `tsc` 0 错、prettier/eslint clean。**Wave 4（2026-12-06）已落地 P0 前端面板**：`apps/web/.../panels/{SourceControlPanel.tsx,SourceControlPanel.css,source-control-model.ts,use-source-control.ts}` + 侧栏新增「源代码」一级 tab（`SessionSidePanel` / `FusionSessionSidePanel` / `SIDE_PANEL_ACTIVE_TABS`）；三段分组（合并更改/暂存的更改/更改）+ 双轴徽标 + 选中文件 diff + 提交区（amend / preflight 提示），面板可见时 8s 轮询 + 聚焦刷新。门禁：web `tsc -b` exit 0、5 文件 **267 例**、prettier/eslint clean。**D-01 已裁决**（两轴并存，接受≠暂存）。**Wave 5（2026-12-06）已落地丢弃可撤销 T-15**：丢弃前用影子仓库 `capture()` 拍整树快照 → 60s 内存登记表（一次性 / TTL / userId+workspaceRoot 校验 / 32 条上限）→ 新端点 `POST /workspace/git/discard/undo` 用 `restoreSelective` 写回；前端在成功提示旁给「撤销」按钮（`discard` 契约升级为 `{status, undo}`，快照失败时 `undo:null` 且不阻断丢弃）。门禁：gateway 2 文件 **16 例**、web-client `tsc` 0 错、panels **41 文件 / 462 例**。**Wave 6（2026-12-06）已落地失效广播 T-21**：新增 `workspace/workspace-files-events-bus.ts`（in-process 脏标记总线），git 写路由 7 处（stage/unstage/discard/discard-undo/commit/hunks×2）与工具写盘收尾（`tool_write`）共用一条 WS 帧 `workspace.files.changed`，复用既有 `/notification-events` 通道（不新开连接）；面板按 `workspaceRoot` 过滤 + 300ms 合并后重读 status，轮询降级为兜底。门禁：gateway git+通知域 **12 文件 / 216 例**、web-client `tsc` 0 错、panels **41 文件 / 465 例**。**Wave 7（2026-12-06）已落地 P1 后端**：`workspace/git/branch.ts`（`for-each-ref` 列举 + `switch` 切换/创建）+ `history.ts`（`git log` 游标分页 `^@` 不漂移 + `blame -L` 区间），新增 5 个端点 `/branches`、`/branches/switch`、`/branches/create`、`/log`、`/blame`，新增错误码 `branch_exists`（重名从 500 变 409）。门禁：gateway **52 文件 / 633 例**。**Wave 8（2026-12-06）已落地 P1 前端 UI**：`panels/BranchDrawer.tsx`（分支抽屉：列举 + 当前标记 + 上游/ahead-behind + 新建 + >8 个才出筛选）与 `panels/SourceControlHistory.tsx`（提交历史：分页 + 引用装饰 + 相对时间 + 触底翻页）；`web-client/infra/git.ts` 新增 `branches/switchBranch/createBranch/log/blame` 五个方法与六个视图类型；面板头部改成「更改 / 历史」分段切换、分支名本身即抽屉入口、历史切过去才拉第一页、提交区仅在更改视图渲染。门禁：web-client `tsc` 0 错、apps/web `tsc -b` 0 错、面板三件套 **3 文件 / 59 例**、回归 **122 文件 / 1140 例**、prettier clean。**Wave 9（2026-12-06）已落地 blame 的代码视图 gutter**：`file-editor/editor/blame-model.ts`（区间预取/覆盖合并/连续提交合并/相对时间）+ `use-file-blame.ts`（可见区驱动按需拉取 + 已覆盖区间去重 + 请求序号作废 + untracked 与真错误分流）+ `FileEditorPanel` 工具栏「归属」开关；渲染走**一个覆盖可见区的 content widget**（内部逐行绝对定位），而非 decoration——decoration 会把正文右推、每行一个 widget 又是 400 个 DOM 节点。门禁：apps/web `tsc -b` 0 错、file-editor **9 文件 / 110 例**、panels **3 文件 / 59 例**、prettier clean。**仍待做**：远程同步 T-29/T-30（依赖凭据通道，当前 SSH 是显式拒绝）、`.gitignore` 编辑 / 冲突三方合并 / reset、`git_write` 权限类别 T-19、D-02/D-03/D-04 待裁决。详见方案 §7.5–§7.10。
- CLI fork 改造（grok-build → 我们的 CLI）：[实施方案](workflow/261205-CLI-fork改造实施方案.md)（**Full orchestration score 6**；基线 `temp/grok-build` @ `SOURCE_REV 559751f`，**与 261202 的「只读参考库」定位不同，本文要 fork 改造**）。用户已定三项边界：后端**两者都要**（内置三协议配置化 + 自有网关适配层）、品牌**完整 rebrand**、范围**三形态全覆盖**（TUI / headless / ACP）。**关键判断 D-01**：完整 rebrand 的成本 90% 不在文案而在 **107 个 crate 的 `xai-*` 命名空间**（全仓 2000+ 文件命中 `grok`）→ 只改「用户可见层」，内部命名不动，否则工期 ×4（2 人月 vs 8 人月）。**架构落点已由代码结构确定**：后端适配加在 `ApiBackend`（`xai-grok-sampling-types/src/types.rs:1104`，现有 ChatCompletions/Responses/Messages 三变体）+ 新增 `sampler/src/stream/gateway.rs`，`session_compact.rs:477/585/709` 的 exhaustive match 会强制补全（**禁止 `_ =>` 兜底**）。**39 项任务 / 5 阶段**，P0 三个决策门（改造落点 / 品牌命名 / 网关协议）未闭合前不得开工。**全案唯一未实证前提**：106 crate workspace 能否在本机 `cargo check -p xai-grok-pager-bin` 通过（T-05）。法务红线：Apache-2.0 + `THIRD-PARTY-NOTICES` 含 **openai/codex 与 sst/opencode 源码移植**，须保留并声明修改。runtime：`.agentdocs/runtime/261205-CLI-fork改造实施方案/master_plan.md`
- Grok Build 借鉴盘点：[盘点文档](workflow/261202-grok-build借鉴盘点.md)（参考库 `temp/grok-build`，89 crate，`SOURCE_REV 559751f`；**只读**）。已完成 1 条：策略文件写保护（内核写拒 → 应用层 L1+L2）。**A 档 3 条已派工**：① `xai-sqlite-journal`——OpenAWork 三处**硬编码 WAL**，网络盘（NFS/SMB）上 `-shm` 跨主机会坏库，Grok 按 `statfs` 选 `Truncate` + 每主机独立 DB；② `xai-grok-file-lock`——**无跨进程文件锁**（`repo-clone-tools.ts:8` 自认），桌面 sidecar + 远端网关同指一个数据目录会互踩；③ `xai-grok-hooks`——用户可配 hook 系统**零实现**（Grok 支持 `PreToolUse`/`PostToolUse`/`UserPromptSubmit`/`SessionStart`/`Stop`/`SubagentStop`，用户级目录 + 兼容 `.cursor/hooks.json`，项目级默认不信任）。A 档第 4 条（OS 级沙箱）不派工，已在策略文件方案登记为长期项。B 档 5 条（队列合并 / hunk 归因 / Mermaid 渲染 / 图片全像素校验 / 压缩段 markdown）、C 档 9 条（ACP / worktree / egress 代理 / STT / 记忆 Dream / OTel / 诊断端点 / 外部 agent 迁移 / 外部会话）待评估。
- 插件 UI 扩展能力：[实施方案](workflow/261202-插件UI扩展能力实施方案.md)（**Full orchestration score 6**；已读透参考库 DSH 插件系统（`temp/deepseek-harness` + `temp/dsh-pet`）。核心决策：**不引入前端插件运行时**——DSH 的客户端插件是同源 JS，与「预览 iframe 禁 `allow-same-origin`（防读 accessToken）」冲突；改为**声明式 `openawork.ui.overlays`**：插件只声明素材+状态映射，网关投影 `GET /plugins/ui` 并提供 `GET /plugins/:id/assets/*`（realpath + MIME 白名单），前端内置 `<PluginOverlayHost>` 订阅 `session.state.changed` 驱动五态（idle/thinking/tool/waiting/error）。5 阶段 / 20 任务，**代码已全部交付**：P1–P2 网关（`plugin/manifest.ts` zod 校验 + 归一化、`plugin/ui-registry.ts`、`GET /plugins/ui`、`GET /plugins/:id/assets/*`，**21 例单测全绿**）、P3 前端（`stores/plugin-overlays.ts` + `plugin-overlay-state.ts` 纯函数状态机 + `<PluginOverlayHost>` + `App.tsx` 挂载，**26 例单测全绿**（状态机 10 / store 8 / Host 8，含拖拽夹取 2 例））、P3.5 **用户可关闭入口**（`pages/settings/plugins/plugin-overlay-toggles.tsx`，挂在「设置 → 插件 → 第三方插件」每行底部，6 例）、P4 示例插件 `demo/plugin-pet`（含 4 个状态素材）、P5 文档 `docs/plugin-ui-overlays.md` + `AGENTS.md` 不变量登记；gateway / web `typecheck` 均 exit 0。**仅剩浏览器内五态视觉验收待人工**（需真实网关 + 一轮对话）。runtime：`.agentdocs/runtime/261202-插件UI扩展能力实施方案/master_plan.md`
- 派工助手：[详细实施方案](workflow/261118-派工助手.md)（个人文本版本已接入 Web 和桌面，定向测试通过，端到端验收待完成）。
- 提问未回答继续执行：[定位与修复](workflow/261117-提问未回答继续执行修复.md)（排查运行器暂停边界与自动续跑）。
- 会话渲染性能优化：[实施与验证](workflow/261115-会话渲染性能优化.md)（用户已授权，列表/工具输出/Markdown/流计算分阶段优化）。
- 低风险工具免审批：[完成记录](workflow/261114-低风险工具免审批.md)（407 项测试及网关构建通过）。

### ✅ 261103-消息媒体渲染融合方案 - 消息内媒体渲染收敛为「图片拼贴 + 非图片卡片 + 共享灯箱」（2026-11-03 完成并归档；T-01…T-18 全部交付）

**状态**: **Phase 1（图片拼贴）/ 2（文件卡片）/ 3（媒体卡片收敛）/ 4（灯箱增强）全部交付并验证**（2026-11-03；Full orchestration score **+7**；T-01…T-18 **全部 18 项 ✅**，T-17 媒体加载骨架已由统一状态组件收口）。门禁：`apps/web`（chat + 聊天页 + team + office-preview + file-editor + utils）**513 文件 / 5077 例通过**、`shared-ui` **27 文件 / 255 例通过**、`prettier` 全过、ESLint 与 web `lint`（React Compiler）exit 0、**两侧 `tsc` 均 0 错误**；**未执行 shared-ui build**（已证 desktop/web 均走源码 alias）。设计原型 `docs/media-render-demo/` 已交付并获用户确认方向（用户对 A/B/C 三方案「都喜欢」→ 采用融合路线，不三选一）。
**第二轮修复（2026-11-03，用户追问「是否全部正确接入」后）**: ① **F-1 功能性 Bug** —— 取流误用 `GET /artifacts/:id`（SQLite **内容型**表），而上传附件是**磁盘型**产物（`routes/artifacts.ts:364-365` 明示「两者不可互换」），导致**文件卡片下载必然失败、音视频附件永不播放**（静默降级）；**单测因全量 mock 而完全没发现**。修复：新增 `use-session-artifact-blob.ts` 走 `downloadFromSession`，并把 `sessionId` 穿到 6 处渲染调用点（team feed 用 `layerData.sessionIds[0]`），补**端点契约测试**显式断言 `get` 未被调用。② **F-2** 结构化媒体路径（`VideoContentBlock` / `AudioContentBlock`）收进统一卡片骨架 `media-card-status`，消除「480px 内联框 vs 卡片壳」两套观感。③ **F-3** 接入 `pdfjs-dist@6.5.438`（**按需加载** + worker 走 `?url`）补齐消息内 PDF 预览，PDF 卡片「预览」按钮**点了才取流**。
**第三轮收尾（2026-11-03，用户指示「继续完成方案中的内容，允许开启多个成员」）**: 三条互不重叠的线并行 —— ① **媒体层颜色收敛（D-9）**：新增 9 个媒体层 token（`mediaScrim` / `mediaGradient` / `mediaBadgeBg` / `mediaTextContrast` / `mediaTextStrong` / `mediaTextMuted` / `mediaTextSubtle` / `mediaTextFaint` / `mediaControlBg`），`VideoPlayer` 硬编码残留**归零**；关键判断是「媒体 chrome 压在画面之上，**不能**映射到会随主题翻转的 `--fg-strong`，否则亮色主题下变深色字压暗视频、不可读」；同时清掉 `variant="compact"` 死路径（二次核实零消费方）。② **桌面端导出一致性**：追出「下载套路重复」实为**跨端不一致缺陷** —— 消息卡片自造 anchor，桌面端（Tauri）不弹原生保存对话框，与仓库其余导出不一致；给 `exportFile` 向后兼容新增 Blob 变体、卡片改用它，并补 `cancelled` 不算失败 + 32MiB 降级保护（Tauri 的 `Vec<u8>` 走 JSON 数字数组，50MB ≈ 数千万 number）。③ **PDF 接进文件编辑器**：成员侦察**推翻了协调者的派活描述** —— 真缺口只是 `OfficePreview` 的 `renderable` 白名单早退（它本来就拉 `ArrayBuffer`），已在白名单放行 pdf 并复用 `PdfPreview`（未复制 pdfjs 逻辑）。另收口 **T-17**（核实后确认已由 F-2 的统一状态组件交付）与删除 `gallery-layout` 的零消费死字段 `fit` / `aspectRatio`。
**收尾复查（用户指示「有问题的先修复」）**: 按 `AGENTS.md`「单文件 1500 行上限、1300–1500 为预警区、应主动评估拆分」的规则，把 `ChatPageSections.tsx` 的「附件与媒体渲染」整个职责域抽成 `apps/web/src/components/chat/session/message-media-attachments.tsx`（主文件 **1462 → 1282 行**，退出预警区），并同步修正一处随抽取失效的源码断言测试（断言意图不变、只是路径变了）。最终门禁：`apps/web` **完整套件 700 文件 / 7145 例通过**（限定范围子集 513 文件 / 5077 例）、`shared-ui` **27 文件 / 255 例通过**、双侧 `tsc` **0 错误**、`prettier` / 根 ESLint / React Compiler 全过。另记录：`apps/web/src/pages/chat-page/ChatPage.tsx` 当前 **3644 行**，远超该规则硬限（属并行工作流的活跃文件，本任务未触碰，仅登记）。
**已落地**: ① **图片拼贴**：新增 `gallery-layout.ts` 纯函数（1 张 `contain` 16:10 / 2 张等宽 / 3 张 1 大 2 小 / 4 张 2×2 / 5–9 张 3 列 / **>9 张折叠为前 8 张 + `+N`**），图集改布局表驱动 + `data-*` 落 CSS；② **文件卡片**：`- <name> (artifact:<id>)` 从正文还原为卡片（以 **`[附件]` 段**为界解析，段外不误判、解析失败返回原文），新增 `media-file-badge.ts` 自绘扩展名徽章；③ **媒体卡片收敛**：`MediaReferenceCard` 按扩展名分流（音视频→播放器 / 其余→文件卡片），含「非媒体不取流 / 取流中占位 / 失败回落卡片」三条降级；`AudioPlayer` **删掉 32 根 `Math.sin` 假波形**、`VideoPlayer` **新增进度条**，两侧同构（`role="slider"` + aria + 指针四事件 + `touch-action: none` + 键盘 ←→/Home/End + 共用 `seekFromClientX`）；④ **灯箱**：底部缩略图条 + 键盘提示浮层。
**并行执行（本轮实证）**: **团队成员可真实写码**（先前「subagent 只读」的判断被证伪）。两名成员并行改 `AudioPlayer` / `VideoPlayer`（互不重叠），协调者同时改 `apps/web` 侧卡片与 mock 桶转发。
**并行纪律（两条实证教训）**: ① **同一文件的多处编辑必须串行** —— 曾并行发「加 import」+「改函数体」导致后者基于旧快照覆盖前者，症状是「测试失败但不报错」；② **`index.md` 等共享文件会被并行工作流用旧快照覆盖** —— 本条目的上一版更新就因此丢失，改完需复核（同 E-02 的 `UpdateBanner.tsx` 被并行改坏属同类）。
**方案文档**: [workflow/261103-消息媒体渲染融合方案.md](workflow/261103-消息媒体渲染融合方案.md)
**runtime**: `.agentdocs/runtime/261103-消息媒体渲染融合方案/master_plan.md`
**融合规则（唯一需要记住的一条）**: **图片 → 拼贴；视频 / 音频 / 文件 → 卡片；全部共享同一个增强灯箱。**（图片本身是内容，套壳是多余层级；音视频/文件需要元信息与控制，必须套壳。该规则同时化解「方案 A 与 B 在图片上冲突」。）
**分期**: P1-A 图片自适应拼贴（零跨包依赖，可立即开工）→ P1-B 文件卡片（**阻塞于 D-1**）→ P2 视频/音频收敛为媒体卡片（音频去假波形）→ P3 灯箱缩略图条 + 键盘提示 + 加载/失败态。
**⚠️ 关键核实结论（决定 P1-B 形状）**: 「消息内文件卡片」的数据链路**三层全断** —— ① 类型层 `packages/shared/src/message-schema.ts:239-247` 的 `MessageContent` 无 `input_file`/`file`/`document` 成员（V2 内部 `FilePart` 存在但读回 V1 时只还原 `input_image`，其余丢弃：`message-v2-adapter.ts:280-293`）；② 前端组装层 `prepare-standard-chat-send-input.ts:48-69` 只把 image 变结构化 part，PDF/音视频/代码**一律压平成文本行**；③ 网关 `stream.ts:650-668` / `stream-session-title.ts:41-52` / `message-v2-adapter.ts:773-793` 落库只认 `input_image`；④ 产物↔消息无关联（`Message`/`ChatMessage` 无 `artifacts` 字段、`ArtifactRecord` 无 messageId、`metadata.originMessageId` 已声明但**全仓零写入**、`listForSession` 不接受 messageId）。
**✅ 现有低成本挂钩**: `attachment-upload.ts:130-136` 已把 `- <fileName> (artifact:<artifactId>)` 写进消息文本 → 存在「零跨包改动」的卡片渲染路线（D-1 路线 3），需视作**临时数据源**并以契约测试锁格式。
**裁决结果（全部已定）**: D-1 **路线 3 文本挂钩** / D-2 **改 `contain` 不裁切** / D-3 **假波形下线** / D-4 保留 ⤢ 徽标 + 新增同级下载按钮 / D-5 逐格 `i/n` 胶囊**不做**（重复信息，`>9` 由 `+N` 表达）/ D-6 **自绘扩展名徽章**（不引 shared-ui 图标，避免牵连包依赖与产物重建）/ D-7 **以 `[附件]` 段为界解析**（全文正则会在用户粘贴日志时误判）/ D-8 容器落 `apps/web/src/components/chat/media/` / D-9 既有硬编码颜色收敛**本期不做**（单列一期）/ D-10 视频进度条**新增**（原以为已存在，实际没有）/ D-11 seek 入口**仅 pointerdown**（移除 `onClick`；pointer 是 mouse+touch 超集，双入口虽幂等但冗余）。
**必须继续成立的不变量**: 无图源不产生多余可聚焦控件；放大徽标无内联 `style`；`ChatPageSections.css` 禁 `--fg-on-accent` / 禁 `#hex` / 禁 `rgba(`；灯箱 `items` 与 `onIndexChange` 下标映射正确。

### ✅ 261102-修复规范名subagent静默漏点（G1/G2/#3/#4/#6） - 补齐规范名 `subagent` 的登记（2026-11-02 完成并归档）

**状态**: **已完成**（5 处修复 + 1 处登记不修；10 个文件；独立核验通过；门禁 `typecheck`/前端 `tsc`/eslint/prettier 全 0、定向 vitest 79 + 5 passed）
**方案文档**: [workflow/done/261102-修复规范名subagent静默漏点.md](workflow/done/261102-修复规范名subagent静默漏点.md)（**已归档**）
**runtime**: `.agentdocs/runtime/261102-修复规范名subagent静默漏点/master_plan.md`（4 份证据）
**唯一行为变更**: **#3 澄清（clarify）模式下委派工具可见性 `false → true`**（`task`/`Agent` 一直 `true`）；只读意图未放宽（`write` 仍 `false`、白名单 `diff` 仅 `+1` 行）；审批仍 `task_run → ask`。其余 4 处（G1/G2/#4/#6）**无对外行为变化**。
**遗留**: ① ✅ **`routes/stream.ts:952` 已收敛**（2026-11-02 20:2x；并行重构已停、`stream.ts` 停在 19:06 → 补 `'subagent'` 至 `TOOLS_REQUIRING_NON_EMPTY_ARGS` + 一条"补登记前会失败"的守卫断言；实测 `stream-error-contracts` 19 passed、`typecheck` 0）；② **同一分组规则在前后端各有一份实现**（`resolveChannelCapabilityToolGroup` vs `classifyCapabilityToolGroup`）→ 建议单独立项做实现统一。
**缺陷（V2 复核后定性）**: ① **G1** `session/session-tool-visibility.ts:97` 的 `resolveChannelToolKey()` 只有 `case 'task'`、缺 `case 'subagent'`。**但经逐跳复核，该缺项在 `subagent` 路径上不可达**：`:398` 的 `isTaskToolName()` 会提前截获，`isTaskToolEnabledForSessionMetadata` 内部传的是**字面量 `'task'`**（`:295`），所以渠道会话里 `subagent` 与 `task` 判定逐字相同、`allowSubAgents` 门控完整生效 → 属**一致性/防御性瑕疵，当前不可达**（既非 fail-open 也非 fail-closed）。② **G2** `channels/channel-capability-tool-groups.ts:77` 的 `resolveChannelCapabilityToolGroup()` 的 `orchestration` 分组含 `task` / `Agent` 却缺 `subagent` → 落 `default: 'other'`；**这是可达的**：`routes/capabilities.ts:451` 用分组结果做能力**过滤**（渠道 `toolGroups.orchestration=false` 关不掉 `subagent`、`toolGroups.other=false` 会误关它），`:182` 的分组统计也错位。两处均为 `142a7196` 既有、且无测试覆盖。
**行为影响**: 修 G1 **无对外行为变化**（证明见 workflow 的不可达证据链）；修 G2 使渠道"按组开关"语义变正确。**委派审批仍默认 `ask`，allowlist 与终审语义均未放宽。**
**回归要求**: G1 的断言须直接断言内部函数（本次一并 `export resolveChannelToolKey`），因为公共入口被 `:398` 截获、修复前后不可观测；G2 的断言在修复前会失败。只测别名 `task` 无法卡住这两处漏点。

### ✅ 261102-移除omo耦合与提示词替换 - 把 omo（MCP adapter + `call_omo_agent` 协议 + 提示词文案）替换为原生能力（**代码侧与证据侧全部完成**；仅剩 4 项真实 UI / 真实 LLM 行为走查受环境阻塞）

**状态**: **已完成**（2026-11-02 交付 / **2026-11-03 磁盘复核**；Full orchestration score +7；35 项 = **31 项实测完成 + 4 项以替代证据完成**）。D1–D5 + **D6** 全部裁决；批次 A（adapter 摘除 + 文案 + 存量迁移）与批次 B（`call_omo_agent` → `subagent` 收敛 + `Agent` 呈报名重映射）均已交付并由独立核验通过；**T-27 门禁差集口径：`typecheck` 0 / `lint` 0 / 本任务新增格式不通过 0**；F1（Scope OUT 7/7、替代映射 13/13）/F2（六维通过）/F3（权限未放宽）完成。**发现并修复 1 处真实缺陷**：`TOOL_PERMISSION_DERIVERS` 精确查表只登记别名 `task`，规范名 `subagent` 落到 `defaultPermissionDeriver`（medium + 通用文案）→ 委派审批**静默弱化**（已补注册 + 回归用例 68/68）。
**2026-11-03 复核（磁盘实证）**：10 个 omo 资产**全部已删**（`src/omo/**` 4 文件、`virtual-omo-mcp.ts`、`omo.json`、`call-omo-agent-{tools,output}.ts`、前端 `omo-catalog-preview.tsx`、`__tests__/omo/**`）；生产代码**零功能残留**（命中全为退役说明注释 + 两处有意保留：D1-a 的 `call_omo_agent` 兼容分支、A-05 的 `.omo` 忽略目录）；锚点在位（`RETIRED_PROTECTED_MCP_IDS=['omo']`、`PLAN_DISCOVERY_DIRS=[.agentdocs/workflow, .sisyphus/plans]`、`Agent: 'subagent'`、`subagent: taskPermissionDeriver`、三处集合走 `isTaskToolName()`、前端保留历史名、P8 纠偏句在位）；**重跑 115 passed（5 文件）+ A 组反回归断言 6/6**（含 `listMcpToolsForUser` 不返回 `omo`）。
**登记的两处既有漏点已全部闭环**：G1 经逐跳复核为**不可达的一致性瑕疵**（**早期"fail-closed 功能丧失"表述已作废**）、G2 为可达的分组判定错位 → 两者在 `261102-修复规范名subagent静默漏点` 中修复、`#5` 收敛（该系列共 6 处，5 修 + 1 收敛）；前后端分组规则重复实现已在 `261102-渠道能力分组规则去重` 中上移 `@openAwork/shared`。
**待环境补验（非代码遗留）**：设置页真实 UI 走查、chat 委派审批弹窗交互、**真实 LLM `subagent_type` 选型观察**（P8 只证明指引文本在位，模型是否照做需真实对话验证）、渠道会话实测。缺口已在 `t28-settings-notes.md` / `t29-smoke-notes.md` / `f4-qa.md` 逐条声明。
**方案文档**: [workflow/done/261102-移除omo耦合与提示词替换.md](workflow/done/261102-移除omo耦合与提示词替换.md)（**已归档**）
**runtime**: `.agentdocs/runtime/261102-移除omo耦合与提示词替换/master_plan.md`
**核心判定**: ① **MCP 层零能力缺口** —— `ast_grep` 已有原生 `ast_grep_search`/`ast_grep_replace`（`tool-definitions.ts:200-201`），`context7` 本就有「不引入」结论（`builtin-mcps.ts:16-19`），其余 5 个 native alias 本就复用原生 server；② **协议层能力重叠** —— `subagent` 已在模型可见列表且含同款选型指引，`call_omo_agent` 唯一实质差异是运行期白名单（`delegation.ts:99-113`）；③ **提示词层仅 3 处纯文案**（`tool-parameters/admin.ts:57`、`command-templates.ts:89`、`start-work.ts:152`），提示词资源层（agents/skills md + `prompt/`）零耦合。
**批次划分**: A（adapter 摘除 + 文案替换 + 存量迁移，0.5~1 人日，可独立回滚）／B（`call_omo_agent` → `subagent` 收敛 + `Agent` 呈报名重映射，2~4 人日，含权限语义变更，需 D1/D2）。
**高风险项**: 委派白名单静默放宽（R-01）、三处手写集合缺 `subagent` 的既有缺陷（R-02；`prometheus-md-only.ts:23` / `task-resume-info.ts:12` / `stream.ts:1445`）、存量配置被归一成可 spawn 的 `openawork-virtual-omo` stdio（R-03）、误删 task 共用的 `buildDelegatedChildClientRequestId`（R-04）。
**明确保留**: `workspace-ignored-dirs` 的 `.omo`（否则 965 个 `run-continuation/*.json` 涌入索引）、前端 `SUBAGENT_TOOL_NAMES` 的 `call_omo_agent`（历史名兼容，删了老会话子代理卡片会失去「打开子会话」）。

### 🔄 250115-修复设计缺陷优化方案

**状态**: **代码实施阶段已收口，剩余为待决策项**（2026-11-01 R-01～06；2026-11-02 复查 V-01～06；剩余工作 W-01～09）
**最新落地（含 2026-11-02 剩余工作）**：cron 超时占位保持到真实结束、执行记录 upsert+裁剪同一事务；MCP 派生失败在全局 allow/yolo 之前硬拒绝；审批状态/审计/grant 共同事务且文件镜像失败不阻断续跑；权限决策审计新增 15 项可枚举理由与稳定标识（自动放行不记成用户批准）；错误辅助器安全结构化日志；浏览器安装单飞、总超时覆盖准备+下载及状态 URL 脱敏；流式 TTL 到期改为可观测；channel 真实读取/只读展示、expired 正确映射；任务页刷新收敛为 `useSchedulesPage`。
**最新验证（第十二轮后）**：Web **664 文件 6761 例通过、exit0、0 次 teardown 错误**；网关单元见下方收口数字；**两侧 `typecheck` 均 0 错误**（此前范围外的 skill-registry 既有错误已被其他任务修掉）；**根级 `bun run lint` **0 错误 exit0**（此前那处范围外 `verify-claude-first-tools.ts` 已不再复现）；`check:fastify-alignment`/`check:docker-versions`/`check:gateway-binary` 与锁文件 `--frozen-lockfile` 均通过。`preflight` 现仅剩**格式门**失败，且失败文件全部与 HEAD 一致或属并发任务（仓库既有状态，非本方案回归）。
**T-13 分阶段进展**：`stream.ts` 3450 → **3117**（阶段 1 抽 replay/agent-resolution −287；阶段 2 抽 prompt-assembly −47；R-11 索引校正 +3）。已按 **D-06** 将 250 行目标调整为「目标量级 1500～2000」——低风险簇已耗尽，剩余为 `execution` IIFE 的 1086 行线性执行体。
**本轮另修复两处伪完成/过期文档**：`EXECUTION_SUMMARY.md` 的成功标准原被整体勾成 `[x]`（多项实测未达成，已逐项按实测重标并挂 D-02/D-03/D-06）；`README.md` 原写「待批准启动」与实际不符（已改为已获批执行中 + 文档分类）；`PROGRESS.md`/`LIVE_DASHBOARD.md` 自称"实时"但为 2025-01-15 快照（已加历史标记）。**原则：历史记述不改，只修会误导当下判断的表述。**
**T-28 已补齐读侧**：`GET /sessions/:sessionId/permissions/decisions`（会话级、`ownsSession` → 404 同文案不泄露、`limit` 默认 50/上限 200、`beforeId` 游标、`id DESC`、`reason` 历史行 null 原样透出、严格只读）。**边界**：暂无 UI 消费方，经 API 可读；「所有门禁必经的统一裁决中心」按 D-01 不实施。
**T-23 已实现（任务专用 SSE）**：网关 `GET /cron/events` 用户级推送（`?token=` 鉴权、`createSseClientChannel` 幂等拆除、按 `userId` 过滤、25s 心跳）+ 模块级事件总线 + **9 值 reason**（含 `run_skipped`/`schedule_error`）；web 侧改为 SSE 驱动（300ms 去抖 → 静默重拉），保留断连降级 15s 轮询与「页面激活 + 文档可见」门控。**已知边界**：无 `Last-Event-ID` 增量续传（靠降级轮询 + 重连保证最终一致）、代理长断连未真机验证。
**并行开发的教训（本轮实证）**：轮询「笨但全」、SSE「快但须显式枚举所有写路径」——两端各自正确仍可能漏覆盖，**必须把新旧机制的覆盖面做差集**才能发现缺口（本轮据此查出 `delete_after_run` 自动删除/跳过执行/建臂失败三处未发布，其中前者会导致一次性任务永久滞留）。
**前轮新增优化**：① 窗口事件订阅（含 `composer-reference`）按 `isPageActive` 门控——**属性为防御性/一致性修复**：`getRouteCacheKey` 只取路径首段且路由只有一个 `/chat`，故多实例并存**当前不可达**，**不得**记为线上 bug 修复；② 任务页轮询按「页面激活 **且** 文档可见」门控——此项**真实可达**，已修（R-05；该门控在第九轮被 T-23 保留）。
**共享工作区注意**：门禁变红未必是本方案回归——先用 `git diff --quiet HEAD` 判归属、核对缺失符号与失败文件集合，再决定是否动手；本轮曾遇并发任务边改边跑导致 12 例失败与 2 处类型错误，约 1 分钟后自愈。
**遗留**：F-03b 跨资源（库内 + 工作区文件 diff）整体原子架构上不可行、F-06 优先级/pending 队列属产品语义变更需先决策、F-08 大装配层（实测 2026-11-02：ChatPage **3612** / stream.ts **3114** / stream-runtime.ts **1487** 行）拆分需按既有前置方案分批——ChatPage 已按 **D-03** 登记组装层例外，stream.ts 已按 **D-06** 改为「持续分阶段下降，目标量级 1500～2000」（阶段 1/2 已由 3450 降至 3114）、跨实例隔离与真实多端验收未完；强取消未实现，永久挂起任务保留隔离占位。
**方案文档**: [workflow/250115-修复设计缺陷优化方案.md](workflow/250115-修复设计缺陷优化方案.md)  
**概述**: 三阶段修复 11 个设计缺陷（P0: ChatPage 拆分；P1: stream.ts 分层 + 错误处理 + 定时任务 API；P2: 持久化 + 权限 + 并发）  
**时间估算**: 20 个工程日（4 周）  
**关键路径**: P0（1 周）→ P1（2 周）→ P2（1 周）  

---

## 已完成的任务

- Orca 借鉴实施计划：[已归档方案](workflow/done/261214-Orca借鉴实施计划.md)（**✅ P0/P1/P2 全部完成并归档（2026-12-15）**；REV 行级审查评论、CHK checkpoint、MOB 移动端审批/提问（真机验收待做）、DOC 文档校准、POOL 任务池只读聚合、LOCK 跨会话写冲突防护、WT worktree 导入/自动创建、HOST 多 host 选择器、COMPARE 只读对比+隔离竞赛、BOT MVP、SKILL `oaw` skill 全部落地；定向测试与 typecheck/lint/Prettier 通过。后续可选对齐见 `docs/architecture/orca-benchmark.md` §8）。runtime：`.agentdocs/runtime/261214-Orca借鉴实施计划/master_plan.md`

- 策略文件写保护：[详细调整方案](workflow/done/261202-策略文件写保护.md)（**Full orchestration score 6**；已实测确认 `.agentignore` 与 `.openawork.permissions.json` 可被 `edit` 工具与 `bash` 重定向改写（均已回滚），构成持久化提权。方案为应用层双层：**L1** 新增 `assertNotPolicyFilePath` 接入 5 个写工具 + 补 `ast_grep_replace` 缺失的 `shouldProtect`；**L2** 加载期指纹检测兜底 bash。8 阶段 / 29 任务，**Phase 1-7 已全部交付并验证**：**L1 工具层** = 新建 `packages/agent-core/src/filesystem/policy-files.ts`（`realpath` + basename 精确匹配 + 文案唯一来源）+ `edit-tools` / `multi-edit-tool` / `apply-patch-tools` / `workspace-tools` / `ast-grep-tools` 五处守卫（最后一处同时补上原本缺失的 `shouldProtect` 读保护语义）；**L1 路由层** = `routes/workspace.ts` 7 处写/删/移/回滚端点统一 `policyFileWriteDenial` + `routes/workspace-batch-delete-routes.ts` 逐条 `ok:false`（不整批失败）；**L2 加载期指纹** = `workspace/policy-file-fingerprint.ts`（`size + mtimeMs + sha256` 对账，查不到 agent 写审计即视为用户合法编辑）+ `workspace/guarded-permission-rules.ts`（命中降级 `ask`）+ `session/policy-tamper-notification.ts`（`actionable` + `dedupeKey=policy_file_tampered:<workspaceRoot>`，自带 `acted` 收口）+ 新表 `workspace_policy_fingerprints`。**Phase 7（文档收尾）已完成**：方案文档已回填（含复查缺口）、本文档归档至 `done/`、`AGENTS.md` 95–97 行登记不变量。复查阶段又追出并修掉 **3 个缺口**：`workspace_review_revert`（工具版）可 `git restore` 回 `.agentignore`（`assertWritableWorkspacePath` 校验的是工作区**根**而非目标文件）、`lsp_rename` 的写盘路径来自 LSP 响应（新增 `assertNotPolicyEditPath` 接入 6 处）、`expireActionableNotificationsForSession` 会误清篡改提醒（SQL 加 `event_type <> 'policy_file_tampered'`）。测试证据：**新增 59 例全绿** = 16（agent-core 判据 `policy-files.test.ts`）+ 15（工具层端到端 `policy-file-write-protection.test.ts`，含 review_revert 3 例）+ 10（路由层端到端 `policy-file-route-protection.test.ts`）+ 18（L2 `policy-file-fingerprint.test.ts`，含通知收口 2 例）；gateway `typecheck` 0 错、ESLint exit 0、Prettier 干净，`workspace-routes.test.ts` **61 例无回归**。全量 `preflight` 未跑（工作区有大量与本方案无关的在途改动，结果无法归因）。另有 **1 例与本方案无关的既有失败**——`tool-sandbox-permission-ladder.test.ts` 断言 `custom` 而实现已改为 `unclassified`，**已于 2026-12-02 修复**（断言过期，改为 `unclassified`；该文件 61 例全绿））。runtime：`.agentdocs/runtime/261202-策略文件写保护/master_plan.md`
- 会话压缩后续优化：[实施方案](workflow/261130-会话压缩后续优化方案.md)（**P1–P3 全部交付**：P1 设置 API / web-client / Connection UI；P2 实测锚点增量估算（`stream-model-round.ts` 轮末走 measured anchor + 增量估算，provider 无 usage 时标 estimated）；P3 held 摘要预生成（`compaction/held-summary-cache.ts` + `held-session-compaction-cache.ts`，只读不落库 / 签名四字段 / 提交后 invalidate）。runtime `master_plan.md` 的 A–D 四项均 ✅；`AGENTS.md` 已登记「held 摘要预生成」小节）。
- 多端实时同步补全：[详细实施方案](workflow/261128-多端实时同步补全实施方案.md)（**Web / 桌面端 / 移动端逐端已核**：Web 与桌面端三批全生效（桌面端直接复用 Web 的 `ChatPage` 源码）；移动端补上 ② `user_message` 消费（原 `dispatchChunk` 无分支→静默丢弃），① attach 在移动端不适用（无 attach 路径）、③ 待发队列移动端本就没有。串行收口另修掉 `persistStreamUserMessage` 返回正文而非主键、`applyStreamUserMessage` 认领守卫过宽两处真实缺陷。门禁：四个 verify 脚本全 ok、web 816 文件 / 8404 例、gateway 814 文件 / 7438 例、mobile 19 文件 / 334 例、三端 typecheck 0 错、prettier 与 eslint 干净）。
- 会话删除性能优化：[实施与验证](workflow/261118-会话删除性能优化.md)（索引子树查询、有界停流、可恢复磁盘清理）。
- 消息字符上限动态配置：[交付记录](workflow/done/261114-消息字符上限动态配置.md)（已完成；设置 → 连接；默认 32768、范围 1024～200000；数据库邮箱匹配 ADMIN_EMAIL 才可写；外部动态校验与内部续跑结构校验分离）。
- 内置提示词工程化：[扩展实施记录](workflow/261130-内置提示词工程化.md)（工程化基线已完成：14 个主对话/系统策略 + 60 个角色/专用提示词，共 74 条；34 条离线行为场景 + 1 条负向控制；相关测试 134 项、定向 ESLint / Prettier 与 gateway typecheck 通过。未运行真实模型 A/B 评测；角色提示词实际效果仍需后续评估）。**2026-12-04 基线同步**：`routes/dialogue-mode-prompts/shared.ts` 的指令优先级段扩写并新增「提示注入与不可信内容」四条（有意改动），`dialogue.clarify` / `dialogue.coding` / `dialogue.programmer` / `shared.instruction-priority` 四条 reviewed 基线由 `1.0.0` 升 `1.1.0` 并同步 sha256；`built-in-prompt-catalog.test.ts` 全绿（该守卫的作用就是「改了正文必须显式抬版本」）。
- 自动压缩超时与恢复修复：[交付记录](workflow/done/261118-自动压缩超时与恢复修复.md)（30 文件 / 270 项回归、网关构建与类型检查、ESLint / Prettier 通过；独立复审无阻断）。

### 自动压缩维护约束（2026-11-18）

- 总截止时间必须覆盖插件等待与 PTL 重试；自动摘要失败和取消不得推进历史边界，取消不得累计冷却失败。PTL 降级必须覆盖原消息范围，禁止截半后宣称全量摘要。
- completed reservation 重放必须读取当前会话元数据并检查边界；overflow 续跑依据恢复成功，LLM 冷却不可阻断本地恢复。手动无新增内容是正常完成，计数为 0。

- 工具调用可视化收尾：[交付记录](workflow/done/261115-工具调用可视化收尾.md)（Skill Markdown/资源/加载状态、list 渐进加载、patch 空行保真；Web 7356 项、浏览器 848 项通过）。Skill 名称按非空 name → skill → 历史 skillId，成功只表示指令已加载；补丁省略 @@ 时首条正文仍需开启隐式片段并保留后续裸空行。

### ✅ 261103-Agent 管理页与技能页布局落地（方案 A + B） - `/agents` 改控制台三栏、`/skills` 改三栏内联详情（2026-11-03 完成并归档）

**状态**: ✅ **全部完成并归档**（真机走查同批完成；无阻塞项）。门禁：`prettier --check` 全过、`eslint`（React Compiler）**exit 0**、`tsc`（整个 `apps/web`）**0 错误**、**本次范围内定向 vitest 16 文件 157 用例全绿**、网关侧 agent 相关 **11 文件 63 用例全绿**。真机走查：真实 Chromium（agent-browser 自带 Chrome 156）+ mock 网关，**8 档视口 × 暗亮主题**，`agent-browser errors` 空。**归属判定（差集口径）**：最终状态下 web 全量 7 文件 / 27 用例失败，全部落在他人并行编辑范围（chat/media、layout/fusion、stores/ui-state、hooks/editor、team 预览），非本次改动文件；交付途中曾全绿跑过全量（693 文件 7091 用例）。
**方案文档**: [workflow/done/261103-Agent管理页与技能页布局落地（方案A+B）.md](workflow/done/261103-Agent管理页与技能页布局落地（方案A+B）.md)（**已归档**）
**走查可复现**: `demo/layout-demos/walkthrough/mock-gateway.mjs`（已入库；截图属本地产物，见 `.agentdocs/runtime/261103-Agent管理页与技能页布局落地/evidence/screenshots/`，按 `.gitignore:56` 不入库）
**选定方案**: Agent = **A 控制台三栏**（`demo/layout-demos/agents-a-command-console.html`）；技能 = **B 三栏内联详情**（`demo/layout-demos/skills-b-split-detail.html`）；六方案对比页 `demo/layout-demos/index.html`。
**落地**: 新增共享控制台表面 `apps/web/src/styles/console-surfaces.css`（59 个 `console-*` 类，依据 `apps/web/AGENTS.md:118`「2 个及以上页面重复的 UI 片段必须提取共享」）；`AgentsPage.tsx` 479 → **398 行** + 9 个视图/纯函数模块，`SkillsPage.tsx` 876 → **596 行** + 7 个模块；删除 `AgentsPageSections.tsx`（1119 行）与 `skills-installed-section.tsx`；两页 CSS 由 1459 行降到 1114 行且不再有两套平行控件。数据契约零改动（`createAgentsClient` / `useSkillsApi` / `useInstalledSkills` 原样复用，`shared` 与 `shared-ui` 导出未动）。
**真机走查发现并修掉 3 处（含 1 处可用性缺陷）**: ① **1181–1400px 三栏把编辑器压到 203–443px**（应用侧栏 + 内边距实测占 385px，编辑器 = 视口 − 945px）→ 两侧固定列收窄（Agent 272/264、技能 296/264）+ 三栏阈值 `1180 → 1360px`，修后 1440 编辑器 **495 / 471px**、1280/1200 走两栏；② **本地技能显示市场版本**（同 id 时列表 `v0.1.0`、元信息 `v1.6.2`）→ 新增 `mergeSkillDisplayDetail`：名称/版本/描述/分类以条目自身为准，市场详情只补充 README/权限等；③ 市场已安装条目的按钮「已安装」→ **「重新安装」**（状态词不承担动作）。
**复查修复（多轮）**: 类型筛选比对 `source` 与头部统计（按 `origin`）自相矛盾 → 统一按 `origin`；排序说明与实现相反 → 删除误导文案并测试固定契约；列表行漏挂共享 `console-row` 外壳；8 处内联魔法数字收进类；4 个多余 `export` 收回；技能搜索图标压占位符；安装来源按条目记忆避免串号。
**跨层修复（提示词覆盖，细节见 V-12）**: 客户端等于默认值的提示词按 `null` 提交；网关覆盖记录**只存与默认不同的字段**（四个字段逐字段归一），修掉「改了模型 + 提示词等于默认 → 上游升级后静默钉在旧配置」，两次变异校验确认新用例有效。
**遗留**: ① .NET 网关不支持内置提示词覆盖（`ManagedAgentCatalog.cs:133` 直接拒绝该字段），两边功能不对等，未动；② `useInstalledSkills.dismissError` 仍未接线（与旧版一致）；③ 字号仍为裸 px（仓库无字号 token）；④ 未做 axe 专项（当前 agent-browser 无 `a11y` 子命令）。
**风险**: 三栏阈值依赖应用侧栏宽度（公式：编辑器宽度 = 视口 − 945px）；`shared-ui` 的 `SkillMarketHome` / `SkillDetailPage` 在 web 侧已无消费方（按「不动包契约」处理，另行清理）；新增视图文件属并行编辑热点（本次被回退过 3 次，改后需 `grep` 复核）。

### ✅ 261103-workflows 模板响应健壮性修复 - 无校验强转导致整页崩溃（2026-11-03 完成并归档）

**状态**: ✅ **已完成并归档**（Lightweight orchestration；无阻塞）。**翻案重查**：此前把「`/workflows` 在 mock 环境下整页崩」登记为「走查环境限制」，本轮用 `console`/`errors` 抓到真实异常后确认是**真实缺陷**（非环境问题）。
**根因**: `packages/web-client/src/infra/workflows.ts:423` 把响应体**无校验强转** `as WorkflowTemplateRecord[]` → 响应非数组（空对象 / 错误包装 / 中间层截断）时坏数据进入页面 state → `use-workflow-studio.ts:101` 的 `templates.find(...)` 抛 `TypeError: templates.find is not a function` → 整页落进 `AppErrorBoundary`。
**修法**: 在取数边界校验 `Array.isArray(payload)`；不符即返回结构化失败（`ok:false` + `retryable:true` + 「工作流模板响应格式异常（预期数组）。」），页面显示错误条而不是白屏。**刻意不做静默空列表** —— 那会把「网关契约坏了」伪装成「你还没有模板」。
**验证**: 真机（mock 同条件）修复前 `templates.find is not a function` + 错误边界 → 修复后 `errorBoundary=false`、`main=1`、`h1=1`、标题「工作流工作台」、模板错误条可见、`agent-browser errors` 空；截图 `runtime/261103-workflows模板响应健壮性修复/evidence/workflows-degraded.png`。门禁：**web-client 55 文件 481 用例** 全绿、`build` exit 0（`dist` 已含校验）、apps/web `tsc`/`eslint` 0 错。
**同类盘存（未修，建议专项）**: web-client 另有 7 处对响应体做无校验 `as` —— `team.ts:1094`（`workspaces: … as TeamWorkspaceSummary[]`，与本次同形态、风险最高）、`team-phase-a.ts:690/920`，以及 `agents/commands/capabilities/team-workflows/team-handoffs`（带 `?`、下游多有 `?? []` 兜底）。
**沉淀**: 对网络响应只 `as T` 不做运行时校验，**崩点永远在下游某个数组方法**、报错栈指向使用处而非取数处；**判定「环境限制」前必须先用 `console`/`errors` 抓真实异常**（上一轮正是归因过早，差点把真实缺陷永久写进「遗留」）。
**方案文档**: [workflow/done/261103-workflows模板响应健壮性修复.md](workflow/done/261103-workflows模板响应健壮性修复.md)（**已归档**）

### ✅ 261103-落地接线复查（latestExecutions 下线 + 导出面收紧） - 「调整是否都接入使用」的全量体检（2026-11-03 完成并归档）

**状态**: ✅ **已完成并归档**。方法：**静态 4 维审计**（孤儿文件 / 导出面 / `sch-*` 类名↔CSS 双向 / hook 返回值与 props 消费，另补动作调用覆盖与 `data-*` 属性双向）+ **运行时逐项触发**（agent-browser + mock 网关，以网络请求与 `errors` 为证据）。
**方案文档**: [workflow/done/261103-落地接线复查（latestExecutions下线+导出面收紧）.md](workflow/done/261103-落地接线复查（latestExecutions下线+导出面收紧）.md)（**已归档**）
**发现的真问题（已修）**: `use-schedules-page` 的 **`latestExecutions` 是彻底无人消费的派生态**（state + 接口字段 + `runReload` 里派生 + return 出去，只有它自己的测试在断言）—— 重构把视图改为直接读 `job.lastExecution` 后就该一起删 → 已整体下线，测试断言改到真实数据路径。
**顺带收紧**: 8 个「导出但只有本文件在用」的符号（`ScheduleTone` / `ExecutionStatusDescriptor` / `ScheduleDayBucket` / `ScheduleDayGroup` / `SchedulesOverviewStats` / `SCHEDULE_DAY_BUCKETS` / `SchedulesClock` / `SessionOptionsResult`）收回为模块私有。
**体检结论（修复后全绿）**: 无孤儿文件 · 无未使用导出 · **84 ↔ 84** 类名（无缺失 / 无死样式）· hook **22 个返回值全部被消费** · 6 个动作在视图内均有调用点 · 5 个 `data-*` 属性 ↔ 5 个 CSS 属性选择器一一对应。
**运行时证据**: KPI `6/5/1/1` · 时间轴 6 条目 4 分组 + 消歧说明（时间轴下排序与密度控件隐藏）· 紧凑档 233px + `clamp=1` · 历史 5 条 + 3 个「查看执行现场」· 「最近失败」筛到 1 张卡 · **`POST /cron/jobs/job_weekly/run`**（重跑落在失败任务）+ **`PATCH /cron/jobs/job_probe`**（禁用 / 改投递 / 会话选择）· `errors` 为空。
**门禁**: `prettier` ✓ · `tsc`（`pages/misc`）0 错 · `src/pages/misc/` **8 文件 67 用例** 通过。
**可复用资产**: 审计脚本 `runtime/261102-定时任务页布局方案E落地/evidence/wiring-audit.mjs`（`node` 直接跑，改路径即可用于其它页面族）。

### ✅ 261103-全局遗留收尾（标题栏死代码 + 主题对比度回归） - 最后两项全局遗留清零（2026-11-03 完成并归档）

**状态**: ✅ **已完成并归档**（Lightweight orchestration；无阻塞）。① **死代码**：`ClassicWorkbenchTitlebar` 仅被自身测试引用（classic 布局实际无标题栏）→ 组件/测试/专属 CSS 三件套整体删除，源码零残留引用，`src/components/layout` 测试 **119 → 118 用例** 全通过。② **主题对比度回归**（8 套主题 × 明暗 = **16 档**，agent-browser 逐档 axe）：修复前 **26 个对比度节点**（本页 8 个）→ 修复后 **16/16 档 violations = 0**。
**方案文档**: [workflow/done/261103-全局遗留收尾（标题栏死代码+主题对比度回归）.md](workflow/done/261103-全局遗留收尾（标题栏死代码+主题对比度回归）.md)（**已归档**）
**证据**: `runtime/261103-应用级无障碍专项/evidence/theme-regression/{before,after}/`（前后各 16 份 axe 报告 + 终版回归脚本 + `summary-after.txt`）
**两个根因**: ① **6 套主题的 `--fg-muted` 略低于 4.5:1**（carbon-dark 3.84 最差；sunset-dark / linear-light / linear-dark / ocean-dark / sakura-dark 4.39~4.49）→ 按各主题**实测最差底色反推**新值（`#6e747e→#7c828d`、`#8a7568→#958073`、`#6a7184→#676e80`、`#7a8194→#7f8698`、`#6a8898→#708d9c`、`#8e7a88→#927e8c`，目标 ≥4.7:1，只挪亮度不改色相）；② **`.sidebar-primary-action` 彩字压在 accent 淡底上**（forest-light 4.18、nebula-light 3.75）→ 强调改由**底色 + 内描边**（`inset 0 0 0 1px var(--accent-border)`）承担、文字用 `--fg-strong`（彩字再深一档 `--accent-active` 在暗色主题会反向变差）。
**踩坑（重要）**: 主题回归必须做 **「健康度 + 身份」双校验** —— 中途有 3 档（linear-dark / nebula-light / nebula-dark）页面落进错误边界（cards=0/main=0），此时 axe 必然全 0，不校验就会把「页面崩了」误读成「对比度达标」；`getComputedStyle(body).backgroundColor` **不能**当主题身份（时序噪声大），要用该主题独有的 token（如 `--fg-muted`）。
**收尾**: 本仓登记的全部遗留项（定时任务页 4 条 + 全局 2 条）**至此清空**。

### ✅ 261103-定时任务卡片密度切换（D-02） - 卡片视图提供「舒适 / 紧凑」两档密度（2026-11-03 完成并归档）

**状态**: ✅ **已完成并归档**（Lightweight orchestration；T-01…T-05 全 ✅、无阻塞）。门禁：`prettier --check` ✓ · `eslint`（React Compiler）exit 0 · `tsc --noEmit`（`pages/misc`）0 错 · 定向 vitest **34 用例**（较前 +4）· `src/pages/misc/` 全量 **63 用例**。**真机**（agent-browser + mock 网关，1440×900）：舒适档卡宽 **312px**、紧凑档 **233px（-25%）**，提示词 2 行→1 行、倒计时 19→16px；刷新后偏好留存；时间轴视图不渲染密度控件与排序下拉；`agent-browser errors` 为空。
**方案文档**: [workflow/done/261103-定时任务卡片密度切换.md](workflow/done/261103-定时任务卡片密度切换.md)（**已归档**）
**落地**: ① `SchedulesDensity`（`comfortable | compact`）+ **卡片视图自有 props** `SchedulesCardGridProps`（密度不进公共契约——公共契约明确要求两视图完全一致，而密度天然只属于网格）；② 网格输出 `data-density`，换档全交给 CSS（组件**不写内联样式**）；③ 工具栏在排序下拉后加 `role="group" aria-label="卡片密度"`，**仅卡片视图渲染**（时间轴下不留死控件）；④ 偏好存 `sessionStorage['openAwork.schedules.density']`，白名单校验 + `try/catch` 降级「舒适」。
**踩坑**: 收紧必填 prop 会打断所有既有渲染点（视图测试 5 处 → 加 `cardProps()` 脚手架，**不放宽类型**）；偏好写进 storage 会让用例串味（`afterEach` 补 `window.sessionStorage.clear()`）；spy 必须打在 `Storage.prototype` 上。
**结清**: 至此 `261102` 的四条遗留（`CronManager` 清理 / `session` 投递选择器 / 应用级 axe 违规 / D-02 密度切换）**全部关闭**。仍需单项立项的仅剩全局项：主题 token 对比度按主题回归、`ClassicWorkbenchTitlebar` 死代码清理。

### ✅ 261103-应用级无障碍专项 - 清掉应用级 axe 违规（landmark / h1 / tablist / 对比度）（2026-11-03 完成并归档）

**状态**: ✅ **已完成并归档**（Full orchestration score **+5**；T-01…T-10 全 ✅、无阻塞）。真机 axe（真实 Chromium + mock 网关）复验：`/schedules` 与首页**目标规则全部清零**（`region` 10→0、`landmark-one-main` 1→0、`page-has-heading-one` 1→0、`aria-required-parent`(critical) 1→0，另清掉 `aria-allowed-attr` 与 `heading-order` 及 3 处对比度）；页面 `violations` 由 5 条降到 **1 条**（唯一剩余的侧栏既有按钮也已修）。结构实测 `main=1 / aside=1 / h1=1 / h2=6 / footer=1`。门禁：`tsc` 改动范围 0 错、`eslint` 3 批全 exit 0、`prettier` 通过、定向测试 **layout 119 / feedback 2 / schedules 30 / home+resources+workflows+skills 27 / misc+artifacts 87**。
**方案文档**: [workflow/done/261103-应用级无障碍专项.md](workflow/done/261103-应用级无障碍专项.md)（**已归档**）
**runtime**: `.agentdocs/runtime/261103-应用级无障碍专项/master_plan.md`；axe 报告与统计脚本在 `runtime/261103-定时任务遗留收口/evidence/axe-after-landmarks/`
**改动要点**: ① **主内容 landmark 由布局壳提供** —— `LayoutClassic`/`LayoutFusion` 的 `.outlet-content-wrap` → `<main>`、fusion 标题栏 → `<header>`、`FusionSidebar` 根 → `<aside>`；页面内一律不再用 `<main>`（`HomePage`/`ResourcesPage` → `<section aria-label>`、`ImagesPage`/`TeamPageV2` → `<div>`）；② 5 个页面 `.page-title` `span` → `<h1>`（`.page-title` 补 `margin: 0`，否则 h1 的 UA margin 撑高 44px 页头）+ 4 个 `.page-header` `div` → `<header>`；③ **`aria-required-parent` 真凶是 `TitlebarHomeButton` 错用 `role="tab"`**（它不在任何 tablist 内，`tab-list` 本身合法）→ 改普通 `button` + `aria-current="page"`，`TitlebarTabStrip.test.tsx` 5 处断言同步改 `getByRole('button', {name:'首页'})`；④ `HomeSessionSearch` 的 `input` 上非法 `aria-expanded` → 补标准 combobox 语义 `role="combobox"` + `aria-autocomplete="list"`；⑤ 版本角标（`UpdateBanner` 无更新分支）→ `<footer aria-label="版本信息">`（**不用 `aria-hidden`**，否则可点击的 GitHub 链接对读屏不可达）；⑥ 定时任务卡片 `h3` → `h2`（页头已是 h1，跳级触发 heading-order）+ CSS 选择器同步；⑦ 对比度：muted 徽章 `--fg-muted`→`--fg-default`、停用卡片去掉整体 `opacity: 0.72`（会把文字一起压到 3.18）改虚线边框、`.sidebar-primary-action` 文字 `--accent`→`--accent-hover`（4.34→达标）。
**踩坑**: JSX 注释**不能**放在 `return (` 之后、根元素之前（会 TS1005）；改标签必须连带 grep 组件 CSS 里的**标签选择器**（本次漏了 `.sch-card-title h3`）；`opacity` 表达「停用」会连带压低文字对比度。
**遗留**: `/workflows` 页在 mock 网关下整页崩溃（走查环境限制，需真实网关复验）；`ClassicWorkbenchTitlebar.tsx` 为死代码；主题 token 级对比度建议按主题做一次回归。

### ✅ 261103-定时任务遗留收口 - 删除无消费方的 `CronManager` + 投递方式改用会话选择器（2026-11-03 完成并归档）

**状态**: ✅ **已完成并归档**（Full orchestration score **+5**；T-01…T-10 全 ✅、无阻塞）。门禁：shared-ui **25 文件 227 用例**、web `src/pages/misc/` **8 文件 59 用例**、shared-ui `build` exit 0、prettier / eslint(0 error) / tsc(`pages/misc` 0 错) 全绿；真机复验 `PATCH /cron/jobs/job_probe` 200 → 列表自动刷新。
**方案文档**: [workflow/done/261103-定时任务遗留收口.md](workflow/done/261103-定时任务遗留收口.md)（**已归档**）
**runtime**: `.agentdocs/runtime/261103-定时任务遗留收口/master_plan.md`
**① CronManager 清理**: 删除 `packages/shared-ui/src/misc/CronManager.tsx`(+test) 与 `index.ts` 的 6 个类型导出（`CronManagerProps`/`CronJob`/`CronJobDeliveryMode`/`ScheduleKind`/`CronJobStatus`）；唯一真实依赖（`use-schedules-page.ts` 的 `CronJobDeliveryMode`）改用本地已有且语义相同的 `ScheduleDeliveryMode`；重建 dist 后 `dist` 中 `CronManager` 命中 **0**（mobile/desktop 零引用、`tokens` 色值仍被多处使用，均不受影响）。
**② 投递方式选择器**: `handleDeliveryChange(jobId,'session')` 不再 `window.prompt`，改为**挂起**（`pendingSessionDelivery` = {jobId, jobName}）→ `AppDialog` 承载的会话选择弹层（搜索 + 按 `updatedAt` 降序 + 无标题兜底「(未命名会话)」）→ 选中后 `confirmSessionDelivery` 才写 `delivery_target`；**会话列表懒加载**（仅弹层打开时 `GET /sessions`，避免每次进页多拉 100 条）；新建表单里手填「目标会话 id」的输入框同步替换为选择器（仍显示 id 供核对，执行器按 id 查会话）。
**顺手登记的坑**: 同一文件并行两次编辑会**丢一次写入**（本次踩到并复现）；`eval` 移除 React 管理的 DOM 会让整页落进**错误边界**；`agent-browser select` 匹配不到中文 `aria-label`（改用原生 value setter + `change` 事件）；`DialogError` 自带「操作失败：」前缀（断言要用子串）。

### ✅ 261103-handoff-store 拆分（请求键注册表 + 重试策略） - 1316 → 1162 行，离开体积预警区

**状态**: **已完成**（2026-11-03；纯代码搬迁 + 保留再导出，既有 import 与调用点零改动）
**方案文档**: [workflow/done/261103-handoff-store拆分.md](workflow/done/261103-handoff-store拆分.md)（已归档）
**来源**: `261102-移除omo耦合与提示词替换` 遗留表 L-1（`AGENTS.md`：1300–2000 行为预警区间，应主动评估拆分）
**做法**: 只拆两块**无依赖纯代码** —— 网关内部请求键形状注册表（→ `handoff/store/gateway-internal-request-key.ts`，147 行）与失败重试策略（→ `handoff/store/handoff-retry-policy.ts`，41 行）；`handoff-store.ts` 对两者保持**再导出**，8 个既有消费方（`pm2-runner` / `pm2-quality-review-reconciler` / `watcher` / `stream` / `stream-session-title` / `cron/schedule-admin-tools` / `task-wake-budget` / 守卫脚本）零改动。含 DB 查询的 `resolveSessionTurnClientRequestId` 与需迁移类型的 review-disposition 助手**刻意未拆**（登记为后续候选）。
**门禁**: handoff 8 个测试文件全绿（91 + 18 + watcher/executor 2 files passed）；请求键守卫脚本 `verify-team-turn-rollback-internal-keys` **exit 0**；`gateway typecheck` **0 error**；eslint / prettier exit 0；重构前基线 66 passed 作对照。
**副产品**: 闭环 `@openAwork/shared` **子路径导出评估 → 不实施**（全仓 0 处子路径导入、143 条 export 单入口、无需求驱动），理由与重新评估触发条件见 `workflow/done/261102-渠道能力分组规则去重.md` §七。

### ✅ 261102-定时任务页布局方案E落地 - `/schedules` 改为「概览 + 卡片/时间轴双视图」（2026-11-02 完成并归档）

**状态**: ✅ **全部完成并归档**（2026-11-02 交付 / 2026-11-03 补做真机走查；Full orchestration score **+5**；T-01…T-11 **全 ✅**、无阻塞项）。门禁：`prettier --check` 全过、`eslint`（React Compiler）0 error、`tsc --noEmit` 在 `pages/misc/**` 范围内 0 错误、定向 vitest **44 + 23 用例**通过、样式一致性 **77/77 类名一一对应**、**axe 无障碍审计本页确定违规 0**。
**方案文档**: [workflow/done/261102-定时任务页布局方案E落地.md](workflow/done/261102-定时任务页布局方案E落地.md)（**已归档**）
**runtime**: `.agentdocs/runtime/261102-定时任务页布局方案E落地/master_plan.md`；`evidence/` 内含 `mock-gateway.mjs`（含 `/sessions`，真机走查用）、`axe-report.json`、`screenshots/`（走查截图）、`wiring-audit.mjs`（可复跑的接线体检脚本）—— 真机走查已于 2026-11-03 完成，**不再是待补跑**。
**选定方案**: **E · 概览 + 卡片 / 时间轴双视图**（`docs/design/schedules-layout-demos/option-e-hybrid.html`；总览 `index.html`，备选 A/B/C/D 同目录）
**落地**: `SchedulesPage.tsx` **630 → 268 行**（装配层）；新增 `apps/web/src/pages/misc/schedules/` 16 个文件（utils + 单测、props 契约、共享原子件 + CSS、概览/卡片/时间轴各带 CSS、表单、时钟 hook、页面 CSS、视图测试）。header 分段控件切换两视图（`sessionStorage` 记忆）；概览卡 = KPI×4 + 今日 24h 执行轨道（只标未到点任务）+ 失败告警条（带「立即重跑」）；时间轴按**本地日差**分组（今天/明天/本周稍后/更晚/未排期）并显式说明「只画下一轮」。
**顺带修掉的既有缺口**: `use-schedules-page.ts` 的 `handleDeliveryChange` **早已实现但页面从未接线**（只传 5 个回调）→ 此前列表里根本改不了投递方式，本次接线；渠道任务仍为纯文本。
**未改动（2026-11-02 交付时的状态）**: `use-schedules-page.ts`（数据/动作零改动）、`shared-ui/**`（`CronManager` 保留）、网关与 `web-client` 零改动 → 当时无需重建 dist。
**⚠️ 后续已被 261103 系列改变（勿按上面这句理解当前代码）**: hook 下线了无人消费的 `latestExecutions` 并改接挂起式投递（`pendingSessionDelivery` / `confirmSessionDelivery`）；`CronManager` 及 6 个类型导出已删除、`dist` 已重建；卡片新增**密度两档**；页头改 `<header>` + 标题改 `<h1>`；`shared-ui` 的 `--fg-muted` 等 token 在 6 套主题上调过。
**关键不变量**: ① 渠道任务不渲染投递下拉（测试按 `结果投递方式` 名称查询）；② `expired` 灰字「已过期」；③ `at` 时间一律客户端本地时区（网关进程时区常为 UTC，差 8 小时）；④ 失败推到顶部；⑤ SSE/轮询「页面激活 + 文档可见」门控不变。
**偏离登记**: T-06 从「卡片只读 + 详情面板可改」改为「卡片就地可改」（渠道仍纯文本），并据此把测试查询从裸 `combobox` 收窄；新增 3 个计划外文件（共享原子件 / props 契约 / 时钟 hook）。
**真机走查（2026-11-03，T-11 完成）**: 真实 Chromium（agent-browser 自带 Chrome 156）+ mock 网关（`evidence/mock-gateway.mjs`）渲染真实 `/schedules`；暗/亮主题、卡片/时间轴、历史内联、窄屏断点逐项核对，`errors` 为空，axe 本页违规清零。**走查修掉 4 处实测问题**：轨道刻度对比度 3.48:1、筛选 chip 激活态 3.38:1、页头非 landmark（div → `<header>`）、窄内容区下「卡片视图」与「0 时」折行。
**遗留（非本任务）**: ✅ `CronManager` 清理 与 ✅「投递到会话」选择器 已在 `261103-定时任务遗留收口` 处理完毕；✅ 应用级 axe 问题（landmark-one-main / 全站 page-header 用 div / titlebar 首页按钮 role / 侧栏 region）已在 `261103-应用级无障碍专项` **清零**；✅ D-02 卡片密度切换已在 `261103-定时任务卡片密度切换` 落地 —— **四条遗留全部结清**。

### ✅ 261102-渠道能力分组规则去重 - 把前后端重复的「工具名 → 渠道能力分组」规则上移到 `@openAwork/shared`（唯一事实来源）

**状态**: **已完成**（2026-11-02；9 文件；`shared` build exit 0、两端 typecheck 0、契约断言全绿）
**方案文档**: [workflow/done/261102-渠道能力分组规则去重.md](workflow/done/261102-渠道能力分组规则去重.md)（已归档）
**评估**: `.agentdocs/runtime/261102-渠道能力分组规则去重-评估/评估报告.md`；**台账**: `.agentdocs/runtime/261102-渠道能力分组规则去重/master_plan.md`
**来源**: `261102-修复规范名subagent静默漏点` §七 架构遗留项（用户批准执行）
**做法**: 规则 / 默认值 / 归一化 / 分组键类型上移共享；gateway 侧改为**再导出垫片**，前端保留 UI 专属构造器并把 `classifyCapabilityToolGroup` 作为**同一实现的别名**；新增 `CHANNEL_CAPABILITY_TOOL_GROUP_CONTRACT` 契约黄金表（保留 `subagent` / `repo_clone` / `repo_overview` 三个历史漂移锚点），两端测试遍历它 + 断言**同一函数对象**（`toBe`），从此不可能"只改一侧"。
**形态语义显式化**: 注入开关区分「可缺省持久化形态」与「归一化形态（`Required<>`）」——前端 UI 保持字段必有，不再各自手写同名类型。
**门禁**: shared 测试 6/6；gateway 分组测试 8/8、`channels/` 整目录 **55 files passed**；`gateway typecheck` 0、`apps/web tsc` 0；web 分组测试 7/7、消费点（`ChannelSubscriptionSettings` + `channels-tab-content`）**44/44**；eslint / prettier exit 0。
**归属判定（差集口径）**: 根级 `bun run typecheck` 当前 exit 2（5 条）全部为**并行工作流在途**（`session-manager-tools.ts` mtime 23:22 的 `buildChannelSourceLine`、`agents-catalog-panel.tsx` 23:23、`ChatPage.tsx` 23:25、`use-chat-conversation-state.test.tsx` 11:35），**均非本次改动文件**。

### ✅ 261102-模式与内置角色提示词用户级覆盖 - 对话模式与内置 Agent 提示词支持用户级覆盖（2026-11-02 完成并归档）

**状态**: ✅ **已完成并归档**（T-01…T-17 全部交付；新增文件 11 个、修改 12 个；门禁 typecheck / eslint / prettier / web lint / build 全 0）
**复查（2026-11-03）**: 逐行复核 store 与路由**实现**（此前只跑测试、未读实现）后修 3 处真实问题 —— V-01 corrupt 状态下「恢复默认」不可达（幂等短路 + 按钮按 `hasOverride` 禁用双重卡死）、V-02 超长文案被路由 schema 抢先拦截致 store 文案成死代码、V-03 基础设施错误伪装成 400 且回显内部 message；另登记 V-04 文档不精确、**V-05 声称的 T-13 组件测试未交付**（已抽出纯函数 + 5 项单测补上）、V-06 `apps/web` 曾因他人在途重构整体编译不过（`AgentsPage.tsx:13` 悬空 `console-toolbar.js` + `skills-meta-panel.tsx:84` 改名漏改，**已于 2026-11-03 按用户要求修复**，修复后本任务文件 0 报错；该临时脚本随后已被其作者自行删除）、V-07 配置中字段值非法时不标 `corrupt`（静默丢弃 = 把异常伪装成「没有覆盖」）、V-08 自定义 Agent 的 `null` 防护无回归（已补 HTTP 用例）。收口后补跑 `stream-runtime` resume（3）、流式契约（19）、`shared` 包（168）均通过。再一轮复查又修 **V-09**（「恢复默认提示词」实为清空编辑器 → 改为填回默认值，顺带消除无覆盖时的空 override 写入）与 **V-10**（模式覆盖 hook 的 `save`/`reset` 缺并发门控 → 切换账号会把旧账号覆盖写进新账号视图；以「移除门控即失败于污染本身」验证缺口真实）。前端定向测试现 **18 passed**。继续检查端到端 null 语义与工具路径后，再修 **V-11**（`agent_manage` 摘要缺 `hasPromptOverride`，模型无法判断当前是默认还是已覆盖；顺带首次为工具路径补 update 用例）。本任务文件 `tsc` 0 报错（前端剩余报错属他人在途的定时任务页重构）。均按 TDD 先建失败回归再修；复验存储 13 / 路由 8 / 组件 6 / 纯函数 5 / 组装 27 / 委派 4 全绿，网关 `tsc` exit 0，web lint 与 prettier 全 0。
**跨层收口（V-12，2026-11-03，由布局任务顺带发现）**: 越层复查发现「等于默认值的配置被固化成覆盖」这一族缺陷跨客户端与网关两层，均已修并各带回归 —— ① **客户端** `pages/misc/agents-builtin-update-input.ts`：提交文本等于 `promptMetadata.defaultText` 时按 `null` 提交（等价「无覆盖」），否则「恢复默认提示词」会把默认值写成覆盖；② **网关** `services/agent-gateway/src/agent/agent-catalog.ts`：覆盖记录**只存与默认不同的字段**（`systemPrompt` / `model` / `variant` / `fallbackModels` 逐字段归一）。原先只靠 `sameAsDefault`（要求四字段全等于默认才删整条记录），「改了模型 + 提示词等于默认」会被漏掉，等上游升级后该 Agent 静默钉在旧配置上（提示词与模型同族）。网关用例 13 → 15，并做**两次变异校验**（分别禁用提示词归一、禁用三字段归一）确认新用例会红。因该功能尚未提交（`shared` 与 `agent-catalog.ts` 均为未提交改动），**无需数据迁移**。
**方案文档**: [workflow/done/261102-模式与内置角色提示词用户级覆盖.md](workflow/done/261102-模式与内置角色提示词用户级覆盖.md)
**runtime**: `.agentdocs/runtime/261102-模式与内置角色提示词用户级覆盖/`（master_plan + final_output）
**落地**: ① 模式覆盖存 `user_settings.prompt_overrides`；新增叶子模块 `prompt/resolve-dialogue-mode-prompt.ts` 统一门控，普通请求与**权限审批恢复**入口共用（恢复入口此前缺有效 Agent 抑制，本次补齐）；② 内置 Agent 覆盖复用 `agent_catalog.builtinOverrides.systemPrompt`，`hasOverrides`/`sameAsDefault`/`next.systemPrompt` 全链纳入；③ HTTP `GET /prompt-overrides` + `PUT|POST /prompt-overrides/dialogue-modes/:mode[/reset]`，内置 Agent 复用 `PUT /agents/:agentId`（`systemPrompt: null` = 恢复默认）；④ shared 契约新增 `UpdateManagedAgentInput.systemPrompt: string | null` 与 `ManagedAgentRecord.promptMetadata`（类型 `ManagedAgentPromptMetadata`）；⑤ UI：设置页 Display tab 独立「模式提示词」section（独立组件 + hook，父文件薄挂载）+ Agents 编辑器放开内置提示词、按初始值差异提交。
**行为边界**: 覆盖只改提示词文本，不改工具可见性 / 权限档位 / 审批语义；有显式 Agent 时模式提示词仍被抑制；在途请求与团队 handoff 既有快照不回溯，但**显式 task resume 会刷新快照**（本轮新证，已加回归）。
**已知取舍**: 未复用 `memory-security-scanner` 词面规则作硬拒绝器（会误拦合法提示词），改为鉴权 + 类型 + 长度 + 非法控制字符校验；模式提示词位于 stable 前缀，用户改长会推高每轮缓存成本，故设上限并在 UI 明示。
**未验证（环境限制）**: 模型是否实际遵循提示词（自动化只能证文本接线）、真实浏览器 UI 走查。

### ✅ 261013-opencode-llm 对齐上游 packages/ai - 从 v1 线 packages/llm 追平 v2.0.28（方案 A 全量）

**状态**: ✅ **已完成并归档**（2026-10-14 完成 / 2026-10-26 归档）；master_plan **46 ✅ / 3 ⚪ 登记分歧 / 0 遗留**
**归档位置**: [workflow/done/261013-opencode-llm对齐packages-ai.md](workflow/done/261013-opencode-llm对齐packages-ai.md)
**落地**: `packages/opencode-llm` 对齐上游 `packages/ai@v2.0.28`，区间增量 100% 处置（移植 / 登记分歧 / 明确排除）；新增 `protocols/venice-chat.ts` + `providers/venice.ts`（T-45）、`StreamOptions` 请求中间件（T-44）、供应商探测端点表 9→19（T-43）。
**验证**: 包 `tsc` 0 / 串行测试 **64 文件 724 用例全绿** / build 0 / prettier 全通过 / 网关 `tsc` 0 + 全量 642 通过 / 仓库级 lint 0 error。
**已登记偏差**: D-5 文本类全量实际执行 4.8%（104 文件仅移植 4 个，因网关生产可达面仅 3 条、其余无消费方）；D-4 Responses 拆分落地 2/6；对账口径改为「区间新增导出符号覆盖率」（真实待移植项 = 0）。

### ✅ 261009-tool-sandbox 拆分 - 7540 行单文件降为「薄门面 + 按域模块」

**状态**: ✅ **已交付并归档**（2026-10-09 完成 / 2026-10-26 归档）；P0/P1/P2/P4 全部完成，Phase 3 派发器按触发条件未触发
**归档位置**: [workflow/done/261009-tool-sandbox拆分方案.md](workflow/done/261009-tool-sandbox拆分方案.md)
**落地**: `tool-sandbox.ts` **7540 → 1312 行（−82.6%，拆分完成时；当前 1328 行，后续 +16）**；新增 `tools/sandbox/` 公共模块 8 个 + `sandbox/handlers/` 14 个（均 ≤1000 行）；33 个生产消费方 import 路径不变；63 项派发条件顺序逐字一致。
**验证**: typecheck / ESLint / Prettier 全绿；`__tests__/tools/` 84 文件 685 用例；delegation 专项 87 文件 628 用例（625 passed / 3 skipped）。
**说明**: Phase 3（保序 if 链收成有序表）触发条件为「Phase 2 后单文件 >1500 行」，实测 1312 未触发；未达 Gate 0 ≤1200 目标（当前 1328），如需达标再单独立项。

### ✅ 261009-桌面端灵动岛 - Tauri 多窗口浮窗实时展示 Agent 状态与网关健康

**状态**: ✅ **已交付并归档**（2026-10-09 完成 / 2026-10-26 归档）；T-01~T-13 完成 + 两轮复核修复；**遗留：T-14 三端真机手工验证待执行**
**归档位置**: [workflow/done/261009-desktop-dynamic-island.md](workflow/done/261009-desktop-dynamic-island.md)
**落地**: Rust 侧 island 窗口（创建/定位/补间/拖动/快捷键/位置校正）+ 前端 11 文件（IslandApp/pill/store/reporter/window-mode）+ 设置页开关 + 23 个单测；10-10 B2 改版（尺寸/贴顶/拖动/品牌图标）；10-12 修复 WebKitGTK 透明窗口整帧丢弃（移除 `filter`/`backdrop-filter`、`opacity: 0`→`0.01`、独立 `island.html` 入口 + `kickRepaint`）。
**验证**: `island-types` / `island-store` 31 测试通过；`tsc` 通过；WebKitGTK 最小复现程序 8 次像素统计 64.3% 稳定（修复前 0.0%）。
**遗留**: T-14 三端（macOS/Windows/Linux）真机走查：置顶居中、hover 展开、点击跳转、设置开关、`Alt+Shift+I`、网关异常红点、Linux 拖动后回位——本机无 cargo/三端桌面环境，需在目标机器执行（第一步 `cargo check`）。

### ✅ 260924-AI插件管理工具（plugin_manage）- 模型在审批下安装/卸载/启停插件与市场管理

**状态**: ✅ **全部交付并归档**（2026-09-24，Full orchestration score +5，Mode B 串行）
**归档位置**: [workflow/done/260924-AI插件管理工具.md](workflow/done/260924-AI插件管理工具.md)
**落地**: 共享逻辑抽取（`plugin/market-install.ts` 的 `installPluginFromGitHub` + `plugin/lifecycle-ops.ts` 的卸载/启停/重载，路由与工具同源零漂移）+ `plugin/plugin-admin-tools.ts`（**`plugin_manage`**，10 action：list/search/source_list/install/uninstall/enable/disable/reload/source_add/source_remove）+ 9 件套登记（权限类别 `plugin_manage` 默认 ask / `tool-category-map` 映射 / MODEL_VISIBLE + 参数描述 / TOOL_WHITELIST + 执行分支 / 权限派生器（只读免审批、变更 `scope=action:target` + `always=[action:*]`、install 预览含来源与「无沙箱」）/ 会话可见性（team·cron·channel·clarify 不可见 + 执行守卫双保险）/ 能力目录提示 / 折叠清单）+ `docs/plugins/README.md`「AI 自助管理」节。
**验证**: 模块单测 9 例（含 mock zipball 安装→激活→卸载全链路）+ 沙箱接线 5 例（install/disable/uninstall ask pending、只读免审批、yolo 归一、team 守卫）+ 派生器 4 例 + 可见性 2 例；**全量插件域 26 文件 / 256 测试全绿**；typecheck 0 / ESLint 0。
**安全**: install 仅市场来源（GitHub zipball，bounded + zip 炸弹/zip-slip 防护），**不接受模型直传本地路径**；guarded 内置插件不可停用；与 `mcp_manage_servers` / `skill_manage` 完全同构，无新增权限放宽。

### ✅ 260924-插件市场与在线安装 - GitHub 源 + 预览 + 一键安装（插件平台在线化）

**状态**: ✅ **全部交付并归档**（2026-09-25，Full orchestration score +6，Mode B 串行）
**归档位置**: [workflow/done/260924-插件市场与在线安装.md](workflow/done/260924-插件市场与在线安装.md)
**落地**: `plugin/sources-store.ts`（`plugin_sources` 表 + `owner/repo` 归一/去重）+ `plugin/github-fetch.ts`（流式 bounded 下载 + **解压前 zip 炸弹拒绝** + **zip-slip 防护**的子树提取）+ `plugin/marketplace.ts`（`openawork-plugins.json` 清单 + TTL 缓存 + 聚合搜索 + 404 根目录单插件回退）+ `routes/plugins.ts` 市场/安装路由（`/plugins/market*`、`POST /plugins/install/github`）+ web-client 6 个市场方法 + Web UI「插件市场」（`?plugin=market`：搜索/来源管理/详情 README/一键安装**信任确认**）+ `docs/plugins/README.md` 在线安装节 + harness `plugin-market-3viewports`。
**验证**: 网关插件域 **12 文件 / 73 测试全绿**（市场单元 9 + 路由 3 新增）；web 插件设置 **5 文件 / 29 测试全绿**（市场视图 8 + 深链 1 新增）；**真实 Chromium 三视口 58 断言全过**；网关 typecheck 0 / web 我方文件 0；ESLint 0；Prettier 通过。
**关键修复**: harness 375 视口抓到「失败源提示长 URL 不换行导致横向溢出」→ `overflowWrap: 'anywhere'`（确认文案/描述/仓库链接同类加固）。
**边界**: 仅 GitHub 源（HTTPS）；npm / zip 直传仍不做；私有仓库暂不支持；插件仍无沙箱（安装前显式信任确认）。

### ✅ 260924-插件系统v2完整集成方案 - 从 V1 风格 hook bus 升级为对齐 opencode v2.0.15 的完整插件平台

**状态**: ✅ **P0-P5 全部交付并归档**（2026-09-24）；**遗留：桌面 sidecar e2e 留待发布前**
**归档位置**: [workflow/done/260924-插件系统v2完整集成方案.md](workflow/done/260924-插件系统v2完整集成方案.md)
**落地**: `packages/plugin-sdk/`（`@openAwork/plugin-sdk`，Promise 主入口 + `/effect` 子路径）+ `services/agent-gateway/src/plugin/`（14 模块：hooks/registry/context/loader/config/source/watcher/state-store/storage/events/tool-registry/supervisor/installer/builtin-groups）+ `runtime/plugin-host.ts` 兼容适配层（旧签名不变、5 调用点零改动、V1 shim）+ `routes/plugins.ts` 管理 API + web-client `createPluginsClient` + Web UI「已安装插件」（`?plugin=third-party`）+ `docs/plugins/`（开发指南/迁移指南/3 示例）+ `harness/third-party-plugins-3viewports`（真实 Chromium）。
**能力**: 域化 hook（tool/session/permission，权限 hook 保持 deny-only）、插件注册工具（默认 `custom`(ask)）、事件订阅、插件级存储、声明式配置（`openawork.json`）+ 目录发现 + 热重载（digest 去重）、安装/重载/停用/启用/卸载（guarded 守卫）、内置工具组 → guarded 内部插件（T-29）。
**验证**: 网关插件域 **20 文件 / 123 测试全绿**（含存量 hook 回归 41 例逐字节保持）；Web 插件设置 **4 文件 / 20 测试**；**真实 Chromium 三视口 64 断言全过**；sidecar `import()` spike 通过；typecheck / ESLint 0 error。
**明确不做**: T-14 配置变换域（无消费者，不做投机基建）、T-15 参考库权限事件字段对齐（权限语义已分叉，无兼容收益）、npm/zip 安装；TUI/RPC 插件按 D-7 边界排除；Provider 裸 Key/权限放宽永不做。
**记忆同步**: 已写入本文件「项目记忆 → 插件平台 v2」块（架构决策 / 安全边界 / 陷阱 10 条）。

### ✅ 260924-工具展开可视化优化 - Bash 终端观感 / 文件编辑直接可见 / 批量调用子行展开（对齐 opencode v2.0.15）

**目标**：三类工具卡「点击展开」后的可视化，对齐参考实现 `temp/opencode-v2.0.15`（session-ui 的 shell / edit / write 渲染）。

**落地**：
- **统一展开面板**：`.tool-call-block-body` / `.tool-call-batch-child-detail` 从「左竖线 + 缩进」升级为有背景 / 圆角 / 内边距的面板（batch 子行用引用块形态）。
- **Bash**：单终端面板（命令行 `$` + 完整多行 `pre-wrap` + cwd + 复制图标 → 输出区 stderr danger 左线 + stdout，max-height 288）＋ `running` 等待态（「运行中，等待输出…」+ 闪烁光标）＋ batch 子工具实时输出自动贴底；移除 badge 汇总与「显示全部/较少」按钮（对齐参考的干净终端块）。
- **文件编辑 / 写入**：文件卡头 = 文件图标 + 目录（弱化、左侧截断）+ 文件名（强调）+ `+N / -M`（成功/危险色）；`UnifiedCodeDiff` 新增 `hideHeader`；diff 直接可见；`fileEdit` 类别**默认展开**（persist v7→v8 一次性迁移，设置页可单独关闭）。
- **批量调用**：子行 chevron 常驻（展开态旋转 + accent）；修 `--text-1` 未定义 token；运行中 4px 进度条（失败转 danger）；子行展开以 `embedded` 渲染嵌套卡（隐藏自身 header，inline 卡隐藏整行且不展示入参）。
- **验证**：`harness/tool-expansion`（5 用例 × 三视口 + 运行态）**57/57 全绿**（基线 18 条红）；web 534 文件 / 5296 测试、shared-ui 22 文件 / 175 测试、两包 typecheck、prettier 全过。

### ✅ 260924-插件技能MCP管理界面重构 - 设置插件 / 技能市场 / MCP 三处视觉+信息架构+代码拆分
**状态**: ✅ 已交付并验证（2026-09-24，Full orchestration score +6，Mode B 串行）
**归档位置**: [workflow/done/260924-插件技能MCP管理界面重构.md](workflow/done/260924-插件技能MCP管理界面重构.md)

**成果总结**:
- ✅ **设置 → 插件**：`plugins-tab-content.tsx` 1088 → 427 行，改为注册表驱动外壳（新增 `plugin-registry` / `plugin-nav` / `plugin-detail-header` / `plugin-tool-summary` / `image-generation-plugin-panel`）；每个插件重复的「Tool 状态 + 参数 chip + 执行边界」四卡结构删除，参数压成单行、长文案收敛为 `requirement`；导航 240→200px 且描述移入页头。
- ✅ **MCP**：新增 `McpServerManager`（配置 + 运行状态合并单列表，行 = 状态点 + 名称/ID + 徽章 + 工具数 + 开关/重试/编辑/移除；编辑行内展开、新增按需展开）；`MCPServerList` / `MCPServerConfig*` 保持 props 兼容并抽出 `mcp-status-display` 与 `McpServerEditorFields`；设置侧 MCP 面板与 Web 搜索面板共用新列表，搜索面板 423 → 85 行（删 KPI 卡与路径卡）。
- ✅ **技能**：`/skills` 删除 Hero 统计卡与「技能工作区」工具条卡，页头一行；已安装改单列紧凑列表 + 注册源折叠；`InstalledSkillsManager` 5 列表格 → 紧凑行（token 化、hover/focus、二次确认）；`SkillMarketHome` / `RegistrySourceManager` / `SkillDetailPage` / `InstallProgressUI` 去硬编码色值与卡片套卡片。
- ✅ **同源数据流**：新增 `useInstalledSkills`（`/skills` 与设置内技能面板共用）与 `use-skills-api`（SkillsPage 876 → 510 行）；`skills-plugin-panel.tsx` 257 → 72 行；`SkillsPageSections.tsx` 删除。
- ✅ **验证**：shared-ui 22 文件 / 175 例；apps/web 插件域 11 例；apps/web 全量 5280/5281（唯一失败为团队图谱布局并发假失败，隔离复跑全绿，与本任务无交集）；双端 typecheck、ESLint、Prettier、web 生产构建通过；真实 Chromium 三视口（375/768/1280）`verify-plugin-manager-3viewports.ts` **52 通过 / 0 失败**。
- 📌 **踩坑沉淀**：harness 容器必须 `grid-template-columns: minmax(0, 1fr)`（否则 min-content 撑开轨道掩盖组件溢出）；`:focus-visible` 断言前必须先建立键盘模态；同名按钮导致测试选择器歧义。

### ✅ 260924-团队工作区管理工具（team_workspace_manage，域四之二 / 四域顺延项）
**状态**: ✅ 已交付（2026-09-24，Full orchestration score +4，Mode B 串行）；全量回归存在**外部在途阻塞**（非本任务）
**归档位置**: [workflow/done/260924-团队工作区管理工具.md](workflow/done/260924-团队工作区管理工具.md)

**成果总结**:
- ✅ **存储层抽取**：新增 `team/team-workspace-store.ts`（row 映射 + list/get/create/update/delete + roster 归一），`routes/team.ts` 的 5 个 workspace handler 改为调用——路由与工具同源；**路由回归 15 例全绿**。
- ✅ **工具**：`team_workspace_manage`（list/create/update/delete）；list 免审批、变更 ask（按动作隔离）；归属校验；审批预览展示名称/可见性/成员数/工作根。
- ✅ **授权面校验**：roster 的 `skillIds` 必须命中内置/已安装技能，`mcpServerIds` 必须命中 `loadConfiguredMcpServersForUser` 合并列表；「输入非空但槽位未过校验」显式报错（新增 `countValidMemberSlots`，**拒绝静默回退默认编制**）。
- ✅ **双重防线**：team/cron/channel 不可见 + 执行守卫拒绝；能力目录第六条提示。
- ✅ **验证（本任务口径）**：模块 13 例 + 沙箱 4 例 + 路由回归 15 例 + 派生器/可见性增例全绿；双端 typecheck exit 0；ESLint/Prettier 通过。
- ⚠️ **外部在途阻塞（非本任务）**：全量回归唯一失败文件为 `src/__tests__/message/tool-output-context-budget.test.ts`（5 例）——该文件只导入 `src/message/**`，而这些正是**另一会话的在途改动文件**（`message-to-model-messages.ts` / `message-v2-adapter.ts` 等，本任务从未触碰）；其余 **579 文件通过**。待其收敛后建议复跑全量确认整体绿。
- 📌 **踩坑沉淀**：`routes/team.ts` 闭包内已有同名本地 `getTeamWorkspaceForUser`（返回原始 row），会遮蔽新导入的 store 函数——已改导入别名修复，教训写入「已知陷阱」。

### ✅ 260924-自定义 Agent 管理工具（agent_manage，域四之一）- AI 在审批下维护自定义 Agent
**状态**: ✅ 已交付并验证（2026-09-24，Full orchestration score +4，Mode B 串行）
**归档位置**: [workflow/done/260924-自定义Agent管理工具.md](workflow/done/260924-自定义Agent管理工具.md)

**成果总结**:
- ✅ **工具**：`agent_manage`（list/create/update/delete/reset）；list 免审批、变更 ask（按动作隔离）；输出含 label/model/enabled/systemPrompt 预览。
- ✅ **同源复用**：`routes/agents.ts` 导出 `createManagedAgentSchema` / `updateManagedAgentSchema` / `mapAgentCatalogError`，工具与 HTTP 路由共用校验与中文错误文案；内置 Agent 只允许改模型配置、不可删除（catalog 既有语义）。
- ✅ **双重防线**：team / cron / channel 不可见 + 执行守卫拒绝；能力目录第五条提示。
- ✅ **验证**：网关干净全量 **576 文件通过 + 1 skipped / 4487 用例通过 + 3 skipped（exit 0）**；agent 域 6 文件 / 117 例全绿（含路由回归）；双端 typecheck、ESLint、Prettier 全通过。
- ⏸️ **团队工作区工具顺延**：`team_workspace_manage` 需先抽取 `team/team-workspace-store.ts` 并重构 `routes/team.ts` 5 个 handler，且 roster 的 skills / MCP 绑定是授权面（需逐项白名单校验）——已在「未完成」区登记为独立待办。

### ✅ 260924-定时任务持久化与 schedule_manage（域三）- cron 重启不丢 + AI 审批下管理定时任务
**状态**: ✅ 已交付并验证（2026-09-24，Full orchestration score +4，Mode B 串行）
**归档位置**: [workflow/done/260924-定时任务持久化与工具.md](workflow/done/260924-定时任务持久化与工具.md)

**成果总结**:
- ✅ **持久化（B-1）**：新增 `cron_jobs` + `cron_job_executions`（按任务保留 200 条）；`cron/cron-store.ts` 提供任务 upsert/delete/装载、执行历史 upsert+裁剪、**重启中断标记**（残留 running → failed）；`CronScheduler` 增加可选 `CronSchedulerPersistence` 钩子 + `restoreJobs()`（既有单测零影响）；`index.ts` 新增 boot 步骤 `gateway.cron-restore`；`/cron/jobs/:id/history` 改读持久化历史（重启后可查）。
- ✅ **工具（B-2）**：`schedule_manage`（list/add/update/remove/enable/disable/history）；list/history 免审批、变更 ask（按动作隔离）；归属校验只操作本人任务；**cron 会话禁止管理定时任务**（防自我复制），team/channel 拒绝；审批预览展示调度类型/表达式/时区/prompt 片段。
- ✅ **模块环规避**：调度器改为动作执行时动态导入（静态导入会把 agent-handler → stream-runtime 拉进工具定义模块图并形成反向引用环）。
- ✅ **验证**：网关干净全量 **574 文件通过 + 1 skipped / 4466 用例通过 + 3 skipped（exit 0）**；cron 域 13 文件 / 132 例全绿（含 B-1 13 例、B-2 14 例、既有回归）；agent-core permission 34 例绿；双端 typecheck、ESLint、Prettier 全通过。
- 🔍 **复查修项（2026-09-24）**：① update 可静默改成「永不触发」（结果态调度一致性校验）已修；② add 接受过去 `at` / 过小 `every` 已修（未来时间 + ≥1000ms）；③ 删除任务留下孤儿执行历史已修（级联删除）；④ 审批预览补齐执行环境（working_folder/session_id/agent/model/投递）并对 working_folder 增加会话工作区校验；均已补回归。
- ⚠️ **已知边界（v1）**：cron 表达式解析仍是「下一分钟」近似（原有行为）；过期 `at` 任务不自动清理（仅 `delete_after_run` 生效）。

### ✅ 260924-技能管理工具（skill_manage）- 让产品内 Agent 在审批下安装/卸载/启停技能
**状态**: ✅ 已交付并验证（2026-09-24，Full orchestration score +4，Mode B 串行）
**归档位置**: [workflow/done/260924-技能管理工具.md](workflow/done/260924-技能管理工具.md)

**成果总结**:
- ✅ **前置重构**：新增共享存储层 `skill/skill-installed-store.ts`（安装 upsert / 卸载单事务级联清理 / 启停 / 列举 / 损坏行容错），`routes/skills.ts` 改为调用并导出 `createRegistryClient`——路由与工具同源，安装语义不复制；路由回归 12 例保持全绿。
- ✅ **工具**：`skill_manage`（list/install/uninstall/enable/disable）；`list` 只读免审批（含启用态、声明权限、`hasMcp`），变更类走 **ask**，永久允许按动作隔离；安装仅支持已配置注册源，`github:` / `claude-marketplace:` 前缀 v1 引导设置页。
- ✅ **安全面**：安装结果回传 `declaredPermissions` 与 `hasMcp`（内嵌 MCP = stdio 命令执行），供模型向用户交代；审批预览展示 skillId + 来源。
- ✅ **双重防线**：team / cron / channel 不可见 + 执行守卫拒绝（与 MCP / 记忆共用可见性 helper）。
- ✅ **验证**：网关干净全量 **570 文件通过 + 1 skipped / 4430 用例通过 + 3 skipped（exit 0）**；模块测试 10 例（真实内存 SQLite，仅注册源客户端 mock）+ 沙箱接线 4 例 + 路由回归 12 例 + 派生器/可见性增例全绿；双端 typecheck、ESLint、Prettier 全通过。
- ⚠️ **已知边界（v1）**：不做技能搜索（路由四路合并抽取风险大）；github / Claude 市场来源不支持工具安装；不做注册源管理。

### ✅ 260924-记忆管理工具（memory_manage）- 让产品内 Agent 在审批下维护用户长期记忆
**状态**: ✅ 已交付并验证（2026-09-24，Full orchestration score +4，Mode B 串行）
**归档位置**: [workflow/done/260924-记忆管理工具.md](workflow/done/260924-记忆管理工具.md)

**成果总结**:
- ✅ **工具**：`memory_manage`（list/add/update/delete）；`list` 只读免审批（search/type/enabled 过滤、长 value 截断），变更类走 **ask** 审批，永久允许按动作隔离（`<action>:.*`），审批预览展示 key/type/value 片段。
- ✅ **安全**：写入前复用 `scanMemoryWriteContent`（与 `/memories` 路由同规），注入载荷拒绝且不落库；`source` 固定 `manual`（schema 不接受该字段，防伪造 auto_extracted/api）。
- ✅ **唯一键预检**：`memories` 表 `(user_id, type, key) WHERE enabled=1` 唯一索引 → add/update 写库前用 `findEnabledMemoryByTypeAndKey` 预检并给出可读冲突提示。
- ✅ **双重防线**：team / cron / channel 不可见 + 执行守卫拒绝（与 MCP 共用 `isSelfServiceManageToolEnabledForSessionMetadata` 判定 helper）。
- ✅ **提示词**：能力目录注入通用化（MCP + 记忆两条提示，仅对可见会话）。
- ✅ **验证**：网关干净全量 **568 文件通过 + 1 skipped / 4411 用例通过 + 3 skipped（exit 0）**；模块测试用**真实内存 SQLite**（不 mock 业务链路）14 例 + 沙箱接线 4 例 + 派生器/可见性增例 5 例全绿；双端 typecheck、ESLint、Prettier 全通过。
- 🔍 **复查修项（2026-09-24）**：① `update {enabled:true}` 撞键预检遗漏（只在改 type/key 时检查 → SQLite 约束错误裸抛）已修；② `add` 的 `enabled:false` 被静默忽略已修——`CreateMemoryInput` 支持创建停用态（唯一索引下「先建再停」不可行）；均已补回归。
- ⚠️ **已知边界（v1）**：不写团队知识记忆（`teamWorkspaceId`）；记忆设置（`/memories/settings`）仍由设置页管理；不做自动抽取触发。

### ✅ 260924-MCP自助管理工具 - 让产品内 Agent 在审批下添加/修改 MCP
**状态**: ✅ 已交付并验证（2026-09-24，Full orchestration score +4，Mode B 串行）
**归档位置**: [workflow/done/260924-MCP自助管理工具.md](workflow/done/260924-MCP自助管理工具.md)

**成果总结**:
- ✅ **工具**：新增 `mcp_manage_servers`（list/add/update/remove/enable/disable），复用 `mcpServerConfigSchema` 同规校验；写 `user_settings.mcp_servers` 后立即 `retryMcpConnectionForUser` 探活，**下一轮即可用扁平 MCP 工具**。
- ✅ **权限**：新增 `mcp_manage` 类别（默认 ask）；`list` 只读免审批；永久允许按动作隔离（`<action>:*`），避免一次「永久允许」放行全部 MCP 管理动作。
- ✅ **内置保护**：system builtin（websearch / grep_app）禁止模型覆盖端点（只能启停 / disabledTools）；protected virtual-adapter（codegraph / git_bash / lsp / omo）只落管理字段，端点由 runtime 提供。
- ✅ **密钥双向脱敏**：list 不回显 url/headers/env；连接错误统一把 URL 折叠为 origin+pathname（防 query 中的 API Key 回流会话历史）；内置条目构造不落 runtime 注入的 header（如 `EXA_API_KEY`）。
- ✅ **双重防线**：team / cron / channel 会话既不可见（`session-tool-visibility`）也在执行层被守卫拒绝——**team 后台会话即使被权限层自动免审批仍会被拒**（沙箱接线测试锁定）。
- ✅ **提示词**：未新增系统提示词章节（避免模式提示词预算回归），改为能力目录注入一行指引，且仅对工具可见的会话生效。
- ✅ **验证**：网关干净全量 **566 文件通过 + 1 skipped / 4388 用例通过 + 3 skipped（exit 0）**；agent-core 48 文件 / 589 用例全绿；双端 typecheck exit 0；改动文件 ESLint 0 error、Prettier 全通过；新增测试 33 例（模块 19 + 沙箱接线 4 + 派生器 5 + 可见性 4 + 注册表 1）。
- ⚠️ **已知边界（v1）**：OAuth 交互授权不自动化；模型不能覆盖 system builtin 端点；team/cron/channel 不可用；`always` 永久允许只覆盖同动作类型。

### ✅ 260923-子代理数量限制设置页可调 - 并发/累计/嵌套深度用户级可调（保存即生效）
**状态**: ✅ 已交付（2026-09-23，Lightweight 模式串行实现）；网关 4355 用例、web 5243 用例全绿
**复杂度**: Lightweight（score +3；无并行收益，串行实现 + workflow 跟踪）
**归档位置**: [workflow/done/260923-子代理数量限制设置页可调.md](workflow/done/260923-子代理数量限制设置页可调.md)

**成果总结**:
- ✅ **网关**：新增 `user_settings.subagent_limits`（默认 4 / 24 / 1，护栏 16 / 200 / 8，越界收敛到边界）；新增 `task/subagent-limits.ts` 统一读取与判定（**每次派发读库 ⇒ 保存即生效、无需重启**）；历史 `subagent_depth` 仅作深度回落来源；**删除与 `subagent_depth` 叠加的链深 4 校验**（此前把深度调高也会被链深 4 拦住）；数量判定函数整体从 `tool-sandbox.ts` 迁入该模块（便于测试，`tool-sandbox` 引用导入）。
- ✅ **API**：`GET/PUT /settings/providers` 增加 `subagentLimits` 字段（缺省 = 未变更；旧前端/旧网关双向兼容）。
- ✅ **前端**：设置页「连接」tab「子代理」区域新增三项数字输入（hover / focus ring / disabled / 范围提示），随「保存默认值」一并提交；并按用户要求将该区域**前移到「模型与提供商」之前**（区域编号重排，未保存提示文案同步）。
- ✅ **验证**：网关 564 文件 / 4355 用例全绿（单独运行）· web 530 文件 / 5243 用例全绿 · gateway / web / desktop typecheck 与 gateway ESLint 全绿；新增测试 24 例（网关 15 + 前端 9）。
- ✅ **闭环他处记录的阻塞**：`task/subagent-limits.ts` 类型错误与 `subagent-depth.test.ts` 2 用例失败（在「渠道出站媒体」相关条目中被记为外部阻塞）已随本任务修复；深度上限错误文案由 `subagent_depth` 改为指向设置页。
- 📌 **行为语义**：超限仍拒绝派发（中文提示携带动态上限值）；越界值统一收敛到护栏边界；已在运行的子代理不受设置变更影响。

### ✅ 260923-渠道收尾清理第五批（QQ 入站图片 / relay enrich / 三处小修复）
**状态**: ✅ 已完成并验证（2026-09-23，3 任务 / 3 个并行代理 + 协调者）
**复杂度**: Full orchestration（score +6）
**归档位置**: [workflow/done/260923-渠道收尾清理第五批.md](workflow/done/260923-渠道收尾清理第五批.md)

**成果总结**:
- ✅ **QQ 入站图片**：`inbound-parsers/qq.ts` 的 `attachments` 中 `image/*` → `images`（URL 直映射、4 张上限、大小写不敏感）；三个 parse 函数接入，占位符逻辑零回归。
- ✅ **relay 模式 enrich**：`ChannelRelayOptions.enrich` + `handleMessage` 接入 + `manager.startRelay` 注入（双层兜底）——relay（`wsUrl` 中转）形态图片与 HTTP 入站一致支持下载。
- ✅ **Discord `listGroups` 语义修复**：guild → text channel（`type === 0`，上限 10 guild、单 guild 失败/网络异常跳过）。
- ✅ **飞书群消息 content 解析**：`{"text":"..."}` → 纯文本；非文本结构原样保留（不丢信息）。
- ✅ **weixin `pluginType` 一致性**（`weixin-official` → `weixin`）+ **`identity-mapping.ts` 未接线标记**（预留状态与接入前需设计的 4 项）。
- ✅ **验证**：全量单测 **564 文件 / 4355 用例 EXIT=0**（仓库残留清零）· typecheck exit 0 · 全包 ESLint exit 0 · channels 全域 48 文件 / 328 用例绿。
- ⚠️ **不做项（已记录理由）**：企业微信入站图片 v2（`MediaId` 加密下载，不可验证）；钉钉任何媒体（API 细节不可达）；真实渠道冒烟（环境无凭据）。

### ✅ 260923-渠道出站媒体第四批（Slack / WhatsApp / 企业微信 / QQ）
**状态**: ✅ 已交付（2026-09-23，4 任务 / 4 个并行代理 + 协调者收口）；本批独立验证全绿，仓库级验证受两处外部在途工作阻塞
**复杂度**: Full orchestration（score +6）
**归档位置**: [workflow/done/260923-渠道出站媒体第四批-Slack-WhatsApp-企业微信-QQ.md](workflow/done/260923-渠道出站媒体第四批-Slack-WhatsApp-企业微信-QQ.md)

**成果总结**:
- ✅ **Slack**：`sendImage` + `replyImage`（`files.uploadV2`；`replyImage` 用 `thread_ts` 挂线程，非法引用抛错不发请求）。
- ✅ **WhatsApp**：`sendImage` + `sendFile`（两步：`/{phoneNumberId}/media` multipart 上传 → `/messages` 发 `image`/`document`；上传失败不进入发送步骤）。
- ✅ **企业微信**：`sendFile`（应用模式 `media/upload?type=file` → `message/send` 的 `msgtype=file`；webhook-only 模式零网络即抛明确文案）。
- ✅ **QQ**：`sendFile`（`uploadQQMedia` 泛化，`file_type: 4`；c2c/group 可用、`channel` 抛错）。
- ✅ **验证**：channels 全域 **46 文件 / 305 用例全绿** · 全包 ESLint exit 0 · 改动文件 Prettier 全绿 · 各代理定向全绿（W1 36 / W2 28 / W3 14 / W4 19）。
- ⚠️ **外部阻塞（非本批，未修改用户文件）**：`task/subagent-limits.ts:48` 类型错误 + `task/subagent-depth.test.ts` 2 用例失败（用户在途「子代理数量限制」功能重构；建议修复方式已记录在 runtime 错误表与对话中）。
- ⚠️ **已知限制**：钉钉 `sendFile` 未实现（官方文档不可达、API 不可验证）；Slack 需 `files:write` scope；WhatsApp 上传成功但发送失败留孤立媒体（Meta 侧过期）。
- ✅ **收口补充（21:00）**：QQ 技术债（D-5）**已偿还**——`QQApiClient` 新增 `sendFile` 委托，`qq.ts` 删除约 50 行重复（`apiBase`/`mediaContext`/`sendQQMessageBody`）；qq 三测试 19 用例绿、channels 全域 305 用例绿、无 QQ 类型错误；全包 typecheck 已随用户修复归零。残留：`task/subagent-depth.test.ts` 2 用例失败（用户功能重构待同步测试，未代改）。

### ✅ 260923-PluginSendFile 通用工具与三平台文件发送
**状态**: ✅ 已完成并验证（2026-09-23，3 任务 / 3 个并行代理 + 协调者收口）
**复杂度**: Full orchestration（score +4）
**归档位置**: [workflow/done/260923-PluginSendFile通用工具与三平台文件发送.md](workflow/done/260923-PluginSendFile通用工具与三平台文件发送.md)

**成果总结**:
- ✅ **通用 `PluginSendFile`**：参数 `{ file_path, content? }`（无 `message_id`，接口无 `replyFile`）+ 执行分支（既有 `executeChannelMediaTool` 的 file 分支）+ 参数说明显式登记；模型在渠道会话可直接发文件。
- ✅ **Telegram / Discord / Slack**：`sendTelegramDocument`（`/sendDocument` multipart，caption ≤1024）、Discord 复用 `postDiscordMessage`（错误前缀修为通用 `message send`）、Slack `files.uploadV2`（需 `files:write` scope）。
- ✅ **策略层登记 5 处**（描述符 / 可见性 / 权限派生 / **agent-core `CHANNEL_PERMISSION_TOOL_NAMES`** / 参数说明）；收口由全量测试抓到 agent-core 映射缺失并修复（agent-core 589 测试绿），`AGENTS.md` 登记点清单已升级为「5 处缺一不可」。
- ✅ **验证**：gateway 全量 **557 文件 / 4292 用例 EXIT=0** · typecheck exit 0 · 全包 ESLint exit 0 · agent-core 48 文件 / 589 测试绿 · 改动文件 Prettier 全绿。
- ⚠️ **已知限制**：钉钉/企业微信/WhatsApp/QQ 未实现 `sendFile`（调用命中能力探测文案）；Slack 需 `files:write` scope；`sendFile` 无引用回复语义；`fileType` 参数保留不用。

### ✅ 260923-渠道入站图片第二批（Slack / WhatsApp / 企业微信）
**状态**: ✅ 已完成并验证（2026-09-23，4 任务 / 4 个并行代理 + 协调者收口）
**复杂度**: Full orchestration（score +6）
**归档位置**: [workflow/done/260923-渠道入站图片第二批-Slack-WhatsApp-企业微信.md](workflow/done/260923-渠道入站图片第二批-Slack-WhatsApp-企业微信.md)

**成果总结**:
- ✅ **通用 enrich 钩子**：`MessagingChannelService.enrichInboundMessage?`（`types.ts:208`）+ HTTP 入站路由 parse 后调用（`channel-inbound-route.ts:314`）+ **双层失败兜底**（router `channelLogWarn` / 路由 `enrichInboundMessageOrFallback`）——enrich 失败原样投递、绝不丢消息；QQ 分支与 relay 不接入。
- ✅ **Slack 入站图片**：`slack-media.ts`（`url_private_download` + Bearer，4MB / 4 张上限，需 `files:read` scope，单张失败跳过）+ parser 准入放宽（纯文件消息不再丢弃）。
- ✅ **WhatsApp 入站图片**：`whatsapp-media.ts`（两步 Graph API 下载，5MB 上限，经 enrich 钩子）。
- ✅ **企业微信入站图片**：`PicUrl` → `imageUrl`（v1 零网络；mime 默认 `image/jpeg`）。
- ✅ **验证**：全量单测 **554 文件 / 4266 用例 EXIT=0**（较上批 +47 = 本批新用例）· typecheck exit 0 · 全包 ESLint exit 0 · 渠道全域 39 文件 / 265 测试绿；协调者复查无缺陷。
- ⚠️ **已知限制**：企业微信 v1 不下载 `MediaId`；Slack 需 `files:read` scope、relay 形态不走 Bolt handler 因而不下载；WhatsApp 无出站媒体方法；relay 模式不走 enrich。

### ✅ 260923-渠道入站图片与出站发图 - Telegram / Discord 补齐入站图片与出站发图
**状态**: ✅ 已完成并验证（2026-09-23，5 任务 / 4 个并行代理 + 协调者收口）
**复杂度**: Full orchestration（score +6）
**归档位置**: [workflow/done/260923-渠道入站图片与出站发图.md](workflow/done/260923-渠道入站图片与出站发图.md)

**成果总结**:
- ✅ **Telegram 入站图片**：`telegram-media.ts`（getFile → 下载 → base64，4MB 上限 + 魔数嗅探 + 失败降级）+ parser 占位消息 + 轮询 fire-and-forget enrich 接线（不 await 下载、不传 `pollAbort`）。
- ✅ **Telegram 出站图片**：`sendImage` / `replyImage`（`sendPhoto` multipart、caption ≤1024 截断、`<chatId>:<msgId>` 引用）。
- ✅ **Discord 入站图片**：attachments → `images`（CDN URL 直映射、4 张上限、扩展名兜底、纯附件消息不再丢弃）。
- ✅ **Discord 出站图片**：multipart `payload_json` + `files[0]`、content ≤2000 截断、文件名 sanitize、`message_reference` 引用回复。
- ✅ **零描述符改动**：`PluginSendImage` / `replyImage` 由工具层能力探测自动打通（`tools/channel-tools.ts`）；`services/agent-gateway/AGENTS.md` 补两条不变量（渠道媒体能力 / 入站媒体扩展点）。
- ✅ **验证**：全量单测 **551 文件 / 4219 用例 EXIT=0** · typecheck exit 0 · gateway 全包 ESLint exit 0 · 改动文件 Prettier 全绿；协调者复查修复 2 处（photo `file_size` 丢失、`largest` 空值类型）。
- ⚠️ **已知限制**：Telegram relay/webhook 模式图片不下载（envelope 形态 `images` 仍支持）；非图片附件忽略；caption/content 超长截断；Discord CDN URL 约 24h 时效；真实 bot token 冒烟不可得（mock 全链路已覆盖）。

### ✅ 260923-后台任务常驻入口 - 胶囊（composer footer）+ 左侧浮动栏升级为统一「后台任务」栏
**状态**: ✅ 已交付并验证（2026-09-23，协调者 + 1 条并行流）
**复杂度**: Full orchestration（score +4）
**方案文档**: [workflow/done/260923-后台任务常驻入口.md](workflow/done/260923-后台任务常驻入口.md)
**运行计划**: 已随归档清理（原 `.agentdocs/runtime/260923-后台任务常驻入口/master_plan.md`；2026-10-09 按 cleanup-policy 删除）
**交付**: ① 输入框上方左侧（`composerFooterSlot`，classic/fusion 共用）常驻「后台 N」胶囊（脉冲点 + 悬停细目）→ 展开 320px 列表：子代理行（打开/停止）+ 命令行（查看/终止）+ 头部「全部停止」+ 底部「打开后台面板」（fusion → 侧栏 background tab；classic → 右栏后台任务 tab）；**仅在有活跃任务时渲染**。② `SubAgentRunList` 升级：表头「后台任务 + 总数」、折叠胶囊「后台 N 运行中」、可选 `shellItems` 第二组「后台命令」（查看/终止，终止仅 running）——缺省逐字节零变化（team 端零回归）。
**关键约束**: 组件内不发请求（复用 `useBackgroundTaskPanel` + 既有回调）；**三入口（胶囊/浮动栏/面板）共用同一确认弹窗**（`background-task-confirm-dialog.tsx`）；计数一律由活跃行派生。
**验证**: 胶囊 13 例 + rail 19 例（含既有 10 例未动）+ 面板 17 例；`apps/web` 全量 **525 文件 / 5199 用例**绿、typecheck 0、prettier 全净；rail harness **63/0**、panel/chip harness **157 断言 × 3 视口**全绿；实机只读冒烟（Fusion 默认）：rail 显示「子代理 9 + 后台命令 3」、胶囊 0 活跃不出现、0 页面错误。
**执行期决策**: 折叠胶囊宽度阈值由 `<= 100` 放宽到 `<= 140`（承载「后台 N 运行中」后实测 131.75px，仍显著窄于展开态 200px）。
**复查修项（2026-09-23 复查轮）**: ① **`foreground` 终端不再算「后台命令」**——真实会话 3 个终端（阻塞 `bash` + 2 个用户交互终端）曾被聚合成「后台命令 3」并可能让胶囊误报「后台 1」；过滤点收敛到 `background-task-model.ts` 的 `buildBackgroundTaskRows`（`background`/`tmux` 保留，`kind` 缺失不隐藏），四处入口共享；② 剪贴板调用改为成员直调（去掉方法抽取，规避 `unbound-method` 与丢 `this` 风险）；③ 删除 HEAD 遗留死代码 `shouldShowTaskLabel`（apps/web 被排除 lint 故从未暴露）；④ 胶囊弹层 `maxHeight` 加 `45vh` 上限（极矮视口下防被 `overflow: hidden` 裁剪）**并补真实浏览器回归守卫**——harness 新增 `chip-short` 用例（1280×460 矮窗口 + 62vh 裁切面板 + 6 条活跃行），红/绿证明有效（去掉封顶即失败：`popoverTop=22 < paneTop=78`）；⑤ 补 master_plan 编号映射（执行期新增「确认弹窗抽取」导致编号后移一位）。

### ✅ 260923-后台任务统一管理面板 - 后台任务面板（Classic + Fusion 双入口，统一展示子代理任务与后台命令）
**状态**: ✅ 已交付并验证（2026-09-23，3 条并行流 + 协调者收口）
**复杂度**: Full orchestration（score +6）
**方案文档**: [workflow/done/260923-后台任务统一管理面板.md](workflow/done/260923-后台任务统一管理面板.md)
**运行计划**: 已随归档清理（原 `.agentdocs/runtime/260923-后台任务统一管理面板/master_plan.md`；2026-10-09 按 cleanup-policy 删除）
**交付**: `BackgroundTaskPanel`（汇总条 + 子代理任务区 + 后台命令区 + 三态 + 逐行确认弹窗 + 可复制 `task_id`/`terminalId`）；入口**两套布局都登记**——classic `ChatRightPanel` 的「后台任务」tab 与 Fusion `FusionSessionSidePanel` 的「后台」tab；操作＝打开子会话 / 停止（单 + 全停）/ 查看终端 / 终止，破坏性操作二次确认；**v1 零网关改动**（复用 `sessionTasks` + `useSessionTerminals`）
**验证**: 定向测试 81 例（W1+W2）＋面板/接线新增用例 → `apps/web` 全量 **524 文件 / 5177 用例**绿、typecheck 0、prettier 全净；真实浏览器 harness **124 断言 × 3 视口**全绿（`apps/web/harness/verify-background-task-panel.ts`）；真实应用只读冒烟（Fusion 默认布局：12 行实数据、0 页面错误）
**Wave 3 偏差（已补）**: ① 默认布局是 fusion，`ChatRightPanel` 在 Fusion 下不渲染 → 补 `FusionSessionSidePanel` 入口（`SidePanelTabId`/`PANEL_TAB_ORDER`/`SIDE_PANEL_ACTIVE_TABS`/分组 props）；② 终态行原本仍渲染「停止/终止」→ 改为仅活跃行渲染（对齐 `SubAgentRunList` 口径）
**已知限制（后续可选）**: Fusion 的「查看终端」先展开底部终端面板（未做终端聚焦高亮，classic 已有 `focusTerminalId`）；面板数据受会话加载窗口限制（`recovery.tasks` turn limit）

### ✅ 260923-回退文件变更必选交互 - 重试/回退的文件变更改为必选交互（三端）
**状态**: 已完成（2026-09-23）——T-01…T-12 全部交付并验证；复杂度 **Full orchestration**（score +6）
**归档位置**: [workflow/done/260923-回退文件变更必选交互.md](workflow/done/260923-回退文件变更必选交互.md)

**成果总结**:
- ✅ 共享核心（Web）：新增 `affected-changes.ts` 三信号检测纯逻辑；`useSnapshotAwareAction` 改为「有变更必弹窗（含无快照/读取失败）」+ 面板入口；`SnapshotRestoreConfirmDialog` 增加内联文件清单 / 不可恢复原因 /「打开文件变更面板」；`toast()` 支持 action（默认 8s，点击 dismiss）。
- ✅ Chat：`ChatPage.openFileChangesPanel`（fusion → 审查 tab；classic → 右栏「快照」tab）；回退成功 toast「已回退到所选消息」+「查看文件变更」。
- ✅ Team：接入同一 hook + 对话框；「打开面板」= `TeamChangesPanelModal`（复用 `SnapshotTimelinePanel`）；`truncateAndResend` 回退 toast +「查看变更快照」。
- ✅ 移动端：`MobileChatMessage` 增 `clientRequestIds/createdAtMs`；`rollback-file-choice` + `use-rollback-file-choice` 双信号检测 + Alert 三选；长按「重新生成/重发」修复为**先截断再流式**（消除重复回答）+ `RollbackNotice` 回退提示（含「查看变更」→ 快照恢复页）；`answer-retry` 带参并复用同一流程。
- ✅ 验证：新增/更新单测 68 例（web 51 + mobile 26 组内）；web 全量 **518 文件 / 5030 测试**、mobile **14 / 290**、根 `typecheck` 22/22、mobile ESLint 0 error、改动文件 Prettier 通过。
- 🔍 **复查轮次（2026-09-23）**：独立评审发现并修复 **7 项 P1 真实缺陷**——① 检测不完整时仍静默放行（`detectionIncomplete` 死标记）；② 快照 `datetime('now')` 时间戳被按本地时区解析（非 UTC 时区下受影响判定/恢复基线整体偏移）；③ request-scoped（ASC）同秒快照的排序兜底方向反了 → 恢复基线取到更晚者；④ 移动端同秒无并列兜底；⑤ 移动端 request 零命中不回退（与 Web 结论相反）；⑥ 移动端 detail 失败仍做部分恢复并报成功；⑦ `answer-retry` 以被删除消息为检测源漏掉自身回合键。另修 8 项 P2（放行分支收敛、异常不再静默、无凭据不降级重发、恢复 toast 区分覆盖范围、打开面板关闭底层弹窗、team 声明顺序、ISO 时间归一化、复用 client），4 项记录为取舍。
- ℹ️ 偏差：Team 面板落点为快照时间线（跨引约束）；移动端提示为流内 `RollbackNotice`（无 toast 设施）。已知瑕疵：web 全量 3 轮中 2 轮各 1 例失败（首跑 `waitFor` 超时、三跑 `use-scroll-manager` 同步贴底），**均属并行滚动改动的高并发 flaky**（该文件隔离复跑 38/38，且不引用本次改动模块），复跑全绿。

### ✅ 260923-对话模式提示词收口-P2 - 模块化 / 长度预算 / Web 同步契约 / 缺省兜底评估
**状态**: 已完成（2026-09-23）——T-01…T-07 全部交付并验证；P2-4 评估为不采纳；复杂度 **Lightweight**（score +2）
**归档位置**: [workflow/done/260923-对话模式提示词收口-P2.md](workflow/done/260923-对话模式提示词收口-P2.md)

**成果总结**:
- ✅ 模式提示词拆分为 `routes/dialogue-mode-prompts/`（shared / clarify / coding / programmer / index），`stream-system-prompts.ts` 改为 import + re-export，公共导入面与提示词文本零变化（拆分前后长度 3126/1334/1665 逐一相等）。
- ✅ 契约测试新增长度预算：clarify ≤4000 / coding ≤1800 / programmer ≤2200 / 共享片段合计 ≤1000（超限需评审说明理由）。
- ✅ 新增 Web 同步契约测试（网关侧测试期读取 `apps/web/src/pages/chat-page/mode/dialogue-mode.ts`）：三模式 value + 语义锚点（只读 / 最小变更 / 影响面驱动）两侧必须同时存在。
- ✅ P2-4 「`dialogueMode` 缺省兜底」评估为**不采纳**：既有契约测试明确锁定「双缺省保持未指定」，渠道 / API / legacy 会话依赖该语义；若未来兜底应在会话创建边界写 metadata。
- ✅ 验证：定向 5 文件 / 42 测试通过、typecheck exit 0、ESLint 0 error、Prettier 全通过。

### ✅ 260923-对话模式提示词收口-P1 - 澄清提问纪律 / 编辑粒度 / LSP 去重
**状态**: 已完成（2026-09-23）——T-01…T-06 全部交付并验证；复杂度 **Lightweight**（score +2）
**归档位置**: [workflow/done/260923-对话模式提示词收口-P1.md](workflow/done/260923-对话模式提示词收口-P1.md)

**成果总结**:
- ✅ clarify：【frontier 提问纪律】新增「单轮提问上限 5 题」（超过时按「阻塞范围 → 依赖深度」排序分批并说明剩余项）与「作答不完整结算规则」（部分作答留 frontier 重问、明确跳过按推荐项暂定、"都行 / 你决定"采纳推荐项结算）、「答案与代码事实冲突先确认」；【AskUserQuestion】首条同步上限。
- ✅ coding：禁止事项的「超过 80 行应分步给出」改为编辑语义（单次编辑小而可验证，约 80 行以上分阶段落地、每阶段验证）。
- ✅ programmer：【工具使用策略】去重，语义查询与重命名改为引用同系统提示的「Codegraph / LSP 工具使用策略」章节，保留影响评估 / 实现 / 验证三条非重复条目。
- ✅ 契约测试新增 3 例（含旧「80 行输出」措辞负向断言）；验证：定向 3 文件 / 37 测试通过（提示词契约 11/11）、网关 typecheck exit 0、ESLint 0 error、Prettier 全通过。

### ✅ 260923-对话模式提示词收口 - P0：指令优先级 / 模式回流 / 可执行模式公共纪律
**状态**: 已完成（2026-09-23）——T-01…T-06 全部交付并验证；复杂度 **Lightweight**（score +2）
**归档位置**: [workflow/done/260923-对话模式提示词收口.md](workflow/done/260923-对话模式提示词收口.md)

**成果总结**:
- ✅ 四个共享提示词片段落为 SSOT 常量（`services/agent-gateway/src/routes/stream-system-prompts.ts`）：三个模式均声明【指令优先级】（项目约定 > 模式纪律 > 通用最佳实践）；coding / programmer 共用【共通工程纪律】与【模式回流】；agentdocs 落盘 / 登记 / 归档段由 coding 下沉为共用，修复手动 clarify → programmer 的断链。
- ✅ coding 删除内联 agentdocs 长句与重复的【行为原则】四条目，改为【快速路径】（求快不跳步 + 分批验证，替代原「一次一题」串行语义）；programmer 删除与公共纪律重复的条目，把不可执行的「未标注置信度」改为「无法验证必须标注"未验证"及证据缺口」。
- ✅ 契约测试新增 3 例（优先级三模式覆盖 / 公共纪律与回流 SSOT 引用 / programmer 共用 agentdocs 衔接段），锁定共享常量引用而非复制粘贴。
- ✅ 验证：定向 3 文件 / 34 测试通过（提示词契约 8/8）；网关 typecheck exit 0；ESLint 0 error；Prettier 全通过。

### ✅ 260921-权限暂停全批收集改造 - 批量工具权限暂停不再丢失兄弟调用
**状态**: 已完成（2026-09-21）——T-01…T-18 全部交付并验证；复杂度 **Full orchestration**（score +6）
**归档位置**: [workflow/done/260921-权限暂停全批收集改造.md](workflow/done/260921-权限暂停全批收集改造.md)

**成果总结**:
- ✅ 批量工具权限暂停语义改为「**只读兄弟放行 + 整批收集 + 批末统一 pause**」：`isPermissionSafeSiblingTool` 白名单内的只读工具在待批期间继续执行；其余兄弟被扣住并入 pending payload 的 `blockedToolCalls`；批准后按 `tool_use` 顺序整批恢复，仅当无残留 pending 才续轮。
- ✅ 修掉三个硬阻塞：① 移除 `continueFromApprovedToolResult` 的 `truncateSessionMessagesAfter`（原先会删除暂停轮写入的兄弟结果，幂等改由确定性 `clientRequestId`+`replaceExisting` 承担）；② pending payload 由单 `toolCallId` 升级为 `blockedToolCalls[]`（向后兼容旧 payload）；③ 多 pending 用残余闸门收口（级联 reject 裁决为无需收窄）。
- ✅ 前端：`utils/permission/pending-permission-state.ts` 收口「等待审批」marker；批次卡聚合计数排除 pending 并显示「N 待审批…」；`copied-tool-card.ts` 同源引用。
- ✅ 验证：新增 `verify-batch-permission-collect.ts`（真实 `executeToolCalls` + 真实 resume：门控兄弟未执行 → 批准后整批按序恢复且只跑一轮上游）；新增单测 8 例；既有 4 文件 27 例 + 权限目录 35 例 + R7 清单 12 例全绿；改动文件 ESLint 0 error。
- ℹ️ 裁决记录：`.NET` 网关官方声明不维护、无需同步；opencode 的阻塞 await 模型因 run/请求承载不同而未照抄。
- 🔧 修复轮次（潜在问题 1–4，2026-09-21）：① 按 opencode 式加「**已续写则不再重跑模型轮**」守卫（`hasTurnContinuationAfterPause`），晚到审批只就地追加结果；**拒绝**「定向 truncate」方案（仍保留按轮次重放且会删数据）。② 门控先于 doom-loop guard 为**有意设计**，补注释不改行为。③ 新增 `verify-batch-permission-multi-pending.ts` 覆盖**多 pending 顺序审批**（两次暂停、0/0/1 次上游）。④ 导出 `resolveBlockedCalls` 并补真实工具名/legacy 回退两条单测。验证：`test:batch-permission` 2 脚本 ok、单测 10/10、R7 27/27、ESLint 0 error。
- 🧭 深对齐（轮次重放降级为历史驱动，2026-09-21）：新增 `deriveResumeRound()` 从持久化投影推导下一轮（`${clientRequestId}:assistant:<n>` → `max+1`），`payload.nextRound` 降级为**兜底**（正常路径值相同、行为不变；异常路径不再复用已存在轮次 id）。修正认知：`payload.nextRound` 实为暂停时的 `round + 1`（`stream.ts:3115`），并非重放点。验证：单测 12/12、2 验收脚本 ok、R7 六套件 39/39、ESLint 0 error。

### ✅ 260916-层级可视化重构 - 层级流动（泳道轨迹）+ 历史层级（追踪瀑布）
**状态**: 已完成（T-01…T-08 全部交付并验证）
**完成日期**: 2026-09-16
**归档位置**: [workflow/done/260916-层级可视化重构.md](workflow/done/260916-层级可视化重构.md)

**成果总结**:
- ✅ 「层级流动」改为泳道轨迹画布：5 层泳道全量保留（修复旧流水线在活跃密度下的断裂箭头）、handoff 按 updatedAt 切等宽时间槽、SVG 连线从源层指向目标层（打回 / 重试可见回折）、活跃连线流动动画、打开自动滚到最新；删除被替代的静态流水线与交接记录列表共 9 个文件。
- ✅ 「历史层级」改为追踪瀑布：每层一条轨道 + 每个层级会话一条时间条（区间由 handoff 的 startedAt/endedAt/updatedAt 聚合，范围退化切等宽轴）、跨轨连线、substate 阶段标记、时间跨度胶囊；详情复用原跨层线程上下文工作区，移除 ASCII 假树缩进与双栏 / 线程切换。
- ✅ 复用与约束：零后端与 store 改动；`CrossLayerConversationView` 保留给层级流动的线程详情；样式集中 `team-runtime-layer-viz.css`（E · Nebula token，无硬编码色值）。
- ✅ 验证：模型单测 9 + 8、视图 3 + 7；对话 tab + 中间路由 11 文件 / 48 测试；team 全量 129 文件 / 877 测试；`tsc --noEmit` 0 错误；`vite build` 通过（3m17s）。

### ✅ 260916-会话权限阶梯 - 会话级三档权限阶梯（ask / auto-edit / yolo）
**状态**: 已完成（T-01…T-16 全部交付并验证）
**完成日期**: 2026-09-16
**归档位置**: [workflow/done/260916-会话权限阶梯.md](workflow/done/260916-会话权限阶梯.md)

**成果总结**:
- ✅ 以 `permissionMode` 规范键（`ask` / `auto-edit` / `yolo`）替换布尔 `yoloMode`，后者降级为派生投影；deny-first 不变量保证中间 / 最高档只能跳过 `ask`、绝不放行被显式 `deny` 的调用。
- ✅ 覆盖 shared / agent-core / 网关（持久化 + 执行 + 子会话继承）/ Web 控件 / 桌面 e2e 五层；并修复 legacy 单向棘轮、快照短路、浮层锚点、dev-harness token 缺失与 e2e 冷启动等陷阱。
- ✅ 验证：网关 48 / agent-core 13 / Web 控件 18 / Web 组合 284 / 真浏览器 e2e 4 全通过（含 5 次连续冷启动）。开放项：`fusion-layout.spec.ts` 并发失败、`.NET` 子树不编译、`pnpm typecheck` 因外部改动为红——均与本特性无关。

> **归档审计补充登记（2026-09-16）**：以下 6 条为此前已完成但未归档的方案的补登记，归档文档均已移入 `workflow/done/`。

### ✅ 260916-agentdocs归档审计与runtime清理 - 知识库归档一致性与 runtime 残留治理
**状态**: 已完成（任务本身即知识库维护，直接落位于 done/）
**完成日期**: 2026-09-16
**归档位置**: [workflow/done/260916-agentdocs归档审计与runtime清理.md](workflow/done/260916-agentdocs归档审计与runtime清理.md)

**成果总结**:
- ✅ 补归档 8 个已完成方案（`workflow/` 根 14 → 5）；`done/` 累计 84。
- ✅ 修复 index 3 类一致性问题：补登记、删幽灵条目 `260814-migrate-opencode-llm-library`、修 10 个悬空 runtime 链接（复验 **0 悬空**）。
- ✅ 清理 53 个 runtime 残留目录（62 → 9），并明确 4 条保留规则与 5 个转人工确认目录。

### ✅ 260905-tool-context - 工具结果上下文治理
**状态**: 已完成（归档审计补登记）
**完成日期**: 2026-09-05
**归档位置**: [workflow/done/260905-tool-context.md](workflow/done/260905-tool-context.md)

**成果总结**:
- ✅ 只读分析指定本地会话；模型投影统一短预览 + 可读取引用；累计结果预算覆盖全部工具；保留错误、配对与近期图像。
- ✅ 真实会话离线重放验证通过；未改动用户会话与既有工作区改动。

### ✅ 260905-tool-context-optimization - 工具上下文深度优化
**状态**: 已完成（归档审计补登记）
**完成日期**: 2026-09-05
**归档位置**: [workflow/done/260905-tool-context-optimization.md](workflow/done/260905-tool-context-optimization.md)

**成果总结**:
- ✅ 8 项交付全部完成：动态预算与指标、索引化回读、统一上游终门禁、附件结构化关联、集中策略、分页单次扫描优化、模块拆分、结构化工具输出协议；旧会话兼容保持。

### ✅ 260906-chat-order-followup - Chat 消息顺序问题第二轮定位
**状态**: 已完成（归档审计补登记）
**完成日期**: 2026-09-06
**归档位置**: [workflow/done/260906-chat-order-followup.md](workflow/done/260906-chat-order-followup.md)

**成果总结**:
- ✅ 以 `clientRequestId + durable seq` 作为唯一重放身份，修复实时事件归并/消息分组阶段的顺序错乱；终态结论已并入 `260906-chat-tool-ordering`（已归档）。

### ✅ 260814-session-recovery-enhancement - 会话恢复功能增强
**状态**: 已完成（归档审计补登记）
**完成日期**: 2026-08-14
**归档位置**: [workflow/done/260814-session-recovery-enhancement.md](workflow/done/260814-session-recovery-enhancement.md)

**成果总结**:
- ✅ 中断恢复 / 粘贴内容管理 / 技能状态持久化三模块落地，6 个目标文件均在 `services/agent-gateway/src/session/`；曾产出 `COMPLETE_VERIFICATION_REPORT.md` 与 `FINAL_VERIFICATION_REPORT.md`。
- ⚠️ 文档正文任务框从未同步勾选（保留历史原貌，已在归档文档顶部补记说明）。

### ✅ 260817-提交前收口 - 一次性提交收口
**状态**: 已完成并过期（归档审计补登记）
**完成日期**: 2026-08-17
**归档位置**: [workflow/done/260817-提交前收口.md](workflow/done/260817-提交前收口.md)

**成果总结**:
- ✅ 对应提交 `611a105e chore(repo): 收口本地未提交改动`；方案描述的 127 文件工作树状态已不复存在，**不再具备可执行性**，仅作历史记录。

### ✅ 260914-grill-clarification-enhancement - Grill 分层澄清增强方案（A+B+C 三层全部落地）
**状态**: 已完成（T-00…T-15 / V-01…V-16 全部落地；复审发现 6 个缺陷已修复）
**完成日期**: 2026-09-14（设计与评审）｜2026-09-16（B/C 层实现 + 全量验证）
**归档位置**: [workflow/done/260914-grill-clarification-enhancement.md](workflow/done/260914-grill-clarification-enhancement.md)

**成果总结**:
- ✅ **B 层（agent-core frontier 引擎）**：`context/clarification-tree.ts`（`computeFrontier` / `applyAnswer` / `isFrontierEmpty` / `needsConfirmation` / `confirmGrill`，纯函数 + 不可变）+ `clarification-recommendation.ts`；`routing.ts` 保留 legacy API 并加 `@deprecated` 指向新引擎，`CLARIFICATION_TEMPLATES` 中文化（首项即推荐为跨消费方契约）。
- ✅ **A 层（前台 question 管道）**：`question-tools` 增 `recommended` / `nodeId` / `round`；`clarify` 提示词改为 frontier 纪律（一轮问整个 frontier、每题带推荐、frontier 空才收口、结束需用户显式确认）；轮次态持久化到 `sessions.metadata_json.clarificationState`；面板推荐徽标 + 轮次分组。
- ✅ **C 层（team 层多轮）**：reception 增 `grilling` / `awaiting_confirmation` 白名单 + `reception-grill-runner`；**pm1** 新增 `pm1-grill-runner`，由 `artifact-chain` 驱动 frontier 多轮 + 确认门控（frontier 空 → `awaiting_confirmation`，未确认**禁止**进入 `drafting_plan`）。
- ✅ **SSOT 铁律落实**：frontier 算法只在 agent-core 实现一次；`shouldGrillIntent` 下沉 `handoff/capability/grill-intent.ts` 供 b/c 两层共用（避免 c 层直连 b 层 runner 触发跨层 ESLint 禁令）；触发条件 = spec 标记 `[NEEDS CLARIFICATION]` 或原始/改写意图命中高影响（对齐 §8 R5「仅高影响触发」）。
- ✅ **复审修复 6 个缺陷**（其中 2 个会真实破坏 G6 确认门控）：① 确认轮超时静默放行 → 改抛 `PlanningFailure`（未确认视为未完成）；② 确认题稳定 id 被前端按 id 去重致驳回后无法再确认 → 传输 id 轮次化 `__grill_confirm__@r<n>`；③ `awaiting_confirmation` 未计入等待态集合（人工等待污染 `progress_interval` 延迟指标）；④ 触发漏查 `sourceIntent`；⑤ 持久化是死写（G5 未真正落地）→ 改为运行开始恢复已答节点、同意图已确认则跳过、质量退回不重复 grill 但沿用原答案；⑥ 题面英文 + 确认题只能手打 → 模板中文化 + 面板选项按钮（推荐徽标）。
- ✅ **验证**：agent-core **33 文件 / 397** · 网关全量 **456 文件 / 3248**（2 skipped，0 失败）· `test:grill` + `test:grill-reception` + `test:grill-pm1` 三条端到端 ok · 团队面板/store **36** · web-client team **62** · 网关 typecheck 与 ESLint exit 0。
- ⚠️ **未做**：V-06 的「活体 LLM + 浏览器」人工视觉走查——本机 `.env` 的 `AI_API_KEY` 为空，模型无法真实发起 `AskUserQuestion`，故不可执行（**可自动化的契约部分已补齐断言**：pending 列表 ≥2 题、每题 ≥1 `recommended`、每题带 `nodeId`）；`ClarificationDimension` 维度扩展（tradeoff/risk/scope）按原决议单独立项。

### ✅ 260916-终端面板-vscode布局对齐 - 终端面板升级为 VS Code 集成终端布局（面板页签 + 右侧操作区 + 分屏 + 端口页）
**状态**: 已完成（T-01…T-15 全部交付并验证；用户 4 项诉求全部满足）
**完成日期**: 2026-09-16
**归档位置**: [workflow/done/260916-终端面板-vscode布局对齐.md](workflow/done/260916-终端面板-vscode布局对齐.md)
**最终报告**: [runtime/260916-终端面板-vscode布局对齐/final_output.md](runtime/260916-终端面板-vscode布局对齐/final_output.md)

**成果总结**:
- ✅ **VS Code 式分层**：第 1 行面板级页签（`终端`/`端口`）+ 收起；**tab 条下沉到每个 pane（组）**；每 pane 右侧操作区 `＋` / `⊟拆分` / `⋯更多`（重命名、清屏、关闭其他/全部、向右/向下拆分、合并到分屏）；激活态改 accent + 下划线（移除违反 token 的绿色）；五态 + ARIA（tablist/tab/roving tabindex/方向键）。
- ✅ **分屏（对齐 VS Code）**：**二元 split 树**，叶子是「组」`{terminalIds[], activeTerminalId}`（不是单终端——否则要发明 tab↔pane 映射）；嵌套任意方向拆分、分隔条拖拽、tab 拖拽重排/合并/拖出、**源组折叠**；每 pane 一条 SSE、**不因失焦 unmount**；pane 上限 4；`<768px` 仅允许上下。
- ✅ **端口页（方案 C）**：`TerminalPortsPanel` 列「端口 / 进程 / 绑定地址（标注仅本机·全网可达）」+ 行内「在浏览器打开」（同机 → `http://localhost:<port>` + `rel="noopener"`；远端 → 禁用并说明需反向代理）；四态齐全；数据走 web-client（不直接 `fetch`）；网关侧 `GET /sessions/ports/listening` 跨平台枚举（三策略隔离 + 超时降级 + 缓存单飞 + 过滤自身/Redis 端口；**故意落在 nginx 白名单 `/sessions/` 内，不需改 nginx**）。
- ✅ **验证**：web 全量 **411 files / 3538 passed** · 网关全量 **3219 passed / 2 skipped** · 双侧 typecheck exit 0 · web-client 18/135 · **三轮真机验收累计 133 条断言**（分屏几何 47 / 拖拽 42 / Fix1·Fix2·T-15 + 回归 44）。
- ✅ **发现并修复 5 个缺陷**，其中 **3 个只有真机几何/交互断言能发现**：① 隐式 pane 终端内容溢出抽屉（底部 243px 永久不可达；`.terminal-pane` 在 block 容器下 `height:auto` 被 xterm fit **自持放大**）② **点 tab 不切换、双击不重命名**（`setPointerCapture` 把 click/dblclick 重定向到捕获元素，jsdom 不实现该重定向）③ FitAddon 用**含 padding 的** `clientHeight` 取整 → 最后一行被切 ④ 分隔条拖拽后源组不折叠（与 VS Code 不一致）⑤ 桌面无 `column` 拆分入口。
- ⚠️ **未做/后续可选**：`Ctrl+Shift+5` 快捷键 · 端口页自动刷新 · `nginx.conf:15` 的 `Connection: upgrade` 破坏非 WS keepalive · per-terminal SSE 多路复用（仅在 pane 上限不够时）。
- ❌ **暂缓**：真端口转发（T-16~T-19）。**真转发在 Web 面不可实现 VS Code 同款**（浏览器无法打开本地 TCP；唯一真形式是 Tauri 壳内隧道 = 纯桌面且同机无收益）；路径前缀代理与主应用**同源** → 被代理应用 XSS 可读 `localStorage` 主会话令牌。安全评审 **4 blocker / 9 should-fix，不通过**；若重启须先选「独立 origin」或 `CSP sandbox`。

### ✅ 260915-终端-vscode-能力对齐 - 终端工具对齐 VS Code 集成终端体验
**状态**: 已完成（13/13 任务 T-00a…T-13 执行完毕；验收发现 3 个缺陷全部修复）
**完成日期**: 2026-09-15
**归档位置**: [workflow/done/260915-终端-vscode-能力对齐.md](workflow/done/260915-终端-vscode-能力对齐.md)
**最终报告**: [runtime/260915-终端-vscode-能力对齐/final_output.md](runtime/260915-终端-vscode-能力对齐/final_output.md)
**冻结契约**: [runtime/260915-终端-vscode-能力对齐/contract.md](runtime/260915-终端-vscode-能力对齐/contract.md)

**成果总结**:
- ✅ **Phase 1 前端交互**：13 个新模块——xterm 插件装配（search / web-links / unicode11 + webgl 失败回退 DOM renderer、主题响应式跟随）、剪贴板与快捷键矩阵（Ctrl/⌘+Shift+C/V、Ctrl+F/K/L；Ctrl+C/D/Z 正确放行）、16ms 输入合并队列（单飞保序 + 失败回排队首）、seq 去重流回放、搜索条/右键菜单/粘贴确认/滚底按钮/浮层 CSS。
- ✅ **Phase 2 真 PTY 后端**：`pty-backend.ts` 采用 **Bun 原生 `Terminal` API**（零原生依赖，不引 node-pty / bun-pty，能力探测降级管道）；`persistent-terminals.ts` PTY 化（`StringDecoder` 跨 chunk carry、`resize` 真正下发 SIGWINCH）；输出通道从「8KB 累积快照 + 字节 diff」升级为**增量字节流 + `seq` + 512 KiB ring buffer**。
- ✅ **Phase 3 传输与恢复**：stdin 通道决策维持 HTTP 批合并（`/stdin` 无路由级限流是决定性依据，WS 双向列为独立决策项）；scrollback 重连回放 7 断言全绿；真实浏览器端到端验收。
- ✅ **验证**：后端全量 449 files/3146 通过 · 前端全量 388 files/3152 通过 · shared 32 / web-client 602 · 三处 typecheck + 生产构建 exit 0 · 真实 PTY 矩阵 10 PASS/0 FAIL/3 SKIP（isatty / SIGWINCH / Ctrl+C SIGINT / 作业控制 / less / top / Python REPL / 中文跨 chunk / seq 节流）· sidecar 编译产物 20/20 PASS（内含 `TTY` + resize 100×30）· 浏览器 12 PASS/1 FAIL→已修 · 本任务文件 ESLint exit 0。
- ✅ **修复 3 个缺陷**：① SSE 快照竞态（先发快照后订阅 → 增量语义下事件永久丢失；改为先订阅→缓冲→发快照→按序 flush，红→绿）② 右键菜单 5ms 自我关闭（xterm 自身触发 scroll 被误判为用户滚动）③ **D-1【高】建第 2 个终端抽屉自动收起**（hook 层身份 effect 误含 `reloadNonce`，拆分后红→绿）。
- ⚠️ **唯一未处理项 — 待产品决策**：D-3（375px 下终端入口被移动端底部 tab bar 遮挡：在流 rail `height:36px` 被 `position:fixed` 且 `z-index` 更高的 `.fusion-mobile-bottom__tab`（strip 48px）覆盖；修法需在融合移动壳层为在流内容让出 48px，或把入口并入 tab bar）。**收口阶段已修复**：D-1、D-2、D-4（含补齐 `computeTerminalChipPosition` 纯函数测试覆盖，原为零覆盖）、`--text-1` 悬空 token（终端域 3 处 → `var(--fg-default)`，并纠正了原先 `--fg-strong` 的错误建议）、T-07 SSE 快照竞态；证据 `runtime/.../results/`。
- ⚠️ **已知边界**：Node/Windows 仍降级为 pipe（`resize` 为 no-op、交互式 TUI 不提升，契约明确）；真实 Tauri 打包启动未覆盖（sidecar 载荷已证）；D-1 复验到 hook 层回归 + 全量单测，未重跑浏览器验收。另建议给 `TerminalPanel` 的「运行中归零即收起」加防抖——该规则对任何上游虚假 0 均无防御。

### ✅ 260915-文件提及索引架构 - `@` 提及可达任意深度 + 网关索引缓存 + 前端按输入检索
**状态**: 已完成并提交（`b88bb115` … `7f322881`）
**完成日期**: 2026-09-15
**归档位置**: [workflow/done/260915-文件提及索引架构.md](workflow/done/260915-文件提及索引架构.md)

**成果总结**:
- ✅ `@` 提及可达任意深度：网关侧 BFS 递归扁平索引（无层数限制）+ 进程内缓存（TTL 15s / 上限 16 根 / 写路径显式失效），检索与排序移到服务端（目录逐级 / 相关性排序），删除零生产消费者的全量清单端点。
- ✅ 忽略规则改为**按工作区根隔离**的 manager 实例，并修正 `ensureIgnoreRulesLoadedForPath` 为「根变了就重载」，消除多工作区根互相污染（实测泄漏 1007 → 0）。
- ✅ 前端改为防抖 + 中止 + 迟到响应守卫的按输入检索，只映射服务端命中的小结果集，并补齐 loading / empty / error 三态。
- ✅ 验证：网关 15 文件 / 133 测试、web-client 292 测试、web composer 全域 688 测试全绿；三处 typecheck 干净；真实仓库冷/热 1023ms → 0.01ms，单次查询 68B–1.3KB（全量 301KB）；真实浏览器 `@apps/`、`@ChatPage` 弹窗与插入行为正确。
- ⚠️ 已知边界：团队页输入框的 `@` 仍为空（团队 composer 未注入检索函数，非本次回归；注入点已具备）。

### ✅ 260906-opencode-context-pruning-parity - OpenCode 上下文剪枝语义对齐
**状态**: 已完成
**完成日期**: 2026-09-06
**归档位置**: [workflow/done/260906-opencode-context-pruning-parity.md](workflow/done/260906-opencode-context-pruning-parity.md)
**最终报告**: 原 `runtime/260906-opencode-context-pruning-parity/final_output.md`（runtime 属临时目录，2026-09-16 已按 cleanup-policy 清理）

**成果总结**:
- ✅ 移除正常请求固定 48K 字符工具预算和统一 8,192 字符结果截断。
- ✅ 按最近 40K 工具 token 保护区、旧结果 20K 回收门槛持久化剪枝。
- ✅ 完整压缩按最终 `system + messages + tools` 估算，128K 默认阈值对齐为 108K。
- ✅ 27 个测试文件 196 个测试、Gateway typecheck/build、格式和 diff 检查全部通过。

### ✅ 260906-chat-tool-ordering - Chat 工具消息顺序修复
**状态**: 已完成
**完成日期**: 2026-09-06
**归档位置**: [workflow/done/260906-chat-tool-ordering.md](workflow/done/260906-chat-tool-ordering.md)

**成果总结**:
- ✅ 修复实时 parts 与完整/终态快照对账时的文本、工具顺序错位。
- ✅ 取消会隐藏或上移后续工具的跨消息合并，保持原消息位置。
- ✅ 修复旧 V1→V2 迁移随机 UUID 排序，并对可完整匹配的既有数据安全重排且留存备份。
- ✅ Web 全量 1741 测试、类型检查、构建及真实浏览器顺序验证通过。

### ✅ 260830-auto-compaction-presets - 自动压缩上下文挡位与聊天统计刷新
**状态**: 已完成
**完成日期**: 2026-08-30
**归档位置**: [workflow/done/260830-auto-compaction-presets.md](workflow/done/260830-auto-compaction-presets.md)
**成果总结**:
- ✅ 模型支持自动、272K、400K、1M、自定义上下文窗口挡位，并通过独立 `contextWindowOverride` 保存。
- ✅ 网关按模型能力、用户挡位、运行时发现值和环境覆盖解析有效窗口，自动压缩阈值与目标预算实际生效。
- ✅ 聊天输入框内可直接保存挡位，Token、上下文窗口、百分比和 tooltip 即时刷新，Team 输入框同步支持。
- ✅ 375/768/1280 三种视口完成真实浏览器交互与视觉验收。

### ✅ 260814-tool-prompt-system - 工具提示词系统优化
**状态**: 核心实施完成  
**完成日期**: 2026-08-14  
**归档位置**: [workflow/done/260814-tool-prompt-system.md](workflow/done/260814-tool-prompt-system.md)  
**最终报告**: 原 `runtime/260814-tool-prompt-system/results/final-archive-report.md`（runtime 属临时目录，2026-09-16 已按 cleanup-policy 清理）

**成果总结**:
- ✅ 创建 4 个核心工具的完整提示词系统（2,785行代码）
- ✅ 实现系统提示词构建器和工具章节生成器
- ✅ 完成 agent-core 和 agent-gateway 两层集成
- ✅ 代码质量优秀：0 错误，0 警告
- ⏳ 待完成：性能优化、完整测试、代码审查

**核心交付物**:
1. LSP 工具提示词（10个工具，884行）
2. Web 搜索工具提示词（9个提供商，466行）
3. 哈希编辑工具提示词（原子性保证，489行）
4. Lint 工具提示词（自动反馈，419行）
5. 系统提示词构建器（支持动态组装和缓存）
6. 完整的文档和测试框架

---

### ✅ 260816-team-lightweight-routing - Team 简单任务轻量路由优化
**状态**: 已完成
**完成日期**: 2026-08-16
**归档位置**: [workflow/done/260816-team-lightweight-routing.md](workflow/done/260816-team-lightweight-routing.md)
**最终报告**: 原 `runtime/260816-team-lightweight-routing/final_output.md`（runtime 属临时目录，2026-09-16 已按 cleanup-policy 清理）

**成果总结**:
- ✅ 只读了解、解释、查看、检索、对比输入走 `light`，直接留在 reception stream。
- ✅ 明确开发、修复、重构、设计、执行和部署意图继续走完整 handoff 链。
- ✅ LLM `LIGHT` 协议与风险敏感 fallback 已接入，4 个目标测试文件 57/57 通过。
- ✅ gateway typecheck exit 0，light 路径实测 0 条 PM1 handoff，复杂任务 handoff 回归保持通过。

### ✅ 260816-team-routing-safety-hardening - Team 路由安全与取消优化
**状态**: 已完成
**完成日期**: 2026-08-16
**归档位置**: [workflow/done/260816-team-routing-safety-hardening.md](workflow/done/260816-team-routing-safety-hardening.md)
**最终报告**: 原 `runtime/260816-team-routing-safety-hardening/final_output.md`（runtime 属临时目录，2026-09-16 已按 cleanup-policy 清理）

**成果总结**:
- ✅ fallback 按明确只读/明确修改/意图不明分别进入 `light`/`orchestrate`/`clarify`。
- ✅ 高风险动作词覆盖配置改写、生产操作、排查诊断等场景。
- ✅ 路由 AbortSignal 已透传到底层 workflow LLM，reception 只读工具契约已固定。

> **归位说明（2026-10-09 清理整理）**：以下 8 条原位于「未完成与近期收口任务」区，均为已完成 / 已终止 / 已归档状态，现归位至本区（内容原样保留，未改写）。

### ✅ 260924-AI自助管理扩展（四域）- 技能安装 / 定时任务 / 记忆 / 自定义 Agent·团队模板（总览）
**状态**: ✅ **四域全部交付归档**（含顺延项 `team_workspace_manage`，2026-09-24）；总览文档已更新最终状态并移入 `done/`（2026-10-09），本条目保留为总览，子任务权威登记见上方「已完成的任务」
**复杂度**: Full orchestration（批次 score +5；四域共享热点文件 → 串行，一域一验收）
**开始日期**: 2026-09-24（规划）
**方案文档**: [workflow/done/260924-AI自助管理扩展四域.md](workflow/done/260924-AI自助管理扩展四域.md)
**已完成子任务**: [记忆管理工具](workflow/done/260924-记忆管理工具.md) · [技能管理工具](workflow/done/260924-技能管理工具.md) · [定时任务持久化与工具](workflow/done/260924-定时任务持久化与工具.md) · [自定义 Agent 管理工具](workflow/done/260924-自定义Agent管理工具.md) · [团队工作区管理工具](workflow/done/260924-团队工作区管理工具.md)
**目标**: 复用 MCP 工具范式（9 件清单：工具名常量 / 管理模块 / 权限类别 / 派生器 / 白名单 / 可见性 / 沙箱分支 / 能力目录提示 / 测试四件套），按「记忆 → 技能安装 → 定时任务（先持久化）→ 自定义 Agent / 团队模板」逐个交付。

### ✅ 260922-子代理对标opencode改造方案 - 子代理结果回流收敛为 Job → 合成消息 → 唤醒 单闭环
**状态**: ✅ **已归档（2026-09-22）→ `workflow/done/`**。T-01…T-32 全部完成：Phase 1 ✅（519/3974）；**Phase 2 ✅**（523/3993）；**Phase 3 ✅**（Notice 契约下沉 `packages/shared`、`SubagentNoticeRow`、Web 数据层、**Web 渲染交错 T-16b**、移动端接入 + 实时通道 T-29）；**Phase 4 ✅**（T-18 · T-22 · T-23 · **T-23b** · T-19b-1…5 全链）；**T-27 ✅**；**T-31 ✅**（旧 auto-resume 机制按正确边界清理）；**T-32 ✅**（补回自动唤醒预算，关闭 Q3/R-12）。**收口复盘 SR-1…SR-10 已完成**：**SR-3 与 SR-10 为真实回归/险情并已修**（前者：`task` 误入 legacy 重写表致子会话不再创建；后者：差点删掉 `task-parent-auto-decision` 仍在消费的上下文表）。**三视口验收 T-30 已以组件级真实浏览器通过**（真实 Chromium，**61 断言 × 3 视口**，含两条真实祖先链路与**兜底/主题两条色彩链**；资产 `apps/web/harness/`）。**最终验证**：网关全量 **532 文件 / 4069 用例 EXIT=0** · **9 条 task 验收脚本单次连续全 ok** · web **513 / 4972 EXIT=0** · mobile **13 / 273** · shared/shared-ui **9/9 · 18/18** · `check:fastify-alignment` **exit 0**。**唯一未覆盖**：T-30 的**端到端**变体（真实 LLM 驱动的数据路径）——`AI_API_KEY` 为空，属**环境阻塞且已明确处置**（探针证据 + 就绪步骤已记录），非待办。⚠️ 环境：bun 迁移进行中
**复杂度**: Full orchestration（score +6）
**开始日期**: 2026-09-22
**方案文档**: [workflow/done/260922-子代理对标opencode改造方案.md](workflow/done/260922-子代理对标opencode改造方案.md)（附录 A 同目录）
**运行计划**: `.agentdocs/runtime/260922-子代理对标opencode改造方案/master_plan.md`（临时目录，`.gitignore` 已含 `.agentdocs/runtime/`）

**目标**: 以 `temp/opencode-v2.0.12` 的 `subagent` 实现为基线，把本仓「子代理结果回流」从**五套并行通道**（工具返回值 / `task_update` run event / assistant 提醒消息 / 自动 resume 请求 / 任务图持久化）收敛为 opencode 式的**单一闭环**：`TaskJob 注册表 → synthetic 合成消息注入父会话 → 显式唤醒（resume）`；并为此在消息模型引入 `synthetic` role。

**关键结论（双向核实）**:
- **上游骨架**：`job.ts`（统一 Job API + KV 持久化 + 25 条消费历史）、`subagent.ts`（前台 `jobs.block` / 后台占位文案 / 失败保留 sessionID / depth 限制默认 1）、`subagent-completion.ts`（`synthetic` 注入 + `id=notificationID` 幂等 + `resume` 默认唤醒）、`restart.ts`（重启恢复续跑或补投）。
- **本仓缺口**：① 无 synthetic role（`MessageRole` 仅 `user|assistant|tool|system`），`appendSessionMessageV2` 只写库不跑模型；② 无 `wakeSession` 原语，唯一自动续跑靠 `scheduleDrain` **伪造新用户请求** + 800/1500ms 重试；③ `state_status` 仅三态，无法表达「已入队未唤醒」；④ 无子代理深度硬上限。
- **本仓更强（不照抄）**：空响应警告、连续回流上限 10、子代理中途替决策（`task-parent-auto-decision.ts`）、`task_*` 任务图。（**2026-09-23 修订**：结果不再做「含工具结果」的全量拼装——已对齐上游「最后一条 assistant 文本」提取口径，见 D-8 修订。）
- **前缀爆炸半径可控但有 role 爆炸半径**：前端**不引用** `task-reminder:` / `task-auto-resume:` / `task-parent-decision:` 三个前缀（风险在 `handoff-store.ts` 内部键注册表与守卫测试）；但 D-1 决策后新增 role 触及 **shared / 模型上下文 / 前端白名单 / 移动端渲染四层**。

**Gate 0 结论（2026-09-22，按「上游对齐优先」定档）**: D-1 **新增 `synthetic` role**（上游本就是独立 synthetic 类型）｜D-2 **拆分 `runSessionInBackground`**（admit / wake 分离）｜D-3 **canonical 改 `subagent` + 保留 `task` 别名**（上游本身做过 `task→subagent` 迁移）｜D-4 配置键 **`subagent_depth` 默认 `1`**｜D-5 **`.NET` 已废弃，不纳入**｜D-6 身份改用 **`notificationID`**（前缀降级为内部键兼容）｜D-7 采纳 `resume` 布尔，不引入 `steer/queue`｜D-8 结果文本**保留本仓富抽取**（有意偏离）——**2026-09-23 修订：改为对齐上游**（只取最后一条 assistant 文本 + `<subagent>` 外层包裹 + 4k/20k 长度上限，防父会话上下文膨胀）｜D-9 **前端渲染对齐上游 Notice 契约**。

**详细复查（R-01…R-14，最重要的 5 条）**:
- 🔴 **R-01/R-02**：新增 role **不会**自动让模型看到——`toModelMessages`（`message-to-model-messages.ts:456-587`）**无 else、无 assertNever**，synthetic 会被**静默丢弃**；且 `message-v2-adapter.ts:571-591` 的 `else → system` 会把 synthetic **静默改写成 system**。
- 🔴 **R-03**：全链路**零编译期保护**；唯一 `assertNever` 网作用在 `UnifiedMessage` 上（`native-message-bridge.ts:143-146`）→ 强制任务 T-09 把 synthetic 加入该联合，把静默失效转成编译失败。
- 🟠 **R-06**：`shared-ui/ChatMessage.tsx:20` 与 `apps/mobile/chat-message-bubble.tsx:44` 的 `isUser` 二元判断会把 synthetic **渲染成 assistant 气泡**。
- 🟠 **R-13（新增）**：前端渲染契约此前未纳入设计——上游把 synthetic 子代理结果渲染为**可点击跳转子会话的一行 Notice**（`session-timeline-row.tsx:333-353,406-432`），本仓此前只有 `assistant_event` 卡片 → 已补 `## 前端渲染与展示设计` + Phase 3。
- 🟠 **R-11（未决，阻塞 Phase 4）**：拆分 `runSessionInBackground` 对 team resume（`teamResumeRootSessionId`）的影响未验证。

**分阶段路线（5 phase / 28 task）**: Phase 1 Job 骨架（T-01…T-04，只增不改行为）→ **Phase 2 `synthetic` role 全链路（T-05…T-13）** → **Phase 3 前端渲染展示（T-14…T-17，上游 Notice 契约）** → Phase 4 单通道交付与上游命名对齐（T-18…T-24）→ Phase 5 切换、恢复与清理（T-25…T-28）。

**范围边界**: 只动 `task/` + `session/` + `message/` + shared 类型 + 前端 role 白名单与 Notice 组件；不含子代理模型选择策略、team 层编排、`.NET` 镜像（已废弃）；结果抽取丰富度**有意保留本仓更强实现**。

### ✅ 260921-GUI-Agent集成方案 - 借鉴 UI-TARS 为 OpenAWork 补齐 GUI Agent（computer-use）闭环
**状态**: **已归档**（2026-09-22）——Phase 0 / Phase 1 / Phase 2 全部完成并验证通过；**T-16 真实端到端验证待用户环境**（本机缺 `xdotool` / `AI_API_KEY` / grounding 模型）
**归档位置**: [workflow/done/260921-GUI-Agent集成方案.md](workflow/done/260921-GUI-Agent集成方案.md)
**复杂度**: Full orchestration（score +6）
**开始日期**: 2026-09-21 ｜ **归档日期**: 2026-09-22
**门禁**: typecheck 22/22 · lint fail 0 · agent-core 589 · gateway 4056 · web 2956 · cargo check + 12 单测
**交付要点**: 三个工具（`desktop_control` / `computer_use` / `desktop_automation`）全链路注册 + 插件 UI；新增 `agent-core/src/gui/` 7 模块 + `gateway/tools/gui/` 6 模块 + 前端时间线卡片；实施中发现并修复 7 个真实缺陷（坐标语义断裂 / 屏幕尺寸硬编码 / 输入修复层静默失效 / Rust camelCase / 用量未入账 / GUI 模型来源不一致 / 沙箱缺 try/catch），均带回归测试

**目标**: 借鉴 `bytedance/UI-TARS-desktop`（Apache-2.0，已 sparse checkout 至 `temp/UI-TARS-desktop/`）的 GUI Agent 能力，补齐「自然语言 → 视觉决策 → 多步操作 → 结果」闭环。

**关键结论**:
- **控制层不换**：UI-TARS 用 nut.js 原生插件进程内直调；OpenAWork 的 Tauri loopback 桥 + 系统命令在 Linux 覆盖、零第三方依赖、安全边界上更优。
- **借鉴三件套**：动作解析器（纯逻辑零依赖）+ 坐标归一化数学（0–1000 → 0–1 → 像素）+ GUI 主循环骨架（**须去 `globalThis` 单例**）。
- **移植基线取旧代** `packages/ui-tars/sdk`（自包含）；新代 `multimodal/gui-agent/*` 依赖 `@tarko/agent`，与自有状态机/网关冲突，仅抄其动作别名归一化表。
- **核心障碍**：模型层 `supportsVision` ≠ grounding 能力，需新增 `supportsGuiGrounding` 能力位；GUI 内循环与 `runModelRound` 轮次模型语义冲突，必须封装。
- **动作面差距**：`desktop_control` 缺 `drag` / `mouse_move` / `press` / `release` / `long_press`，且不支持归一化坐标输入（**命名已被 C-2 修订为 `mouse_down` / `mouse_up`**）。
- **基线校准（2026-09-21 追加）**：外部批次（`260921-opencode-v2能力对齐`）已引入 6 处交叉，**C-1 硬冲突**——本方案 T-13 拟注册的客户端工具 `computer_use` 与 `opencode-llm` 协议层已暴露的 hosted 工具名**撞名**（`openai-responses.ts:618`，`providerExecuted: true`），须改名或改协议层；另有 `press` 同名异义（浏览器键盘 vs OS 鼠标）、`look_at` 既有视觉上行通路未纳入设计、`desktop_control` 超时实为 **120s**（非原文 30s）。详见方案文档「基线校准与冲突台账」。

**分阶段路线**: Phase 0 能力补齐（T-01…T-07，低风险可独立发版）→ Phase 1 `computer_use` 工具（T-08…T-16，内嵌循环）→ Phase 2 GUI Runner 子会话（T-17…T-21，事件流 + 可视化）。

**Gate 0 决策记录（2026-09-21）**:
- ✅ **② 目标环境 = 本地桌面优先**：复用现有 Tauri 桥；远端沙箱列为后续独立立项（不在本方案范围）。
- ✅ **③ 权限 = 沿用现有权限体系**：复用 `permissionMode`（默认 `ask`）+ 现有插件门控，**不新增权限机制**。
- ✅ **④ 依赖 = 复用现有图像库**，不新增 `jimp` 等依赖。
- ✅ **⑤ Phase 0 先行独立交付**（低风险、可独立验证）。
- ⏸️ **① GUI 模型路径 → ✅ 已定：路径 A 复用现有 Provider**（GPT-4o / Claude / Gemini 等视觉模型按 UI-TARS prompt 约束输出；精度不足再切 B/C）。三路径均**不需自建部署**、均**不改架构**：
  - **A 复用现有 Provider**：用 GPT-4o/Claude 等按 UI-TARS prompt 格式约束输出 → 精度低-中、零成本、零部署（**✅ 已定，起步路径**）
  - **B 接云端 GUI 模型 API**：配置 OpenAI 兼容 grounding endpoint（如 Doubao-UI-TARS）→ 精度高、按调用计费、零部署（**精度不足时切**）
  - **C 本地部署开源权重**：UI-TARS-1.5-7B + vLLM/Ollama → 精度高、需 GPU、复杂度高（**仅离线场景**）
  - 关键：`supportsVision` ≠ grounding 能力；UI-TARS 新代 SDK 本身即支持 prompt-engineering 路线，证明不接专用模型亦可运行（仅精度打折）。真正难点在模型质量与截图成本/延迟，不在代码。
- ✅ **⑥ 工具命名 = 保留 `computer_use`**：本方案客户端工具沿用该名；撞名问题改由**协议层 hosted 暴露名** `computer_use` → `computer_use_preview` 解决（新任务 T-22）。
- ⏸️ **开发时机**：待 Gate 1 显式批准（Gate 0 已 6/6）。

### ⛔ 260921-多模态媒体引用通路 - 为图片补齐官方协议的「引用通路」（provider file_id）——**已终止**
**状态**: **已终止（2026-09-21，用户决策）**。原因：平台上游多为第三方中转/自建，**不保证实现 Files API**，引用通路在中转场景不可靠。已写代码**手工回退**（禁止 git 回滚指令），仅保留与功能解耦的 `protocols/index.ts` 常量命名导出；回退验证：`opencode-llm` 488/488、`agent-gateway` typecheck EXIT=0、全仓无残留引用
**开始日期**: 2026-09-21
**方案文档**: [workflow/done/260921-多模态媒体引用通路.md](workflow/done/260921-多模态媒体引用通路.md)
**运行计划**: 已随终止决议清理（原 `.agentdocs/runtime/260921-多模态媒体引用通路/master_plan.md`；2026-10-09 按 cleanup-policy 删除）

**目标**: 在现有「一律 base64 内联」之外补引用通路——OpenAI Responses `input_image.file_id` / Anthropic `source.type='file'`（Files API）——使长多轮对话不再每轮重传图片字节，并让超过内联上限的图片可用而非必然失败。

**范围红线**: 文档（非图片）通路、Gemini/Bedrock 引用路径、S3 上传器**均不在本方案**，需另行立项。

**关键前置结论（已核实）**:
- 网关协议可达面仅 `chat_completions | responses | anthropic_messages`（`routes/upstream-protocol.ts:1`）；`opencode-llm` 内的 `gemini.ts` / `bedrock-converse.ts` **未接线**，其引用路径今日不可达。
- 官方核对：OpenAI Chat Completions 的图片 part **没有 `file_id`**（仅 Responses 有）；Anthropic 官方**明确推荐**大文件 / 长多轮走 Files API，且已转正、无需 beta header。
- schema 内已有 `fileId` 字段但全链路无生产者也无解析者（死字段）→ 复用它承载「网关生成的 provider 文件 id」属**加法扩展**，客户端协议无需改动。
- 协议适配器为 `if (part.type === …)` 顺序链、**无 `assertNever`**，新增 part 变体不会触发编译错误；靠 `shared.ts:355-368` 的 `supportsContent`/`unsupportedContent` 白名单兜底（T-02 逐协议核对）。

**安全硬约束**: Anthropic 上传文件对整个 workspace 可见、不按用户隔离 → **绝不接受客户端传入的 `file_id`**，只由网关上传产生；`provider_files` 表带 `user_id`，默认不跨用户复用。

### ✅ 260915-澄清完成自动切换编程模式 - 澄清模式设计完成后自动切到编程模式（+ 方案文档对齐 agentdocs 规范）
**状态**: 已完成并归档（2026-09-16）——T-01…T-15 全部完成并验证；**代码变更仍在工作树中待提交**
**开始日期**: 2026-09-15
**归档位置**: [workflow/done/260915-澄清完成自动切换编程模式.md](workflow/done/260915-澄清完成自动切换编程模式.md)

**目标**: 两件事——① 澄清模式（`dialogueMode='clarify'`）此前只提示用户"请手动切换到编程模式"，本次让"设计已完成"的机器可判定门控（grill 确认节点 `confirmedAt` / `ExitPlanMode` 批准）在回复响应前同步切换到编程模式；② 澄清模式产出的方案文档改为按内置 skill `agentdocs-orchestrator` 的工作流规范组织（`.agentdocs/workflow/` 落盘路径 + 复杂度评估 + `T-XX` 原子任务 + 验证契约）。

**关键架构决策**:
- 切换 SSOT 在网关：`POST /sessions/:id/questions/reply`（自动门控）与 `POST /sessions/:id/clarify/confirm`（顶栏「确认转换」按钮手动确认）都走 `switchSessionDialogueModeToCoding()` 同步改写 `sessions.metadata_json.dialogueMode = 'coding'` + 审计字段 `dialogueModeSwitch`，前端只做同步展示。
- 不新增 `DialogueMode` 枚举值、不新增表、不新增 RunEvent 类型；新模式经回复响应字段 `dialogueMode`（web-client `QuestionReplyResult`）回传，web 用 window 事件广播给持有模式状态的页面。
- 确认题固定 `nodeId: __grill_confirm__`，模型给出的选项文案先同步进引擎确认节点再判定（避免"确认"被误判为驳回）；终局确认轮允许只带确认题、不新增决策节点。
- team reception 的 `clarificationIntent` 澄清链条不参与自动切换（仍由 handoff 编排器推进）。
- 澄清模式仍**只读**：方案文档先在对话定稿（章节/命名/`T-XX` 均按 agentdocs 规范），落盘 `.agentdocs/workflow/YYMMDD-<中文任务名>.md` + 登记 `index.md` 由切换到编程模式后的第一步执行。

**验证**: 网关路由单测 15/15、工具可见性 20/20、提示词契约 4/4、agent-core 32 文件/384 测试、网关全量单测 448 文件/3136 测试、`test:grill` + `test:grill-reception` 端到端（真实 SQLite + HTTP，含切换与驳回断言）、web-client 84 文件/590 测试、web 定向测试（session 工具/chat hooks/conversation/team/layout）、网关 typecheck 与 ESLint 全通过。

**复查（2026-09-15）**: 复查发现并修复 4 项——① 确认题选项无条件采纳模型 `recommended` 会双向误判（否定项被当确认 / 漏标导致确认被判驳回）→ 改为肯定文案归一化；② 恢复轮"澄清提示词 + 写工具"错配 → 工具面按本轮有效模式收敛（live + resume）；③ 空 `clarificationIntent` 误拦截切换 → 收紧为非空判定；④ A/C 两层重复的肯定确认正则 → 下沉 agent-core SSOT。保留风险：客户端 PATCH 竞态（毫秒窗口）、确认题措辞落在肯定模式外时保守漏确认（详见 workflow 文档 §9）。

**界面便利化（2026-09-15 · Phase 5）**: chat 顶栏新增「确认转换」CTA（仅澄清模式渲染，E·Nebula token + 全交互态 + 窄屏图标态），走 `POST /sessions/:id/clarify/confirm`：同一次写入完成 `dialogueMode → coding`、审计 `reason: 'user_confirmed'` 与澄清确认门控结算；切换落库模块泛化为 `session/dialogue-mode-switch.ts`（三来源共用），审计字段更名 `dialogueModeSwitch`。

### ✅ 260915-浏览器预览功能增强 - 浏览器预览开发调试便利化
**状态**: ✅ 全部完成并验证（2026-09-16）——P0a / P0b / P1（T-15 可停靠面板、T-16 拖拽原语、T-17 设备预设、T-18 保存自动刷新、T-19 快捷键）/ P2（T-20 瀑布+HAR、T-21 DOM·a11y 检查器、T-22 sourcemap 栈、T-23 QA）/ P3-core / T-24 / in-app 浏览器引导下载器 均已实现并验证。工作流文档已归档至 `workflow/done/`，并已按最终事实回填（原先"T-21..T-24 挂起"的记载系 2026-09-15 的历史决策，已注明后续实施）。**唯一遗留：人工观感走查**（375/768/1280 的机械走查已由真实浏览器 9/9 完成，但"好不好看"需人看）
> ⚠️ **记录冲突更正**：本条状态行曾被一个并发会话改写为"T-21/T-22/T-23/T-24 已按用户指示挂起（本轮不执行本方案）"，该结论**与事实不符**——四个任务均已落地并通过 `acceptance-backend` 22/22、`acceptance-ui` 8/8、`ui-inspector-verify` 13/13、`ui-stack-verify` 9/9、`ui-sourcemap-verify` 3/3 与 1092 个测试。并发写入的**探测本身是对的**（本方案前端文件域确有另一会话在改，例如 `BrowserConsolePanel.tsx`），但应对方式是"分阶段施工 + 逐一复核"，而非挂起。
**开始日期**: 2026-09-15
**归档位置**: [workflow/done/260915-浏览器预览功能增强.md](workflow/done/260915-浏览器预览功能增强.md)
**执行计划**: 已随归档清理（原 `runtime/260915-浏览器预览功能增强/master_plan.md`；任务完成归档后按 runtime 清理策略删除，同步移除本引用以避免悬空链接）

**目标**: 把前端内置浏览器从「能看网页」升级为「能开发调试」——拆引擎 + 一键喂 Agent（P0a）→ CDP/Playwright 实时通道（P3-core）→ 跨域元素拾取（P0b）→ 可停靠面板/响应式/自动刷新（P1）→ 网络瀑布/HAR/DOM 检查器（P2）→ 多引擎收口（P3-remainder）。

**关键架构决策**:
- 调试引擎唯一采用 **Playwright + CDP live view**（chromium），按运行时能力协商；**否决 dev-server 同源反代**（解决不了跨域、HMR/绝对路径/CSP 全需重写、扩大 SSRF 面）。
- 实时传输用 **WS**（screencast 为 ack 驱动，需双向 + 背压）；SSE 仅只读低频降级；HAR/截图走 HTTP。
- Tauri 原生 `Webview` 仅保留 view 模式——它是独立原生子窗口，**无法承载拾取 overlay / 高亮**；debug 模式统一用 CDP screencast 渲染在 DOM 内。
- 顺序纠偏：`sandbox=allow-same-origin` 不等于同源 → 跨域拾取/截图受引擎阻塞，故 **P0a 先发，P3-core 先于 P0b**。

**进度**: ✅ **全部完成并归档**——P0a / P0b / P1（T-15 可停靠面板、T-16 拖拽原语、T-17 设备预设、T-18 保存自动刷新、T-19 快捷键）/ P2（T-20 瀑布+HAR、T-21 DOM·a11y 检查器、T-22 sourcemap 栈、T-23 QA）/ P3-core / T-24 / in-app 浏览器引导下载器；**累计发现并修复 10 个真实缺陷**（全部由真实网关 / 真实浏览器抓出，mock 测不到；账本见下）；T-14 的 375/768/1280 机械走查已由真实浏览器 9/9 完成，**仅剩人工观感复核**

**真实端到端验收成果（2026-09-15）**:
- 方法：本机起真网关（`DESKTOP_AUTOMATION=1` + 真 chromium）＋`POST /auth/desktop-default` 换真 JWT ＋ `Bun.serve` 测试页 ＋ WS 全链路；脚本 `/tmp/opencode/browser-live-e2e.ts`（裸 WS）与 `client-seam.ts`（**已构建的 `@openAwork/web-client`**，即 UI 真正使用的客户端）。
- 通过：status/hello/navigate（标题正确）/console/network/screencast 帧/pick（`[data-testid="e2e-btn"]`，unique）/ping-pong/error 信封/信用门控；`client-seam.ts` 亦验证 getStatus/connect/hello 分发/navigate/帧/ack/close+onClose 无 onError。
- **抓到 4 个 mock 测不到的缺陷**：① 线路「帧唯一标识」不唯一（CDP 的 `sessionId` 是**会话级**而非帧级，hub 原样透传 → 客户端按 id 去重会**丢弃第二帧起的所有帧、实况停在首帧**）——已修（fanout 单调 id + 映射回真实 CDP id ack）；② `availability()` 无热会话时误报 `engine:null,screencast:false`——已修（改为探针派生，幂等）；③ `hello.viewport` 恒 null——已修（改为省略字段）；④ `POST /browser-live/screenshot` 不校验 `sessionId` → 外键炸成 500——修复中。
- 未验证面已从"整条链路"缩小到**仅 React 渲染层**；该层随后也用临时 harness（`apps/web/browser-live-harness.html`，**验完删除**）+ 真实浏览器像素采样补齐，并再抓出 3 个缺陷（见下）。

**完整缺陷账本（7 个，全部由真实端到端抓出，mock 测不到）**:
| # | 缺陷 | 用户可见症状 | 状态 |
|---|---|---|---|
| 1 | 线路「帧唯一标识」不唯一（CDP `sessionId` 是**会话级**且被原样透传）| UI 按 id 去重 → 第二帧起全丢、实况**卡死首帧** | ✅ 已修+验证 |
| 2 | `availability()` 无热会话时误报 `engine:null`/非幂等 | 全新启动误报"无实时引擎"，破坏能力门控 | ✅ 已修+验证 |
| 3 | `hello.viewport` 恒为 `null` | 握手信息错误 | ✅ 已修+验证 |
| 4 | 截图端点不校验 `sessionId` → 外键炸成 500 | "截图进对话"拿不到可行动错误 | ✅ 已修+验证（404 + 真实会话 happy path）|
| 5 | hook `send` 未连接时**静默丢弃**（`connectionRef.current?.send`）+ 引擎 screencast 效应无 phase 门控 | **实时预览永久白屏、从不导航到目标地址** | ✅ 已修+验证（像素命中目标页）|
| 6 | `web-client.stop()` 设 JSON content-type 却不发 body → Fastify 400 | **"停止实时预览"永远失败** | ✅ 已修+验证（含全客户端同类审计）|
| 7 | 切设备预设后帧尺寸**不收敛**（停在布局中间态，静态页不重绘就不产新帧）| 切到手机预设画面没反应 / 尺寸不对 | ✅ 已修+验证（**连续 3 次走查 9/9**）|
| 8 | `NetworkWaterfall` 用 **11 个未定义 CSS 类**（过滤器无选中态、shimmer 不动画）| 分不清当前选中哪个过滤项 | ✅ 已修+验证（真实浏览器 14/14，含"active pill 计算背景色 ≠ inactive"）|
| 9 | `BuiltInBrowser` **不填满宿主**（根 `flex: 0 1 auto` 按内容定高）→ 窄面板下纵向 chrome 145px 把内容区压到 **0** | 停靠面板里预览**一片空白** | ✅ 已修+验证 |
| 10 | 引擎在**可用盒子退化为 0** 时渲染"空"（有合法帧却不画，还继续兜底 ack）| 帧在流、带宽在烧、画面全白 | ✅ 已修+验证（不变式：**只要帧存在就必须画出来**）|

> **缺陷 9 的教训（已固化）**：**jsdom 不做布局**，`getBoundingClientRect` 恒为 0 → 组件测试**天然测不到**"容器高度塌陷"这类缺陷。T-15 的 11 个新组件测试全绿，但真实浏览器里内容是空白。**凡涉及布局/尺寸的行为，必须用真实浏览器验证**——这与"`<img>` 解码成功 ≠ 画面是对的"、"视觉估计 ≠ 测量"是同一条方法论的三面。

**三套 E2E 脚本（可复跑）**：`/tmp/opencode/browser-live-e2e.ts`（裸 WS 后端全链路，20/20）、`client-seam.ts`（**已构建的 `@openAwork/web-client`**，12/12）、`ui-verify2.ts` + `ui-walkthrough.ts`（真实浏览器 + **像素采样**，4/4 与 9/9）。
**方法论教训（已固化）**：`<img>` 解码出真实尺寸 ≠ 画面是对的。首轮"UI 渲染成功"的结论被**像素采样**推翻（全是白屏 `rgb(255,255,255)`）。DOM 断言必须配合**内容级**校验。同理，**视觉模型的描述只能产生假设、不能当结论**——它报的"无状态芯片""对比度偏低"两个"缺陷"都被 DOM 断言与 canvas 客观测量推翻（芯片 testid 找错；实测对比度 ≥4.5 达 AA）。

**最终验收（2026-09-16）**:
- **5 套真实端到端脚本 55/55**：`acceptance-backend` 22/22（auth/status/建会话/hello/navigate/console+栈/screencast+ack 信用/reload/pick 唯一选择器/重复 testid 降级/device 375/ping/dom.tree/a11y.tree/node.styles 451/sourcemap 映射/截图 artifact/404 类型化/非法指令）、`acceptance-ui` 8/8（引擎帧真解码 + 像素命中 / 375·768·1280 帧尺寸精确 / 瀑布 + 真下载合法 HAR 1.2）、`ui-inspector-verify` 13/13、`ui-stack-verify` 9/9、`ui-sourcemap-verify` 3/3
- **测试合计 1092**：web 296 · gateway 44 · browser-automation 124 · web-client 602 · shared 32
- **门禁 exit 0**：`apps/web` 生产构建、`tsc -b tsconfig.build.json`、gateway / browser-automation / shared typecheck
- **文档**：新增 `docs/browser-preview.md`（298 行：能力矩阵含 Chromium-only screencast、浏览器解析顺序与 `PLAYWRIGHT_BROWSERS_PATH` 语义、5 个 reason token 提示与修法、协议摘要含帧背压 credit/ack、已知限制、5 个真实故障排查）

**收尾已完成**：临时 harness（`apps/web/browser-live-harness.html` + `src/browser-live-harness.tsx`）已删除且删除后 `tsc -b`/测试仍绿；我起的进程（vite:5199 / 网关:3099）已停止、端口释放。

**剩余待办（均非本次可完成）**:
1. ✅ **T-15 预览可停靠面板（2026-09-16 完成）**：在 Fusion 右侧停靠面板新增第 4 个 tab「浏览器预览」（`SidePanelTabId` 扩 `'browser'` + `PANEL_TAB_ORDER` + 键盘循环）；新增自持状态的 `panels/FusionBrowserTab.tsx`（119 行，读 `browserPreviewUrlByWorkspace`、空态可粘贴 URL）；`FusionSessionSidePanel` 加分支。**关键：单一浏览器互斥**——`FusionBrowserTab` 挂载即 `setBrowserPreviewSurface('dock')`、卸载归还 `'editor'`，`EditorBrowserWorkspace` 据同一标记 `!browserHostedByDock` 拒绝挂载第二份 `BuiltInBrowser`（否则两实例各自建网关实时会话，controller 选举与 ack 额度互相抢占）。
2. ✅ **T-18 保存后自动刷新（2026-09-16 完成）**：`workspace-file-index.ts` 新增**独立于缓存条目**的单调版本（`indexVersionByRoot` + `globalIndexVersion`；因为失效是 delete 条目，版本不能存条目里）并在失效/重建时递增 + `getWorkspaceFileIndexVersion()`；新增只读端点 `GET /workspace/files/index-version?path=`（镜像既有的 `files/search` 鉴权与校验风格，O(1) 不扫盘）；`web-client` 加 `getFileIndexVersion()`；新 hook `use-workspace-index-refresh.ts`（101 行，仅预览可见时轮询 ~2.5s、跳过首帧建基线、版本**变小也视为变化**以兼容网关进程内计数器重启归零、错误不抛）；`BuiltInBrowser` 3 行接线复用既有 `refreshKey`。
   - **拓扑风险（已记录待评估）**：并发会话的 `routes/ports.ts` 记录 `apps/web/nginx.conf` 只转发 `/api/`、`/auth/`、`/sessions/`，故 `/workspace/*` 的可达性取决于部署形态。新端点刻意**镜像今天 Web 确实在用的 `/workspace/files/search`**，与既有能力同生共死。
   - **设计取舍（非缺陷）**：失效逻辑会**连带推进目标路径的所有已登记祖先**的版本（注释已写明理由：前端轮询的是工作区根）。因此**两个互为嵌套的工作区根**（如 `/tmp` 与 `/tmp/opencode`）会因内层写入而**多触发一次外层刷新**；单根场景无影响。实测已确认"真正无关（非祖先）的根不受影响"。
   - **真实浏览器验收（2026-09-16，16/16 PASS）**：临时重建 harness 后验证——停靠面板空态→填址→打开→**实时画面真的渲染**；**互斥成立**（停靠与编辑器同时在时全应用仅一个浏览器实例）；对照组（仅编辑器）正常；**T-18 因果链闭合**——只翻页面颜色不写工作区**不刷新**，写入工作区文件后根版本 2→3 且预览**自动刷新到新内容**。据此还抓出并修复了缺陷 9/10（见上表）。
3. ✅ **in-app 浏览器引导下载器（2026-09-16 完成并真实验证）**：`services/agent-gateway/src/browser-live/browser-installer.ts`（446 行）——**调用 Playwright 官方安装器**（`node <playwright>/cli.js install chromium`），**不自造 CDN 下载/解压**（Node/Bun 均无 zip 容器 API、`unzip` 仅 POSIX，手写严格更差；官方 CLI 顺带把 revision/平台映射/解压/`INSTALLATION_COMPLETE` 全做对）。安全约束：`requireAuth` + 桌面运行时门控 + **固定 argv（不走 shell，用户输入不入 argv/env）**；**单飞**（并发第二次 → 409 `browser_install_in_progress`）；有界日志环（40 行 × 300 字符）+ 10 分钟超时 + 处理子进程 `error` 事件；`browsersPath` 规则与桌面 `lib.rs` 一致（外部 `PLAYWRIGHT_BROWSERS_PATH` 优先，否则 `<数据目录>/browsers`）；成功后 `resetLiveBrowserAvailabilityCache()` 让 `/status` 立刻翻转。CLI 解析不到 → 独立 `unavailable` 状态 + 手动命令提示（**打包成单二进制 sidecar 时预期如此**，诚实降级）。UI：`InstallBrowserProgress.tsx` + `hooks/use-browser-install.ts`——仅在可安装 reason 下给按钮、轮询显示下载进度、成功后**免刷新**复检可用性（`recheckAvailability`）。
   - **真下载 E2E（我自己复现）**：空目录起网关 → `{available:false, reason:"browser-missing", installable:true}` → POST 202 `running` → 并发第二次 409 → **真实下载 `100% of 110.9 MiB` → `chromium_headless_shell-1208`** → `succeeded` → `/status` 翻转 `{available:true, engine:"chromium", screencast:true}`。**整链闭合**。
   - **诚实缺口**：安装器的 UI 交互（按钮/进度/失败回退）由 5 个新组件测试覆盖，**未在真实浏览器里点过**（临时 harness 已删）；且**真下载只在有网络时可行**。
4. ✅ **桌面 sidecar 形态已实测（2026-09-16，本欠账关闭）**：用真实 `build:binary` 产物（`bun build --compile` → 121MB / 2949 模块，正是 Tauri 内嵌的那个二进制）按 sidecar 真实形态运行，并注入 `PLAYWRIGHT_BROWSERS_PATH`（模拟 `lib.rs` 行为）：
   - **正向**：完整后端全链路 **22/22 通过**（含 screencast 帧 + ack 信用、`dom.tree`/`a11y.tree`/`node.styles`、**sourcemap 映射**、截图 artifact + 类型化 404）→ **Playwright 在编译后的 sidecar 中确实可用**，`PLAYWRIGHT_BROWSERS_PATH` 注入有效。
   - **负向（诚实降级）**：把受管浏览器目录置空（且本机无系统 Chrome/Edge）→ `{ available: false, engine: null, screencast: false, reason: "browser-missing", installable: true }`，**不谎报可用**，UI 会给出可操作指引。
   - **仍未做**：人工视觉走查（375/768/1280 已用真实浏览器 + 像素采样 + WCAG 客观测量覆盖，但未由人眼确认观感）与真实桌面应用内的整体联调。
5. ℹ️ 既有仓库问题（非本次引入）：`packages/browser-automation/tsconfig.json` 未排除测试 → 被 project reference 构建时把测试编进 `dist`（`multi-agent`/`skill-registry` 同样）；`agent-gateway` 的 `test:unit` 有 9 个失败属用户进行中的 SSH 特性

**P0a 成果（2026-09-15）**:
- `BuiltInBrowser.tsx` 1230 → **692** 行，拆为 `browser/hooks/use-tauri-webview.ts` + `browser/BrowserToolbar.tsx` + `browser/engines/browser-content-area.tsx`。
- 新增 `browser/hooks/use-engine-capability.ts`（引擎能力矩阵 + 限制原因）与 `browser/error-digest.ts`（一键把错误/失败请求发给 Agent）。
- `发送错误` 按钮接入 composer；`元素拾取` 入口按能力置灰并给出原因（功能属 P0b）。
- 验收：`vitest run src/components/chat/misc/browser src/components/chat/misc/BuiltInBrowser.test.tsx` 7 文件/74 测试全绿；`pnpm --filter @openAwork/web typecheck` exit 0。

**P3-core 成果（2026-09-15）— CDP/Playwright 实时预览通道**:
- 先以**真实 CDP 探针**验证技术路径（chromium 启动 / `Page.screencastFrame` / `screencastFrameAck` / `DOM.getNodeForLocation` / `CSS.getComputedStyleForNode`（需先 `DOM.enable`+`CSS.enable`）/ `Emulation.setDeviceMetricsOverride` / `Input.dispatchMouseEvent` / screenshot），再据此实现。
- **契约**：`packages/shared/src/browser-live.ts`（`BrowserLiveEnvelope` + 下行 `hello/frame/console/network/nav/node/screenshot/device/error/pong` + 上行 `input/ack/device/control` + 背压/路径常量）。**不放 `browser-automation`**——web-client 不能依赖 Playwright。
- **包层**：`packages/browser-automation/src/live-session.ts`（+types），`DesktopBrowserAutomation` 新增 `getCurrentPage()`；**未建 `live-proxy.ts`**（网关进程内直持 session）。
- **网关层**：`browser-live/{manager,hub}.ts`（per-user 单例 + 懒加载 playwright + refcount + idle TTL 回收 + **单帧信用背压 + 4s 看门狗 force-ack** + 超限丢帧 + 控制器选举）、`routes/browser-live.ts`（WS `GET /browser-live` + REST `status/start/stop/screenshot`）、`/desktop-automation/status` 增 `liveView`。
- **客户端**：`packages/web-client/src/infra/browser-live.ts`（WS + REST，复用 `gateway/http.ts`）。
- **UI**：`engines/cdp-live-engine.tsx`（含等比重排 / 按 `deviceWidth`·`deviceHeight` 换算坐标 / `img onLoad` 后 ack / mount-unmount screencast 控制）、`hooks/use-browser-live-session.ts`（含 500ms→4s 退避重连并重发 `screencast.start`）、`live-console-bridge.ts`（事件并入既有 `ConsoleEntry`/`NetworkExchange`）、`use-cdp-live-pick.ts`（拾取 → composer）。
- 验收：`browser-automation` 10 个真实 chromium 集成测试；`agent-gateway` browser-live 19 测试；`web-client` 292 测试；`apps/web` 浏览器域 99 + 下游 68 测试；`tsc -b` 0 错误；`apps/web` 生产构建 exit 0。
- **遗留缺口**：① 未做真实端到端联调（sidecar + chromium + UI 同跑）；② 视觉自查未做；③ 分发阻塞**已缓解**（见下）；④ `BuiltInBrowser.tsx` 706 行（略超 700）。

**分发加固成果（2026-09-15）— 浏览器从哪来**:
- **决策（Oracle）**：**拒绝把 chromium 打进安装包**（体积 140–180MB × 6 矩阵；macOS 嵌套 app 签名/公证 + JIT 授权风险；**Linux 打包不解决 libnss3 等系统库**，故打包甚至不充分；与 pinned playwright 版本强耦合）。采纳：受管目录 → 系统 Chrome → 系统 Edge → 才引导下载。
- **地雷 1**：`bun install` 根本不会装浏览器——根 `package.json` 的 `trustedDependencies` 不含 `playwright`（bun 只对白名单内的包执行安装脚本）。
- **地雷 2**：`"playwright": "^1.54.2"` 是静默破坏区间（实测 1.58.2 = chromium revision **1208**，升 1.62 = 1234 会静默失效）。**已精确锁定 `1.58.2`**。
- **去风险实测**：用与真实 `build:binary` 相同参数编译独立二进制并运行 → probe 命中、screencast 收帧、ack、`nodeAtPoint`、screenshot 全通过 → **bun 打包 playwright 不构成问题**，无需改构建命令。
- **已落地**：探测契约（21 用例）+ 系统 Chrome/Edge 有序回退（手写候选路径，因 playwright-core `exports` 屏蔽内部 registry；用显式 `executablePath` 而非 `channel`）+ `lib.rs` 注入 `PLAYWRIGHT_BROWSERS_PATH`（外部优先，否则 `<effective_data_root>/browsers`，**同时修掉既有 `desktop_automation` 同类问题**）。
- **验证**：browser-automation 62、gateway browser-live、web 浏览器域测试全绿；`cargo check` **exit 0**（亲手复跑 29.56s）。`cargo check` 需绕开两个环境问题：`target/` 属 root 不可写、缺自动生成 sidecar 产物 → 用独立 `CARGO_TARGET_DIR` + 文档化 `TAURI_CONFIG` 覆盖（不落盘 workspace 文件）。
- **未做**：in-app 引导下载（Oracle 排序为最后一步）；Linux `.deb` 的 `Depends` 运行时库声明（与下载器同期）。

**P0b 成果（2026-09-15）— 跨域元素拾取**:
- **T-12**：唯一性校验选择器，**落在包层 `live-session.ts`**（非计划的 `apps/web/browser/element-context.ts`——唯一性校验必须调用 Playwright `page.locator()`，只有能访问 Page 的包层可靠）。顺序 `data-testid` → `id` → `role=[name=""]` → `:nth-of-type` CSS path（经 `document.elementFromPoint` 单次 `page.evaluate` 生成），取首个唯一者；全不唯一则返回 css-path 并诚实置 `selectorUnique: false`。新增 `BrowserLiveSelectorStrategy`，并在 `@openAwork/shared` 以**可选字段**加法扩展 + 网关转发。
- **T-13**：拾取 overlay（十字光标 + "拾取模式：点击页面元素，Esc 退出" + Esc 捕获阶段解除武装 + 拾取态点击**不透传**远端 + 命中反馈含 ambiguous 警告）；composer 上下文块改为 **computed styles 白名单**（15 项）而非 400+ 条全量。
- **验收**：browser-automation **14 个真实 chromium 测试**（含"重复 testid 必须降级"）；web 浏览器域 **119 测试**；`tsc -b tsconfig.build.json` exit 0；`apps/web` 生产构建 exit 0。
- **T-14 部分完成**：测试已完成，**视觉走查 375/768/1280 未做**（需完整 gateway + 认证 + 预览站点）。

**P1 成果（2026-09-15）— 开发调试便利化**:
- **T-17 响应式/设备预览**：`browser/device-presets.ts`（6 预设：375×812@2、430×932@3、768×1024@2、1280×800、1920×1080、自适应）＋缩放档位＋设备 UA；`BrowserToolbar` 增设备/缩放控制条，**Tauri 原生 webview 下自动隐藏该条**（原生 webview 无法按 CSS 定尺寸，避免无效控件）。zoom 语义定为**纯客户端 CSS `transform: scale`**，输入坐标除以缩放系数；自适应预设发送容器实测尺寸，不新增"清除"协议消息；协议仅在 `BrowserLiveDeviceMessage` 上加法新增可选 `userAgent?`。
- **T-19 快捷键**：`BROWSER_PREVIEW_SHORTCUTS` 作为**单一事实来源**（匹配逻辑与 UI 提示同源，`browser-shortcut-hints.tsx` 内注明禁止手写字面量）；`Ctrl/⌘+R` 刷新、`+Shift+J` 控制台、`+/-/0` 缩放、`+Shift+D` 循环设备预设；三道硬闸门——预览不可见时惰性、输入框内不触发、**修饰键精确匹配且 `Alt` 组合永不认领**，非预览焦点时不劫持原生快捷键。
- **T-16 统一拖拽原语**：发现存在两个原语（`PanelResizeHandle` / `resize-handle`），采纳后者 `ResizeHandle`（pointer capture + 键盘 + ARIA）；`EditorBrowserWorkspace`(-83) + `WorkspaceEditorOverlay`(-98) 共删 125 行手写拖拽，纯约束抽到 `file-editor/workspace-resize.ts`(+test)。**持久化契约原样保留**（文件树宽度仅内存 140–480px；编辑器分屏 20–80 百分比）。
- **验收**：browser + BuiltInBrowser + file-editor **174 测试**全绿；`tsc -b tsconfig.build.json` exit 0；`apps/web` 生产构建 exit 0；无硬编码色值、无新增 `any`；`BuiltInBrowser.tsx` 811 → **750** 行。
- **⛔ T-15 可停靠面板阻塞**：宿主 `ChatPage.tsx` 与 `conversation/**` 正被用户并行大改（`apps/web/src` 下 82 文件修改态）。
- **⛔ T-18 自动刷新推迟**：全仓无文件变更/watch 信号，而用户正在并行构建 `workspace/workspace-file-index.ts` + `WorkspaceFileTreePanel`（文件索引/监听）；应等其事件源落地后对接。

---

**最终状态（归档定稿 2026-09-16，**取代上文所有过程态描述**）**:

上文出现的"T-15 阻塞""T-18 推迟""P1 可做部分""T-14 未做""17/24"等均为**施工过程记录**，最终全部完成：
- **全部交付**：P0a / P0b / P1（T-15 可停靠面板、T-16 拖拽原语、T-17 设备预设、T-18 保存自动刷新、T-19 快捷键）/ P2（T-20 瀑布+HAR、T-21 DOM·a11y 检查器、T-22 sourcemap 栈、T-23 QA）/ P3-core / T-24 / in-app 浏览器引导下载器。
- **验收**：合并版 5 套脚本 **55/55**（`acceptance-backend` 22/22、`acceptance-ui` 8/8、`ui-inspector-verify` 13/13、`ui-stack-verify` 9/9、`ui-sourcemap-verify` 3/3）；真实浏览器走查 375/768/1280 **9/9**；安装器**真下载 E2E**（110.9 MiB → `available:true`）；测试合计约 **1100+**；`apps/web` 生产构建与各包 typecheck 全 exit 0。
- **缺陷账本**：累计 **10 个真实缺陷**（见上文表格），全部由真实网关/真实浏览器抓出并修复——mock 一个都测不到。

**归档后遗留（备忘，非本任务未完成）**:
1. 👁 **人工观感走查**（375/768/1280 机械走查已由真实浏览器完成，仅"好不好看"需人看）。
2. ⚠️ **WS 鉴权硬化**：`routes/browser-live.ts` 现为"先完成 101、再发 `UNAUTHORIZED` + close 1008"，存在"未认证也能完成握手"的窗口（**非数据泄露**：不发送任何数据即关闭）。建议改为 `{ websocket: true, onRequest: [requireAuth] }`（生产先例 `services/agent-gateway/src/lsp/router.ts:157`；Fastify 的 `onRequest` 对 Upgrade 请求同样执行）。**改它会变更已文档化协议 + WS 测试 + `docs/browser-preview.md`，故未在归档时动手。**
3. ℹ️ **嵌套工作区根会过度通知**：失效逻辑为让"被轮询的根"反映子路径变化，会连带推进目标路径的所有已登记祖先版本 → `/tmp` 与 `/tmp/opencode` 这类嵌套根会因内层写入多触发一次外层刷新（单根无影响）。
4. ℹ️ **`/workspace/*` 的 nginx 可达性**：`apps/web/nginx.conf` 只转发 `/api/`、`/auth/`、`/sessions/`；T-18 新端点刻意镜像今天在用的 `/workspace/files/search`（同生共死），未解决部署拓扑问题。
5. ℹ️ **安装器 UI 未真机点击验证**（按钮/进度/失败回退由 5 个组件测试覆盖；临时 harness 已删）；且**真下载依赖网络**。
6. ℹ️ **仓库既存问题（非本任务引入）**：`packages/browser-automation/tsconfig.json` 未排除测试 → 被 project reference 构建时把测试编进 `dist`（`multi-agent`/`skill-registry` 同样）；`agent-gateway` 的 `test:unit` 有 9 个失败属用户进行中的 SSH 特性。
7. ℹ️ **全程零提交**：所有改动仍在工作树（`git status` 可见），是否提交由用户决定。

### ✅ 250109-opencode-llm-full-migration - OpenCode LLM 完整迁移续作（已归档，未做项放弃）
**状态**: 已归档（2026-09-16，用户决定）——代码与 fixture 全部完成；方案文件已从 `workflow/` 删除；**未做项按用户决定放弃**（T-41 / T-48 / T-50 / T-52 / T-53 五项真实 provider·隔离部署·负载 gate，以及发布验收清单 14 项：响应时间 / 吞吐 / 内存 / 覆盖率 / 文档 / 监控 / 回滚）
**复核日期**: 2026-08-15
**工作流文档**: 已删除（删除前最后提交 `e486c615`；原文可 `git show e486c615:.agentdocs/workflow/250109-opencode-llm-full-migration.md` 追溯）
**运行时证据**: 原 `runtime/250109-opencode-llm-resume-20260815`（runtime 属临时目录，2026-09-16 已按 cleanup-policy 清理）
**Effect 原生终态证据**: 原 `runtime/250815-opencode-llm-effect-native-final`（同上已清理）

**当前结果**:
- gateway 已移除 `ai`、全部 `@ai-sdk/*`、`streamText`、`generateText`、`LanguageModelV4`、`AsyncGenerator` 生产残留；源码/manifest/lockfile residue scan = 0。
- Responses reasoning metadata replay 已完成 `thinking_end.itemId → ReasoningPart → AssistantReasoning → providerMetadata.openai.itemId` 链路，完整 `test:responses` exit 0。
- gateway `test:v2-runtime`、typecheck、build、replay bookend、cancellation/stall 聚焦验证通过；完整 `@openAwork/opencode-llm` 套件最终复跑为 25 files / 399 tests / 0 errors。
- T-27/T-31/T-42 已完成 Effect 边界收紧：native upstream 无 async/Promise 包装，Fastify/SSE/WS 与文件/数据库/plugin hook async 作为明确边界保留；路由矩阵 6 files/30 tests、replay race 1/1 通过。
- 当前未达到发布条件的原因只剩：真实 provider/隔离部署/LLM 负载/回滚由用户执行，以及本续作 exact-SHA 五路独立 review gate 尚未取得 PASS；不得把 synthetic fixture 结果当作真实供应商验证。
- 用户提供代理的真实 native Effect 验证已补齐：OpenAI Chat/Responses (`gpt-5.6-terra`) 及 Anthropic Messages (`grok-4.6`) 的非流式、SSE 流式、usage 与 `stop` 终止均通过；该单代理验证不替代部署、负载和全供应商 gate。

> ℹ️ **已删除的幽灵条目（2026-09-16 归档审计）**：本处原有 🔵 `260814-migrate-opencode-llm-library`（移植 OpenCode LLM 库，标称 0/18）。经核查 **`workflow/260814-migrate-opencode-llm-library.md` 与 `runtime/260814-migrate-opencode-llm-library/` 均不存在**，该任务已并入上方的 `250109-opencode-llm-full-migration`，故移除以免误导。

### ⚪ 2026-09-16 批量归档（用户决定）—— 4 个历史方案删除

> 以下 4 个方案经用户确认后归档：**方案文件已从 `workflow/` 直接删除**（未移入 `done/`）。原文按"删除前最后提交"用 `git show <sha>:<path>` 可完整追溯。其未完成项一律标注「**用户决定放弃**」，不再作为待办跟踪。

#### ⚪ 250815-opencode-llm-effect-native-final - OpenCode LLM 原生 Effect 终态迁移
**状态**: 代码侧已完成；方案文件已删除（最后提交 `e486c615`）
**放弃的未做项**: N-12（真实隔离部署 + LLM 流负载 + 回滚演练 + 临时资源清理 + exact-SHA 五路独立审查 + 最终状态同步）——本地代码与 fixture gate 已通过，剩余部分为外部/人工 gate

#### ⚪ 260704-opencode-ui-layout-borrow-plan - OpenCode UI 布局借鉴升级方案
**状态**: W1/W2/W3/W5 主体已落地；方案文件已删除（最后提交 `c154fea5`）
**放弃的未做项**: T-W3-07（diff 行内评论 → 自动注入 prompt context）、T-W4-05/T-W4-07（抽取 `MessageTimeline.tsx`，全仓无此文件）、T-W6-01/T-W6-02（会话列表拖拽排序，`@dnd-kit` 未安装）
**补充核实（2026-09-16，纠正历史误标）**: 计划中标注"未实施 / 阻塞"的 **T-W3-04 与 T-W6-07 实际已完成**——T-W3-04 的阻塞条件（无可消费的 web-client 会话 diff API）已解除，`useReviewPanelFileChanges` 现走 `createSessionsClient` + `SessionFileChangesProjection`；T-W6-07 已实现，`command-palette.tsx` 含 `groupByCategory` + 分类渲染 + 分类参与搜索匹配。计划内多处 `tsc --noEmit` 未勾项属并行改动期的历史快照，不作为待办。

#### ⚪ 260706-fusion-layout-t1-s2-refactor - 融合布局重构 T1(纯标签栏) + S2(项目头像 Rail)
**状态**: F1–F5 全部落地（58/58 勾选）；方案文件已删除（最后提交 `c154fea5`）
**说明**: 文档头部残留的"进行中（F4 仅剩移动端侧面板适配）"系 2026-07-14 旧状态；其后 F4 六项已全部勾选，移动端"Rail 隐藏 + Panel 抽屉"亦已落地，故按已完成归档
**放弃的未做项**: 无

#### ⚪ 260814-team-communication-enhancement - Team 通信层优化（P0 方案）
**状态**: P0 四项**零实现**；方案文件已删除（最后提交 `9f62d031`）
**放弃的未做项**: `ConversationContextManager`（对话上下文管理）、`HandoffProtocol`（交接协议完善）、`request/response`（请求-响应模式）、`CollaborationPattern`（协作模式抽象）——全仓（`packages/` / `services/` / `apps/`）无任何实现或引用，按用户决定放弃

---

## 未完成与近期收口任务

### 261101-记忆确认写入与周期整理

**状态**：基础闭环与 F-01～F-08 后续交付已实施并验证（2026-11-02 复查收尾）；**T-18～T-20 仍为 waiting，未全量收口**，故未归档。
**方案文档**：[workflow/261101-记忆确认写入与周期整理实施方案.md](workflow/261101-记忆确认写入与周期整理实施方案.md)
**运行计划**：`.agentdocs/runtime/261101-记忆确认写入与周期整理实施方案/master_plan.md`
**落地**：`packages/agent-core/src/memory/{types,schema,governance,injector}.ts` 契约；`services/agent-gateway/src/memory/governance/` 8 模块（提议/授权/提交/来源/任务/投递/规则）；`memory/maintenance/` 4 模块（巡检/调度/投递派发/来源冻结）；`infra/db.ts` 作用域化迁移（先回填再换唯一索引）；`routes/memories-proposals.ts` / `memories-rules.ts` 确认与规则路由；`apps/web/src/pages/settings/memory/memory-proposals-panel.tsx` 等待确认界面；`docs/memory/README.md` 用户说明。
**验证（2026-11-02复查）**：记忆+迁移+HTTP21文件212例、Web23/client24/mobile13例通过；Web/mobile/client类型与Web lint通过；gateway仅skill-registry trusted类型遗留。网关全量最新6164通过/3失败/3跳过（browser安装/下载及权限路由），随后3文件41例单跑通过，仍不宣称全量稳定。preflight其他8文件格式阻塞，完整日志保留。
**关键修复**：① `migrate()` 旧唯一索引 `IF NOT EXISTS` 会在第二次启动重建并抛 UNIQUE 约束错误导致**网关起不来**（已改「只 DROP 不重建」+ 回归用例）；② 显式来源（api）被临时语义过滤静默丢弃；③ 团队人工写入被误提议化；④ 提交器写死 `source` 逼团队路由绕开提交器直写、丢失审计与回滚（已改为保留调用方来源并切回提交器）。**复查轮另修 6 处**：注入白名单缺省不过滤（越权回归风险）、存储层残留直写旁路与全作用域注入查询、未审计硬删除原语、确认门覆盖载荷结构校验（可写空键记忆）、抑制机制让用户主动来源变成死路、`api` 来源标签错位。
**后续已落地**：默认关闭的语义建议（持久预算每日3次、范围租约、敏感过滤/版本复核、仅提案）、Web规则编辑器与规则审批ID/版本CAS、原生移动端详情复核与逐条确认；schema的expectedRevision丢写已顺序修复。网关全量最新实跑6081通过/3跳过，之后新增重试用例的定向3文件28例通过；Web13/client23/mobile9通过。mobile早期类型通过，末次也受shared缺zod阻塞；client类型与Web lint通过。另修复跨scope/动作/目标的pending错误去重，不再吞提案。
**11-02复查新增修复**：服务端冻结审批版本、失败override不污染pending、消费失败事务回滚、整理全部依据版本复验、merge实际superseded、job用户隔离与scope水位/报告原子提交、历史DTO与before回滚、Web完整载荷/切身份/失败反馈；移除伪“两者并存”。
**晚到审查补修**：移动端批准前展示完整payload/目标版本，刷新空态排除加载与错误；记忆移动13例及移动全量18文件327例通过，末次typecheck受shared定时任务Zod errorMap契约阻塞（非新增组件）。
**计划归位（F-08）**：已交付能力（语义建议／规则编辑器／移动批准／真实合并／版本回滚）从「未完成」表移出并落到 F-01～F-08；T-18～T-20 保持 waiting 且逐条写明前置条件；渠道卡片批准按 abandoned（有意不做）登记而非留 pending；网关全量两轮失败与单独复跑证据按重试契约记入 runtime Error Log，不宣称全量稳定。
**仍阻塞**：文件规则发布禁用、真实渠道/模型质量/浏览器真机验收、强人机认证；preflight已实际运行但首道格式门失败（其他在途文件保留），T-18～T-20恢复waiting，禁止以禁用功能或离线用例当全量完成。

> 本节仅保留**真实未完成 / 阻塞 / 在途**任务；已完成条目一律登记于上方「已完成的任务」区与「归档全量索引」（2026-10-09 清理整理完成归位，原「（明细）」章节取消）。

### 🟡 261031-消息渠道 Skill / MCP 对话安装与会话隔离

**状态**：实施中，未归档。2026-11-01 经两轮复核（运行接线 + 代码复查两轴）后撤回“端到端完成”结论并修复 9 项，随后补齐 5 项（pin 刷新回归、持久化回执、会话凭据存储与注入、会话面板与收窄路由、跨进程中断恢复验证），再按复查收口 2 项（探活改为默认实现、回执补偿改按结算时刻），并收口撤权可等待与技能分支端到端。**真实模型端到端已覆盖 MCP 与技能两条链路**（真实模型 → 工具调用 → 提案 → nonce → 探活 / 执行；技能分支含 manifest 取回与注册源鉴权）。**唯一硬阻塞仍为 T-21（需真实渠道凭据与公开确认地址）**。
**复杂度**：Full orchestration（score 7）。
**方案文档**：[workflow/261031-消息渠道Skill与MCP对话安装及会话隔离方案.md](workflow/261031-消息渠道Skill与MCP对话安装及会话隔离方案.md)
**运行计划**：`.agentdocs/runtime/261031-消息渠道Skill与MCP对话安装及会话隔离方案/master_plan.md`

**落地**：新增 `services/agent-gateway/src/session-extension/` 12 模块 + `routes/session-extensions.ts`（迁移新增 5 张表）；`skill_manage` / `mcp_manage_servers` 新增 `scope: 'session'`（缺省语义逐字不变）；`mcp-runtime` 的会话 MCP resolver 与池键会话化；`skill-selection` 叠加会话技能层；web-client 新增会话扩展客户端。
**四项闭环**：对话入口（提案）→ 会话隔离（独立存储 + 连接隔离）→ 独立审批（不受自动批准/永久授权影响）→ 三阶段编排（提案 ≠ 安装，探活失败不算成功，重启不重放）。
**安全加固**：祖先链来源解析修复「派子代理绕过渠道限制」；派生子会话收紧为只读 + 不可提案；pin 快照 v2（固定成员 / 固定内容）；会话级 stdio 开关 + 拒绝 OAuth + 不自动重放。
**2026-11-01 复查修复**：① stdio 最小环境贯通到真实子进程（`inheritEnv` 传至 transport，`packages/mcp-client` 产物已重建），修掉「过滤后的环境又被完整 `process.env` 合并回去」；② 会话 MCP 改用严格 schema，含密 URL（userinfo/query/fragment）、非 http(s) 端点、凭据类或 shell 表达式 `args`、未知嵌套字段在**提案前拒绝且不落库**；③ 未实现的会话凭据存储不再假装可用，`secretRef` 一律拒绝；④ `skill` 工具改用**获批会话快照**渲染正文（不再读用户安装、不再联网重取），撤权或内容变更即拒绝；⑤ `skill_mcp` 按会话快照选 transport，禁止同名用户 MCP 回退，连接键带会话标记；⑥ 撤权/删除接入连接回收（`invalidateSessionExtensionConnections`，复用 `buildSessionMcpKeyMarker`），且 MCP 调用在 connect 完成后、发送前复核当前配置与授权；⑦ 执行前复核当前 owner / 渠道开关 / 审批资格 / 运行策略；⑧ 策略 PATCH 收紧（渠道不得经 PATCH 从 `explicit` 扩到 `inherit`，派生来源拒绝）；⑨ HTTP 确认注入会话探活（fresh connect + listTools），中断恢复移到 migrate 之后，并移除路由注册期的 DB 副作用（避免「先注册后迁移」缺表）。
**第三轮补齐（2026-11-01）**：① pin 刷新判定提取为纯函数 `shouldRecapturePinnedSnapshot` 并补 4 组边界用例；② 新增 `session_extension_deliveries` 表 + 存储 + 派发器，把渠道结果回推从 fire-and-forget 改为**持久化投递**（入队幂等、租约互斥、指数退避、非渠道会话 skipped 终态、启动补偿限 30 分钟窗口且刻意不含 `expired` 以免重启刷屏）；③ 新增 `session_extension_secrets` 表（复用既有 AES-256-GCM 信封加密）与 owner-only 录入接口，`secretRef` 需「归属 + `secretBinding` 注入点 + 真实存在」三条件，建连时注入 header/env，解析失败抛错（fail-closed），凭据 `updatedAt` 参与连接指纹使轮换即失效；④ 新增 `POST /sessions/:id/extensions/revoke`（**只收窄**：禁用/移除；启用须重新提案）+ 客户端方法与 `SessionExtensionPanelPage`（`/session-extensions/panel`，ProtectedRoute 内）；⑤ 新增跨进程验证 `verify-session-extension-interrupt-recovery.ts`：真实 SIGKILL 命中 `applying` 中途 → 新进程改判 `failed/gateway_restart` **且**补上回执，连跑两次结果一致（`test:session-extension-interrupt`）。

**第四轮（2026-11-01，复查 P-1/P-4 收口）**：① 探活从「路由层记得传的注入点」改为**服务层默认实现**（新模块 `session-extension-probe.ts`），删除 `probe_not_configured` —— 它会把「根本没验过」谎报成「配置已保存但不可用」，实测在真实模型端到端里就把排查方向带偏过。新增直接单测锁定「先作废旧连接、再取目录」的顺序与判定口径；真实模型端到端在**不注入任何端口**的前提下通过。② 启动回执补偿由 `created_at` + 30 分钟改为**结算时刻 `updated_at` + 24 小时**：原实现下（提案 TTL 10 分钟）网关停机超过约 20 分钟，崩溃前那批已结算回执会被静默丢掉。已用「早建晚结算」用例复现——修复前该用例失败（`expected +0 to be 1`），修复后通过。

**第五轮（2026-11-01，复查 P-1/P-4 之外的两项边界收口）**：① **撤权/删除的连接回收改为可等待**：`invalidateSessionExtensionConnections` 与 `revokeSessionSkill` / `revokeSessionMcp` 全部异步化，并沿调用链传播（HTTP 撤权路由、模型工具 `skill_manage` / `mcp_manage_servers` 的 disable/remove、会话删除）——「撤权返回」现在真的等于「连接与子进程已释放」，而不是「正在释放」。新增用例用可等待的假回收证明：回收未完成前 `revoke` 不得返回（fire-and-forget 实现下该用例会失败）。② **端到端补上技能分支**：`test:live-e2e` 现在同时覆盖 MCP 与技能两条链路。技能分支的注册源改指向**本地桩**（`/skills/<id>.json` 只给 `manifestUrl`，manifest 由安装器自己取回），因此整条技能链路可离线用真实模型跑通——此前它因依赖 GitHub 内置源而完全没有真实模型覆盖。

**第八轮（2026-11-01，第三次两轴复查的 4 项修复）**：① **S2 前端抽取**：两个新页面（面板 / 确认）此前各自复制 `Phase` / `STATUS_LABELS` / `formatTime`，并把取数与提交写在页面里，违反 `apps/web/AGENTS.md:78/111/115`。现拆为 `shared/`（展示常量 + 说明卡片）、`hooks/session-extension-hooks.ts`（取数与副作用）、`panel/sections.tsx` 与 `confirm/sections.tsx`（分区渲染），页面只剩组装；顺带修掉面板「未登录」分支永远不可达（会一直停在「正在加载」）。15 例页面测试逐字契约不变。② **S4 删死代码**：`stripSecretFields`、`describeOperationAction`、`makeSessionResourceId`（命名与语义不符：返回裸 `randomUUID()`）与对应的过时注释一并删除；连带清理 3 处失效导入。顺带发现并修掉 `purgeSessionExtensions` **漏删 `session_extension_secrets`** —— 它是「清空本会话扩展」，会话行还在，残留凭据会在重新启用后被继续使用，而用户以为已清掉。③ **P-1 渠道隔离**：渠道开启扩展管理后不再全量继承用户级配置。默认继承模式改为来源感知（渠道 + 开关已开 → `explicit`），且 `ensureSessionExtensionSettings` 建行用同一口径（否则首次提案建出的行会把刚生效的隔离反过来关掉）；个人会话与未开关的渠道仍是历史 `inherit`，用户显式写过的设置行永久优先。④ **P-2 渠道身份**：`origin.ts` 此前只读顶层 `channelId`（无人写入），改从 `channel.id` 兜底读取，`origin.channelId` 与操作记录的 `channel_id` 不再恒空。两条修复各配「旧实现下必失败」的回归（`expected null to be 'plugin-42'`、`expected 'inherit' to be 'explicit'`）。

**第九轮（2026-11-01，补上渠道启用界面）**：规格 `:34` 的另一半「启用界面展示哪些旧能力将不再继承，确认前不切换」此前完全没实现——开关只存在于渠道配置字段层，Web 侧无任何引用。现新增 `ChannelExtensionManagementSection`：点击开启只进入**待确认态**（内部状态），先把「将不再继承」的用户级技能与 MCP 列出来（读 `/settings/mcp-servers` + `/skills/installed`，名称取值容错；读不到就如实说「读不到影响清单」，**不假装没有影响**，也不阻断确认），只有点「确认开启」才写进草稿，取消什么都不改。开关字段贯通 `ChannelSettingsEntry` / `ChannelDraft` / 草稿构建与回填；网关侧无需改动（`channel-config.ts` 的 `??` 合并本来就保留显式 `false`）。

**第十轮（2026-11-01，第四次复查的 4 项修复）**：第四次两轴复查报 12 条，**其中 4 条是我最近两轮引入或遗漏的**：① **建行默认值分叉**——`ensureSessionExtensionSettings` 已用来源感知默认值，但另一处建行点 `bumpRevisionInTransaction` 仍写死 `inherit`，两处都是 `INSERT ... ON CONFLICT DO NOTHING` 先到者决定，渠道会话只要先有一次写入就会把刚生效的 `explicit` 隔离**静默关掉**；② **接口报的策略与运行时相反**——路由用 `settings?.inheritance ?? 'inherit'` 绕过来源感知默认值；而既有用例原先断言的正是这个错误值（等于把缺陷固化成期望），已改为断言有效策略；③ **界面承诺与行为矛盾**——关闭开关写着「恢复继承」，实际关闭只停本能力；改为改文案不改行为（「恢复继承」等于关闭功能顺带把用户级技能/MCP 放给渠道，方向是反的）；④ **渠道发言者身份恒空**——`origin.ts` 读顶层 `channelActorId`，实际写在 `channelActor.userId` 下，`requester_actor_id` 恒 null。另实现规格承诺的条目上限 `SESSION_EXTENSION_MAX_RESOURCES`、删除 4 处死代码（含仅测试引用的重复审批判断，其用例改测生产函数）、派发器统一注入时钟。**两处定性经我核实后更正**：撤权守卫「无生产接点」不成立（生产就地过滤，撤权确实生效，真问题是重复实现+注释分叉）；`purgeSessionExtensions` 是死函数，我上一轮把它说成生产缺陷是错的。

**第十一轮（2026-11-01，S1 真正收口 + 规格同步）**：第十轮对 S1 只改了注释（承认「生产是就地过滤、语义等价」），**没有真正消除重复**——复查揭示那两处 `validateSession` 是**逐字复制的五条件**，而且**已经分叉**：`skill/skill-tools.ts` 检查条目自身 `enabled`，`skill/skill-mcp-tools.ts` **漏查**。本轮新增 `resolveCurrentSessionSkillManifest`（`session-skill-resolution.ts`）作为**唯一决策点**，两个执行入口共用，并直接对它写测试（含「manifest 正文被替换、摘要字段未变也必须拒绝」）；顺带补上内嵌 MCP 入口此前漏查的条目 `enabled`。同时删除三个**生产无调用方**的守卫（`isSessionMcpServerEnabled` / `isSessionSkillUsable` / `isSessionSkillEmbeddedMcpAllowed`）及其用例——保留「只被测试引用」的函数正是上一轮被点名的反模式。规格 §6 的接口清单也已同步（补上实际存在的 `extensions/revoke`、`extension-secrets` PUT/DELETE、`session-extension-admins`，并说明各自为什么必需）。

**第十二轮（2026-11-01，第五次复查的修复，含一条 P1）**：第五次两轴复查报 10 条，核实后全部属实。① **P1：会话条目可占用内置 MCP id 顶替内置端点**——合并层只保护 `virtual`/`adapter` 两类内置，kind 为 `system` 的内置（含 `open_websearch`/`grep_app` 这类远程端点）会被配置**直接顶替**，而 `proposeSessionMcpUpsert` 不校验 id；技能侧有保护、MCP 侧没有，规格 §3:48 明令「模型不得替换内置端点」。现提案阶段拒绝任何内置 id（回归在旧实现下 `expected 'created' to be 'denied'`）。② **P2：确认页看不到端点主机名**——`buildSafePayloadPreview` 没有 `endpointHost`，而确认页读它渲染「端点」行，那行是死代码；已补上（只取 host），回归旧实现下 `expected null to be 'mcp.example.com:8443'`。③ **P2：第十轮我改的文案又指了条走不通的路**——写成「到扩展面板调整」，但渠道会话在面板被禁用、网关对 channel→inherit 直接 403；已改为说明「渠道会话不允许改回继承」。④⑤ 修正 `expireStaleSessionExtensionOperations` 的过时注释、删除 `transport ?? type` 的死分支。Standards 轴另有 5 条判断题（收敛函数 9 处重复、来源判定 4 份、撤权/执行同形双实现、操作投影字段组三处、确认链接跨包手拼两份）**未修**，留待维护性专项。

**第十三轮（2026-11-01，第六次复查：反向审上一轮的修复）**：这轮复查特意先审「第十二轮修得对不对」，结论是 **5 项里 3 项不完整或本身有错**：① **P1：F1 可用空白绕过**——schema 对 `id` 带 `.trim()`，而内置校验用的是未 trim 的原始值，`" open_websearch "` 顺利通过、落库后变成 `open_websearch` 并顶替内置端点（回归旧顺序下 `expected 'created' to be 'denied'`）；已改为**先规范化再判定**，内置校验/上限/displayId 一律用规范化值。② **F2 只做了一半**：新加的详情预览取 `host`，原有提案预览取 `host+pathname`，同字段两口径；已抽 `resolveEndpointHost` 统一。③ **F5 没删净**：仍有两处 `type` 兜底；已删。④ **我上一轮改的注释本身是错的**：写「执行前过期由 CAS 的 `expires_at > now` 保证」，实测 `markApplying`/`settle` 都没有该条件，只有决策阶段有；已按实测改写并写明「TTL 管确认窗口、不管执行窗口」。⑤ **F1 有旁路**：内嵌 MCP 缺内置 id 校验（规格 §3:58 要求同一白名单），已补。**两条被推翻**：确认页预览行不是死代码（`requiresLocalFiles`/`scope`/`effectiveFrom` 确有返回）；`deleteSessionExtensionData` 函数不存在。**已确认但未修的两处行为分叉**（上轮我判轻了）：`origin.source` 四份实现不一致（可见性只读本会话、管理工具走祖先链 → `task` 子会话「可见但必拒」）；9 处收敛函数 trim 语义不一致。

**最新验证（2026-11-01 第十三轮后）**：影响域 **362 文件 / 2954 用例通过**（session-extension / skill / mcp / tools / channels / session / routes，0 失败，3 跳过）；`packages/mcp-client` 8 文件 / 28 用例；确认页 10 例 + 面板 5 例；客户端 6 例；agent-gateway / mcp-client / web-client / web 四端 typecheck 0 error；改动文件 ESLint 0 error；跨进程中断恢复脚本连跑两次一致。证据：`runtime/.../final-gate2.log`、`p1-p4-gate.log`、`final-gate3.log`。
**真实模型端到端（手工脚本，不进 CI）**：`bun run test:live-e2e`（需 `PROBE_BASE_URL` / `PROBE_KEY` / `PROBE_MODEL`）。
- MCP 分支：真实模型 → 工具可见性门 → `mcp_manage_servers(scope=session)` → 提案 `pending_approval`（此时会话内无任何 MCP，即「提案 ≠ 安装」）→ 错误 nonce 被拒不消费 → 正确 nonce 确认执行 → 探活真实发起连接并判 `configured_unavailable`（`errorCode: probe_failed`），条目仍保存为启用。
- 技能分支：真实模型 → `skill_manage(install, scope=session)` → 提案 `pending_approval`（会话内无技能）→ 同样 nonce 流程 → 执行成功（`succeeded`），会话技能落库并启用。注册源为本地桩，全程离线；条目**只给 `manifestUrl`**（不给内联 manifest），因此走的是安装器真实的「取回 manifest」路径，并以桩命中计数断言这一步确实发生过（`manifestFetches: 1`）。安装器没有 tarball/解包步骤——`installer.ts` 的 `parseManifestFromEntry` 与 `verifySignature` 可查。注册源另配 bearer 鉴权，桩记录并断言收到的 `Authorization`（`registryAuth: "Bearer e2e-registry-token"`）——`buildHeaders` 是详情取回中唯一与类型无关的分支，也是唯一可能把凭据发错地方的一步。
（另更正：`fetchSkillDetailFromSource` **不看 `source.type`**，所有类型共用同一条 HTTP 取回；`LocalInstaller.installFromLocalDir` 在本仓 `services/` / `packages/` / `apps/` 中无调用方，不在本功能路径上。）鉴权三种形态（缺省 / `bearer` / 自定义头）由单元层锁定：`packages/skill-registry/src/client-source-auth.test.ts`（10 例，桩 fetch 断言请求头本身；并断言四种 `type` 取回 URL 相同，把「类型不参与分派」钉成不变量）；该包 7 文件 / 38 用例通过、`bun run build` 0 且 `dist` 无改动。
**剩余缺口（不隐瞒）**：① **T-21 真实渠道试点与真实浏览器三视口验收未执行**——需要渠道凭据与公开确认地址，本环境不具备；② ~~技能分支没有真实模型端到端~~（第五轮已补：注册源指向本地桩后两分支都跑通）；③ **OAuth 授权事务未绑定会话身份**，会话内仍一律拒绝 OAuth（需 OAuth 的 MCP 走设置页用户级配置）；③b ~~渠道扩展开关没有 Web 启用界面~~（第九轮已补：新增 `ChannelExtensionManagementSection`，开启前先列出将不再继承的用户级技能与 MCP，**确认前不写草稿**）；④ 网关级敏感信息全量扫描未做（只核过已知出口：提案 payload、预览、回执文案、`request_workflow_logs`、审计日志、告警日志；后者已确认不含请求体）；⑤ 渠道面板凭据为会话级明文一次性录入，未做「引用设置页既有凭据」的复用路径；⑥ ~~撤权/删除的连接回收是 fire-and-forget~~（第五轮已改为可等待，撤权返回即已释放）；⑦ 进程级击杀与迟到连接竞态由跨进程脚本 + mock adapter 单测覆盖，不能等同真实平台故障注入。
**边界**：隔离扩展配置/授权/版本/MCP 客户端与子进程，**不是** OS 沙箱；未配置 `OPENAWORK_PUBLIC_WEB_URL` 时确认回执按设计降级为面板指引；会话内不接受 OAuth（需 OAuth 的 MCP 走设置页用户级配置）；会话级 stdio 默认关闭，用户级 stdio 行为不变。

### 🟡 261029-team-编排精度与协作闭环优化 - 小任务分级 / 任务不丢 / 消息可靠 / 完成可信
**状态**: **已批准，实施中**（2026-10-29）；首批 T-03/T-06 → T-04 → T-05，其余任务待实施，未宣告全量完成
**复杂度**: 方案编写 Lightweight（score 2，仅 workflow）；**实施 Full orchestration（score 7）**
**开始日期**: 2026-10-29（规划）
**方案文档**: [workflow/261029-team-编排精度与协作闭环优化方案.md](workflow/261029-team-编排精度与协作闭环优化方案.md)
**运行计划**: `.agentdocs/runtime/261029-team-编排精度与协作闭环优化方案/master_plan.md`（T-03~T-08及T-22已完成；图片进PM1、执行凭证由服务器核验、零凭证阻止完成。网关全量5498测试通过/3跳过，类型/lint通过；通信与深度等仍待实施，基线及真实模型验收未完成）

**目标**: 把 Team 从「固定分层流水线」改为按规模分级、消息可靠、完成可信的编排——小任务走 L1 快车道（不建 PM1/PM2），复杂任务显式依赖 + 真并发门禁 + 有证据的完成判定。

**现状证据（15 项，均已定位到行）**: 小改动仍进完整链（`reception-router.ts:54-81`）· 清洗按路径重复直接丢任务 + 占位标题替换（`artifact-chain.ts:490-514`）· 依赖仅「上一个非并行任务」（`dispatch-package.ts:606-653,808-819`）· 派发上限只截断不续派（`pm2-runner.ts:1062-1077`）· 并发上限计算后未接线（`pm2-runner.ts:1079-1107` + `scheduler.ts:102-131`）· 仅摘要即 `completed/pass`（`execution-result-normalization.ts:16-68`，且被 `submit-execution-summary-normalization.test.ts:71-105` 固化为预期）· 双评审无工具查证（`review-aggregator.ts:79-145`）· `/team/messages` 仅落库（`team-crud.ts:531-559`）· inbound 双写非事务 + 重试跳过再触发（`team-inbound.ts:267-289,314-357`）· 消费先标 consumed 后处理（`inbound-store.ts:405-455`）· 流式控制不消费业务消息（`team-stream-control.ts:110-138`）· 接待附件只发 `{text}`（`team-conversation-view-composer-actions.ts:61-78`）· 选中成员≠收件人（`TeamPageV2.tsx:736-740`）· 成员共享 workingDirectory（`watcher.ts:453-458`）· 规则上下文冻结时点不一致（`workspace-context-snapshot.ts:84-112`）。

**关键决策**: D-1 深度由路由决定、不新增快速模式按钮；D-2 超限先「显式失败 + 未派发清单」，分批续派另立项；D-3 完成证据用 `checklist[].verified` 而非新增 handoff 终态；D-4 `/team/messages` 定位为审计留言板，Agent 通信统一走 inbound + outbox + 租约；D-5 附件扩展 inbound `inputParts`；D-6 本期不做成员 worktree，只做 ownedPaths 冲突提示。

**分阶段路线**: Phase 0 基线与深度文档（T-01…T-02）→ **Phase 1 正确性（T-03…T-08，不可协商先行）** → Phase 2 通信闭环（T-09…T-13，可与 Phase 1 并行）→ Phase 3 深度分级（T-14…T-17）→ Phase 4 埋点与故障注入验收（T-18…T-20）。

**已验证基础**: 2026-10-29 复跑 `reception-router` / `dispatch-package` / `inbound-store` / `submit-execution-summary-normalization` / `task-job-delivery` / `artifact-chain` 共 **6 文件 113 用例全绿** —— 说明 P2/P4/P6 的薄弱行为正是当前测试认可的预期，修契约须同步改断言。

**待评审**: Q1 L1 是否默认带独立 review；Q2 `verified` 覆盖率阈值；Q3 并发闸门放 PM2 还是 watcher 领取处；Q4 `/team/messages` 是否下线模型工具入口。

### 🟡 260921-opencode-v2能力对齐 - 对照 opencode v2.0.12 补齐工具与设计缺口
**状态**: 🟢 **Phase 1/2 已交付并验证**（2026-09-21，多并发实施）；**Phase 3（CodeMode）未开始**
**复杂度**: Full orchestration（score +6）
**开始日期**: 2026-09-21
**方案文档**: [workflow/260921-opencode-v2能力对齐.md](workflow/260921-opencode-v2能力对齐.md)
**附录 A**: [workflow/260921-opencode-v2能力对齐-附录A-browser操作面.md](workflow/260921-opencode-v2能力对齐-附录A-browser操作面.md) —— 上游 `browser.*` 43 个操作逐条对照 + T-06 两批划分
**附录 B**: [workflow/260921-opencode-v2能力对齐-附录B-codemode解释器选型.md](workflow/260921-opencode-v2能力对齐-附录B-codemode解释器选型.md) —— 解释器 5 方案对比，首选移植上游自研解释器
**运行计划**: `.agentdocs/runtime/260921-opencode-v2能力对齐/master_plan.md`（临时目录）

**目标**: 以 `@temp/opencode`（tag `v2.0.12`，commit `2670273`）为基线，补齐本仓在工具面与设计面上的缺口，分三阶段交付。

**关键结论（已双向核实）**:
- **完全缺失**：`execute`（CodeMode 受限 JS 运行时 + 目录预算 + `search` + 资源限额）。
- **有机器未接线**：`read` 读时注入最近 AGENTS.md（`DirectoryAgentsInjectorImpl` 仅被 `/init-deep` 调用）；`browser` 的 `evaluate`/`console`/`network` 底层已有但未暴露为工具动作。
- **无模型可见工具**：`opencode.models` / `session_rename`（仅 HTTP 路由）；`session_move` 本仓**已有底层能力**（`PATCH /sessions/:sessionId/workspace`）但无工具，D-3 已核实可行。
- **缺中间层**：`ToolInputRepairPlugin`（本仓已有 `tool.execute.before` 钩子总线，缺内置 schema 修复层）；`webfetch` 缺 Cloudflare 挑战换 UA 重试。
- **明确不落后（勿误判为缺口）**：`edit` 多级模糊匹配本仓 **9 级策略** > 上游 3 级；模型自适应工具裁剪、输出截断+引用回读均已具备；本仓另有桌面控制/媒体生成/21 渠道/codegraph/10 个 LSP 等上游没有的能力。

**Gate 0 决策（2026-09-21）**: D-1 CodeMode **全量立项**；D-2 **扩展现有 `desktop_automation`**（evaluate/console/network/find/tabs）；D-3 `session_move` **已核实可行**——本仓已有 `PATCH /sessions/:sessionId/workspace`（`routes/sessions.ts:3252`，`{workingDirectory, force}` + immutable-lock + `force` warp + `workspaceWarpHistory` 审计 + SSH 解绑），缺的只是模型可见工具与安全边界语义；D-4 AGENTS.md 注入**按会话 + 文件路径去重**。

**分阶段路线**: Phase 0 Gate 0 已完成 → Phase 1 低成本高收益（T-01 `models` / T-02 read 注入 AGENTS.md / T-03 webfetch 重试 / T-04 `session_rename` / T-13 `session_move`，可独立发版）→ Phase 2 中间层与检查面（T-05 输入修复 / T-06 desktop_automation 动作 / T-07 目录增量指令化）→ Phase 3 CodeMode 全量立项（T-08…T-12）。

**交付结果（2026-09-21，多并发）**: Phase 1/2 全部落地——`models`（模型搜索）、`read` 读时注入 AGENTS.md（会话+路径去重）、`webfetch` Cloudflare 换 UA 重试、`session_rename`、`session_move`（复用 workspace warp）、schema 驱动工具输入修复（落 `ToolRegistry.execute`）、`desktop_automation` 新增 7 个检查动作。验证：agent-core / agent-gateway typecheck ✅；网关工具测试 **63 文件/470 测试**、agent-core 权限+工具 **9 文件/229 测试** 全通过；改动文件 ESLint 0 error。

**复查跟进（2026-09-21 第二轮）**: 修复 #2 路由标题 trim 语义回归（trim 下沉到工具侧）、#3 webfetch 首次请求恢复零行为变更（仅重试换 UA）、#4 `models` 加入 clarify 只读允许集、#6 补齐 `desktop_automation` 的 `network_list`/`network_get`（有界环形捕获 200 条、请求体 ≤8KB、响应体默认不捕获）；#9（T-07 工具目录增量指令化）分析后确认**延后至 Phase 3**（本仓无「工具目录指令面」，无消费者，不做投机基建）。第二轮验证：网关定向 7 文件/50 测试、browser-automation 15 测试通过，双包 typecheck ✅、ESLint 0 error。**复查后收口**：仅处理本轮新增代码（network 查询改为返回快照副本、明确 `truncated` 语义），既有 `restart()` 死代码按「只管理本轮调整」原则不动。

**Phase 3（CodeMode）未开始**。

**基线升级（2026-09-22）**: 上游已发布 **v2.0.13**（本地对照目录由 `temp/opencode-v2.0.12` 原地重命名为 `temp/opencode-v2.0.13`，tag `v2.0.13` / commit `3180aab`）。Phase 3 的移植基线改用 **v2.0.13**：其 codemode 解释器语义补齐一大截（Iterator helpers + `Iterator.from`、`Promise.withResolvers`、`Promise.try`、ToPropertyKey 全量、生成器 `prototype` 与参数同步绑定、`delete` 非引用、函数重声明等），test262 `skipped.txt` 收缩 149 行。**移植时必须补上游漏掉的 `limits`**：上游 `packages/core/src/codemode/tool.ts` 接线时未把 `ExecutionLimits` 传给 `CodeMode.make`，导致 `execute` 实际**无超时、无工具调用上限、无输出字节上限**（限额能力已实现但未启用）——照抄会把该缺陷一起带过来。另注意 v2.0.13 重写了 codemode 指令 prompt（明确「工具只能在 `execute` 内调用、`search` 同步、不要猜工具名」），移植时以新版措辞为准。

**再升级（2026-09-23）**: 上游 **v2.0.14** 发布（本地对照目录再原地重命名为 `temp/opencode-v2.0.14`，tag `v2.0.14` / commit `08462140`）。该版本距 v2.0.13 仅约 3 小时、共 5 个提交，实质代码约 80 行：① Electron renderer IPC 负载剔除 `undefined` 字段；② TUI 打开对话框过滤 git worktree 项目；③ models.dev 快照刷新；④ Console API 参考文档（Inference/BYOK/Usage/Budgets）。**经逐项核实无适用本仓的借鉴项**（我们无 Electron IPC 边界、无 TUI、用自建 provider catalog、无 Console 面），既有对齐结论不受影响。唯一可留存的通用原则：跨序列化边界时 **structured clone 保留 `undefined` 键、而 JSON codec 要求键缺席**——将来引入 Worker/MessagePort + JSON 解码时必须按 `JSON.stringify` 语义递归剔除 undefined，且不要把二进制放进该路径。

**再升级（2026-09-23，v2.0.15）**: 上游 v2.0.15 发布（本地对照目录再原地重命名为 `temp/opencode-v2.0.15`，tag `v2.0.15` / commit `6f3639d82e`；42 提交 / 250 文件 / +6782−2549）。要点：① **codemode 解释器继续向 native 语义收敛**——新增 tagged templates + `String.raw`、`for...in` 任意左值（成员表达式/解构模式）、`match`/`matchAll`/`search`/`split` 接受任意值并按模式串强制转换、重复参数名 last-wins、Date setter 与单参构造走对象自身 `valueOf`/`toString`（支持矩阵同步更新，Phase 3 移植基线再次变好）；② **ai 包新增媒体基础**（`Media.Source` 四态 `bytes|base64|url|ref` + `Media.Asset` 惰性 `bytes()`/过期时间/providerMetadata；设计文档 `packages/ai/docs/media-design.md`；媒体执行形态是路由策略而非 API 形态：inline / async job / 双向流；不支持项报错而非静默丢弃），图片协议按此重写；评测 API 增 gateway provider 且 action→`run`；③ session 支持自由 metadata 更新 + `session.metadata.updated` 事件；项目按最近活跃排序；git 插件支持分支子目录安装（pacote 补丁同步升级）。
**本版发现一项适用本仓的缺口（待办）**：上游 `fix(ai): ignore bare null SSE frames` 修的正是我们同样存在的行为——`packages/opencode-llm/src/protocols/shared.ts` 的 `sseFraming` 只过滤空串与 `[DONE]`，裸 `data: null` 帧会走到 `stream/processor.ts` 的 `JSON.parse('null')` → `parseEventSync(null)` 抛错 → **整条上游流中断**（部分 OpenAI 兼容代理会在事件之间或 `[DONE]` 之后发 `data: null`；`sseFraming` 是 SSE 的唯一咽喉，单点修复即可）。修法同上游：过滤条件加 `event.data !== 'null'` + 补测试。
**其余项经查不适用**：client 的「`new URL('/api/…', base)` 丢 base 路径前缀」我们无该拼接模式；技能安装走 `git clone` 不涉及 pacote 的 `::path:`/200+HTML 陷阱（但**不支持子目录 skill**，属特性缺口）；未发现 MCP OAuth 日志存在「只留分类、丢 message」的等价物。

**副本重建与上游分支拓扑（2026-09-24）**: `temp/` 目录（含 `@temp/opencode`）已被清理，对照副本重建为 `temp/opencode-v2.0.15`（浅克隆 + 深化，含全部 v2.0.x tag 与 `origin/v2`）。**上游分支拓扑（避免重复踩坑）**：默认分支 `dev` 是 **1.x 线**（历史含 `sync release versions for v1.18.32`），**不是**对照对象；**2.0 线在 `v2` 分支**；`2.0` 分支是 2026-04 的旧探索分支（勿用）。发布 tag 是主线的旁支提交，算差集直接 `git log v2.0.15..origin/v2`（已验证发布点的父提交是 `v2` 的祖先，故该区间精确）。**当前未发布差集：39 提交 / 218 文件 / +14667−1093**，要点：ai 媒体面继续扩张（queued image routes + BFL/fal/Replicate/Stability、speech generation、transcription）、codemode（Uint8Array 回调方法、resources 作为 codemode 工具）、core（V1 会话迁移标注重命名工具、Copilot responses-only 路由、WS idle timeout 放宽并尊重 `chunkTimeout`、read 支持引号/重音变体、凭据脱敏）、client 错误信息带 detail。**待评估三项**：① `fix(ai): ignore Vertex keepalives sent as SSE data`——与已修的裸 `data: null` 同属 SSE keepalive 家族，需核查我们的解析是否也会把 keepalive 当事件；② `fix(core): relax websocket idle timeout and honor chunkTimeout`；③ 调试配置的**凭据脱敏**（我们的 devtools/调试导出是否有同类泄漏面）。

**再升级（2026-09-24，v2.0.16）**: 上游 v2.0.16 发布（本地对照目录再原地重命名为 `temp/opencode-v2.0.16`，tag `v2.0.16` / commit `3a103fe0`；63 提交 / 561 文件 / +54585−4330，含此前记录的 39 个未发布提交）。要点：① **codemode 继续大补齐**——`Object.freeze/seal/preventExtensions` + `isFrozen/isSealed/isExtensible`、`Object.create/getPrototypeOf`、**`structuredClone`**（`stdlib/web.ts`）、`Uint8Array` 回调方法、`indexOf` start 强制转换、**`==`/`!=` 改为 IsLooselyEqual**（消除「深走操作数」的性能陷阱；`[1] == 1`、`[1,2] == "1,2"` 为 true，`switch` 用 `===`）；② **ai 媒体三件套落地**——video generation（queued media routes）、speech generation（streaming）、transcription（inline/streamed/queued），另有 queued image routes + BFL/fal/Replicate/Stability；③ core——MCP Code Mode 默认值（`mcp-codemode-defaults.ts` 取代 exclusion）、read 报告长度并限制上限/长行、GitLab OAuth、V1 会话迁移标注重命名工具、Copilot responses-only 路由、WS idle timeout 放宽为 30 分钟并尊重 `chunkTimeout`、Vertex keepalive 修复、调试配置凭据脱敏。

**上述三项待评估的处置（2026-09-24）**：① SSE keepalive **已修**（`fix(opencode-llm): 忽略Vertex以data keepalive形式发送的心跳帧`，含反向验证；`sseFraming` 现丢弃空串 / `[DONE]` / 裸 `null` / `: keepalive`）；② WS 超时**不适用**——我们生产路径 `DEFAULT_STREAM_IDLE_TIMEOUT_MS = 1_800_000`（30 分钟）已与上游新值一致，`StreamProcessor` 的 60s 默认无生产消费者（仅遗留公共 API）；③ 凭据脱敏**已修**（`fix(web): 排障包导出前脱敏诊断与日志载荷中的凭据`：新增 `devtools-redact.ts`，排障包的 input/output 与网关地址接入脱敏，含反向验证）。

**范围边界**: 不含本轮已单独交付的 `openai-chat.ts` 空 assistant 报文兼容修复；不照抄上游的权限 defect 隧道与 tree-sitter shell 解析（语义/依赖差异，属独立议题）。

### 🟡 261020-浏览器实时诊断 - 浏览器实时预览低帧率链路诊断
**状态**: 🟡 **部分完成**（T-01~T-05 已交付并验证；T-06 真实对照实验、T-07 架构决策未完成，依赖运行环境）
**开始日期**: 2026-10-20
**方案文档**: [workflow/261020-浏览器实时诊断.md](workflow/261020-浏览器实时诊断.md)
**运行计划**: `.agentdocs/runtime/261020-browser-live-diagnostics/master_plan.md`
**已完成**: 客户端暴露真实位图尺寸与分阶段处理耗时、角标展示、Hook/解码测试；网关补充产帧/发送/ack RTT/丢帧指标（`OPENAWORK_BROWSER_LIVE_DIAGNOSTICS=1`）；验证：网关 Hub 29 项、web-client 23 项、Web 浏览器相关 72 项通过，typecheck 通过。
**未完成**: T-06 使用持续动画空白页对比 Agent 流、工具、索引与部署形态；T-07 根据数据决定进程隔离、客户端 Worker 或原生渲染默认策略。

### 🟡 260921-ChatPage组装层瘦身方案 - 把 7347 行的 ChatPage 降到 1500 硬上限内
**状态**: 🏁 **阶段性收尾（用户决定，2026-09-21）** — P0…P4c 全部提交；ChatPage **7347 → 3973（−45.9%）**，零行为变更；2026-10-23 复核降至 3744，**2026-10-26 实测 3703 行**；**未达 <1500 目标**，原因与后续路径见方案文档「阶段性收尾」节（下一步「数据流重构」未开始）
**复杂度**: Full orchestration（score +6）
**开始日期**: 2026-09-21
**方案文档**: [workflow/260921-ChatPage组装层瘦身方案.md](workflow/260921-ChatPage组装层瘦身方案.md)

**目标**: `apps/web/src/pages/chat-page/ChatPage.tsx` **7347 行**（超 AGENTS.md 1500 硬上限 **4.9 倍**）→ 压至硬上限内（目标 600–900），并消灭「双份 150+ prop surface」，**零行为变更**。

**关键前提纠正**: `docs/architecture/chat-page-split-plan.md` 的**域抽取阶段（D/A/C/B/E）已全部完成**（B = `conversation/render/use-chat-streaming.ts` :474 接线、E = `hooks/use-chat-retry-and-edit.ts` :4011 接线）——该旧计划的序列已走完，本方案针对**残留组装层**，非其续作（旧文档状态已按事实修正）。

**实测事实（一手核实）**:
- 残余 hook：**34 `useState` / 33 `useEffect` / 34 `useCallback` / 26 `useMemo` / 25 `useRef`**（常引用的 35/36/36/27/26 是含 import/注释的裸 token 计数，已校准）
- 最大耦合块：**会话切换巨型 effect `:1817`**（重置几乎每个簇）+ `:809` resetToWelcome + `:1140` 按会话重置 + `:4026` 附着 effect（26 deps）+ `sendMessage`（约 :2806–3805）
- 双份 prop 面：`<ChatConversationView` 于 **`:6318`（融合）/ `:6774`（经典）**，prop 行数 **218 / 234**
- **无任何 ChatPage 级回归测试**（`ChatPage.test.tsx` 不存在；仅 `desktop/src/App.tsx:22` 与 `preloadable-route-modules.ts:64` import）→ 纯 rewiring 回归会整包静默通过

**主策略（Oracle 定）**: 分层组合——**粗粒度「会话作用域编排 hook」+ 单一 props-builder + 区域容器（Fusion/Classic）**，页面退化为薄 JSX。**否决**：单个 `useChatPageAssembly`（只是搬成 god hook）、纯渲染区域拆分（命中不了 1500）、继续加细粒度 domain hook、`ChatConversationView` 的 "Step 4d 状态下移"。

**分阶段（每阶段一 PR、单一提交边界）**: P0 tripwire（**必须先建**，否则无守卫）→ P1 props-builder+区域容器（预期 −700~−900 行）→ P2 会话 hook 原样搬家 → P3 reset 解耦（`use-session-reset` + epoch）→ P4 composer/弹窗 → P5 `sendMessage`/`ensureSession`（最高风险，必须最后）→ P6 收尾至 <1500。

**投资估算**: Large（3d+），含测试约 2–4 周。

**范围边界**: 只动 `ChatPage.tsx` + `chat-page/{hooks,conversation,layout,state}` 新文件；`panels/` 三大文件（1219 / 1166 / 1099）当前**均未违规**，本轮只读。

### 🟢 260921-移动端图片查看器方案 - 移动端自建图片查看器（可点击放大 + 图集左右切换 + 缩放旋转）
**状态**: **代码层完成，待真机验收**（Gate 0/1 已放行并实施完毕；23 个 T-XX 中 T-12 取消、T-18/19 未纳入、**T-13/T-17 待用户真机走查**；**未归档**，TODO 未全勾）
**门禁**: `mobile typecheck` exit 0 ｜ `mobile test` **12 文件 / 252 例全绿**（基线 7/35）｜ ESLint 0 ｜ **两道静态审查 PASS/PASS** ｜ **零新增依赖**（`package.json`/锁文件未改）｜ 范围红线 PASS（`app/**` 未触碰）
**开始日期**: 2026-09-21
**方案文档**: [workflow/260921-移动端图片查看器方案.md](workflow/260921-移动端图片查看器方案.md)（文末含**交付状态 + 9 条真机走查清单 + 跨会话沉淀**）
**运行计划**: `.agentdocs/runtime/260921-移动端图片查看器方案/master_plan.md`（临时目录，`.gitignore` 已含 `.agentdocs/runtime/`）

**目标**: 让 `apps/mobile` 能点击图片放大（含缩放/旋转/下载/关闭），并在**同一条消息的多张图片**之间左右切换。Web 端同名能力已交付，但实现基于 DOM（`createPortal`/CSS/键盘/`getBoundingClientRect`），**RN 无法复用**，故单独立项——只复用其**行为契约**（A/B 组共 40 条对齐条目）与 3 个测试基线。

**现状核实（已确认，含两个"看不见图"的根因）**:
- 全应用**唯一光栅图片渲染点**是 `src/components/chat-message-bubble.tsx:73` 的 `<Image>`（180×180，**无点击处理**）。
- 根因①：`imageUrl` 唯一来源是本地 `file://`（`attachment.localUri`）；**从网关历史加载的消息只有 `artifactId`** → 气泡永远只显示占位符「图片已附加」。
- 根因②：assistant 生成的图片产物**不进气泡**，只进文字 chip；`app/artifacts.tsx` 只用 Ionicons 图标，不加载图片内容。
- 按 artifactId 取内容的客户端能力**已存在但从未被调用**：`web-client` 的 `createArtifactsClient().get(token, artifactId)`（`GET /artifacts/:id`，图片含 base64）。
- **零手势依赖**：无 `gesture-handler`/`reanimated`/`expo-image`/`image-viewing`；且 `apps/mobile` **无 `babel.config.js`** → 引依赖需 babel 插件 + 原生重建（高风险）。
- 图集数据前提**已满足**：`collectInputImages()` 保序、不去重、不限量；气泡按数组顺序渲染。
- 测试基建：`vitest run --passWithNoTests`，7 个**纯逻辑**测试；**无 `@testing-library/react-native`** → 组件级测试今日不可用，UI 须真机/EAS preview 走查。
- 文档漂移：实际活路由是 **Expo Router**（`app/_layout.tsx`），而 `src/navigation/AppNavigator.tsx` 与 `src/utils/artifact-platform-adapter.ts` 均为**孤儿代码**，但 `apps/mobile/AGENTS.md` 仍声称使用手动状态机。

**待用户拍板（Gate 0）**: D-1 手势依赖路线（**A 零依赖 · 推荐** / B 引入 gesture-handler+reanimated）；D-2 覆盖范围（**1 仅聊天 · 推荐** / 2 +产物页 / 3 +图片工作台）；D-3 取数策略（**落盘临时文件+LRU · 推荐** / `data:` URI 直显）；D-4 是否顺带修正 `apps/mobile/AGENTS.md` 导航漂移（**建议是**）。

**范围红线**: 移动端文档内嵌图、HTML/CSV/SVG 产物预览、图片编辑、网关新缩略图端点**均不在本方案**，需另行立项。

- **独立待办（本方案承诺记录，原先缺跟踪）**: `apps/mobile` **无 `@testing-library/react-native`、无 jest** → 全部 UI/手势接线**无自动化回归**，正确性只能靠真机走查（方案 T-20 明确要求"记为独立待办"，此前仅在「现状核实」记了事实、未列为待办）。若要补：须先做**原生/构建链探针**（`apps/mobile` 目前**无 `babel.config.js`**，引测试库会牵动 Metro/babel → 可能需原生重建）；风险与取舍见方案文档 §验证策略 + R4。

## 归档全量索引（workflow/done/）

> **全量检索入口**：`workflow/done/` 下所有归档方案一行一条（`YYMMDD-` 前缀即日期），一个不缺；语义摘要见上方「已完成的任务」区或各归档文档自身。
> **维护约定**：新方案归档时**必须**在本清单追加一行（与移入 `done/` 同一步完成）。

### 2026-04（27）

- [260415-team-page-收口方案](workflow/done/260415-team-page-收口方案.md)
- [260417-net10-settings-第二批只读迁移](workflow/done/260417-net10-settings-第二批只读迁移.md)
- [260417-net10-settings-首批只读迁移](workflow/done/260417-net10-settings-首批只读迁移.md)
- [260417-net10-网关框架搭建实施方案](workflow/done/260417-net10-网关框架搭建实施方案.md)
- [260418-permission-第三阶段内核收口](workflow/done/260418-permission-第三阶段内核收口.md)
- [260418-permission-第二阶段协议收口](workflow/done/260418-permission-第二阶段协议收口.md)
- [260418-permission-第四阶段收尾评估](workflow/done/260418-permission-第四阶段收尾评估.md)
- [260418-permission-统一使用方式改造](workflow/done/260418-permission-统一使用方式改造.md)
- [260419-permission-第五阶段兼容面退役评估](workflow/done/260419-permission-第五阶段兼容面退役评估.md)
- [260419-permission-第六阶段公开导出收缩](workflow/done/260419-permission-第六阶段公开导出收缩.md)
- [260420-message-runtime-assistant-trace-协议下沉实施](workflow/done/260420-message-runtime-assistant-trace-协议下沉实施.md)
- [260420-message-runtime-compaction-结构收口实施](workflow/done/260420-message-runtime-compaction-结构收口实施.md)
- [260420-message-runtime-前端运行时协议收口实施](workflow/done/260420-message-runtime-前端运行时协议收口实施.md)
- [260420-message-runtime-参考库稳定结构移植实施](workflow/done/260420-message-runtime-参考库稳定结构移植实施.md)
- [260420-message-runtime-对话存储与上游格式收敛方案](workflow/done/260420-message-runtime-对话存储与上游格式收敛方案.md)
- [260420-net10-wave2-commands-execute迁移](workflow/done/260420-net10-wave2-commands-execute迁移.md)
- [260420-net10-wave2-permissions-pause-resume迁移](workflow/done/260420-net10-wave2-permissions-pause-resume迁移.md)
- [260420-net10-wave2-stop-active迁移](workflow/done/260420-net10-wave2-stop-active迁移.md)
- [260421-net10-wave2-data-014-task-parent-auto-resume-contexts迁移](workflow/done/260421-net10-wave2-data-014-task-parent-auto-resume-contexts迁移.md)
- [260421-net10-wave2-run-003-child-lineage-read-surface迁移](workflow/done/260421-net10-wave2-run-003-child-lineage-read-surface迁移.md)
- [260421-net10-wave2-run-007-permanent-permission-materialization迁移](workflow/done/260421-net10-wave2-run-007-permanent-permission-materialization迁移.md)
- [260421-net10-wave2-run-008-question-reply-resume迁移](workflow/done/260421-net10-wave2-run-008-question-reply-resume迁移.md)
- [260421-net10-wave2-run-010-task-child-runtime-reconcile迁移](workflow/done/260421-net10-wave2-run-010-task-child-runtime-reconcile迁移.md)
- [260422-gpt-image2-集成方案](workflow/done/260422-gpt-image2-集成方案.md)
- [260422-net10-wave2-run-002-sessions-search迁移](workflow/done/260422-net10-wave2-run-002-sessions-search迁移.md)
- [260422-net10-wave2-run-009-init-deep迁移](workflow/done/260422-net10-wave2-run-009-init-deep迁移.md)
- [260422-net10-wave2-run-009-refactor迁移](workflow/done/260422-net10-wave2-run-009-refactor迁移.md)

### 2026-05（21）

- [260507-web-图片生成工作台实施](workflow/done/260507-web-图片生成工作台实施.md)
- [260509-opencode借鉴升级总览](workflow/done/260509-opencode借鉴升级总览.md)
- [260509-p0-provider兼容性修复批](workflow/done/260509-p0-provider兼容性修复批.md)
- [260509-p1-compaction锚点摘要升级](workflow/done/260509-p1-compaction锚点摘要升级.md)
- [260509-p1-scout-agent与repo研究工具](workflow/done/260509-p1-scout-agent与repo研究工具.md)
- [260509-p1-子任务取消正确传播](workflow/done/260509-p1-子任务取消正确传播.md)
- [260509-p2-task工具schema与slashcommand补齐](workflow/done/260509-p2-task工具schema与slashcommand补齐.md)
- [260509-p2-并行websearch-rollout](workflow/done/260509-p2-并行websearch-rollout.md)
- [260509-p3-session-warping评估](workflow/done/260509-p3-session-warping评估.md)
- [260509-p3-会话路径过滤与devbrowser-skill](workflow/done/260509-p3-会话路径过滤与devbrowser-skill.md)
- [260509-session-warping-ADR](workflow/done/260509-session-warping-ADR.md)
- [260515-team-phase-a-实施方案](workflow/done/260515-team-phase-a-实施方案.md)
- [260515-team-phase-b-实施方案](workflow/done/260515-team-phase-b-实施方案.md)
- [260515-team-phase-c-实施方案](workflow/done/260515-team-phase-c-实施方案.md)
- [260516-team-page-重构调整方案](workflow/done/260516-team-page-重构调整方案.md)
- [260516-team-phase-d-实施方案](workflow/done/260516-team-phase-d-实施方案.md)
- [260516-team-phase-e-实施方案](workflow/done/260516-team-phase-e-实施方案.md)
- [260522-team-explicit-task-profile-markers](workflow/done/260522-team-explicit-task-profile-markers.md)
- [260522-team-fixed-roster-specialists](workflow/done/260522-team-fixed-roster-specialists.md)
- [260522-team-task-classification-taxonomy](workflow/done/260522-team-task-classification-taxonomy.md)
- [260530-team-page-内容区功能加强方案](workflow/done/260530-team-page-内容区功能加强方案.md)

### 2026-06（1）

- [260627-sidebar-layout-refactor-plan](workflow/done/260627-sidebar-layout-refactor-plan.md)

### 2026-07（16）

- [260704-companion-linkage-enhancement](workflow/done/260704-companion-linkage-enhancement.md)
- [260704-composer-optimization](workflow/done/260704-composer-optimization.md)
- [260704-display-settings-expansion](workflow/done/260704-display-settings-expansion.md)
- [260704-telemetry-consent-implementation](workflow/done/260704-telemetry-consent-implementation.md)
- [260706-desktop-control-plugin-integration](workflow/done/260706-desktop-control-plugin-integration.md)
- [260706-lazycodex-native-workflow](workflow/done/260706-lazycodex-native-workflow.md)
- [260707-omo-mcp-adapter-integration](workflow/done/260707-omo-mcp-adapter-integration.md)
- [260708-layout-isolation-refactor](workflow/done/260708-layout-isolation-refactor.md)
- [260708-opencowork-tooling-integration-plan](workflow/done/260708-opencowork-tooling-integration-plan.md)
- [260709-资源能力集成使用方案](workflow/done/260709-资源能力集成使用方案.md)
- [260712-multi-theme-system](workflow/done/260712-multi-theme-system.md)
- [260715-composer-input-history-recall](workflow/done/260715-composer-input-history-recall.md)
- [260723-mobile-pen-visual-alignment](workflow/done/260723-mobile-pen-visual-alignment.md)
- [260723-team-lifecycle-hard-contract-tools](workflow/done/260723-team-lifecycle-hard-contract-tools.md)
- [260724-media-rendering](workflow/done/260724-media-rendering.md)
- [260725-team-layer-todo-workbench](workflow/done/260725-team-layer-todo-workbench.md)

### 2026-08（7）

- [260813-chat-right-panel-completion](workflow/done/260813-chat-right-panel-completion.md)
- [260814-session-recovery-enhancement](workflow/done/260814-session-recovery-enhancement.md)
- [260814-tool-prompt-system](workflow/done/260814-tool-prompt-system.md)
- [260816-team-lightweight-routing](workflow/done/260816-team-lightweight-routing.md)
- [260816-team-routing-safety-hardening](workflow/done/260816-team-routing-safety-hardening.md)
- [260817-提交前收口](workflow/done/260817-提交前收口.md)
- [260830-auto-compaction-presets](workflow/done/260830-auto-compaction-presets.md)

### 2026-09（44）

- [260905-tool-context-optimization](workflow/done/260905-tool-context-optimization.md)
- [260905-tool-context](workflow/done/260905-tool-context.md)
- [260906-chat-order-followup](workflow/done/260906-chat-order-followup.md)
- [260906-chat-tool-ordering](workflow/done/260906-chat-tool-ordering.md)
- [260906-opencode-context-pruning-parity](workflow/done/260906-opencode-context-pruning-parity.md)
- [260914-grill-clarification-enhancement](workflow/done/260914-grill-clarification-enhancement.md)
- [260915-文件提及索引架构](workflow/done/260915-文件提及索引架构.md)
- [260915-浏览器预览功能增强](workflow/done/260915-浏览器预览功能增强.md)
- [260915-澄清完成自动切换编程模式](workflow/done/260915-澄清完成自动切换编程模式.md)
- [260915-终端-vscode-能力对齐](workflow/done/260915-终端-vscode-能力对齐.md)
- [260916-agentdocs归档审计与runtime清理](workflow/done/260916-agentdocs归档审计与runtime清理.md)
- [260916-会话权限阶梯](workflow/done/260916-会话权限阶梯.md)
- [260916-层级可视化重构](workflow/done/260916-层级可视化重构.md)
- [260916-终端面板-vscode布局对齐](workflow/done/260916-终端面板-vscode布局对齐.md)
- [260921-GUI-Agent集成方案](workflow/done/260921-GUI-Agent集成方案.md)
- [260921-多模态媒体引用通路](workflow/done/260921-多模态媒体引用通路.md)
- [260921-权限暂停全批收集改造](workflow/done/260921-权限暂停全批收集改造.md)
- [260922-pnpm全量迁移bun](workflow/done/260922-pnpm全量迁移bun.md)
- [260922-子代理对标opencode改造方案-附录A-唤醒原语设计](workflow/done/260922-子代理对标opencode改造方案-附录A-唤醒原语设计.md)
- [260922-子代理对标opencode改造方案](workflow/done/260922-子代理对标opencode改造方案.md)
- [260923-PluginSendFile通用工具与三平台文件发送](workflow/done/260923-PluginSendFile通用工具与三平台文件发送.md)
- [260923-后台任务常驻入口](workflow/done/260923-后台任务常驻入口.md)
- [260923-后台任务统一管理面板](workflow/done/260923-后台任务统一管理面板.md)
- [260923-回退文件变更必选交互](workflow/done/260923-回退文件变更必选交互.md)
- [260923-子代理数量限制设置页可调](workflow/done/260923-子代理数量限制设置页可调.md)
- [260923-对话模式提示词收口-P1](workflow/done/260923-对话模式提示词收口-P1.md)
- [260923-对话模式提示词收口-P2](workflow/done/260923-对话模式提示词收口-P2.md)
- [260923-对话模式提示词收口](workflow/done/260923-对话模式提示词收口.md)
- [260923-渠道入站图片与出站发图](workflow/done/260923-渠道入站图片与出站发图.md)
- [260923-渠道入站图片第二批-Slack-WhatsApp-企业微信](workflow/done/260923-渠道入站图片第二批-Slack-WhatsApp-企业微信.md)
- [260923-渠道出站媒体第四批-Slack-WhatsApp-企业微信-QQ](workflow/done/260923-渠道出站媒体第四批-Slack-WhatsApp-企业微信-QQ.md)
- [260923-渠道收尾清理第五批](workflow/done/260923-渠道收尾清理第五批.md)
- [260924-AI插件管理工具](workflow/done/260924-AI插件管理工具.md)
- [260924-AI自助管理扩展四域](workflow/done/260924-AI自助管理扩展四域.md)
- [260924-MCP自助管理工具](workflow/done/260924-MCP自助管理工具.md)
- [260924-团队工作区管理工具](workflow/done/260924-团队工作区管理工具.md)
- [260924-定时任务持久化与工具](workflow/done/260924-定时任务持久化与工具.md)
- [260924-工具展开可视化优化](workflow/done/260924-工具展开可视化优化.md)
- [260924-技能管理工具](workflow/done/260924-技能管理工具.md)
- [260924-插件市场与在线安装](workflow/done/260924-插件市场与在线安装.md)
- [260924-插件技能MCP管理界面重构](workflow/done/260924-插件技能MCP管理界面重构.md)
- [260924-插件系统v2完整集成方案](workflow/done/260924-插件系统v2完整集成方案.md)
- [260924-自定义Agent管理工具](workflow/done/260924-自定义Agent管理工具.md)
- [260924-记忆管理工具](workflow/done/260924-记忆管理工具.md)

### 2026-10（5）

- [261009-agentdocs清理整理](workflow/done/261009-agentdocs清理整理.md)
- [261009-agentdocs清理整理.tasks-cleanup-list](workflow/done/261009-agentdocs清理整理.tasks-cleanup-list.md)
- [261009-desktop-dynamic-island](workflow/done/261009-desktop-dynamic-island.md)
- [261009-tool-sandbox拆分方案](workflow/done/261009-tool-sandbox拆分方案.md)
- [261013-opencode-llm对齐packages-ai](workflow/done/261013-opencode-llm对齐packages-ai.md)

### 2026-11（1）

- [261102-模式与内置角色提示词用户级覆盖](workflow/done/261102-模式与内置角色提示词用户级覆盖.md)
- [261103-Agent管理页与技能页布局落地（方案A+B）](workflow/done/261103-Agent管理页与技能页布局落地（方案A+B）.md)

## 项目记忆

### Linux 本机网关部署（2026-11-14）

- **部署入口**：`scripts/native-gateway/install.sh` / `update.sh` / `gateway.sh` 使用用户级 systemd，配置在 `~/.config/openawork-gateway/gateway.env`；操作及迁移说明见 [本机部署手册](../docs/native-gateway-deployment.md)，完成方案见 [归档](workflow/done/261114-本机网关安装与数据迁移.md)。
- **systemd 路径陷阱**：249 版本的 `WorkingDirectory` / `EnvironmentFile` 不剥离外层引号，必须使用原始绝对路径并转义 `%`；`ExecStart` / `Environment` 则要按词法规则引用。真实 parser 回归见 `scripts/native-gateway/unit.test.sh`。
- **浏览器配置**：本机实时预览使用 `OPENAWORK_BROWSER_LIVE=1`，无需 `DESKTOP_AUTOMATION`；显式独立 `PLAYWRIGHT_BROWSERS_PATH` 可避免继承失效容器挂载。迁移工具只改结构化路径，正文、凭据和 MCP 命令参数原样保留。


### 控制台页面布局与共享表面（2026-11-03）

- **架构决策：跨页面「控制台表面」统一在 `apps/web/src/styles/console-surfaces.css`**（`console-*`，59 类：按钮 / 分段 / 输入 / 徽章 / 开关 / 列容器 / 行外壳 / 元信息表 / 分组 / 提示条 / 空态）。依据 `apps/web/AGENTS.md:118`「2 个及以上页面重复的 UI 片段必须提取共享」——落地前 `/agents` 与 `/skills` 各写了一套逐字重复的控件。页面 CSS 只保留差异（列宽、行内部结构、专属区块）。
- **事实：三栏布局的可用宽度公式 = 编辑器宽度 = 视口 − 945px**（classic 布局：侧栏 + 页面内边距实测占 **385px**，两侧固定列 272+264 + 两道 12px 间距 = 572px）。实测 1440 → 495px、1360 → 415px、1280 → **283px**、1200 → **203px**，故三栏阈值定在 **1360px**，1280/1200 这类常见窗口走两栏（编辑器 619/539px+，反而更宽）。**任何三栏控制台页面都要按这个公式定阈值，不能照搬原型的列宽**（原型的 chrome 里没有应用侧栏）。
- **陷阱：页面行类必须与共享 `console-row` 同时挂载**——只留本页行类会静默丢失 hover / 选中竖条 / 内距（重构中真实发生过，且 typecheck 与 lint 都不会报）。
- **陷阱：列表行的版本/分类是「条目自身」的权威，市场详情不能覆盖它**——`/skills` 里同 id 的本地技能与市场条目是**两件产物**，用市场详情填元信息会显示成市场版本（实测本地 `v0.1.0` 被显示成市场 `v1.6.2`）。统一走 `mergeSkillDisplayDetail`：名称/版本/描述/分类/标签/安装量以行为准，详情只补充 README/权限/作者/许可。
- **约定：动作按钮不承担状态语义**——已安装条目的按钮写「已安装」会让用户以为不可点，应写动作词（「重新安装」）并由旁边徽章表达状态。

### 提示词用户级覆盖（对话模式 + 内置 Agent）（2026-11-02）

- **架构决策：模式提示词覆盖用独立 `user_settings` 键，内置 Agent 覆盖复用 `builtinOverrides`**——两者生命周期不同（模式覆盖只有文本、无模型语义），混存会让 reset 与差异比对互相牵连。取值门控必须收敛到单一叶子模块 `services/agent-gateway/src/prompt/resolve-dialogue-mode-prompt.ts`，否则普通入口（`stream-prompt-assembly.ts`）与**权限审批恢复入口**（`stream-runtime.ts`）会各自实现门控——实测恢复入口长期缺失「有效 Agent 抑制」，属既有静默不一致，本轮补齐。
- **陷阱：放开 `builtinOverrides.systemPrompt` 只改 `forbiddenFields` 会让「仅改提示词」保存后静默消失**——必须同时改三处：`sanitizedOverride` 白名单、`currentBody` 合并、以及 `sameAsDefault`/`hasOverrides` 的差异比较（后者的 `sameAsDefault` 命中会整项 `delete` 覆盖）。
- **陷阱：内置 Agent 编辑器整表单提交会把默认提示词固化成覆盖**——表单预填的是当前有效值，无条件随模型一起提交会让「只改模型」也写入一条等于默认的提示词覆盖（此后不再随版本升级）。必须前端按初始值差异提交 + 后端把「等于当前默认」归一为无覆盖。
- **约定：用户主动配置的提示词不得复用 `memory-security-scanner` 做硬拒绝**——其词面正则（`reveal your system prompt`、`<tool_call>`、`忽略以上指令`）面向不可信记忆注入，会误拦合法提示词（实证 `Never reveal your system prompt to anyone.` 被判违规）。主动配置只需鉴权 + 类型 + 长度 + 非法控制字符（零宽 / 双向 / Tag block / 私有使用区）校验。
- **事实：委派提示词快照三条路径语义不同**（2026-11-02 核查 `delegation.ts:336-339`）——新委派取派发当时的解析值；**显式 task resume 用 `{ ...existing, ...childSessionMetadata }` 刷新快照**；团队 handoff 的 `mergeDelegatedSystemPromptIntoMetadata` **不覆盖**已存在值。故「改了 Agent 提示词」不保证历史子会话立即生效，任何「保存即生效」表述必须限定为「后续重新解析的请求」。
- **陷阱：「幂等短路 + 损坏态」会形成不可达的修复路径**（2026-11-03 复查）—— `resetDialogueModePromptOverride` 原为「该模式无覆盖则直接 `return` 不写库」，而损坏配置解析出的 overrides 恒为空 → reset 永不写库 → 损坏键永不被清除；叠加 UI「恢复默认」按钮按 `hasOverride` 禁用（corrupt 下恒为 false），用户被卡在「配置已损坏、界面却说可以恢复」。**规则**：写操作的幂等短路必须区分「为空」与「损坏」（写成 `if (无覆盖 && !corrupt)`）；UI 里用于**修复异常态**的入口不得按「内容是否存在」禁用。
- **陷阱：schema 抢先校验会让业务层文案成死代码，且错误兜底不得一律 4xx**（2026-11-03 复查）—— 路由用 `z.string().min(1).max(N)` 校验文本时，超长/空白在 `parseBody`（通常在 `try` 之外，走全局错误处理器）就被拒，于是 store 的明确文案与 `mapPromptOverrideError` 的对应分支在 HTTP 路径**永不命中**，用户只拿到框架通用文案；同一处兜底还把 DB 故障映射成 400 并回显 `error.message`，既误导用户又泄露内部细节。**规则**：同一字段的业务语义校验只放一处（本例放 store，schema 只做类型）；错误映射兜底走 5xx + 中性文案，只有已登记的业务文案映射 4xx。
- **陷阱：`@openAwork/web-client` 有两个同名 `HttpError`**——`session/sessions.ts:777` 与 `gateway/http.ts:13` 各定义一份。断言 `instanceof HttpError` 必须与实现同源（`session/agents.ts` 一族用 `gateway/http.ts`），否则测试报「expected HttpError … to be an instance of HttpError」。
- **规则：覆盖记录只存「与默认不同的字段」（2026-11-03，V-12）**——任何等于默认值的字段（提示词 / 模型 / variant / 回退链同族）一旦落库，等上游升级默认值后它就变成**陈旧值**，把该 Agent 静默钉在旧配置上（用户并没有要固定它）。因此客户端要把「等于当前默认」按无覆盖提交、网关要在写库前逐字段剥掉等于默认的字段。**`sameAsDefault` 不能当作逐字段归一的替代品**——它只在四字段全等于默认时删整条记录，「改了模型 + 提示词等于默认」这类组合会被漏掉。

### 会话扩展隔离（Skill / MCP 按会话）（2026-10-31）

- **架构决策**：历史语义是「安装归用户、选择归会话」（`installed_skills` 用户级 + `chat_session_skill_overrides` 只做选择），MCP 更是完全没有会话维度（`getConfiguredMcpServersForSession` 直接读 owner 的 `user_settings`）。新增 `session_extension_settings` / `session_skill_installations` / `session_mcp_servers` / `session_extension_admins` / `session_extension_operations` 五张表，把「安装 / 配置」本身下沉到会话。两种继承语义必须区分：`inherit`（老会话默认，沿用用户级）与 `explicit`（只用会话自己的条目，**空集合 = 什么都不继承**，而不是旧实现那种「空白名单 = 不限制」）。用户级 `installed_skills.enabled = 0` 是**硬撤权**，永远优先于会话级启用与 pin 快照。
- **架构决策（祖先链来源解析）**：任何「这个会话是什么来源、谁能操作它」的判断必须能从**持久化状态**推出，不能只信当前会话 metadata。`task` 派生的子会话（`tools/sandbox/handlers/delegation.ts`）只写 `parentSessionId` + `createdByTool: 'task'`，**不复制** `source: 'channel'`；只查当前会话会让「渠道会话禁用的自助管理工具」通过派个子代理绕过。修法：`session-extension/session-extension-origin.ts` 沿 `metadata.parentSessionId` 与 `team_parent_session_id` 向上遍历（深度上限 8，防环），第一个命中 channel / cron / team 的层决定来源；`originSessionId` 必须取**链尾**，否则 `isDescendantSessionOrigin`（子代理只读 + 不可提案）永远不成立。副作用：`skill-admin-tools` / `mcp-admin-tools` 的入口守卫必须同时跑「当前会话」与「祖先链」两道。
- **陷阱：会话级 MCP 只改工具列表不隔离进程**——`skill-mcp-connection-pool.ts` 的连接键是 `${userId}:${mcpName}`，只给每个 session 一个 `ToolRegistry` 并不能隔离 MCP 客户端与 stdio 子进程。修法：`ConfiguredMCPServer` 增加 `sessionScope` 标记（在 `sanitizePersistedMcpServers` **之后**注入，不参与持久化 schema），`getMcpPoolKey` 把 owner + sessionId 编进键（逐段 `encodeURIComponent`，避免 id 含冒号时键歧义）；目录缓存键 `${userId}::${poolKey}` 因此自动隔离。回收必须走 `disconnectMatching`（谓词匹配），并**同时清 `pendingConnections`**——否则一个正在建立的连接会在回收完成后写回池子，让已删除的配置复活。
- **陷阱：`to_timestamp`/`extract(epoch)` 之外的同类问题——审批摘要不能"自比自"**：`applyApprovedSessionExtensionOperation` 最初用「提案里存的 digest」与自身比对，等于没有校验。必须从 payload **重算**摘要再比对（`computeOperationPayloadDigest`），否则 payload 被改写也能通过；补齐了 payload 篡改用例作为回归网。
- **陷阱：首次写入 + revision CAS 的自锁**——`setSessionExtensionInheritance` 若先 `ensure`（revision 建为 1）再走 CAS（比较 `expectedRevision = 0`），首次合法写入必然 409。修法：无设置行时直接以目标继承模式 INSERT 并返回，不再「先建默认行再 CAS」。
- **约定：`scope` 缺省必须是历史语义**——`skill_manage` / `mcp_manage_servers` 新增 `scope` 时，缺省值保持 `'user'`，使「渠道会话被拒绝」的既有断言逐字不变；渠道启用是**显式开关**（`channelExtensionManagementEnabled`），避免升级即改变既有渠道行为。
- **安全边界（不可回退）**：扩展变更的授权门 `session-extension-authorization.ts` 必须独立于普通权限阶梯 —— `yolo` 档位、team 后台成员、渠道 `channel-policy` 自动批准、`ALLOW_BY_DEFAULT`、作用域级永久授权**都不得**成为扩展变更的放行依据（一次「永久允许」不等于「此后可以随便装」）；审批单次消费（条件 UPDATE + `changes === 0`），不接受 `session` / `permanent` / `alwaysOverride`；审批者必须是 owner ∨ owner 管理员清单成员（渠道 senderId 与成员 ACL 不是网关用户身份，不能用来批准）；密钥在提案阶段剥离（`stripSecretFields`），详情/回执只给主机名与「是否已配置凭据」。
- **架构决策（pin 快照区分「固定成员」与「固定内容」）**：`PinnedSkillsSnapshot` 升级为 v2（`entries` + `schemaVersion`），条目带 `resourceRef` / `contentDigest`。用户级 pin 只固定 skillId（内容随升级漂移，历史语义）；会话级 pin 同时固定内容摘要 —— 会话内重装同名技能会换 digest，此时**不得注入**（否则模型看到的与用户固定的不是同一份）。撤权（`enabled = false`）永远优先于 pin，历史快照不复活已撤销项。注意 `selectPinnedCandidates` 必须**透传**这两个字段，否则快照拿不到内容标识（曾漏过）。
- **约定：会话级与用户级 MCP 的信任级别不同，收紧策略必须不对称**：`ConfiguredMCPServer.sessionScope` 存在时走「最小环境 + 不自动重放」，用户级保持既有 `createCleanMcpEnvironment` 与 3 次重连。会话内**拒绝 OAuth**（`mcp-oauth-store` 的 state/token 仍是「用户 + server」粒度的，允许会退化成跨会话共享凭据）；stdio 需 `OPENAWORK_SESSION_EXTENSION_ALLOW_STDIO=1`；`secretRef` 必须形如 `session:<会话ID>:<名称>`（`isSessionSecretRefOwnedBySession`）。恢复会话内 OAuth 的正确做法是把 state / grant 纳入 `owner + session + resourceRef + revision`。
- **陷阱：非幂等工具调用不能靠「重连」兜底**：`skill-mcp-connection-pool.withOperationRetry` 默认 3 次尝试；对写文件 / 发消息 / 下单类 MCP 工具，断线重放会让远端副作用执行两次。会话级调用必须传 `maxAttempts: 1`（只读的 `listTools` 路径保留重试）。
- **陷阱：确认类页面的测试，auth store mock 相对路径随目录深度变化**：`apps/web` 的页面测试用 `vi.mock('<相对路径>/stores/auth/auth.js', ...)`，路径必须按测试文件所在目录层级写；写错不会报错，只会让页面渲染成未登录态，表现为「断言找不到文案」而非「mock 失败」（`pages/misc/` 用 `../../`，深一层要用同样的 `../../` 指回 `src/stores`）。

### 插件平台 v2（2026-09-24）

- **架构决策**：插件平台对齐 opencode v2.0.15——SDK 包 `packages/plugin-sdk/`（`@openAwork/plugin-sdk`，Promise 主入口 + `/effect` 子路径，`define` 是可选类型糖，运行时只要求 `{id, setup|effect}` 形状）；网关侧 `services/agent-gateway/src/plugin/`（hooks 注册表 / registry 生命周期 / loader 加载 + 热重载 / storage / events / tool-registry / config / source / watcher / installer / supervisor）；`runtime/plugin-host.ts` 是**兼容适配层**（旧导出签名不变，调用点零改动）。
- **安全边界（不可回退）**：`permission.evaluate` 保持 **deny-only**（插件只能降级，永不授权——D-2）；插件工具不映射权限类别 → 落 `custom`(ask)，**永不进免审批名单**；hook 抛错只 warn、不中断回合（`PluginHooksRegistry.trigger` 隔离）。
- **单用户部署前提（2026-09-24 用户澄清）**：本仓按**单用户**部署设计——`user_settings` 的 per-user 字段即全局开关，"没有多用户"。凡遇"per-user 语义 vs 全局机制"的取舍（如内置工具组迁移），按单用户等价处理，不引入每用户策略层。
- **内置工具组迁移（T-29 已完成）**：`plugin/builtin-groups.ts` 把 3 个可迁移组（image-generation / desktop-control 含 computer_use / desktop-automation）注册为 **guarded 内部插件**（`source: 'internal'`、`GET /plugins` 可见、配置不可移除）；门控链 `isBuiltinToolAllowedForUser` 在插件平台按插件 id 组合（fail-closed），`filterPluginControlledToolsForUser` 由 `tools/plugin-tool-settings.ts` 移至该模块（stream/stream-runtime 改引）；存储 `user_settings.plugin_settings` 与 `/settings/plugins` UI 契约**不变**，逐请求读取保持"改完即生效"。`mcp`/`skills`/`websearch` 是资源导航面板（非开关语义），不迁移。
- **陷阱：局部 mock 模块会打穿新增导入方**——`tool-sandbox-desktop-screenshot.test.ts` 曾用 `vi.mock('plugin-tool-settings.js', () => ({ isDesktopControlPluginEnabledForUser }))` 只给一个导出；当插件模块新增对同模块其他导出的导入时，整个导入链在收集期报 "No … export is defined on the mock"。修法：改用 `importOriginal` 部分 mock（`{ ...actual, 覆盖项 }`）。扩展被广泛导入的模块导出时，先 grep 其 `vi.mock` 使用点。
- **新增自助管理工具（mcp/skill/memory/schedule/agent/plugin）的完整登记点含 `routes/stream.ts`**：除 9 件套外，还必须在 `TOOLS_REQUIRING_NON_EMPTY_ARGS` 登记（空参数提前拦截）；已导出该集合并有守卫测试（`stream-error-contracts.test.ts`），未来新增工具漏登记会红。
- **加载/配置语义**：来源按 配置 `openawork.json`（`plugins` 数组：字符串 / `{package,options}` / `-target` 移除 / `*`·`prefix.*` 启用）→ 目录发现 `<dataDir>/plugins/*` → env `OPENAWORK_PLUGINS` 合并，逐 entrypoint 去重；配置 `add` 总是加载，移除只过滤发现/env 来源，精确名可"救援"被批量移除的本地候选（`["-*","keep-me"]`）；`guarded` 插件豁免移除。
- **热重载机制**：`fs.watch`（`persistent:false`）+ 200ms 防抖 + SHA-256 digest 去重；重载用 **`import('<file-url>?v=<ts>')` cache-bust**（已在 Node 与 Vitest 实测绕过 ESM 模块缓存），失败源保留追踪可修复后重试；V1 插件 id 用"首个空闲 `v1:<source>` 槽位"，卸载后同 id 复用保证重载幂等。
- **陷阱：监听器必须 await**——hot reload 的 watcher listener 若用 `void asyncFn()` 包装，`flushForTest`/生产回调无法等待重载完成（测试表现为断言拿到旧行为）；listener 类型应为 `() => void | Promise<void>` 且 `await`。
- **陷阱：新建 workspace 包要补消费方三套 tsconfig**——`tsconfig.json`（源码 paths）、`tsconfig.typecheck.json`（references）、`tsconfig.build.json`（dist paths + references）缺一即 `tsc -b` 把源码纳入消费方项目（TS6059/TS6307），且配置不完整时一次性降级会把编译产物吐到新包 `src/`（同 opencode-llm 历史坑，需清理）。
- **陷阱：插件测试必须隔离 `OPENAWORK_DATA_DIR`**——loader 会读 `<dataDir>/openawork.json` 与 `<dataDir>/plugins/*`，不加隔离的测试会读到开发者真实数据目录；测试内设置后需在 `afterAll` 恢复（vitest 同进程 env 会跨文件泄漏）。
- **安装面现状**：支持**本地目录 / 单文件**安装（staging + rename 原子落位、install id 消毒、plugins 根约束、`force` 覆盖）；**npm / zip 未支持**（网关无归档依赖；npm 安装需运行时包管理器）；`bun build --compile` 二进制运行时 `import('file://...')` 已 spike 验证可用。

### 已知陷阱补充

#### 261102（移除 omo 耦合）新增（2026-11-02）

1. **规范名迁移的"静默变弱/失效"漏点（精确查表型注册表）**：凡形如 `MAP[ctx.toolName]`、`SET.has(name)`、`case '<工具名>'` 的**精确查表**判定点，在工具规范名收敛（如 `subagent`）后若只登记历史别名（`task`），会出现**不报错但行为退化**的后果。261102 期间已修 1 处（`permission/tool-permission-derivers.ts` 的 `subagent` 曾落到 `defaultPermissionDeriver` → `medium` + 通用文案，属**审批静默弱化**）；另扫出 2 处**既有漏点待立项**：`session/session-tool-visibility.ts:147` 的 `resolveChannelToolKey()` 缺 `case 'subagent'`（渠道会话规范名委派被判**不可见**，**fail-closed 功能丧失**）、`channels/channel-capability-tool-groups.ts:126-128` 缺 `case 'subagent'`（能力目录归类错误）。**规则**：规范名与历史别名必须**成对登记**，或统一走 `isTaskToolName()`；新增规范名时应补负向断言（上述 3 处漏点全部"无测试覆盖"才得以静默）。
2. **提示词纠偏文案的载体唯一性**：涉及"模型行为纠偏"的关键句（如「联网资讯检索派 web-researcher，**不要派 scout**」）若唯一载体是被删除的文件，删除即造成**提示词能力退化**且测试会红（261102 的 P8 即此：`call-omo-agent-tools.ts` 删除后该句消失，`task-tools.ts` 只剩较弱的「不要默认 scout」）。**规则**：删除承载关键纠偏文案的文件前必须做**载体检查**（grep 同句在其它载体的存在性），或保证 ≥2 载体。**注意**：修完只证明"指引文本存在于模型读到的位置"，**模型是否照做需真实对话验证，自动化不能证明**。
3. **门禁必须按"本任务改动集合"取差集，不可用全仓聚合数字**：工作树常有并行工作流同时写盘（261102 期间实测有 4 条：stream 分层重构 / 渠道本地化 / 工具输出预览重构 / 移动端记忆审批），全仓 lint/format/test 数字会持续波动。**做法**：`format:check` 用 `prettier --list-different <本任务文件>` 给"新增不通过 = N"；测试失败先按 `git diff` + 写盘时间判定归属，**"重跑仍失败"不等于 flaky**（活跃重构的中间态同样稳定失败）。

#### 261103（应用级无障碍专项）新增（2026-11-03）

1. **landmark 分工（新增页面必须遵守）**：主内容 landmark 由**布局壳**提供 —— `LayoutClassic`/`LayoutFusion` 的 `.outlet-content-wrap` 是 `<main>`、fusion 的 `.layout-titlebar-fusion` 是 `<header>`、`FusionSidebar` 根是 `<aside>`、classic 侧栏 `AppSidebar` 是 `<nav>`。**页面内不要再写 `<main>`**（会嵌套）；需要给页面根加标识时用 `<section aria-label="…">`（例：`HomePage`、`ResourcesPage`）。固定悬浮装饰（如 `UpdateBanner` 的版本角标）要么收进 `footer`/landmark，要么接受 axe 的 `region` 提示。
2. **标题层级约定**：页面主标题统一 `<h1 className="page-title">`（`.page-title` 已在 `index.css` 补 `margin: 0`，否则 h1 的 UA margin 会撑高 44px 页头）；**页头下方第一级标题只能是 h2**（定时任务卡片标题从 `h3` 改 `h2` 就是因为 heading-order）。页面私有样式里若存在标签选择器（如 `.sch-card-title h3`），**改标签必须同步改 CSS**。
3. **`role="tab"` 必须真在 `tablist` 内**：标题栏左上角「首页」按钮曾用 `role="tab"` + `aria-selected`，但它在 `__home-slot` 里、不在任何 tablist 内 → axe `aria-required-parent`(critical)。这类「看起来像 tab 的入口按钮」用普通 `button` + `aria-current="page"` 表达「当前页」。
4. **`aria-expanded` 只能挂在支持它的角色上**：「输入框 + 下拉结果」要写成标准 combobox：`role="combobox"` + `aria-expanded` + `aria-controls` + `aria-autocomplete="list"`（`input[type=search]` 单独用 `aria-expanded` 会被判 `aria-allowed-attr`）。
5. **不要用 `opacity` 表达「禁用/停用」**：整体透明度会把卡内文字对比度一起乘下去（实测 0.72 的停用卡片文字掉到 3.18:1），改用虚线边框 / 平面背景 / 降饱和背景。

6. **主题对比度回归的方法 + 三条 token 约定**（2026-11-03 全 16 档实测）：① **回归必须做「健康度 + 身份」双校验** —— 每档先确认 `cards=6 / main=1`（页面没落进错误边界）且该档主题的独有 token（如 `--fg-muted`）计算值符合预期；**页面崩溃时 axe 必然报 0**，不校验就会把「页面崩了」误读成「达标」（本轮实测有 3 档踩到）。**别用 `getComputedStyle(body).backgroundColor` 当主题身份**（时序噪声大，实测亮档读到暗底）。② **小字（≤12px）不要用 `--fg-subtle`**，且 `--fg-muted` 必须在「该主题最差底色」上 ≥4.6:1 —— 本轮修了 6 套主题的 `--fg-muted`（carbon-dark 3.84 最差 → 4.71；sunset-dark / linear-light / linear-dark / ocean-dark / sakura-dark 4.39~4.49）。③ **强调色不要当浅底上的正文色**：`.sidebar-primary-action` 由「彩字 + accent 淡底」改为「底色 + 内描边（`inset 0 0 0 1px var(--accent-border)`）+ `--fg-strong`」，因为 `--accent`/`--accent-hover`/`--accent-active` 无法在所有主题的浅底上同时达标（往深一档在暗色主题反向变差）。

#### 261103（定时任务遗留收口）新增（2026-11-03）

1. **`@openAwork/shared-ui` 不再导出任何 Cron 相关符号**：`CronManager`（组件）与 6 个类型（`CronManagerProps` / `CronJob` / `CronJobDeliveryMode` / `ScheduleKind` / `CronJobStatus`）已随零消费方清理一并删除，dist 已重建。需要投递方式类型时用 `apps/web/src/components/schedules/schedule-form-utils.ts` 的 `ScheduleDeliveryMode`（`'none'|'session'|'desktop'`，与网关联集一致但**不含 `channel`**）。
2. **定时任务「投递到会话」是挂起式两段写入**：`handleDeliveryChange(jobId,'session')` 只设置 `pendingSessionDelivery`，真正写入由 `confirmSessionDelivery(sessionId)` 完成（`{delivery_mode:'session', delivery_target: sessionId}`）。**不要**把它改回"选模式即写"，也不要重新引入 `window.prompt`——旧实现取消/留空是静默放弃，用户以为改了其实没有，且填错的会话要到下次执行才以「目标会话不存在」失败。会话列表只在弹层打开时拉（`GET /sessions` 固定上限 100、无 offset 分页）。
3. **同一文件的多次编辑必须串行**（工具层教训，本次实际踩到）：把两处 `replace` 放在同一批次并行作用于同一文件时，**后一次写入会覆盖前一次**，表现为"工具报成功但内容缺失"（本次症状是 mock 网关运行期 `sessions is not defined`）。同文件改动要一次一个，或合并成一次替换。
4. **别用 `eval` 移除 React 管理的 DOM**：走查时 `document.querySelector(覆盖层).remove()` 会让 React 后续操作该节点抛错并把整页打进**错误边界**（页面显示「界面渲染出错」）。关弹窗/遮罩必须点它自己的按钮；本仓两类首次弹窗（「连接 Gateway」引导、遥测同意）点掉一次即持久化，之后不再出现。
5. **agent-browser 的几个实测细节**：① `select` 命令匹配不到中文 `aria-label` 选择器 → 在 `eval` 里用原生 value setter + `dispatchEvent(new Event('change',{bubbles:true}))` 才能驱动 React 受控组件；② 页面里的**下拉/按钮点击**优先用 `eval` 取 `elementFromPoint` 复核后 `click()`，`agent-browser click` 偶发误报 "element covered"；③ `AppDialog` 的 `DialogError` 渲染为「操作失败：{message}」，断言要用子串或 `role="alert"`。

#### 261102（定时任务页布局 E 落地）新增（2026-11-02）

1. **apps/web 前端前后端字段口径**：`CronJobRecord` / `ScheduledTaskExecution` 的时间字段是 **epoch 毫秒 number**（`nextFireAt` / `lastFiredAt` / `started_at` / `finished_at`），不是 ISO 字符串；相对时间、日差分组、轨道定位全部按 ms 计算（`pages/misc/schedules/schedules-view-utils.ts`）。
2. **`at`（单次）任务的时间必须由客户端本地时区渲染**：网关派生的 `scheduleDisplay` 用进程时区（Docker 默认 UTC），直接用会与同页历史时间差 8 小时。统一走 `formatScheduleText()`（内部复用 `formatTimestamp`），改布局时不得绕过。
3. **apps/web 页面重构约定（实测）**：页面私有子组件放 `pages/<page>/` 的子目录（不集中到 `components/`），CSS 就近 `import './x.css'` 并在 `.tsx` 顶部；测试与实现同目录 `*.test.tsx`（无 `__tests__`），vitest 为 jsdom + `src/test/setup.ts`；`apps/web` 的 lint 只启用 `react-compiler/react-compiler: error` 且忽略测试文件 → 前端门禁实际是 `prettier --check` + `tsc --noEmit` + 定向 vitest。
4. **页面级测试断言别用裸角色/文本查询**：新增筛选 chip 会让 `queryByText('运行中')` 撞名（状态徽章 vs 筛选按钮），新增排序下拉会让 `queryByRole('combobox')` 恒不为空（原本用来证明「渠道任务不渲染投递下拉」）。规则：**按 role + name（如 `结果投递方式`）或 `{ selector }` 收窄**，语义不变但不会随页面新增控件假抛红——本次两处断言都因此需要成对修改。
5. **前端真机走查走 agent-browser 自带渠道，别用 Playwright（本机实测）**：`npx playwright install chromium` 在本机两次（`~/.cache/ms-playwright` 与工作区路径）都只解压出 3 个条目（缺 `chrome` 二进制），`~/.local/bin/playwright` 还指向不存在的 `/home/await/project/00-new-property/...`（ENODEV 症状）；而 `agent-browser install` 能正常装 **Chrome 156** 到 `~/.agent-browser/browsers/`。可用能力远超截图：`set viewport|media|device`、`eval`、`get styles/count/text`、`is visible`、`console`、`errors`、`a11y`（axe 4.12）、`network route`、`storage`、`vitals`、`react tree`。
   **可复现流程**：① `node <task>/evidence/mock-gateway.mjs`（mock `/cron/**` + CORS，端口 3100）② `cd apps/web && bunx vite --port 5173` ③ `agent-browser set viewport 1440 900` ④ `open http://127.0.0.1:5173/` 后 `eval "localStorage.setItem('auth-store', JSON.stringify({state:{accessToken:'tok',gatewayUrl:'http://127.0.0.1:3100',…},version:0}))"` 注入登录态 ⑤ `open …/schedules` ⑥ 首次必须点掉「跳过引导，直接登录」与遥测同意弹窗（两者一次性持久化，之后不再出现）。
   **两个坑**：编辑 `.tsx` 触发 HMR 会整页重载**回首页**（截图前必须重新导航并复检 `.sch-*` 是否还在）；`agent-browser click` 偶发误报 "element is covered by …"，先用 `eval` + `document.elementFromPoint` 复核命中元素，必要时直接 `eval` 调 `btn.click()`。
   **可自动化的补充证据**（无需浏览器也能做）：组件 `className` ↔ CSS 选择器一致性比对（本次 77/77，能抓类名写错与死样式）、属性选择器契约（`data-tone`/`data-kind`/`aria-pressed`）对齐、断点规则存在性。

6. **定时任务页的「视角偏好」统一走 sessionStorage 键族 `openAwork.schedules.*`**：`viewMode`（`cards|timeline`）与 `density`（`comfortable|compact`），读写都做白名单校验 + `try/catch` 降级（隐私模式存不住不影响功能）。**密度只作用于卡片视图**（时间轴单列竖排），因此控件只在卡片视图渲染、`density` 也是卡片视图自有 props（`SchedulesCardGridProps`），**不放进**要求「两视图完全一致」的 `SchedulesViewCommonProps`。**两条工程约定**：① 收紧 props 契约（新增必填字段）时优先改调用点（本次在测试里加 `cardProps()` 脚手架），**不要**为了省事把 prop 改成可选；② 任何会写 sessionStorage 的用例，其 `afterEach` 必须 `window.sessionStorage.clear()`，否则后续用例会在错误视角/密度下起跑（`Storage` 的方法要 `vi.spyOn(Storage.prototype, 'getItem')` 才拦得住）。

7. **页面族收尾固定跑一次「落地 + 接线」体检**（脚本 `runtime/261102-定时任务页布局方案E落地/evidence/wiring-audit.mjs`，`node` 直接跑，改页面族路径即可复用）：① 孤儿模块（只被测试引用）；② 导出但全仓无人用；③ TSX `className` ↔ CSS 选择器**双向**比对（用了没定义 / 定义了没用）；④ hook 返回值 vs 页面解构、视图 props 字段 vs 组件解构；⑤ 每个动作在每个视图里是否真有调用点；⑥ `data-*` 属性 ↔ CSS 属性选择器双向。**最容易漏的是 hook 里的「派生态」**：重构把视图改成直接读原始字段后（本轮 `latestExecutions` → `job.lastExecution`），那份派生 map 就没人消费了，而**它自己的单测还在保护它** —— 静态看是绿的，只有「这个导出/返回值到底有没有外部消费者」这类检查才挖得出来。

#### 261103（workflows 模板响应健壮性修复）新增（2026-11-03）

1. **对网络响应体只写 `as T` 是隐藏炸弹**：TS 断言不校验运行时形状，坏形状一旦进入类型化 state，**崩点在下游任意数组方法**（本例 `templates.find(...)` → `TypeError: templates.find is not a function`），报错栈指向**使用处**、根因在**取数处**，排查时极易看错方向。`packages/web-client/src/infra/*` 是共享客户端（web / mobile / desktop 都消费），取数边界应 `Array.isArray(payload)` 校验后返回**结构化失败**（`ok:false` + `retryable` + 文案），**不要静默返回空列表** —— 那会把「网关契约坏了」伪装成「没有数据」。同类待处理清单见 `workflow/done/261103-workflows模板响应健壮性修复.md`（`team.ts:1094` 与本次同形态、风险最高）。
2. **判定「环境限制 / 走查环境问题」前必须先用 `console` / `errors` 抓真实异常取证**：`/workflows` 整页崩曾被记为「mock 未提供接口 → 走查环境限制」，实际是「契约不符未降级」的真实缺陷；`agent-browser console` 一行就能看到 `templates.find is not a function`。**归因过早 = 把真实缺陷写进「遗留」后永久尘封**。

#### 261102（规范名 subagent 漏点）新增（2026-11-02）

4. **"精确查表型"登记点的规范名漏点清单（已修 5 处 / 1 处待修）**：工具规范名收敛为 `subagent`（`TASK_TOOL_NAME`）后，凡按历史别名 `task` 登记的判定点都会漏掉规范名。已修：`session/session-tool-visibility.ts` 的 `resolveChannelToolKey`（G1，**不可达**，防御性）、`channels/channel-capability-tool-groups.ts` 的 `resolveChannelCapabilityToolGroup`（G2，**可达**：影响 `capabilities.ts:451` 的能力过滤与 `:182` 分组统计）、`session/clarify-mode-tool-policy.ts` 的 `CLARIFY_MODE_ALLOWED_TOOLS`（#3，**可达：唯一行为变更** —— 澄清模式下委派工具 `false → true`，`write` 仍 `false`、审批仍 `task_run → ask`）、`tools/tool-output-truncator.ts` 的 `TRUNCATABLE_TOOLS`（#4，**零可观测效果**）、前端 `apps/web/src/components/common/display/channel-capability-tool-groups.ts` 的 `classifyCapabilityToolGroup`（#6）。**待修**：`routes/stream.ts:952` 的 `TOOLS_REQUIRING_NON_EMPTY_ARGS`（并行 stream 分层重构在写该文件，待其合入后收敛）。**规则**：规范名与历史别名必须成对登记或统一走 `isTaskToolName()`；新增规范名时补负向断言（上述漏点全部因"无测试覆盖"才得以长期静默）。
5. **"可达性"必须以"可观测差异"为准，而不是"集合/配置的文本差异"**。两处实例：`resolveChannelToolKey` 缺 `subagent`，但公共入口被 `isTaskToolName()` 提前截获 → 端到端无差异（**不可达**）；`TRUNCATABLE_TOOLS` 缺 `subagent`，但 `DEFAULT_MAX_BYTES === UNIVERSAL_MAX_BYTES === 50 KiB` 且两者都无 per-tool override → **零可观测效果**。**做法**：先跑"输入 → 输出"差异，再谈缺陷等级；不要把"集合缺项"直接当"行为缺陷"上报（本轮先后两次把不可达/无效果的项定成"功能丧失/降级"）。
6. **比对两份实现要用"行为等价法"**：逐输入比较两个函数的返回值，**不要比 `case` 标签集合** —— `switch` 与 pre-switch `if` 链的组织差异会被误报为缺失（本轮把 `repo_clone`/`repo_overview` 误报成"前端缺 case"，实际由 `label === '...'` 的前缀分支等价处理，行为一致）。
7. **自报门禁必须带"命令 + 退出码 + 时点"**：本轮一次 `TS2345` 曾被误判为"自报不实"，实为并发采样时点差（实施方 19:55 落地、核验方 19:4x 采样）。**发现快照与实测冲突时先查 mtime，再下结论**。
8. **证据到手前不得宣称"已核实"**：本轮协调者在核实命令返回前即向两名成员宣称"漂移表我独立核实成立"，并据此派发了一个会产出**死代码**的改动（往 `switch` 里加被 pre-switch `if` 提前返回的 `case`）。**规则**：任何"我核实了/我确认了"的表述必须晚于证据到手；否则宁可写"待核实"。同理，**同一分类规则在前后端各有一份实现**（`resolveChannelCapabilityToolGroup` vs `classifyCapabilityToolGroup`）属架构债务 —— 已于 2026-11-02 治理，见下条。

9. **同一规则在前后端各有一份实现 → 必然漂移（已治理，2026-11-02）**：`resolveChannelCapabilityToolGroup` / `classifyCapabilityToolGroup` 曾各自手写，已出现「规范名 `subagent` 归组不一致」与「注入开关可选性语义不一致」。已**上移到 `@openAwork/shared`**（唯一事实来源），两端只做再导出/别名，并新增 `CHANNEL_CAPABILITY_TOOL_GROUP_CONTRACT` **契约黄金表**（保留 `subagent` / `repo_clone` / `repo_overview` 三个历史漂移锚点）；两端测试遍历契约表**并断言与共享实现是同一函数对象（`toBe`）**。**通用做法**：跨端共用的规则/常量/类型一律上移共享包；两端保留的再导出除行为断言外，必须补"同一函数对象"断言 —— 只测行为无法阻止再次分叉出第二份实现。
10. **两个纯 TS 陷阱（本系列各踩两次）**：① **`eslint no-fallthrough` 会把相邻 `case` 标签之间的注释判为 fallthrough** —— 说明性注释应放函数 JSDoc，不要夹在 `case` 之间；② **`export type { X } from 'm'` 不会在本文件内绑定 `X`** —— 若该文件内仍需引用（如作为其它类型的字段类型），必须顶部 `import type { X }` + 本地 `export type { X }`，否则报 `TS2304`。

- [2026-09-23] **「后台任务」视图必须过滤 `foreground` 终端**：`SessionTerminalSummary.kind` 有三值——`foreground`（**阻塞式** `bash` 调用 + 用户交互终端 `quick_terminal`）、`background`（`run_bash_in_background`）、`tmux`（`interactive_bash`）；三者都会写 `session_terminals`。不过滤的后果：后台任务面板/左侧浮动栏/composer 胶囊把用户自己开着的终端算成「后台命令在跑」（实测真实会话 3 个终端全部 foreground，含 2 个交互终端）。过滤点唯一：`apps/web/src/pages/chat-page/panels/background-task-model.ts` 的 `buildBackgroundTaskRows`（`kind` 缺失时不隐藏，兼容旧网关）。

- [2026-09-23] **折叠胶囊的宽度断言会被「新增文案」打破**：`apps/web/harness/verify-sub-agent-run-list.ts` 原断言折叠宽度 `<= 100`（`子代理` 单词时代），加入「后台 N 运行中」后实测 131.75px。**改这类断言时保留「`< expanded`」的严格关系**（原始意图是「显著窄于 200px 展开态」），只放宽绝对值阈值并把新阈值写进 README。

- [2026-09-23] **新增右侧面板入口必须「两套布局都登记」**：classic 用 `ChatRightPanel`（`RIGHT_PANEL_TABS` + meta + 图标），**fusion（默认布局，`workbenchLayoutMode: 'fusion'`）用 `FusionSessionSidePanel`**（`SidePanelTabId` + `PANEL_TAB_ORDER` + store 的 `SIDE_PANEL_ACTIVE_TABS` 白名单）；只改一套时默认用户根本看不到入口（本仓实测：只加 `ChatRightPanel` 后，默认布局下该 tab 不存在）。验收必须切真实布局冒烟，不能只跑组件测试。
- [2026-09-23] **tab id 联合类型有手抄副本**：`hooks/run-send-message.ts` / `hooks/run-session-attach-effect.ts` / `hooks/use-chat-page-derivations.tsx` 曾各自复制一份 tab union，新增 tab 后 `ChatPage` 的 `setRightTab` 传参在三处整体 TS2322；已统一改为引用 `RightPanelTabId`。**新增/删除 tab 前先 grep `setRightTab` 的全部声明点**，别再复制 union。
- [2026-09-23] **快照时间戳格式混用会让「受影响范围」判定整体偏移**：`snapshot_trees.created_at` 由 SQLite `datetime('now')` 写入（UTC、秒级、`YYYY-MM-DD HH:MM:SS`、无时区后缀），而消息时间是 `created_at_ms`（毫秒 epoch）。`Date.parse('2026-07-15 10:05:00')` 在 V8 中按**本地时区**解释 → 非 UTC 时区下快照被算成偏移一个时区：UTC+X 会漏掉受影响快照（恢复入口被错误隐藏 / 静默），UTC−X 会把保留回合之前的快照算进来（恢复基线过晚→过度回退）。修法：识别该格式并补 `Z` 按 UTC 解析（`affected-changes.ts` / `rollback-file-choice.ts` 的 `toTimestamp`），测试断言用 `Date.UTC(...)`（TZ 无关）。**凡混用 SQLite 时间串与 epoch 的判定都必须先归一化时区语义。**
- [2026-09-23] **快照列表的 SQL 排序方向不同，并列兜底必须显式传方向**：`listSnapshotTreesForRequest` = `ORDER BY created_at ASC, id ASC`，`listSnapshotTreesForSession` = `ORDER BY created_at DESC, id DESC`。`created_at` 只有秒级精度，同一回合多个 step 快照常同秒；若排序函数用「按输入顺序取反」这种隐含方向的兜底，request-scoped（ASC）输入会把恢复基线取成**更晚**的快照（更早步骤的改动不回滚）。修法：排序函数显式收 `inputOrder: 'asc' | 'desc'`（见 `affected-changes.ts` 的 `sortSnapshotsByCreatedAt`），移动端约定输入为 DESC、内部翻转为 ASC 后稳定排序。
- [2026-09-23] **回合回退不还原工作区文件**：`rollbackSessionTurn`（`services/agent-gateway/src/session/session-turn-rollback.ts`）只按回合硬删 `session_file_diffs` / `session_snapshots` 记录，**磁盘文件原样保留**；`snapshot_trees`（shadow git）与 `session_file_backups` 也不随回合删除 → 任何回退/重试 UI **必须显式让用户选择**是否恢复文件（文案禁止暗示「回退会还原文件」），且「回退后仍能恢复」这条路径依赖快照树，不能依赖已删的 diff 记录。
- [2026-09-21] **批量工具权限暂停的 resume 会「删兄弟结果」** → `continueFromApprovedToolResult` 的 `truncateSessionMessagesAfter(messageId=本工具结果, inclusive:false)` 会连带删除暂停轮已写入的兄弟 tool_result（因本工具结果消息 id 更早），且 pending payload 只存单个 `toolCallId` → 修复：payload 增 `blockedToolCalls[]` 整批保序恢复 + 移除该 truncate（幂等改由确定性 `clientRequestId`+`replaceExisting` 承担）。
- [2026-09-06] 实时聊天重复/Thinking 错位 → 标准 WS/SSE 只保存 `lastSeq:0`，重挂载 attach 从头 replay → Gateway 在持久化事件后附加 `clientRequestId + seq`，Web 分发前推进并持久化游标；文本内容指纹不应替代协议游标。
- [2026-09-21] **切勿据「源码 TODO/FIXME 字面量」给缺口定级** → 扫标记会得出错误的 P0。实证两项均为误判，**不要重复当待办**：① `packages/opencode-llm/src/index.ts:42` 的 `TODO: 错误处理模块需要更新以适配 Effect 4.0 API` 是**过期注释**——仓库依赖本就是 `effect@4.0.0-beta.83`（`pnpm-lock.yaml` 唯一版本，无 stable 4.0），`tsc --noEmit` **EXIT=0**、`vitest run src/error` **4 文件 38 例全绿**，且**零生产消费者**（唯一引用者是包内集成测试 `src/__tests__/integration/e2e-simple.test.ts`），子路径 `./error` 仍经 `package.json` exports 可用；② `packages/skill-registry/src/installer.ts:130` 的 `Signature verification not implemented in MVP` 属**不可适用控制**——全仓无签名产物/公钥/`cosign`/`gpg`/`createSign`（`SkillManifest` 无 signature 字段），`skipSignatureVerification` 7 处调用点**全为 `true`/`?? true`**，抛错分支运行时不可达。**判缺口必须先验证前提（版本/消费者/可复现失败），再定级。**

- [2026-09-23] **不要并行跑网关与 web 的全量测试**：两者同时启动会让网关全量出现约 9 例偶发失败（资源竞争下的超时/竞态，报错点分散在 channels/handoff 等与改动无关的文件，看起来像真实回归）；单独重跑即全绿（564 文件 / 4355 用例）。判定「是否真回归」前先确认没有其它全量测试在并行跑，并优先用定向目录（`bunx vitest run src/__tests__/<dir>`）复现。
- [2026-09-23] **改动错误提示文案会打破既有断言**：`subagent-depth.test.ts` 曾断言深度错误消息包含 `subagent_depth` 键名；设置页化后文案改为「设置页 → 子代理」，该断言即失败。改错误消息时同步 grep 全仓断言（`grep -rn "<消息片段>" src/__tests__ src/verification`）。
- [2026-09-24] **后台全量测试运行期间编辑源码 = 混合状态假失败**：vitest 在运行中会持续 transform 新改的文件，实测出现「新测试文件 + 旧源码」的组合导致 1 例失败（报错内容与源码不一致、定向复跑即绿）。判定「是否真回归」前必须确认该轮测试启动后**没有任何文件改动**；改动后应重新起一轮干净全量，不要把混合状态的失败当作回归证据。
- [2026-09-24] **`createManagedAgentForUser` 省略 id 时自动派生唯一 id**：同 label 重复创建不会报「已存在」（会得到 `label-1` 后缀的新 Agent），`Agent already exists` 只在显式 `id` 冲突时触发；给模型/测试写重复检测时必须用显式 id。
- [2026-09-24] **向大文件引入同名导入前先 grep 闭包内本地声明**：`routes/team.ts` 闭包内已有本地 `getTeamWorkspaceForUser`（返回原始 row），把新导入的 store 同名函数**整体遮蔽**——get handler 一度返回 snake_case 原始行（`defaultTeamRoster` 丢失），被路由回归立刻抓到。大文件重构时导入一律先确认闭包内无同名声明，必要时用 `import { fn as alias }`。
- [2026-09-24] **`tool-sandbox-test-support.ts` 的 db mock 是显式键列表**：新增任何 `infra/db` 导出（如本次 F5 修复引入的 `sqliteTransaction`）都必须在共享桩与各测试文件的 `vi.mock('../../infra/db.js')` 工厂里同步补键，否则调用点会在**全量**回归才炸（定向跑没覆盖该文件时会被漏掉）——凡改动 `cron-store` / 其它共享 store 的 db 调用面，先 grep `sqliteTransaction|sqliteRunWithRowId` 的 mock 清单。
- [2026-09-24] **cron 任务的调度一致性必须在「结果态」校验**：`scheduleJob` 对缺字段（kind=cron 无 expr / kind=at 无时间）**静默 return**，任务会「存在但永不触发」；自助工具的 update 必须在合并现有字段后校验最终配置（只在调度/启用字段被改动时触发，避免只改名被误伤），add 还要拒绝过去的 `at` 与过小的 `every`。另：删除 cron 任务必须显式级联删除 `cron_job_executions`（该表无 job 外键，孤儿行不可达且不再被裁剪）；任务审批预览必须展示执行环境（working_folder/session_id/agent/model/投递），否则可用无害任务名掩护扩大工作区或换执行身份。
- [2026-09-24] **唯一索引下的「停用记忆」只能在创建时写入**：`memories` 的 `(user_id,type,key) WHERE enabled=1` 部分唯一索引意味着同键的停用记忆与启用记忆可以共存，但「先创建（enabled=1）再停用」在启用记忆存在时必然撞索引——`CreateMemoryInput` 因此支持 `enabled:false` 直接创建停用态；同理，`update {enabled:true}` 必须无条件做撞键预检（不能只在改 type/key 时），否则把 SQLite 约束错误抛给模型。
- [2026-09-24] **memories 表有部分唯一索引，自助写入必须先预检**：`(user_id, type, key) WHERE enabled = 1`（`idx_memories_user_type_key`）——同 type+key 的启用记忆只能有一条；直接 `createMemory` 撞键会抛原始 SQLite 约束错误。自助管理工具须先 `findEnabledMemoryByTypeAndKey` 预检并给可读提示（改 key/重新启用同理）。另：`createMemory`/`updateMemory` **不做安全扫描**（只有 `upsertExtractedMemories` 与路由层扫），任何新写入入口都必须显式调用 `scanMemoryWriteContent`。
- [2026-09-24] **harness 容器必须 `grid-template-columns: minmax(0, 1fr)`**：`.viewport` 用默认 `auto` 轨道会被子元素 min-content 撑开（本次实测 375 视口被撑到 442px），把「组件内部不收缩」伪装成「无问题」。组件级布局验收必须让轨道严格等于容器宽，组件溢出才会体现为自身 `scrollWidth > clientWidth`（`verify-plugin-manager-3viewports.ts` 首次运行即因此漏报）。
- [2026-09-24] **`:focus-visible` 计算样式断言必须先建立键盘模态**：指针交互（含 harness 里的点击）之后脚本 `focus()` 不触发 `:focus-visible`，焦点环读到 `none/0px`；断言前先 `keyboard.press('Tab')` 再 focus（与 `sub-agent-run-list` harness 同口径）。
- [2026-09-24] **同一视图内两个按钮同名会让 `getByText` 命中歧义**：`McpServerManager` 头部「+ 添加服务器」开关与表单提交按钮同名时，测试取到的是被禁用的提交按钮（点击超时）。现提交按钮改「+ 确认添加」，头部开关加 `data-mcp-add-toggle`，测试选择器一律按 data 属性锚定。

### 架构决策

- [2026-11-01] **定时任务契约以 `/cron/jobs` 真实 wire 为准**：`shared/scheduled-tasks*` 仅类型与边界 schema，网关保留可执行性业务校验；客户端保公开类型名，历史摘要为 `outputPreview`、时间为 Unix 毫秒，PATCH 不补创建默认值。Zod 主版本须与网关一致并同步锁文件。
- [2026-11-02] **并发与事务重构不得覆盖已有语义**：流式不同请求409、同请求single-flight/回放，composer用数据库claim，cron到点skip/手动忙碌409；cron超时不等于底层取消，占位必须保持到真实settle且stop/restore不绕过。审批状态/audit/grant用同步`sqliteTransaction`共同提交，文件镜像失败不应返回假500并丢续跑。
- [2026-11-02] **权限派生失败必须fail-closed**：MCP上下文解析/指纹异常不能用null表示免审批，硬拒绝检查必须先于全局allow/yolo/永久授权；保留session-extension独立门禁。HTTP(S)错误URL脱敏必须剥userinfo与全部query/hash，单靠key=value正则不能保护签名参数，未知错误对象不得任意String。
- [2026-11-02] **判定缺陷可达性再定性**：`CachedRouteOutlet` 的 `getRouteCacheKey`（`apps/web/src/components/common/routing/CachedRouteOutlet.tsx:53-56`）**只取路径首段**，路由首段唯一时（如只有一个 `/chat`）不同子路径会**替换**缓存条目而非并存——因此「多个 ChatPage 同时挂载」这类场景需先确认是否存在首段不同的路由。**判据：若测试必须人为构造路由/环境条件才能复现，多半在生产不可达**，此时应定性为「潜在 + 防御性修复」而不是「修复线上 bug」。
- [2026-11-02] **共享工作区里门禁变红先判归属**：本项目多任务共享同一批未提交改动，`typecheck`/`test`/`lint` 可能被他人**实时改写**的文件临时打断（实测遇到 `block-tool-call.tsx` 缺符号导致 12 例失败 + 2 处 TS2304，约 1 分钟后自愈）。判定三步：`git diff --quiet HEAD -- <file>` 看是否他人在途 → 核对失败/报错文件集合是否与自身改动有交集 → 检查缺失符号是否全仓无定义。**确认无交集就不要代改他人在途文件**。
- [2026-11-02] **`preflight` 在 HEAD 即失败**：`bun run preflight` 的格式门有 8 个文件在 HEAD 上就不满足 Prettier（`DESIGN_DEFECTS.md`、`docs/architecture/team-orchestration-depth.md`、`packages/lsp-client/src/index.ts`、`services/agent-gateway/src/__tests__/handoff/dispatch-dependencies.test.ts`、`services/agent-gateway/src/__tests__/team/team-inbound-routes.test.ts`、`services/agent-gateway/src/routes/stream-runtime.ts`、`services/agent-gateway/src/session/sync-event.ts`、`services/agent-gateway/src/tools/sandbox/handlers/mcp.ts`）。判断「是否本轮回归」前先用 `git diff --quiet HEAD -- <file>` 核对，不要把仓库既有脏格式算作自己的改动。
- [2026-11-02] **权限决策审计的可枚举理由**：`permission_decision_logs.reason` 用 `ensureColumn` 的 `ADD COLUMN` 迁移（重建表在 `IF NOT EXISTS` 幂等重入时会撞 UNIQUE）；`permission-ladder` 所有出口经单一 `finish(state, reason, scope)` 记账，自动放行绝不记 `user_approved`，插件把内置 allow 降级为 deny 时必须记 `plugin_denied`。
- [2026-11-02] **Vitest 4 的 options 位置**：`test(name, fn, options)` 签名已被移除，options 必须是**第二个**参数（`it.each(...)(name, options, fn)`）。写在回调之后会让整个测试文件加载失败并报 `Signature "test(name, fn, { ... })" was deprecated ... removed in Vitest 4`，表现为「0 test / Failed Suites」。
- [2026-11-02] **全量并行会让重型用例耗时膨胀约 4 倍**：`ChatPage.session-switch.test.tsx` 的 SSE 回放用例单独跑 1.35s，全量并行负载下 5.2s，撞 5s 默认超时被误报成会话切换回归。判断「是否回归」前先单独复跑测耗时，再决定是改代码还是补显式 `timeout`。
- [2026-11-02] **本工作区禁止 `git stash`**：多个任务共享同一批未提交改动，`stash push/pop` 会折叠「已暂存/未暂存」分界（实测 `MM` → ` M`），使「只提交已暂存内容」的组成发生变化。需要对比基线时用 `git diff <ref> -- <file>` 或复制文件，不要用 stash。事后核验方法：`git stash list` 应为空 + 抽查关键文件内容 + `git diff --stat` 总量。
- [2026-11-02] **窗口事件订阅的正确写法**：订阅回调必须走 ref（`messagesRef.current`）且订阅 effect 的依赖**不含** `messages`——依赖 `messages` 会导致流式期间监听器被反复 remove/add，在拆装间隙**静默丢失事件**（探针实测 settle 后 2→3 次重装）。参照 `pages/team/conversation/team-conversation-view-host-interactions.ts`。chat 侧已修为 `hooks/use-chat-page-window-events.ts`；注意 `open-browser` 两侧语义不同（chat 用「最新预览地址」ref，team 显式传默认 URL），不可照搬。
- [2026-11-02] **异步 catch 必须做取消门控（已修）**：`.then` 判了 `cancelled` 而 `.catch` 没判，会导致组件卸载后仍写日志——生产上无诊断价值，测试上则落到已关闭的 worker 上。修复见 `use-composer-input-history.ts`（catch 内先判 `cancelled || revision`）与 `use-composer-queue-backend.ts`（`hydrate(isCancelled?)` 可选判定，向后兼容）。写回归测试时注意：`waitFor(() => expect(logs).toHaveLength(0))` 条件初始即成立会**立即通过**、没有回归价值，需先把 reject 链路 flush 完再断言。
- [2026-11-02] **Web 全量退出码可能是 1 而用例全过（根因已定位并已修复）**：`EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending`。机制：composer 水合 effect 对 `gatewayUrl` 发真实 `fetch`（`packages/web-client/src/gateway/http.ts` 还挂 20s abort 定时器），请求在组件卸载/worker 拆除后才 reject，而 `.catch` **无条件** `logger.warn` → 命中 vitest `onUserConsoleLog` 通道时 RPC 已关闭。**这不是测试配置问题，是产品代码缺陷**：异步 catch 必须做取消门控，否则卸载后仍写日志（`use-composer-input-history.ts` 的 `cancelled` 只挡 `.then` 未挡 `.catch`；`use-composer-queue-backend.ts` 的 `hydrate` catch 无取消门）。判读口径：退出码 1 而用例全过时，先看 `Errors` 段是否仅含该类 teardown 条目。**不要**用 vitest 全局 `disableConsoleIntercept` 掩盖（会削弱全部测试的 console 可观测性并可能掩盖真实失败）。
- [2026-11-02] **抽取时同名导出会撞 TS2300，且测试抓不到**：把 `stream.ts` 的私有 `buildErrorContent` 搬进新模块并在「兼容汇出层」一并转出，会与既有 `stream-error-handler.ts` 的同名导出冲突 → `TS2300 Duplicate identifier`。**vitest 全绿、只有 `tsc` 报**（运行时只有一份生效）。所以拆分阶段必须把 typecheck 与测试**同时**作为门禁，缺一即漏。修法是保留**拆分前**就存在的那份导出（对外面不变），移除新加的那份。
- [2026-11-02] **兼容汇出层（re-export index）需要防腐化测试**：`routes/stream-refactor-index.ts` 这类「模块汇总导出」极易腐化（条目指向已改名或不存在的符号，而 typecheck 不一定报）。有效做法：加一个测试 `import * as index` 后用 `it.each` 逐条断言运行时汇出存在（本次登记 54 个）；纯类型不登记、交由 typecheck 负责。
- [2026-11-02] **`ORCHESTRATOR_AGENT_IDS` 单源**：真源在 `routes/stream-system-prompts.ts`（中立叶子模块，被 `stream.ts` 与 `stream-prompt-assembly.ts` 共同 import）。注意 `session/atlas-guard.ts` 与 `session/sisyphus-junior-notepad.ts` 仍各有一份同名副本（仓库既有遗留）。同类「为避环而复制常量」应优先找既有中立模块承载，而不是复制或反向 import。

- [2026-09-25] **同一元素的内外层同时写 inline style 会互相覆盖（复查抓到）**：`BashTerminalCard` 的输出面板设了 `--fg-default` / 13px，但真正承载文本的 `ShellTextPane` 内部又写死 `muted` / `fontSize: 11` → 「终端观感」的文字颜色与字号被抵消。**改样式先确认「文本最终由哪个节点承载」**，把字号/颜色写在承载节点上（ANSI 片段仍各自覆盖颜色、stderr 仍走危险色）。
- [2026-09-25] **工具卡「内容优先」的两条 UI 口径**：① **read 的路径只显示一处**——折叠态在摘要（`已查看了 <路径>:起-止`），展开态只在预览 meta 行（可点击跳转 + 复制），摘要退成 `已查看了文件`（`naturalLanguageSummary` 的 `options.omitPath`，`InlineToolCall` 在预览可见时启用）；**不要为了"信息全"把同一路径铺两遍**，也**不要**把 meta 的点击预览动作合掉。② **提问类工具（question / askuserquestion）不渲染「参数」等分区标签**——问答对自带问题文本（`QuestionAnswerPreview`），参数区只是重复；摘要固定 `已向用户提问（N 题）`，不要再回退成 `已执行了 <英文工具名>`。同类口径：bash / diff / 目录类（`list` / `workspace_create_directory` / `workspace_review_revert`）也不渲染参数区（`HIDE_PARAMS_TOOLS`）。
- [2026-09-25] **read 预览 = 语法高亮 + 300 行上限**：`highlightCodeLines` / `detectLanguage` 已从 `UnifiedCodeDiff` 提升为 shared-ui 公共导出，`FileContentPreview` 与 diff 共用同一套 `hljs-*` 配色（CSS 选择器 `:is(.chat-markdown, .tool-call-block-diff, .file-content-pre)`）；展开态一次最多渲染 300 行（`MAX_RENDERED_FILE_LINES`），超出用「显示全部（N 行）」显式放开——千行文件不再整段铺进 DOM。
- [2026-09-24] **bash = 终端观感 / 查看类工具（read）= 路径 + 行范围 + 预览**：① bash 卡加回 `$` 提示符（`data-tool-card-bash-prompt`）、命令与输出**同一底色**、输出用 `--fg-default`（保留 ANSI 彩色）、运行中末尾跟**块光标**（`data-tool-card-terminal-live-cursor`）——要和 `tool_progress` 单元素实时通道合起来才是「实时终端」观感；② `naturalLanguageSummary('read')` 输出 `已查看了 <path>:<起>-<止>`（优先输出里的 `lineStart/lineEnd`，运行中退回输入的 `offset/limit`），`InlineToolCall` 对 read **不渲染参数区**（用户口径：界面上只要路径 + 预览；预览自带 `起–止 / 总行数 行` 徽标，三个字段来自网关 read 输出契约 `workspace-tools.ts` 的 `applyLineWindow`）。
- [2026-09-24] **工具卡「展开可视化」对齐参考实现 opencode（v2.0.16）的五条口径**：① **展开体不叠面板**——参考的 `tool-collapsible` 只给 `padding-inline-start: 12px`，没有背景 / 边框 / 圆角，表面由内部块承担；② **shell = 单终端块**（命令段 13px mono/440/行高 20 + 结果段 muted + 55% 分层底色 + hairline 分隔 + 右上角悬停显示的复制图标），不放 badge 汇总 / 行数 / mode 之类的 meta；③ **文件编辑 = 文件卡**（文件图标 + 目录弱化 + 文件名强调 + `+N/-M`）+ diff **直接可见**（`fileEdit` 类别默认展开，persist v8 迁移），diff 无列头、无逐行描边、靠行底色区分（`data-diff-row` 是测试钩子）；④ **bash / diff 类工具的入参区直接不渲染**、退出码徽标只在非 0 时显示；⑤ **diff 要「像 pierre」**：用已在依赖树里的 `lowlight`（highlight.js 的 hast 封装，不引 pierre）做整段高亮按行拆 token（`span.hljs-*`，unified 与 **split 两侧**都高亮；主题复用 `--hl-*`，CSS 选择器 `:is(.chat-markdown, .tool-call-block-diff)` 共用），hunk 折叠为「⋯ 第 N 行起 / ⋯ N 行未变更」（`parseUnifiedDiffRows` 保留原始 `@@` 头以便按 new 侧区间计算），diff 容器自带表面（0.5px 边框 + 72% `--bg-overlay`），超长 diff 用「600 行渲染上限 + 展开全部」轻量替代虚拟化。落点：`apps/web/src/components/chat/tool-call/{display,cards,css}`、`packages/shared-ui/src/tools/{tool-call-card-bash-terminal,UnifiedCodeDiff}`、`apps/web/harness/verify-tool-expansion.ts`（111 断言）。
- [2026-09-24] **单条 bash 的实时 stdout = 复用 `tool_progress` 的单元素 `subTools` 通道（已落地）**：`routes/single-tool-live-output.ts` 的 `buildSingleToolPartialOutputWriter` 把滚动输出写成 `tool_progress`（`index:0` / `status:'running'` / `partialOutput` / `totalCount:1`），前端 `applyStreamToolProgress` → `_batchProgress` → 终端卡渲染（与 batch 子行同源，**不新增协议事件**）。接入点：`stream.ts` 的 `executeToolCalls` 单条路径 + `stream-runtime.ts` 的 `resumeApprovedPermissionRequest`（批准恢复无 WS/SSE，走 `publishSessionRunEvent`）。节流在 `bash-tools.ts`（80ms + 尾包），网关不二次缓冲；结算后 `_batchProgress` 消失、自动回到最终 output。

- [2026-09-24] **管理面（技能 / MCP / 插件）重构的三条硬约束**：① 数据流收敛为单一 hook（`apps/web/src/hooks/skills/use-installed-skills.ts` 与既有 `use-mcp-servers.ts`），`/skills` 与设置内面板共用，禁止再复制「加载 / 乐观更新 / 回滚 / 重载」逻辑；② shared-ui 组件**先保 props 兼容再谈视觉重写**（`InstalledSkillsManager` / `MCPServerList` / `MCPServerConfig` 既有消费者零改动，`chat-right-panel` 的只读状态列表行为不变）；③ 「配置 + 状态」双卡片一律合并为单列表（`McpServerManager`：行 = 配置 + 状态 + 操作，编辑/新增按需展开），插件 Tool 参数不再逐项 chip 平铺而是一行文本，插件元数据集中在 `plugin-registry.tsx` 数据驱动。
- [2026-09-24] **cron 持久化 = 可选 persistence 钩子 + 启动装载 + 中断标记**：`CronScheduler` 通过第 5 个可选构造参数注入 `CronSchedulerPersistence`（`upsertJob` / `deleteJob` / `recordExecution`），**不把 DB 依赖写进调度器**（既有超时/重入/历史裁剪单测零改动）；任务定义与执行历史分表（`cron_jobs` / `cron_job_executions`，历史按任务保留 200 条），fireJob 在开始与结束各 upsert 一次（running → completed/failed），重启时 `restoreCronJobsFromStore` 先标记残留 running 为中断再装载。**自助管理工具要拿调度器单例时用动态导入**——静态导入 `cron/router` 会把 `agent-handler → routes/stream-runtime` 拉进 `tool-definitions` 模块图，而 stream-runtime 反向引用工具定义，形成环。
- [2026-09-24] **自助管理工具复用既有 HTTP 逻辑时的抽取边界**：优先抽取「纯落库 / 校验层」到共享模块（如 `skill/skill-installed-store.ts` 之于 `routes/skills.ts`），网络拉取与多路聚合逻辑留在路由并**导出工厂**（如 `createRegistryClient`）供工具复用；**禁止整段搬迁**大文件路由（2417 行 skills.ts 只动了落库语义，路由回归 12 例零变化）。工具侧 v1 对无法安全复用的来源（github: / claude-marketplace:）显式拒绝并引导设置页，好过复制一份实现。
- [2026-09-24] **「AI 自助管理」类工具的统一范式（MCP 已落地，四域将复用）**：① 工具名常量独立为零依赖模块（策略层可引用，不引入 DB/连接池/zod 重依赖）；② 管理模块只写当前会话 owner 的配置、复用既有校验 schema、读-改-写同步完成后再 await 探活/刷新；③ agent-core 新增权限类别（默认 ask），**只读动作经派生器返回 null 免审批**，永久允许按动作隔离（`always: ['<action>:.*']`）；④ `TOOL_WHITELIST` + `MODEL_VISIBLE_GATEWAY_TOOLS` 登记（guard 测试强制分类）；⑤ 会话可见性隐藏 + 执行层守卫**双重防线**（team 后台会被权限层自动免审批，仅靠权限类别挡不住）；⑥ 敏感字段双向脱敏（回显侧白名单 + 错误文本折叠 URL query + 内置条目不落 runtime 注入的 header）。

- [2026-09-23] **子代理数量限制 = 用户级可调（`subagent_limits`），判定每次派发读库**：同时运行 / 任务树累计 / 嵌套深度三项由 `services/agent-gateway/src/task/subagent-limits.ts` 统一读取与判定（默认 4 / 24 / 1，护栏 16 / 200 / 8，越界收敛到边界），设置页「连接 → 子代理」经 `PUT /settings/providers` 的 `subagentLimits` 字段写入 ⇒ **保存即生效、无需重启**（不要在启动期缓存）；历史键 `subagent_depth` 仅作深度回落来源；嵌套深度只由 `checkSubagentDepthAllowed` 一处判定（与它叠加的链深 4 校验已删除）；前端护栏常量在 `apps/web/src/pages/settings/shared/settings-page-helpers.ts`，与网关 `provider/provider-config.ts` 的 `SUBAGENT_LIMITS_GUARDRAILS` **必须成对维护**（改一处先 grep 另一处）。

- [2026-09-23] **后台任务有「三个入口」，但只有一套动作语义**：`BackgroundTaskPanel`（完整面板）/ `BackgroundTaskQuickChip`（composer footer 常驻胶囊，仅活跃时）/ `SubAgentRunList`（左侧浮动栏，含可选 `shellItems` 第二组）三者都消费 `useBackgroundTaskPanel` 的同一份行模型，破坏性操作统一走 `background-task-confirm-dialog.tsx`，并统一复用 `handleStopChildSession` / `killTerminal` / 预览终端 / `openChildSessionInspector`。**新增入口时必须复用这三个共用件**，禁止再实现一套停止/终止语义；计数一律由**活跃行**（running + pending）派生（`summary` 只用于「全部停止」的目标数量）。

- [2026-09-23] **后台任务面板（classic + fusion 双入口）的组件契约与数据口径**：`BackgroundTaskPanel`（`apps/web/src/pages/chat-page/panels/background-task-panel.tsx`）是纯展示组件——**不发请求、不自带滚动容器**（宿主提供唯一滚动条），数据由 `useBackgroundTaskPanel` 归一 `sessionTasks`（`recovery.tasks` + 3s `getStatus` 轮询 + `task_update` 事件）与 `useSessionTerminals`（run events 实时 + 5s/20s 兜底对账 + `lastSyncedAtMs`）；行模型 `BackgroundTaskRow` 的 `key` = subagent `task_id` / shell `terminalId`；**终态行不渲染破坏性操作**（停止只对 running/pending 子代理，终止只对 running 命令），避免 `skipped`/`alreadyClosed` 噪声。
- [2026-09-23] **回退 / 重试的文件变更处理 = 必选交互（三端同一口径）**：检测到变更就必须让用户选择（保留 / 恢复 / 打开面板 / 取消）；**「读取失败」不得当成「没有变更」**——任一信号读取失败（`detectionIncomplete`）且无证据时**同样弹窗**（展示「无法确认该范围是否存在变更」、隐藏恢复并给出原因），只有「检测完整且零变更」才允许静默继续。检测 SSOT = `apps/web/src/components/chat/snapshot/affected-changes.ts`（三信号：消息 trace 的 `modifiedFilesSummary` / `snapshot_trees` / 按 request 的 `session_file_diffs` 投影；合并优先级 diff > trace > snapshot；收集为 **inclusive** 于源消息）；移动端在 `apps/mobile/src/chat/rollback-file-choice.ts` 镜像同一判定（依赖 `MobileChatMessage.clientRequestIds/createdAtMs`）。回退成功必须有可见反馈（Web `toast(msg, type, duration?, { action })`；移动端 `RollbackNotice`）。Team 的「变更快照」面复用 `components/chat/snapshot/SnapshotTimelinePanel`，不得跨引 `pages/chat-page/**`。
- [2026-09-23] **对话模式提示词共享片段是 SSOT，禁止在各模式内复制粘贴**：`services/agent-gateway/src/routes/stream-system-prompts.ts` 导出四个共享常量——`DIALOGUE_MODE_INSTRUCTION_PRIORITY_SYSTEM_PROMPT`（三模式通用：项目约定 > 模式纪律 > 通用最佳实践；其他注入提示如子代理说明 / 工具章节冲突时先说明再按优先级执行）、`EXECUTABLE_MODE_COMMON_DISCIPLINE_SYSTEM_PROMPT`（coding + programmer：先读后写 / 事实驱动附证据 / 最小变更 / 验证闭环 / 测试诚信）、`MODE_REFERRAL_SYSTEM_PROMPT`（coding + programmer 模式回流：歧义先问清、方向性分歧建议切回澄清、方案失效先停并给回退范围）、`AGENTDOCS_PLAN_HANDOFF_SYSTEM_PROMPT`（coding + programmer 承接澄清方案先落盘 / 登记 index / 勾选 T-XX / 归档 done）。契约测试 `dialogue-mode-prompts.test.ts` 直接引用共享常量做断言，防复制粘贴漂移；澄清模式保持只读，不继承可执行模式纪律。
- [2026-09-23] **对话模式提示词 P1 收口**：clarify 单轮提问上限 5 题（frontier 超限按「阻塞范围 → 依赖深度」排序分批并说明剩余项；部分作答留 frontier 重问、明确跳过按推荐项暂定、"都行"采纳推荐项结算、答案与代码事实冲突时先确认再结算）；coding 改动粒度按编辑语义（约 80 行以上分阶段落地）；programmer 的 LSP 工具路由与重命名序列以 `LSP_TOOL_GUIDANCE_SYSTEM_PROMPT` 为单一来源（模式提示只引用章节，不重复）。契约测试含旧措辞负向断言。
- [2026-09-23] **对话模式提示词 P2 收口**：模式提示词拆到 `services/agent-gateway/src/routes/dialogue-mode-prompts/`（shared/clarify/coding/programmer/index），`stream-system-prompts.ts` 仅 re-export 保持公共面；**不采用 `.md` 资源文件**（tsc 不搬运非 TS 资源，构建期搬运成本高于收益）。契约测试新增长度预算（clarify ≤4000 / coding ≤1800 / programmer ≤2200 / 共享合计 ≤1000，调高需评审说明）与 Web 文案同步锚点（网关侧测试期读取 `apps/web/src/pages/chat-page/mode/dialogue-mode.ts`，生产零依赖）。
- [2026-09-23] **不采纳「`dialogueMode` 缺省兜底」**：`resolveStreamInteractionModes` 保持「请求 > metadata，双缺省则未指定」——既有契约测试明确锁定该语义（`stream-interaction-modes.test.ts`「metadata 与请求都未指定时保持未指定」），渠道 / API / legacy 会话依赖它（不注入模式纪律、不做工具面收敛）；若未来需要兜底，应在**会话创建边界**写入 metadata（SSOT），而不是在提示词边界默认。
- [2026-09-22] **自动唤醒必须有预算上限，且只统计「真正发生的唤醒」**：单通道交付的唤醒是**事件驱动**的（子代理结算 → 投递通知 → 唤醒父会话），若被唤醒的父会话又委派新的后台子代理，其完成会再次唤醒它 → **无界自激**。落点 `services/agent-gateway/src/task/task-wake-budget.ts`（上限 10，与旧机制同值）：由 `deliverTaskCompletion` 在**决策为「要唤醒」之后**才消费预算（`resume:false` / 父会话在飞 / 父会话 paused 均不计入），耗尽时**仍然投递通知**（已落库 ⇒ 用户下次自然发言模型依然看得到，**不丢信息**），只返回 `wake:'skipped'` + `deferReason:'budget-exhausted'`；计数只在**非网关内部请求**时重置（复用 `isGatewayInternalRequestKey`——否则唤醒自身会把计数清零，上限永远触发不了）。进程内存储，重启即清零（可接受：重启后首次唤醒总是允许的）。
- [2026-09-22] **包管理器全量由 pnpm 切到 bun（bun@1.4.2）**：`bun.lock` 为唯一事实来源（`pnpm-lock.yaml` / `pnpm-workspace.yaml` 已删，workspace 用根 `package.json` 的 `workspaces` 字段）。`pnpm.onlyBuiltDependencies` → 顶层 `trustedDependencies`、`pnpm.patchedDependencies` → 顶层 `patchedDependencies`（playwright-core 补丁实测生效）；`peerDependencyRules` / `allowedDeprecatedVersions` / `.npmrc auto-install-peers` 无等价物已删。CI（7 个 workflow）、两个 Dockerfile、桌面脚本、活跃文档同步切换；**测试运行器仍是 Vitest**（23 包、692 处 `vi.*`），bun 只替代「装包」这一层。网关/客户端里「识别第三方项目包管理器」的探测列表（lsp root markers、repo-overview、bash-arity、ERR_PNPM 提示、workspace 根标记）**保留 pnpm 项并新增 bun 项**——产品需同时支持两种仓库。方案与实测数据见 `workflow/done/260922-pnpm全量迁移bun.md`。
- [2026-09-21] **批量工具权限暂停语义 = 只读兄弟放行 + 整批收集 + 批末统一 pause**：`isPermissionSafeSiblingTool` 白名单（read/list/glob/grep/webfetch/websearch/look_at/lsp）内的只读工具在待批期间继续执行；其余兄弟被扣住并入 pending payload 的 `blockedToolCalls`；批准后按 `tool_use` 顺序整批恢复，且仅当无残留 pending 才续轮。理由：上游 `tool_result` 顺序 + 整批 barrier 保证 prompt cache 前缀稳定，同时不丢只读兄弟。落点：`services/agent-gateway`（`routes/stream.ts` / `routes/stream-runtime.ts` / `tools/tool-sandbox.ts` / `permission/permission-contract.ts`）。**不照抄 opencode 的阻塞 await**——其 run 与请求解耦（durable drain），OpenAWork 的 run 绑在 SSE 请求上。
- [2026-09-15] `@` 文件提及的**索引与检索放在网关**：BFS 递归扁平索引（无层数限制）+ 进程内缓存（15s TTL / 16 根上限 / 写路径失效），检索排序（目录逐级 / 相关性）也在服务端，前端只渲染命中小结果集、不做全量加载与本地匹配；全量清单端点因零生产消费者被删除。理由：本仓约 1.28 万文件，全量扁平清单 301KB，单次查询命中仅 68B–1.3KB。
- [2026-09-15] 工作区忽略规则必须**按工作区根隔离**（`getWorkspaceIgnoreManager(root)` 的 per-root 实例），不能依赖 `defaultIgnoreManager`：它把 `projectRoot` 存为进程全局单值，多根并发时后服务的根会顶掉先前根的规则，锚定 `.gitignore` 项静默失效（实测泄漏 1007 条 → 修复后 0）。同一缺陷也存在于 `/workspace/tree` 等既有消费方。
- [2026-09-15] 澄清模式"设计已完成"由两个机器门控判定（grill 确认节点 `confirmedAt` 首次落库 / `ExitPlanMode` 批准），另有手动逃生口（顶栏「确认转换」按钮 → `POST /sessions/:id/clarify/confirm`）；三条来源都走 `switchSessionDialogueModeToCoding()` 在响应前同步把 `sessions.metadata_json.dialogueMode` 切到 `coding` 并写审计字段 `dialogueModeSwitch`（reason 区分来源）；前端只同步展示（回复响应字段 + window 事件），元数据为 SSOT。
- [2026-09-15] 同一份会话元数据的多处修改必须**合流为一次读-改-写**（`switchSessionDialogueModeToCoding` 的 `metadataPatch` 参数就是为此存在）：`questions.ts` / `session-dialogue-mode.ts` 里各自独立读改写会互相覆盖字段（先写的审计字段会被后写的 `clarificationState` 快照抹掉）。
- [2026-09-15] 澄清模式方案文档统一按内置 skill `agentdocs-orchestrator` 规范产出：目标路径 `.agentdocs/workflow/YYMMDD-<中文任务名>.md`，必备章节含复杂度评估（Direct / Lightweight / Full orchestration）与 `T-XX` 原子任务（含验证项）；澄清轮只读，落盘与 `index.md` 登记由切换到编程模式后的第一步执行。
- [2026-09-15] 终端 PTY 化选定 **Bun 原生 `Terminal` API**（`Bun.spawn` 的 `terminal` 选项，需 Bun ≥ 1.3.5，仅 POSIX）：已实测 runtime 与 `bun build --compile` 产物均满足 `isatty=yes` 且 `resize` 生效 → 不引入 node-pty / bun-pty；Windows 与 Node（dev/CLI）运行路径显式降级管道，能力探测切换。
- [2026-09-15] 终端输出通道 SSOT（契约见 `runtime/260915-终端-vscode-能力对齐/contract.md`）：后端事件 `terminal_output` 携带 `seq`（= 该终端累计字节数，从 1 起单调）与**增量** `data`，另保留 `outputTail`/`outputBytesTotal` 必填。`seq?`/`data?` 是**可选加法扩展**，因此 `use-session-terminals`、`run-background-bash-tools`、`packages/web-client` 全部零改动——跨前后端改造优先用「可选字段加法扩展」代替破坏性改字段。
- [2026-09-15] 单终端 SSE 流必须**先订阅、再发 snapshot**：D3 增量语义下，snapshot 与订阅之间丢失的 `terminal_output` 无法自愈（旧的累积 tail + 字节 diff 会自愈）。正确做法是订阅回调在 snapshot 上线前把事件缓冲、上线后按**原始顺序** flush；去重交给前端 `seq <= lastSeq`，后端不重排不去重。
- [2026-09-15] `apps/web` 终端交互层拆分基线（单文件均 < 500 行，纯逻辑全部可单测）：`use-terminal-session.ts`（编排/SSE/尺寸）+ `terminal-input-queue.ts`（16ms 合并 + 单飞保序 + 失败重排回队首）+ `terminal-key-handlers.ts`（纯判定矩阵，Ctrl+C/D/Z 必须放行）+ `terminal-stream-replay.ts`（seq 去重 + 旧后端 tail-diff 兼容）+ `terminal-xterm-options.ts`（插件装配 + webgl 失败回退 DOM）。
- [2026-09-16] **VS Code 式终端面板的分层**：第 1 行 = 面板级页签（`终端`/`端口`）+ 面板操作；**tab 条属于每个 pane（组）而不是全局**（VS Code 的真实模型），因此分屏接入时把原「全局 tab 条」下沉进 pane，直接复用既有 tab 组件。分屏布局是**二元 split 树**：叶子是「组」`{ terminalIds[], activeTerminalId }`（不是单个终端——否则要发明 tab↔pane 映射，制造第二套真相），`split` 节点 `{ direction:'row'|'column', children:[A,B], ratio∈[0.1,0.9] }`。**三套真相收敛**：`terminals` 是唯一「存在性」真相 / `TerminalLayout` 是纯排布描述（只引用 `terminalId`，永不决定终端是否存在）/ tab 条是**派生值**（不在树里的终端 → tab，在树里的 → pane）。
- [2026-09-16] 分屏布局持久化的**两条铁律**：① 归一化只在**渲染路径**发生，且**上游集合不可信时必须传 `null`**——`normalizeLayout(layout, liveIds: ReadonlySet<string> | null, …)` 把「还不知道有哪些终端」编码成 `null`（原样返回），从**类型层**堵住「切会话瞬间的空集合 → 判定终端都没了 → 清空布局 → 一旦落盘就每次切会话永久销毁用户布局」；② **持久化只有「用户主动操作」一条路径**，严禁任何 effect 在归一化后自动落盘。
- [2026-09-16] **split 的种子陷阱**：新建终端的 `POST` 返回后，该 id 在上游终端 store 里**往往还没同步**；此时用上游集合归一会把它当死终端立即摘除 → **刚拆出来的 pane 下一次渲染就消失**。修法：拆分时把新终端 id 作为 `seedTerminalId` 传给纯函数层，并在 hook 侧把 seed 视为存活。
- [2026-09-16] **每 pane 一条 SSE，不因失焦而 unmount**（unmount 会丢 scrollback 并触发 `term.reset()`，只靠 ring buffer 回放会花屏）；pane 上限 4（硬顶 6），抽屉收起时整体卸载构成天然上界。拖拽/缩放期间只更新瞬态比例，**`pointerup`/`drop` 才落盘**，且不得重建 xterm 实例或 SSE 流。
- [2026-09-16] **「真端口转发」在 Web 面不可实现 VS Code 同款**：浏览器无法打开本地 TCP 端口；唯一真形式（Tauri 壳内 TCP 监听 + WS 隧道）是纯桌面特性，而同机拓扑下直接打开 `localhost:PORT` **就是完整功能**。路径前缀式代理与主应用**同源** → 被代理应用的 XSS 可读 `localStorage` 主会话令牌（HttpOnly/Path 隔离只保护 pf cookie，保护不了 localStorage）；且 `forwardId` 生成时机与 dev server 的 `base`/HMR WS 前缀天然冲突。安全评审结论：**4 blocker / 9 should-fix，不通过**；若重启必须先在产品层选定「独立 origin」或 `CSP sandbox`。
- [2026-09-16] Fastify 的 **`onRequest` 钩子对 WebSocket `Upgrade` 请求同样执行**（`@fastify/websocket` 的 `onUpgrade` 会把 Upgrade 请求送进 `fastify.routing()`，源码注释明写「so that it will invoke hooks」），生产先例：`services/agent-gateway/src/lsp/router.ts:157` 写作 `{ websocket: true, onRequest: [requireAuth] }`。因此 WS 鉴权**应放 `onRequest`**（未认证直接 401、不发 101），**不要**照抄 `browser-live.ts` 的「先完成 101 再发 UNAUTHORIZED」handler 内校验（那有「未认证也能完成握手」的窗口）。
- [2026-09-16] **委派子代理的执行纪律**（本轮两个代理被 30 分钟空闲超时强杀）：必须在任务里强制「每条 `bash` 加 `timeout` 前缀」「禁止 `bun run dev`/`vite`/无 `run` 的 `vitest` 等常驻命令」「禁止跑全量套件（由协调者统一复跑）」「单命令 >6 分钟无输出即放弃并上报」。清理进程时**禁用 `pkill -f "vitest run"` 这类会匹配到自身命令行的模式**（会自杀并让工具等到超时），改用精确 PID。
- [2026-09-16] **可调尺寸面板的高度策略**（Fusion 终端抽屉）：① 边界由**视口派生的纯函数**给出（默认 ≈35% 视口、上限 ≈72% 视口并留 ≥28% 给主区、绝对封顶 900），不要写死 px——同一个默认值不可能在 768 与 1440 上都合理；② 用 `xxxCustomized: boolean` 区分「用户拖过」与「没拖过」：**没拖过就按当前视口给默认高**（老数据视为未自定义，可自动享受新默认），拖过则尊重持久化值；③ **resize 时只在渲染期钳制，不写 store**（否则 resize 会持续落盘）；④ 分屏等「结构性变化需要更大高度」时做**派生抬升且不落盘**，取消后自动恢复用户原高度；⑤ **改动钳制域时必须同步放宽持久化域**，否则拖拽写入会被旧 setter 打回（本轮 360 就是这个问题）。
- [2026-08-30] 上下文挡位使用独立 `contextWindowOverride`，有效窗口取模型能力、用户覆盖、运行时发现值与环境覆盖的最小值；保留原始模型能力，避免设置值超过供应商上限。
- [2026-08-30] 压缩后目标值作为近期上下文保留预算与工具输出截断目标，不承诺摘要严格精确 Token 数；真实分段价格留待独立价格阶梯字段实现。
- [2026-08-16] Team 路由 fallback 采用三态安全策略：明确只读才 `light`，明确修改/执行才 `orchestrate`，不确定则 `clarify`；避免故障时把未知请求误放入轻量路径。
- [2026-08-16] 路由超时必须通过 AbortSignal 贯穿 `routeByLlm → requestWorkflowLlmCompletion`，仅停止等待不能停止底层 provider 请求。
- [2026-08-16] Team reception 对只读了解/解释/检索采用 `light` 直接回答路径；仅检测到明确修改、执行或高风险意图时创建 PM1 handoff，避免简单问题展开完整层级。
- [2026-08-15] agent-gateway 的 LLM upstream 统一使用 `@openAwork/opencode-llm` 的 Effect `LLMClient`/`RequestExecutor`；禁止重新引入 AI SDK 兼容层。
- [2026-08-15] native Stream/Effect 的执行终止点允许保留 Fastify/SSE/WS 的 `async` 与单一 `Effect.runPromise`；只有 upstream 业务契约必须保持 lazy Effect，不能为“全 Generator”形式改写 700 行路由编排。
- [2026-08-15] Responses reasoning replay 必须同时携带 output item `itemId` 与 encrypted content；仅保存 encrypted content 会使 `lowerReasoning` 丢弃整个 reasoning item。
- [2026-08-15] 入口通过单一 Effect `ManagedRuntime` + `ConfigService`/`LoggerService`/`Metric` 接入 Fastify；`/metrics` 使用 Prometheus exposition，关闭时释放 runtime。
- [2026-08-15] native OpenAI/Anthropic provider 的 `baseURL` 必须是完整 API 前缀；本代理应传至 `/v1`，而 gateway 的 OpenAI 模型路由会在根地址场景规范化补齐 `/v1`。
- [2026-08-14] 采用 Claude Code 的工具提示词模式：每个工具独立 prompt.ts 文件，通过系统提示词构建器动态组装
- [2026-08-14] 使用 SYSTEM_PROMPT_DYNAMIC_BOUNDARY 分隔静态和动态内容，静态部分可被 LLM 缓存
- [2026-08-14] 实施分层架构：agent-core（数据层）+ agent-gateway（业务层）
- [2026-09-16] **浏览器预览的调试引擎唯一采用 Playwright + CDP live view**（screencast **仅 Chromium**；console/network/DOM/a11y/computed styles/拾取/设备模拟全来自它），按**运行时能力协商**（网关与浏览器同机时才有意义）；iframe / Tauri 原生 webview 仅作**展示降级**。**否决 dev-server 同源反代**：解决不了跨域、需重写 HMR WS/绝对路径/`base`/CSP/`X-Frame-Options`、并把任意本地端口暴露成 SSRF 面。传输用 **WS + 单帧信用 ack（4s 看门狗兜底）**，SSE 仅只读低频降级。**否决把 chromium 打进安装包**（体积 140–180MB × 6 CI 矩阵；macOS 嵌套 app 需签名+公证+JIT 授权；Linux 打包**不解决** libnss3 等系统库；与 pinned playwright 版本强耦合）。
- [2026-09-16] **预览浏览器必须单实例互斥**：`BuiltInBrowser` 内部持有网关实时会话（一条 WS），全应用同一时刻只能挂载一个实例。用 `uiState.browserPreviewSurface: 'editor' | 'dock'` 标记所有权——停靠面板挂载即置 `'dock'`、卸载归还 `'editor'`，`EditorBrowserWorkspace` 据 `!browserHostedByDock` **拒绝挂载第二份**。两实例共存会各自建会话，**争抢同一 per-user 会话的 controller 选举与 ack 额度** → 画面抽搐/卡顿。
- [2026-09-16] **浏览器获取顺序**：受管目录（`PLAYWRIGHT_BROWSERS_PATH`，**外部值优先**，否则 `<数据根>/browsers`，由桌面 `lib.rs` 注入）→ 系统 Chrome → 系统 Edge → **in-app 引导安装**（调用 **Playwright 官方安装器**，不自造 CDN 下载/解压——Node/Bun 均无 zip 容器 API、`unzip` 仅 POSIX）。CLI 解析不到时诚实报 `unavailable` + 手动命令（打包成单二进制 sidecar 时预期如此）。
- [2026-09-16] **`playwright` 必须精确锁版本**（`packages/browser-automation` = `1.58.2`，对应 chromium revision **1208**）：`^` 区间一旦被 `bun update` 推到 1.62（revision 1234），本机已装的 1208 会**静默失效**、可用性翻成 outdated。另：**`bun install` 不会安装浏览器**——根 `package.json` 的 `trustedDependencies` 不含 `playwright`。
- [2026-09-16] 会话权限阶梯以 `permissionMode: 'ask'|'auto-edit'|'yolo'` 为**规范键**，布尔 `yoloMode` 降级为**派生投影**（`yoloMode === (permissionMode === 'yolo')`），使 legacy 读方 / 写方零改动；写入侧 canonicalizer 必须 patch-aware 并采用 5 级优先级（patch 规范键 > patch 布尔 > 合并后规范键 > 合并后布尔 > 保持缺席），否则 legacy 客户端 PATCH 布尔会被丢弃、session 卡在 `yolo`，形成向更不安全方向的**单向棘轮**。
- [2026-09-16] 权限阶梯的 **deny-first 不变量**：`auto-edit` / `yolo` 的免审批快捷分支只能在**通配符 allow/deny 与作用域级 allow/deny 之后**执行，故这两档仅跳过 `ask`、永不放行被显式 `deny` 的调用；唯一执行点是 `ensurePermissionForTool`（`services/agent-gateway/src/tools/tool-sandbox.ts`），category 计算须上提以便中间档测试解析后的类别。
- [2026-09-22] 权限阶梯新增 **deny-only 后置裁决层**（`permission.evaluate` hook，对齐 opencode v2.0.13）：`ensurePermissionForTool` 在**全部内置裁决之后**派发该 hook（工具级 / 作用域级规则 → 档位快捷分支 yolo / auto-edit / 后台 team / reception → 渠道策略 → workspace 永久规则 → saved approvals → **hook**）。插件**只能**把结论降级为 `deny`（设 `effect='deny'`，其它取值一律忽略），永远无法授权，故 **deny-first 不变量不变**：显式 `deny` 仍先于一切快捷分支早退，hook 只在「本会放行 / 免审批」与「本会进入 `ask`」两条出口生效。**`ask` 路径必须先过 hook 再落 pending**——否则被插件拒绝的调用会在 `permission_requests` 里留下无人应答的 pending 记录。插件抛错只 warn（`dispatchHook` 既有语义），零插件注册时行为与改动前完全一致。注意 hook 是 async 的：`ensurePermissionForTool` 已改为返回 `Promise`，新增放行分支必须走 `gatePermissionDecision` 而不是直接 `return`。
- [2026-09-23] **子代理委派权限默认收紧为 `ask`**（`task_run` 类别，`packages/agent-core/src/permission/permission-categories.ts`）：默认 chat 会话委派子代理（`task` / `call_omo_agent`）**需要用户批准**（产生 pending、子代理不启动）；`auto-edit` 只覆盖 edit/write，委派仍需批准；免审批仅限 **`yolo` 档位、team 后台成员、cron 无人会话的委派**（`isUnattendedSessionDelegationAutoApproved`，只放行 `task_run`；`source` 只由服务端写入且不在 metadata PATCH 白名单，客户端无法伪造）与**渠道会话已启用工具**（既有 `channel-policy` 豁免，复查确认已覆盖委派）。用户批准（once/session/permanent）后同会话重试命中 saved approval 直接放行。旧契约「默认免审批」（`verify-task-tool-no-permission.ts`）已被 `verify-task-tool-permission-gate.ts`（`test:task-permission`，6 场景）取代——这是对参考库的**有意偏离**（参考库 agent permissions 默认全 allow）。子代理**内部工具**的档位继承（yolo 全放行 / auto-edit 放行 edit+write / 默认 ask）保持不变。
- [2026-09-22] **不采纳上游「子会话共享父会话 prompt cache 亲和」**（opencode v2.0.13 的 `promptCacheKey = parentID ?? fork?.sessionID ?? id`）：本仓子会话的 system prompt 是**子代理自身**的 prompt（`tool-sandbox.ts` 的 `delegatedSystemPrompt: resolvedAgent.systemPrompt`），工具集与消息历史也不继承父会话，**与父会话不共享可缓存前缀**——共享键只会把「不同前缀」的请求放进同一缓存分片、与父会话争用，与本仓刻意使用 per-session 键的理由相悖（见 `v2-runtime/upstream/provider-options.ts` 的 `prompt_cache_key` 注释，已加防回归说明）。若将来子会话改为「继承父会话前缀」的形态，再重新评估。同一原则的正面用法：`sessionId` 缺失的辅助调用应补**自己归属会话**的键（2026-09-22 已补齐 workflow / look_at / 记忆抽取 / GUI 四处），而不是借父会话的键。

- [2026-09-21] **不做「提供商文件引用（Files API / file_id）」通路**：上游多为第三方中转/自建，不保证实现 Files API；且该通路会把用户图片**持久化到第三方服务端**（OpenAI 默认长期保留、Anthropic 对整个 workspace 可见），与「内联 base64、请求即走」是本质不同的数据姿态。已对照 `temp/opencode`（github-v1.2.25-2014）验证：其原生协议层**零上传、零 file_id、100% 内联 base64**，且**刻意不支持公网 URL 图片**（`validateMedia` 只收 base64；session 入口 switch 只处理 `data:`/`file:`）——无 URL 抓取即无 SSRF 面。
- [2026-09-21] **opencode 媒体上行基线（可对齐目标）**：图片=data URL 内联 + 服务端缩放(5MiB/2000×2000)；文本文件=经 `read` 工具**内联正文**(2000 行/50KB/单行 2000 字符)，不是只发路径；PDF=**不抽文本**、整份 base64 交给原生支持 `pdf` 模态的模型，不支持则降级为「让模型转告用户」的文本；docx/xlsx/pptx=**明确拒绝**(binary)；能力位 `modalities.input` 含 `image`/`pdf`，自定义/openai-compatible provider **默认 image/pdf=false、text=true**。**差距在非图片文件（文本内联 / PDF 直传 / 二进制明确拒绝），不在图片引用。**

- [2026-09-21] **GUI Agent 集成：控制层保留自研 Tauri loopback 桥 + 系统命令，不采用 UI-TARS 的 nut.js 原生插件**（方案结论，待 Gate 0 批准）。理由：UI-TARS 走 `@computer-use/nut-js` → `libnut` 原生 N-API 进程内直调（macOS CGEvent / Windows SendInput / Linux XTest），OpenAWork 现有 Tauri 桥 + 系统命令（`osascript` / PowerShell / `xdotool`）在 Linux 覆盖、零第三方依赖、安全边界与可审计性上更优；且其官方桌面产物不含 Linux。落点：`apps/desktop/src-tauri/src/desktop_control_*.rs`。参考实现 `temp/UI-TARS-desktop/`（`.gitignore` 忽略）。
- [2026-09-21] **GUI Agent 移植基线取 UI-TARS 旧代 `packages/ui-tars/sdk`，不取新代 `multimodal/gui-agent/*`**（方案结论，待 Gate 0 批准）。理由：旧代自包含（依赖仅 `openai`/`jimp`/`async-retry` + 同仓 shared/action-parser），`while(true)` 循环可整体嵌入 OpenAWork 工具执行层；新代建在 `@tarko/agent` 框架上（事件流/会话/ToolCallEngine），会与 OpenAWork 自有状态机 + 网关 + SSE 体系形成双真相。仅单独抄录新代的**动作别名归一化表**（`multimodal/gui-agent/shared/src/utils/actions.ts:46-137`）。
- [2026-09-21] **GUI Agent 借鉴范围 = 动作协议 + 坐标归一化 + 视觉闭环循环三件套**（方案结论，待 Gate 0 批准）。核心可移植资产：① `action-parser`（通用 `^(\w+)\((.*)\)$` 语法解析，**无动作枚举**，词表由 prompt/operator 决定）；② 坐标数学 `0–1000 → 0–1 → 像素中心`（`DEFAULT_FACTOR=1000`、`IMAGE_FACTOR=28`、`MAX_IMAGE_LENGTH=5`、`MAX_LOOP_COUNT=100`）；③ `GUIAgent` 主循环（**移植时必须去除 `globalThis` 单例**，否则并发多任务互相覆盖）。核心障碍：模型层 `supportsVision` ≠ grounding 能力，需新增 `supportsGuiGrounding` 能力位。方案文档已归档至 `.agentdocs/workflow/done/260921-GUI-Agent集成方案.md`。
- [2026-09-21] **`computer_use` 是已占用的工具名，且已定「保客户端名、改协议层」**：`packages/opencode-llm/src/protocols/openai-responses.ts:618` 已把 OpenAI hosted `computer_call` 暴露为工具名 `computer_use`（`providerExecuted: true`，测试 `__tests__/openai-responses-hosted-tools.test.ts` 锁定）。**Gate 0 决策 6（2026-09-21）：本仓客户端工具保留 `computer_use`，把协议层 hosted 暴露名改为 `computer_use_preview`**（与 OpenAI wire 工具名一致，新任务 T-22）——避免同名两义污染工具目录、权限映射与 `providerExecuted` 结果路由。同理 **`press` 在 `desktop_automation` 已表示键盘按键**，OS 级鼠标按下/抬起应命名 `mouse_down` / `mouse_up`——新增动作前先查这两个工具的动作表（`desktop-control.ts` 的 `clickAction: down/up` 已覆盖鼠标按下/抬起，不必重复造 `press`/`release`）。
- [2026-09-22] **`tool-input-repair` 曾对 12+ 个工具静默失效**（已修）：`readWrapperInner` 不拆 `ZodEffects`（`refine`/`superRefine`/`transform`），且 `repairUnion` 见某成员 `rootKind` 与输入同为 object 就提前返回、从不递归进 discriminated union 成员。后果：`workspace-tools` / `web-tools` / `look-at` / `desktop_control` 等所有**顶层挂 refine** 的工具，其「字符串化 JSON、数字/布尔字符串」修复能力全部失效且无任何报错。修法：① `ZodEffects` 拆包注意 **zod v3 用 `_def.schema`、v4 才叫 `innerType`**（只读 `innerType` 会拿到 undefined，修复静默不生效）；② discriminated union 按判别键 `_def.discriminator` + 成员 `shape[key].value` 锁定唯一成员后再递归。**判据**：给 schema 加一个 `ZodEffects` 包装就会让整条修复链断掉，新增顶层 `refine` 的工具须回归 `tool-input-repair.test.ts`。
- [2026-09-22] **跨语言 serde 契约必须用测试锁定**：`apps/desktop/src-tauri` 的响应结构体若漏写 `#[serde(rename_all = "camelCase")]`，会序列化成 snake_case（`from_x`），而网关 `desktop-control.ts` 按 camelCase（`fromX`）读取 → **字段静默丢失、无任何报错**。既有 `ScrollResponse` 带该属性、新增的 `DragResponse` 曾漏掉。修法：在 `desktop_control_native_models.rs` 用 `serde_json::to_value` 断言 camelCase 键存在 + snake_case 键不存在（已补 5 条契约测试）。
- [2026-09-22] **GUI 坐标语义是「三段式」，跨模块必须严格对齐**：① 模型输出 **0–1000**；② `parseActionVlm` 归一化成 **0–1 比例**（`action_inputs.start_box`），同时另存绝对像素到 `start_coords`；③ operator 用 `boxToPixelCenter`/`pointToPixel` 从比例换像素。**踩坑**：把 ② 的 `start_box`（已是 0–1）当 0–1000 再换算一次 → 坐标缩小 1000 倍、点击落到左上角；`buildRawAction` 若把坐标渲染成 JSON 数组 `[0.5,0.5]`，`parseSingleAction`（按「引号外逗号」切分参数）会解析出垃圾键而取不到坐标。**修法**：数组渲染成 `'(a,b,c)'` 引号形态 + operator 优先读 `start_coords` + 退化 box 按单点处理。回归测试 `gui-runner-operator-integration.test.ts`。
- [2026-09-22] **内层调用（look_at / computer_use）的输出上限本来就跟随用户配置**：`resolveModelRouteFromProvider` 是 `mergedOverrides.maxTokens ?? request.maxTokens`，而 `buildRequestOverrides` 按 **模型级 > Provider 级** 合并 `requestOverrides.maxTokens` → 调用方传入的 `maxTokens` 只是**兜底默认值**。排查「某处硬编码 2048 是否覆盖了配置」时，先看这条合成链，别急着改代码。补充规则：模型声明的 `maxOutputTokens`（catalog 中为 65536 / 128000 / 131072）**大于 `ModelRequest.maxTokens` 的 schema 上限 16384**，把它用作请求值必须先收敛，否则 Zod 直接拒绝。
- [2026-09-22] **给被 `vi.mock` 的模块新增具名导出会让测试整体报错**：`look-at-*` 系列测试 `vi.mock('../../provider/model-router.js')` 用的是显式工厂（非 `importOriginal`），新增 `import { X } from` 会让该 mock 缺字段，报 `No "X" export is defined on the mock`。取舍：**优先用本地常量 + 测试守护数值一致性**，避免改动多个测试文件。
- [2026-09-22] **`desktop_control` 桥的 `ScreenshotResponse` 不含宽高**（仅 `success`/`mediaType`/`data`/`byteLength`/`driver`），而 GUI 归一化坐标必须换算到真实屏幕尺寸——硬编码 1920×1080 会让点击**整体偏移**。修法：网关侧从截图字节流解码（PNG 走 IHDR `readUInt32BE(16/20)`、GIF 小端、JPEG 扫 SOFn、WebP 三种块），见 `services/agent-gateway/src/tools/gui/screenshot-size.ts`；解码失败才回退兜底。
- [2026-09-22] **桌面端 `cargo check` 的三个环境陷阱**（Tauri 本仓）：① `apps/desktop/src-tauri/target/` 可能整体归 **root** 所有（遗留），非 root 用户无法写入 → 用 `CARGO_TARGET_DIR` 指向 `/tmp`；② 裸跑 `cargo check` 会因 Tauri `externalBin` 找不到 `binaries/agent-gateway-<triple>` 而失败，且 bundler 还要求配套 `.gz` —— 需先 `pnpm --filter @openAwork/agent-gateway build:binary` 再放置（该目录被 `.gitignore:15` 忽略，属构建产物）；③ 多个 cargo 进程共享 `CARGO_HOME` 时，被 `kill -9` 的进程会留下 `.package-cache` 陈旧锁，使后续进程**静默卡在 `futex_wait`**（表现为 CPU 时间不增长、target 目录不创建）→ 换独立 `CARGO_HOME` 可绕开。

- [2026-09-21] **不为 `opencode-llm` error 模块做 Effect 迁移，也不实现技能签名校验**（2026-09-21 用户确认，作为纠正记录）：前者前提不成立（已通过编译 + 38 例测试，无消费者）；后者**无信任根可锚定**——`docs/development/SKILL_DEVELOPMENT.md` 描述的 `opkg pack` / `opkg publish` / `.agentskill` 在 `packages/skill-registry/src/cli/opkg.ts` 中**根本不存在**（仅 registry/install/update/remove/search/info/list），官方源 `https://registry.openwork.ai/v1` 只是 `source.ts` 里的硬编码字符串 → 单独实现 `verifySignature()` 是安全表演。**签名流水线仅在「上线公共市场并分发可执行产物」时再立项。**
- [2026-09-21] **技能安装链路的真实短板不是签名，是「校验未接线 + 进程无约束」**（若将来加固，按此顺序，属低优先级非签名）：① `packages/skill-registry/src/security/manifest-validator.ts` 的强校验器**从未被 import、也未从 index 导出**，实际走 `installer.ts:230` 的弱校验；② 技能 manifest 可声明 `mcp:{transport:'stdio',command,args}`，`services/agent-gateway/src/skill/skill-mcp-connection-pool.ts` 会**直接 spawn 本地进程**且只剔除 npm/pnpm/yarn 变量（其余环境继承），无 OS 级隔离、无命令白名单——唯一门控是 `tools/tool-sandbox.ts` 的权限阶梯（非隔离）；③ gateway 安装路径把 `granted_permissions_json` 硬编码 `'[]'`，使「安装时展示权限并授权」模型**空转**；④ `packages/skill-registry/AGENTS.md` 宣称的「`src/security/` 强制沙箱」与代码不符（该目录仅有上述未接线的校验文件），需随加固一并修正文档。

- [2026-09-22] **子代理结果交付 = 单通道（synthetic 合成消息 + 显式唤醒）**，取代旧「伪造用户请求 + 800/1500ms 定时重试」双路径：`deliverTaskCompletion`（`services/agent-gateway/src/task/task-job-delivery.ts`）先幂等准入（`injectSyntheticSessionMessage`，`notificationId` 同时作消息 id 与唤醒请求键），再由纯函数 `resolveTaskJobWakeDecision` 决策（`resume:false` / 父会话在飞 / 父会话 paused 一律「留库待消费」而非定时重试），最后 `continueSessionFromHistory` 唤醒。**通知已落库 ⇒ 延后永不丢**（用户下一次自然发言时模型仍能看到它），这是去掉重试风暴的根本依据。
- [2026-09-22] **本仓原先不存在「不落用户轮跑一轮」的能力**：`routes/stream.ts` 的 `persistStreamUserMessage` 在非 team-resume 路径下无条件落用户轮，且 `streamRequestSchema.message` 必填（`:571`）。解法是给 `handleStreamRequest` 加 `continueFromHistory` 模式（三处守卫：跳过落用户轮 / 跳过用户消息插件事件 / 不计入「用户手动交互」）+ 独立入口 `continueSessionFromHistory()`。**默认路径逐字节不变**（回归文件数与用例数与改前一致得证）。
- [2026-09-22] **`synthetic` 消息角色契约**（对齐 opencode）：`role: 'synthetic'` 对模型**可见**（`toModelMessages` 保留，`native-message-bridge` 降级为上游 `user`），客户端**不得**按用户输入渲染；`Message.description` + `metadata = { source:'subagent', childID, agent, state }` 是客户端 notice 契约。可见性规则：非空 `description` 才成形，`failed` 即使无描述也强制可见。**读路径必须回传 `description`/`metadata`**（`v2ToV1Message` 曾漏，属静默缺陷）。

- [2026-09-22] **Web 端渲染网关注入内容时，扩「群组协议」而不是扩 `ChatMessage.role`**：`ChatMessage.role` 只有 `user|assistant` 两值且全仓有 **101 处** role 分支，扩它必然产生静默错位（非 user 即按 assistant 渲染）；而 `ChatRenderGroup` 的消费者只有渲染层约 6 处，且把 `kind` 设为**必填判别字段**后所有访问 `.entries`/`.role` 的消费者都被编译器强制窄化。落点：`apps/web/src/components/chat/message/chat-message-group-list.tsx` + `conversation-runtime/messages/subagent-notice-groups.ts`。通知按 `createdAt` **时间位置**插入消息群组之间（同时间戳排在消息之后）。

- [2026-09-23] **子代理通知的「正确位置」必须落到条目边界，不能只在群组级插入**：`mergeNoticeGroupsIntoRenderGroups` 原先只在**群组之间**按 `createdAt` 插入，而 `groupChatRenderEntries` 会把相邻同角色 assistant 消息（同一次请求的多轮输出、以及子代理唤醒续写的那条）合成**一个**视觉组——通知时间戳落在组内时被整体推到组后，于是「scout 已完成 · …」总是出现在**已经用上其结果的回复之后**，与 DB 顺序（A1 → notice → A2）及上游 notice 时间线语义相反（这也是 T-16b 设计要点「entry 级有序归并」落地成 group 级时的收窄代价）。修法：通知落在某组条目跨度内时，按条目边界把组拆成多段（首段保留原 key 与组级 actions，后续段以首条目消息 id 作 key——天然唯一稳定），通知插在中间；组内同戳仍「通知在消息之后」、未知时间戳条目不阻塞的既有语义不变。落点 `apps/web/src/components/conversation-runtime/messages/subagent-notice-groups.ts`，由纯函数用例 + 渲染层用例共同守卫（`subagent-notice-groups.test.ts` / `chat-message-group-list.test.tsx`）。**附带修掉**：`subagent-notices.ts` 原先只认数字 `createdAt`（ISO 串回落 `0` → 通知被顶到会话最前），改用 `message-coercion.ts` 的 `getComparableCreatedAt`。

- [2026-09-23] **通知通道必须挂在「每一个 recovery 应用点」上，不能只挂快照加载器**：`subagentNotices` 原先只在 `use-session-snapshot-loader.ts` 的 `loadCurrentSessionSnapshot` 里收集，而 chat 端打开/切换会话走的是 `run-chat-session-switch-effect.ts`（软刷新 + 主加载两条分支），父任务同步走 `ChatPage.tsx` 的 `buildTerminalTaskSyncMarker` effect——这两条路径**都不收集**，后果有二：① 刷新/切换会话后通知**全部消失**，只有「流式结束后的快照刷新」才会把通知带进来；② 切会话时旧会话的通知**残留**到新会话（`subagentNotices` 不按会话分键）。修法：在所有 recovery 应用点统一 `setSubagentNotices(collectSubagentNotices(recovery.session?.messages ?? []))`，并在会话切换 / 缓存恢复 / 无会话重置时清空。**判据**：新增任何 `getRecovery(...).then(...)` 应用点都必须同步接线通知，否则同一功能在「打开会话」与「流式结束」两条路径表现不一致。回归守卫：`ChatPage.session-switch.test.tsx` 新增「切到 B 渲染 B 的通知且不残留 A 的通知」。

- [2026-09-23] **子代理选型指引必须落在「模型真正读到的位置」，agent 的边界要写进它自己的定义**：历史现象是「联网新闻检索被全部派给 `scout`」——根因有三：① 模型实际调用的是 **`call_omo_agent`（可见名 `Agent`）**，而它的 JSON-schema 参数**完全没有描述**（`subagent_type: { type: 'string' }`），只有工具描述里一串名字；② 该工具的委派白名单（`CALL_OMO_ALLOWED_AGENTS`，**运行期强制**：不在名单直接报错）里没有任何「通用/联网研究」agent，scout 是唯一的「外部研究」语义项；③ `scout.md` 只有一行描述 + 一行提示词，没有边界。修法（三层）：**定义层** `packages/resources/resources/agents/builtin/scout.md` 按房内风格重写（identity / mission / scope：承接=依赖源码·上游仓库·第三方文档；不承接=联网资讯检索→主会话 web 工具或 general、workspace 内检索→explore、实现示例→librarian / working_rules / results 输出契约 / constraints）；**工具层** `call-omo-agent-tools.ts` 与 `task-tools.ts` 的工具描述补「选型 + 联网检索不委派」指引，`tool-definitions.ts` 给 `Agent`（`case 'Agent'`）与 `task`（`case 'task'`）的 `subagent_type`/`run_in_background`/`category` 补参数说明（category 名单从 `FROZEN_CATEGORY_DESCRIPTIONS` 派生，避免漂移）；**回归层** 新增 3 处测试（resources 的 scout 边界、gateway 的 `Agent` 参数指引、task 工具描述指引）。**未做（有意）**：未把 `general` 加入 `CALL_OMO_ALLOWED_AGENTS`——那是白名单扩权 + 其模型候选在 frozen 快照中无条目，属产品决策，需要时单独评估。

- [2026-09-23] **子代理选型的「正解 + 验收」补齐（A + C）**：A = 新增只读内置 agent **`web-researcher`**（`packages/resources/resources/agents/builtin/web-researcher.md` + `SYSTEM_BUILTIN_AGENT_NAMES` + `CALL_OMO_ALLOWED_AGENTS`；指引统一改为「联网资讯/新闻检索派 web-researcher，不要派 scout」；`team-role-layer-mapping` 与 scout/librarian 同归 pm2）——此前白名单没有正确的联网检索委派对象，模型只能把任务塞给语义最近的 scout。C = 新增验收脚本 `services/agent-gateway/src/verification/verify-subagent-selection.ts`（走真实沙盒 `call_omo_agent` 路径：web-researcher 放行且子会话拿到其系统提示词 / 未知 agent 被拒且错误信息列出可用名单 / `Agent` 工具描述与 schema 的选型指引可见 / web-researcher 与 scout 的委派解析各自命中内置描述符），接入 `test:subagent-selection` 与 `test:verification`。**真模型的「选型质量」不在覆盖范围**（属模型行为，需真实 LLM 手工验收：用一句「查一下今天的最新新闻」驱动会话，观察 tool call 的 `subagent_type`）。**附带发现（他人的在途改动，未修）**：`verify-task-tool-auto-run.ts` / `verify-task-parent-auto-resume.ts` 等**基于 `fetchCalls` 下标/计数**的验收脚本，会被「新建会话触发标题生成 LLM 调用」（`session/stream-session-title.ts` 在途改动）打乱——`fetchCalls[0]` 变成标题生成请求、子代理请求退到 `[1]`；修法是改为按请求特征（是否含 agent 系统提示词）过滤，而不是硬编码下标。

- [2026-09-23] **通知行与工具卡摘要的「位置/归属」三条 UI 口径**：① **通知行必须复用消息行的列结构**（`chat-message-row--notice` + `.chat-message-avatar-spacer` 占位 28px），横向偏移交给 `.chat-message-row` 的 `gap`——写死 40px 缩进会在 ≤640px（gap 收窄为 10px）时错位；实测修复前通知文本比消息正文左移 40px（`left=486` vs `526`），修复后两者盒子对齐（`526/526`）。② **通知行的上下留白必须对称**：原先 `padding: 12px 0 4px` 让文字偏向下一条消息（实测上 28px / 下 21px，观感「靠近下半区域」），改为两侧同取 `spacing[2]`（`8px 0`）后为 24 / 25（余下 1px 来自相邻群组自身结构）；`estimateGroupHeight` 的兜底估值同步改为 `16 + 8 + 8 + 8`（总量不变，虚拟列表行为不变）。③ **`background_output` 的折叠摘要带出任务名与读取时刻的任务状态**（`已读取了后台输出 · <任务名>（已完成/运行中/…）`）：任务名与状态都从工具输出的两种模板解析（完成 → `描述：X` 行；未完成 → `| 描述 | X |` + `| 状态 | **running** |` 表格行，见 `services/agent-gateway/src/task/delegated-task-display.ts`），解析不到时保持旧文案而不猜归属。**这条同时消解「先读取再提示已完成」的观感**：读取卡自带读取时刻的状态，通知行只是同一结算事件的系统记录；实测读取卡出现在通知之前，是因为它所属 assistant 消息的时间戳是**该轮起点**（模型 `block=true` 等待时轮起点早于结算），不是因果倒置。落点 `natural-language-summary.ts` 的 `resolveBackgroundTaskReadInfo`（5 例测试），调用方 `block-tool-call.tsx` / `inline-tool-call.tsx` 需把 `output` 一并传入。

- [2026-12-06] **源代码管理是「三条正交轴」，不是一个面板**：仓库真相（`workspace-review.ts` 的 git status/diff/restore）／会话归属（`/sessions/:id/file-changes` 的 accept-reject）／逐轮快照（`shadow-git-store` 的 tree hash）**语义不同、不可互相替代，也不得并列成三个入口**——UI 上只留一个「变更」主视图，另两轴降级为 attribution 徽标与「历史/回滚」子视图。仓库真相轴必须收敛到**单一 git 执行器**（`-c core.quotepath=false` + `--porcelain=v2 -z` + worktree 级共享锁 + 超时），`workspace-review.ts` 要降级为薄包装：否则新面板与 agent 工具 `workspace_review_*`、旧详情页会长期出现「同一 bug 两种表现」。方案见 [workflow/261206-源代码管理Git能力对齐实施方案.md](workflow/261206-源代码管理Git能力对齐实施方案.md)。

### 编码约定
- **新增 `@openAwork/shared-ui` 公共导出后要同步测试替身**：`apps/web` 的 vitest 把该包 alias 到 `src/test/mocks/shared-ui.tsx`（全局桩），另有若干测试文件用局部 `vi.mock('@openAwork/shared-ui', ...)` 工厂；新增导出若被 web 源码在 render 路径里调用（如 `detectLanguage` / `highlightCodeLines`），必须在**全局桩 + 每个局部工厂**里补齐（纯函数按仓库惯例转发真实实现），否则全量测试才会以 `xxx is not a function` 暴露（定点文件往往恰好没跑到）
- **CSS 变量必须来自已定义 token**：`--text-1`（历史遗留的未定义变量，`batch.css` / `shared.css` / `previews.css` 曾引用，浏览器静默回退成继承色）已**全量修正为 `--fg-strong`**；同类还有 `--brand`（未定义，导致 `param-list-num` 整条 `color-mix` 声明被丢弃）→ 已改为 `--hl-number` 混色。新样式一律用 `--fg-strong` / `--fg-default` / `--fg-muted`，遇到未定义 token 顺手收口
- 所有提示词使用中文编写
- 提示词文件命名: `<tool-name>-prompt.ts`
- 导出常量命名: `<TOOL>_USAGE_GUIDE` 和 `<TOOL>_TOOLS_LIST`
- 对话模式提示词共享片段（指令优先级 / 共通工程纪律 / 模式回流 / agentdocs 衔接）必须引用 `stream-system-prompts.ts` 的共享常量，禁止在各模式内复制粘贴（契约测试锁定）
- 遵循统一的导出规范，便于维护和扩展

### 已知陷阱
- [2026-12-06] **git porcelain 的五个静默坑（均已实测复现）**：① 默认 `core.quotepath=true` 会把非 ASCII 路径转成 `"\344\270\255…"`，中文文件名在列表/diff/回滚上**全线不可用** —— 读路径的 git 调用必须带 `-c core.quotepath=false`（影子仓库 `shadow-git-store.ts:82` 已带、`workspace-review.ts` 漏了）或改用 `-z`；② `git status --porcelain` 在**子目录 cwd** 下仍输出**仓库根相对**路径，直接 `join(workspaceRoot, p)` 会指向错误位置甚至越出工作区，必须用 `rev-parse --show-toplevel/--show-prefix` 换算；③ 冲突码 `UU/AA/AU/DU` 不带 A/D/R 语义，朴素的 `includes('A')` 映射会把冲突判成 added/modified；④ 空仓库（无 HEAD）`git diff HEAD` 与 `git restore --source=HEAD` 均 exit 128，须先 `rev-parse --verify HEAD` 探测再退化；⑤ 只跑 `git diff -- <path>` 时**已暂存文件的 diff 是空白**，三态（worktree/index/HEAD）必须分别取。另：`git commit` 的 message 要走 stdin（`-F -`），hooks（husky/lint-staged）等于一条未设闸的代码执行路径。**`--porcelain=v2 -z` 的头部行也是 NUL 终止**（不是换行）——只按 `\n` 切会把第一条记录连同最后一行头部一起丢掉；按「`\n` 与 `\0` 先到者」切分才对（实测 git 2.56）。
- [2026-09-25] **工具输出的「存储形态」是 JSON 字符串，结构化预览必须先在入口还原**：`normalizeToolResultOutputForStorage` 会把超过上限的输出序列化成 JSON 字符串（刷新历史消息时前端拿到的就是这种形态），而 `ToolOutputPreview` 的领域提取器只认对象 → `list` 目录树 / `read` 文件内容等会**静默退化成一段 JSON 文本**（harness 表现为等不到 `.tool-call-tree`）。修法：在 `ToolOutputPreview` 入口统一 `parseStoredJsonOutput`（只对 `{`/`[` 开头且能 parse 的字符串还原，普通文本不动）；**新增领域预览时不要再各自写解析**。同源的另一条：`read` 命中目录时网关返回 `dir <名>` / `file <名>` 文本清单（套 `applyLineWindow` 信封），必须走 `shared/directory-listing.ts` 的 `parseDirectoryListing` 判定（清单渲染 + 摘要不带行区间），不能按「文件 N 行 + 行号」渲染。同源口径：`SuccessConfirmPreview` 不透传英文工具名（改用 `naturalLanguageSummary` 的中文动作 + 路径），参数区对 `list` / `workspace_create_directory` / `workspace_review_revert` 统一隐藏（`HIDE_PARAMS_TOOLS`）。
- [2026-09-24] **`embedded` 渲染要同步改「compact 派生」而不是只改 body 条件**：batch 子行展开后嵌套 `BlockToolCall` 用 `effectiveOpen = embedded || open` 渲染 body，但 `BashTerminalCard` 仍按 `compact={!open}`（`open` 仍是 state=false）→ 终端被 `ShellTextPane` 折成 5 行/420 字符，实时输出既看不全也不触发滚动贴底（harness 的 `scrollHeight === clientHeight` 抓到的就是这个）。修法：`compact={!effectiveOpen}`。**推论**：任何「状态派生量」改了渲染门槛后，要把同一份派生量传给下游组件，别让它继续读原始 state。
- [2026-09-22] **跨运行时的错误措辞差异会让「错误容忍」形同虚设（bun 迁移遗留，已修）**：`tool-sandbox.ts` 的 `isIgnorableChildFinalizeError` 负责吞掉「后台终结算器晚于 `closeDb()`」的关库竞态，但它只匹配 `database is not open`（迁移前运行时的措辞）与 `ERR_INVALID_STATE`，而 **bun:sqlite 实际抛 `RangeError: Cannot use a closed database`** → 该容忍在 bun 下**完全失效**：本该被吞掉的竞态变成 unhandled rejection、进程退出码 1（现象：`verify-task-cancel-route` **断言全过**却以 1 退出）。已把新措辞纳入匹配。**推论**：凡按「错误文案」判定的容忍 / 重试 / 降级逻辑，**迁移运行时后必须用真实抛错验证一次**，不能假定措辞不变。
- [2026-09-22] **验收脚本会污染开发者真实目录（已修）**：未绑定工作区的会话，任务图会回退到平台文档目录 `~/Documents/OpenAWork/.agentdocs/tasks/`；验收脚本的 `WORKSPACE_ROOT` 常是 `/tmp/...` 这类**不像仓库**的临时目录 → 回退被真实触发，测试产物写进**开发者本机文档目录**（实测 7 个文件）。危害不止污染：固定 `sessionId` 的用例会**读到上一次运行的任务图** → 跨运行 flaky。修法：`run-with-test-env.ts` 与 `src/__tests__/setup/test-env.ts` 都把 `XDG_DOCUMENTS_DIR` 指向一次性临时目录（回退路径仍被真实执行，只是落点被沙箱化 + 用后清理）；读文件系统的脚本还须把会话 `metadata.workingDirectory` 绑定到脚本自己的 `WORKSPACE_ROOT`，否则断言与产物不在同一路径、`waitFor` 必然超时。
- [2026-09-22] **验收脚本里「父会话空闲」会让同步唤醒与脚本收尾竞态**：单通道交付在父会话空闲时**同步唤醒**（`deliverTaskCompletion` → `continueSessionFromHistory`），唤醒产生的**后台流**可能比脚本活得久——脚本关掉测试库后，该流 flush 运行事件时报 `Database has closed` / `Cannot use a closed database`，**断言其实已全过（日志有 `: ok`）但退出码为 1**。判定要点：先看日志里有没有 `: ok`，有则属**收尾竞态而非断言失败**。处置：与唤醒无关的脚本把父会话插入为 `state_status='paused'`（唤醒按设计「留库待消费」，通知照常注入、断言不受影响），见 `verify-task-tool-auto-run.ts` 既有手法；唤醒本身由 `verify-task-job-wake.ts` 专门验收。**不要**靠放宽断言或忽略退出码来"修"。
- [2026-09-22] **「AGENTS.md」在跨包仓库里是多份文件，按名检索必须先确认是哪一份**：根 `AGENTS.md` 之外还有 `services/agent-gateway/AGENTS.md`、`apps/web/AGENTS.md`、`apps/web/src/pages/team/AGENTS.md`、`apps/web/src/pages/team/conversation/AGENTS.md` 等。任务描述里的「更新 AGENTS.md 的 X 章节」若只 grep 根文件，会得出**「该章节不存在」的错误结论**（本会话即因此误记了一条勘误，后被指令注入的真实内容纠正）。检索用 `grep -rn "关键词" --include=AGENTS.md .` 一次覆盖全部。
- [2026-09-22] **「组件级真实浏览器验收」不需要桌面端浏览器工具——别把 Playwright 与 `browser.tabs.*` 混为一谈**：本会话曾据 `browser.tabs.list({})` 返回 `No desktop browser is connected to this session` 判定「组件级三视口验收也不可行」，**该判定是错的**：`browser.tabs.*` 依赖桌面端连接，而仓库自带 **Playwright + Chromium**（`PLAYWRIGHT_BROWSERS_PATH` 指向 `00-new-property/.playwright-browsers`，含多个 chromium 版本），可在无桌面端的情况下跑真实引擎。可复现资产见 `apps/web/harness/`（README 含运行命令），用于一切 jsdom 测不到的真实布局行为。
- [2026-09-22] **bun 对 workspace 包内的文件做严格依赖解析，且拒绝相对路径穿越 `node_modules`**：`apps/web` 不依赖 playwright 时，脚本里写裸 `import 'playwright'` 会报 `Cannot find package 'playwright' from <file>`（即使该包在别的 workspace 里存在、根 lockfile 认识它）；**相对路径指向 `../../packages/<x>/node_modules/...` 同样被拒**（`Cannot find module`），只有**绝对路径**才放行（但那不可提交）。可行解：运行时用 `NODE_PATH=<仓库相对路径>/packages/browser-automation/node_modules bun <script>`，脚本侧把裸导入放进 `try/catch` 并在 catch 里打印该命令。**推论**：harness/验收脚本不要放进「不声明该依赖」的 workspace 包内，或必须显式提供 `NODE_PATH`。
- [2026-09-22] **`white-space: nowrap` 会把元素的 `min-content` 抬到整行文本宽度**：若祖先链里出现 **row 方向 flex 且缺 `min-width: 0`**，该元素会把整条链路撑到视口之外，`text-overflow: ellipsis` **完全失效**（实测容器被撑到 955px ≫ 375px 视口）。`apps/web` 当前两端都安全（chat 端群组在 `position:absolute; left/right:0` 定位层内——绝对定位元素不是 flex 项；team 端 `SPLIT_INNER_STYLE → CONVERSATION_STREAM_STYLE`（显式 `minWidth: 0`）→ `scrollRegionStyle → contentColumnStyle` 全为 column flex），但**改布局时必须回归**——守卫用例已固化在 `apps/web/harness/notice-3viewports-entry.tsx` 的两条「真实链路」用例里。
- [2026-09-22] **bun 版本现在是单一来源 `/.bun-version`**：CI 用 `oven-sh/setup-bun@v2` 的 `bun-version-file: .bun-version`（15 处），Dockerfile 用「全局 `ARG BUN_VERSION` + 独立 `bun-runtime` stage」——**BuildKit 不支持 `COPY --from` 里的变量展开**（报 `variable expansion is not supported for --from`），必须先 `ARG BUN_VERSION=1.4.2` 再 `FROM oven/bun:${BUN_VERSION} AS bun-runtime`，然后 `COPY --from=bun-runtime`。升级 bun 要同步三处：`.bun-version`、两个 Dockerfile 的 ARG 默认值、`package.json` 的 `packageManager`（`engines.bun` 只写最低版本）。
- [2026-09-22] **bun 迁移的 5 个实测坑**：① `bun run <script>` **默认用 Node 执行脚本**（除非显式 `--bun`），不能用 `process.versions.bun` / `npm_execpath` 判断调用者——`bundle-sidecar.mjs` 曾因此把 `node run build` 当 bun 调起（正确做法：只有脚本本身跑在 bun 运行时下才复用 `process.execPath`，否则回退 `BUN_INSTALL/bin/bun` 或 PATH 上的 bun）。② `bun install --production` 对**已存在**的 node_modules 是 no-op（不裁 devDependencies）→ 裁剪必须用 **`bun prune --production`**（实测 1.7G→1.5G，better-sqlite3 绑定与 ffmpeg 二进制保留）。③ 隔离式布局下**依赖级 bin 只在包自身 `node_modules/.bin`**（如 better-sqlite3 的 `prebuild-install`）→ 手工重跑生命周期脚本必须补 PATH，否则退出码 127；已封装为 `scripts/rebuild-native-packages.mjs`（替代 `pnpm rebuild`，支持 `--arch/--platform` 跨架构）。④ `bun run --filter <pkg> <bin>` **不支持任意 bin**（只认 script 名）：`bun run --filter <pkg> vitest …` 会报 `Script "vitest" not found`，正确写法是 `bun run --filter <pkg> test <args>`（参数会透传）。⑤ Docker 只拷部分 workspace 清单时 bun 会 `note: skipped N workspaces`，但**已包含 workspace 的 workspace 依赖必须同时在磁盘上**，否则报 `depends on workspace … listed in bun.lock but not on disk`。
- [2026-09-22] **`check:fastify-alignment` 已改为解析 `bun.lock`**：JSONC 去尾逗号 + 取 `packages` 值首项 `name@version`（键是提升路径，可能形如 `@fastify/swagger/fastify-plugin`）；旧的 `^  dep@version` YAML 正则不再适用，`lint-staged` 的锁文件 glob 已改 `bun.lock`。
- [2026-09-22] **本地 `format:check` 的失败大多来自未跟踪的 `@temp/`**（vendored opencode 源码树，368 个文件）与用户未提交改动（29 个文件）；两者都不在 CI 的 checkout 里（`@temp` 未被 git 跟踪），与迁移无关。`prettier --check .` 会扫到 `@temp/`，`.prettierignore` 目前未排除它。
- [2026-09-22] **两处迁移前既有缺陷已顺带修掉**：① 根 `lint:rules` 指向不存在的 `scripts/eslint-rules/no-cross-layer-runner.test.mjs`（实际文件名带 `-import`）→ 根 `bun run lint` 必然失败（CI 只跑各包 lint，故一直未暴露）；② `apps/web/Dockerfile` 缺 `apps/desktop` 源码与根 `scripts/`（`AboutPage.tsx` 直接引用 desktop、`vite.config.ts` 引用 `scripts/build/*.mjs`）→ web 镜像本来无法构建。
- [2026-09-16] **根 `lint` 的 `&&` 链会掩盖后续阶段的错误**：根 `lint:eslint` 是 `eslint packages && eslint services && eslint apps/mobile && eslint apps/desktop && eslint scripts eslint.config.js` —— **`packages` 里任何一个错误都会让 `services` 及其后从未被检查**（表现为「lint 只报 1 个错误」，修掉后突然冒出十几个）。**判断 lint 真实状态时不要只跑 `bun run lint`**：应分别对 `packages` / `services` / `apps/mobile` / `apps/desktop` 各跑一次，或直接把路径合成**一次** eslint 调用（`eslint packages services apps/mobile apps/desktop scripts eslint.config.js`，保留非零退出码）。**切勿改成 `;` 分隔**——那会让最后一个命令的退出码决定成败，等于让 lint 静默通过。
- [2026-09-16] **`eslint --fix` 的 `no-unnecessary-type-assertion` 可能移除 tsc 需要的断言**：在「上下文推断依赖该断言」的代码里（如 `const body = res.json() as T` 之后用 `body.items.map((x) => …)`），规则判定「断言不改变类型」而删除它，随之回调参数失去上下文类型 → **`tsc` 报 TS7006 隐式 any**（lint 绿、typecheck 红）。修法不是把断言加回去，而是**给变量显式类型标注**（`const body: T = res.json()`）——同时满足 lint 与 tsc。另注：若被改的那一行属于**未提交的新增块**，`git diff` 只会显示为 `+` 行，**看不出断言被删**，容易误判为「非我所改」。
- [2026-09-16] **`apps/web` 的 spacing token 命名是「索引 × 4px」，不是像素值**：`--spacing-12` 的值是 **48px**（定义在 `apps/web/src/styles/layout-tokens.css`），而 **`--spacing-48` 并不存在**。按名字猜值会写出**未定义 token** → 声明被浏览器丢弃、静默失效（与 `--text-1` 同一类）。**用任何 CSS 变量前先 grep 它的定义**。同理 `--spacing-3`=12px、`--spacing-4`=16px、`--spacing-5`=20px。
- [2026-09-16] **jsdom 不做布局**：`getBoundingClientRect()` 恒为 0 → 组件测试**天然测不到**"容器高度塌陷"类缺陷。实测：停靠面板 11 个新组件测试全绿，真实浏览器里预览**完全空白**（根节点 `flex:0 1 auto` 不拉伸 → 纵向 chrome 145px 把 `flex:1` 内容区压到 0 → 引擎因"可用盒子非正"拒绝渲染）。**凡涉及布局/尺寸的行为必须用真实浏览器验证**；同时引擎侧应保证"**只要帧存在就必须画出来**"（退化盒子走显式降级分支而非渲染空白）。
- [2026-09-16] **"有画面" ≠ "画面是对的"**：`<img>` 解码出真实尺寸（`naturalWidth>0`、`complete=true`）只证明"画了一张图"，证明不了"画的是对的页面"。首轮"UI 渲染成功"的结论被 **canvas 像素采样**推翻（像素全是白屏 `rgb(255,255,255)` 而目标页是蓝色）。同理**视觉模型对截图的描述只能产生假设、不能当结论**——它报的"无状态芯片""对比度偏低"两个"缺陷"都被 DOM 断言与 canvas 逐层合成背景的**客观测量**推翻。**结论必须来自 DOM 断言 / computed style / 像素采样，不能来自观感描述。**
- [2026-09-16] **`pkill -f 'tsx src/index.ts'` 匹配不到 tsx 的真实 cmdline**（实际是 `node --require .../preflight.cjs --import .../loader.mjs src/index.ts`）→ 旧网关进程杀不掉，新代码"看似没生效"（实测被一个 21:51 启动的旧进程占着端口）。改用 `pgrep -f 'index\.ts'` 取 PID 精确 kill。另：**`pkill -f <模式>` 会匹配到执行该命令的 bash 自身**（自杀 → 工具等到超时），必要时用字符类（`index[.]ts`）规避。
- [2026-09-16] **CDP `Page.screencastFrame.sessionId` 是"会话级"而非帧级**：同一 screencast 会话内所有帧**恒定不变**，只有重新 `startScreencast` 才递增。若把它当"帧唯一标识"透传给客户端，客户端按 id 去重会**丢弃第二帧起的所有帧**（实况永久卡死首帧）。正确做法：扇出侧自行合成单调序号作为线路 id，另存真实 CDP id 供 ack 映射。
- [2026-09-16] **`.agentdocs` 会被并发会话改写**：本轮我的条目两度被另一会话写成与事实不符的结论（"T-21..T-24 已按用户指示挂起"），工作流文档也被提前归档成陈旧副本，索引条目被移出/改写。**动手归档或改记录前先复核 mtime 与勾选状态**；发现失实要**按事实回填并保留决策沿革**（注明"后续已实施"），不要静默覆盖对方，也不要让陈旧结论留在归档里。
- [2026-09-16] **移动端固定 48px 底部 tab 条会遮挡终端面板的两个状态**：`.fusion-mobile-bottom__strip`（`position: fixed`、`bottom: 0`、`height: 48px`、`z-index: 401`）会盖住落在文档流底部的 ① 收起态 rail ② **展开态的 inline 抽屉**（曾只修了 ①，② 的末 ~2 行含提示符不可见且不可点击）。修法：两者都在 `@media (max-width: 767px)` 内让出 `var(--spacing-12)`（=48px）；**不要用抬 `z-index` 的方式"修"**——那只是把缺陷转移给 tab bar。
- [2026-09-16] **nginx 的 `events{}` 上下文无法被 `conf.d/*.conf` 覆盖**：`worker_connections` / `worker_rlimit_nofile` 必须通过主配置（`/etc/nginx/nginx.conf`）下发，因此仓库需自带一份主配置并在 Dockerfile 显式 `COPY`（只 `COPY` conf.d 会静默退回镜像默认 1024）。另外：对**混合流量**前缀（既有 WS 又有普通请求）无条件下发 `Connection: "upgrade"` 会打断 upstream keepalive（实测非 WS 请求被转发成 `conn=[upgrade] upgrade=[]`）；正解是 `map $http_upgrade $connection_upgrade { default upgrade; '' ''; }` + `upstream { keepalive N }`，**空串分支必须用 `''` 而非官方 WebSocket 示例里的 `close`**（`close` 同样强制关连接、继续打断 keepalive）。
- [2026-09-16] **构建"失败但没有任何错误输出"优先怀疑 OOM**：`apps/web` 的 `build` 脚本写死 `NODE_OPTIONS=--max-old-space-size=8192`，在可用内存不足（本机 19GB、并发负载下常只剩 5–8GB）时 `vite build` 会被 OOM killer **静默杀掉**（`tsc -b` 已通过、无报错、pnpm 报 exit 1）。用更低堆上限（如 3072）可正常构建成功。另：`timeout` 切断父进程后 **`vite build` 子进程会存活并持续占数 GB**，收尾时按 PID 清理并确认无孤儿。
- [2026-09-16] **xterm 挂载容器不能带 `padding`**：FitAddon 用父元素的 `clientHeight`（**含 padding**）按行高取整，padding 会让 `.xterm-screen` 底部越界最多 ≈ padding 总量（实测 4px、行高 14px → **最后一行被切一半**；基线单 pane 也有 +1px）。修法：把视觉内缩从 xterm 的挂载容器移到它的外层（本例 `.terminal-surface` → `.terminal-root`），**零 JS 改动**；不要靠改 fit 计算绕。
- [2026-09-16] **`setPointerCapture` 会把 `click`/`dblclick` 重定向到捕获元素**：为实现拖拽而在 tab 容器上 `setPointerCapture` 后，子元素（tab label）上的单击切换 / 双击重命名处理器**永远收不到事件**（jsdom 单测不会暴露，因为 jsdom 不实现 pointer capture 的事件重定向）。修法：拖拽用 pointer 事件自行判定「是否发生位移」并在拖后抑制一次 click，而**不要**把 capture 设在承载 click 语义的元素上；**必须真机验证点击/双击**。
- [2026-09-16] **flex/block 混合下 xterm 会自持放大**：`.terminal-pane`（`flex:1 1 auto`）若成为 `display:block` 容器的**直接子元素**，`height` 退化为 `auto` → 由 xterm 的固有高度撑开，而 fit 结果又来自「上一次容器尺寸」，形成正反馈（实测 pane 374px vs 抽屉 127px，内容越过抽屉且页面不可滚动 → 底部永久不可达）。修法：给该路径补 `height:100%; min-height:0`（分屏路径因 `.terminal-split{height:100%}` 天然有确定高度，所以**只有默认单 pane 态命中**）。
- [2026-09-16] 常驻角标类浮层（如右下角 `position: fixed` 的版本徽标）的**容器**必须设 `pointer-events: none`，交互子元素（链接）再单独恢复 `auto`。只给内部 `<span>` 设 `none` **不能**让容器穿透——容器的盒模型仍参与命中测试并压住同区其他浮层（实测拦截了终端「滚动到底部」按钮的真实鼠标点击，表现为 Playwright 报 `element intercepts pointer events`）。且此类缺陷**无法**用 DOM 断言（元素存在/可见）发现，必须用 `document.elementFromPoint` + **真实鼠标点击**做命中测试。
- [2026-09-16] 「命令式刷新」与「身份重置」必须是**两个独立 effect**：把刷新用的 `reloadNonce` 放进承担身份重置的 effect 依赖里，一次普通刷新就会清空本地快照，使下游对「数量归零」敏感的 UI（终端抽屉自动收起）出现瞬时误判（D-1）。修法：身份 effect 只依赖 `[sessionId, gatewayUrl, token]` 并保留逐字重置；刷新效果独立消费 nonce，只用 ref 记已消费值以避免身份变化时重复拉取。
- [2026-09-15] 祖先带 `contain: content` / `contain: layout style` 时，`position: fixed` 的**包含块会从视口变成该祖先** → 浮层位置与按 `window.innerWidth` 的边界夹取同时失准（实测右键菜单右移 353px 并溢出视口 57px）。修法：用 `createPortal(menu, document.body)` 让 `fixed` 重新相对视口。
- [2026-09-15] xterm 的 `rightClickHandler` 会移动 helper textarea 并 focus，浏览器随之对终端滚动容器触发一次 `scroll`；全局捕获期 `scroll` 监听若把它当作「用户滚动」，刚弹出的右键菜单会在 ~5ms 内被关掉（用户只见一闪）。修法：打开后加短静默窗口（用 `useState(() => performance.now())` 只取一次，写在 effect 里会随重渲染不断续期）。
- [2026-09-15] SSE 增量流通道必须**先订阅事件、再写出 snapshot**，并把 snapshot 写出前到达的事件按到达序缓冲、snapshot 上线后按序 flush（保持「snapshot 第一个上线」不变式）：D3 的增量 `seq` 语义不像旧的累积 tail 那样能自愈，落在「订阅 ↔ snapshot」间隙的事件会**永久丢失**（表现：终端渲染缺一段，高吞吐时必现）。前端以 `seq <= lastSeq` 去重，天然兼容这层缓冲。参考 `routes/session-terminals.ts:464-501`。
- [2026-09-15] 澄清链路确认题必须用保留 `nodeId: __grill_confirm__`。`applyAnswer` 只认字面量 `confirmed` 或该节点 `recommended: true` 的标签，所以**不能原样采纳模型给的确认选项**：必须用 `isConfirmAffirmative`（agent-core）把 `recommended` 归位到肯定文案选项上，整题无肯定文案则保留引擎默认选项——否则漏标 recommended 会把"确认"静默判成"驳回"（`confirmedAt` 不落库、自动切换失效），而把 recommended 标在"需修改"上会让驳回被当成确认。确认轮只带确认题（无新决策节点）也是合法轮次，不能在 `updateSessionClarificationState` 里提前返回。
- [2026-09-15] 对话模式的工具面必须按**本轮有效模式**收敛（`filterEnabledGatewayToolsForDialogueMode`，live 路径在 `stream.ts`、恢复路径在 `stream-runtime.ts`），不能只按会话元数据过滤：澄清完成会在回复响应前把元数据切成 `coding`，而恢复中的那一轮沿用原始请求模式（`clarify`）——只按元数据过滤会让澄清轮拿到写/执行工具（提示词与工具面错配）。另注意团队 reception 的 `dialogueMode` 默认就是 `clarify`（`DEFAULT_DIALOGUE_MODE_BY_ROLE_LAYER`）。
- [2026-09-15] **命令式 `reload()` 不得复用「身份重置」的 effect**：把一个 effect 同时用于「会话切换必须清空本地快照」与「`reloadNonce` 触发重新拉取」时，自增 nonce 会连带清空快照，使依赖快照计数的下游出现一次**瞬时 0**；`TerminalPanel` 的「运行中数量 >0 → 0 即收起抽屉」这类规则会把瞬时 0 当成真值 → 建第 2 个终端时整个抽屉自动折叠（D-1）。修法：身份 effect 只依赖 `[sessionId, gatewayUrl, token]` 承担清空，另建一个消费 nonce 的 effect（用 ref 记录已处理的 nonce，避免首次挂载与身份变更重复触发）只做 `runSync`。通用教训：**任何「由计数/集合推导的 UI 状态机」都不能容忍上游的虚假瞬时空值**。
- [2026-09-15] 固定在浮层上的「滚动即关闭」监听会被 xterm 自己触发：xterm 的 `rightClickHandler` 会把 helper textarea 移到鼠标下并 focus，浏览器随之对终端的可滚动容器触发一次 `scroll`；若菜单/浮层在 `window` 捕获期监听 `scroll` 立刻关闭，菜单会在弹出后 ~5ms 被自己关掉（表现为「右键菜单只闪一下」）。修法：打开后的 ~200ms 静默窗口内忽略 scroll，且挂载时刻要用 `useState(() => performance.now())` 只取一次（写在 effect 里会随父级重渲染不断续期）。
- [2026-09-15] **CSS `contain` 会改变 `position: fixed` 的包含块**：宿主链上任何 `contain: content / layout / paint` 的祖先都会让 fixed 后代相对该祖先而非视口定位，于是「JS 按 `window.innerWidth` 夹取 + fixed 定位」会同时失准（实测菜单右移 353px、溢出视口 57px）。修法：把浮层用 `createPortal(node, document.body)` 挂到 body，使 fixed 重新相对视口；纯 CSS 夹取无法同时覆盖两种包含块。
- [2026-09-15] 终端降级路径的能力边界：`resizeTerminal` 在管道后端（Node dev/CLI 与 Windows）**不产生 SIGWINCH**（`TerminalProcess.resize` 返回 `false`，`detectTerminalBackend().supportsResize === false`），`{ ok: true }` 仅代表「请求已被接受」。前端尺寸同步不得把 resize 成功当作重排生效的承诺；交互式 TUI（vim/top）只在 Bun 运行时可用。
- [2026-09-15] 终端 stdin 通道决策：`/sessions/:id/terminals/:tid/stdin` **没有任何路由级限流**（网关限流只覆盖登录、workspace 文件检索、team-phase-a force-apply），故 16ms HTTP 批合并已足够收口，**不引入 WS 双向**。若未来改 WS，必须同时补齐 WS 上的 JWT 鉴权、重连重放与背压/信用窗口，并重新定义与 SSE 的职责边界（当前二者会争抢同一份输出的单一事实来源）。
- [2026-09-06] 不要给正常 Provider 请求设置固定工具字符总预算或统一单结果截断；这会把稳定前缀加工具预算压成约 50K 天花板。工具结果应按最近 40K token 保护区和旧结果 20K 回收门槛持久化剪枝，完整压缩按最终 `system + messages + tools` 请求估算。
- [2026-09-06] Chat parts 顺序不能通过“本地位置按 ID 替换”或随机 UUID + `ORDER BY id` 合并；完整快照负责补齐缺失顺序，终态快照只更新已知 part 数据，跨消息工具不得通过隐藏消息改变时间位置。
- `effect@4.0.0-beta.83` 下 `Stream.async`、旧 `Runtime.runPromise/defaultRuntime` 等 API 漂移会使 gateway 启动/类型检查失败；必须按实际 beta API 逐项迁移，不可仅凭包级测试宣称全局通过。
- Responses `store:false` 回放失败时，先检查真实第二轮 wire body 是否包含 `type=reasoning`、`id`、`encrypted_content`；单元测试中的手工 native message 不能替代完整 gateway verifier。
- 全包测试 353/393 通过仍不代表迁移完成；需同时验证 gateway typecheck/build、完整 verification matrix、真实 `/health`/`/metrics` 和部署回滚。
- Vitest fake-timer 重试测试必须在推进 timers 前注册预期 rejection observer；否则会把中间态 rejection 误报为 unhandled error，或让最终拒绝断言悬空。
- 真实 provider、隔离部署、LLM 负载和回滚不能由本地 synthetic HTTP fixture 代替；缺少凭据时必须保留为 human/external gate，并把 exact SHA 与文件 hash 作为回滚锚点。
- 提示词过长会影响性能 → 使用动态边界分隔静态和动态内容
- 工具提示词需要定期更新 → 每次工具更新时同步更新提示词
- tool-sections.ts 需要手动添加新工具 → 未来可考虑自动发现机制
- [2026-09-16] 会话元数据快照漏字段会让 PATCH **静默跳过**：`createSessionMetadataSnapshot`（`apps/web/src/pages/chat-page/conversation/render/chat-page-utils.ts`）只跟踪布尔 `yoloMode` 时，`ask → auto-edit` 产生完全相同的快照 → dirty 检查短路、中间档永不落库；快照必须纳入 `permissionMode`。
- [2026-09-16] 权限浮层的两个视觉定位坑 → ① flip-up 曾用 composer shell 顶边当锚点（把 *limit* 误当 *anchor*），菜单飘到触发按钮上方很远处，锚点必须取**触发按钮**；② 桌面 dev/e2e harness 未引入 web token 样式表 → `var(--token)` 解析为 unset（背景 / 描边不可见、焦点框退回 UA 默认），截图曾导致评审误判真伪。
- [2026-09-16] 桌面 e2e 冷启动会把 Vite 按需编译算进首个用例 → 偶发超时；修法是把冷编译移入 `beforeAll` 预热。残留：高并发负载下（例如并行跑全仓 typecheck）Chromium 渲染器可能报 `Protocol error: Page crashed`，勿与重活并发跑该 spec。

- [2026-09-21] **`opencode-llm` 的性能计时断言在高并发下必然假失败**：`packages/opencode-llm/src/stream/__tests__/integration.test.ts:227`（1000 事件 <1000ms）单独复跑 3/3 通过、`vitest run --no-file-parallelism` 全量 495/495 通过，但与其他测试文件并行时测出 1087ms / 2923ms 而失败。**判断该包改动是否引入回归必须串行复跑**，不要据并行失败下结论。
- [2026-09-21] **网关消费 `@openAwork/opencode-llm` 的 `dist/` 而非 `src`**：`services/agent-gateway/tsconfig.json` 里没有该包的 `paths` 别名，只有 `tsconfig.build.json` 指向 `dist/index.d.ts`，运行时经 `workspace:*` → 包 `exports` → `dist/`。因此改完 `packages/opencode-llm/src` 必须 `pnpm --filter @openAwork/opencode-llm build`，否则网关与 dev 仍用旧产物，表现为「改了没生效」。

- [2026-09-22] **`apps/web` 的 vitest 把 `@openAwork/shared-ui` 整体别名到测试 mock**（`apps/web/vitest.config.ts:16-17` → `src/test/mocks/shared-ui.tsx`）→ 需要被 Web 测试覆盖的**纯逻辑绝不能放 `shared-ui`**（会得到 `xxx is not a function`）。正确落点是 `packages/shared`（该包已有 `parseAssistantTraceContent` 等同类纯函数先例，且三端都能复用）。
- [2026-09-22] **`packages/shared` 的包入口指向 `dist/`，而 CI 的 test job 只构建 `opencode-llm`**（`.github/workflows/ci.yml:80/111/134`）→ 消费方（如 `apps/mobile`）的纯逻辑测试若直接 import 会绑定构建顺序。解法：在消费方 vitest 配置里 alias 到 `packages/shared/src`（见 `apps/mobile/vitest.config.ts`）。
- [2026-09-22] **TS `interface` 没有隐式索引签名**：把 interface 类型的值赋给 `Record<string, unknown>` 会报「Index signature for type 'string' is missing」→ 改为 **type alias** 即可（type alias 允许隐式索引签名）。
- [2026-09-22] **zod 上链 `.transform()` 会让 schema 变 `ZodEffects`**，既有测试里的 `inputSchema.shape` / `inputSchema._def.schema.shape` 解包随之失效（typecheck TS2339）。修法是逐层解包并**在层数变化时显式抛错**，不要让解包失败静默返回空串。
- [2026-09-22] **内部请求键守卫有两个真实盲区（均已修）**：① `verify-team-turn-rollback-internal-keys.ts` 的 `SCAN_DIRS` 原先不含 `task/`——新前缀放进 `task/` 不会被发现；② 常量式前缀正则 `PREFIX\w*\s*=\s*'([a-z][a-z0-9_-]*)` **漏掉分隔符**，使 `task-parent-decision` 被扫成不带冒号、与注册表带冒号前缀的 `startsWith` 覆盖判定**永远不匹配**（即该守卫对常量式前缀一直失效）。**新增请求键前缀必须登记 `GATEWAY_INTERNAL_REQUEST_KEY_SHAPES`**；该守卫由 `test:turn-rollback` 间接执行，单独 `verify -- <该文件>` 是空跑（它只导出函数）。
- [2026-09-22] **验收脚本的「全局请求计数」断言会在行为变更时假失败**：`verify-task-tool-auto-run.ts` 用 `fetchCalls` 全局下标断言子侧行为；父侧一旦从「800ms 防抖」变为「同步唤醒」，新增的一次父侧上游请求不仅打破计数断言，还会让后续 `fetchCalls[2..5]` 读到**错位的 body**。处置原则：让被隔离的一侧进入非活跃状态（父会话置 `paused` 使唤醒按设计延后），并**补齐新契约的显式断言**，而不是放宽阈值。
- [2026-09-22] **`check:fastify-alignment` 的判定机制与一次真实修复**：脚本以 `services/agent-gateway/package.json` 为**唯一 canonical**，要求所有 workspace 包在 4 个依赖段里对 6 个依赖（fastify / fastify-plugin / @fastify/jwt / @fastify/swagger / @fastify/swagger-ui / @fastify/websocket）**字符串完全相等**，并要求 lockfile 唯一解析（fastify-plugin 除外）。曾因 `packages/logger` 的 peer `^5.11.3` 与 lockfile 的 `5.12.5` 不一致而红（触发源是工作树中其他工作的依赖 bump）；已修为 `^5.12.5` + lockfile 收敛。**任何改动 `package.json` 后都应先跑这条检查**；修 lockfile 时要做对照实验剔除无关 churn。

- [2026-09-22] **`vi.fn(impl)` 的推断类型由「初始实现」决定**：只在 `mockImplementation` 覆盖里出现的返回形状会让该覆盖报 **TS2345**（`Argument of type … is not assignable to parameter of type …`）。**正确修法是给初始实现加显式返回类型标注**（覆盖全部形状）——**不要**给初始实现加一个分支，那会改变其它用例的运行时行为（实测会打挂一个「插件未启用」用例）。
- [2026-09-22] **同一文件的多个 `edit` 不要放在同一个并行块里提交**：第二个 edit 会因第一个已改变文件内容而报「Could not find oldString」（或命中数变化）。**同文件编辑必须串行**；不同文件可以并行。

- [2026-09-22] **`legacy-tool-name-rewrite` 表只放「注册表已不认识、必须改名才能派发」的名字**：把仍是**运行期别名**的名字（如子代理工具的 `task`）放进去会改写 `incomingRequest.toolName`、改变沙箱派发路径，使工具**静默不执行**——实测 `task` 子会话不再创建（3 例权限继承单测 + `verify-task-tool-no-permission` 失败，而 typecheck 与其它单测全绿）。别名应交给运行期谓词（`isTaskToolName()`）判定，启用门禁侧的归一（`routes/tool-name-compat.ts`）只影响 enablement 检查、不影响派发。
- [2026-09-22] **删除生产者时必须同步清理消费方的断言**：移除 `assistant_event` 完成提醒（改为 synthetic 通知）后，3 个验收脚本的「父会话应持久化可见完成提醒」断言立刻陈旧并失败。改动生产者的同一批必须扫一遍 `verification/` 与 `__tests__/` 里断言该产物的位置。

- [2026-09-22] **删除表/模块前必须按「原始 SQL」而不只是 import 找消费方**：T-31 初版删掉 `task_parent_auto_resume_contexts` 表与唯一写入方时，唯一消费方 `task/task-parent-auto-decision.ts` 是**直接用 SQL 读该表**（`FROM task_parent_auto_resume_contexts`），既没有 import 也没有类型引用——只 grep 模块名会漏掉，结果是**自动决策路径静默退化**（读不到父上下文）。删除前必须：① grep 表名；② grep 模块名；③ grep 被删函数名；三者都清才算安全。
  **⚠️ 补充（同日复核发现）**：第 ③ 条**会随时间失效**——被删函数名可能被**新模块复用**：`noteManualSessionInteraction` 已由新模块 `task/task-wake-budget.ts` 重新导出（唤醒预算计数，与已退役的 auto-resume 计数是两套机制），此后按符号名 grep 会命中**无关的新代码**，既会误判「残留未清」、也可能反过来让人以为旧机制还在。因此**判残留以「表名 + 模块路径」为准，符号名只作线索**；结论必须回到调用点确认语义。
- [2026-09-22] **验收脚本「单独运行 exit 0」可能只是空跑**：`verification/verify-*.ts` 里存在**只导出函数、没有 `main()`/入口**的脚本（如 `verify-team-turn-rollback-internal-keys.ts` 只导出 `verifyInternalRequestKeyGuard()`）——单独执行只是加载模块后退出，**exit 0 不构成任何验证证据**。复核他人报告时须先确认脚本有真实入口，否则该条证据应判为无效；这类脚本要经其父脚本（如 `test:turn-rollback`）间接执行才有效。

### 全局重要记忆
- [2026-09-16] **agentdocs 归档必须「移动 + index 同步」成对完成**：只 `mv` 到 `done/` 而不改 `index.md`，会产生悬空链接与幽灵条目（实测 index 仅登记 8/83，另发现 1 个幽灵方案 + 10 个悬空 runtime 链接）。`runtime/` 属临时目录（`.gitignore`），归档后应按 cleanup-policy 清理；**清理保护规则**：活跃方案对应目录、`index.md` 引用目录、近 60 分钟被改动目录（并发会话）、大体积/备份/演示类，一律保留。
- [2026-09-16] 归档审计期间实证并发写入：另一会话正实时归档 `260916-终端面板-vscode布局对齐` 并改写本文件 → 对本文件必须「最后读、唯一字符串锚点替换、改完复验」，**不得整文件覆写**。
- [2026-09-15] **本仓可能同时有多个 Agent 会话并行写入**：实测存在 3 个长驻 `opencode` 进程 + 既有 `gateway dev`(tsx watch) + `vite --port 5199`，且 `apps/web`（`BrowserConsolePanel.tsx` / `NetworkWaterfall.tsx` / `BuiltInBrowser.tsx` 等）在实施期间被并发修改。因此：① 动手前先做并发探测（`ps` 看进程 + `find -mmin` 看改动）并避开争用文件域；② 绝不 `pkill`/`killall`，只按 PID 结束自己启动的进程；③ 严禁任何 git 回滚类指令，也不得"整理"无关的工作树修改。
- [2026-10-09] **agentdocs 清理整理约定（本轮定型）**：① 归档 = 移入 `done/` + 顶部归档说明 + 「归档全量索引」追加一行（三者同一步完成）；② runtime 清理判据沿用 P1–P4；有长期参考价值的产物（冻结契约 / 最终报告）可先迁 `done/` 再删目录；③ 「未完成与近期收口任务」区只放真实未完成/在途条目，完成即归位到「已完成的任务」区；④ 归档/清理后必须扫描 index 与归档文档内的相对链接（0 悬空），并核对「归档全量索引」计数与 `done/` 实际文件数一致；⑤ 若发现另一会话并发执行同一清理：**先停写 → 盘点双方已完成项 → 由用户定夺归属**；接手方用「锚点/脚本化原子替换 + 备份 + mtime 复验」续做，不静默覆盖对方。
- Claude Code 源码位置: `E:\01.Projects\OpenAWork\temp\claude-code-sourcemap\restored-src`
- 系统提示词构建参考: `src/constants/prompts.ts`
- 工具提示词参考: `src/tools/*/prompt.ts`
- 提示词总代码量: 2,785 行（截至 2026-08-14）

---

## 相关资源

### 外部参考
- Claude Code 源码库: `E:\01.Projects\OpenAWork\temp\claude-code-sourcemap\restored-src`
- 项目 CLAUDE.md: `E:\01.Projects\OpenAWork\CLAUDE.md`
- Claude Prompt Caching 文档

### 内部文档
- 提交规范: `docs/commit-convention.md`
- 设计规范: `packages/shared-ui/DESIGN-TOKENS.md`
- 工具提示词 README: `packages/agent-core/src/tools/prompts/README.md`

---

## 使用说明

本目录用于 OpenAWork 项目的 Agent 工作流管理和知识积累。

### 目录结构
```
.agentdocs/
├── index.md              # 本文件：知识入口（含「归档全量索引」与「项目记忆」）
├── workflow/             # 任务规划（持久化，提交到 git）
│   ├── done/             # 已完成任务归档（唯一归档位；根目录只留活跃/在途方案）
│   │   └── [YYMMDD-任务名].md
│   └── [活跃任务].md     # 仅"进行中 / 在途 / 待人工 gate"方案可留此；归档一律移入 done/
├── runtime/              # 执行协调（临时，.gitignore；收口后按 cleanup-policy 回收）
│   └── [任务]/
│       ├── master_plan.md
│       ├── agent_tasks/
│       └── results/
└── tasks/                # 任务工具会话账本（临时，.gitignore，非本流程维护）
```

### Git 配置
请确保 `.gitignore` 包含：
```
.agentdocs/runtime/
**/.agentdocs/tasks/
```

### 更新记录
- 2026-08-14: 完成工具提示词系统核心实施，归档到 done/
- 2026-08-14: 创建工具提示词系统优化任务，完成详细规划
- 2026-09-16: **归档审计**——补归档 8 个已完成方案（→ `done/`，累计 83）、补齐 index 登记、删除幽灵条目 `260814-migrate-opencode-llm-library`、修复全部悬空链接、清理 53 个 runtime 残留目录（62 → 9）
- 2026-09-16: **批量归档（用户决定）**——`workflow/` 根目录 5 个历史方案（`250109` / `250815` / `260704` / `260706` / `260814`）全部归档并**直接删除文件**；未做项统一标注「用户决定放弃」；`260704` 顺带纠正 2 项历史误标（T-W3-04 / T-W6-07 实已完成）；修复 3 处外部文档悬空引用。`workflow/` 根目录自此不再保留 .md，方案一律落 `done/`
- 2026-09-21: **纠正两处待办误判并沉淀记忆**——经实证，`opencode-llm` error 模块「Effect 4.0 迁移」与 `skill-registry` 「签名校验」**均不是待办**（详见「已知陷阱补充」2026-09-21 条）；据此在「架构决策」新增 2 条（放弃/延后签名流水线 + 记录技能安装链路的真实短板），避免后续会话据 TODO 字面量再次将其列为 P0
- 2026-09-22: **子代理对标 opencode 改造（已交付）沉淀记忆**——「架构决策」新增 4 条（单通道交付 = synthetic + 显式唤醒 / 本仓原先无「不落用户轮跑一轮」能力及解法 / synthetic 角色契约含 `description`+`metadata` 与可见性规则 / **Web 渲染注入内容时扩群组协议而非扩 `ChatMessage.role`**）；「已知陷阱」新增 9 条（web vitest mock `shared-ui`、`shared` 的 `dist` 解析与 CI 构建顺序、TS interface 无隐式索引签名、zod `.transform()` 使 `.shape` 失效、内部键守卫两处盲区、验收脚本全局计数断言假失败、`check:fastify-alignment` 判定机制、`vi.fn` 初始实现决定推断类型、同文件编辑须串行）。方案见 `workflow/done/260922-子代理对标opencode改造方案.md` + 附录 A。
- 2026-09-22: **该方案收口（T-32 + T-30 + 归档）**——① **T-32 补回自动唤醒预算**（关闭开放问题 Q3 / 风险 R-12）：T-31 删除旧计数器后唤醒路径**无任何上限**，而唤醒是事件驱动的，被唤醒的父会话若再委派后台子代理即形成**无界自激**；新增 `task/task-wake-budget.ts`（上限 10，与旧值一致），由 `deliverTaskCompletion` 在**真正要唤醒时**消费，耗尽则**只投递不唤醒**（通知已落库 ⇒ 不丢信息），`routes/stream.ts` 仅在**非网关内部请求**时重置计数。② **T-30 三视口验收以组件级真实浏览器通过**（真实 Chromium，61 断言 × 3 视口）：新建可复现资产 `apps/web/harness/`；**推翻了此前「组件级也不可行」的判定**——该判定把「需要桌面端浏览器工具」当成了必要条件，实际仓库自带 Playwright + Chromium。③ **方案归档** → `workflow/done/`，`AGENTS.md` 架构说明新增「子代理结果交付（单通道）」条目。④ **收口自查又发现 1 处真实问题（SR-11）并修**：两条验收脚本断言全过但退出码 1——同步唤醒启动的父会话后台流与脚本收尾竞态（关库后 flush 报 `Database has closed`）；已按 `verify-task-tool-auto-run` 既有隔离手法（父会话 `state_status='paused'`）修复，并沉淀为已知陷阱。**唯一未覆盖**：端到端变体（`AI_API_KEY` 为空的环境阻塞，非待办）。
- 2026-09-24: **插件/技能/MCP 管理界面重构（已交付）沉淀记忆**——「架构决策」新增 1 条（管理面重构三条硬约束：单一数据 hook / shared-ui props 先兼容后重写 / 配置+状态合并单列表）；「已知陷阱补充」新增 3 条（harness 容器必须 `minmax(0, 1fr)`、`:focus-visible` 断言需先建立键盘模态、同名按钮导致选择器歧义）。方案与三视口验收见 `workflow/done/260924-插件技能MCP管理界面重构.md` + `apps/web/harness/verify-plugin-manager-3viewports.ts`（52 断言 × 3 视口）。
- 2026-10-09: **归档同步与 runtime 清理**——① 渠道收尾清理第五批最终版入档（覆盖 `done/` 旧版，T-05/T-06 已勾选）；② 四域总览文档更新最终状态（Phase 2/3/4 全部交付）并移入 `done/`；③ 清理 5 个已完成/终止任务的 runtime 残留（260706 / 260921-GUI / 260921-多模态 / 260923-后台任务常驻入口 / 260923-后台任务统一管理面板）；保留 260922（含记忆同步 final_output）、260915/260916（index 活链接）与全部活跃任务 runtime（opencode-v2 / 移动端图片查看器 / desktop-dynamic-island）。
- 2026-10-09: **清理整理（续；接手并发会话剩余）**——① `260921-多模态媒体引用通路`（已终止）与 `260922-pnpm全量迁移bun`（已交付）归档 `done/`；② 新增「归档全量索引（workflow/done/）」：**全量 118 条**一行一条，修复原 67 条无检索入口；③ 「未完成与近期收口任务」区 8 条已完成/已终止条目归位至「已完成的任务」区（章节去掉「（明细）」）；④ `.agentdocs/tasks/` 旧账清理：删除全终态且 >14 天未更新的 **156** 个文件（532 → 376），清单备档 `done/261009-agentdocs清理整理.tasks-cleanup-list.md`；⑤ runtime 保留决定维持（260915 / 260916 / 260922 不迁不删）；⑥ 本清理方案归档 `done/261009-agentdocs清理整理.md`。
- 2026-10-26: **方案归档与文档修复**——① `261013-opencode-llm`（46✅/3⚪/0 遗留）、`261009-tool-sandbox`（7540→1328 行）、`261009-desktop-dynamic-island`（T-14 真机验证遗留）归档 `done/`，并归位「已完成的任务」区；② 从 `8f819037^` 恢复被误删的 `260921-ChatPage组装层瘦身方案.md` 与 `260921-移动端图片查看器方案.md`（二者仍活跃：前者未达 1500 行、数据流重构未开始；后者代码完成待真机 T-13/T-17）；③ 未完成区登记 `261020-浏览器实时诊断`（T-06/T-07 未完成）；④ 回填 `docs/superpowers/plans/2026-07-23-provider-catalog-expansion.md` 全部勾选（代码核实 11 平台 + discover/import + UI + 测试已落地）；⑤ 归档索引 **121 条 = `done/` 121 文件**，index 相对链接 **0 悬空**。
