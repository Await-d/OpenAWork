/**
 * 远程同步层 —— 目前只做 `git fetch`
 * ──────────────────────────────────
 *
 * ## 为什么先只做 fetch
 *
 * 三个远程操作的风险差了两个数量级：
 *
 * | 操作 | 改什么 | 可撤销 | 本轮 |
 * | --- | --- | --- | --- |
 * | `fetch` | 只动 `refs/remotes/*`（远端跟踪引用） | 无所谓，下次 fetch 覆盖 | ✅ 做 |
 * | `pull` | 工作区 + 索引（可能产生冲突） | 要 `merge --abort`，且可能与用户未提交改动打架 | 待做 |
 * | `push` | **远端仓库** | 不可撤销（要 force push 才能回退，且可能已被别人拉走） | 待做 |
 *
 * `fetch` 是唯一「无论怎么失败都不损坏本地状态」的那个，所以先把它做对：
 * 用户至少能看到「远端有没有新提交」，而这正是「ahead / behind 一直不动」的根因。
 *
 * ## 三条必须处理的边界（全部实测）
 *
 * 1. **没有 remote 时 `git fetch` 静默成功**（exit 0、stderr 为空）。面板上就是
 *    「点了按钮、什么都没发生、还显示成功」。所以必须先 `git remote` 探一次，
 *    空则抛可读错误。
 * 2. **认证失败是 exit 128 + `Could not read from remote repository`**，由
 *    `classifyGitFailure` 归到 `auth_required`，面板显示「需要凭据」而不是「服务器错误」。
 * 3. **绝不弹交互提示**：`GIT_TERMINAL_PROMPT=0` 已在 `GIT_SAFE_ENV` 里强制开启
 *    （调用方无法覆盖），所以凭据缺失时 git 立即失败而不是挂在那里等输入 ——
 *    网关进程没有 stdin 可给，挂住就是整条 HTTP 请求超时。
 *
 * ## 不做的两件事
 *
 * - **不加 `--prune`**：它会删掉「远端已删除的分支」的跟踪引用。VS Code 默认也不开。
 *   用户没要求清理时删引用是意外副作用。
 * - **不判断「是否真的有更新」**：`fetch` 把进度和更新都写 stderr，解析它既脆弱又
 *   没有额外价值 —— 调用方 fetch 完重读一次 `status`，`ahead` / `behind` 自然就对了。
 */

import type { GitLocation, GitRunner } from './types.js';
import { GitCommandError } from './types.js';

export interface GitRemote {
  readonly name: string;
  readonly url: string;
}

export interface GitRemoteContext {
  readonly runner: GitRunner;
  readonly location: GitLocation;
}

export interface FetchOutcome {
  /** 实际拉取的远端名。 */
  readonly remote: string;
  /**
   * `git fetch` 的 stderr 摘要（进度与 ref 更新都写这里）。
   *
   * 成功时也可能非空（git 把 `From <url>` / `<old>..<new> main -> origin/main`
   * 都写 stderr），所以它**不是错误指示**，只是给用户看的细节。
   */
  readonly detail: string;
}

const CALLER_GUARD_ARGV: readonly string[] = ['remote-guard'];

/**
 * fetch 的墙上时钟上限。
 *
 * 比其它 git 命令（默认 15s）宽得多：拉一个有几万对象的新仓库在慢网络上要几十秒，
 * 卡在 15s 会让「第一次 fetch 大仓库」永远失败。120s 之后仍未结束的，基本是网络
 * 不通或被墙，继续等没有意义。
 */
const FETCH_TIMEOUT_MS = 120_000;

/** stderr 摘要上限：fetch 的进度输出可能很长，只留尾部。 */
const FETCH_DETAIL_MAX_CHARS = 2_000;

/**
 * 远端名校验。
 *
 * 与 `commit hash` 同理：git 的远端名可以是任意 refname 片段，但**绝不能让调用方
 * 传一个选项进去**（`--upload-pack=...` 之类）。限制成保守字符集后，`-` 开头的
 * 串在第一步就被拒。
 */
const REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;

function createCallerError(message: string): GitCommandError {
  return new GitCommandError(message, { argv: CALLER_GUARD_ARGV, code: 'unknown', exitCode: null });
}

/** 解析 `git remote -v`：每个远端有 fetch / push 两行，只取 fetch 那行。 */
export function parseRemoteList(stdout: string): GitRemote[] {
  const byName = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    // 形态：`<name>\t<url> (fetch)` / `(push)`，name 与 url 之间是 tab。
    const tabIndex = trimmed.indexOf('\t');
    if (tabIndex < 0) continue;
    const name = trimmed.slice(0, tabIndex);
    const rest = trimmed.slice(tabIndex + 1);
    if (!rest.endsWith('(fetch)')) continue;
    const url = rest.slice(0, rest.length - '(fetch)'.length).trim();
    if (name.length === 0 || url.length === 0) continue;
    byName.set(name, url);
  }
  return [...byName.entries()]
    .map(([name, url]) => ({ name, url }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** 列出仓库配置的远端。 */
export async function listRemotes(ctx: GitRemoteContext): Promise<GitRemote[]> {
  const result = await ctx.runner.run(['remote', '-v'], { cwd: ctx.location.workTree });
  return parseRemoteList(result.stdout);
}

/**
 * 从远端拉取更新（只动 `refs/remotes/*`，不碰工作区与索引）。
 *
 * 未指定 `remote` 时：只有一个远端就用它；有多个则要求显式指定 —— 猜错的代价是
 * 从错误的远端拉了一堆引用进来，而用户看不出是哪来的。
 */
export async function fetchRemote(
  ctx: GitRemoteContext,
  input: { remote?: string } = {},
): Promise<FetchOutcome> {
  const remotes = await listRemotes(ctx);
  if (remotes.length === 0) {
    // 实测：无 remote 时 `git fetch` 退出码 0、stderr 为空 —— 不显式拦住就是
    // 「点了没反应还显示成功」。
    throw createCallerError(
      '这个仓库没有配置远端（remote）。先执行 `git remote add origin <url>` 再获取。',
    );
  }

  const requested = input.remote?.trim();
  let target: string;
  if (requested !== undefined && requested.length > 0) {
    if (!REMOTE_NAME_PATTERN.test(requested)) {
      throw createCallerError(`远端名不合法：「${requested}」。`);
    }
    if (!remotes.some((remote) => remote.name === requested)) {
      throw createCallerError(
        `仓库里没有名为「${requested}」的远端。现有远端：${remotes.map((r) => r.name).join('、')}。`,
      );
    }
    target = requested;
  } else if (remotes.length === 1) {
    target = remotes[0]!.name;
  } else {
    throw createCallerError(
      `仓库有多个远端（${remotes.map((r) => r.name).join('、')}），请指定要获取哪一个。`,
    );
  }

  const result = await ctx.runner.run(['fetch', target], {
    cwd: ctx.location.workTree,
    timeoutMs: FETCH_TIMEOUT_MS,
  });

  const detail = result.stderr.trim();
  return {
    detail:
      detail.length > FETCH_DETAIL_MAX_CHARS
        ? `…${detail.slice(detail.length - FETCH_DETAIL_MAX_CHARS)}`
        : detail,
    remote: target,
  };
}
