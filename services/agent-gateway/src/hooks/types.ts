/**
 * 用户级 hooks 的共享类型。
 *
 * 「用户级 hooks」指的是**用户写一个 JSON 文件、里面声明若干 shell 命令**，在 agent 生命
 * 周期事件上执行——不是 `plugin/events.ts` 那套「已安装插件在进程内订阅事件总线」。
 * 两者服务对象不同：插件是被安装的代码，hooks 是用户自己的脚本。
 *
 * 事件集合刻意与参考实现（`temp/grok-build/.../xai-grok-hooks`）以及 Cursor / Claude Code
 * 的既有习惯对齐，让用户已有的 `.cursor/hooks.json` 能直接搬过来用。
 */

/** 支持的事件名。顺序即「同一份文件内多事件展开」的稳定顺序。 */
export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'SessionStart',
  'Stop',
  'SubagentStop',
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * 事件名归一表。
 *
 * 同时接受 PascalCase（Cursor / Claude Code 的写法）、snake_case 与 camelCase——用户把
 * 配置从别处搬过来时不该因为大小写被静默跳过，而「静默不生效」是这类功能最难排查的失败
 * 形态（用户会以为 hook 本身没工作）。
 */
const EVENT_ALIASES: Readonly<Record<string, HookEvent>> = {
  pretooluse: 'PreToolUse',
  pre_tool_use: 'PreToolUse',
  posttooluse: 'PostToolUse',
  post_tool_use: 'PostToolUse',
  userpromptsubmit: 'UserPromptSubmit',
  user_prompt_submit: 'UserPromptSubmit',
  beforesubmitprompt: 'UserPromptSubmit',
  sessionstart: 'SessionStart',
  session_start: 'SessionStart',
  stop: 'Stop',
  subagentstop: 'SubagentStop',
  subagent_stop: 'SubagentStop',
};

/** 事件名的未知 → `null`。调用方据此「跳过并告警」，而不是整份配置作废。 */
export function normalizeHookEventName(raw: string): HookEvent | null {
  const key = raw.trim().toLowerCase();
  return EVENT_ALIASES[key] ?? null;
}

/**
 * 一个已校验的 hook。
 *
 * `source` 是来源层，只用于日志与排障（用户需要知道「这条命令是谁配的」）；
 * 信任判定在发现阶段就已完成，运行期不再二次判断——否则「加载时可信、执行时不可信」
 * 这类中间态会让行为随文件改动漂移。
 */
export interface HookSpec {
  readonly name: string;
  readonly event: HookEvent;
  /** 已通过非空校验的命令原文（未做 `${VAR}` 展开，展开发生在执行前）。 */
  readonly command: string;
  /** 工具名匹配模式；`undefined` / 空串 = 全部匹配。 */
  readonly matcher?: string;
  readonly enabled: boolean;
  /** 已按事件档位取默认值并夹到 `[1000, 600000]` 毫秒。 */
  readonly timeoutMs: number;
  readonly source: HookSourceLayer;
  /** 声明该 hook 的文件绝对路径，仅用于日志。 */
  readonly sourcePath: string;
}

/** 来源层。`user` 可信；`project` / `cursor` 需要工作区显式信任。 */
export type HookSourceLayer = 'user' | 'project' | 'cursor';

/**
 * 一次 hook 命令的执行结果。
 *
 * `exitCode === null` 有两种成因，用 `timedOut` / `spawnError` 区分：
 *   - 超时被 SIGKILL（`timedOut: true`）；
 *   - 进程根本没起来（`spawnError` 有值）。
 */
export interface HookRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** spawn 失败（ENOENT / EACCES / 无效 shell）时的原因；正常执行时为 `undefined`。 */
  readonly spawnError?: string;
}

/** 单条 hook 的执行记录，用于日志与测试断言。 */
export interface HookExecutionRecord {
  readonly name: string;
  readonly event: HookEvent;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  /** 非零退出 / 超时 / spawn 失败的人类可读原因；成功时为 `null`。 */
  readonly failure: string | null;
}

/** 一次事件分派的结论。 */
export interface HookDispatchResult {
  /** 是否允许继续。只有 `PreToolUse` 的 exit code 2 会把它置为 `false`。 */
  readonly allowed: boolean;
  /** 拒绝原因（hook 的 stderr），仅在 `allowed === false` 时存在。 */
  readonly denyReason?: string;
  /** 触发拒绝的 hook 名，仅在 `allowed === false` 时存在。 */
  readonly denyHookName?: string;
  /** 实际执行过的 hook（按执行顺序），供调用方记审计 / 测试断言。 */
  readonly records: readonly HookExecutionRecord[];
}
