import type { MobileRunCodeCall } from '../chat/chat-message-content';

/**
 * `run_code` 卡片的**展示模型**（纯函数，零渲染依赖）。
 *
 * 把「根据网关输出决定显示什么」从「怎么画」里拆出来，理由有两个：
 *
 * 1. `apps/mobile` 没有组件测试基础设施（现有测试全是纯函数），为一张卡片引入
 *    `react-test-renderer` 之类的依赖会动 `package.json` / `bun.lock` ——
 *    这两个文件在任何多人并行的仓库里都是最容易被同时改的东西。
 * 2. 展示决策本身才是容易错的地方：失败该不该标红、结论取哪个字段、
 *    头部该显示什么。这些判断与 React Native 无关，抽出来就能直接钉死。
 *
 * 卡片组件只剩「把字段放进 View/Text」，样式问题才需要人工看。
 */

export const RUN_CODE_FAILURE_LABELS: Record<string, string> = {
  exception: '执行异常',
  timeout: '执行超时',
  'pending-approval': '等待审批',
  'call-limit': '子调用次数超限',
  'blocked-tool': '调用了禁止的工具',
  'invalid-output': '返回值无法序列化',
  'replay-divergence': '重放不一致，副作用可能重复',
};

export interface RunCodeDisplay {
  /** 头部右侧：子调用次数 + 失败归类。 */
  headerMeta: string;
  /** 结论正文（对象会序列化成缩进 JSON）。 */
  resultText: string;
  /** 失败归类的中文标签；未知归类原样返回，不吞掉线索。 */
  failureKindLabel: string;
  /** 失败说明正文；必须常驻显示，它才是「该怎么办」的来源。 */
  failureMessage: string;
  /** 折叠区里的代码。 */
  code: string;
  /** 是否按失败呈现（网关判失败或工具级 isError）。 */
  failed: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 结论序列化：字符串原样，对象缩进 JSON，空值不显示。 */
export function formatRunCodeResult(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    // 循环引用 / BigInt 之类：给一句可读的说明，不要 String(value) ——
    // 对普通对象它会得到 [object Object]，等于显示一句无信息量的废话。
    return typeof value === 'bigint' ? `${value}n` : '（结论无法序列化，已省略）';
  }
}

export function describeRunCodeCall(call: MobileRunCodeCall): RunCodeDisplay {
  const output = asRecord(call.output);
  const failure = asRecord(output?.['failure']);

  const failureKind = readString(failure?.['kind']);
  const failureKindLabel =
    failureKind.length === 0 ? '' : (RUN_CODE_FAILURE_LABELS[failureKind] ?? failureKind);
  const failureMessage = readString(failure?.['message']);

  const totalCalls = typeof output?.['totalCalls'] === 'number' ? output['totalCalls'] : 0;
  const headerMeta = [totalCalls > 0 ? `${totalCalls} 次子调用` : '无子调用', failureKindLabel]
    .filter((item) => item.length > 0)
    .join(' · ');

  return {
    headerMeta,
    resultText: formatRunCodeResult(output?.['result']),
    failureKindLabel,
    failureMessage,
    code: readString(call.input['code']),
    // 网关的 `ok === false` 与工具级 `isError` 任一成立都算失败：
    // 只看其中一个会让「脚本跑完但结论被判失败」显示成成功。
    failed: output?.['ok'] === false || call.isError,
  };
}
