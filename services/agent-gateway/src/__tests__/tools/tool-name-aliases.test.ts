/**
 * 工具「可发现性」三处修复的守卫。
 *
 * 三处缺陷的共同形态都是**模型白丢一轮**，而且功能测试全绿也发现不了：
 *
 *   1. `run_code` 的外层预算不可见 —— 模型给嵌套 `bash` 写 `timeout: 900000`，
 *      外层 120s 到点把整段代码杀掉（子调用记为 aborted 且「副作用可能已发生」）。
 *   2. `ast_grep_*` 的 `lang` 只认规范名 —— 模型写 `ts` 会收到一条列出全部 25 个
 *      值的 Zod 错误。
 *   3. 待办工具的规范名没有下划线 —— 模型写 `todo_read` 直接撞白名单
 *      （`Tool "todo_read" is not allowed`）。
 *
 * 这里锁的是**语义**而不是文案：断言只取稳定的数字 / 关键短语，避免每次润色都要改测试。
 */
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MessageStoreV2 from '../../message/message-store-v2.js';

vi.mock('../../infra/db.js', async () => {
  const { TEST_WORKSPACE, mocks } = await import('./tool-sandbox-test-support.js');
  return {
    WORKSPACE_ACCESS_RESTRICTED: false,
    WORKSPACE_ROOT: TEST_WORKSPACE,
    WORKSPACE_ROOTS: [TEST_WORKSPACE],
    sqliteAll: mocks.sqliteAllMock,
    sqliteGet: mocks.sqliteGetMock,
    sqliteRun: mocks.sqliteRunMock,
    sqliteRunWithRowId: vi.fn(() => 1),
  };
});

vi.mock('../../message/message-store-v2.js', async () => {
  const { mocks } = await import('./tool-sandbox-test-support.js');
  const actual = await vi.importActual<typeof MessageStoreV2>('../../message/message-store-v2.js');
  return {
    ...actual,
    transitionToolToRunning: mocks.transitionToolToRunningMock,
  };
});

vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: vi.fn(),
}));

import { TEST_WORKSPACE, mocks } from './tool-sandbox-test-support.js';
import {
  AST_GREP_LANGUAGES,
  astGrepReplaceToolDefinition,
  astGrepSearchToolDefinition,
  normalizeAstGrepLanguage,
} from '../../tools/ast-grep-tools.js';
import {
  CODE_RUN_TIMEOUT_DEFAULT_MS,
  CODE_RUN_TIMEOUT_DESCRIPTION,
  CODE_RUN_TIMEOUT_MAX_MS,
} from '../../tools/code-tools.js';
import { buildToolParameters } from '../../tools/tool-parameters/index.js';
import { createDefaultSandbox, normalizeToolNameAlias } from '../../tools/tool-sandbox.js';

/** `GatewayToolDefinition.function.parameters.properties` 的值是 `unknown`，取值前必须收窄。 */
function readPropertyDescription(
  parameters: { properties: Record<string, unknown> } | undefined,
  name: string,
): string | undefined {
  const property = parameters?.properties[name];
  if (typeof property !== 'object' || property === null) {
    return undefined;
  }
  const description = (property as { description?: unknown }).description;
  return typeof description === 'string' ? description : undefined;
}

function runTool(toolName: string, tag: string) {
  const clientRequestId = `alias-probe-${tag}`;
  return createDefaultSandbox().execute(
    { toolCallId: `alias-probe-${tag}`, toolName, rawInput: {} },
    new AbortController().signal,
    'alias-probe-session',
    { clientRequestId, nextRound: 1, requestData: { clientRequestId } },
  );
}

beforeEach(() => {
  rmSync(TEST_WORKSPACE, { recursive: true, force: true });
  mkdirSync(TEST_WORKSPACE, { recursive: true });
  mocks.sqliteAllMock.mockReset();
  mocks.sqliteAllMock.mockImplementation(() => []);
  mocks.sqliteGetMock.mockClear();
  mocks.sqliteRunMock.mockReset();
  mocks.transitionToolToRunningMock.mockReset();
  mocks.roleLayer = null;
  mocks.teamParentSessionId = null;
  mocks.handoffState = null;
  mocks.requireBoundWorkspace = false;
  // yolo 档位 + 已绑定工作区：让权限层与工作区守卫都不拦截，直达派发。
  mocks.metadataJson = JSON.stringify({
    workingDirectory: TEST_WORKSPACE,
    permissionMode: 'yolo',
  });
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(TEST_WORKSPACE, { recursive: true, force: true });
});

describe('run_code 的执行预算必须对模型可见', () => {
  it('说明里同时给出默认预算与硬上限', () => {
    // 数字从常量取，不写字面量：改了预算就该由这里报出来。
    expect(CODE_RUN_TIMEOUT_DESCRIPTION).toContain(String(CODE_RUN_TIMEOUT_DEFAULT_MS));
    expect(CODE_RUN_TIMEOUT_DESCRIPTION).toContain(String(CODE_RUN_TIMEOUT_MAX_MS));
  });

  it('必须点明「嵌套声明的更长 timeout 仍被外层掐断」，并给出长任务的正确路径', () => {
    // 现场：模型以为给嵌套 bash 写 timeout 就能跑长任务，结果外层 120s 先杀。
    expect(CODE_RUN_TIMEOUT_DESCRIPTION).toContain('嵌套');
    expect(CODE_RUN_TIMEOUT_DESCRIPTION).toContain('run_bash_in_background');
    expect(CODE_RUN_TIMEOUT_DESCRIPTION).toContain('bash_output');
  });

  it('模型可见的参数 schema 用的就是这份说明（不是另写一份）', () => {
    // 关键：zod 的 `.describe()` 不进 JSON Schema，模型读到的是 tool-parameters 那份。
    expect(readPropertyDescription(buildToolParameters('run_code'), 'timeoutMs')).toBe(
      CODE_RUN_TIMEOUT_DESCRIPTION,
    );
  });
});

describe('ast_grep 语言简写归一', () => {
  it.each([
    ['ts', 'typescript'],
    ['js', 'javascript'],
    ['py', 'python'],
    ['jsx', 'javascript'],
    ['rs', 'rust'],
    ['sh', 'bash'],
    ['yml', 'yaml'],
    ['cs', 'csharp'],
    ['kt', 'kotlin'],
    // 大小写 / 前后空白同样归一：模型写 `TS` 与写 `ts` 是同一件事。
    ['TS', 'typescript'],
    [' python ', 'python'],
  ])('%s 归一为 %s 后再校验枚举', (input, expected) => {
    const parsed = astGrepSearchToolDefinition.inputSchema.safeParse({
      pattern: 'console.log($A)',
      lang: input,
    });

    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.lang : undefined).toBe(expected);
  });

  it('ast_grep_replace 与 search 共用同一份归一', () => {
    const parsed = astGrepReplaceToolDefinition.inputSchema.safeParse({
      pattern: 'foo($A)',
      rewrite: 'bar($A)',
      lang: 'ts',
    });

    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.lang : undefined).toBe('typescript');
  });

  it('枚举本身不得包含任何简写（schema 不能对规范集合撒谎）', () => {
    const canonical: readonly string[] = AST_GREP_LANGUAGES;
    for (const alias of ['ts', 'js', 'jsx', 'py', 'rs', 'sh', 'yml', 'cs', 'kt', 'md']) {
      expect(canonical, `简写 ${alias} 不得进入 AST_GREP_LANGUAGES`).not.toContain(alias);
    }
  });

  it('未知语言仍然失败：归一不会把错值改写成某个规范名', () => {
    // ast-grep 0.44 没有 markdown 语言，因此 md/markdown 刻意不做映射 ——
    // 与其臆造一个规范名，不如让模型看到真正的非法值。
    const parsed = astGrepSearchToolDefinition.inputSchema.safeParse({
      pattern: 'x',
      lang: 'markdown',
    });

    expect(parsed.success).toBe(false);
    expect(normalizeAstGrepLanguage('markdown')).toBe('markdown');
  });

  it('非字符串原样透传（类型错误仍由 Zod 报）', () => {
    expect(normalizeAstGrepLanguage(42)).toBe(42);
    expect(normalizeAstGrepLanguage(null)).toBeNull();
  });
});

describe('工具名别名归一（todo_read → todoread）', () => {
  it('别名归一到规范名', () => {
    expect(normalizeToolNameAlias('todo_read')).toBe('todoread');
    expect(normalizeToolNameAlias('todo_write')).toBe('todowrite');
    expect(normalizeToolNameAlias('sub_todo_read')).toBe('subtodoread');
  });

  it('规范名与未知名字恒等返回', () => {
    expect(normalizeToolNameAlias('todoread')).toBe('todoread');
    expect(normalizeToolNameAlias('todowrite')).toBe('todowrite');
    expect(normalizeToolNameAlias('definitely_not_a_tool')).toBe('definitely_not_a_tool');
  });

  it('刻意不做通用 camel/snake 互转：本来就带下划线的工具名必须原样保留', () => {
    expect(normalizeToolNameAlias('read_tool_output')).toBe('read_tool_output');
    expect(normalizeToolNameAlias('web_search')).toBe('web_search');
    expect(normalizeToolNameAlias('ast_grep_search')).toBe('ast_grep_search');
  });

  it('别名在静态白名单之前解析，未知名字仍然被白名单拒绝', async () => {
    const aliased = await runTool('todo_read', 'known-alias');
    expect(String(aliased.output)).not.toContain('is not allowed');

    const unknown = await runTool('todo_read_please', 'unknown');
    expect(unknown.isError).toBe(true);
    expect(String(unknown.output)).toContain('is not allowed');
  });
});
