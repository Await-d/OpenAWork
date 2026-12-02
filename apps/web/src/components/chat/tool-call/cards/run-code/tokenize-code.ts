/**
 * 极简代码着色（纯函数、零依赖）。
 *
 * ## 为什么自己写而不引入 shiki / prism
 *
 * 只为一张工具卡的一个折叠区引入高亮引擎不划算：它们会带进几十到几百 KB 的
 * 语法定义、需要异步初始化、并给首屏加一条新的加载路径。而这里要解决的问题很窄——
 * 让一段几十行的 JS 里「注释 / 字符串 / 数字 / 关键字」与普通标识符区分开，读者
 * 能扫出结构即可。
 *
 * ## 一条必须守住的不变量
 *
 * **所有 token 的文本拼接起来必须逐字等于输入**。着色永远只是「包一层 span」，
 * 不允许丢字符、改空白、合并换行。这样即使词法分析猜错（例如把模板字符串里的
 * `${}` 当成普通文本），代价也仅是颜色不对——文本本身绝不会变形。
 *
 * 正因如此，本模块对「猜错」是容忍的：不追求词法正确，只追求**文本无损**。
 * 真需要精确高亮的场景应当在文件预览里做，而不是在聊天卡片的折叠区。
 */

export type CodeTokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword';

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

/** 高频语法关键字。刻意不含 `undefined` / `of` 这类语义偏标识符的词。 */
const KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'return',
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'default',
  'break',
  'continue',
  'new',
  'class',
  'extends',
  'import',
  'export',
  'from',
  'async',
  'await',
  'try',
  'catch',
  'finally',
  'throw',
  'typeof',
  'instanceof',
  'delete',
  'void',
  'yield',
  'in',
  'this',
  'null',
  'true',
  'false',
]);

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;
const DIGIT = /[0-9]/;

/**
 * 词法扫描：产出一维 token 流（**保留换行**，由 `tokenizeCodeLines` 负责切行）。
 *
 * 状态只有两个是跨字符持续存在的：块注释与字符串。其余都是「读一段就结束」。
 */
function scanTokens(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let buffer = '';
  const flushPlain = (): void => {
    if (buffer.length > 0) {
      tokens.push({ kind: 'plain', text: buffer });
      buffer = '';
    }
  };
  const push = (kind: CodeTokenKind, text: string): void => {
    flushPlain();
    tokens.push({ kind, text });
  };

  let index = 0;
  while (index < code.length) {
    const rest = code.slice(index);
    const char = code[index] ?? '';

    // 行注释：到行尾（不含换行符本身）
    if (rest.startsWith('//')) {
      const end = code.indexOf('\n', index);
      const stop = end < 0 ? code.length : end;
      push('comment', code.slice(index, stop));
      index = stop;
      continue;
    }

    // 块注释：可能跨行
    if (rest.startsWith('/*')) {
      const end = code.indexOf('*/', index + 2);
      const stop = end < 0 ? code.length : end + 2;
      push('comment', code.slice(index, stop));
      index = stop;
      continue;
    }

    // 字符串 / 模板字符串
    if (char === '"' || char === "'" || char === '`') {
      let cursor = index + 1;
      while (cursor < code.length) {
        const inner = code[cursor];
        if (inner === '\\') {
          cursor += 2;
          continue;
        }
        if (inner === char) {
          cursor += 1;
          break;
        }
        // 单 / 双引号字符串不跨行：遇到换行就停下（未闭合的字符串不该把后续代码全吃掉）。
        if (char !== '`' && inner === '\n') break;
        cursor += 1;
      }
      push('string', code.slice(index, Math.min(cursor, code.length)));
      index = Math.min(cursor, code.length);
      continue;
    }

    // 数字（含 0x / 小数 / 指数 / 分隔下划线）
    if (
      DIGIT.test(char) ||
      (char === '-' &&
        DIGIT.test(code[index + 1] ?? '') &&
        /[(,=:[!&|?+\-*/%<>]/.test(code[index - 1] ?? ' '))
    ) {
      const match = /^-?(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?n?)/.exec(rest);
      if (match) {
        push('number', match[0]);
        index += match[0].length;
        continue;
      }
    }

    // 标识符 / 关键字
    if (IDENT_START.test(char)) {
      let cursor = index + 1;
      while (cursor < code.length && IDENT_PART.test(code[cursor] ?? '')) cursor += 1;
      const word = code.slice(index, cursor);
      push(KEYWORDS.has(word) ? 'keyword' : 'plain', word);
      index = cursor;
      continue;
    }

    buffer += char;
    index += 1;
  }

  flushPlain();
  return tokens;
}

/**
 * 把代码切成「每行一组 token」。
 *
 * 行数即 `code.split('\n').length`（末尾换行会多出一个空行，与编辑器行号一致）。
 */
export function tokenizeCodeLines(code: string): CodeToken[][] {
  const tokens = scanTokens(code);
  const lines: CodeToken[][] = [[]];

  const append = (kind: CodeTokenKind, text: string): void => {
    if (text.length === 0) return;
    const current = lines[lines.length - 1];
    const last = current?.[current.length - 1];
    // 同行同色的相邻片段合并，避免生成大量只含单字符的 span。
    if (last && last.kind === kind) {
      last.text += text;
      return;
    }
    current?.push({ kind, text });
  };

  for (const token of tokens) {
    if (!token.text.includes('\n')) {
      append(token.kind, token.text);
      continue;
    }
    const parts = token.text.split('\n');
    for (const [partIndex, part] of parts.entries()) {
      if (partIndex > 0) lines.push([]);
      append(token.kind, part);
    }
  }

  return lines;
}

/** 文本无损校验：拼接结果必须与输入逐字相等。测试与调试用。 */
export function joinCodeLines(lines: readonly CodeToken[][]): string {
  return lines.map((line) => line.map((token) => token.text).join('')).join('\n');
}
