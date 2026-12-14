/**
 * 「跨轮 preamble 重复率」埋点（T-08）。
 *
 * 目的只有一个：给「要不要把 `run_code` 做成 REPL」提供数据，见
 * `.agentdocs/workflow/261208-PTC执行模型演进方案.md` §3.3 与 D-01 的 R-01 判据。
 *
 * ## 为什么用「前导只读调用序列」而不是参数指纹
 *
 * REPL 的全部价值在于「探索阶段的前导代码不用每轮重写」——比如连续几轮都以
 * `glob → read → read` 开头。而写入 / 跑命令阶段本来就该逐轮不同，把它们算进
 * 重复率会把「每轮都 write 一个文件」误判成「需要 REPL」。
 *
 * 参数指纹更精确，但 `scanCodeSubCalls` 只返回**去重排序**的名字集合，丢掉了顺序；
 * 为埋点单独写一套参数提取既脆弱又没必要 —— 名字序列足以回答「探索流程是否重复」。
 *
 * ## 零行为改动
 *
 * 不落库、不加表、不改工具面、不影响 `run_code` 的任何输出。只在有公共前缀时打
 * 一条 info 日志，由日志系统做后续统计。
 */

import { logGatewayInfo } from '../../../infra/gateway-logger.js';
import { CODE_RUN_READ_ONLY_TOOLS } from '../../code-tools.js';

/** 追踪的会话上限。超出按「最久未用」淘汰。 */
const MAX_TRACKED_SESSIONS = 512;

/**
 * `tools.name(` 与 `tools.call('name'` 的合并模式，**按源码顺序**匹配。
 *
 * 与 `sub-call-scan.ts` 的正则刻意分开：那个要的是「有哪些工具」（去重排序、供审批
 * 弹窗用），这里要的是「按什么顺序调用了哪些」——同一份正则改不了两种语义。
 */
const CALL_PATTERN = /\btools\s*\.\s*(?:call\s*\(\s*['"]([^'"]+)['"]|([A-Za-z_$][\w$]*)\s*\()/g;

interface SessionPreamble {
  /** 产生这条记录的顶层 `toolCallId`。用来识别「同一轮的重放」。 */
  readonly toolCallId: string;
  readonly preamble: readonly string[];
}

const lastPreambleBySession = new Map<string, SessionPreamble>();

/**
 * 提取「前导只读调用序列」。
 *
 * 只取**开头连续**的只读调用，遇到第一个非只读工具就停止。
 */
export function extractReadOnlyPreamble(code: string): string[] {
  const preamble: string[] = [];
  for (const match of code.matchAll(CALL_PATTERN)) {
    const name = match[1] ?? match[2];
    // `tools.call(…)` 的非字面量形态会被第二组抓成 `call`，它不是子工具名。
    if (name === undefined || name === 'call') continue;
    if (!CODE_RUN_READ_ONLY_TOOLS.has(name)) break;
    preamble.push(name);
  }
  return preamble;
}

function commonPrefixLength(left: readonly string[], right: readonly string[]): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

/**
 * 记录一次 `run_code` 的 preamble，并回报与上一轮的重复情况。
 *
 * 返回 `undefined` 的三种情形都不打日志：
 * 1. 该会话没有上一轮（无可比数据）；
 * 2. 上一次是**同一个 `toolCallId`**（审批后的重放，不是新的一轮）；
 * 3. 没有公共前缀（这本身就是「不重复」的证据，逐条打只会淹没有用信号）。
 */
export function recordCodeRunPreamble(input: {
  sessionId: string;
  toolCallId: string;
  code: string;
}): { prefixLen: number; previousLen: number; currentLen: number } | undefined {
  const preamble = extractReadOnlyPreamble(input.code);
  const previous = lastPreambleBySession.get(input.sessionId);

  // LRU：先删再插，让 Map 的插入顺序等于「最近使用顺序」。
  lastPreambleBySession.delete(input.sessionId);
  lastPreambleBySession.set(input.sessionId, { toolCallId: input.toolCallId, preamble });
  if (lastPreambleBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = lastPreambleBySession.keys().next().value;
    if (oldest !== undefined) lastPreambleBySession.delete(oldest);
  }

  if (previous === undefined) return undefined;
  if (previous.toolCallId === input.toolCallId) return undefined;

  const prefixLen = commonPrefixLength(previous.preamble, preamble);
  if (prefixLen === 0) return undefined;

  const observation = {
    prefixLen,
    previousLen: previous.preamble.length,
    currentLen: preamble.length,
  };
  logGatewayInfo('ptc-preamble-repeat', {
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    ...observation,
  });
  return observation;
}

/** 会话结束时清理，避免 Map 长期增长。 */
export function forgetCodeRunPreamble(sessionId: string): void {
  lastPreambleBySession.delete(sessionId);
}

/** 测试专用：清空。生产代码不得调用。 */
export function resetCodeRunPreambleForTest(): void {
  lastPreambleBySession.clear();
}
