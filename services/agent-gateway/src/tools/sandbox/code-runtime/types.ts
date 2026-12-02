/**
 * `run_code` 的执行基底（capability seam）。
 *
 * 抽这一层的**唯一理由**：`handlers/code.ts` 原先直接 `import { createContext, runInContext }
 * from 'node:vm'`，等于把整个 PTC 能力锁死在「进程内 vm」这一种基底上。换沙箱、换语言、
 * 换成独立进程都得改 handler —— 而 handler 里同时还装着工具代理、审批冒泡、日志捕获、
 * 输出裁剪这些**与基底无关**的逻辑，混在一起改极易误伤。
 *
 * 对齐 DeepSeekRuntime（`dsh-ptc-runtime`）的 capability seam 思路，但**刻意收窄**：
 * 只抽「跑一段程序并拿回结论」这一件事，不含绑定命名空间、状态保留、显式输出选择。
 * 那些等真正需要时再加——现在加就是过度设计。
 *
 * 边界声明：`isSecurityBoundary` 是**声明**，不是保证。默认的 `node-vm` 基底为 `false`
 * （Bun 不认 `codeGeneration` 限制，实测可逃逸），因此调用方**必须**继续按不可信代码
 * 对待（保持 `custom` → ask 的审批）。哪天接入真沙箱，它才可以为 `true`。
 */

/** 一次执行所需的全部输入。程序本身、预算、注入的宿主全局、超时回调。 */
export interface CodeRuntimeRunInput {
  /** 程序源码（本基底的 `programFormat` 是「异步函数体」，支持顶层 await 与 return）。 */
  readonly code: string;
  /** 经过调用方夹取后的墙钟预算（毫秒）。 */
  readonly timeoutMs: number;
  /**
   * 注入程序的宿主全局（命名空间 → 对象）。
   *
   * 由调用方构造：`tools` 是工具代理（含审批冒泡），`console` 是日志捕获 shim。
   * 基底只负责**把对象装进执行环境**，不解释它们是什么——这样换成独立进程时，
   * 只需要把同一份对象序列化过去，不用重写工具代理。
   */
  readonly globals: Readonly<Record<string, unknown>>;
  /**
   * 预算耗尽的回调。
   *
   * 同步前缀（`while (true) {}`）与异步总预算都会触发它。调用方用它置中止标记，
   * 让后续子调用快速失败——基底**不**决定这个标记怎么用。
   */
  readonly onTimeout: () => void;

  /**
   * 把独立进程基底捕获的 console 日志回传给调用方。
   *
   * `node-vm` 直接注入调用方提供的 console shim，因此不使用此回调。
   */
  readonly onLog?: (level: string, text: string) => void;

  /**
   * 把一次工具调用转发回宿主。
   *
   * 只有**独立进程**基底才会用到：vm 基底的 `globals.tools` 是真实函数，直接调即可；
   * 而子进程里的 `tools` 只能是一层协议壳，实际执行必须在宿主侧完成
   * —— 权限、审批、审计全都长在宿主上。不提供它时子进程基底会明确报
   * 「宿主未提供工具桥」，而不是静默当成没有工具。
   */
  readonly invokeTool?: (toolName: string, parameters: unknown) => Promise<unknown>;
}

/** 一次执行的结果。程序失败走 `error` 字段，**不**抛出（抛出只用于基底自身故障）。 */
export interface CodeRuntimeRunResult {
  /** 程序的完成值（`return` 的结果）；未完成 / 抛错时为 `undefined`。 */
  readonly value?: unknown;
  /** 程序抛错或预算耗尽的描述文本；成功时缺席。 */
  readonly error?: string;
  /**
   * 失败归属：基底自己区分「预算耗尽」与「程序抛错」。
   *
   * 必须由基底报告而不是调用方解析 error 文本：超时文案会随预算数值变化，
   * 拿字符串匹配分类，改一次文案就静默退化成 `exception`。
   */
  readonly failure?: 'exception' | 'timeout';
}

export interface CodeRuntimeProvider {
  /** 基底标识，进日志与诊断（如 `node-vm`）。 */
  readonly id: string;
  /**
   * 该基底是否构成安全边界。
   *
   * `false` ⇒ 调用方必须保持人工审批（当前唯一基底就是这种情况）。
   * 这不是能力声明，是**风险声明**：写 `true` 之前必须有可验证的隔离证据。
   */
  readonly isSecurityBoundary: boolean;
  /** 执行一次程序。基底的致命故障（如无法创建执行环境）应抛出。 */
  run(input: CodeRuntimeRunInput): Promise<CodeRuntimeRunResult>;
}
