import { describe, expect, it } from 'vitest';
import {
  extractTerminalBufferOutput,
  extractTerminalOutputReference,
  extractTerminalSelectionReference,
  formatTerminalReference,
  resolveTerminalReferenceLabel,
  type TerminalReferenceBuffer,
} from './terminal-reference.js';

interface FakeLine {
  text: string;
  wrapped?: boolean;
}

function makeBuffer(lines: FakeLine[]): TerminalReferenceBuffer {
  return {
    length: lines.length,
    getLine: (index) => {
      const line = lines[index];
      if (!line) return undefined;
      return {
        isWrapped: line.wrapped === true,
        translateToString: () => line.text,
      };
    },
  };
}

describe('terminal-reference', () => {
  it('读取 xterm buffer 时把软换行拼回同一逻辑行，并裁掉首尾空行', () => {
    const buffer = makeBuffer([
      { text: '' },
      { text: 'build output: ' },
      { text: 'done', wrapped: true },
      { text: 'second line' },
      { text: '' },
    ]);

    expect(extractTerminalBufferOutput(buffer)).toEqual({
      text: 'build output: done\nsecond line',
      truncated: false,
    });
  });

  it('buffer 为空或无内容时返回 null，由调用方回落 outputTail', () => {
    expect(extractTerminalBufferOutput(makeBuffer([]))).toBeNull();
    expect(extractTerminalBufferOutput(makeBuffer([{ text: '   ' }]))).toBeNull();
    expect(extractTerminalBufferOutput(null)).toBeNull();
  });

  it('终端输出从尾部保留最近内容并标记截断', () => {
    const limits = { maxChars: 100, maxLines: 2 };
    expect(
      extractTerminalBufferOutput(
        makeBuffer([{ text: 'old line' }, { text: 'middle' }, { text: 'latest' }]),
        limits,
      ),
    ).toEqual({ text: 'middle\nlatest', truncated: true });

    expect(
      extractTerminalBufferOutput(makeBuffer([{ text: '1234567890' }]), {
        maxChars: 4,
        maxLines: 10,
      }),
    ).toEqual({ text: '7890', truncated: true });
  });

  it('选区从头部保留并截断超长内容', () => {
    expect(
      extractTerminalSelectionReference('\n first  \n second \nthird\n', {
        maxChars: 100,
        maxLines: 2,
      }),
    ).toEqual({ text: ' first\n second', truncated: true });
    expect(extractTerminalSelectionReference('   \n\n')).toBeNull();
  });

  it('buffer 不可用时回落到 outputTail；两者都空返回 null', () => {
    expect(extractTerminalOutputReference(null, '\nline one\nline two\n')).toEqual({
      text: 'line one\nline two',
      truncated: false,
    });
    expect(extractTerminalOutputReference(makeBuffer([]), '')).toBeNull();
  });

  it('回退 outputTail 时剥离 CSI / OSC / 两段式 ESC 控制序列', () => {
    const raw =
      '\x1b[31mred\x1b[0m\n' +
      '\x1b]0;window title\x07ready\n' +
      '\x1b[2Kclear line\n' +
      '\x1b(Bplain';
    expect(extractTerminalOutputReference(null, raw)).toEqual({
      text: 'red\nready\nclear line\nplain',
      truncated: false,
    });
  });

  it('格式化输出引用带终端元信息、工作目录与 bash_output 指引', () => {
    const text = formatTerminalReference({
      terminal: {
        terminalId: 'term_1',
        name: '构建终端',
        command: 'bash',
        cwd: '/repo/app',
      },
      content: 'npm test\nFAIL',
      scope: 'output',
      truncated: true,
    });

    expect(text).toContain('终端引用（terminal_id: term_1 · 构建终端 · 最近输出 · 已截断）');
    expect(text).toContain('工作目录：/repo/app');
    expect(text).toContain('```text\nnpm test\nFAIL\n```');
    expect(text).toContain('bash_output（terminal_id: term_1）');
  });

  it('内容含连续反引号时使用更长围栏，选区引用不附带 bash_output 指引', () => {
    const text = formatTerminalReference({
      terminal: { terminalId: 'term_2', command: 'bash' },
      content: '```ts\nconst value = 1;\n```',
      scope: 'selection',
    });

    expect(text).toContain('````text\n```ts\nconst value = 1;\n```\n````');
    expect(text).not.toContain('bash_output');
    expect(text).toContain('bash · 选中内容');
  });

  it('标签按 name → description → command → 终端 回落', () => {
    expect(
      resolveTerminalReferenceLabel({ terminalId: 't', name: ' 我的终端 ', command: 'bash' }),
    ).toBe('我的终端');
    expect(
      resolveTerminalReferenceLabel({
        terminalId: 't',
        description: 'npm run dev',
        command: 'bash',
      }),
    ).toBe('npm run dev');
    expect(resolveTerminalReferenceLabel({ terminalId: 't', command: 'bash' })).toBe('bash');
    expect(resolveTerminalReferenceLabel({ terminalId: 't' })).toBe('终端');
  });

  it('标签折叠换行 / 连续空白并限制长度，避免引用头被撑成多行', () => {
    expect(
      resolveTerminalReferenceLabel({
        terminalId: 't',
        description: '  npm   run\ndev  --watch\n',
      }),
    ).toBe('npm run dev --watch');

    const longLabel = resolveTerminalReferenceLabel({
      terminalId: 't',
      command: 'x'.repeat(120),
    });
    expect(longLabel).toHaveLength(80);
    expect(longLabel.endsWith('…')).toBe(true);
  });

  it('非正数限制下不会返回整段内容', () => {
    expect(extractTerminalOutputReference(null, 'line', { maxChars: 0, maxLines: 10 })).toBeNull();
    expect(extractTerminalSelectionReference('text', { maxChars: 10, maxLines: 0 })).toBeNull();
  });
});
