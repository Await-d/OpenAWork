/**
 * 重放一致性检测。
 *
 * ## 它解决的是什么
 *
 * `run_code` 遇到子调用需要审批时会中止整段脚本；批准后的「续跑」是**重新执行**
 * 这段代码（进程早已不在），而不是恢复现场。已完成且落过库的子调用靠
 * `ResumedSubCallPool` 按身份指纹取回结果、跳过执行，从而不重复副作用。
 *
 * 但这套机制有一个**静默失效点**：指纹由「工具名 + 参数」算出，脚本里只要有
 * 不确定的参数（`Date.now()`、`Math.random()`、读当前时间拼路径……），第二次执行
 * 算出的指纹与第一次不同 → 池里那条取不回来 → 该子调用**被真的再执行一遍**。
 * 而 `write` / `bash` 这类操作的第二次执行没有任何报错，用户只会看到
 * 「文件被写了两次」或「命令跑了两遍」。
 *
 * ## 为什么检测而不是阻止
 *
 * 阻止需要「提前知道这次调用是不是上次那条」，而不确定参数恰恰让这件事无法判定。
 * 唯一能做的是**事后精确识别并大声报出来**：把「静默重复」变成「明确失败」，
 * 让模型和用户都知道发生了什么，而不是让它烂在结果里。
 *
 * ## 判据（低误报）
 *
 * 同时满足两条才算：
 *   1. 上一次有**未被消费**的已完成记录（说明这次没有还原出那条调用）；
 *   2. 这一次**真的执行过同名副作用工具**（说明疑似就是同一条，只是参数漂了）。
 *
 * 只看 1 不够：脚本可能在更早的地方又撞上审批而中止，剩下的记录只是「没走到」。
 * 只看 2 也不够：pending 之后本来就会有全新的副作用调用，它们没有记录是正常的。
 * 两条同时成立时，重复执行的概率极高 —— 这正是需要报出来的那一刻。
 *
 * 只读工具不参与判定：重复读一次没有副作用，报出来只会制造噪音。
 */

/** 从身份指纹里取出工具名。指纹格式为 `<tool>#<hash>`（见 `sub-call-identity.ts`）。 */
export function toolNameOfIdentity(identity: string): string {
  const index = identity.lastIndexOf('#');
  return index < 0 ? identity : identity.slice(0, index);
}

export interface ReplayDivergenceInput {
  /** 池里未被消费的记录身份（上一次已完成、这一次没取回）。 */
  readonly leftovers: readonly string[];
  /** 这一次**真正执行过**（非续跑）的副作用工具名集合。 */
  readonly executedSideEffectTools: ReadonlySet<string>;
}

export interface ReplayDivergence {
  /** 疑似被重复执行的调用身份。 */
  readonly identity: string;
  /** 工具名（用于提示文案）。 */
  readonly tool: string;
}

/**
 * 返回疑似重复执行副作用的那批调用。空数组表示没有发现不一致。
 *
 * 纯函数：不读时钟、不碰存储，便于单独验证 —— 这类判据一旦写错，
 * 要么静默放过真实重复，要么在小脚本上疯狂误报，两种都很难从线上现象反推。
 */
export function detectReplayDivergence(input: ReplayDivergenceInput): ReplayDivergence[] {
  if (input.leftovers.length === 0 || input.executedSideEffectTools.size === 0) return [];

  const seen = new Set<string>();
  const diverged: ReplayDivergence[] = [];
  for (const identity of input.leftovers) {
    const tool = toolNameOfIdentity(identity);
    if (!input.executedSideEffectTools.has(tool)) continue;
    // 同一身份可能出现多次（多重集），报一次就够 —— 重复条目不增加信息量。
    const key = `${identity}`;
    if (seen.has(key)) continue;
    seen.add(key);
    diverged.push({ identity, tool });
  }
  return diverged;
}

/** 面向模型与用户的说明。必须写清「为什么危险」与「怎么改」，否则等于只说了一句「出错」。 */
export function buildReplayDivergenceNotice(diverged: readonly ReplayDivergence[]): string {
  const tools = [...new Set(diverged.map((item) => item.tool))].join(' / ');
  return (
    `检测到重放不一致：上次已完成的 ${diverged.length} 个副作用子调用（${tools}）` +
    '在本次重放中没有被取回，而是重新执行了一次。' +
    '根因通常是子调用参数不确定（`Date.now()`、`Math.random()`、把当前时间拼进路径等）——' +
    '导致身份指纹对不上。' +
    '请把这些副作用调用移出 `run_code`（改为顶层直接调用），或让参数完全由输入决定后重试。'
  );
}
