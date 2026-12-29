/**
 * 终端 → 对话引用的纯格式化层。
 *
 * 右键菜单把终端选区 / 最近输出作为文本上下文追加到当前会话输入框。终端内容
 * 可能很长且包含反引号，因此截断、尾部保留与代码围栏转义都收在这里，组件层
 * 只负责取文本并派发事件。
 */

export const TERMINAL_REFERENCE_MAX_CHARS = 8_000;
export const TERMINAL_REFERENCE_MAX_LINES = 200;

export interface TerminalReferenceLimits {
  maxChars: number;
  maxLines: number;
}

export const DEFAULT_TERMINAL_REFERENCE_LIMITS: TerminalReferenceLimits = {
  maxChars: TERMINAL_REFERENCE_MAX_CHARS,
  maxLines: TERMINAL_REFERENCE_MAX_LINES,
};

export interface TerminalReferenceContent {
  text: string;
  truncated: boolean;
}

/** xterm `IBuffer` 的最小结构（只取纯文本读取需要的成员，便于单测替身）。 */
export interface TerminalReferenceBufferLine {
  readonly isWrapped: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface TerminalReferenceBuffer {
  readonly length: number;
  getLine(y: number): TerminalReferenceBufferLine | undefined;
}

export interface TerminalReferenceTerminalInfo {
  terminalId: string;
  name?: string;
  description?: string;
  command?: string;
  cwd?: string;
}

export type TerminalReferenceScope = 'selection' | 'output';

export interface FormatTerminalReferenceInput {
  terminal: TerminalReferenceTerminalInfo;
  content: string;
  scope: TerminalReferenceScope;
  truncated?: boolean;
}

/**
 * 统一换行、去掉行尾空白与首尾空行；保留行首缩进（终端输出 / 代码片段依赖它）。
 */
function normalizeTerminalLines(raw: string): string[] {
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .split('\n');
  while (lines.length > 0 && (lines[0] ?? '').trim() === '') lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop();
  return lines;
}

/** 选区从头部保留（用户选中的开头通常才是目标片段）。 */
function capHead(
  lines: readonly string[],
  limits: TerminalReferenceLimits,
): TerminalReferenceContent {
  let truncated = false;
  let kept = lines;
  if (kept.length > limits.maxLines) {
    kept = kept.slice(0, limits.maxLines);
    truncated = true;
  }
  let text = kept.join('\n');
  if (text.length > limits.maxChars) {
    text = text.slice(0, limits.maxChars);
    truncated = true;
  }
  return { text, truncated };
}

/** 终端输出从尾部保留（最近出错 / 最近构建结果才是上下文重点）。 */
function capTail(
  lines: readonly string[],
  limits: TerminalReferenceLimits,
): TerminalReferenceContent {
  const kept: string[] = [];
  let chars = 0;
  let truncated = false;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined) continue;
    if (kept.length >= limits.maxLines) {
      truncated = true;
      break;
    }
    const separator = kept.length > 0 ? 1 : 0;
    if (chars + separator + line.length > limits.maxChars) {
      if (kept.length === 0) {
        kept.unshift(line.slice(Math.max(0, line.length - limits.maxChars)));
      }
      truncated = true;
      break;
    }
    kept.unshift(line);
    chars += separator + line.length;
  }

  return { text: kept.join('\n'), truncated };
}

/**
 * 读取 xterm 当前活动 buffer 的纯文本。`isWrapped` 的续行拼回上一逻辑行，
 * 避免把终端软换行误当成真实换行。
 */
export function extractTerminalBufferOutput(
  buffer: TerminalReferenceBuffer | null | undefined,
  limits: TerminalReferenceLimits = DEFAULT_TERMINAL_REFERENCE_LIMITS,
): TerminalReferenceContent | null {
  if (
    !buffer ||
    typeof buffer.length !== 'number' ||
    buffer.length <= 0 ||
    limits.maxChars <= 0 ||
    limits.maxLines <= 0
  ) {
    return null;
  }

  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    if (!line) continue;
    const text = line.translateToString(true);
    const previous = lines[lines.length - 1];
    if (line.isWrapped && previous !== undefined) {
      lines[lines.length - 1] = `${previous}${text}`;
    } else {
      lines.push(text);
    }
  }

  const normalized = normalizeTerminalLines(lines.join('\n'));
  if (normalized.length === 0) return null;
  return capTail(normalized, limits);
}

/**
 * 去掉 PTY 原始输出里的 ANSI 控制序列：
 * - CSI：ESC [ … final byte（0x40–0x7E）；
 * - OSC / DCS / SOS / PM / APC：ESC ] / P / X / ^ / _ …，以 BEL 或 ST（ESC \）结束；
 * - 其它两段式 ESC 转义（如 `ESC ( B`）。
 *
 * xterm buffer 路径已是纯文本，只有回落到 `outputTail` 时才需要这一步。
 */
function stripTerminalControlSequences(raw: string): string {
  let result = '';
  let index = 0;
  while (index < raw.length) {
    if (raw.charCodeAt(index) !== 0x1b) {
      result += raw.charAt(index);
      index += 1;
      continue;
    }
    const next = raw.charCodeAt(index + 1);
    if (next === 0x5b) {
      // ESC [
      index += 2;
      while (index < raw.length) {
        const code = raw.charCodeAt(index);
        index += 1;
        if (code >= 0x40 && code <= 0x7e) break;
      }
      continue;
    }
    if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
      index += 2;
      while (index < raw.length) {
        const code = raw.charCodeAt(index);
        if (code === 0x07) {
          index += 1;
          break;
        }
        if (code === 0x1b && raw.charCodeAt(index + 1) === 0x5c) {
          index += 2;
          break;
        }
        index += 1;
      }
      continue;
    }
    // 其他 ESC 转义：跳过 ESC，再跳过中间字节（0x20–0x2F）与一个终止字节（0x30–0x7E）。
    index += 1;
    while (index < raw.length) {
      const code = raw.charCodeAt(index);
      if (code < 0x20 || code > 0x2f) break;
      index += 1;
    }
    if (index < raw.length) index += 1;
  }
  return result;
}

/**
 * 终端输出的唯一读取入口：优先 xterm 本地 buffer（含回滚，已渲染为纯文本），
 * 不可用时回落到服务端同步的 `outputTail`（先剥离原始 ANSI 控制序列）。
 */
export function extractTerminalOutputReference(
  buffer: TerminalReferenceBuffer | null | undefined,
  outputTail: string | undefined,
  limits: TerminalReferenceLimits = DEFAULT_TERMINAL_REFERENCE_LIMITS,
): TerminalReferenceContent | null {
  if (limits.maxChars <= 0 || limits.maxLines <= 0) return null;
  const fromBuffer = extractTerminalBufferOutput(buffer, limits);
  if (fromBuffer !== null) return fromBuffer;

  const lines = normalizeTerminalLines(stripTerminalControlSequences(outputTail ?? ''));
  if (lines.length === 0) return null;
  return capTail(lines, limits);
}

/** 选区引用入口：空选区返回 null，避免把空文本块塞进输入框。 */
export function extractTerminalSelectionReference(
  selection: string,
  limits: TerminalReferenceLimits = DEFAULT_TERMINAL_REFERENCE_LIMITS,
): TerminalReferenceContent | null {
  if (limits.maxChars <= 0 || limits.maxLines <= 0) return null;
  const lines = normalizeTerminalLines(selection);
  if (lines.length === 0) return null;
  return capHead(lines, limits);
}

/** 围栏长度始终大于内容里最长的连续反引号，内容自带 ``` 也不会截断代码块。 */
function chooseFence(content: string): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

const TERMINAL_REFERENCE_LABEL_MAX_CHARS = 80;

/** 标签进单行标题：折叠换行 / 连续空白并限长，避免命令描述把引用头撑成多行。 */
function normalizeLabelPart(value: string | undefined): string {
  const singleLine = (value ?? '').replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return '';
  if (singleLine.length <= TERMINAL_REFERENCE_LABEL_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, TERMINAL_REFERENCE_LABEL_MAX_CHARS - 1)}…`;
}

export function resolveTerminalReferenceLabel(terminal: TerminalReferenceTerminalInfo): string {
  return (
    normalizeLabelPart(terminal.name) ||
    normalizeLabelPart(terminal.description) ||
    normalizeLabelPart(terminal.command) ||
    '终端'
  );
}

/**
 * 格式化成给模型阅读的上下文块。带上 terminal_id 与 `bash_output` 指引，
 * 模型需要继续查看该终端实时输出时不必再让用户手工复制。
 */
export function formatTerminalReference(input: FormatTerminalReferenceInput): string {
  const lines = normalizeTerminalLines(input.content);
  if (lines.length === 0) return '';
  const content = lines.join('\n');
  const fence = chooseFence(content);
  const label = resolveTerminalReferenceLabel(input.terminal);
  const scopeLabel = input.scope === 'selection' ? '选中内容' : '最近输出';
  const suffix = input.truncated ? ' · 已截断' : '';
  const parts: string[] = [
    `终端引用（terminal_id: ${input.terminal.terminalId} · ${label} · ${scopeLabel}${suffix}）`,
  ];
  const cwd = input.terminal.cwd?.trim();
  if (cwd) parts.push(`工作目录：${cwd}`);
  parts.push(`${fence}text\n${content}\n${fence}`);
  if (input.scope === 'output') {
    parts.push(
      `如需继续查看该终端的最新输出，可调用 bash_output（terminal_id: ${input.terminal.terminalId}）。`,
    );
  }
  return parts.join('\n');
}
