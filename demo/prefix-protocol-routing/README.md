# 模型前缀 → 上游协议 · 交互 Demo

独立、可离线打开的交互原型：当 Provider 的「上游协议」设为**自动检测**时，按模型 ID 前缀自动选择协议，并允许用户调整「前缀 → 协议」的映射规则。

> 仅用于方案确认，不改动生产代码。所有规则只保存在当前浏览器的 `localStorage`。

## 打开方式

直接用浏览器打开：

```
demo/prefix-protocol-routing/index.html
```

纯静态 HTML / CSS / JS，无构建步骤、无外部依赖。

## 三种规则作用域方案

| 方案      | 名称                 | 说明                                             | 适用场景                                         |
| --------- | -------------------- | ------------------------------------------------ | ------------------------------------------------ |
| A         | 全局规则             | 一套前缀规则作用于所有 Provider                  | 想在一处统一管理，规则简单                       |
| B         | 按 Provider 独立规则 | 每个 Provider 维护自己的前缀规则，互不影响       | 不同 Provider 的模型命名/协议习惯差异大          |
| C（推荐） | 全局 + Provider 覆盖 | 全局规则兜底，单个 Provider 可覆盖同名或更长前缀 | 绝大多数场景：常用规则全局复用，特殊渠道单独覆盖 |

切换顶部方案卡片，编辑区与实时预览立即联动。

## 可体验的交互

- **编辑前缀规则**：修改前缀、切换协议、启用/禁用、上移/下移、删除、添加规则，实时预览立即更新。
- **实时测试**：输入任意模型 ID（如 `claude-opus-4-0`、`gpt-5.4`、`qwen3.8-max`），查看命中的规则、作用域、最终协议与端点路径。
- **模拟显式协议覆盖**：把「Provider 显式协议」从「自动」改成具体协议，验证 `provider.upstreamProtocol` 仍然最优先。
- **示例模型**：内置 13 个常见模型，点击即可填入测试输入框。
- **默认规则集**：可在「推荐 · 厂商前缀映射」「跟随现有代码（保守）」「空白规则」之间切换；手动修改规则后下拉显示「自定义（已修改）」。
- **Provider 切换**：方案 B / C 下切换 OpenAI、Anthropic、自定义中转、OpenCode Go，查看各自的覆盖规则。
- **配置预览**：实时生成 JSON 草案，可复制；「重置演示」恢复初始状态。
- **明暗主题**：右上角切换暗色 / 亮色。

## 默认规则集

### 推荐 · 厂商前缀映射（默认）

| 前缀               | 协议               | 来源                   |
| ------------------ | ------------------ | ---------------------- |
| `claude`           | Anthropic Messages | catalog 厂商前缀       |
| `gpt-`             | Responses          | `isOpenAIModelId` 正则 |
| `o1` / `o3` / `o4` | Responses          | `isOpenAIModelId` 正则 |
| `codex`            | Responses          | `isOpenAIModelId` 正则 |
| `gpt-5.6-luna`     | Responses          | `opencode-go` 模型映射 |
| `muse-spark-`      | Responses          | `opencode-go` 模型映射 |
| `grok-`            | Responses          | `opencode-go` 模型映射 |
| `minimax-`         | Anthropic Messages | `opencode-go` 模型映射 |
| `qwen3.`           | Anthropic Messages | `opencode-go` 模型映射 |

### 跟随现有代码（保守）

只包含 `claude` 与 `opencode-go` 的按模型映射；OpenAI 前缀保持 `chat_completions`（贴近当前 `openai` 平台插件的默认行为）。

### 空白规则

不预置任何前缀规则，全部回退默认 `chat_completions`。

## 规则匹配与优先级

解析优先级（从高到低）：

1. **显式「上游协议」**：`provider.upstreamProtocol` 设了具体协议时，完全跳过前缀规则。
2. **Provider 覆盖规则**：仅方案 B / C 参与；整层优先于全局规则，不跨层比较前缀长度。
3. **全局前缀规则**：仅方案 A / C 参与。
4. **内置插件映射**：现有 `opencode-go` 的按模型映射等。
5. **默认 `chat_completions`**。

匹配细节：

- 模型 ID 先 `trim` 并转小写，再做 `startsWith` 前缀匹配（大小写不敏感）。
- 同层命中多条规则时，**最长前缀优先**；同长度按列表顺序（可用 ↑ ↓ 调整）。
- 禁用的规则跳过；空前缀不参与匹配。
- 未命中任何规则时回退 `chat_completions`。

## 与现有代码的关系

- 现有自动解析入口：`services/agent-gateway/src/provider/model-router.ts` 的 `resolveModelRouteFromProvider` / `resolveCompactionRoute`。
- 现有前缀来源：`packages/agent-core/src/provider/catalog.ts` 的 `ui.modelIdPrefixes`、`services/agent-gateway/src/routes/upstream-protocol.ts` 的 `isOpenAIModelId`、`services/agent-gateway/src/provider/opencode-go.ts` 的模型映射。
- 落地时建议把规则解析放在「显式 `provider.upstreamProtocol` 之后、provider 插件 `resolve.protocol` 之前」，规则未命中时继续走现有插件与启发式；这样不会破坏现有的 `opencode-go` 等平台逻辑。
- 拉取模型列表使用的哨兵模型 `default` 不参与真实模型的前缀路由。

## 验证

```bash
node demo/prefix-protocol-routing/verify.mjs
```

脚本使用 jsdom 验证三种方案的结构与交互、规则匹配、显式协议覆盖、预设切换、持久化、JSON 输出与 CSS 可访问性。当前结果：**75 项通过，0 项失败**。

另已用 Chromium（Playwright）检查 1440px 桌面端与 390px 移动端：无横向溢出、规则行元素无重叠、双栏 / 单栏布局正常、无控制台报错。

## 文件

```
demo/prefix-protocol-routing/
├── index.html      展示壳层、方案卡片与面板
├── styles.css      E · Nebula token、布局、规则行与响应式
├── app.js          演示数据、规则解析、渲染与事件
├── verify.mjs      jsdom 结构与交互验证
└── README.md
```
