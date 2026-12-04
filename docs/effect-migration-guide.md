# Gateway Effect 基础层迁移指南

本文记录 agent-gateway 当前可复用的 Effect 4 基础层。基础层是增量接入点：现有
Fastify、SQLite 和 Promise API 继续工作，新的运行时逻辑可以逐步使用 Effect
Service / Layer，而不必一次性重写入口。

## 依赖与编译配置

当前仓库统一使用 `effect@4.0.4`（正式版）。`@effect/platform-node` 与该版本的
peer dependency 对齐；不要在同一个包中混用 Effect 3 的 `@effect/platform`，否则
会得到两套不兼容的 `Context`、`Stream` 和运行时类型。

正式版与 rc 的模块布局差异（升级时踩过的点）：

- `effect/unstable/http` → `effect/http`，`effect/unstable/encoding/Sse` →
  `effect/encoding/Sse`（unstable 子路径在正式版被提升）。
- 顶层 `Encoding` 命名空间被拆分为 `effect/encoding/{Base64,Base64Url,Hex,Sse,...}`
  子模块，例如 `Encoding.encodeBase64` → `Base64.encode`。
- Schema 对象（`Schema.Struct` 等）把 `make` / `is` / `guards` 暴露为**原型上的只读
  getter**，因此给 schema 附加静态成员**不能用 `Object.assign`**（会在赋值阶段抛
  `Cannot set property make of #<Object> which has only a getter`）；本仓统一走
  `packages/opencode-llm/src/utils/with-statics.ts` 的 `withStatics`（按 own
  enumerable 键 `defineProperty`）。

`packages/opencode-llm/tsconfig.json` 与 `services/agent-gateway/tsconfig.json`
曾经显式开启 `downlevelIteration`，现已删除。仓库基线 `target` 是 `ES2022`，
`for..of` / 展开 / `yield*` 由运行时原生支持，该选项在 ES2015+ 目标下不参与任何
转换（同目标下带与不带该选项的 emit 逐字节一致）；而 TypeScript 6.0 起它已被标记
为弃用（计划 7.0 移除），继续保留只会让 `tsc` 报弃用错误。

不要用 `"ignoreDeprecations": "6.0"` 消音：本仓固定的 `typescript@5.9.3` 只接受
`"5.0"`，写 `"6.0"` 会直接以 `TS5103: Invalid value for '--ignoreDeprecations'` 失败。
只有把 `target` 降到 ES5 才需要重新评估迭代语义，而那时该选项本身也已被移除。

## Service 依赖图

```text
makeEffectRuntime
├── LoggerService       -> 可替换的结构化记录 sink
├── ConfigService       -> 环境变量边界解析后的 GatewayConfig
└── DiagnosticsService  -> 进程内计数器与事件快照
```

Service 定义位于 `services/agent-gateway/src/services/`，共享类型位于
`services/agent-gateway/src/types/effect-services.ts`。每个 live Layer 都可以在
测试中由 `Layer.succeed` 替换，不需要修改业务代码。

## 运行 Effect 程序

```ts
import { Effect } from 'effect';
import { ConfigService, makeEffectRuntime } from './runtime/effect-runtime.js';

const runtime = makeEffectRuntime();
const host = await runtime.runPromise(
  Effect.gen(function* () {
    const config = yield* ConfigService;
    return yield* config.get('gatewayHost');
  }),
);
await runtime.dispose();
```

对于一次性的、只需要默认上下文的程序，可以使用 `runEffect`；需要 Service 的
程序应使用 `makeEffectRuntime` 返回的 `ManagedRuntime` 或 `runWithRuntime`。
长生命周期入口必须在关闭时调用 `dispose`，以释放未来 Layer 引入的资源。

## 配置边界

`loadGatewayConfig` 只在边界读取环境变量并转换为 `GatewayConfig`。端口必须是
`1..65535` 的整数，非法值回落到 `3000`；空主机名回落到 `127.0.0.1`。业务层
不要再次读取 `process.env`，而应通过 `ConfigService` 获取已经解析的值。

## 日志与诊断

`LoggerService.live({ sink })` 支持注入 sink，默认输出 JSON 记录。记录包含
`level`、`message`、可选 `fields` 和毫秒时间戳。`DiagnosticsService` 提供
`record`、`snapshot`、`reset` 三个 Effect 操作；计数器按事件名累加，适合为
stream、provider 和路由迁移增加低耦合运行指标。

## 增量迁移约束

1. 新代码优先返回 `Effect.Effect<A, E, R>`，在 Fastify 边界使用
   `ManagedRuntime.runPromise` 适配 Promise。
2. 不要把 Effect 4 API 与 Effect 3 API 混写。Effect 4 的运行函数位于
   `Effect.runPromise`，可复用 Layer 的运行时是 `ManagedRuntime.make`。
3. 现有 legacy API 保持原样；只有完成单元测试和真实运行面验证后，才把具体调用
   点切换到新的 Service。
4. Service 的实现通过 Layer 注入，禁止在业务函数中直接创建全局可变单例。
