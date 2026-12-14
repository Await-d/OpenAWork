# agent-core — 知识库

## 概述

工作台的核心大脑：Agent 状态机、LLM Provider 管理、工具执行、会话持久化、路由分级，以及所有 Agent 子系统。

## 目录结构

```
src/
├── state-machine.ts        # Agent FSM：idle→running→tool-calling→retry→interrupted→error
├── types.ts                # AgentState、AgentEvent、ConversationSession、SessionCheckpoint
├── tool-contract.ts        # ToolDefinition、ToolRegistry、ToolCallRequest/Result
├── routing.ts              # R0–R3 路由分级（任务复杂度分层调度）
├── sqlite-session-store.ts # SQLite 会话存储（持久化对话历史）
├── session-store.ts        # InMemorySessionStore + SessionStore 接口
├── retry.ts                # withRetry、computeDelay、RetryAbortedError、RetryExhaustedError
├── index.ts                # 包公开导出（仅类型与类）
├── provider/               # LLM Provider 配置、管理器、OAuth、预设、持久化
├── tools/                  # hash-edit.ts、lsp.ts、web-search.ts
├── task-system/            # scheduler.ts、store.ts — 任务调度与持久化
├── worker/                 # Agent Worker 执行入口
├── session/                # session-summarizer.ts 会话摘要
├── stream/                 # 流式输出辅助
├── plan/                   # 计划历史数据
├── ralph-loop/             # 自指开发循环逻辑
├── catwalk/                # 模型评测与对比模块
├── crush-ignore/           # Agent 上下文的文件排除规则（类 .gitignore）
├── context/                # 上下文管理
├── permission/             # 运行时权限确认主链（审批、grant、workspace 权限配置）
├── oauth/                  # OAuth 流程辅助
├── onboarding/             # 引导向导状态
├── slash-command/          # 斜杠命令注册
├── plugin/                 # 插件系统
├── registry/               # Agent 注册中心
├── schedule/               # 定时任务 Agent 集成
├── workflow/               # 工作流执行
├── hooks/                  # Agent 钩子系统
├── quota/                  # Token 配额与预算追踪
├── token-usage/            # Token 用量计量
├── audit/                  # 审计日志
├── attribution/            # 归因追踪
├── multimodal/             # 多模态内容处理
├── browser/                # 浏览器自动化集成
├── filesystem/             # 文件系统工具辅助
├── ssh/                    # SSH 连接支持
├── log/                    # 内部日志
└── error/                  # 自定义错误类型
```

## 查找指引

| 任务                      | 位置                                     |
| ------------------------- | ---------------------------------------- |
| Agent 状态转换            | `src/state-machine.ts`                   |
| 工具注册                  | `src/tool-contract.ts` → `ToolRegistry`  |
| 哈希锚定文件编辑工具      | `src/tools/hash-edit.ts`                 |
| LSP 工具                  | `src/tools/lsp.ts`                       |
| 网页搜索工具              | `src/tools/web-search.ts`                |
| LLM Provider（新增/修改） | `src/provider/manager.ts` + `presets.ts` |
| Provider 类型定义         | `src/provider/types.ts`                  |
| 路由分级（R0–R3）         | `src/routing.ts`                         |
| 会话持久化（SQLite）      | `src/sqlite-session-store.ts`            |
| 重试逻辑                  | `src/retry.ts`                           |
| 任务调度                  | `src/task-system/scheduler.ts`           |

## 架构说明

- **状态机为纯函数**：`transition(state, event) → newState`，无副作用，完全可测试。
- **哈希锚定编辑**：`tools/hash-edit.ts` 使用 8 字符 SHA-256 行哈希（而非行号）防止跨版本编辑漂移。
- **路由分级**：R0=只读/回答，R1=本地单文件，R2=多文件，R3=架构级/高风险。由 `routing.ts` 中 5 个维度计算得出。
- **SessionStore 接口**：`sqlite-session-store.ts` 为生产实现；`InMemorySessionStore` 用于测试。
- **Provider 类型**：`ProviderType` 联合类型——`anthropic | openai | deepseek | gemini | ollama | openrouter | qwen | moonshot | mimo | mistral | zhipu | doubao | groq | siliconflow | azure | xai | minimax | baichuan | hunyuan | qianfan | opencode-go | openclaw | custom`。
- **openclaw 平台**：对接本机/自建的 OpenClaw Gateway，走它的 OpenAI 兼容端点（`gateway.http.endpoints.chatCompletions.enabled`，默认关闭）。该平台的 `model` 字段是**智能体目标**而非厂商模型名（`openclaw` / `openclaw/default` = 默认智能体，`openclaw/<agentId>` = 指定智能体），后端真实模型由 OpenClaw 侧决定，需要固定时用 provider 的 `requestOverrides.headers` 下发 `x-openclaw-model`。默认 baseUrl 是 loopback；`validateProviderBaseUrl` 已不再按主机名/网段设限（本机、内网、link-local、云 metadata 端点一律放行），因此不再需要 `OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER=1`（该环境变量与 `allowInsecureLocalhost` 字段仅为兼容保留）。
- **Provider Catalog（平台单一事实来源）**：`src/provider/catalog.ts` 的 `PROVIDER_CATALOG` 是所有平台信息的唯一来源——内置预设(`presets.ts` 由它派生)、API Key 环境变量、上游 baseUrl/协议变体、thinking 下发风格、host→type 推断、别名归一、前端 UI 元数据(logo/显示名/字形)全部从这里产生。各平台的默认模型清单在 `src/provider/catalog-models.ts` 的 `CATALOG_DEFAULT_MODELS`（按 type 建键的 `Record`，穷尽约束——漏平台会编译失败），由 catalog 条目引用；拆出该文件是为了守住单文件 1500 行上限。**新增一个平台只需四步**：① 在 `types.ts` 的 `ProviderType` 加一个成员；② 在 `catalog-models.ts` 的 `CATALOG_DEFAULT_MODELS` 加该平台的模型数组；③ 在 `catalog.ts` 的 `PROVIDER_CATALOG` 加一个条目并引用它；④(可选)在 `apps/web/public/` 放 `logo-<type>.svg`。网关枚举/thinking 分支、前端选择器/设置页/团队模板下拉都会自动生效，无需再改其它文件。thinking 复用已有「风格」(`ProviderThinkingStyle`)时，连网关 `provider-options.ts` 都不必改。**例外——中转/聚合型平台**（同一 baseUrl 下按模型混用多种上游协议，或转售一手平台模型的渠道，如 `opencode-go`/`siliconflow`）：还需一个 `resolve.protocol` provider plugin（见 `services/agent-gateway/src/provider/plugins/`）来按模型决定协议，并让 `resolveThinkingStyle` / `catalogModelSupportsThinking` / `canConfigureThinkingForModel` 走「按 modelId 反推真实厂商」分支。
- **权限主链**：统一位于 `src/permission/`；历史 `src/permissions/` 兼容层已退役，不再作为可用目录。
- **会话权限阶梯**：`src/permission/session-permission-mode.ts` 定义 `ask`（默认）/`auto-edit`（文件编辑与写入自动放行）/`yolo`（跳过询问，但显式 `deny` 始终优先）三档。唯一解析入口 `resolveSessionPermissionMode`（:20）：合法 `permissionMode` 优先，否则回退 `yoloMode === true ? 'yolo' : 'ask'`（:23-27）。`permissionMode` 是规范键，布尔 `yoloMode` 只是它的派生投影。
- **auto-edit 范围常量**：`AUTO_EDIT_PERMISSION_CATEGORIES`（`edit`/`write`，:38）与 `AUTO_EDIT_EXCLUDED_TOOLS`（`workspace_review_revert`，:44）。中档位覆盖全部 `edit`+`write` 类工具（含 `patch` 的删除/移动与 `ast_grep_replace` 的批量重写），唯一豁免 `workspace_review_revert`（丢弃评审状态而非编辑内容）；需要收紧时靠显式 `deny` 规则（deny 始终优先于档位快捷分支）。
- **已知缺口**：`tool-category-map.ts` 尚未把任何 notebook 工具映射到权限类别，未来的 notebook 编辑工具在 `auto-edit` 下仍会询问，直到显式映射到 `edit`。

## 约定

- 所有导出必须经过 `src/index.ts`——禁止消费者直接导入内部模块。
- 所有本地导入必须使用 `.js` 扩展名（NodeNext 模块解析）。
- 纯类型导入必须使用 `import type { ... }`——ESLint 强制执行。
- 测试位于 `src/__tests__/`，使用 Vitest。
- 覆盖率使用 `@vitest/coverage-v8`。

## 禁止事项

- 禁止向 `state-machine.ts` 添加副作用——必须保持纯函数。
- 禁止从 `dist/` 导入——使用 `workspace:*`。
- 禁止绕过 `ToolRegistry`——所有工具必须通过 `tool-contract.ts` 注册。
- 新增 LLM Provider 必须同步更新 `provider/presets.ts` 和 `provider/types.ts`。
