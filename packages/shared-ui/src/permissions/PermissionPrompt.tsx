import { color } from '../tokens.js';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type {
  PermissionAlwaysGroup,
  PermissionDecision,
  PermissionRiskLevel,
} from '@openAwork/shared';
import { isImeComposingNativeEvent } from '../utils/ime-composition.js';

export type { PermissionDecision } from '@openAwork/shared';

/**
 * Visual hierarchy (opencode-aligned, high-contrast variant):
 *
 *   ┌──────────────────────────────────────────────────────┐
 *   │ [⚠︎ 工具名]                         [风险标签]         │
 *   │ 需要执行工作区命令                                     │
 *   │ ─── 本次执行 ───────────────────────────────────────── │
 *   │   `ls -la /tmp`                                      │
 *   │ ─── 本会话允许会同时覆盖 ─────────────────────────────── │
 *   │   [ ls * ]  (chips)                                  │
 *   │                                                      │
 *   │ [拒绝]  [允许一次]  [本会话允许]★  [永久允许]           │
 *   │ Enter=本会话允许 · Esc=拒绝                            │
 *   └──────────────────────────────────────────────────────┘
 *
 * The "本会话允许" button is the recommended action (starred) because it
 * mirrors opencode's "always" reply — covers the arity-prefix pattern for
 * the entire session without persisting to the workspace config file.
 */

interface PermissionDecisionOption {
  decision: PermissionDecision;
  label: string;
  hint: string;
  tone: 'primary' | 'secondary' | 'subtle' | 'danger';
}

/**
 * Represents a categorized scope level for the "always" patterns.
 * The patterns are ordered from most specific (full command) to broadest (base).
 */
export interface AlwaysScopeLevel {
  /** Display label for this scope level. */
  label: string;
  description: string;
  /** The pattern string for this level. */
  pattern: string;
  /**
   * 本档实际要保存的**全部** pattern。
   *
   * 单语句命令恒为一条（省略该字段，消费方回退 `[pattern]`）；多语句命令
   * （`cd /a && dotnet build b`）逐段放宽时每段各一条，必须**整组**提交：
   * 网关的逐段校验要求每一段都命中所保存的某个 pattern，少存一段就等于
   * 「批准了但下次还要重批」。
   */
  patterns?: string[];
  /** Category identifier: 'full' | 'partial' | 'base'. */
  category: 'full' | 'partial' | 'base';
  /**
   * 仅当这一档**不可用**时存在且为 `true`（省略 = 可用）。
   *
   * 网关没有提供该宽度的候选时（例如含 `$()` 的命令只允许精确匹配）这一档必须置灰：
   * 三档结构保留（用户能看出「本来有这三档」），但不能点，点了也不应提交。
   * 用可选字段而不是 `available: boolean`，是为了让可用档对象保持原形状，
   * 消费方（含测试）不必为「多一个恒为 true 的字段」而全体改断言。
   */
  unavailable?: true;
}

const BASH_PREVIEW_PREFIXES = ['执行命令:', '执行 tmux 命令:'] as const;
const NAMESPACE_PATTERN_SEGMENT = /^(?:\*|[A-Za-z0-9._-]+)$/;
const SHELL_CONTROL_TOKENS = new Set(['|', '||', '&&', ';', '&', '>', '>>', '<', '<<']);
const CODE_EXEC_SCOPE_PREFIX = 'run_code:';
const CODE_EXEC_WIDEST_PATTERN = 'run_code:*';

function isBashLikePreviewAction(previewAction: string | undefined): boolean {
  if (!previewAction) {
    return false;
  }

  return BASH_PREVIEW_PREFIXES.some((prefix) => previewAction.startsWith(prefix));
}

/**
 * PTC（`run_code`）的权限作用域：`run_code:<整段代码指纹>`。
 *
 * PTC 的审批语义与 bash/MCP 不同——它没有「同子命令」这种按命令前缀放宽的粒度，
 * 唯一有意义的放宽是 `run_code:*`（所有 PTC 调用）。所有 PTC 专属展示都以这个
 * 前缀为判据，不依赖展示名（展示名会随语言/映射变化）。
 */
function isCodeExecScope(scope: string): boolean {
  return scope.trim().startsWith(CODE_EXEC_SCOPE_PREFIX);
}

/** PTC 中间档前缀：`run_code:tools-a,b`（工具集合按集合包含关系放宽）。 */
const CODE_EXEC_TOOLSET_PREFIX = 'run_code:tools-';

/**
 * 解析 PTC 中间档 scope 的工具集合；不是中间档时返回 `null`。
 *
 * 与网关 `permission-approval-match.ts` 的 `parseCodeExecScope` 同一口径：
 * `run_code:tools-a,b` → `['a','b']`（已归一排序）。
 */
function parseCodeExecToolset(scope: string): string[] | null {
  const trimmed = scope.trim();
  if (!trimmed.startsWith(CODE_EXEC_TOOLSET_PREFIX)) return null;
  const raw = trimmed.slice(CODE_EXEC_TOOLSET_PREFIX.length);
  return [
    ...new Set(
      raw
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ].sort((left, right) => left.localeCompare(right));
}

function tokenizeShellCommand(command: string): string[] {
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

    if (!inSingle && !inDouble && /\s/.test(ch)) {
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

function readPrimaryCommandTokens(tokens: string[]): string[] {
  const primary: string[] = [];

  for (const token of tokens) {
    if (SHELL_CONTROL_TOKENS.has(token)) {
      break;
    }
    primary.push(token);
  }

  return primary;
}

const REDIRECT_OPERATOR_RE = /^(?:&>>|&>|<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/;

/**
 * 把一条单语句中的重定向从「命令词」里剥离，用于推导审批前缀。
 *
 * 与网关 `tools/bash-arity.ts` 的 `stripRedirectionsForPatterns` 同一口径
 * （shared-ui 不依赖网关服务包，改一处必须改另一处）：重定向只保留在资源原文里，
 * 不参与命令名 / 子命令 / 参数的前缀推导——末尾重定向去掉、夹在命令词之间的
 * 重定向截断命令词、前置重定向返回空串退回精确授权。
 */
function stripRedirectionsForPatterns(command: string): string {
  let out = '';
  let beforeFirstRedirect = '';
  let seenRedirect = false;
  let wordAfterFirstRedirect = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let atTokenStart = true;
  let arithmeticDepth = 0;

  const skipTarget = (start: number): number => {
    let cursor = start;
    while (cursor < command.length && (command[cursor] === ' ' || command[cursor] === '\t')) {
      cursor += 1;
    }
    if (cursor >= command.length) return cursor;
    let quote: string | undefined;
    let escape = false;
    let depth = 0;
    for (; cursor < command.length; cursor += 1) {
      const current = command[cursor]!;
      if (escape) {
        escape = false;
        continue;
      }
      if (current === '\\' && quote !== "'") {
        escape = true;
        continue;
      }
      if (quote) {
        if (current === quote) quote = undefined;
        continue;
      }
      if (current === "'" || current === '"') {
        quote = current;
        continue;
      }
      if (current === '(') {
        depth += 1;
        continue;
      }
      if (current === ')') {
        if (depth === 0) return cursor;
        depth -= 1;
        if (depth === 0) return cursor + 1;
        continue;
      }
      if (depth > 0) continue;
      if (current === ' ' || current === '\t' || current === '\n' || current === '\r') break;
      if (
        current === ';' ||
        current === '|' ||
        current === '&' ||
        current === '<' ||
        current === '>'
      ) {
        break;
      }
    }
    return cursor;
  };

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;

    if (arithmeticDepth > 0) {
      if (ch === '(') arithmeticDepth += 1;
      else if (ch === ')') arithmeticDepth -= 1;
      out += ch;
      if (seenRedirect && !/\s/.test(ch)) wordAfterFirstRedirect = true;
      continue;
    }

    if (escaped) {
      out += ch;
      if (seenRedirect) wordAfterFirstRedirect = true;
      escaped = false;
      atTokenStart = false;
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
      if (seenRedirect) wordAfterFirstRedirect = true;
      atTokenStart = false;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      if (seenRedirect) wordAfterFirstRedirect = true;
      atTokenStart = false;
      continue;
    }
    if (inSingle || inDouble) {
      out += ch;
      if (seenRedirect) wordAfterFirstRedirect = true;
      continue;
    }

    if (ch === '$' && command[index + 1] === '(' && command[index + 2] === '(') {
      arithmeticDepth = 2;
      out += '$((';
      index += 2;
      if (seenRedirect) wordAfterFirstRedirect = true;
      atTokenStart = false;
      continue;
    }
    if (ch === '(' && command[index + 1] === '(') {
      arithmeticDepth = 2;
      out += '((';
      index += 1;
      if (seenRedirect) wordAfterFirstRedirect = true;
      atTokenStart = false;
      continue;
    }

    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|') break;
    if (ch === '&' && command[index + 1] !== '>') break;

    if (atTokenStart && /[0-9]/.test(ch)) {
      let end = index;
      while (end < command.length && /[0-9]/.test(command[end]!)) end += 1;
      if (command[end] === '<' || command[end] === '>') {
        index = end - 1;
        continue;
      }
    }

    if (ch === '<' || ch === '>' || (ch === '&' && command[index + 1] === '>')) {
      const operator = REDIRECT_OPERATOR_RE.exec(command.slice(index))?.[0];
      if (operator) {
        if (!seenRedirect) {
          beforeFirstRedirect = out;
          seenRedirect = true;
        }
        index = skipTarget(index + operator.length) - 1;
        atTokenStart = true;
        continue;
      }
    }

    if (/\s/.test(ch)) {
      out += ch;
      atTokenStart = true;
      continue;
    }

    out += ch;
    atTokenStart = false;
    if (seenRedirect) wordAfterFirstRedirect = true;
  }

  if (seenRedirect && wordAfterFirstRedirect) return beforeFirstRedirect.trim();
  return out.trim();
}

/**
 * 命令替换（`$()` / 反引号）判定。
 *
 * 与网关 `tools/bash-arity.ts` 的 `containsCommandSubstitution` 同一口径——
 * shared-ui 不依赖网关服务包，所以只能各留一份；**改一处必须改另一处**。
 *
 * **故意不区分引号**（粗判据），理由见网关侧同名函数：`bash -c 'echo $(id)'`
 * 里外层单引号不展开，但 `bash -c` 会把它当脚本再解析一遍并真的执行。
 * 代价是 `awk '{print $(NF-1)}'` 这类语法也被判成命令替换、只能精确授权，
 * 这是有意的取舍（多要一次审批不会放宽权限，反过来才会）。
 */
function containsCommandSubstitution(command: string): boolean {
  return command.includes('$(') || command.includes('`');
}

/**
 * heredoc 头部（`<<EOF` / `<<-EOF` / `<<'EOF'`）。
 *
 * 与网关 `tools/bash-arity.ts` 的同名结构同一口径（shared-ui 不依赖网关包，只能
 * 各留一份，**改一处必须改另一处**）。heredoc 正文在下一个换行之后才开始，正文里的
 * 换行 / `;` / `|` / 引号都不是当前语句的边界——不识别它会把 `python3 - <<'PY' … PY`
 * 误判成多条语句，把「同子命令 / 同类指令」两档一起置灰。
 */
interface HeredocHeader {
  delimiter: string;
  stripTabs: boolean;
  /** 分隔符被引号 / 反斜杠包裹：正文不做任何展开（shell 语义）。 */
  quoted: boolean;
  endIndex: number;
}

function readHeredocHeader(command: string, startIndex: number): HeredocHeader | null {
  let cursor = startIndex + 2;
  let stripTabs = false;
  if (command[cursor] === '-') {
    stripTabs = true;
    cursor += 1;
  }
  while (cursor < command.length && (command[cursor] === ' ' || command[cursor] === '\t')) {
    cursor += 1;
  }

  const wordStart = cursor;
  let delimiter = '';
  let quoted = false;
  while (cursor < command.length) {
    const ch = command[cursor]!;
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === ';' ||
      ch === '|' ||
      ch === '&' ||
      ch === '<' ||
      ch === '>' ||
      ch === '(' ||
      ch === ')'
    ) {
      break;
    }
    if (ch === "'" || ch === '"') {
      quoted = true;
      const quote = ch;
      cursor += 1;
      while (cursor < command.length && command[cursor] !== quote) {
        if (quote === '"' && command[cursor] === '\\' && cursor + 1 < command.length) {
          delimiter += command[cursor + 1]!;
          cursor += 2;
          continue;
        }
        delimiter += command[cursor]!;
        cursor += 1;
      }
      if (cursor >= command.length) return null;
      cursor += 1;
      continue;
    }
    if (ch === '\\' && cursor + 1 < command.length) {
      quoted = true;
      delimiter += command[cursor + 1]!;
      cursor += 2;
      continue;
    }
    delimiter += ch;
    cursor += 1;
  }

  if (cursor === wordStart || delimiter.length === 0) return null;
  return { delimiter, stripTabs, quoted, endIndex: cursor - 1 };
}

function consumeHeredocBody(
  command: string,
  startIndex: number,
  header: HeredocHeader,
): { body: string; nextIndex: number } {
  let cursor = startIndex;
  while (cursor < command.length) {
    const lineStart = cursor;
    let lineEnd = cursor;
    while (lineEnd < command.length && command[lineEnd] !== '\n' && command[lineEnd] !== '\r') {
      lineEnd += 1;
    }
    const rawLine = command.slice(lineStart, lineEnd);
    const compared = header.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
    let next = lineEnd;
    if (next < command.length && command[next] === '\r') next += 1;
    if (next < command.length && command[next] === '\n') next += 1;
    if (compared === header.delimiter) {
      return { body: command.slice(startIndex, lineStart), nextIndex: next };
    }
    cursor = next;
  }
  return { body: command.slice(startIndex), nextIndex: command.length };
}

/**
 * 从 `openIndex`（指向 `(`）找到配对的 `)` 下标，跳过引号内的括号；找不到返回 -1。
 */
function findBalancedParenthesesEnd(command: string, openIndex: number): number {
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
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** 复合语句关键字 → 期望的结束关键字（与网关 bash-arity.ts 同一口径）。 */
const COMPOUND_STATEMENT_CLOSERS: Record<string, string> = {
  for: 'done',
  while: 'done',
  until: 'done',
  select: 'done',
  if: 'fi',
  case: 'esac',
  function: '}',
};

/** 出现在复合语句内部、后面仍跟命令的关键字（`for ...; do <cmd>`）。 */
const COMPOUND_STATEMENT_CONTINUATIONS = new Set(['do', 'then', 'else', 'elif']);

function previousNonWhitespaceChar(command: string, startIndex: number): string {
  for (let index = startIndex; index >= 0; index -= 1) {
    const ch = command[index]!;
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') return ch;
  }
  return '';
}

/**
 * 命令是否包含 shell **复合语句**（`for` / `while` / `until` / `select` / `if` /
 * `case` / `function` / `{ ... }` 分组）。
 *
 * 与网关 `tools/bash-arity.ts` 的 `containsShellCompoundStatement` 同一口径（shared-ui
 * 不依赖网关包，只能各留一份，**改一处必须改另一处**）。
 *
 * 复合语句整体是**一条命令**，但没有可拆分的单命令前缀：`for *` 会覆盖任意循环体
 * （`for x in a; do rm -rf ~; done`）。网关因此不下发放宽候选，前端也必须：
 * 1) 不在 `deriveBashLikeAlwaysPatterns` 里凭 scope 自造候选；2) 在不可用原因里
 * 优先说明「复合语句没有可拆分的单命令前缀」，而不是误报命令替换 / 多条语句。
 */
function containsShellCompoundStatement(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let arithmeticDepth = 0;
  let atCommandStart = true;
  let inBacktick = false;
  const pendingHeredocs: HeredocHeader[] = [];

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;

    if (arithmeticDepth > 0) {
      if (ch === '(') arithmeticDepth += 1;
      else if (ch === ')') arithmeticDepth -= 1;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      atCommandStart = false;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      atCommandStart = false;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      atCommandStart = false;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === '$' && command[index + 1] === '(' && command[index + 2] === '(') {
      arithmeticDepth = 2;
      index += 2;
      atCommandStart = false;
      continue;
    }
    if (ch === '(' && command[index + 1] === '(') {
      arithmeticDepth = 2;
      index += 1;
      atCommandStart = false;
      continue;
    }

    if (ch === '<' && command[index + 1] === '<' && command[index + 2] !== '<') {
      const header = readHeredocHeader(command, index);
      if (header) {
        pendingHeredocs.push(header);
        index = header.endIndex;
        atCommandStart = false;
        continue;
      }
    }
    if ((ch === '\n' || ch === '\r') && pendingHeredocs.length > 0) {
      let cursor = index + 1;
      if (ch === '\r' && command[cursor] === '\n') cursor += 1;
      for (const header of pendingHeredocs) {
        cursor = consumeHeredocBody(command, cursor, header).nextIndex;
      }
      pendingHeredocs.length = 0;
      index = cursor - 1;
      atCommandStart = true;
      continue;
    }

    if (ch === '$' && command[index + 1] === '(') {
      index += 1;
      atCommandStart = true;
      continue;
    }
    if (ch === '`') {
      inBacktick = !inBacktick;
      atCommandStart = inBacktick;
      continue;
    }

    if (ch === ' ' || ch === '\t') continue;

    if (atCommandStart) {
      if (/[A-Za-z_]/.test(ch)) {
        let wordEnd = index + 1;
        while (wordEnd < command.length && /[A-Za-z0-9_./-]/.test(command[wordEnd]!)) {
          wordEnd += 1;
        }
        const word = command.slice(index, wordEnd);
        const after = command[wordEnd] ?? '';
        if (!/[A-Za-z0-9_.=/-]/.test(after)) {
          if (COMPOUND_STATEMENT_CLOSERS[word]) return true;
          if (COMPOUND_STATEMENT_CONTINUATIONS.has(word)) {
            index = wordEnd - 1;
            atCommandStart = true;
            continue;
          }
        }
        index = wordEnd - 1;
        atCommandStart = false;
        continue;
      }
      if (ch === '{') {
        const next = command[index + 1] ?? '';
        if (next === ' ' || next === '\t' || next === '\n' || next === '\r') return true;
      }
      atCommandStart = false;
      continue;
    }

    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      atCommandStart = true;
      continue;
    }
    if (ch === '&') {
      const previous = command[index - 1];
      const next = command[index + 1];
      if (previous === '>' || previous === '<' || next === '>') continue;
      atCommandStart = true;
      continue;
    }
    if (ch === '{') {
      const next = command[index + 1] ?? '';
      const standalone = next === ' ' || next === '\t' || next === '\n' || next === '\r';
      if (standalone && previousNonWhitespaceChar(command, index - 1) === ')') return true;
    }
  }
  return false;
}

/** 命令替换的最大递归拆解层数（与网关 `MAX_SUBSTITUTION_DEPTH` 同一口径）。 */
const MAX_SUBSTITUTION_DEPTH = 3;

/**
 * 未加引号分隔符的 heredoc 正文里是否存在**无法解析**的命令替换。
 *
 * 正文里引号不是特殊字符（`'$(id)'` 仍会展开），所以按引号无关扫描，只有 `\` 阻止
 * 展开。只有括号 / 反引号未闭合或嵌套超过 `MAX_SUBSTITUTION_DEPTH` 层才算无法解析
 * ——「存在替换」本身不是解析失败。
 */
function hasUnresolvableHeredocSubstitution(body: string, depth: number): boolean {
  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index]!;
    if (ch === '\\' && index + 1 < body.length) {
      index += 1;
      continue;
    }
    if (ch === '`') {
      const end = body.indexOf('`', index + 1);
      if (end === -1) return true;
      const content = body.slice(index + 1, end);
      if (content.length > 0) {
        if (depth >= MAX_SUBSTITUTION_DEPTH) return true;
        if (hasUnresolvableCommandSubstitution(content, depth + 1)) return true;
      }
      index = end;
      continue;
    }
    if (ch === '$' && body[index + 1] === '(') {
      if (body[index + 2] === '(') {
        // 算术展开 `$((...))` 不是命令替换；内部仍可能嵌套真正的 `$()` / 反引号。
        const end = findBalancedParenthesesEnd(body, index + 1);
        if (end === -1) return true;
        if (hasUnresolvableHeredocSubstitution(body.slice(index + 2, end), depth)) return true;
        index = end;
        continue;
      }
      const end = findBalancedParenthesesEnd(body, index + 1);
      if (end === -1) return true;
      const content = body.slice(index + 2, end);
      if (content.length > 0) {
        if (depth >= MAX_SUBSTITUTION_DEPTH) return true;
        if (hasUnresolvableCommandSubstitution(content, depth + 1)) return true;
      }
      index = end;
      continue;
    }
  }
  return false;
}

/**
 * 命令替换（`$()` / 反引号）是否**结构无法解析**（括号 / 反引号未闭合或嵌套过深）。
 *
 * 只用来把「无法放宽」的**原因说清楚**，不参与权限判定（判定在网关）。
 * 关键区别：**存在合法的 `$()` 不等于结构无法解析** —— 现场
 * `curl ... && curl ...; echo "$(docker exec capy2api sh -c '...')"; ...` 的替换是
 * 完全闭合的，之前仅凭「有引号外 `$(`」就报「结构无法解析」，答非所问。这里按网关
 * `extractCommandSubstitutionContents` / `hasDecomposableApprovalScope` 同一口径，
 * 只有真的配不平或嵌套超过 `MAX_SUBSTITUTION_DEPTH` 层才返回 `true`。
 *
 * 双引号内的 `$()` **会**展开，所以照常检查；单引号内的才算字面量。
 * heredoc 按分隔符是否加引号区分：`<<'PY'` 的正文是字面量，跳过；`<<EOF` 的正文
 * 会展开，按引号无关扫描。
 */
function hasUnresolvableCommandSubstitution(command: string, depth = 0): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const pendingHeredocs: HeredocHeader[] = [];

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

    if (!inDouble && ch === '<' && command[index + 1] === '<' && command[index + 2] !== '<') {
      const header = readHeredocHeader(command, index);
      if (header) {
        pendingHeredocs.push(header);
        index = header.endIndex;
        continue;
      }
    }

    if (!inDouble && (ch === '\n' || ch === '\r') && pendingHeredocs.length > 0) {
      let cursor = index + 1;
      if (ch === '\r' && command[cursor] === '\n') cursor += 1;
      for (const header of pendingHeredocs) {
        const consumed = consumeHeredocBody(command, cursor, header);
        if (!header.quoted && hasUnresolvableHeredocSubstitution(consumed.body, depth)) {
          return true;
        }
        cursor = consumed.nextIndex;
      }
      pendingHeredocs.length = 0;
      index = cursor - 1;
      continue;
    }

    if (ch === '`') {
      const end = command.indexOf('`', index + 1);
      if (end === -1) return true;
      const content = command.slice(index + 1, end);
      if (content.length > 0) {
        if (depth >= MAX_SUBSTITUTION_DEPTH) return true;
        if (hasUnresolvableCommandSubstitution(content, depth + 1)) return true;
      }
      index = end;
      continue;
    }

    if (ch === '$' && command[index + 1] === '(') {
      if (command[index + 2] === '(') {
        // 算术展开 `$((n+1))` 不是命令替换（常见于 `sed -n "$((n+1))p"`），不能
        // 因此报「命令替换结构无法解析」；内部若嵌套真正的 `$()` / 反引号再检查。
        const end = findBalancedParenthesesEnd(command, index + 1);
        if (end === -1) return true;
        if (hasUnresolvableCommandSubstitution(command.slice(index + 2, end), depth)) {
          return true;
        }
        index = end;
        continue;
      }
      const end = findBalancedParenthesesEnd(command, index + 1);
      if (end === -1) return true;
      const content = command.slice(index + 2, end);
      if (content.length > 0) {
        if (depth >= MAX_SUBSTITUTION_DEPTH) return true;
        if (hasUnresolvableCommandSubstitution(content, depth + 1)) return true;
      }
      index = end;
    }
  }
  return false;
}

/**
 * 命令是否包含**顶层**语句分隔符（`;` / `&&` / `||` / `|` / `&` / 换行）。
 *
 * 与网关 `tools/bash-arity.ts` 的 `splitShellStatements` 同一口径（引号内的不算，
 * `2>&1` / `&>` 这类重定向不算，heredoc 正文与算术表达式内的也不算）。判据只需回答
 * 「是不是多语句」，不必真的切分。
 */
function containsShellStatementSeparator(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let arithmeticDepth = 0;
  const pendingHeredocs: HeredocHeader[] = [];

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;

    // 算术展开 / 算术命令内部：`<<` 是位移不是 heredoc，`|` / `&` 是位运算。
    if (arithmeticDepth > 0) {
      if (ch === '(') arithmeticDepth += 1;
      else if (ch === ')') arithmeticDepth -= 1;
      continue;
    }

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

    if (ch === '$' && command[index + 1] === '(' && command[index + 2] === '(') {
      arithmeticDepth = 2;
      index += 2;
      continue;
    }
    if (ch === '(' && command[index + 1] === '(') {
      arithmeticDepth = 2;
      index += 1;
      continue;
    }

    if (ch === '<' && command[index + 1] === '<' && command[index + 2] !== '<') {
      const header = readHeredocHeader(command, index);
      if (header) {
        pendingHeredocs.push(header);
        index = header.endIndex;
        continue;
      }
    }

    if ((ch === '\n' || ch === '\r') && pendingHeredocs.length > 0) {
      let cursor = index + 1;
      if (ch === '\r' && command[cursor] === '\n') cursor += 1;
      for (const header of pendingHeredocs) {
        cursor = consumeHeredocBody(command, cursor, header).nextIndex;
      }
      pendingHeredocs.length = 0;
      index = cursor - 1;
      continue;
    }

    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|') return true;
    if (ch === '&') {
      const previous = command[index - 1];
      const next = command[index + 1];
      // `2>&1` / `<&` / `&>file` 是重定向，不是语句边界。
      if (previous === '>' || previous === '<' || next === '>') continue;
      return true;
    }
  }
  return false;
}

function deriveBashLikeAlwaysPatterns(previewAction: string | undefined, scope: string): string[] {
  if (!isBashLikePreviewAction(previewAction)) {
    return [];
  }

  // 与网关 `bash-arity.ts` 的 `containsDynamicShellEvaluation` 同一口径：含命令
  // 替换或**多条语句**的命令，网关故意不下发任何 always 候选。
  //
  // 原因不是保守，而是审批模式是**单条语句**的前缀（`cd *`）而 `wildcardMatch`
  // 的 `*` 带 `s` 标记、会跨语句命中：`cd *` 能覆盖 `cd x && rm -rf ~`。前端若在
  // 这里凭 scope 自造 `echo *` / `cd *` 并作为 alwaysOverride 提交，就等于绕开
  // 网关的安全策略，把它持久化成永久规则。
  // 复合语句整体是「一条命令」但没有可拆分的单命令前缀（`for *` 会覆盖任意循环体），
  // 网关同样不下发候选；前端不能在这里凭 scope 自造 `for *` 之类的永久规则。
  if (containsShellCompoundStatement(scope)) {
    return [];
  }
  if (containsCommandSubstitution(scope) || containsShellStatementSeparator(scope)) {
    return [];
  }

  const primaryTokens = readPrimaryCommandTokens(
    tokenizeShellCommand(stripRedirectionsForPatterns(scope.trim())),
  );
  if (primaryTokens.length === 0) {
    return [];
  }

  const patterns = new Set<string>();

  if (primaryTokens.length > 2) {
    patterns.add(`${primaryTokens.slice(0, -1).join(' ')} *`);
  }

  if (primaryTokens[0]) {
    patterns.add(`${primaryTokens[0]} *`);
  }

  patterns.delete(scope.trim());
  return [...patterns];
}

function parseNamespaceLikeSegments(value: string): string[] | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed) || !trimmed.includes(':')) {
    return null;
  }

  const segments = trimmed.split(':');
  if (segments.length < 2) {
    return null;
  }

  return segments.every((segment) => NAMESPACE_PATTERN_SEGMENT.test(segment)) ? segments : null;
}

function deriveNamespaceLikeAlwaysPatterns(scope: string): string[] {
  const segments = parseNamespaceLikeSegments(scope);
  if (!segments) {
    return [];
  }

  const patterns = new Set<string>();
  for (let keepCount = segments.length - 1; keepCount >= 1; keepCount -= 1) {
    patterns.add(`${segments.slice(0, keepCount).join(':')}:*`);
  }

  patterns.delete(scope.trim());
  return [...patterns];
}

function countNonControlTokens(pattern: string): number {
  return tokenizeShellCommand(pattern).filter((token) => !SHELL_CONTROL_TOKENS.has(token)).length;
}

function countPatternSpecificity(pattern: string): number {
  const namespaceSegments = parseNamespaceLikeSegments(pattern);
  if (namespaceSegments) {
    let meaningfulCount = namespaceSegments.length;
    while (meaningfulCount > 0 && namespaceSegments[meaningfulCount - 1] === '*') {
      meaningfulCount -= 1;
    }
    return meaningfulCount;
  }

  return countNonControlTokens(pattern);
}

function isValidBashLikeAlwaysPattern(pattern: string): boolean {
  const tokens = tokenizeShellCommand(pattern.trim());
  if (tokens.length === 0) {
    return false;
  }

  return readPrimaryCommandTokens(tokens).length === tokens.length;
}

function resolveAlwaysCandidates(
  previewAction: string | undefined,
  scope: string,
  always: string[] | undefined,
): string[] {
  const fallbackPatterns = [
    ...deriveBashLikeAlwaysPatterns(previewAction, scope),
    ...deriveNamespaceLikeAlwaysPatterns(scope),
  ];
  const shouldFilterAsBash = isBashLikePreviewAction(previewAction);
  if (!shouldFilterAsBash && (!always || always.length === 0)) {
    return fallbackPatterns;
  }

  const candidates = new Map<string, number>();

  for (const pattern of always ?? []) {
    const trimmed = pattern.trim();
    if (trimmed.length === 0 || trimmed === scope) {
      continue;
    }
    if (shouldFilterAsBash && !isValidBashLikeAlwaysPattern(trimmed)) {
      continue;
    }
    candidates.set(trimmed, countPatternSpecificity(trimmed));
  }

  for (const pattern of fallbackPatterns) {
    const trimmed = pattern.trim();
    if (trimmed.length === 0 || trimmed === scope) {
      continue;
    }
    candidates.set(
      trimmed,
      Math.max(candidates.get(trimmed) ?? 0, countPatternSpecificity(trimmed)),
    );
  }

  return [...candidates.entries()]
    .sort((left, right) => {
      if (right[1] !== left[1]) {
        return right[1] - left[1];
      }
      return right[0].length - left[0].length;
    })
    .map(([pattern]) => pattern);
}

/**
 * 档位实际要保存的 pattern 列表。
 *
 * 单语句命令（无 `patterns`）回退成 `[pattern]`，与改动前完全一致；多语句命令
 * 返回逐段的整组 pattern。**所有提交点都必须走本函数**——直接取 `level.pattern`
 * 只会保存第一段，很长一段时间里表现为「批准了同类指令，下次还问」。
 */
export function resolveScopeLevelPatterns(level: AlwaysScopeLevel | undefined): string[] {
  if (!level) return [];
  if (level.patterns && level.patterns.length > 0) return level.patterns;
  return level.pattern ? [level.pattern] : [];
}

/**
 * 把网关下发的逐段分组整理成「每档的 pattern 集合」。
 *
 * 返回 `null` 表示没有可用的分组信息（旧网关 / 非 bash 工具 / 含命令替换），
 * 调用方应回退到原来的扁平 `always` 推导，行为与改动前一致。
 */
function collectGroupedPatterns(
  alwaysGroups: PermissionAlwaysGroup[] | undefined,
  scope: string,
): { partial: string[]; base: string[] } | null {
  if (!alwaysGroups || alwaysGroups.length === 0) return null;
  const partial: string[] = [];
  const base: string[] = [];
  for (const group of alwaysGroups) {
    if (group.partial && group.partial !== scope && !partial.includes(group.partial)) {
      partial.push(group.partial);
    }
    if (group.base && group.base !== scope && !base.includes(group.base)) {
      base.push(group.base);
    }
  }
  if (partial.length === 0) return null;
  return { partial, base };
}

/**
 * 是否存在真正的**命令替换**语法（`$()` 或反引号），排除算术展开 `$((...))`。
 *
 * 与粗判 `containsCommandSubstitution` 分工：粗判回答「要不要额外人工审批」（保守，
 * `$((` 也算），本函数只用于前端**风险提示**——`echo $((1+2))` 是纯算术，不该被
 * 提示「可能把参数当代码执行」。注意 `$(( $(id) + 1 ))` 里仍有真正的 `$(`，
 * 因此按「`$(` 后不是 `(`」逐处判断，而不是简单判断是否包含 `$((`。
 */
function containsCommandSubstitutionSyntax(command: string): boolean {
  if (command.includes('`')) return true;
  let from = 0;
  while (true) {
    const index = command.indexOf('$(', from);
    if (index === -1) return false;
    if (command[index + 2] !== '(') return true;
    from = index + 2;
  }
}

/**
 * 「含命令替换」时给放宽档位补一句风险提示。
 *
 * 这类命令（`node -e '<任意脚本>'`、`bash -c '<任意脚本>'`）的首命令名本身就是
 * 解释器，所以「同类指令 = `node *`」覆盖的不只是 `node script.mjs`，也包括
 * `node -e <任意代码>`。档位卡片只写 `node *` 会让人以为只是「node 相关命令」，
 * 而实际批准的是任意代码执行——这条提示必须跟着档位走，不能只在「本次执行」区
 * 说一次。
 *
 * 判据与网关的粗判同一口径（引号无关），但排除算术展开 `$((...))`：它不执行
 * 内层命令，提示它「可能把参数当代码执行」是误报。
 */
function describeDynamicEvaluationRisk(previewAction: string | undefined, scope: string): string {
  if (!isBashLikePreviewAction(previewAction)) return '';
  if (!containsCommandSubstitutionSyntax(scope)) return '';
  return '（含 $() / 反引号：这类命令可能把参数当代码执行）';
}

/**
 * PTC（`run_code`）专属的三档授权范围。
 *
 * 仍然返回三档（与 bash/MCP 的结构契约一致）：中间档置灰并说明 PTC 没有中间粒度，
 * 最宽档承载 `run_code:*`。后端 `runCodePermissionDeriver` 固定下发这条候选——它只
 * 覆盖 `code_exec` 类别（当前只有 run_code），不是任意工具的 `*`。
 *
 * 之前 PTC 的 `always` 是空数组，前端只能把精确 scope（代码前缀）当唯一可用档，
 * 用户点「本会话允许 / 永久允许」保存下来的是一条几乎不会再次命中的授权，于是每段
 * 新脚本都要重新申请。这里给 PTC 专属档位，让「所有 PTC 调用」真正生效。
 */
function categorizeCodeExecAlwaysPatterns(
  scope: string,
  always: string[] | undefined,
): AlwaysScopeLevel[] {
  // 中间档候选：网关按本次脚本静态扫描到的工具集合下发的 `run_code:tools-...`。
  // 没有候选（纯计算 / 含动态调用）时该档保持置灰，不凭空自造「任意脚本」范围。
  const toolsetPattern = (always ?? []).find((pattern) =>
    pattern.startsWith(CODE_EXEC_TOOLSET_PREFIX),
  );
  const toolset = toolsetPattern ? parseCodeExecToolset(toolsetPattern) : null;
  const middleLevel: AlwaysScopeLevel = toolsetPattern
    ? {
        label: '同类脚本',
        description: `允许后续脚本调用的工具全部落在本次用到的工具里（${toolset && toolset.length > 0 ? toolset.join('、') : '…'}）。`,
        pattern: toolsetPattern,
        category: 'partial',
      }
    : {
        label: '同类脚本',
        description: 'PTC 脚本按整段代码授权，没有可用的中间放宽粒度。',
        pattern: scope,
        category: 'partial',
        unavailable: true,
      };
  return [
    {
      label: '仅本次代码',
      description: '只批准当前这一段脚本，不会扩大到后续其它 PTC 脚本。',
      pattern: scope,
      category: 'full',
    },
    middleLevel,
    {
      label: '所有 PTC 调用',
      description: '允许后续任意 run_code 脚本（可调用其它工具）；选“本会话/永久允许”后生效。',
      pattern: CODE_EXEC_WIDEST_PATTERN,
      category: 'base',
    },
  ];
}

/**
 * 把 `always` 候选 + previewAction/scope 归成**固定三档**授权范围：
 * - full：完整命令（最窄，恒可用）
 * - partial：中间档（同子命令）
 * - base：最宽档（同类指令）
 *
 * **三档始终返回**，没有候选的档用 `unavailable: true` 标记而不是从数组里删掉：
 * 用户看到的是「本来有这三档，但这条命令只允许最窄那档」，而不是三个一模一样的
 * 卡片，也不是「选项莫名消失了」。
 *
 * 缺档时 `pattern` 仍填 `scope`（保持结构稳定，提交侧不会用到它——UI 不允许选中）；
 * 真正的宽度差异只由 `unavailable` 表达。
 */
export function categorizeAlwaysPatterns(
  previewAction: string | undefined,
  scope: string,
  always: string[] | undefined,
  alwaysGroups?: PermissionAlwaysGroup[],
): AlwaysScopeLevel[] {
  if (isCodeExecScope(scope)) {
    return categorizeCodeExecAlwaysPatterns(scope, always);
  }
  const fullCommand = scope;
  const unavailableReason = describeScopeLevelsUnavailable({ previewAction, scope, always });
  const riskHint = describeDynamicEvaluationRisk(previewAction, fullCommand);

  // 逐段分组优先：多语句命令每一段各有自己的 partial/base，档位对应整组 pattern。
  // 没有分组信息（旧网关 / 非 bash / 含命令替换）时继续走下面的扁平推导。
  const grouped = collectGroupedPatterns(alwaysGroups, fullCommand);
  if (grouped) {
    const partialPatterns = grouped.partial;
    // base 与 partial 完全相同（例如单段 `cd /a` 两档都是 `cd *`）时没有更宽的含义，
    // 标成不可用而不是渲染成两张一模一样的卡片。
    const baseSharesPartial =
      grouped.base.length === partialPatterns.length &&
      grouped.base.every((pattern) => partialPatterns.includes(pattern));
    const basePatterns = baseSharesPartial ? [] : grouped.base;

    return [
      {
        label: '仅本次指令',
        description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
        pattern: fullCommand,
        category: 'full',
      },
      {
        label: '同子命令',
        description:
          (partialPatterns.length > 1
            ? `每条语句各放宽一步（共 ${partialPatterns.length} 条）。`
            : '覆盖网关提供的相同子命令模式。') + riskHint,
        pattern: partialPatterns[0]!,
        ...(partialPatterns.length > 1 ? { patterns: partialPatterns } : {}),
        category: 'partial',
      },
      {
        label: '同类指令',
        description:
          basePatterns.length === 0
            ? '这条命令没有更宽的同类范围（每段都只有命令名本身）。'
            : (basePatterns.length > 1
                ? `每条语句各放宽到命令名（共 ${basePatterns.length} 条）。`
                : '覆盖网关提供的同类指令模式。') + riskHint,
        pattern: basePatterns[0] ?? fullCommand,
        ...(basePatterns.length > 1 ? { patterns: basePatterns } : {}),
        category: 'base',
        ...(basePatterns.length === 0 ? { unavailable: true as const } : {}),
      },
    ];
  }

  const seenPatterns = new Set<string>([fullCommand]);
  const uniqueAlways: string[] = [];
  const alwaysCandidates = resolveAlwaysCandidates(previewAction, scope, always);

  for (const pattern of alwaysCandidates) {
    if (pattern.trim().length === 0 || seenPatterns.has(pattern)) continue;
    seenPatterns.add(pattern);
    uniqueAlways.push(pattern);
  }

  const hasPartialPattern = uniqueAlways.length >= 1;
  const hasBasePattern = uniqueAlways.length >= 2;

  return [
    {
      label: '仅本次指令',
      description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
      pattern: fullCommand,
      category: 'full',
    },
    {
      label: '同子命令',
      description: hasPartialPattern
        ? '覆盖网关提供的相同子命令模式。' + riskHint
        : unavailableReason,
      pattern: hasPartialPattern ? uniqueAlways[0]! : fullCommand,
      category: 'partial',
      ...(hasPartialPattern ? {} : { unavailable: true as const }),
    },
    {
      label: '同类指令',
      description: hasBasePattern ? '覆盖网关提供的同类指令模式。' + riskHint : unavailableReason,
      pattern: hasBasePattern ? uniqueAlways[uniqueAlways.length - 1]! : fullCommand,
      category: 'base',
      ...(hasBasePattern ? {} : { unavailable: true as const }),
    },
  ];
}

/**
 * 权限弹窗里「无法放宽授权」的原因文案。
 *
 * 只在 `categorizeAlwaysPatterns` 没拿到可用档位时展示：不解释原因的话，用户会
 * 以为提取算法坏了，而不是「这条命令确实取不到可授权的片段」。
 *
 * **措辞不可退回「每次执行都要单独批准」**：能走到这里的命令仍然会因
 * `row.scope === scope` 的精确匹配**先命中**而放行，`resolveAlwaysPatterns` 也不会
 * 丢弃 `pattern === scope`。因此「永久允许」会把这条完整命令存进 `permission_grants`，
 * **一字不差的同一条命令下次直接放行**。说成「每次都要重批」是事实错误，会把用户
 * 导向「点了也没用」的错误结论。
 *
 * **措辞也不可断言「含命令替换 / 多条语句就不能放宽」**：这两类现在都支持逐段放宽
 * （网关把顶层语句与 `$()` 内层命令一起拆段）。能走到这里只说明**拆解失败**——
 * 替换全藏在单引号里（无法与 `bash -c` 重入区分）、括号未闭合、嵌套过深，
 * 或网关是没下发分组的旧版本。
 */
export function describeScopeLevelsUnavailable(input: {
  previewAction?: string;
  scope: string;
  always: string[] | undefined;
}): string {
  const tail = '只能按完整命令授权：相同命令会直接放行，命令有改动则重新询问。';
  if (isCodeExecScope(input.scope)) {
    const hasToolsetCandidate = Boolean(
      input.always?.some((pattern) => pattern.startsWith(CODE_EXEC_TOOLSET_PREFIX)),
    );
    if (hasToolsetCandidate) {
      return '可按「同类脚本」（本次用到的工具集合）或「所有 PTC 调用」放宽；没有更宽的中间档。';
    }
    if (!input.always || input.always.length === 0) {
      return 'PTC 脚本没有按命令前缀放宽的中间档；可按「所有 PTC 调用」授权后续 run_code 脚本。';
    }
    if (input.always.some((pattern) => pattern === CODE_EXEC_WIDEST_PATTERN || pattern === '*')) {
      return '网关只提供「所有 PTC 调用」这一档放宽范围（run_code:*），它已覆盖该工具的全部 PTC 调用，没有更窄或更宽的中间档。';
    }
    return 'PTC 脚本没有更宽的可用授权范围，只能按这一条代码授权。';
  }
  // shell 判据只对 bash 类工具有意义。`run_code` 的 scope 是
  // `run_code:<整段代码指纹>`（历史上是源码前 120 字符）——拿它去判「命令替换」
  // 会给出与该工具毫无关系的解释：现场 PTC 审批弹窗的「同类指令」写着「命令替换
  // （$() / 反引号）结构无法解析」，而用户眼前是一段正常的 JavaScript。
  if (isBashLikePreviewAction(input.previewAction)) {
    if (containsShellCompoundStatement(input.scope)) {
      return `复合语句（for / while / if / case 等）没有可拆分的单命令前缀，${tail}`;
    }
    if (hasUnresolvableCommandSubstitution(input.scope)) {
      return `命令替换（$() / 反引号）结构无法解析（括号未闭合或嵌套过深），${tail}`;
    }
    // 引号内的 `$()` / 反引号**不再单列一条原因**：当前这层 shell 不展开，网关会
    // 按普通语句处理并下发逐段分组，正常情况下走不到这里。真走到了（旧版网关 /
    // 非 bash 工具）就让它落到下面「没有更宽范围」的通用分支——曾经这里写的是
    // 「单引号内的 $() 不会在当前 shell 展开，但无法排除 bash -c / eval 这类重入」，
    // 对 `node -e '…`…`…'` 这种 JS 模板串场景完全是答非所问（现场反馈），
    // 会把人误导去翻一个并不存在的语法错误。
    if (containsShellStatementSeparator(input.scope)) {
      return `多条语句 / 管道未能拆出可授权片段，${tail}`;
    }
  }
  if (!input.always || input.always.length === 0) {
    return '当前没有可放宽的授权范围，只能按这一条命令授权。';
  }
  if (input.always.includes('*')) {
    // `*` 已经是最宽范围（该工具的任意调用）。这与「没有更宽的可用范围」是两件
    // 事：前者是「已到顶，没有中间档」，后者是「取不到可授权的片段」。混成一句
    // 会让用户去翻代码找「为什么解析失败」，而实际原因只是这里只有两档可选。
    return '网关只提供「所有调用」这一档放宽范围（*），它已覆盖该工具的全部调用，没有更窄或更宽的中间档。';
  }
  return '当前没有更宽的可用授权范围，只能按这一条命令授权。';
}

/**
 * 只保留**可用**档位（剔除 `unavailable` 标记项）。
 *
 * 三档结构是为「让用户看出这条命令本来有哪几个宽度」而保留的，但那条信息只该
 * 出现在完整弹窗（`PermissionPrompt` 用置灰卡片解释原因）。任何**紧凑 / 批量**
 * 视觉列表（通知中心、内联快捷条、右栏审批区）都必须先过本函数，理由有两条，
 * 且都会造成可见的错误：
 *
 * 1. 不可用档的 `pattern` 按契约填的是 `scope`，与 full 档**完全相同**。这些
 *    列表的选中判定普遍是 `selectedCategory === level.category ||
 *    selectedScopePattern === level.pattern`（pattern 那条是为了跨请求恢复选择
 *    对象时仍能高亮），于是只要当前选中的是 full 档，不可用档也会一起高亮。
 * 2. 它们渲染出来就是可点按钮，点下去提交的 pattern 与「仅本次指令」一模一样
 *    —— 用户以为放宽了范围，实际静默降级成单命令授权。
 */
export function selectAvailableScopeLevels(levels: AlwaysScopeLevel[]): AlwaysScopeLevel[] {
  return levels.filter((level) => level.unavailable !== true);
}

/**
 * 默认选中档位下标：**最宽的有效档**（跳过 pattern 与 scope 完全相同的档）。
 *
 * 三档都等于 scope 时（网关没有任何更宽候选）退回第一档——此时选哪一档结果
 * 都一样，但至少不会让人误以为默认已放宽。UI 的初始选中与
 * `resolveAlwaysScopeSelection` 共用本函数，避免两处默认口径分叉。
 */
function resolveWidestEffectiveLevelIndex(levels: AlwaysScopeLevel[], scope: string): number {
  for (let index = levels.length - 1; index >= 0; index -= 1) {
    const level = levels[index];
    // 不可用档与「本身等于 scope」的档都不能当默认：前者不可选，后者不是放宽。
    if (!level || level.unavailable === true) continue;
    if (level.pattern !== scope) return index;
  }
  return 0;
}

/**
 * Effective "always" scope level: the user-picked category when present,
 * otherwise the **widest effective** level (skipping levels that still equal
 * `scope`). Single implementation shared by all permission surfaces so the
 * default selection cannot drift between them.
 *
 * 默认不能简单取 `levels[levels.length - 1]`：`categorizeAlwaysPatterns` 在
 * 网关没有任何更宽候选时会返回三档全等于 `scope`，此时「最宽档」并不是放宽，
 * 只是同一串命令换个名字。
 */
export function resolveAlwaysScopeSelection(
  previewAction: string | undefined,
  scope: string,
  always: string[] | undefined,
  selectedCategory?: AlwaysScopeLevel['category'],
  alwaysGroups?: PermissionAlwaysGroup[],
): {
  levels: AlwaysScopeLevel[];
  availableLevels: AlwaysScopeLevel[];
  selectedLevel: AlwaysScopeLevel | undefined;
} {
  const levels = categorizeAlwaysPatterns(previewAction, scope, always, alwaysGroups);
  const selectedLevel =
    (selectedCategory ? levels.find((level) => level.category === selectedCategory) : undefined) ??
    levels[resolveWidestEffectiveLevelIndex(levels, scope)];
  // `levels` 保留完整三档（完整弹窗要展示置灰说明位）；
  // 紧凑列表直接消费 `availableLevels`，别再各自过滤——漏一处就是静默降级按钮。
  return { levels, availableLevels: selectAvailableScopeLevels(levels), selectedLevel };
}

/**
 * 三档卡片里「这一档实际授权什么」的展示文本。
 *
 * 两处都不能直接铺 `level.pattern`：
 *
 * 1. PTC（`run_code`）的精确档 pattern 是 `run_code:<整段代码指纹>`（历史上是源码前
 *    120 字符），直接铺出来既读不懂也不完整，而完整代码就在「待执行代码」块里。
 * 2. `run_code:*` / `*` 是通配，读者无法据此判断范围有多大（对 PTC 它表示「所有 PTC 调用」）。
 *
 * **只改展示，不改提交值**：真正提交给网关的仍是 `level.pattern` /
 * `level.patterns`（见 `resolveScopeLevelPatterns`）。
 */
const CJK_CHAR = /[\u4e00-\u9fff]/;

/** `formatAlwaysScopePattern` 的可选上下文；缺项时退化成更保守的文案。 */
export interface AlwaysScopePatternContext {
  /**
   * 工具**显示名**（`toolDisplayName(...)` 的结果）。
   *
   * 缺省时 `*` 退化成「所有调用」——紧凑列表（右栏审批区）拿不到工具名，
   * 那里少一层信息好过显示一个裸 `*`。
   */
  toolName?: string;
  /** 该档是否为「仅本次」档（`category === 'full'`）。 */
  isFullScope?: boolean;
  /** 本次请求是否带待执行原文（`codePreview`）。 */
  hasCodePreview?: boolean;
}

/**
 * 授权档位的 `pattern` 该显示成什么。
 *
 * **所有**展示 pattern 的地方都必须过这里（完整弹窗、通知中心、内联权限条、
 * 右栏审批区）——直接铺 `level.pattern` 会出现两类肉眼可见的错误：
 *
 * 1. PTC（`run_code`）的精确档 pattern 是 `run_code:<整段代码指纹>`（历史上是源码前
 *    120 字符），直接铺出来既读不懂也不完整，而完整代码在弹窗的「待执行代码」块里。
 * 2. `run_code:*` / `*` 是通配，读者无法据此判断范围有多大（对 PTC 它是「所有 PTC 调用」）。
 *
 * **只改展示，不改提交值**：真正提交给网关的仍是 `level.pattern` /
 * `level.patterns`（见 `resolveScopeLevelPatterns`）。
 */
export function formatAlwaysScopePattern(
  pattern: string,
  context: AlwaysScopePatternContext = {},
): string {
  if (context.isFullScope === true && context.hasCodePreview === true) {
    return '本次提交的这段代码';
  }
  if (context.isFullScope === true && isCodeExecScope(pattern)) {
    return '本次提交的代码';
  }
  if (pattern === CODE_EXEC_WIDEST_PATTERN) {
    return '所有 PTC 调用';
  }
  if (pattern.startsWith(CODE_EXEC_TOOLSET_PREFIX)) {
    const tools = parseCodeExecToolset(pattern) ?? [];
    return tools.length > 0 ? `同类脚本（${tools.join('、')}）` : '同类脚本';
  }
  if (pattern.startsWith(CODE_EXEC_SCOPE_PREFIX) && !pattern.includes('*')) {
    return '本次提交的代码';
  }
  if (pattern === '*') {
    const toolName = context.toolName?.trim() ?? '';
    if (toolName.length === 0) return '所有调用';
    // 中文名与「调用」之间不留空格（「所有 PTC 模式调用」），英文名留一个
    // （「所有 bash 调用」）—— 统一加空格会读成排版错误。
    const gap = CJK_CHAR.test(toolName) ? '' : ' ';
    return `所有 ${toolName}${gap}调用`;
  }
  return pattern;
}

export interface PermissionPromptProps {
  requestId: string;
  toolName: string;
  scope: string;
  reason: string;
  riskLevel: PermissionRiskLevel;
  previewAction?: string;
  /**
   * 待执行内容的原文（目前只有 `run_code` / PTC 会下发）。
   *
   * 渲染成代码块。`scope` 是权限匹配键、`previewAction` 只有一句概括，两者都
   * 不足以让审批人判断「这段脚本到底要做什么」——批准会写文件 / 跑命令的代码时
   * 必须能读到代码本身。缺省时不渲染该区块。
   */
  codePreview?: string;
  /**
   * Broad-approval patterns (e.g. `["ls *"]`). When present and different
   * from `scope`, rendered as chips under "本会话允许会同时覆盖" so the
   * user understands the widening effect of picking session/permanent.
   */
  always?: string[];
  /**
   * 网关下发的**逐段**候选（仅 bash 类工具有）。
   *
   * 多语句命令（`cd /a && dotnet build b`）的 `always` 是整组扁平聚合，无法看出
   * 「哪条 pattern 对应哪一段」；本字段保留分组，三档才能按「每段各放宽一步」渲染。
   * 缺省时回退到 `always` 的扁平推导，与非 bash 工具行为一致。
   */
  alwaysGroups?: PermissionAlwaysGroup[];
  pendingDecision?: PermissionDecision | null;
  /**
   * 父代理自动裁决进行中（权限请求 `status === 'deciding'`）。
   *
   * 此时请求仍然存活（不能从界面抹掉，否则弹窗会「一闪而过」），但用户不能
   * 再提交决策（回复路由只接受 `pending`，点按钮只会得到 409）。渲染成不可
   * 操作并提示「正在裁决」，等裁决结果通过 `permission_replied` 收口。
   */
  deciding?: boolean;
  errorMessage?: string;
  onDecide: (
    requestId: string,
    decision: PermissionDecision,
    scopeLevel?: AlwaysScopeLevel,
  ) => void;
  /**
   * Callback invoked when the user selects a scope level from the categorized
   * "always" patterns. The parent can use this to adjust the approval scope
   * sent to the gateway. When omitted, the default behavior (approve with
   * the broadest pattern) is used.
   */
  onScopeLevelChange?: (level: AlwaysScopeLevel) => void;
  /**
   * Title of the session that originated the permission request.
   * When provided, rendered above the tool name so the user knows which
   * session is asking. When omitted, the session indicator is hidden.
   */
  sessionTitle?: string;
  /**
   * Callback invoked when the user clicks the session title link.
   * Typically navigates to `/chat/<sessionId>`. When omitted, the
   * session title is rendered as plain text (no link).
   */
  onNavigateToSession?: () => void;
  style?: CSSProperties;
}

const RISK_COLORS: Record<string, string> = {
  low: color.success,
  medium: color.contrast,
  high: color.danger,
};

const RISK_LABELS: Record<string, string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
};

export function PermissionPrompt({
  requestId,
  toolName,
  scope,
  reason,
  riskLevel,
  previewAction,
  codePreview,
  always,
  alwaysGroups,
  pendingDecision = null,
  deciding = false,
  errorMessage,
  onDecide,
  onScopeLevelChange,
  sessionTitle,
  onNavigateToSession,
  style,
}: PermissionPromptProps) {
  const riskColor = RISK_COLORS[riskLevel] ?? 'var(--fg-muted)';
  const decisionOptions = getPermissionDecisionOptions(riskLevel);
  const activeDecision = pendingDecision
    ? (decisionOptions.find((option) => option.decision === pendingDecision) ?? null)
    : null;
  const isSubmitting = activeDecision !== null;
  const isDeciding = deciding === true;
  const isBusy = isSubmitting || isDeciding;
  // 是否有可展示的待执行原文。同时决定「仅本次」档的 pattern 怎么显示：
  // PTC 的精确档 pattern 是 `run_code:<整段代码指纹>`，直接铺出来读不懂。
  const hasCodePreview = codePreview !== undefined && codePreview.trim().length > 0;

  // Categorize always patterns into selectable scope levels
  const scopeLevels = categorizeAlwaysPatterns(previewAction, scope, always, alwaysGroups);
  // 初始选中「最宽的有效档」，与 `resolveAlwaysScopeSelection` 同一口径——
  // 两处默认值一旦分叉，弹窗里高亮的档位与实际提交的 alwaysOverride 就会不一致。
  const [selectedLevelIndex, setSelectedLevelIndex] = useState(() =>
    resolveWidestEffectiveLevelIndex(scopeLevels, scope),
  );
  const selectedScopeLevel = scopeLevels[selectedLevelIndex] ?? scopeLevels[scopeLevels.length - 1];

  // 无任何更宽可用档（只有完整命令）时，按钮 hint 里的「同类命令」不成立：
  // 实际作用域就是**完全相同的这一条命令**（`exactOnly` 仍允许 `row.scope === scope`
  // 精确命中）。不改的话，用户会以为「本会话允许」能覆盖别的 curl 参数组合。
  const hasWiderAvailable = scopeLevels.some(
    (level) => level.category !== 'full' && level.unavailable !== true,
  );
  const isCodeExec = isCodeExecScope(scope);
  const widensScope = selectedScopeLevel !== undefined && selectedScopeLevel.pattern !== scope;
  const effectiveDecisionOptions = decisionOptions.map((option) => {
    if (option.decision === 'session') {
      if (isCodeExec) {
        return {
          ...option,
          hint: widensScope
            ? '本会话内后续所有 PTC 调用自动放行（按 Enter 快速确认）。'
            : '本会话内再遇到完全相同的这段代码时自动放行。',
        };
      }
      return hasWiderAvailable
        ? option
        : { ...option, hint: '本会话内再遇到完全相同的这条命令时自动放行。' };
    }
    if (option.decision === 'permanent') {
      if (isCodeExec) {
        return {
          ...option,
          hint: widensScope
            ? '写入工作区配置；后续任意会话的 PTC 调用都会自动放行。'
            : '写入工作区配置；后续会话遇到完全相同的这段代码时自动放行。',
        };
      }
      return hasWiderAvailable
        ? option
        : {
            ...option,
            hint: '写入工作区配置；后续会话遇到完全相同的这条命令时自动放行。',
          };
    }
    return option;
  });

  const containerRef = useRef<HTMLDivElement | null>(null);

  // Keyboard shortcuts: Enter = session (primary / recommended), Esc = reject.
  // We only bind while this prompt is mounted and only act when no other
  // modal input has focus (the popup itself or its buttons are fine, text
  // inputs elsewhere are not — we check `event.target` to avoid hijacking
  // typing in chat composers behind the popup).
  useEffect(() => {
    if (typeof window === 'undefined' || isBusy) return;

    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isImeComposingNativeEvent(event)) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        const isEditable =
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable === true;
        // Allow Esc/Enter from inside the prompt itself (buttons), block
        // when the user is actively typing in a chat composer / text field.
        if (isEditable && !containerRef.current?.contains(target)) return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        onDecide(requestId, 'reject', selectedScopeLevel);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        onDecide(requestId, 'session', selectedScopeLevel);
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isBusy, onDecide, requestId, selectedScopeLevel]);

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-label="权限请求"
      aria-busy={isSubmitting}
      style={{
        border: `1px solid ${riskLevel === 'high' ? 'color-mix(in oklch, var(--danger) 45%, transparent)' : 'var(--border-default, hsla(215, 18%, 50%, 0.12))'}`,
        borderRadius: 12,
        padding: 14,
        background: 'var(--bg-overlay)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        maxWidth: 440,
        minWidth: 340,
        maxHeight: 'calc(100vh - 80px)',
        overflowY: 'auto',
        scrollbarWidth: 'thin',
        scrollbarColor: 'rgba(148,163,184,0.25) transparent',
        boxShadow: '0 22px 56px rgba(15, 23, 42, 0.45)',
        willChange: 'transform, opacity',
        ...style,
      }}
    >
      {/*
        会话标题并入头部同一行（而不是独立一行）：标题是异步解析的（resolveSessionTarget
        拿到会话后才知道），单独一行会在首帧之后插进来 → 整张卡片内容下移一截 = 可见
        「跳动」。并进头部行后，无论标题何时到达都不改变卡片高度。
      */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span
          aria-hidden="true"
          style={{
            width: 22,
            height: 22,
            borderRadius: 6,
            background: `${riskColor}22`,
            color: riskColor,
            display: 'grid',
            placeItems: 'center',
            fontSize: 13,
            fontWeight: 700,
          }}
        >
          ⚠
        </span>
        <span
          style={{
            fontFamily: 'var(--font-mono, monospace)',
            fontSize: 13,
            fontWeight: 700,
            color: 'var(--accent)',
            letterSpacing: '-0.01em',
          }}
        >
          {toolName}
        </span>
        <span style={{ flex: 1 }} />
        {sessionTitle &&
          (onNavigateToSession ? (
            <button
              type="button"
              onClick={onNavigateToSession}
              title={`跳转到会话：${sessionTitle}`}
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'var(--accent)',
                fontWeight: 600,
                fontSize: 10.5,
                lineHeight: 1.2,
                maxWidth: 150,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              来自 {sessionTitle}
            </button>
          ) : (
            <span
              style={{
                fontSize: 10.5,
                lineHeight: 1.2,
                fontWeight: 600,
                color: 'var(--fg-muted)',
                maxWidth: 150,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              来自 {sessionTitle}
            </span>
          ))}
        <span
          style={{
            fontSize: 10,
            fontWeight: 700,
            padding: '2px 7px',
            borderRadius: 999,
            background: `${riskColor}22`,
            color: riskColor,
            textTransform: 'uppercase',
            letterSpacing: 0.5,
          }}
        >
          {RISK_LABELS[riskLevel]}
        </span>
      </div>

      <div
        style={{
          fontSize: 12,
          color: 'var(--fg-strong)',
          lineHeight: 1.55,
        }}
      >
        {reason}
      </div>

      <PromptSection label="本次执行">
        <code
          style={{
            display: 'block',
            fontFamily: 'var(--font-mono, monospace)',
            fontSize: 11.5,
            padding: '6px 8px',
            background: 'rgba(15,23,42,0.45)',
            border: '1px solid rgba(148,163,184,0.18)',
            borderRadius: 6,
            color: 'var(--fg-strong)',
            wordBreak: 'break-all',
            whiteSpace: 'pre-wrap',
            maxHeight: 120,
            overflowY: 'auto',
            scrollbarWidth: 'thin',
            scrollbarColor: 'rgba(148,163,184,0.25) transparent',
          }}
        >
          {previewAction ?? scope}
        </code>
      </PromptSection>

      {/* 待执行代码：仅 PTC（`run_code`）会带。审批人要能看到要批准的是什么，
          而不是只读一句「含 N 类有副作用子工具」。限高滚动，避免长脚本把弹窗
          撑成一整屏；`pre-wrap` 保留脚本原有的换行结构。 */}
      {hasCodePreview && (
        <PromptSection label="待执行代码">
          <pre
            style={{
              display: 'block',
              margin: 0,
              fontFamily: 'var(--font-mono, monospace)',
              fontSize: 11.5,
              lineHeight: 1.55,
              padding: '6px 8px',
              background: 'rgba(15,23,42,0.45)',
              border: '1px solid rgba(148,163,184,0.18)',
              borderRadius: 6,
              color: 'var(--fg-strong)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: 260,
              overflow: 'auto',
              scrollbarWidth: 'thin',
              scrollbarColor: 'rgba(148,163,184,0.25) transparent',
            }}
          >
            {codePreview}
          </pre>
        </PromptSection>
      )}

      <PromptSection label={'审批范围（选择后\u201c本会话/永久允许\u201d将覆盖该模式）'}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            borderRadius: 8,
            overflow: 'hidden',
          }}
        >
          {scopeLevels.map((level, index) => {
            const isUnavailable = level.unavailable === true;
            // 不可用档既不参与高亮也不可点：它是「这条命令没有这个宽度」的说明位。
            // 若允许它被选中，提交上去的 pattern 与「仅本次」完全相同，等于静默降级。
            const isSelected = !isUnavailable && index === selectedLevelIndex;
            const isDisabled = isBusy || isUnavailable;
            return (
              <button
                key={level.category}
                type="button"
                disabled={isDisabled}
                aria-disabled={isDisabled}
                onClick={() => {
                  if (isUnavailable) return;
                  setSelectedLevelIndex(index);
                  onScopeLevelChange?.(level);
                }}
                style={{
                  appearance: 'none',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                  padding: '8px 10px',
                  borderRadius: 6,
                  border: isSelected
                    ? '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))'
                    : '1px solid rgba(148,163,184,0.15)',
                  background: isSelected ? 'var(--bg-raised)' : 'var(--bg-overlay)',
                  boxShadow: isSelected ? 'var(--shadow-md)' : 'none',
                  cursor: isDisabled ? 'not-allowed' : 'pointer',
                  opacity: isUnavailable ? 0.5 : isBusy ? 0.7 : 1,
                  textAlign: 'left',
                  transition:
                    'border-color 120ms ease, background 120ms ease, box-shadow 120ms ease',
                }}
              >
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 10,
                    fontWeight: 700,
                    color: isSelected ? 'var(--accent)' : 'var(--fg-muted)',
                    letterSpacing: 0.3,
                  }}
                >
                  {level.label}
                  {isUnavailable ? (
                    <span
                      style={{
                        fontWeight: 600,
                        fontSize: 9,
                        padding: '1px 5px',
                        borderRadius: 999,
                        background: 'color-mix(in srgb, var(--fg-muted) 12%, transparent)',
                        color: 'var(--fg-muted)',
                        letterSpacing: 0,
                      }}
                    >
                      不可用
                    </span>
                  ) : null}
                </span>
                <span
                  style={{
                    fontSize: 11,
                    color: 'var(--fg-muted)',
                    lineHeight: 1.45,
                  }}
                >
                  {level.description}
                </span>
                <code
                  style={{
                    display: 'block',
                    fontFamily: 'var(--font-mono, monospace)',
                    fontSize: 11,
                    color: isSelected ? 'var(--accent)' : 'var(--fg-muted)',
                    wordBreak: 'break-all',
                    whiteSpace: 'pre-wrap',
                    lineHeight: 1.4,
                    maxHeight: 60,
                    overflowY: 'auto',
                    scrollbarWidth: 'thin',
                    scrollbarColor: 'rgba(148,163,184,0.25) transparent',
                  }}
                >
                  {isUnavailable
                    ? '—'
                    : level.patterns && level.patterns.length > 1
                      ? level.patterns.map((pattern) => (
                          <span key={pattern} style={{ display: 'block' }}>
                            {pattern}
                          </span>
                        ))
                      : formatAlwaysScopePattern(level.pattern, {
                          toolName,
                          isFullScope: level.category === 'full',
                          hasCodePreview,
                        })}
                </code>
              </button>
            );
          })}
        </div>
      </PromptSection>

      {(isBusy || errorMessage) && (
        <div
          role={errorMessage ? 'alert' : 'status'}
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            padding: '0.5rem 0.7rem',
            borderRadius: 8,
            border: errorMessage ? '1px solid rgba(248,113,113,0.28)' : `1px solid ${riskColor}33`,
            background: errorMessage ? 'rgba(127, 29, 29, 0.22)' : `${riskColor}12`,
            color: errorMessage ? '#fecaca' : 'var(--fg-strong)',
            fontSize: 11,
            lineHeight: 1.5,
          }}
        >
          <span aria-hidden="true" style={{ fontSize: 12, lineHeight: 1.2 }}>
            {errorMessage ? '⚠' : '⏳'}
          </span>
          <span>
            {errorMessage ??
              (isDeciding
                ? '父代理正在自动裁决，请稍候…'
                : `正在提交“${activeDecision?.label ?? '审批'}”，请稍候…`)}
          </span>
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
        {effectiveDecisionOptions.map((option) => {
          const isActive = pendingDecision === option.decision;
          const isPrimary = option.tone === 'primary';
          return (
            <button
              key={option.decision}
              type="button"
              aria-busy={isActive}
              disabled={isBusy}
              onClick={() => onDecide(requestId, option.decision, selectedScopeLevel)}
              title={option.hint}
              style={btnStyle(option.tone, {
                active: isActive,
                disabled: isBusy,
                primary: isPrimary,
              })}
            >
              {option.label}
              {isPrimary && !isBusy && (
                <span
                  aria-hidden="true"
                  style={{
                    marginLeft: 6,
                    fontSize: 9,
                    fontWeight: 700,
                    letterSpacing: 0.4,
                    opacity: 0.75,
                  }}
                >
                  推荐
                </span>
              )}
            </button>
          );
        })}
      </div>

      {!isBusy && !errorMessage && (
        <div
          style={{
            fontSize: 10,
            color: 'var(--fg-muted)',
            lineHeight: 1.5,
            letterSpacing: 0.1,
          }}
        >
          <kbd style={kbdStyle}>Enter</kbd> 本会话允许 · <kbd style={kbdStyle}>Esc</kbd> 拒绝
        </div>
      )}
    </div>
  );
}

function PromptSection({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span
        style={{
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: 0.5,
          textTransform: 'uppercase',
          color: 'var(--fg-muted)',
        }}
      >
        {label}
      </span>
      {children}
    </div>
  );
}

export function getPermissionDecisionOptions(
  _riskLevel: PermissionRiskLevel,
): PermissionDecisionOption[] {
  // Button order: destructive → narrowest allow → broader allow → broadest allow.
  // Left-to-right reading order climbs the safety-cost axis so the primary /
  // recommended action (本会话允许) sits after the explicit "just this once"
  // option and before the workspace-persisting "永久" action.
  return [
    { decision: 'reject', label: '拒绝', hint: '阻止本次调用，工具不会继续执行。', tone: 'danger' },
    {
      decision: 'once',
      label: '允许一次',
      hint: '只批准当前这一次工具调用，下一次相同命令仍会再次询问。',
      tone: 'secondary',
    },
    {
      decision: 'session',
      label: '本会话允许',
      hint: '本会话内自动批准同类命令（按 Enter 快速确认）。',
      tone: 'primary',
    },
    {
      decision: 'permanent',
      label: '永久允许',
      hint: '会写入工作区配置并在后续任意会话自动批准同类请求，请在确认风险后再使用。',
      tone: 'subtle',
    },
  ];
}

function btnStyle(
  tone: 'primary' | 'secondary' | 'subtle' | 'danger',
  options?: { active?: boolean; disabled?: boolean; primary?: boolean },
): CSSProperties {
  const base: Record<typeof tone, { fg: string; bg: string; border: string }> = {
    primary: {
      fg: 'var(--bg-overlay)',
      bg: 'var(--accent)',
      border: color.aux,
    },
    secondary: {
      fg: 'var(--fg-strong)',
      bg: 'rgba(99,102,241,0.14)',
      border: 'rgba(99,102,241,0.36)',
    },
    subtle: {
      fg: 'var(--fg-muted)',
      bg: 'transparent',
      border: 'rgba(148,163,184,0.28)',
    },
    danger: {
      fg: color.danger,
      bg: 'rgba(248,113,113,0.08)',
      border: 'rgba(248,113,113,0.32)',
    },
  } as const;
  const palette = base[tone];
  return {
    background: options?.active
      ? tone === 'primary'
        ? color.aux
        : 'var(--bg-raised)'
      : palette.bg,
    boxShadow: options?.active && tone !== 'primary' ? 'var(--shadow-sm)' : 'none',
    color: options?.active && tone !== 'primary' ? 'var(--fg-strong)' : palette.fg,
    border: `1px solid ${options?.active && tone !== 'primary' ? 'var(--border-default, hsla(215, 18%, 50%, 0.12))' : palette.border}`,
    borderRadius: 7,
    padding: tone === 'primary' ? '0.4rem 0.85rem' : '0.35rem 0.75rem',
    fontSize: 12,
    cursor: options?.disabled ? 'not-allowed' : 'pointer',
    fontWeight: tone === 'primary' ? 700 : 600,
    opacity: options?.disabled ? 0.72 : 1,
    transform: options?.active ? 'translateY(-1px)' : 'translateY(0)',
    transition: 'opacity 120ms ease, transform 120ms ease, background 120ms ease',
    display: 'inline-flex',
    alignItems: 'center',
  };
}

const kbdStyle: CSSProperties = {
  display: 'inline-block',
  fontFamily: 'var(--font-mono, monospace)',
  fontSize: 10,
  padding: '1px 5px',
  borderRadius: 4,
  background: 'rgba(148,163,184,0.12)',
  border: '1px solid rgba(148,163,184,0.28)',
  color: 'var(--fg-strong)',
  marginRight: 2,
};
