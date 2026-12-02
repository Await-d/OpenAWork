# 内置提示词清单与质量评测

本文说明网关内置提示词与静态角色提示词的登记、版本指纹、离线回归与真实模型效果评测流程。

## 范围与入口

静态清单位于 `services/agent-gateway/src/prompt/built-in-prompt-catalog.ts`。`BUILT_IN_PROMPT_CATALOG` 登记主对话固定提示词，`BUILT_IN_ROLE_PROMPT_CATALOG` 登记实际运行的静态角色与专用提示词；`BUILT_IN_PROMPT_CATALOG_BY_ID` 是包含两者的全量索引。每项包含稳定 id、版本、用途、`文件路径#导出符号` 来源定位及 SHA-256 指纹。当前全量目录包括：

- `dialogue.clarify`、`dialogue.coding`、`dialogue.programmer`：三种对话模式。
- `shared.*`：指令优先级、执行纪律、模式回流、agentdocs 计划交接。
- `system.*`：工具输出引用读取、工具调用纪律、flat/legacy 搜索路由、LSP 指引与 YOLO 提醒。
- `system-agent.*`：17 个 system builtin Agent。
- `resource-agent.*`：14 个实际集成的 resource Agent；reference-only Agent 不进入运行时清单。
- `channel-soul.*`：6 个内置 channel SOUL。
- `team-workflow-role.*`：reception / pm1 / pm2 / executor / reviewer 五层共享角色合同。`workflow-resolver.ts` 的模板执行 adapter 只在 `OPENAWORK_TEAM_WORKFLOW_DRIVEN=1` 时使用；`role-adapter.ts` 的能力摘要 adapter 也引用同一份角色合同，但仍有不同运行用途。
- `internal.*`：18 个内部专用提示词，覆盖 reception router / interaction-agent / 编排深度 / orchestrator 路由、Constitution Check 与 plan 修订、Spec/Quality Review、planning investigation 与收尾、PM1 spec/plan/tasks、handoff executor/reviewer 协议、dispatch 规划/执行、session title。interaction-agent 与 planning investigation 按稳定占位符登记；运行时参数由调用方填入。

截至 2026-11-30，目录有 14 个主对话/系统策略记录和 60 个角色/专用记录，共 74 条。当前离线评测集有 34 条行为场景和 1 条负向控制；它是代表性契约集，并非每个目录条目各有一个模型效果用例。

清单不是所有运行时 system 内容的总表。用户自定义 Agent / SOUL 与保存的提示词覆盖、每轮请求/会话动态上下文、工作区规则、团队动态指令栈、技能正文、压缩阶段提示属于动态/独立生命周期，不以固定内容 hash 冒充静态版本。Skills / commands 是能力指引资产，不与 Agent 角色混算。**提示词不授予权限**：实际工具可用性与副作用权限仍由 runtime capability、工具可见性与 permission policy 决定。

## 修改提示词的流程

1. 先确认提示词的消费路径、模式适用范围与上下游覆盖优先级，不只改文案源文件。
2. 若提示词行为发生变化，在 `built-in-prompt-evaluation-cases.ts` 添加或调整代表性场景；至少验证期望约束出现、冲突/错误约束不出现。只改措辞且行为不变时也要跑现有评测。
3. 有意修改静态清单中的提示词时，在对应 `definePrompt(...)` 条目显式传入递增后的版本，并同步更新 `BUILT_IN_PROMPT_BASELINES`（主对话）或 `BUILT_IN_ROLE_PROMPT_BASELINES`（角色目录）的版本与 SHA-256。hash 是 UTF-8 文本的精确摘要；格式或标点变化也会改变指纹。不得只更新 hash 而跳过行为用例审查。
4. 执行提示词定向测试及网关类型检查：

   ```bash
   bun run --filter @openAwork/agent-gateway test:unit -- \
     src/__tests__/prompt/built-in-prompt-catalog.test.ts \
     src/__tests__/prompt/built-in-prompt-evaluation.test.ts \
     src/__tests__/handoff/workflow-role-prompt-contract.test.ts \
     src/__tests__/handoff/planning-investigation.test.ts \
     src/__tests__/handoff/reception-router.test.ts \
     src/__tests__/handoff/review-aggregator-readiness-classification.test.ts \
     src/__tests__/prompt/dialogue-mode-prompts.test.ts \
     src/__tests__/routes/system-prompt-chain-order.test.ts
   bun run --filter @openAwork/agent-gateway typecheck
   ```

5. 在变更说明中列出提示词 id、旧/新版本、行为变化、用例结果和未评估风险。

## 离线回归能证明什么

`built-in-prompt-evaluation-cases.ts` 是固定、无 Provider 依赖的提示词契约集。当前执行器检查关键行为证据片段是否存在、禁止片段是否意外出现，并给出缺失/冲突项和覆盖分数；负向控制用例用于验证评分器能拒绝不满足条件的提示词。

这些用例**不能证明模型会服从提示词**，不能评估回答质量、工具调用正确率、鲁棒性或不同模型之间的差异。它们的用途是以低成本捕获提示词删除/模式串线/工具路由退化等回归。不要把分数称作模型效果分数。

## 真实模型 A/B 评测流程

需要评价实际效果时，使用相同模型与推理参数、相同工具面、固定测试集和相同评分标准，对比旧/新提示词。测试输入要覆盖正常、边界与冲突场景；可能触发副作用的工具调用必须使用安全沙箱或模拟器。至少记录：

| 字段     | 记录内容                                                                 |
| -------- | ------------------------------------------------------------------------ |
| prompt   | 提示词 id、版本、SHA-256、组装槽位及其他动态上下文版本                   |
| model    | Provider、model id、temperature/top-p、工具面与运行日期                  |
| dataset  | 用例 id、用户输入、预期行为、是否涉及边界/冲突                           |
| result   | 输出、工具调用轨迹、成功/失败、token 与延迟                              |
| score    | 指令遵循、任务完成度、工具选择正确率、无效重试率、安全边界、人工复核结果 |
| decision | 对比基线、回归项、采纳/拒绝理由与后续行动                                |

效果结论需由预先约定的 rubric 给出；对主观评分建议盲评并由人工复核。更换模型/工具定义/其他系统提示词时应单独标注变量，不能将变化归因于单一提示词。

## 当前离线场景

固定场景位于 `services/agent-gateway/src/__tests__/prompt/built-in-prompt-evaluation-cases.ts`，包括对话模式/工具路由、system/resource Agent 的代表性场景、channel SOUL 的副作用边界、五层 team role 职责合同，以及 18 个内部专用提示词中的代表性协议检查。当前共 34 条行为场景和 1 条负向控制。目录完整性测试另校验 74 条静态条目的分类数量、唯一性、来源和指纹；team 合同测试核对 workflow 与 capability-summary 两条 adapter 路径实际引用同一提示词。它们运行在 gateway Vitest 单测中，不调用模型服务，也不代表真实模型对所有角色逐项跑分。
