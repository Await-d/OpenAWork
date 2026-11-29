/**
 * 执行基底注册表。
 *
 * 单一默认值 + 显式替换入口。为什么用模块级单例而不是把它塞进 `SandboxHandlerContext`：
 * 基底是**部署级**选择（这台机器上有不有沙箱、跑不跑独立进程），不是**调用级**状态；
 * 每次工具调用都往下传一个恒定对象，只是把耦合从 import 挪到了参数表里。
 *
 * `setCodeRuntimeProvider` 的用途只有两个：
 *   1. 测试注入假基底（验证 handler 确实走了 seam，而不是绕过它）；
 *   2. 将来接真沙箱时在启动期装配一次。
 * 它**不是**给运行期动态切换用的——那种用法会让「同一条会话前后两次执行跑在不同基底上」，
 * 排障时无法复现。
 */

import { createBwrapCodeRuntimeProvider } from './bwrap-provider.js';
import { nodeVmCodeRuntimeProvider } from './node-vm-provider.js';
import type { CodeRuntimeProvider } from './types.js';

export type { CodeRuntimeProvider, CodeRuntimeRunInput, CodeRuntimeRunResult } from './types.js';

/** 环境变量名：选择执行基底。 */
export const CODE_RUNTIME_ENV_KEY = 'OPENAWORK_PTC_RUNTIME';

/**
 * 当前**已实现**的基底 id。
 *
 * 这张表的含义是「请求它一定会真的生效」。将来加 bwrap / 独立进程时，必须先有实现再进表。
 */
const IMPLEMENTED_PROVIDER_IDS = ['node-vm', 'bwrap'] as const;

/**
 * 从环境变量解析执行基底，**请求了未实现的基底时直接抛错**。
 *
 * 为什么必须 fail-closed 而不是静默回退 vm：运维把 `OPENAWORK_PTC_RUNTIME` 设成
 * `bwrap` 的意图是「本机执行任意代码现在受约束了」，配套的审批策略很可能跟着放宽。
 * 此时若悄悄退回进程内 vm（`isSecurityBoundary: false`，不是隔离边界），结果是
 * 「以为有沙箱、实际没有」——这比根本不做沙箱严重得多，因为没有人会再去复核。
 * 同理，拼错的值（`bwrap ` 结尾空格已 trim，但 `BWRAP` / `bwrap-` 之类）也必须报错，
 * 不能"容错"：容错正是在这里制造盲区的方式。
 */
export function resolveCodeRuntimeProviderFromEnv(
  env: Record<string, string | undefined> = globalThis.process?.env ?? {},
): CodeRuntimeProvider {
  const requested = env[CODE_RUNTIME_ENV_KEY]?.trim();
  if (requested === undefined || requested.length === 0 || requested === 'node-vm') {
    return nodeVmCodeRuntimeProvider;
  }
  if (requested === 'bwrap') {
    return createBwrapCodeRuntimeProvider();
  }

  const supported = IMPLEMENTED_PROVIDER_IDS.join(' / ');
  throw new Error(
    `${CODE_RUNTIME_ENV_KEY} 指定了尚未实现的执行基底「${requested}」（当前支持：${supported}）。` +
      '已拒绝启动：静默回退到进程内 vm 会让部署方误以为沙箱已生效。' +
      '请移除该变量，或等对应 provider 实现后再启用。',
  );
}

/**
 * 模块加载即解析一次 —— 环境配错要**启动时就炸**，而不是等到用户第一次跑 `run_code`。
 * 那一刻的错误会以「工具执行失败」的形态出现在对话里，没人会去怀疑是部署配置问题。
 */
let activeProvider: CodeRuntimeProvider = resolveCodeRuntimeProviderFromEnv();

/** 当前生效的执行基底。 */
export function getCodeRuntimeProvider(): CodeRuntimeProvider {
  return activeProvider;
}

/** 替换执行基底（测试 / 启动期装配）。 */
export function setCodeRuntimeProvider(provider: CodeRuntimeProvider): void {
  activeProvider = provider;
}

/**
 * 恢复默认基底。
 *
 * 测试必须在 `afterEach` 里调用它——否则一个用例注入的假基底会泄漏到后续用例，
 * 表现为「单独跑过、整套跑挂」这种最难查的失败。
 */
export function resetCodeRuntimeProvider(): void {
  activeProvider = nodeVmCodeRuntimeProvider;
}
