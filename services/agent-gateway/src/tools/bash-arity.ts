/**
 * Bash Command Arity Prefix
 *
 * Ported from opencode's permission/arity.ts.
 * Extracts the "human-understandable command" from an argv token list.
 * Used for permission scoping — e.g. "git checkout main" → "git checkout".
 *
 * Rules:
 * - Longest matching prefix wins
 * - Flags never count as tokens, only subcommands
 * - If no entry matches, default arity is 1 (just the binary name)
 */

const ARITY: Record<string, number> = {
  cat: 1,
  cd: 1,
  chmod: 1,
  chown: 1,
  cp: 1,
  echo: 1,
  env: 1,
  export: 1,
  grep: 1,
  kill: 1,
  killall: 1,
  ln: 1,
  ls: 1,
  mkdir: 1,
  mv: 1,
  ps: 1,
  pwd: 1,
  rm: 1,
  rmdir: 1,
  sleep: 1,
  source: 1,
  tail: 1,
  touch: 1,
  unset: 1,
  which: 1,
  aws: 3,
  az: 3,
  bazel: 2,
  brew: 2,
  bun: 2,
  'bun run': 3,
  'bun x': 3,
  cargo: 2,
  'cargo add': 3,
  'cargo run': 3,
  cdk: 2,
  cf: 2,
  cmake: 2,
  composer: 2,
  consul: 2,
  'consul kv': 3,
  crictl: 2,
  deno: 2,
  'deno task': 3,
  doctl: 3,
  docker: 2,
  'docker builder': 3,
  'docker compose': 3,
  'docker container': 3,
  'docker image': 3,
  'docker network': 3,
  'docker volume': 3,
  eksctl: 2,
  'eksctl create': 3,
  firebase: 2,
  flyctl: 2,
  gcloud: 3,
  gh: 3,
  git: 2,
  'git config': 3,
  'git remote': 3,
  'git stash': 3,
  go: 2,
  gradle: 2,
  helm: 2,
  heroku: 2,
  hugo: 2,
  ip: 2,
  'ip addr': 3,
  'ip link': 3,
  'ip netns': 3,
  'ip route': 3,
  kind: 2,
  'kind create': 3,
  kubectl: 2,
  'kubectl kustomize': 3,
  'kubectl rollout': 3,
  kustomize: 2,
  make: 2,
  mc: 2,
  'mc admin': 3,
  minikube: 2,
  mongosh: 2,
  mysql: 2,
  mvn: 2,
  ng: 2,
  npm: 2,
  'npm exec': 3,
  'npm init': 3,
  'npm run': 3,
  'npm view': 3,
  nvm: 2,
  nx: 2,
  openssl: 2,
  'openssl req': 3,
  'openssl x509': 3,
  pip: 2,
  pipenv: 2,
  pnpm: 2,
  'pnpm dlx': 3,
  'pnpm exec': 3,
  'pnpm run': 3,
  poetry: 2,
  podman: 2,
  'podman container': 3,
  'podman image': 3,
  psql: 2,
  pulumi: 2,
  'pulumi stack': 3,
  pyenv: 2,
  python: 2,
  rake: 2,
  rbenv: 2,
  'redis-cli': 2,
  rustup: 2,
  serverless: 2,
  sfdx: 3,
  skaffold: 2,
  sls: 2,
  sst: 2,
  swift: 2,
  systemctl: 2,
  terraform: 2,
  'terraform workspace': 3,
  tmux: 2,
  turbo: 2,
  ufw: 2,
  vault: 2,
  'vault auth': 3,
  'vault kv': 3,
  vercel: 2,
  volta: 2,
  wp: 2,
  yarn: 2,
  'yarn dlx': 3,
  'yarn run': 3,
};

/**
 * Extract the command prefix tokens based on known arity.
 *
 * @example
 * bashArityPrefix(["git", "checkout", "main"]) // → ["git", "checkout"]
 * bashArityPrefix(["npm", "run", "dev"])        // → ["npm", "run", "dev"]
 * bashArityPrefix(["python", "script.py"])      // → ["python", "script.py"]
 */
export function bashArityPrefix(tokens: string[]): string[] {
  for (let len = tokens.length; len > 0; len--) {
    const prefixStr = tokens.slice(0, len).join(' ');
    const arity = ARITY[prefixStr];
    if (arity !== undefined) return tokens.slice(0, arity);
  }
  if (tokens.length === 0) return [];
  return tokens.slice(0, 1);
}

/**
 * Tokenize a shell command string into words (basic shell-like splitting).
 * Handles single/double quotes and backslash escaping.
 *
 * **控制符必须独立成 token**（`|` `||` `&&` `;` `&` `>` `>>` `<` `<<`），与
 * `packages/shared-ui` 的 `tokenizeShellCommand` 保持同一口径。只按空白切分时，
 * 写得紧凑的命令（`cd /a&&bun run test`）会产出 `cd /a&&bun run *` 这种**跨控制符**
 * 的审批模式：它既匹配不到任何真实命令（授权白填），又会被前端当成「同子命令」
 * 档展示，把更宽的有效档挤到后面。更糟的是 `cat foo>out` 会被切成
 * `['cat', 'foo>out']` 而被 `parseReadOnlyGitBashCatCommand` 误判成「只读 cat」，
 * 于是带重定向的写入型命令拿到免审批。
 */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushCurrent = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = '';
    }
  };

  for (const ch of command) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }

    if (/\s/.test(ch) && !inSingle && !inDouble) {
      pushCurrent();
      continue;
    }

    if (
      !inSingle &&
      !inDouble &&
      (ch === '|' || ch === '&' || ch === ';' || ch === '<' || ch === '>')
    ) {
      pushCurrent();
      tokens.push(ch);
      continue;
    }

    current += ch;
  }

  pushCurrent();

  return tokens;
}

const SHELL_CONTROL_TOKENS = new Set(['|', '||', '&&', ';', '&', '>', '>>', '<', '<<']);
const PARTIAL_SCOPE_SKIP_TOKENS = new Set(['--']);

/**
 * 命令替换（`$()` / 反引号）判定。
 *
 * **唯一判据**：权限层（`bash-dynamic-evaluation-policy`）与执行层
 * （`assertSafeShellCommand`）都必须走这里，不要各自写正则——两处判据一旦
 * 分叉，就会出现「权限层认为不需要审批、执行层也放行」的静默缺口。
 *
 * 为什么这两者要绑在一起：命令替换的作用域锚定在字面命令串上（审批模式由
 * `buildBashApprovalPatterns` 按 token 前缀推导，如 `echo *`），而 `$()` 会把
 * 任意子命令带进这个字面串。因此「必须逐次人工审批」（`requestNeedsFreshHumanApproval`）
 * 与「放宽范围必须逐段校验」是同一条性质的两个侧面。
 *
 * **本函数只回答「要不要额外人工审批」，不回答「能不能放宽」**——后者由引号感知的
 * `extractCommandSubstitutionContents` + 逐段校验（`collectScopeSegments`）决定。
 * 两者判据刻意不同：`node -e '…`…${loc}…`…'` 里的反引号是 JS 模板字符串，当前
 * 这层 shell 不展开，但静态无法把它与 `bash -c 'echo `id`'` 区分开，所以审批仍
 * 逐次走；而放宽只针对「当前层真的会展开」的内层命令，反引号在引号里时没有内层
 * 命令可校验，按普通语句处理即可。
 */
export function containsCommandSubstitution(command: string): boolean {
  // **故意不区分引号**（粗判据）。看起来「单引号内的 `$(` 不会展开、应该放过」，
  // 但那条推理只在**当前这层** shell 成立：
  //
  //   bash -c 'echo $(id)'   ← 外层单引号不展开，但 `bash -c` 会把它当脚本再解析一遍
  //
  // 实测 `bash -c "echo $(id -u)"` 会输出 `1000`，即内层真的执行了命令替换。
  // 而 `sh -c` / `zsh -c` / `eval` / `xargs … -c` / `find -exec sh -c` 这类重入形式
  // 无穷无尽，靠正则挑出「哪些字符串会被二次求值」必然漏判，漏判的代价是
  // 「权限层放过 → 用户批准一个前缀就等于批准任意子命令」。
  //
  // 因此这里保持保守粗判：多要一次人工审批不会放宽权限，反过来才会。
  // 副作用是 `awk '{print $(NF-1)}'` 这类语法也被判成命令替换，只能按完整命令
  // 授权——这是有意的取舍，要放宽请改用不带 `$(` 的等价写法（如 `$NF`）。
  // 执行层（`assertSafeShellCommand`）另有一套引号感知的判据，因为它回答的是
  // 「这条命令会不会执行命令替换」，与「要不要额外审批」是两个问题。
  return command.includes('$(') || command.includes('`');
}

/**
 * 按**顶层** shell 控制符把命令切成语句（引号内的控制符不算边界）。
 *
 * 为什么必须存在：审批候选是**单条语句**粒度的前缀（`cd *`），而 `wildcardMatch`
 * 的 `*` 带 `s` 标记、会跨语句匹配 —— 实测 `wildcardMatch('cd /tmp && rm -rf ~', 'cd *')`
 * 为 `true`。所以只要命令含顶层控制符，任何裸前缀候选都会变成「批准一个前缀 =
 * 批准任意后续语句」。分段之后才能既保留放宽能力，又把每一段限定在自己的语句内。
 *
 * 三个容易写错的边界：
 * - `2>&1` / `<&` 里的 `&` 是**重定向**不是语句分隔符（`&` 前紧邻 `>` / `<`）；
 * - `&>file` 同理（`&` 后紧邻 `>`）；
 * - 重定向本身（`>` / `>>` / `<` / `<<`）不产生新语句。
 */
export function splitShellStatements(command: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) statements.push(trimmed);
    current = '';
  };

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (inSingle || inDouble) {
      current += ch;
      continue;
    }

    if (ch !== ';' && ch !== '|' && ch !== '&' && ch !== '\n' && ch !== '\r') {
      current += ch;
      continue;
    }

    if (ch === '&') {
      const previous = command[index - 1];
      const next = command[index + 1];
      if (previous === '>' || previous === '<' || next === '>') {
        current += ch;
        continue;
      }
    }

    flush();
    // 吸收连续控制符（`&&` / `||` / `;;` / `|&`），只产生一个边界。
    let cursor = index + 1;
    while (cursor < command.length && /[&|;\r\n]/.test(command[cursor]!)) {
      cursor += 1;
    }
    index = cursor - 1;
  }

  flush();
  return statements;
}

export function readPrimaryCommandTokens(tokens: string[]): string[] {
  const primary: string[] = [];

  for (const token of tokens) {
    if (SHELL_CONTROL_TOKENS.has(token)) {
      break;
    }
    primary.push(token);
  }

  return primary;
}

/**
 * 一条语句的放宽候选：`partial` 是「同子命令」档，`base` 是「同类指令」档。
 *
 * 两档都是**该语句内部**的前缀，因此永远只匹配本段，不会跨语句放大授权
 * （跨语句匹配正是 `cd *` 命中 `cd x && rm -rf ~` 的成因）。
 */
export interface BashApprovalPatternGroup {
  /** 该段原文（供前端逐段展示）。 */
  statement: string;
  /** 同子命令档：该段最具体的可用前缀。 */
  partial: string;
  /** 同类指令档：该段的首命令名通配。 */
  base: string;
}

/** 按 token 数粗排（越具体越靠前），token 数相同则取更长的串。 */
function comparePatternSpecificity(left: string, right: string): number {
  const leftCount = tokenizeCommand(left).length;
  const rightCount = tokenizeCommand(right).length;
  if (rightCount !== leftCount) return rightCount - leftCount;
  return right.length - left.length;
}

/**
 * 该语句是否含**会真的展开**的命令替换（引号感知）。
 *
 * 与粗判 `containsCommandSubstitution` 的分工必须分清：粗判回答「要不要额外人工
 * 审批」（引号无关，`bash -c 'echo $(id)'` 会在下一层真的执行），本函数回答
 * 「这段的前缀能不能按普通语句推导」。
 *
 * 典型差异是 `node -e 'const p = `…${loc}…`'`：反引号在单引号里，当前层 shell
 * 不展开，按普通语句处理才能拿到 `node -e *` / `node *` 两档；若用粗判，partial
 * 会被压成 `node *`，与 base 重合，弹窗里两档变成一模一样的卡片。
 */
function statementHasRealSubstitution(statement: string): boolean {
  const contents = extractCommandSubstitutionContents(statement);
  return contents !== null && contents.length > 0;
}

/**
 * 单条语句的两档前缀。返回 `null` 表示这段取不出任何候选（空语句 / 无法 tokenize）。
 *
 * 候选来源三个，与旧 `buildBashApprovalPatterns` 保持同一口径，只是**限定在本段内**：
 * 1. 去掉末尾参数的前缀（`git status -sb` → `git status *`）
 * 2. arity 表（`bun run dev` → `bun run *`）
 * 3. 首命令名（`git *`）
 */
function deriveStatementPatterns(statement: string): { partial: string; base: string } | null {
  const trimmed = statement.trim();
  const tokens = readPrimaryCommandTokens(tokenizeCommand(trimmed));
  const firstToken = tokens[0];
  if (!firstToken) return null;

  const base = `${firstToken} *`;

  // 含**会真的展开**的命令替换的语句只保留首命令名，不推导更长的字面前缀。
  //
  // 原因：tokenizer 会把 `$(rm` 当成一个 token，于是「去掉末尾参数」得到的是
  // `echo $(rm -rf *` —— 这类 pattern **既匹配不到任何真实命令**（真实命令里是
  // 展开后的结果，不是这串字面量），又会在弹窗的「同子命令」档里展示半截语法。
  // 这类语句的**实际宽度由内层段共同决定**（内层 `rm` 段自带自己的 partial/base），
  // 外层只需要首命令名即可。
  //
  // 判据必须是**引号感知**的（`statementHasRealSubstitution`），不能用粗判
  // `containsCommandSubstitution`：`node -e '…`…${loc}…`…'` 里的反引号是 JS
  // 模板字符串，当前层不展开，把它当替换会把 partial 压成 `node *`（与 base 重合），
  // 用户看到的「同子命令」与「同类指令」就成了两张一模一样的卡片。
  if (statementHasRealSubstitution(trimmed)) {
    return { partial: base, base };
  }

  const candidates = new Set<string>();

  const partialTokens = [...tokens];
  partialTokens.pop();
  while (
    partialTokens.length > 0 &&
    PARTIAL_SCOPE_SKIP_TOKENS.has(partialTokens[partialTokens.length - 1]!)
  ) {
    partialTokens.pop();
  }
  // 「同子命令」档最多保留「命令名 + 一个子命令 / 选项」，多出来的都是**参数值**。
  //
  // 不截断的话，`ls -d /a /b 2>&1` 会得到 `ls -d /a /b *`——路径被写死进授权，
  // 既匹配不到别的目录（授权形同虚设），又会在弹窗里占两三行。截断后是
  // `ls -d *`，语义正是「同子命令」。
  //
  // 上限取 2 而不是用 arity 表：arity 对未登记的命令一律退到 1，会把
  // `dotnet build b` 压成 `dotnet *`（与 base 重合、白丢一档）；而 `bun run dev`
  // 在表里是 3，反而会退化成 `bun run dev *`（脚本名写死）。2 对两者都正确。
  if (partialTokens.length > 2) {
    partialTokens.length = 2;
  }
  if (partialTokens.length > 1) {
    candidates.add(`${partialTokens.join(' ')} *`);
  }

  const arityTokens = bashArityPrefix(tokens).slice(0, 2);
  if (arityTokens.length > 0) {
    const arityPattern = `${arityTokens.join(' ')} *`;
    if (arityPattern.trim() !== '*') candidates.add(arityPattern);
  }

  candidates.add(base);
  candidates.delete(trimmed);

  const sorted = [...candidates].sort(comparePatternSpecificity);
  return { partial: sorted[0] ?? base, base };
}

/**
 * 按语句拆分后**逐段**推导放宽候选。
 *
 * 与 `buildBashApprovalPatterns` 的区别：后者把整条命令当成一个整体、只取「第一个
 * 控制符之前」的前缀，于是 `cd /a && dotnet build b` 只能得到 `cd *` —— 而 `cd *`
 * 会跨语句命中 `cd x && rm -rf ~`，属于越权。本函数让每段各自成组，配合
 * `approvalCoversScope` 的逐段校验，既保留放宽能力又不跨段放大。
 *
 * **结构无法拆解**（括号 / 反引号未闭合、嵌套超过 `MAX_SUBSTITUTION_DEPTH` 层）时
 * 返回空数组：任何前缀放宽都可能覆盖到未展开的内容。替换全在单引号里不算拆解失败
 * ——当前层不展开，按普通语句处理（详见 `collectApprovalPatternGroups` 的注释）。
 */
/** 命令替换的最大递归拆解层数；超过即视为「无法可靠拆解」。 */
const MAX_SUBSTITUTION_DEPTH = 3;

/**
 * 提取命令里所有**会真的展开**的命令替换内层内容（`$(...)` / 反引号）。
 *
 * 与 `containsCommandSubstitution` 的分工必须分清，两者判据不同且都不可替换：
 *
 * - `containsCommandSubstitution` 是**粗判**，回答「要不要额外人工审批」。单引号里
 *   的 `$(` 也算，因为 `bash -c` / `eval` / `xargs -c` 会在下一层真的执行它
 *   （实测 `bash -c "echo $(id -u)"` 输出 `1000`）。
 * - 本函数回答「能不能**放宽**」，必须**引号感知**：单引号内的 `$(` 在当前这层
 *   shell 不展开，若把它也当替换，`awk '{print $(NF-1)}'` 会被拆出 `NF-1` 这种
 *   伪命令，污染候选列表。
 *
 * 漏提取的后果是「放宽判定不通过 → 退回精确授权」，方向**更保守**、不会越权，
 * 因此这里的准确性取「只认确定的形态」即可。
 *
 * 返回 `null` 表示**结构无法可靠拆解**（括号 / 反引号未闭合），调用方必须退回
 * 只认完整命令的精确匹配。
 */
export function extractCommandSubstitutionContents(command: string): string[] | null {
  const results: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;

    if (ch === '`') {
      const end = command.indexOf('`', index + 1);
      if (end === -1) return null;
      results.push(command.slice(index + 1, end));
      index = end;
      continue;
    }

    if (ch === '$' && command[index + 1] === '(') {
      const extracted = readBalancedParentheses(command, index + 1);
      if (!extracted) return null;
      results.push(extracted.content);
      index = extracted.endIndex;
    }
  }

  return results;
}

/**
 * 从 `openIndex`（指向 `(`）读取配平的括号内容，跳过引号内的括号。
 *
 * 嵌套 `$(echo $(id))` 会一次读到最外层的完整内容；内层由调用方递归处理，
 * 因此这里只需要把括号配平，不必理解内容语义。
 */
function readBalancedParentheses(
  command: string,
  openIndex: number,
): { content: string; endIndex: number } | null {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let index = openIndex; index < command.length; index += 1) {
    const ch = command[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return { content: command.slice(openIndex + 1, index), endIndex: index };
      }
    }
  }

  return null;
}

/**
 * 递归收集逐段候选；返回 `null` 表示**无法可靠拆解**。
 *
 * `null` 与「空数组」语义不同：
 * - 空数组 = 命令里没有可取段的语句（给空候选，安全）；
 * - `null` = 存在替换但拆不出来，此时任何前缀放宽都可能覆盖到未展开的内容，
 *   调用方必须退回「只认完整命令」。
 *
 * 内层段与外侧段**平级**进入同一组候选：`echo "x: $(ls -1 /a | wc -l)"` 产出
 * `echo *` + `ls *` + `wc *` 三段，逐段校验要求三段全部命中才放行——于是
 * 「批准过 echo/ls/wc 这三类」才能覆盖同类命令，`rm` 这类没批准过的内层命令
 * 仍会触发重新询问。
 */
function collectApprovalPatternGroups(
  command: string,
  depth: number,
): BashApprovalPatternGroup[] | null {
  const groups: BashApprovalPatternGroup[] = [];
  const seen = new Set<string>();

  const appendFrom = (source: string): void => {
    for (const statement of splitShellStatements(source)) {
      const derived = deriveStatementPatterns(statement);
      if (!derived) continue;
      const statementText = statement.trim();
      const key = `${statementText}\u0000${derived.partial}`;
      if (seen.has(key)) continue;
      seen.add(key);
      groups.push({ statement: statementText, partial: derived.partial, base: derived.base });
    }
  };

  appendFrom(command);

  if (!containsCommandSubstitution(command)) return groups;

  const contents = extractCommandSubstitutionContents(command);
  // 结构无法解析（括号 / 反引号未闭合）：任何前缀放宽都可能覆盖到未展开的内容。
  if (contents === null) return null;

  // 粗判命中但**引号感知一个都没提取到**：替换全在单引号里，当前这层 shell
  // 确实不展开，按普通语句处理即可（照常下发该段的 partial/base）。
  //
  // 曾经的实现是「一律退回精确授权」，理由是 `bash -c 'echo $(id)'` 会把整串当
  // 脚本在下一层重新解析并真的执行（实测输出 1000）。但那个重入风险**不在反引号
  // 本身，而在外层命令**：外层是 `bash` 时，它的 `bash *` 本来就是「任意 bash
  // 调用」，不会因为这条命令多了一对引号而变宽；外层是 `node -e` 时反引号只是 JS
  // 模板字符串，根本不会被求值。一律锁死只会让 `cd /a && node -e '…`…`…'` 这类
  // 命令连 `cd *` 都拿不到（连坐）。
  //
  // 真正的越权防线是**逐段校验**（`collectScopeSegments` + `scopeCoveredByPatterns`）：
  // 内层命令必须各自被批准过的 pattern 命中。单引号内的替换在当前层不展开，
  // 本来就没有内层命令可校验，因此这里不再额外设限。
  if (contents.length === 0) return groups;

  if (depth >= MAX_SUBSTITUTION_DEPTH) return null;

  for (const content of contents) {
    const inner = collectApprovalPatternGroups(content, depth + 1);
    if (inner === null) return null;
    for (const group of inner) {
      const key = `${group.statement}\u0000${group.partial}`;
      if (seen.has(key)) continue;
      seen.add(key);
      groups.push(group);
    }
  }

  return groups;
}

export function buildBashApprovalPatternGroups(command: string): BashApprovalPatternGroup[] {
  return collectApprovalPatternGroups(command, 0) ?? [];
}

/**
 * 能否为这条命令构造出可靠的逐段候选（决定是否必须退回「只认完整命令」）。
 *
 * `false` 只发生在命令替换**无法静态拆解**时：括号 / 反引号未闭合，或嵌套超过
 * `MAX_SUBSTITUTION_DEPTH` 层。此时任何前缀放宽都可能覆盖到未展开的内容，因此
 * 必须走 `exactOnly`。
 *
 * 不含命令替换的命令恒为 `true`（原有语义不受影响）。
 */
export function hasDecomposableApprovalScope(command: string): boolean {
  return collectApprovalPatternGroups(command, 0) !== null;
}

/**
 * 把命令拆成**匹配校验用**的全部段：顶层语句 + 每个命令替换的内层语句（递归）。
 *
 * 与 `collectApprovalPatternGroups` 共用同一套拆解口径，但只返回段原文——
 * `scopeCoveredByPatterns` 只需知道「一共有哪几段要各自命中」，不需要前缀档位。
 *
 * **这个函数是逐段校验的安全基座**：少了内层段，`echo *` 会直接命中
 * `echo $(id)` 这一整串（单语句走整串通配），等于「批准一个前缀就批准任意子命令」。
 *
 * 返回 `null` 表示无法可靠拆解（同 `hasDecomposableApprovalScope`），
 * 调用方必须视为「不覆盖」。
 */
export function collectScopeSegments(command: string, depth = 0): string[] | null {
  const segments: string[] = [];
  const seen = new Set<string>();

  const appendFrom = (source: string): void => {
    for (const statement of splitShellStatements(source)) {
      const text = statement.trim();
      if (text.length === 0 || seen.has(text)) continue;
      seen.add(text);
      segments.push(text);
    }
  };

  appendFrom(command);

  if (!containsCommandSubstitution(command)) return segments;

  const contents = extractCommandSubstitutionContents(command);
  if (contents === null) return null;
  // 替换全在单引号里：当前层不展开，没有内层命令要校验。
  // 判据必须与 `collectApprovalPatternGroups` 完全一致——两处一旦分叉，就会出现
  // 「候选给了、校验却判不覆盖」的永久重问（批准了下次还问）。
  if (contents.length === 0) return segments;

  if (depth >= MAX_SUBSTITUTION_DEPTH) return null;

  for (const content of contents) {
    const inner = collectScopeSegments(content, depth + 1);
    if (inner === null) return null;
    for (const segment of inner) {
      if (seen.has(segment)) continue;
      seen.add(segment);
      segments.push(segment);
    }
  }

  return segments;
}

export function buildBashApprovalPatterns(command: string): string[] {
  const groups = buildBashApprovalPatternGroups(command);
  if (groups.length === 0) return [];

  // 多语句命令的扁平数组**不能当放宽候选用**：前端只有逐段分组（`alwaysGroups`）
  // 才能把「每段各放宽一步」整组提交回来；扁平数组在弹窗里会被压成「最具体的一条 +
  // 最宽的一条」两条单值，用户选中最宽那条保存下去只覆盖到某一段，网关的逐段校验
  // 会因为其余段没命中而重新询问——这正是「批准了同类指令，下次还问」。
  //
  // 因此扁平数组只对**单语句**给候选；多语句一律留空，让前端把后两档置灰，
  // 退化成「按完整命令授权」（同一条命令仍会因精确匹配直接放行，不会反复申请）。
  // 分组信息照常通过 `alwaysGroups` 下发，消费方接好后即可启用逐段放宽。
  if (groups.length > 1) return [];

  const patterns = new Set<string>();
  for (const group of groups) {
    patterns.add(group.partial);
    patterns.add(group.base);
  }
  patterns.delete(command.trim());
  return [...patterns];
}

/**
 * Build a human-readable permission scope string for a bash command.
 * Uses arity-based prefix extraction.
 *
 * @example
 * bashCommandScope("git checkout main") // → "git checkout *"
 * bashCommandScope("npm run dev")       // → "npm run dev *"
 */
export function bashCommandScope(command: string): string {
  const tokens = readPrimaryCommandTokens(tokenizeCommand(command.trim()));
  const prefix = bashArityPrefix(tokens);
  return prefix.join(' ') + ' *';
}
