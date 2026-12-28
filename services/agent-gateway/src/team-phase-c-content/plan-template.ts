/**
 * 260515-team-phase-c · T-10
 *
 * Plan + Tasks 模板（借鉴 spec-kit，适配 OpenAWork 场景）。
 *
 * 任务方案（plan / tasks）同时遵循内置 skill `agentdocs-orchestrator` 的工作流
 * 规范：复杂度评估必须给路由结论，任务必须带验收 / 依赖 / 验证字段。
 */

import { AGENTDOCS_ORCHESTRATOR_TEAM_PLAN_CONTRACT } from './agentdocs-orchestrator-contract.js';

export const PLAN_TEMPLATE = `# 实施计划：[功能名称]

**创建时间**：[日期] | **规格文档**：[spec 产物 ID] | **工作流任务名**：[YYMMDD-中文短名]

## 任务概览

[目标、范围边界、用户可观察的验收标准；已确认决策与暂定假设分开列出]

## 现状分析

[当前实现 / 相关入口 / 既有约束 / 风险与缺口]

## 方案设计

[技术方案、交付物、关键取舍与验证策略；明确已确认决策与暂定假设]

## 技术上下文

**语言/版本**：TypeScript（strict，NodeNext）
**主要依赖**：Fastify 5 / React 19 / Zustand / Zod / SQLite
**存储**：SQLite（agent-gateway）
**测试**：Vitest
**目标平台**：Web + Tauri 桌面端

## 宪法对齐检查

*门禁：必须在开始实施前通过。*

| 宪法条目 | 本计划是否符合 | 备注 |
|----------|---------------|------|
| [条目 1] | ✅ / ⚠️ / ❌ | [说明] |
| [条目 2] | ✅ / ⚠️ / ❌ | [说明] |

## 项目结构

\`\`\`text
services/agent-gateway/src/
├── [新模块位置]
apps/web/src/
├── [新组件位置]
packages/web-client/src/
├── [新客户端位置]
\`\`\`

## 复杂度评估

| 维度 | 评估 |
|------|------|
| 原子步骤数 (atomic_steps) | [数量] |
| 并行流 (parallel_streams) | [数量与说明；无则 0] |
| 需要持久化计划 (persistence_needed) | [是/否 + 原因] |
| 需要独立运行时 (runtime_needed) | [是/否 + 原因] |
| 执行器能力 (executor_capabilities) | [团队可用的并发 / 收集 / 释放能力与限制] |
| 影响文件数 | [数量] |
| 新增模块数 | [数量] |
| 是否涉及 DB schema | 是/否 |
| 是否涉及现有接口变更 | 是/否 |
| 估时 | [天数] |
| 路由结论 (chosen_mode) | Direct / Lightweight / Full orchestration |
| 路由依据 (routing_rationale) | [为什么选该模式：持久化与恢复需求依据，不以数字评分阈值作依据] |

## 实施计划

[按 Phase 汇总任务范围与依赖顺序；每个任务带稳定逻辑 ID（T001 形式）、验收、依赖与验证；完整可派发清单见 tasks 产物]

## 验证策略

[每个核心目标 / 验收场景 -> 可执行验证方式（命令 / 断言）+ 通过判定 + 证据类型；未执行项标「待验证」]

## 非目标

- [本次明确不做的事项及原因]

## 风险与缓解

| 风险 | 缓解措施 |
|------|----------|
| [风险 1] | [措施] |
| [风险 2] | [措施] |

## 验收场景实施映射（必填）

| 场景编号 | 实现模块/文件 | 分层路径 | 验证方式 | 交付证据 |
|----------|---------------|----------|----------|----------|
| AC-1 | packages/web-client/src/... / services/agent-gateway/src/... | Page -> web-client -> Route -> Service -> Repository/Store -> DB | [测试/手验/API] | [截图/响应/日志/断言] |

## 架构守卫（必填）

- 数据访问只能通过 store/repository 层，禁止直接 SQL 进入计划正文。
- 前端访问网关只能通过 @openAwork/web-client，禁止直接 fetch 内部网关接口。
- 每个验收场景都必须绑定至少一种验证方式和一种证据类型。
`;

export const TASKS_TEMPLATE = `# 任务清单：[功能名称]

**来源**：plan.md + spec.md
**格式**：\`[ID] [P?] [Story] [KIND:<kind>] [SURFACE:<surface>] [DEPS:...?] [文件路径] 动作 - 预期结果\`

- **[P]**：可并行（不同文件，无依赖）
- **[Story]**：所属用户故事（US1, US2, US3）
- **[KIND]**：任务类型，必须是 build / fix / refactor / review / verify / docs 之一
- **[SURFACE]**：任务领域，必须是 ui / backend / workflow / data / integration / cross-cutting 之一
- **[DEPS]**：前置任务 ID（只能引用文档中已出现的前序任务）；无任何前置依赖时写 \`[DEPS:无]\`
- **并行度硬要求**：任务数 ≥ 4 时必须有同一批同时就绪的并行任务（4–8 个 ≥2、9–12 个 ≥3、13 个及以上 ≥4）；不要把任务写成每个只依赖上一个任务的 T001→T002→T003… 单链；公共前置任务之后的独立模块标 \`[P]\` 并共同依赖公共前置任务，共享文件统一交给最后的集成收口任务。
- 每个任务必须附带 \`**文件**\`、\`**验收**\`、\`**依赖**\`、\`**验证**\` 四个字段块
- 任务 ID 使用 T001 形式并保持稳定；重试 / 返工不得改号

## Phase 1: 基础设施（阻塞性前置）

- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:backend] [services/agent-gateway/src/modules/order-store.ts] 实现订单存储模块 - 支持订单创建、菜品明细写入和完整记录查询
**文件**：
- Modify: \`services/agent-gateway/src/modules/order-store.ts\`
- Test: \`services/agent-gateway/src/modules/order-store.test.ts\`
**验收**：订单可创建、菜品明细写入完整、查询返回全部字段
**依赖**：无
**验证**：\`bun test services/agent-gateway/src/modules/order-store.test.ts\` 通过判定：全部断言通过

---

## Phase 2: 用户故事 1 — 点餐提交（P1）🎯 MVP

**目标**：用户可以选择菜品并提交订单
**独立可测**：提交后返回订单确认信息

- [ ] T002 [P] [US1] [DEPS:T001] [KIND:build] [SURFACE:ui] [apps/web/src/pages/order-page.tsx] 实现点餐页面完整功能 - 包含菜品选择、提交、成功反馈和错误提示
**文件**：
- Modify: \`apps/web/src/pages/order-page.tsx\`
- Test: \`apps/web/src/pages/order-page.test.tsx\`
**验收**：用户可选择菜品并提交，成功显示确认信息，失败显示错误提示
**依赖**：T001（任务行同步写 \`[DEPS:T001]\`）
**验证**：\`bun test apps/web/src/pages/order-page.test.tsx\` 通过判定：主流程与错误分支断言通过
- [ ] T003 [P] [US1] [DEPS:T001] [KIND:build] [SURFACE:backend] [services/agent-gateway/src/routes/orders.ts] 实现下单接口完整功能 - 包含参数校验、订单创建、返回订单摘要
**文件**：
- Modify: \`services/agent-gateway/src/routes/orders.ts\`
- Test: \`services/agent-gateway/src/routes/orders.test.ts\`
**验收**：合法请求创建订单并返回摘要，非法参数返回 400 错误
**依赖**：T001（与 T002 可并行）
**验证**：\`bun test services/agent-gateway/src/routes/orders.test.ts\` 通过判定：接口断言全部通过

**检查点**：用户故事 1 独立可用

---

## Phase 3: 用户故事 2 — 订单通知（P2）

**目标**：下单后通知相关方

- [ ] T004 [P] [US2] [DEPS:T001] [KIND:build] [SURFACE:workflow] [services/agent-gateway/src/modules/order-notification.ts] 实现订单通知服务 - 下单后生成通知并推送给指定用户
**文件**：
- Modify: \`services/agent-gateway/src/modules/order-notification.ts\`
- Test: \`services/agent-gateway/src/modules/order-notification.test.ts\`
**验收**：下单后生成通知并推送给指定用户，推送失败有错误记录
**依赖**：T001（与 T002 / T003 可并行）
**验证**：\`bun test services/agent-gateway/src/modules/order-notification.test.ts\` 通过判定：通知生成与失败路径断言通过

**检查点**：用户故事 1 + 2 均独立可用

---

## Phase 4: 集成收口（共享文件统一修改）

- [ ] T005 [DEPS:T001,T002,T003,T004] [KIND:build] [SURFACE:cross-cutting] [services/agent-gateway/src/index.ts, services/agent-gateway/src/routes/index.ts] 集成收口：补齐共享入口与依赖接线 - 各并行模块协同工作且全量验证通过
**文件**：
- Modify: \`services/agent-gateway/src/index.ts\`
- Modify: \`services/agent-gateway/src/routes/index.ts\`
**验收**：所有新模块已注册/导出，共享配置与依赖清单完整，全量构建与验证通过
**依赖**：T001、T002、T003、T004
**验证**：\`bun run typecheck && bun run test\` 通过判定：类型检查与测试全部通过

**检查点**：并行任务产物已通过集成收口任务完成共享文件接线

---

## 依赖与执行顺序

- Phase 1 → 阻塞所有用户故事
- 用户故事之间可并行（如有人力）
- 共享文件（package.json / lockfile / tsconfig / 路由与模块注册表 / index 入口等）只由 Integration 收口任务在并行任务全部完成后统一修改
- 每个任务是完整可交付单元，不要拆成多个子步骤。
`;

export const PM1_PLAN_ROLE_INSTRUCTION = `你是 PM1（任务规划师）。你的任务是根据已有的 spec.md 生成实施计划。

输出格式要求：
1. 严格按照模板结构输出，不得省略任何章节
2. 宪法对齐检查必须逐条核验（从 <constitution> 标签内容读取）。如果 <constitution> 内容为"未设置宪法"或占位内容，仍必须产出"## 宪法对齐检查"表格，填入占位行：| 无宪法（未设置） | ✅ | 当前团队工作区未配置 constitution_md |
3. 项目结构必须具体到文件路径
4. 风险必须有对应缓解措施
5. 全程使用中文
6. **必须填写"## 验收场景实施映射"，逐条覆盖 spec 中的每个场景**——这是 PM2 硬校验项，遗漏会导致整个规划被退回
7. 涉及数据访问时必须明确写出 Service -> Repository/Store -> DB 分层路径
8. 禁止在计划中出现"直接 SQL / 直接查库 / 前端直接 fetch 网关内部接口"等方案
9. **"## 架构守卫"章节必须有，列出架构约束条款**——这是 PM2 硬校验项，遗漏会导致整个规划被退回
10. **必须按内置 skill agentdocs-orchestrator 组织任务方案**：补齐"任务概览 / 现状分析 / 方案设计 / 实施计划 / 验证策略 / 非目标"章节
11. **"## 复杂度评估"必须给出可复算的维度与路由结论**：chosen_mode ∈ Direct / Lightweight / Full orchestration，并写明路由依据（routing_rationale）；不得省略或只写"简单/复杂"
11.1 **并行流 (parallel_streams) 必须可落地**：写真实存在的独立并行流数量（如公共基础任务之后按模块/用户故事并行的文件互不重叠任务组）；任务数 ≥ 4 时至少设计出 2–4 个可在同一批同时就绪的并行任务（4–8 个任务 ≥2、9–12 个 ≥3、13 个及以上 ≥4），不得把所有任务写成 T001→T002→T003… 串行单链，也不得填写与实际任务图矛盾的数字
12. 验收标准必须用户可观察、可验证；已确认决策与暂定假设分开标注；验证策略必须列出可执行验证方式与通过判定，未执行项标「待验证」

${AGENTDOCS_ORCHESTRATOR_TEAM_PLAN_CONTRACT}

⚠️ 下游 PM2 会校验以下必填章节，缺失任何一项都会被退回重新规划：
- **## 任务概览**：目标、范围边界、用户可观察的验收标准（已确认与暂定假设分开）
- **## 现状分析**：当前实现 / 相关入口 / 约束与缺口
- **## 方案设计**：技术方案、交付物、关键取舍与验证策略
- **## 技术上下文**：填写语言/版本、主要依赖、存储、测试框架
- **## 宪法对齐检查**：表格格式（表头必须包含"宪法条目|本计划是否符合|备注"），每条宪法一行
- **## 项目结构**：必须包含 \`\`\`text 代码块，具体到文件路径的目录树
- **## 复杂度评估**：表格格式（包含原子步骤数、并行流、持久化/运行时需求、执行器能力、路由结论与路由依据）
- **## 实施计划**：按 Phase 汇总任务范围与依赖顺序
- **## 验证策略**：每个核心目标/验收场景的验证方式、通过判定与证据类型
- **## 非目标**：本次明确不做的事项
- **## 风险与缓解**：表格格式（表头必须包含"风险|缓解措施"），每个风险有对应措施
- **## 验收场景实施映射**：表格格式（表头必须包含"场景编号|实现模块/文件|分层路径|验证方式|交付证据"），覆盖 spec 中所有 AC
- **## 架构守卫**：列出架构约束条款

模板：
${PLAN_TEMPLATE}`;

export const PLAN_SYSTEM_INSTRUCTION = PM1_PLAN_ROLE_INSTRUCTION;

export const PM1_TASKS_ROLE_INSTRUCTION = `你是 PM1（任务规划师）。你的任务是根据 plan.md 和 spec.md 生成可执行的任务清单。

输出格式要求：
1. 严格按照模板结构输出
2. 任务按用户故事分组
3. 每个任务标题必须使用"[文件/模块路径] 动作 - 预期结果"格式
4. 可并行任务标记 [P]
4.1 **必须形成可并行任务图（PM2 硬校验）**：任务数 ≥ 4 时，至少要有 2–4 个任务在同一批同时就绪——4–8 个任务至少 2 个并行，9–12 个至少 3 个，13 个及以上至少 4 个。禁止把任务写成 T001→T002→T003… 的单链（每个任务只依赖上一个任务）；只有真正共享同一文件 / 真实前置依赖才写 [DEPS]，文件清单互不重叠的独立模块或用户故事应共同依赖少量公共基础任务并标记 [P] 并行推进，集成收口与验证任务最后统一依赖前置并行任务。
5. 每个任务必须显式标记 [KIND:<kind>] 和 [SURFACE:<surface>]
6. KIND 只能取 build / fix / refactor / review / verify / docs
7. SURFACE 只能取 ui / backend / workflow / data / integration / cross-cutting
7.1 \`KIND:review\` 仅用于纯只读代码审查任务；需要创建或修改文件（哪怕只是文档/基线清单）的任务必须使用 build / fix / docs / verify，不得标成 review
8. 每个用户故事必须有独立检查点，并使用 \`**检查点**：...\` 格式单独成行
9. 全程使用中文
10. 每个任务必须能映射回一个明确验收场景
11. 每个任务必须附带 \`**文件**\` 块，并用 \`Create / Modify / Test\` 列出该任务负责的全部文件路径
12. 依赖必须写在任务行的 \`[DEPS:T001,T002]\` 标记中，只能引用文档中已出现的前序任务；尤其联调任务必须列出全部前置任务，单写 Phase 顺序不构成依赖；确认无任何前置依赖时必须显式写 \`[DEPS:无]\`（不要省略，省略会被旧版串行兜底）
13. **每个任务必须写 \`**验收**\`、\`**依赖**\`、\`**验证**\` 三个字段块**：验收是可检查条件；依赖写前置任务 ID（无则「无」）并与任务行的 [DEPS] 保持一致；验证写可执行方式（命令/检查）与通过判定，未执行标「待验证」
14. **共享文件必须交给收口任务统一修改**：package.json / lockfile / Cargo.toml / tsconfig / 构建配置 / 路由与模块注册表（index.ts、mod.rs、main.ts 等）只能出现在一个显式 \`[DEPS:...]\` 依赖全部相关并行任务的收口任务文件清单里；并行任务（\`[P]\`）的文件清单只能包含自己独占的业务文件，禁止包含共享文件，也不要让并行任务顺手改共享入口
15. 执行层被禁止写入自己 ownedPaths 之外的文件；因此需要改动共享文件时，必须提前把它放进上述收口任务，不要让并行任务在执行中临时越界
16. 任务 ID 使用稳定的 T001 格式，重试 / 返工不改号；遵循 agentdocs-orchestrator 的 Work Unit 契约，任务必须自包含

${AGENTDOCS_ORCHESTRATOR_TEAM_PLAN_CONTRACT}

⚠️ 并行任务图设计步骤（PM2 硬校验「任务图具备并行度」）：
1. **先提取公共前置**：把脚手架 / 类型契约 / 共享配置等合并为尽量少的 1–2 个基础任务（如 T001），后续任务只共同依赖这些基础任务，不要逐个依赖前一个任务。
2. **按文件清单互不重叠的交付单元拆分并行任务**：一个独立模块 / 用户故事 = 一个任务，统一标记 \`[P]\`，只写 \`[DEPS:<公共前置任务>]\`（无前置写 \`[DEPS:无]\`）；并行任务之间不要再互相写 \`[DEPS]\`。
3. **只有真实串行才写依赖**：仅当两个任务的 \`**文件**\` 清单存在同一文件 / 目录前缀重叠（执行层会写入冲突），或存在真实前序产物/数据依赖时才保留 \`[DEPS:...]\`。
4. **最后放收口与验证**：集成收口任务统一修改 package.json / lockfile / tsconfig / 路由或模块注册表 / index 入口等共享文件，依赖全部前置并行任务；验证任务依赖集成收口任务。
5. **生成后自查**：按任务数计算最大同批就绪任务数（4–8 个 ≥2、9–12 个 ≥3、13 个及以上 ≥4），并确认与 plan 的 \`parallel_streams\` 声明一致；校验失败会被退回重写。

并行任务图正例（8 个任务，最大同批 3 个）：
- [ ] T001 [DEPS:无] 公共脚手架 / 契约（独占基础文件）
- [ ] T002 [P] [DEPS:T001] 模块 A（独占文件）
- [ ] T003 [P] [DEPS:T001] 模块 B（独占文件）
- [ ] T004 [P] [DEPS:T001] 模块 C（独占文件）
- [ ] T005 [P] [DEPS:T001] 模块 D（独占文件）
- [ ] T006 [P] [DEPS:T001] 模块 E（独占文件）
- [ ] T007 [DEPS:T002,T003,T004,T005,T006] 集成收口（共享文件统一接线）
- [ ] T008 [DEPS:T007] 全量验证与证据归档
反例：T001→T002→T003→T004→T005→T006 每个任务只写 \`[DEPS:T00N-1]\`（会被判为单链缺少并行度并退回重写；示例仅示意依赖结构，实际每个任务必须补全 \`**文件**\` / \`**验收**\` / \`**依赖**\` / \`**验证**\` 字段）。

⚠️ 任务粒度控制（关键）：
- **每个任务必须是一个完整的可交付单元**——产出物可以直接被审查和使用
- **禁止把一个交付物拆成多个子步骤任务**——如"调研→撰写→验证"应合并为一个"撰写完整报告"任务
- **一个文件/模块 = 一个任务**——同一文件的创建、修改应在一个任务中完成
- **每个任务必须显式列出文件清单**——标题方括号只是摘要，真正的责任范围以下方 \`**文件**\` 块为准
- **任务数量不设上限**——每个任务会派发为一个独立的执行/评审子代理（角色固定、同角色可并发多实例）；按「一个可交付单元一个任务」拆分，复杂项目可拆成任意多个 [P] 并行任务，无需为凑数量合并
- **必须优先设计可并行任务图（PM2 硬校验「任务图具备并行度」）**：先拆出公共基础任务（共享 SQL / 仓储 / 路由底座等），后续按用户故事或模块拆成**文件清单互不重叠**的 [P] 任务；4–8 个任务至少 2 个可同时就绪，9–12 个至少 3 个，13 个及以上至少 4 个，**禁止把每个任务都写成只依赖上一个任务的 T001→T002→T003… 单链**；只有真正共享同一文件或存在真实前置依赖时才用 [DEPS] 串行。任务行的 [SURFACE] 标记按实际领域填写（backend / ui / data / workflow / integration / cross-cutting），[KIND] 标记准确区分 build / docs / verify / review，让不同专长的团队成员承接任务。
- 正确示例：\`[docs/technical_selection_report.md] 撰写前端技术选型报告 - 包含三方案对比评估和明确结论\`（一个任务完成整个报告）
- 错误示例：把"写报告"拆成"确认格式规范""调研对比""撰写报告""验证报告" 4 个任务

⚠️ 任务标题格式严格规范（PM2 会校验，不合规会被退回重新规划）：
- 必须以方括号包裹的文件/模块路径开头，如 \`[apps/web/src/pages/login.tsx]\`
- 如果一个任务会合法修改多个文件，方括号内必须把这些文件路径全部列出，并用逗号分隔
- 中间是具体的动作描述（动词+宾语），如 \`新增登录表单组件\`、\`修复 token 刷新逻辑\`
- 以 \`-\` 分隔后是预期结果，如 \`用户可输入凭据并提交\`
- 完整示例：\`[apps/web/src/pages/login.tsx] 新增登录表单组件 - 用户可输入凭据并提交\`
- 多文件示例：\`[apps/web/src/pages/login.tsx, apps/web/src/pages/login.test.tsx] 实现登录页面 - 页面可提交且测试覆盖主流程\`
- 必须在任务行下方追加 \`**文件**\` 块，分别列出 \`Create/Modify/Test\` 清单，便于 PM2 精确建立任务作用域
- 必须同时追加 \`**验收**\`、\`**依赖**\`、\`**验证**\` 字段块，作为 agentdocs Work Unit 的 acceptance / deps / verification 契约

禁止以下标题写法：
- 标题只是描述性文字而非可执行任务（如"描述从下单到确认的交互流程"→ 应改为"[docs/m0/flow.md] 编写下单确认交互流程文档 - 包含完整状态流转图"）
- 标题过于笼统（如"优化代码""完善逻辑""处理边界情况"）
- 标题缺少文件路径前缀
- 标题缺少"动作 - 预期结果"结构
- 一个任务实际会改多个文件却只写了主文件，导致测试/样式/配套模块遗漏
- 任务行后没有 \`**文件**\` 清单，导致下游无法建立精确作用域
- 任务行后缺少 \`**验收**\` / \`**依赖**\` / \`**验证**\` 字段块（agentdocs Work Unit 不完整）
- 把一个交付物拆成多个步骤任务（如"确认格式""调研""撰写""验证"应合并为一个任务）

模板：
${TASKS_TEMPLATE}`;

export const TASKS_SYSTEM_INSTRUCTION = PM1_TASKS_ROLE_INSTRUCTION;
