import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';

const state = vi.hoisted(() => ({ workspaceRoot: '' }));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ACCESS_RESTRICTED: false,
  get WORKSPACE_ROOT() {
    return state.workspaceRoot;
  },
  get WORKSPACE_ROOTS() {
    return [state.workspaceRoot];
  },
  sqliteAll: vi.fn(() => []),
  sqliteGet: vi.fn(() => undefined),
  sqliteRun: vi.fn(),
  sqliteRunWithRowId: vi.fn(() => 1),
}));

let fixtureRoot: string;
let executeGrepTool: (typeof WorkspaceToolsModule)['executeGrepTool'];

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'openawork-wt-grep-pattern-'));
  state.workspaceRoot = fixtureRoot;
  writeFileSync(join(fixtureRoot, 'sample.ts'), 'const value = 1;\n', 'utf8');
  const tools = await import('../../tools/workspace-tools.js');
  executeGrepTool = tools.executeGrepTool;
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

/**
 * 取 reject 的 message：`rejects.toThrow` 只能断言一个子串，而这里要逐条核对
 * 「原因 + 转义指引 + 分组写法 + 回显的 pattern」四件事都在。
 */
async function captureGrepError(pattern: string): Promise<string> {
  const error = await executeGrepTool({
    pattern,
    path: fixtureRoot,
    output_mode: 'content',
    head_limit: 0,
  }).then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

describe('grep 正则编译失败的可自纠提示', () => {
  it('未转义的括号：保留引擎原因并补上转义 / 分组写法', async () => {
    // 现场形态（2026-12-03 排障包）：模型想表达「这些任一」，直接写成 `a(|b(|c`。
    // 原生报错只有一句 `Invalid regular expression: …`，模型只能再猜一次。
    const message = await captureGrepError('a(|b(|c');

    // 引擎原因必须保留：它是排查的锚点。
    // **不要断言 `missing )`**：那是 V8 的措辞，而网关跑在 Bun 上（JavaScriptCore
    // 报的是 `Unterminated group`）。两边共有的只有 `Invalid regular expression`。
    expect(message).toContain('正则编译失败');
    expect(message).toContain('Invalid regular expression');
    // 可执行线索：元字符要转义、任一要分组。
    expect(message).toContain('匹配字面量要加反斜杠');
    expect(message).toContain('(a|b|c)');
    // 回显被编译的 pattern，模型才能对上自己写的那一行。
    expect(message).toContain('当前 pattern：a(|b(|c');
  });

  it('长 pattern 不把错误消息撑成一屏，且中段省略仍保留尾部错因', async () => {
    const longPattern = `${'x'.repeat(300)}(`;
    const message = await captureGrepError(longPattern);

    // 两个来源都会带上 pattern：引擎原因里会整段回显，`当前 pattern` 也有截断。
    // 因此断言的是**总长**而不是「不含某个片段」。
    expect(message.length).toBeLessThan(700);
    expect(message).toContain('共 301 字符');
    // 中段省略而不是截尾：尾部错因（`Unterminated group` / `missing )`）必须还在。
    expect(message).toContain('省略');
  });

  it('合法正则照常工作，不因新增包装改变行为', async () => {
    const result = await executeGrepTool({
      pattern: 'value\\s*=\\s*1',
      path: fixtureRoot,
      output_mode: 'content',
      head_limit: 0,
    });

    expect(result).toContain('sample.ts:1');
  });

  it('`(?i)` 前缀仍被识别，且报错回显的是剥掉前缀后的实际编译源', async () => {
    const message = await captureGrepError('(?i)a(|b');

    // 回显 `a(|b` 而不是 `(?i)a(|b`：`(?i)` 是本工具自己的扩展前缀，不参与编译。
    expect(message).toContain('当前 pattern：a(|b');
    expect(message).not.toContain('(?i)');
  });
});
