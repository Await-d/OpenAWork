# OpenAWork — 项目规则入口

本文件供 Claude Code 定位项目约定。以根 AGENTS.md 和目标目录内更具体的 AGENTS.md 为规则来源，按当前任务读取相关文档与代码。

- 所有用户对话使用中文，并保留用户明确要求的输出格式、范围和语气。
- 系统与开发者指令优先于用户指令；用户当前明确要求优先于技能中的一般流程和项目默认约定。遵守安全、权限、数据完整性及下游兼容约束。
- 删除数据、修改凭证或权限、付款、对外发布和其他不可逆操作遵循适用的确认与授权边界。用户已明确授权的操作无需重复确认。
- 只读参考目录 `.evidence/` 不得编辑。Git 回滚和其他会丢弃数据或改写历史的操作，须先取得用户对具体操作的明确书面授权。
- TypeScript 遵循 strict + NodeNext，使用 .js 导入扩展名和 import type；不使用 any、TS 抑制注释、CommonJS 或空 catch。有明确领域语义时使用项目自定义错误类（`src/error/`），异步错误按调用边界传播，Zod 错误按项目边界处理。
- workspace 包使用 `@openAwork/` scope，公开导出经 `src/index.ts`，消费者不直接依赖内部模块路径；新增包时遵循现有 package name、exports 与 workspace 入口约定；提交格式和发布触发规则以 docs/commit-convention.md、当前 hooks 与 CI 为准。
- 按影响范围运行测试和检查。提交或推送时遵循当前 hooks 与 CI 门禁，不对无关改动重复跑全量命令。未经用户明确授权，不执行 Git 回滚、提交、推送或其他破坏性操作。

常用入口：

- 项目结构、架构约束与常用命令：`AGENTS.md`
- Web 约定：`apps/web/AGENTS.md`
- Web 设计基线：`DESIGN.md` 与 `DESIGN.openawork.md`
- 共享 UI：`packages/shared-ui/AGENTS.md` 与 `packages/shared-ui/DESIGN-TOKENS.md`
- 后端：`services/agent-gateway/AGENTS.md`
- 桌面端：`apps/desktop/AGENTS.md`
- 移动端：`apps/mobile/AGENTS.md`
- Commit 规范：`docs/commit-convention.md`
