# ThinkingConfig 协议升级说明

## 概述

当前项目的 `/v1/messages` 协议思考等级参数已升级，对齐参考实现（claude-code）的设计，同时保持向后兼容。

## 核心变更

### 1. 新增 `thinking` 参数（推荐）

新版 API 支持通过 `thinking` 对象参数直接控制思考模式：

```typescript
// 类型定义
type ThinkingConfig =
  | { type: 'adaptive' } // 自适应思考（Claude 4.6+）
  | { type: 'enabled'; budgetTokens: number } // 显式思考预算
  | { type: 'disabled' }; // 禁用思考
```

### 2. 支持 Adaptive Thinking

**Adaptive thinking** 是 Claude 4.6+ 的核心特性，模型根据任务复杂度自动调整思考深度：

```json
POST /v1/stream
{
  "message": "帮我重构这段代码",
  "model": "claude-sonnet-4-6",
  "thinking": { "type": "adaptive" },
  "clientRequestId": "req-123"
}
```

支持的模型：

- `claude-opus-4-6`
- `claude-sonnet-4-6`
- `claude-opus-5` / `5.1` / `5.5` 及之后
- 未来 1P/Foundry 上的新模型

> 网关**不维护**「哪些模型支持 adaptive」的名单——下发形态与模型号无关（见 Q3）。这里只是已知能用上 adaptive 的模型举例。

### 3. 向后兼容

旧版参数（`thinkingEnabled` + `reasoningEffort`）继续支持：

```json
POST /v1/stream
{
  "message": "分析这个问题",
  "model": "claude-sonnet-4",
  "thinkingEnabled": true,
  "reasoningEffort": "high",
  "clientRequestId": "req-456"
}
```

## API 使用示例

### 示例 1：Adaptive Thinking（推荐）

```bash
curl -X POST http://localhost:3000/v1/stream \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{
    "message": "设计一个高可用的微服务架构",
    "model": "claude-sonnet-4-6",
    "thinking": { "type": "adaptive" },
    "clientRequestId": "req-001"
  }'
```

### 示例 2：显式思考预算

```bash
curl -X POST http://localhost:3000/v1/stream \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{
    "message": "优化数据库查询性能",
    "model": "claude-opus-4",
    "thinking": {
      "type": "enabled",
      "budgetTokens": 16384
    },
    "clientRequestId": "req-002"
  }'
```

### 示例 3：禁用思考

```bash
curl -X POST http://localhost:3000/v1/stream \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{
    "message": "快速回答这个问题",
    "model": "claude-sonnet-4",
    "thinking": { "type": "disabled" },
    "clientRequestId": "req-003"
  }'
```

### 示例 4：旧版参数（向后兼容）

```bash
curl -X POST http://localhost:3000/v1/stream \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{
    "message": "分析代码性能",
    "model": "claude-sonnet-4",
    "thinkingEnabled": true,
    "reasoningEffort": "high",
    "clientRequestId": "req-004"
  }'
```

## 参数对比

| 场景         | 新版 API                                             | 旧版 API（兼容）                                   |
| ------------ | ---------------------------------------------------- | -------------------------------------------------- |
| 自适应思考   | `thinking: { type: 'adaptive' }`                     | ❌ 不支持                                          |
| 中等强度思考 | `thinking: { type: 'enabled', budgetTokens: 8192 }`  | `thinkingEnabled: true, reasoningEffort: 'medium'` |
| 高强度思考   | `thinking: { type: 'enabled', budgetTokens: 16384 }` | `thinkingEnabled: true, reasoningEffort: 'high'`   |
| 禁用思考     | `thinking: { type: 'disabled' }`                     | `thinkingEnabled: false`                           |

## 预算映射表

当使用旧版 `reasoningEffort` 参数时，系统自动映射为 `budgetTokens`：

| reasoningEffort | budgetTokens (Anthropic) | budgetTokens (Gemini) | budgetTokens (Qwen) |
| --------------- | ------------------------ | --------------------- | ------------------- |
| `none`          | 0                        | 0                     | 0                   |
| `minimal`       | 1024                     | 1024                  | 512                 |
| `low`           | 4096                     | 4096                  | 2048                |
| `medium`        | 8192                     | 8192                  | 8192                |
| `high`          | 16384                    | 16384                 | 16384               |
| `xhigh`         | 31999                    | 24576                 | 32768               |
| `max`           | 31999                    | 24576                 | 32768               |

## Provider 支持情况

| Provider   | Adaptive | Enabled + Budget | Reasoning Effort | 备注                                           |
| ---------- | -------- | ---------------- | ---------------- | ---------------------------------------------- |
| Anthropic  | ✅       | ✅               | ✅               | 完整支持所有模式                               |
| OpenAI     | ❌       | ✅               | ✅               | 通过 `reasoningEffort` 参数                    |
| Gemini     | ❌       | ✅               | ✅               | 2.5+: `thinking_budget`; 3.x: `thinking_level` |
| DeepSeek   | ❌       | ✅               | ✅               | `thinking` + `reasoning_effort`                |
| Qwen       | ❌       | ✅               | ✅               | `enable_thinking` + `thinking_budget`          |
| Moonshot   | ❌       | ✅               | ❌               | `thinking: { type: 'enabled' }`                |
| OpenRouter | ❌       | ✅               | ✅               | 转发到上游 Provider                            |

## 迁移建议

### 对于新项目

推荐使用新版 `thinking` 参数：

```typescript
// TypeScript 客户端示例
const response = await fetch('/v1/stream', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  },
  body: JSON.stringify({
    message: '你的问题',
    model: 'claude-sonnet-4-6',
    thinking: { type: 'adaptive' }, // 推荐！
    clientRequestId: generateUUID(),
  }),
});
```

### 对于现有项目

旧版参数继续有效，无需立即迁移：

```typescript
// 现有代码无需修改
const response = await fetch('/v1/stream', {
  method: 'POST',
  body: JSON.stringify({
    message: '你的问题',
    model: 'claude-sonnet-4',
    thinkingEnabled: true, // 继续有效
    reasoningEffort: 'high', // 继续有效
    clientRequestId: generateUUID(),
  }),
});
```

建议在方便时迁移到新版 API，以获得 adaptive thinking 等新特性。

## 常见问题

### Q1: 为什么需要升级协议？

**A:** 参考实现（claude-code）使用 `ThinkingConfig` 联合类型支持 Anthropic 的 adaptive thinking 特性，这是 Claude 4.6+ 的核心能力。旧版的 `enabled: boolean` 设计无法表达 adaptive 模式。

### Q2: 旧版参数会被移除吗？

**A:** 不会。旧版参数（`thinkingEnabled` + `reasoningEffort`）将长期支持，保证向后兼容。

### Q3: 网关如何决定发哪种 thinking 形态？

**A:** **不按模型号判定**——网关只发官方线格式，判定标准是「形态是否官方」而不是「这个模型支持什么」：

| 上层配置                            | 下发到 Anthropic                                          |
| ----------------------------------- | --------------------------------------------------------- |
| `{ type: 'adaptive' }`              | `thinking: { type: 'adaptive' }` + `output_config.effort` |
| `{ type: 'enabled', budgetTokens }` | 同上；`budgetTokens` 按预算表折算成最接近的 effort 档位   |
| `{ type: 'disabled' }`              | `thinking: { type: 'disabled' }`                          |

`output_config.effort` 的取值优先级：调用方显式 effort → 由 `budgetTokens` 折算 → `medium`。旧的 `thinking: { type: 'enabled', budget_tokens }` **不再下发**。

> 历史缺陷：这里曾按模型名/版本判定「是否支持 adaptive」——先是 `includes('opus-4-6')` 白名单，后来改成 `claude-<family>-<major> >= 5` 的版本区间。两次都是同一类错误：能力白名单永远追不上下一个模型，而判错一次就会发出必然被上游拒的形态。`claude-opus-5-5` 就是这样挂的——被降级成 `enabled` + `budget_tokens`，上游 400：`requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort`。官方格式对任何模型都合法，纠正只该由上游报错驱动，不该由网关猜。

### Q4: `thinking` 和 `thinkingEnabled` 同时存在时，哪个优先？

**A:** `thinking` 参数优先。如果同时提供，`thinkingEnabled` 和 `reasoningEffort` 会被忽略。

### Q5: 如何在团队模板中配置 adaptive thinking？

**A:** 在团队模板的 metadata 中设置：

```json
{
  "thinkingConfig": {
    "type": "adaptive"
  }
}
```

## 技术细节

### 类型定义

```typescript
// 新版 ThinkingConfig（对齐参考实现）
export type ThinkingConfig =
  { type: 'adaptive' } | { type: 'enabled'; budgetTokens: number } | { type: 'disabled' };

// 扩展配置（内部使用）
export interface ExtendedThinkingConfig {
  config: ThinkingConfig;
  effort?: ReasoningEffort;
  providerType: string;
  supportsThinking: boolean;
}
```

### 内部实现

1. **请求解析**：`stream.ts` 中的 `streamRequestSchema` 同时接受新旧参数
2. **配置构建**：`stream-model-round.ts` 优先使用 `thinking`，回退到旧版参数
3. **Provider 适配**：`provider-options.ts` 将 `ThinkingConfig` 转换为各家厂商的实际参数
4. **Anthropic 形态**：`provider-options.ts` 的 `anthropic_budget` 分支只发官方形态（`adaptive` + `output_config.effort`，或 `disabled`），**不按模型号分支**；上层 `budgetTokens` 由 `resolveAnthropicAdaptiveEffort` 折算成 effort 档位
5. **能力判定归属**：`packages/opencode-llm/src/protocols/utils/claude-model.ts` 只负责协议层自身需要的版本判定（`claudeVersion` / `supportsThinkingBlockBinding` / `supportsEffortUpdates`）——那些是「消息块结构」的要求，与「发哪种 thinking 形态」是两件事，后者不再依赖模型名

### 参考实现对齐

| 特性                               | 参考实现 | 当前项目 | 状态            |
| ---------------------------------- | -------- | -------- | --------------- |
| `type: 'adaptive'`                 | ✅       | ✅       | ✅ 已对齐       |
| `type: 'enabled'` + `budgetTokens` | ✅       | ✅       | ✅ 已对齐       |
| `type: 'disabled'`                 | ✅       | ✅       | ✅ 已对齐       |
| 旧版兼容                           | ❌       | ✅       | ✅ 超越参考实现 |
| 跨 Provider 支持                   | ❌       | ✅       | ✅ 超越参考实现 |

## 相关文件

- `services/agent-gateway/src/v2-runtime/upstream/provider-options.ts` — 类型定义、预算表与 Provider 适配逻辑（唯一来源）
- `services/agent-gateway/src/routes/stream.ts` — 请求参数 schema
- `services/agent-gateway/src/routes/stream-model-round.ts` — 配置构建和传递

## 更新日志

- **2026-12-01**: **Anthropic 思考只发官方形态，取消一切模型号判定**。网关的 `modelSupportsAdaptiveThinking` 曾用名字白名单（`includes('opus-4-6')` / `includes('sonnet-4-6')`）判定，随后「名字里带 opus/sonnet/haiku 就当旧模型」的排除分支把 `claude-opus-5-5` 判成不支持 adaptive，于是 `adaptive` 被降级成 `enabled` + `budget_tokens`，上游直接 400：`requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort`。修复过程中曾改用「版本号区间（major ≥ 5 强制 adaptive）」——那仍是同一类错误，只是换了个判据，已一并撤掉。现在 `provider-options.ts` 的 `anthropic_budget` 分支只按官方线格式下发：开 = `thinking: { type: 'adaptive' }` + `output_config.effort`（`budgetTokens` 按预算表折算档位），关 = `thinking: { type: 'disabled' }`；`modelSupportsAdaptiveThinking` 及其模型名启发式、以及为此新增的 `ClaudeModel` 包导出全部删除。协议层 `claude-model.ts` 保留的版本判定只服务于「消息块结构」（`supportsThinkingBlockBinding` / `supportsEffortUpdates`），与下发形态无关。
- **2026-10-31**: 预算表与 `ThinkingConfig` 类型收敛到 `provider-options.ts`（删除重复的 `thinking-config.ts`）；用户默认关闭不再覆盖仅指定力度的显式配置，显式关闭开关仍优先；完全未指定思考配置时采用用户默认开关。OpenAI effort 风格仅对确认支持 `none` 的模型显式关闭推理，不支持或能力未知的模型保持省略参数，省略不代表已关闭。
- **2026-08-14**: 初始版本，对齐参考实现的 `ThinkingConfig` 设计
- 支持 `adaptive` / `enabled` / `disabled` 三种模式
- 保持旧版 `thinkingEnabled` + `reasoningEffort` 向后兼容
- 新增 `modelSupportsAdaptiveThinking()` 判定逻辑
