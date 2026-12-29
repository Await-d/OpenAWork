/**
 * 团队 executor 的 shell 命令写入边界预检。
 *
 * 文件工具已经有 ownedPaths 写前硬校验，但 `bash` / 后台 bash / SSH 远端 bash 仍可
 * 通过重定向或常见文件命令绕过。这里用轻量静态解析提取「明确会写哪些路径」：
 *
 *   - 输出重定向（`>` / `>>` / `>|` / `&>` / `&>>` / `<>`）；
 *   - 常见文件变更命令（tee / touch / mkdir / rm / rmdir / mv / cp / ln / truncate /
 *     dd of= / sed -i / perl -i）；
 *   - 会改写工作树的 git 子命令（checkout / switch / restore / reset / clean / rm /
 *     mv / apply / am / merge / rebase / cherry-pick / revert / stash / pull）；
 *   - 嵌套 shell（`sh -c` / `bash -c` / `eval`）与 `$()` / 反引号命令替换；
 *   - `cd` 改变相对路径基准。
 *
 * 超过工作区根的路径（如 `/tmp/x`、`/dev/null`）放行——它们不属于项目文件；
 * 落在工作区根内但不在当前 executor ownedPaths 里的写目标会被拒绝。
 *
 * 已知边界：`python -c` / 任意脚本内部写文件、`xargs`、`find -exec`、变量拼接的
 * 动态路径等无法可靠静态枚举（动态相对路径 fail-closed 拦截，静态前缀明确的
 * 临时目录除外）；这些仍依赖命令退出后的完成契约与写冲突基线兜底。
 */

import { homedir } from 'node:os';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  EXECUTOR_WRITE_SCOPE_CODE,
  isOwnedPathsGuardDisabled,
  isPathAllowedByOwnedPaths,
  readActiveExecutorWriteScope,
  type ActiveExecutorWriteScope,
} from '../session/executor-write-scope-guard.js';
import {
  extractCommandSubstitutionContents,
  splitShellStatements,
  tokenizeCommand,
} from './bash-arity.js';

export class ExecutorShellWriteScopeError extends Error {
  readonly code = EXECUTOR_WRITE_SCOPE_CODE;
  readonly targets: readonly string[];

  constructor(input: {
    targets: readonly string[];
    scope: ActiveExecutorWriteScope;
    command: string;
  }) {
    const allowed = formatOwnedPreview(input.scope.ownedPaths);
    const preview = input.targets.slice(0, 5).join('、');
    const more = input.targets.length > 5 ? ` 等 ${input.targets.length} 项` : '';
    const taskLabel = input.scope.taskId ? `当前任务 ${input.scope.taskId}` : '当前任务';
    super(
      [
        `[${EXECUTOR_WRITE_SCOPE_CODE}] shell 命令将写入${taskLabel}职责外的路径或执行会改写工作区的操作：${preview}${more}。`,
        `允许的路径：${allowed}。`,
        '请只修改自己负责的文件；共享文件（package.json / lockfile / tsconfig / 路由与模块注册表 / index 入口等）由对应任务或集成收口任务统一修改。',
        '如确需修改职责外文件，不要通过 shell 直接落盘，请在 submit_execution_result 的 summary/blockedReason 中说明原因并请求协调。',
      ].join(' '),
    );
    this.name = 'ExecutorShellWriteScopeError';
    this.targets = [...input.targets];
  }
}

interface WordToken {
  value: string;
  dynamic: boolean;
}

interface WriteTarget {
  path: string | null;
  raw: string;
  source: string;
  dynamic: boolean;
  targetKind?: 'file' | 'directory';
  hardBlock?: boolean;
}

interface AnalysisState {
  cwd: string | null;
  cwdStack: Array<string | null>;
  targets: WriteTarget[];
  remote: boolean;
}

const LPAREN_MARKER = '__OAW_LPAREN__';
const RPAREN_MARKER = '__OAW_RPAREN__';
const RESERVED_COMMAND_PREFIXES = new Set([
  'then',
  'do',
  'else',
  'elif',
  'if',
  'while',
  'until',
  'for',
  'in',
  'case',
  'select',
  'function',
  'fi',
  'done',
  'esac',
  '!',
  '{',
  '}',
]);

const FEATURE_BRANCH_GIT_SUBCOMMANDS = new Set([
  'checkout',
  'switch',
  'restore',
  'reset',
  'clean',
  'rm',
  'mv',
  'apply',
  'am',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'stash',
  'pull',
]);

const MUTATING_COMMANDS = new Set([
  'rm',
  'rmdir',
  'mv',
  'cp',
  'ln',
  'touch',
  'mkdir',
  'truncate',
  'dd',
  'tee',
  'sed',
  'perl',
  'chmod',
  'chown',
]);

function formatOwnedPreview(ownedPaths: readonly string[]): string {
  const clean = ownedPaths.map((item) => item.trim()).filter((item) => item.length > 0);
  const head = clean.slice(0, 10).join('、');
  return clean.length > 10 ? `${head} 等 ${clean.length} 项` : head || '（未配置）';
}

function isDynamicValue(value: string): boolean {
  return /\$|`/.test(value);
}

function isInsideRoot(targetPath: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(targetPath));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isSpecialShellTarget(targetPath: string): boolean {
  return (
    targetPath === '/dev/null' ||
    targetPath === '/dev/stdout' ||
    targetPath === '/dev/stderr' ||
    targetPath === '/dev/tty' ||
    targetPath.startsWith('/dev/fd/') ||
    targetPath.startsWith('/proc/self/fd/') ||
    targetPath.startsWith('/dev/')
  );
}

function resolveShellWordPath(
  word: WordToken,
  state: AnalysisState,
): { path: string | null; dynamic: boolean } {
  if (word.dynamic) return { path: null, dynamic: true };
  let value = word.value;
  if (value === '') return { path: null, dynamic: true };
  if (value === '~' || value.startsWith('~/')) {
    if (state.remote) return { path: null, dynamic: true };
    value = value === '~' ? homedir() : resolve(homedir(), value.slice(2));
  }
  if (isAbsolute(value)) return { path: resolve(value), dynamic: false };
  if (!state.cwd) return { path: null, dynamic: true };
  return { path: resolve(state.cwd, value), dynamic: false };
}

function pushTarget(
  state: AnalysisState,
  word: WordToken,
  source: string,
  targetKind: 'file' | 'directory' = 'file',
): void {
  if (word.value.trim().length === 0) return;
  const resolved = resolveShellWordPath(word, state);
  state.targets.push({
    path: resolved.path,
    raw: word.value,
    source,
    dynamic: resolved.dynamic || word.dynamic,
    targetKind,
  });
}

function pushHardBlock(state: AnalysisState, source: string): void {
  state.targets.push({
    path: null,
    raw: source,
    source,
    dynamic: false,
    hardBlock: true,
  });
}

function wordFromRaw(raw: string): WordToken {
  return { value: raw, dynamic: isDynamicValue(raw) };
}

function stripLeadingReserved(words: WordToken[]): WordToken[] {
  let index = 0;
  while (index < words.length && RESERVED_COMMAND_PREFIXES.has(words[index]!.value)) {
    index += 1;
  }
  return index === 0 ? words : words.slice(index);
}

function stripWrappers(words: WordToken[]): WordToken[] {
  let current = stripLeadingReserved([...words]);
  let guard = 0;
  while (current.length > 0 && guard < 12) {
    guard += 1;
    const commandBase = basename(current[0]!.value).toLowerCase();
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(current[0]!.value)) {
      current.shift();
      continue;
    }
    if (commandBase === 'env') {
      current.shift();
      while (current.length > 0) {
        const next = current[0]!.value;
        if (next === '-u' || next === '--unset') {
          current.splice(0, 2);
        } else if (next.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
          current.shift();
        } else {
          break;
        }
      }
      continue;
    }
    if (commandBase === 'command' || commandBase === 'builtin' || commandBase === 'exec') {
      current.shift();
      while (current.length > 0 && current[0]!.value.startsWith('-')) current.shift();
      continue;
    }
    if (commandBase === 'time' || commandBase === 'nohup') {
      current.shift();
      while (current.length > 0 && current[0]!.value.startsWith('-')) current.shift();
      continue;
    }
    if (commandBase === 'timeout') {
      current.shift();
      while (current.length > 0 && current[0]!.value.startsWith('-')) {
        const flag = current[0]!.value;
        if (flag === '-s' || flag === '--signal' || flag === '-k' || flag === '--kill-after') {
          current.splice(0, 2);
        } else {
          current.shift();
        }
      }
      current.shift();
      continue;
    }
    if (commandBase === 'nice' || commandBase === 'ionice' || commandBase === 'stdbuf') {
      current.shift();
      while (current.length > 0 && current[0]!.value.startsWith('-')) {
        const flag = current[0]!.value;
        const takesValue =
          flag === '-n' ||
          flag === '--adjustment' ||
          flag === '-c' ||
          flag === '-p' ||
          flag === '--class' ||
          flag === '--classdata' ||
          flag === '-i' ||
          flag === '-o' ||
          flag === '-e' ||
          flag === '--input' ||
          flag === '--output' ||
          flag === '--error';
        if (takesValue) {
          current.splice(0, 2);
        } else {
          current.shift();
        }
      }
      continue;
    }
    if (commandBase === 'sudo') {
      current.shift();
      while (current.length > 0 && current[0]!.value.startsWith('-')) {
        const flag = current[0]!.value;
        if (flag === '-u' || flag === '-g' || flag === '-h' || flag === '-p' || flag === '-C') {
          current.splice(0, 2);
        } else {
          current.shift();
        }
      }
      continue;
    }
    current = stripLeadingReserved(current);
    break;
  }
  return current;
}

function positionalArgs(
  words: WordToken[],
  valueOptions: ReadonlySet<string> = new Set(),
): WordToken[] {
  const result: WordToken[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < words.length; index += 1) {
    const token = words[index]!;
    if (!afterDoubleDash && token.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.value.startsWith('-') && token.value !== '-') {
      if (valueOptions.has(token.value)) index += 1;
      continue;
    }
    result.push(token);
  }
  return result;
}

function addWordTargets(
  state: AnalysisState,
  words: WordToken[],
  source: string,
  targetKind: 'file' | 'directory' = 'file',
): void {
  for (const word of words) pushTarget(state, word, source, targetKind);
}

function analyzeCdCommand(words: WordToken[], state: AnalysisState): void {
  const rawTarget = words.find((word) => !word.value.startsWith('-')) ?? null;
  if (!rawTarget) {
    state.cwd = state.remote ? null : homedir();
    return;
  }
  if (rawTarget.value === '-') {
    state.cwd = null;
    return;
  }
  if (rawTarget.value === '~' && !state.remote) {
    state.cwd = homedir();
    return;
  }
  const resolved = resolveShellWordPath(rawTarget, state);
  state.cwd = resolved.path;
}

function parseSedFiles(args: WordToken[]): WordToken[] {
  let inPlace = false;
  let scriptProvided = false;
  const positional: WordToken[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!afterDoubleDash && token.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.value.startsWith('-') && token.value !== '-') {
      if (
        token.value === '-e' ||
        token.value === '-f' ||
        token.value === '--expression' ||
        token.value === '--file'
      ) {
        scriptProvided = true;
        index += 1;
        continue;
      }
      if (token.value.startsWith('--expression=') || token.value.startsWith('--file=')) {
        scriptProvided = true;
        continue;
      }
      if (
        token.value === '--in-place' ||
        token.value.startsWith('--in-place=') ||
        /^-[^-]*i/.test(token.value)
      ) {
        inPlace = true;
      }
      continue;
    }
    positional.push(token);
  }
  if (!inPlace) return [];
  return scriptProvided ? positional : positional.slice(1);
}

function parsePerlFiles(args: WordToken[]): WordToken[] {
  let inPlace = false;
  let scriptProvided = false;
  const positional: WordToken[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!afterDoubleDash && token.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.value.startsWith('-') && token.value !== '-') {
      const flag = token.value;
      if (flag === '--in-place' || flag.startsWith('--in-place=') || /^-[^-]*i/.test(flag)) {
        inPlace = true;
      }
      if (flag === '-e' || flag === '-E' || /^-[^-]*[eE]/.test(flag)) {
        scriptProvided = true;
        index += 1;
      }
      continue;
    }
    positional.push(token);
  }
  if (!inPlace) return [];
  return scriptProvided ? positional : positional.slice(1);
}

function analyzeSegment(
  rawWords: WordToken[],
  redirects: WordToken[],
  state: AnalysisState,
  depth: number,
): void {
  for (const redirect of redirects) pushTarget(state, redirect, 'shell 重定向');

  const words = stripWrappers(rawWords);
  if (words.length === 0) return;
  const commandName = basename(words[0]!.value).toLowerCase();
  const args = words.slice(1);

  if (commandName === 'cd') {
    analyzeCdCommand(args, state);
    return;
  }

  if (
    commandName === 'sh' ||
    commandName === 'bash' ||
    commandName === 'zsh' ||
    commandName === 'dash'
  ) {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!.value;
      if (arg === '-c' || arg === '-lc' || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
        const script = args[index + 1];
        if (script) analyzeCommand(script.value, state, depth + 1, state.remote);
        break;
      }
    }
    return;
  }

  if (commandName === 'eval') {
    const joined = args.map((word) => word.value).join(' ');
    if (joined.trim().length > 0) analyzeCommand(joined, state, depth + 1, state.remote);
    return;
  }

  if (commandName === 'xargs') {
    analyzeXargsCommand(args, state);
    return;
  }

  if (commandName === 'find') {
    analyzeFindCommand(args, state);
    return;
  }

  if (commandName === 'git') {
    analyzeGitCommand(args, state);
    return;
  }

  if (commandName === 'tee') {
    addWordTargets(
      state,
      positionalArgs(args).filter((word) => word.value !== '-'),
      'tee 写入',
    );
    return;
  }

  if (commandName === 'touch') {
    addWordTargets(
      state,
      positionalArgs(args, new Set(['-d', '--date', '-r', '--reference', '-t'])),
      'touch 写入',
    );
    return;
  }

  if (commandName === 'mkdir') {
    addWordTargets(
      state,
      positionalArgs(args, new Set(['-m', '--mode'])),
      'mkdir 创建目录',
      'directory',
    );
    return;
  }

  if (commandName === 'rmdir' || commandName === 'rm') {
    addWordTargets(state, positionalArgs(args), `${commandName} 修改/删除`);
    return;
  }

  if (commandName === 'mv') {
    addWordTargets(state, positionalArgs(args), 'mv 移动/改名');
    return;
  }

  if (commandName === 'cp' || commandName === 'install') {
    analyzeCopyCommand(commandName, args, state);
    return;
  }

  if (commandName === 'ln') {
    analyzeLnCommand(args, state);
    return;
  }

  if (commandName === 'truncate') {
    addWordTargets(
      state,
      positionalArgs(args, new Set(['-s', '--size', '-r', '--reference'])),
      'truncate 截断文件',
    );
    return;
  }

  if (commandName === 'dd') {
    for (const arg of args) {
      if (arg.value.startsWith('of=')) {
        pushTarget(state, wordFromRaw(arg.value.slice(3)), 'dd of= 写入');
      }
    }
    return;
  }

  if (commandName === 'sed') {
    addWordTargets(state, parseSedFiles(args), 'sed -i 原地修改');
    return;
  }

  if (commandName === 'perl') {
    addWordTargets(state, parsePerlFiles(args), 'perl -i 原地修改');
    return;
  }
}

function analyzeCopyCommand(
  commandName: 'cp' | 'install',
  args: WordToken[],
  state: AnalysisState,
): void {
  let targetDir: WordToken | null = null;
  let directoryMode = false;
  const positional: WordToken[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!afterDoubleDash && token.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.value.startsWith('-') && token.value !== '-') {
      if (token.value === '-t' || token.value === '--target-directory') {
        targetDir = args[index + 1] ?? null;
        index += 1;
        continue;
      }
      if (token.value.startsWith('--target-directory=')) {
        targetDir = wordFromRaw(token.value.slice('--target-directory='.length));
        continue;
      }
      if (token.value === '-d' || token.value === '--directory') {
        directoryMode = true;
      }
      continue;
    }
    positional.push(token);
  }
  if (targetDir) {
    pushTarget(state, targetDir, `${commandName} 写入目录`);
    return;
  }
  if (directoryMode) {
    addWordTargets(state, positional, `${commandName} 创建目录`, 'directory');
    return;
  }
  if (positional.length >= 2) {
    pushTarget(state, positional[positional.length - 1]!, `${commandName} 写入`);
  }
}

function analyzeLnCommand(args: WordToken[], state: AnalysisState): void {
  let targetDir: WordToken | null = null;
  const positional: WordToken[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!afterDoubleDash && token.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.value.startsWith('-') && token.value !== '-') {
      if (token.value === '-t' || token.value === '--target-directory') {
        targetDir = args[index + 1] ?? null;
        index += 1;
      } else if (token.value.startsWith('--target-directory=')) {
        targetDir = wordFromRaw(token.value.slice('--target-directory='.length));
      }
      continue;
    }
    positional.push(token);
  }
  if (targetDir) {
    pushTarget(state, targetDir, 'ln 创建链接');
    return;
  }
  if (positional.length >= 2) {
    pushTarget(state, positional[1]!, 'ln 创建链接');
    return;
  }
  if (positional.length === 1) {
    const source = positional[0]!;
    if (source.dynamic) {
      pushTarget(state, source, 'ln 创建链接');
      return;
    }
    const linkName = basename(source.value);
    if (linkName.length > 0) pushTarget(state, wordFromRaw(linkName), 'ln 创建链接');
  }
}

function analyzeXargsCommand(args: WordToken[], state: AnalysisState): void {
  const valueFlags = new Set([
    '-I',
    '-n',
    '-P',
    '-L',
    '-d',
    '-E',
    '-s',
    '-a',
    '--arg-file',
    '--delimiter',
    '--max-args',
    '--max-chars',
    '--max-lines',
    '--max-procs',
    '--replace',
  ]);
  let index = 0;
  while (index < args.length) {
    const token = args[index]!.value;
    if (token === '--') {
      index += 1;
      break;
    }
    if (!token.startsWith('-') || token === '-') break;
    index += valueFlags.has(token) ? 2 : 1;
  }
  const commandWord = args[index];
  if (!commandWord) return;
  const commandName = basename(commandWord.value).toLowerCase();
  if (MUTATING_COMMANDS.has(commandName)) {
    pushHardBlock(state, `xargs ${commandName}（动态输入无法校验写入路径）`);
  }
}

function analyzeFindCommand(args: WordToken[], state: AnalysisState): void {
  const expressionStart = args.findIndex(
    (word) => word.value.startsWith('-') || word.value === '!' || word.value === '(',
  );
  const roots = expressionStart === -1 ? args : args.slice(0, expressionStart);
  const expression = expressionStart === -1 ? [] : args.slice(expressionStart);
  let mutatesFiles = expression.some((word) => word.value === '-delete');
  for (let index = 0; index < expression.length; index += 1) {
    const value = expression[index]!.value;
    if (value === '-exec' || value === '-execdir' || value === '-ok' || value === '-okdir') {
      const next = expression[index + 1]?.value;
      if (next && MUTATING_COMMANDS.has(basename(next).toLowerCase())) {
        mutatesFiles = true;
      }
    }
  }
  if (!mutatesFiles) return;
  if (roots.length === 0) {
    pushTarget(state, wordFromRaw('.'), 'find 修改/删除文件');
  } else {
    addWordTargets(state, roots, 'find 修改/删除文件');
  }
}

function analyzeGitCommand(args: WordToken[], state: AnalysisState): void {
  let index = 0;
  while (index < args.length) {
    const token = args[index]!;
    if (
      token.value === '-C' ||
      token.value === '-c' ||
      token.value === '--git-dir' ||
      token.value === '--work-tree'
    ) {
      index += 2;
      continue;
    }
    if (token.value.startsWith('-')) {
      index += 1;
      continue;
    }
    break;
  }
  const subcommand = args[index]?.value.toLowerCase() ?? '';
  if (!FEATURE_BRANCH_GIT_SUBCOMMANDS.has(subcommand)) return;
  // `git stash list` / `git stash show` 只读，不改写工作树；只有 stash 的
  // push/save/pop/apply/drop/clear/branch 等子动作才需要拦截。
  if (subcommand === 'stash') {
    const action = args
      .slice(index + 1)
      .find((arg) => !arg.value.startsWith('-'))
      ?.value.toLowerCase();
    if (action === 'list' || action === 'show') return;
  }
  pushHardBlock(state, `git ${subcommand}（会改写工作区文件）`);
}

function parseRedirectionTarget(
  tokens: string[],
  startIndex: number,
): { target: string | null; nextIndex: number } {
  let index = startIndex;
  let operator = '';
  while (index < tokens.length && (tokens[index] === '>' || tokens[index] === '<')) {
    operator += tokens[index];
    index += 1;
  }
  if (operator === '>' && tokens[index] === '|') {
    index += 1;
  }
  const isOutput = operator.startsWith('>') || operator.startsWith('&');
  if (!isOutput) {
    if (tokens[index] === '&') index += 1;
    if (index < tokens.length && !isSeparatorToken(tokens[index]!)) index += 1;
    return { target: null, nextIndex: index };
  }
  if (tokens[index] === '&') {
    const after = tokens[index + 1];
    if (after === undefined || /^[0-9-]+$/.test(after)) {
      return { target: null, nextIndex: index + (after === undefined ? 1 : 2) };
    }
    index += 1;
  }
  const target = tokens[index] ?? null;
  return { target, nextIndex: index + (target === null ? 0 : 1) };
}

function isSeparatorToken(token: string): boolean {
  return token === '|' || token === ';' || token === '&' || token === '<' || token === '>';
}

function markGroupingPunctuation(command: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (const ch of command) {
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (!inSingle && !inDouble && ch === '(') {
      out += ` ${LPAREN_MARKER} `;
      continue;
    }
    if (!inSingle && !inDouble && ch === ')') {
      out += ` ${RPAREN_MARKER} `;
      continue;
    }
    out += ch;
  }
  return out;
}

function analyzeStatement(statement: string, state: AnalysisState, depth: number): void {
  const normalizedStatement = markGroupingPunctuation(stripCommandSubstitutions(statement));
  const tokens = tokenizeCommand(normalizedStatement);
  let words: WordToken[] = [];
  let redirects: WordToken[] = [];

  const flush = (): void => {
    analyzeSegment(words, redirects, state, depth);
    words = [];
    redirects = [];
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;

    if (token === LPAREN_MARKER) {
      flush();
      state.cwdStack.push(state.cwd);
      continue;
    }
    if (token === RPAREN_MARKER) {
      flush();
      if (state.cwdStack.length > 0) state.cwd = state.cwdStack.pop() ?? state.cwd;
      continue;
    }

    if (token === '|' || token === ';') {
      flush();
      continue;
    }

    if (token === '&') {
      if (tokens[index + 1] === '>') {
        const parsed = parseRedirectionTarget(tokens, index + 1);
        if (parsed.target)
          redirects.push({ value: parsed.target, dynamic: isDynamicValue(parsed.target) });
        index = parsed.nextIndex - 1;
        continue;
      }
      if (tokens[index + 1] === '&') {
        flush();
        index += 1;
        continue;
      }
      flush();
      continue;
    }

    if (/^\d+$/.test(token) && (tokens[index + 1] === '>' || tokens[index + 1] === '<')) {
      continue;
    }

    if (token === '>' || token === '<') {
      const parsed = parseRedirectionTarget(tokens, index);
      if (parsed.target) {
        redirects.push({ value: parsed.target, dynamic: isDynamicValue(parsed.target) });
      }
      index = parsed.nextIndex - 1;
      continue;
    }

    words.push({ value: token, dynamic: isDynamicValue(token) });
  }
  flush();
}

function stripCommandSubstitutions(command: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (!inSingle && ch === '$' && command[index + 1] === '(') {
      let depth = 1;
      let cursor = index + 2;
      let innerSingle = false;
      let innerDouble = false;
      let innerEscaped = false;
      while (cursor < command.length && depth > 0) {
        const inner = command[cursor]!;
        if (innerEscaped) {
          innerEscaped = false;
        } else if (inner === '\\' && !innerSingle) {
          innerEscaped = true;
        } else if (inner === "'" && !innerDouble) {
          innerSingle = !innerSingle;
        } else if (inner === '"' && !innerSingle) {
          innerDouble = !innerDouble;
        } else if (!innerSingle && !innerDouble) {
          if (inner === '(') depth += 1;
          else if (inner === ')') depth -= 1;
        }
        cursor += 1;
      }
      out += ' SUBST ';
      index = cursor - 1;
      continue;
    }
    if (!inSingle && ch === '`') {
      const closing = command.indexOf('`', index + 1);
      if (closing > index) {
        out += ' SUBST ';
        index = closing;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function analyzeCommand(command: string, state: AnalysisState, depth = 0, remote = false): void {
  if (depth > 4 || command.trim().length === 0) return;
  const statements = splitShellStatements(command);
  for (const statement of statements) {
    const substitutions = extractCommandSubstitutionContents(statement);
    if (substitutions) {
      for (const inner of substitutions) {
        analyzeCommand(
          inner,
          { cwd: state.cwd, cwdStack: [], targets: state.targets, remote },
          depth + 1,
          remote,
        );
      }
    }
    analyzeStatement(statement, state, depth);
  }
}

export interface ShellWriteScopeViolation {
  display: string;
  raw: string;
  source: string;
}

/**
 * 只做静态解析（不访问数据库），供预检与测试直接使用。
 */
export function collectShellWriteViolations(input: {
  command: string;
  workdir: string;
  workspaceRoot: string;
  ownedPaths: readonly string[];
  canonicalize?: boolean;
}): ShellWriteScopeViolation[] {
  const state: AnalysisState = {
    cwd: resolve(input.workdir),
    cwdStack: [],
    targets: [],
    remote: input.canonicalize === false,
  };
  analyzeCommand(input.command, state, 0, input.canonicalize === false);
  const violations: ShellWriteScopeViolation[] = [];
  const seen = new Set<string>();
  const push = (violation: ShellWriteScopeViolation): void => {
    const key = `${violation.source}:${violation.display}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push(violation);
  };

  for (const target of state.targets) {
    if (target.hardBlock) {
      push({ display: target.raw, raw: target.raw, source: target.source });
      continue;
    }
    if (target.dynamic || target.path === null) {
      const raw = target.raw.trim();
      if (
        raw.startsWith('/tmp/') ||
        raw.startsWith('/var/tmp/') ||
        raw.startsWith('/dev/') ||
        raw.startsWith('/proc/')
      ) {
        continue;
      }
      push({ display: `动态路径 ${target.raw}`, raw: target.raw, source: target.source });
      continue;
    }
    const targetPath = target.path;
    if (isSpecialShellTarget(targetPath)) continue;
    if (!isInsideRoot(targetPath, input.workspaceRoot)) continue;
    if (
      isPathAllowedByOwnedPaths({
        filePath: targetPath,
        ownedPaths: input.ownedPaths,
        workspaceRoot: input.workspaceRoot,
        ...(target.targetKind ? { targetKind: target.targetKind } : {}),
        ...(input.canonicalize !== undefined ? { canonicalize: input.canonicalize } : {}),
      })
    ) {
      continue;
    }
    const rel = relative(resolve(input.workspaceRoot), resolve(targetPath)).split(sep).join('/');
    push({
      display: rel === '' ? '.' : rel,
      raw: target.raw,
      source: target.source,
    });
  }
  return violations;
}

/**
 * bash / 后台 bash / SSH bash 执行前的写入边界预检。
 *
 * 只对运行中的 executor handoff 生效；没有 ownedPaths / 非团队会话直接放行。
 */
export function assertExecutorShellCommandAllowed(input: {
  sessionId?: string;
  command: string;
  workdir: string;
  workspaceRoot?: string | null;
  canonicalize?: boolean;
}): void {
  if (!input.sessionId || isOwnedPathsGuardDisabled()) return;
  const scope = readActiveExecutorWriteScope(input.sessionId);
  if (!scope) return;
  const workspaceRoot = input.workspaceRoot ?? resolve(input.workdir);
  const violations = collectShellWriteViolations({
    command: input.command,
    workdir: input.workdir,
    workspaceRoot,
    ownedPaths: scope.ownedPaths,
    ...(input.canonicalize !== undefined ? { canonicalize: input.canonicalize } : {}),
  });
  if (violations.length === 0) return;
  throw new ExecutorShellWriteScopeError({
    targets: violations.map((item) => `${item.display}（${item.source}）`),
    scope,
    command: input.command,
  });
}

/** interactive_bash（tmux）无法静态判断后续 `send-keys` 写入目标：有活跃 scope 时直接拒绝。 */
export function assertExecutorInteractiveShellAllowed(input: { sessionId?: string }): void {
  if (!input.sessionId || isOwnedPathsGuardDisabled()) return;
  const scope = readActiveExecutorWriteScope(input.sessionId);
  if (!scope) return;
  throw new ExecutorShellWriteScopeError({
    targets: ['interactive_bash（tmux 交互终端无法校验写入范围）'],
    scope,
    command: 'interactive_bash',
  });
}
